const { z } = require('zod');
const { run, get, all } = require('../../db/database');
const { httpError, crmAudit, assertCrm, requireAssignable } = require('./crmAccess');

/**
 * Global CRM for supporting our own customers: customers (stored as crm_companies), their contacts, support
 * tickets and activities, shared by everyone with CRM access. There is no sales pipeline: the old crm_deals
 * table is kept with its data but no longer used. Separate from the workspace platform: nothing here reads
 * leads, emails or any workspace table, and req.auth.workspaceId is never used. Tickets are in supportService.js.
 */
const CONTACT_STATUSES = ['Prospect', 'Customer', 'Inactive'];
const CLOSED_TICKETS = ['Resolved', 'Closed'];
/** List pages: customers and tickets, like contacts. */
const PAGE_DEFAULT = 50;
const PAGE_MAX = 100;
const pageOf = query => {
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || PAGE_DEFAULT, 1), PAGE_MAX);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  return { limit, page, offset: (page - 1) * limit };
};
const RECENT_ACTIVITIES = 8;
const MY_TASKS = 10;
const MIN_PHONE_DIGITS = 7;
const NAME_SQL = alias => `COALESCE(NULLIF(${alias}.display_name, ''), ${alias}.email)`;

const id = z.number().int().positive();
const text = max => z.string().trim().max(max);
const isRealDate = v => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31.').refine(isRealDate, 'Enter a real date.');
const blankToNull = schema => z.preprocess(v => (v === '' ? null : v), schema.nullable());
const email = blankToNull(text(255).email('Enter a valid email address.'));
const website = z.string().trim().max(500).transform(v => (/^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`))
  .refine(v => /^https?:\/\/[^\s/]+\.[^\s]+$/i.test(v), 'Enter a website like example.com.');

/** Saved with its country code, so a number means the same thing in every country. */
const phone = z.string().trim().max(50)
  .regex(/^\+[1-9][\d\s().-]*$/, 'Enter the number with its country code, like +91 98765 43210.')
  .refine(v => { const n = v.replace(/\D/g, '').length; return n >= MIN_PHONE_DIGITS && n <= 15; }, 'Enter a complete phone number with its country code.');

const contactSchema = z.object({
  fullName: text(255).min(1, 'Enter a name.'),
  email,
  phone: blankToNull(phone),
  companyId: id.nullable(),
  status: z.enum(CONTACT_STATUSES),
  assignedTo: id.nullable(),
  notes: blankToNull(text(5000)),
  allowDuplicate: z.boolean()
}).partial().strict();

const companySchema = z.object({
  name: text(255).min(1, 'Enter a company name.'),
  website: blankToNull(website),
  industry: blankToNull(text(100)),
  email,
  phone: blankToNull(phone),
  notes: blankToNull(text(5000))
}).partial().strict();

const activitySchema = z.object({
  type: z.enum(['note', 'task']),
  body: text(5000).min(1, 'Enter the details.'),
  dueDate: blankToNull(day).optional()
}).strict();

const requireId = (raw, label) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, `Invalid ${label} id.`, 'VALIDATION_ERROR');
  return n;
};
const likeOf = q => `%${String(q).slice(0, 100).replace(/[%_\\]/g, '\\$&')}%`;

async function assertContact(contactId) {
  if (contactId && !(await get('SELECT 1 AS x FROM crm_contacts WHERE id = ?', [contactId]))) throw httpError(400, 'Choose an existing contact.', 'INVALID_CONTACT');
}
async function assertCompany(companyId) {
  if (companyId && !(await get('SELECT 1 AS x FROM crm_companies WHERE id = ?', [companyId]))) throw httpError(400, 'Choose an existing company.', 'INVALID_COMPANY');
}
/** The company to use when a contact is linked and no company was chosen. */
async function companyOfContact(contactId) {
  if (!contactId) return null;
  const c = await get('SELECT company_id FROM crm_contacts WHERE id = ?', [contactId]);
  return c ? c.company_id : null;
}

// ------------------------------------------------------------------ dashboard

/** Support at a glance: customers, contacts and the open tickets that need attention. */
async function overview(userId = null) {
  const open = CLOSED_TICKETS.map(() => '?').join(',');
  const [contacts, customers, tickets, recent, mine] = await Promise.all([
    get('SELECT COUNT(*) AS n FROM crm_contacts'),
    get('SELECT COUNT(*) AS n FROM crm_companies'),
    get(`SELECT COUNT(*) AS n, COALESCE(SUM(priority = 'High'), 0) AS high, COALESCE(SUM(assigned_to IS NULL), 0) AS unassigned,
         COALESCE(SUM(company_id IS NULL), 0) AS no_customer
         FROM crm_support_tickets WHERE status NOT IN (${open})`, CLOSED_TICKETS),
    all(`${ACTIVITY_SELECT} WHERE a.deal_id IS NULL ORDER BY a.created_at DESC, a.id DESC LIMIT ${RECENT_ACTIVITIES}`),
    userId ? all(`${ACTIVITY_SELECT} WHERE a.deal_id IS NULL AND a.type = 'task' AND a.done_at IS NULL AND a.created_by = ?
      ORDER BY a.due_date IS NULL, a.due_date, a.id LIMIT ${MY_TASKS}`, [userId]) : []
  ]);
  return {
    totalCustomers: Number(customers.n),
    totalContacts: Number(contacts.n),
    openTickets: Number(tickets.n),
    highPriorityTickets: Number(tickets.high),
    unassignedTickets: Number(tickets.unassigned),
    ticketsWithoutCustomer: Number(tickets.no_customer),
    recentActivities: recent.map(presentActivity),
    // The follow-up tasks this person wrote that are still open, soonest first (reminders come through the bell).
    myTasks: mine.map(presentActivity)
  };
}

// ------------------------------------------------------------------ contacts

const CONTACT_SELECT = `SELECT p.*, c.name AS company_name, ${NAME_SQL('u')} AS assignee_name
  FROM crm_contacts p LEFT JOIN crm_companies c ON c.id = p.company_id LEFT JOIN users u ON u.id = p.assigned_to`;

function presentContact(r) {
  return {
    id: r.id,
    fullName: r.full_name,
    email: r.email,
    phone: r.phone,
    companyId: r.company_id,
    companyName: r.company_name || null,
    status: r.status,
    assignedTo: r.assigned_to,
    assigneeName: r.assignee_name || null,
    notes: r.notes,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

async function listContacts(query = {}) {
  const where = ['1 = 1'];
  const params = [];
  if (query.q) {
    where.push('(p.full_name LIKE ? OR p.email LIKE ? OR p.phone LIKE ? OR c.name LIKE ?)');
    params.push(...Array(4).fill(likeOf(query.q)));
  }
  if (CONTACT_STATUSES.includes(query.status)) { where.push('p.status = ?'); params.push(query.status); }
  if (query.assignedTo === 'none') where.push('p.assigned_to IS NULL');
  else if (query.assignedTo) { where.push('p.assigned_to = ?'); params.push(requireId(query.assignedTo, 'user')); }
  if (query.companyId) { where.push('p.company_id = ?'); params.push(requireId(query.companyId, 'company')); }
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 25, 1), 100);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const rows = await all(`${CONTACT_SELECT} WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, params);
  const total = await get(`SELECT COUNT(*) AS n FROM crm_contacts p LEFT JOIN crm_companies c ON c.id = p.company_id WHERE ${where.join(' AND ')}`, params);
  return { contacts: rows.map(presentContact), total: Number(total.n), page, limit, statuses: CONTACT_STATUSES };
}

async function requireContact(rawId) {
  const row = await get(`${CONTACT_SELECT} WHERE p.id = ?`, [requireId(rawId, 'contact')]);
  if (!row) throw httpError(404, 'Contact not found.', 'NOT_FOUND');
  return row;
}

async function getContact(rawId) {
  const row = await requireContact(rawId);
  const [{ tickets }, { calls }] = await Promise.all([
    require('./supportService').listTickets({ contactId: row.id, limit: PAGE_MAX }), require('../calling/callLogService').listCalls({ contactId: row.id })
  ]);
  return { contact: presentContact(row), tickets, calls };
}

const phoneDigits = phone => {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length >= MIN_PHONE_DIGITS ? d.slice(0, 50) : null;
};

/**
 * Possible duplicates by email or phone. Many people have neither, so a name alone never matches.
 * The person saving decides: a shared address can be real, and nothing is ever merged.
 */
async function assertNoDuplicate({ email: address, phone }, exceptId = 0) {
  const digits = phoneDigits(phone);
  const checks = [];
  const params = [];
  if (address) { checks.push('email = ?'); params.push(address); }
  if (digits) { checks.push('phone_digits = ?'); params.push(digits); }
  if (!checks.length) return;
  const matches = await all(`SELECT id, full_name AS fullName, email, phone FROM crm_contacts WHERE id <> ? AND (${checks.join(' OR ')}) ORDER BY id LIMIT 5`, [exceptId, ...params]);
  if (matches.length) throw httpError(409, `${matches[0].fullName} may be the same person (same email or phone).`, 'DUPLICATE_CONTACT', { matches });
}

async function createContact(ctx, input) {
  const { allowDuplicate, ...v } = contactSchema.parse(input || {});
  if (!v.fullName) throw httpError(400, 'Enter a name.', 'VALIDATION_ERROR');
  await assertCompany(v.companyId);
  await requireAssignable(v.assignedTo);
  if (!allowDuplicate) await assertNoDuplicate(v);
  const ins = await run(
    `INSERT INTO crm_contacts (full_name, email, phone, phone_digits, company_id, status, assigned_to, notes, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [v.fullName, v.email ?? null, v.phone ?? null, phoneDigits(v.phone), v.companyId ?? null, v.status || CONTACT_STATUSES[0], v.assignedTo ?? null, v.notes ?? null, ctx.auth.userId]
  );
  await crmAudit(ctx, 'crm.contact_created', { resourceType: 'crm_contact', resourceId: ins.lastID });
  return getContact(ins.lastID);
}

const CONTACT_COLUMN = { fullName: 'full_name', email: 'email', phone: 'phone', companyId: 'company_id', status: 'status', assignedTo: 'assigned_to', notes: 'notes' };

async function updateContact(ctx, rawId, input) {
  const row = await requireContact(rawId);
  const { allowDuplicate, ...v } = contactSchema.parse(input || {});
  await assertCompany(v.companyId);
  // Only a change is checked: a former team member or a known duplicate must not block other edits.
  if (v.assignedTo !== undefined && v.assignedTo !== row.assigned_to) await requireAssignable(v.assignedTo);
  const sameEmail = v.email === undefined || String(v.email || '').toLowerCase() === String(row.email || '').toLowerCase();
  const samePhone = v.phone === undefined || phoneDigits(v.phone) === row.phone_digits;
  if (!allowDuplicate && !(sameEmail && samePhone)) await assertNoDuplicate({ email: sameEmail ? null : v.email, phone: samePhone ? null : v.phone }, row.id);
  const keys = Object.keys(v);
  if (!keys.length) return getContact(row.id);
  const sets = keys.map(k => `${CONTACT_COLUMN[k]} = ?`);
  const params = keys.map(k => v[k]);
  if (v.phone !== undefined) { sets.push('phone_digits = ?'); params.push(phoneDigits(v.phone)); }
  await run(`UPDATE crm_contacts SET ${sets.join(', ')}, updated_at = UTC_TIMESTAMP() WHERE id = ?`, [...params, row.id]);
  await crmAudit(ctx, 'crm.contact_updated', { resourceType: 'crm_contact', resourceId: row.id, metadata: { fields: keys } });
  return getContact(row.id);
}

// ------------------------------------------------------------------ companies

const COMPANY_SELECT = `SELECT c.*, (SELECT COUNT(*) FROM crm_contacts p WHERE p.company_id = c.id) AS contact_count,
    (SELECT COUNT(*) FROM crm_support_tickets t WHERE t.company_id = c.id AND t.status NOT IN ('Resolved', 'Closed')) AS open_tickets
  FROM crm_companies c`;

function presentCompany(r) {
  return { id: r.id, name: r.name, website: r.website, industry: r.industry, email: r.email, phone: r.phone, notes: r.notes, contactCount: Number(r.contact_count || 0), openTickets: Number(r.open_tickets || 0), createdAt: r.created_at, updatedAt: r.updated_at };
}

async function listCompanies(query = {}) {
  const where = ['1 = 1'];
  const params = [];
  if (query.q) { where.push('(c.name LIKE ? OR c.industry LIKE ? OR c.website LIKE ?)'); params.push(...Array(3).fill(likeOf(query.q))); }
  const { limit, page, offset } = pageOf(query);
  const rows = await all(`${COMPANY_SELECT} WHERE ${where.join(' AND ')} ORDER BY c.name LIMIT ${limit} OFFSET ${offset}`, params);
  const total = await get(`SELECT COUNT(*) AS n FROM crm_companies c WHERE ${where.join(' AND ')}`, params);
  return { companies: rows.map(presentCompany), total: Number(total.n), page, limit, truncated: false };
}

async function requireCompany(rawId) {
  const row = await get(`${COMPANY_SELECT} WHERE c.id = ?`, [requireId(rawId, 'company')]);
  if (!row) throw httpError(404, 'Company not found.', 'NOT_FOUND');
  return row;
}

async function getCompany(rawId) {
  const row = await requireCompany(rawId);
  const [{ contacts, total: contactTotal }, { tickets, total: ticketTotal }] = await Promise.all([
    listContacts({ companyId: row.id, limit: PAGE_MAX }), require('./supportService').listTickets({ companyId: row.id, limit: PAGE_MAX })]);
  return { company: presentCompany(row), contacts, tickets, contactTotal, ticketTotal };
}

const duplicateName = err => (err.code === 'ER_DUP_ENTRY' ? httpError(409, 'A customer with this name already exists.', 'DUPLICATE_COMPANY') : err);

async function createCompany(ctx, input) {
  const v = companySchema.parse(input || {});
  if (!v.name) throw httpError(400, 'Enter the customer name.', 'VALIDATION_ERROR');
  const ins = await run(
    'INSERT INTO crm_companies (name, website, industry, email, phone, notes, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())',
    [v.name, v.website ?? null, v.industry ?? null, v.email ?? null, v.phone ?? null, v.notes ?? null, ctx.auth.userId]
  ).catch(err => { throw duplicateName(err); });
  await crmAudit(ctx, 'crm.company_created', { resourceType: 'crm_company', resourceId: ins.lastID });
  return getCompany(ins.lastID);
}

async function updateCompany(ctx, rawId, input) {
  const row = await requireCompany(rawId);
  const v = companySchema.parse(input || {});
  const keys = Object.keys(v);
  if (!keys.length) return getCompany(row.id);
  await run(`UPDATE crm_companies SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = UTC_TIMESTAMP() WHERE id = ?`, [...keys.map(k => v[k]), row.id]).catch(err => { throw duplicateName(err); });
  await crmAudit(ctx, 'crm.company_updated', { resourceType: 'crm_company', resourceId: row.id, metadata: { fields: keys } });
  return getCompany(row.id);
}

// ------------------------------------------------------------------ deleting

/**
 * Deletes a contact and erases them: their notes and tasks go with them, their calls keep only what staff
 * performance needs (when, who called, how long) with the number, name, email and transcript erased, and the
 * tickets they reported stay with the customer without them. Nothing identifying is written to the audit log.
 */
async function removeContact(ctx, rawId) {
  const row = await requireContact(rawId);
  const calls = await run(`UPDATE crm_call_logs SET phone = 'erased', name = NULL, email = NULL, agent_segments = NULL, customer_segments = NULL,
      transcript_status = 'none', transcribe = 0 WHERE contact_id = ?`, [row.id]);
  const tickets = await get('SELECT COUNT(*) AS n FROM crm_support_tickets WHERE contact_id = ?', [row.id]);
  await run('DELETE FROM crm_contacts WHERE id = ?', [row.id]);
  await crmAudit(ctx, 'crm.contact_deleted', { resourceType: 'crm_contact', resourceId: row.id, metadata: { callsErased: calls.changes || 0, ticketsKept: Number(tickets.n) } });
  return { deleted: true, callsErased: calls.changes || 0, ticketsKept: Number(tickets.n) };
}

/** A customer is deleted only once it has no tickets (move or delete them first); its contacts stay, without it. */
async function removeCompany(ctx, rawId) {
  const row = await requireCompany(rawId);
  const t = await get('SELECT COUNT(*) AS n FROM crm_support_tickets WHERE company_id = ?', [row.id]);
  if (Number(t.n)) throw httpError(409, `This customer has ${t.n} support ticket${Number(t.n) === 1 ? '' : 's'}. Delete or move ${Number(t.n) === 1 ? 'it' : 'them'} first.`, 'CUSTOMER_HAS_TICKETS');
  await run('DELETE FROM crm_companies WHERE id = ?', [row.id]);
  await crmAudit(ctx, 'crm.company_deleted', { resourceType: 'crm_company', resourceId: row.id, metadata: { contactsKept: Number(row.contact_count || 0) } });
  return { deleted: true };
}

// ------------------------------------------------------------------ activities

/** What an activity can belong to, and the permission needed to add to it. */
const PARENTS = {
  contacts: { column: 'contact_id', capability: 'crm.manage', find: requireContact },
  companies: { column: 'company_id', capability: 'crm.manage', find: requireCompany },
  tickets: { column: 'ticket_id', capability: 'crm.support', find: rawId => require('./supportService').requireTicket(rawId) }
};
const PARENT_COLUMNS = Object.values(PARENTS).map(p => p.column);

const ACTIVITY_SELECT = `SELECT a.*, DATE_FORMAT(a.due_date, '%Y-%m-%d') AS due_on, ${NAME_SQL('u')} AS author,
    p.full_name AS contact_name, c.name AS company_name, t.subject AS ticket_subject
  FROM crm_activities a
  LEFT JOIN users u ON u.id = a.created_by
  LEFT JOIN crm_contacts p ON p.id = a.contact_id
  LEFT JOIN crm_companies c ON c.id = a.company_id
  LEFT JOIN crm_support_tickets t ON t.id = a.ticket_id`;

function presentActivity(r) {
  return {
    id: r.id,
    type: r.type,
    body: r.body,
    dueDate: r.due_on || null,
    done: !!r.done_at,
    contactId: r.contact_id,
    companyId: r.company_id,
    ticketId: r.ticket_id,
    subject: r.contact_name || r.company_name || r.ticket_subject || null,
    createdBy: r.author || null,
    createdAt: r.created_at
  };
}

/** Oldest first, so a record reads as a timeline. */
async function listActivities(parentKey, rawId) {
  const parent = PARENTS[parentKey];
  const row = await parent.find(rawId);
  const rows = await all(`${ACTIVITY_SELECT} WHERE a.${parent.column} = ? ORDER BY a.created_at, a.id`, [row.id]);
  return { activities: rows.map(presentActivity) };
}

async function addActivity(ctx, parentKey, rawId, input) {
  const parent = PARENTS[parentKey];
  assertCrm(ctx, parent.capability);
  const row = await parent.find(rawId);
  const v = activitySchema.parse(input || {});
  if (v.type === 'note' && v.dueDate) throw httpError(400, 'Only follow-up tasks have a follow-up date.', 'VALIDATION_ERROR');
  const ins = await run(
    `INSERT INTO crm_activities (${parent.column}, type, body, due_date, created_by, created_at) VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [row.id, v.type, v.body, v.dueDate ?? null, ctx.auth.userId]
  );
  await crmAudit(ctx, 'crm.activity_added', { resourceType: 'crm_activity', resourceId: ins.lastID, metadata: { type: v.type, on: parentKey } });
  return { activity: presentActivity(await get(`${ACTIVITY_SELECT} WHERE a.id = ?`, [ins.lastID])) };
}

/** History written by the system (a stage or status change), never typed by a user. */
function recordChange(ctx, column, parentId, body) {
  if (!PARENT_COLUMNS.includes(column)) throw new Error('Unknown activity parent.');
  return run(`INSERT INTO crm_activities (${column}, type, body, created_by, created_at) VALUES (?, 'change', ?, ?, UTC_TIMESTAMP())`, [parentId, body, ctx.auth.userId]);
}

/** Completing a task needs the same permission as adding to the record it is on. */
async function setTaskDone(ctx, rawId, input) {
  const { done } = z.object({ done: z.boolean() }).strict().parse(input || {});
  const row = await get('SELECT * FROM crm_activities WHERE id = ?', [requireId(rawId, 'activity')]);
  if (!row) throw httpError(404, 'Activity not found.', 'NOT_FOUND');
  // Activities of the old deals stay in the database but are no longer shown or changed.
  if (row.deal_id) throw httpError(404, 'Activity not found.', 'NOT_FOUND');
  const parent = Object.values(PARENTS).find(p => row[p.column]);
  if (parent) assertCrm(ctx, parent.capability);
  if (row.type !== 'task') throw httpError(400, 'Only follow-up tasks can be completed.', 'VALIDATION_ERROR');
  await run(`UPDATE crm_activities SET done_at = ${done ? 'UTC_TIMESTAMP()' : 'NULL'} WHERE id = ?`, [row.id]);
  await crmAudit(ctx, 'crm.task_updated', { resourceType: 'crm_activity', resourceId: row.id, metadata: { done } });
  return { activity: presentActivity(await get(`${ACTIVITY_SELECT} WHERE a.id = ?`, [row.id])) };
}

module.exports = {
  CONTACT_STATUSES, PARENTS, overview, pageOf,
  listContacts, getContact, createContact, updateContact, removeContact,
  listCompanies, getCompany, createCompany, updateCompany, removeCompany,
  listActivities, addActivity, setTaskDone, recordChange,
  assertContact, assertCompany, companyOfContact, requireId, likeOf, text
};
