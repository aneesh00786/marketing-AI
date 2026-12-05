const crypto = require('crypto');
const mailAccess = require('../../../lib/mailAccess');
const { z } = require('zod');
const { run, get, all } = require('../../../db/database');
const { audit } = require('../../../lib/audit');
const { unresolvedPlaceholders, TOKEN_RE } = require('../../../lib/mailContent');
const { sanitizeEmailHtml } = require('../../../lib/emailHtml');
const { workerAuthorizationProblem } = require('../../../lib/workerAuthorization');
const contactsSvc = require('./campaignContacts');
const sesSettings = require('../ses/sesSettings');
const sesCampaigns = () => require('../ses/sesCampaigns');

/**
 * Email campaigns written, approved and sent in Marketech.ai, delivered with Amazon SES.
 *
 * A campaign has a name, subject, sender, HTML content and its recipients: contact lists kept in
 * Marketech.ai and leads chosen one by one. It is validated, approved by someone who may send, then
 * sent: Marketech.ai emails each person itself (ses/sesCampaigns.js), with their own unsubscribe link
 * and open/click tracking; SES reports delivered, bounces and complaints (ses/snsWebhook.js).
 *
 * Personalization: the Merge Tags menu writes $[FNAME|there]$ / $[LNAME|]$ (a tag with its default
 * value); {{first_name}} / {{last_name}} from older campaigns work too. Each is filled per person.
 */
const PERSONAL_TOKEN_RE = /\{\{\s*(first_name|last_name)\s*\}\}/gi;
const usesNames = (...parts) => parts.some(p => new RegExp(PERSONAL_TOKEN_RE.source, 'i').test(String(p || '')) || /\$\[(FNAME|LNAME)\b/i.test(String(p || '')));

const ws = ctx => ctx.auth.workspaceId;
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code, expose: true });

const MAX_HTML = 300000;
/** Contacts that can be picked one by one from a list (more than this: send to the whole list or build a smaller list). */
const MAX_PICKS = 5000;
const EDITABLE = ['draft', 'approved', 'failed'];
const PUBLIC_DOMAINS = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|mac|gmx|yandex|proton|protonmail|mail|zoho|rediffmail)\.[a-z.]+$/i;
// Merge tags such as $[FNAME|there]$ and $[LI:UNSUBSCRIBE]$ are not placeholders.
const MERGE_TAG_RE = /\$\[[^\]\n]{1,80}\]\$/g;
const UNSUB_TAG_RE = /\$\[LI:(UNSUBSCRIBE|ORG_OPTOUT)\]\$/i;

const fields = {
  name: z.string().trim().min(1, 'Enter a campaign name.').max(150),
  subject: z.string().trim().max(255).nullable(),
  fromName: z.string().trim().max(100).nullable(),
  fromEmail: z.union([z.literal(''), z.string().trim().email('Enter a valid sender email.').max(255)]).nullable(),
  html: z.string().max(MAX_HTML, `Content is limited to ${MAX_HTML} characters.`).nullable(),
  // Contact lists kept in Marketech.ai.
  mailListIds: z.array(z.number().int().positive()).max(20),
  // Contacts picked from a chosen list ({ listId: [contactId, …] }); a chosen list left out goes to everyone in it.
  mailListPicks: z.record(z.string().regex(/^\d{1,10}$/), z.array(z.number().int().positive()).min(1, 'Choose at least one contact, or send to the whole list.').max(MAX_PICKS)).nullable()
};
// templateId: start from a saved template (its HTML is copied into the campaign).
const createSchema = z.object({ ...fields, name: fields.name, templateId: z.union([z.number().int().positive(), z.string().regex(/^\d{1,10}$/)]).nullable() }).partial().required({ name: true }).strict();
const updateSchema = z.object(fields).partial().strict();

const COLUMN = { name: 'name', subject: 'subject', fromName: 'from_name', fromEmail: 'from_email', html: 'html_content' };

function parse(v, fallback) { try { return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; } }

/** The contacts picked per chosen list ({ "12": [5, 9] }); only lists still chosen count. */
function picksOf(row) {
  const ids = new Set(parse(row.mail_list_ids_json, []).map(String));
  const raw = parse(row.mail_list_picks_json, null);
  const out = {};
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) if (ids.has(k) && Array.isArray(v) && v.length) out[k] = v.map(Number);
  return out;
}

/**
 * Keeps the picks of chosen lists only, and only contacts that are in that list (this workspace).
 * Returns the JSON to store (null when every chosen list goes to everyone in it).
 */
async function normalizePicks(ctx, listIds, picks) {
  if (!picks) return null;
  const chosen = new Set((listIds || []).map(String));
  const out = {};
  for (const [k, ids] of Object.entries(picks)) {
    if (!chosen.has(k)) continue;
    const unique = [...new Set(ids.map(Number))];
    const found = await all(
      `SELECT m.contact_id AS id FROM mail_list_members m JOIN mail_lists l ON l.id = m.list_id
       WHERE l.workspace_id = ? AND m.list_id = ? AND m.contact_id IN (${unique.map(() => '?').join(',')})`, [ws(ctx), Number(k), ...unique]);
    if (!found.length) throw httpError(400, 'The chosen contacts are no longer in that list. Choose them again.', 'VALIDATION_ERROR');
    out[k] = found.map(r => Number(r.id)).sort((a, b) => a - b);
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

/** Adds the picks column to an INSERT/UPDATE when the lists or the picks change. */
async function withPicks(ctx, v, row, sets, params) {
  if (v.mailListIds === undefined && v.mailListPicks === undefined) return;
  const listIds = v.mailListIds !== undefined ? v.mailListIds : parse(row?.mail_list_ids_json, []);
  const picks = v.mailListPicks !== undefined ? v.mailListPicks : (row ? picksOf(row) : null);
  sets.push('mail_list_picks_json = ?');
  params.push(await normalizePicks(ctx, listIds, picks));
}

function present(row, { full = false } = {}) {
  return {
    id: row.id,
    name: row.name,
    subject: row.subject,
    fromName: row.from_name,
    fromEmail: row.from_email,
    ...(full ? { html: row.html_content || '' } : {}),
    mailListIds: parse(row.mail_list_ids_json, []),
    mailListPicks: picksOf(row),
    // While sending: how many of the recipients have been handled.
    upload: row.upload_total != null ? { total: row.upload_total, done: row.upload_done || 0 } : null,
    status: row.status,
    version: row.version,
    approved: row.approved_version === row.version && ['approved', 'failed', 'submitting', 'submitted'].includes(row.status),
    approvedAt: row.approved_at,
    submitStage: row.submit_stage,
    provider: row.provider || null,
    sendStatus: row.zoho_status || null,
    providerCode: row.provider_code,
    providerMessage: row.provider_message,
    report: parse(row.report_json, null),
    submittedAt: row.submitted_at,
    lastCheckedAt: row.last_checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function requireRow(ctx, rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Invalid id.', 'VALIDATION_ERROR');
  const row = await get('SELECT * FROM mail_campaigns WHERE id = ? AND workspace_id = ?', [id, ws(ctx)]);
  // Someone else's campaign looks the same as a missing one to a person who sees only their own mail.
  if (!row || !mailAccess.ownsCampaign(ctx, row)) throw httpError(404, 'Campaign not found.', 'NOT_FOUND');
  return row;
}

// ------------------------------------------------------------------ management

/** Characters of HTML per list thumbnail (the top of the email only). */
const THUMB_CHARS = 40000;

/** opts.thumbs: also return the start of each campaign's HTML for the list thumbnails (capped). */
/**
 * A sent SES campaign's figures, recomputed from Marketech.ai's own records (opens, clicks, SES events
 * arrive any time after sending), at most every 30 seconds; campaigns sent in the last 60 days only.
 * The stored report_json is kept current for older readers.
 */
async function withLiveReport(row) {
  if (row.provider !== 'ses' || !['submitted', 'submitting', 'failed'].includes(row.status)) return row;
  const checked = row.last_checked_at ? new Date(row.last_checked_at instanceof Date ? row.last_checked_at : `${String(row.last_checked_at).replace(' ', 'T')}Z`).getTime() : 0;
  if (Date.now() - checked < 30000) return row;
  const sentAt = row.submitted_at ? new Date(row.submitted_at instanceof Date ? row.submitted_at : `${String(row.submitted_at).replace(' ', 'T')}Z`).getTime() : Date.now();
  if (row.status === 'submitted' && Date.now() - sentAt > 60 * 86400000 && row.report_json) return row;
  const report = await sesCampaigns().report(row);
  await run('UPDATE mail_campaigns SET report_json = ?, last_checked_at = UTC_TIMESTAMP() WHERE id = ?', [JSON.stringify(report), row.id]);
  return { ...row, report_json: JSON.stringify(report), last_checked_at: new Date() };
}

async function list(ctx, { thumbs = false } = {}) {
  const scope = mailAccess.campaignScope(ctx, 'c');
  const rows = await all(`SELECT c.* FROM mail_campaigns c WHERE c.workspace_id = ? AND ${scope.sql} ORDER BY c.id DESC LIMIT 200`, [ws(ctx), ...scope.params]);
  const live = [];
  for (const r of rows) live.push(await withLiveReport(r));
  return live.map(r => ({ ...present(r), ...(thumbs ? { thumbHtml: String(r.html_content || '').slice(0, THUMB_CHARS) } : {}) }));
}

async function getOne(ctx, id) {
  const row = await withLiveReport(await requireRow(ctx, id));
  const { n } = await get('SELECT COUNT(*) AS n FROM mail_campaign_contacts WHERE workspace_id = ? AND campaign_id = ?', [ws(ctx), row.id]);
  return { ...present(row, { full: true }), contactCount: Number(n), mailLists: await mailListsOf(ws(ctx), parse(row.mail_list_ids_json, []), picksOf(row)) };
}

/**
 * The chosen contact lists with their counts: everyone who may get the campaign (subscribed, not on
 * the stop-list, consent not withdrawn) and how many are left out because they withdrew consent.
 */
const ELIGIBLE_SQL = require('../contacts/consent').eligibleSql('c');
async function mailListsOf(workspaceId, ids, picks = {}) {
  if (!ids.length) return [];
  const counts = (extra = '', extraParams = []) => all(
    `SELECT l.id, l.name,
       COUNT(DISTINCT CASE WHEN m.status = 'subscribed' AND s.email IS NULL AND ${ELIGIBLE_SQL} THEN c.id END) AS reachable,
       COUNT(DISTINCT CASE WHEN m.status = 'subscribed' AND s.email IS NULL AND NOT ${ELIGIBLE_SQL} THEN c.id END) AS no_consent
     FROM mail_lists l
     LEFT JOIN mail_list_members m ON m.list_id = l.id${extra}
     LEFT JOIN mail_contacts c ON c.id = m.contact_id
     LEFT JOIN email_suppressions s ON s.workspace_id = l.workspace_id AND s.email = c.email
     WHERE l.workspace_id = ? AND l.id IN (${ids.map(() => '?').join(',')})
     GROUP BY l.id, l.name`, [...extraParams, workspaceId, ...ids]);
  const byId = new Map((await counts()).map(r => [r.id, r]));
  const out = ids.map(id => byId.get(id)).filter(Boolean).map(r => ({ id: r.id, name: r.name, reachable: Number(r.reachable) || 0, noConsent: Number(r.no_consent) || 0, picked: null }));
  // A list with picked contacts counts only those (picked: how many were picked, reachable or not).
  for (const l of out) {
    const chosen = picks[String(l.id)];
    if (!chosen || !chosen.length) continue;
    const [r] = await all(
      `SELECT COUNT(DISTINCT CASE WHEN m.status = 'subscribed' AND s.email IS NULL AND ${ELIGIBLE_SQL} THEN c.id END) AS reachable,
              COUNT(DISTINCT CASE WHEN m.status = 'subscribed' AND s.email IS NULL AND NOT ${ELIGIBLE_SQL} THEN c.id END) AS no_consent
       FROM mail_list_members m JOIN mail_contacts c ON c.id = m.contact_id
       LEFT JOIN email_suppressions s ON s.workspace_id = c.workspace_id AND s.email = c.email
       WHERE m.list_id = ? AND c.workspace_id = ? AND c.id IN (${chosen.map(() => '?').join(',')})`, [l.id, workspaceId, ...chosen]);
    Object.assign(l, { reachable: Number(r?.reachable) || 0, noConsent: Number(r?.no_consent) || 0, picked: chosen.length });
  }
  return out;
}

/**
 * Contacts of one list to pick from (Recipients → Choose contacts): subscribed people, with whether each can
 * be emailed (not unsubscribed, bounced or opted out). Searchable, 100 a page.
 */
const PICK_PAGE = 100;
async function listPickOptions(ctx, rawListId, { q = '', page = 1 } = {}) {
  const listId = Number(rawListId);
  if (!Number.isInteger(listId) || listId <= 0) throw httpError(400, 'Invalid id.', 'VALIDATION_ERROR');
  const ls = mailAccess.listScope(ctx, 'l');
  const list = await get(`SELECT l.id, l.name FROM mail_lists l WHERE l.id = ? AND l.workspace_id = ? AND ${ls.sql}`, [listId, ws(ctx), ...ls.params]);
  if (!list) throw httpError(404, 'Contact list not found.', 'NOT_FOUND');
  const p = Math.max(1, Math.min(1000, parseInt(page, 10) || 1));
  const params = [listId, ws(ctx)];
  let search = '';
  const term = String(q || '').trim().slice(0, 100);
  if (term) {
    const like = `%${term.replace(/[%_\\]/g, '\\$&')}%`;
    search = 'AND (c.email LIKE ? OR c.first_name LIKE ? OR c.last_name LIKE ? OR c.company LIKE ?)';
    params.push(like, like, like, like);
  }
  const base = `FROM mail_list_members m JOIN mail_contacts c ON c.id = m.contact_id
     LEFT JOIN email_suppressions s ON s.workspace_id = c.workspace_id AND s.email = c.email
     WHERE m.list_id = ? AND c.workspace_id = ? AND m.status = 'subscribed' ${search}`;
  const rows = await all(
    `SELECT DISTINCT c.id, c.email, c.first_name, c.last_name, c.company, (s.email IS NULL AND ${ELIGIBLE_SQL}) AS ok ${base}
     ORDER BY c.email, c.id LIMIT ${PICK_PAGE + 1} OFFSET ${(p - 1) * PICK_PAGE}`, params);
  const total = await get(`SELECT COUNT(DISTINCT c.id) AS n, COUNT(DISTINCT CASE WHEN s.email IS NULL AND ${ELIGIBLE_SQL} THEN c.id END) AS ok ${base}`, params);
  // Everyone in the whole list who can be emailed (first page only), so "Select all" covers the list, not just a page.
  // null when there are more than can be picked one by one (then "Select all" means the whole list).
  let reachableIds;
  if (p === 1) {
    const ids = await all(
      `SELECT DISTINCT c.id FROM mail_list_members m JOIN mail_contacts c ON c.id = m.contact_id
       LEFT JOIN email_suppressions s ON s.workspace_id = c.workspace_id AND s.email = c.email
       WHERE m.list_id = ? AND c.workspace_id = ? AND m.status = 'subscribed' AND s.email IS NULL AND ${ELIGIBLE_SQL}
       ORDER BY c.id LIMIT ${MAX_PICKS + 1}`, [listId, ws(ctx)]);
    reachableIds = ids.length > MAX_PICKS ? null : ids.map(r => Number(r.id));
  }
  return {
    list: { id: list.id, name: list.name },
    ...(reachableIds !== undefined ? { reachableIds } : {}),
    page: p, hasMore: rows.length > PICK_PAGE, total: Number(total?.n) || 0, reachable: Number(total?.ok) || 0, maxPicks: MAX_PICKS,
    contacts: rows.slice(0, PICK_PAGE).map(r => ({
      id: r.id, email: r.email, name: [r.first_name, r.last_name].filter(Boolean).join(' ') || null, company: r.company || null, canEmail: !!Number(r.ok)
    }))
  };
}

/**
 * The From address must be a confirmed sender address (Mail Center → My sender email) of the person, or of the
 * campaign's creator (an Owner/Admin working on a member's campaign keeps the member's address). Everyone.
 */
async function checkSender(ctx, fromEmail, row = null) {
  if (!fromEmail) return;
  const senders = require('../senders/senderService');
  const owners = [ctx.auth.userId, ...(row && senders.isAdmin(ctx) ? [row.created_by] : [])];
  if (await senders.ownsVerified(ctx, fromEmail, owners)) return;
  throw httpError(403, `You can only send from your own confirmed address. Add and confirm ${fromEmail} in Mail Center → My sender email, or choose one of yours.`, 'SENDER_NOT_YOURS');
}

/** Refuses list ids from another workspace, deleted lists, and other people's lists (unless they see all mail). */
async function checkMailLists(ctx, ids) {
  if (!ids || !ids.length) return;
  const ls = mailAccess.listScope(ctx, 'l');
  const found = await all(`SELECT l.id FROM mail_lists l WHERE l.workspace_id = ? AND l.id IN (${ids.map(() => '?').join(',')}) AND ${ls.sql}`, [ws(ctx), ...ids, ...ls.params]);
  if (found.length !== new Set(ids).size) throw httpError(400, 'Some chosen lists no longer exist or are not yours. Choose them again.', 'VALIDATION_ERROR');
}

function columnsFrom(v) {
  const sets = [];
  const params = [];
  for (const [k, col] of Object.entries(COLUMN)) {
    if (v[k] === undefined) continue;
    // Campaign HTML is shown to recipients: sanitized on every save.
    const val = k === 'html' && v[k] ? sanitizeEmailHtml(v[k]) : v[k];
    sets.push(`${col} = ?`);
    params.push(val === '' ? null : val);
  }
  if (v.mailListIds !== undefined) {
    sets.push('mail_list_ids_json = ?');
    params.push(JSON.stringify([...new Set(v.mailListIds)]));
  }
  return { sets, params };
}

async function create(ctx, input) {
  const v = createSchema.parse(input || {});
  if (v.templateId) {
    const { html } = await require('../templates/templateService').htmlForUse(ws(ctx), v.templateId);
    if (v.html === undefined) v.html = html;
  }
  delete v.templateId;
  await checkMailLists(ctx, v.mailListIds);
  await checkSender(ctx, v.fromEmail);
  const { sets, params } = columnsFrom(v);
  await withPicks(ctx, v, null, sets, params);
  const cols = sets.map(s => s.split(' = ')[0]);
  const ins = await run(
    `INSERT INTO mail_campaigns (workspace_id, ${cols.join(', ')}, status, version, created_by, updated_by, created_at, updated_at)
     VALUES (?, ${cols.map(() => '?').join(', ')}, 'draft', 1, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [ws(ctx), ...params, ctx.auth.userId, ctx.auth.userId]
  );
  await audit(ctx, 'mail.campaign_created', { resourceType: 'mail_campaign', resourceId: ins.lastID });
  return getOne(ctx, ins.lastID);
}

async function editableRow(ctx, id) {
  const row = await requireRow(ctx, id);
  if (!EDITABLE.includes(row.status)) throw httpError(409, `A ${row.status.replace('_', ' ')} campaign cannot be edited.`, 'NOT_EDITABLE');
  // Once some people got it, it is not changed: the rest must get the same email (Send again continues).
  if (row.status === 'failed' && row.provider === 'ses' && await get("SELECT 1 AS x FROM mail_campaign_recipients WHERE campaign_id = ? AND version = ? AND status IN ('sent', 'unknown') LIMIT 1", [row.id, row.version])) {
    throw httpError(409, 'This campaign was already sent to some people, so it cannot be changed. Send again to continue, or duplicate it.', 'NOT_EDITABLE');
  }
  return row;
}

/** Any edit returns the campaign to draft (new version, approval cleared). */
async function resetToDraft(ctx, row, sets = [], params = []) {
  const r = await run(
    `UPDATE mail_campaigns SET ${[...sets, ''].join(', ')}status = 'draft', version = version + 1, approved_version = NULL, approved_by = NULL, approved_at = NULL,
       provider_code = NULL, provider_message = NULL, updated_by = ?, updated_at = UTC_TIMESTAMP()
     WHERE id = ? AND workspace_id = ? AND status IN ('draft', 'approved', 'failed')`,
    [...params, ctx.auth.userId, row.id, ws(ctx)]
  );
  if (!r.changes) throw httpError(409, 'The campaign changed meanwhile. Reload and try again.', 'CONFLICT');
}

async function update(ctx, id, input) {
  const row = await editableRow(ctx, id);
  const v = updateSchema.parse(input || {});
  await checkMailLists(ctx, v.mailListIds);
  // Saving keeps an unchanged From as it is (checked again when sending).
  if (v.fromEmail !== undefined && String(v.fromEmail || '').toLowerCase() !== String(row.from_email || '').toLowerCase()) await checkSender(ctx, v.fromEmail, row);
  const { sets, params } = columnsFrom(v);
  await withPicks(ctx, v, row, sets, params);
  if (!sets.length) throw httpError(400, 'Nothing to update.', 'VALIDATION_ERROR');
  await resetToDraft(ctx, row, sets, params);
  await audit(ctx, 'mail.campaign_updated', { resourceType: 'mail_campaign', resourceId: row.id, metadata: { fields: Object.keys(v) } });
  return getOne(ctx, row.id);
}

/**
 * A sent campaign stays as it was; to send it again, it is copied. The copy is a new draft with its
 * own version history: no approval, recipients' results or report come with it.
 */
async function duplicate(ctx, id) {
  const row = await requireRow(ctx, id);
  // Only lists the person may use come with the copy (deleted lists and other people's are left out).
  const wanted = parse(row.mail_list_ids_json, []);
  const ls = mailAccess.listScope(ctx, 'l');
  const usable = wanted.length ? (await all(`SELECT l.id FROM mail_lists l WHERE l.workspace_id = ? AND l.id IN (${wanted.map(() => '?').join(',')}) AND ${ls.sql}`, [ws(ctx), ...wanted, ...ls.params])).map(r => Number(r.id)) : [];
  const listIds = wanted.filter(i => usable.includes(Number(i)));
  const picks = Object.fromEntries(Object.entries(picksOf(row)).filter(([k]) => listIds.includes(Number(k))));
  // A staff member's copy keeps the From address only if it is one of their own verified addresses.
  const senders = require('../senders/senderService');
  const fromEmail = row.from_email && await senders.ownsVerified(ctx, row.from_email) ? row.from_email : null;
  const ins = await run(
    `INSERT INTO mail_campaigns (workspace_id, name, subject, from_name, from_email, html_content, mail_list_ids_json, mail_list_picks_json, status, version, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [ws(ctx), `${String(row.name).slice(0, 143)} (copy)`, row.subject, fromEmail ? row.from_name : null, fromEmail, row.html_content, JSON.stringify(listIds),
      Object.keys(picks).length ? JSON.stringify(picks) : null, ctx.auth.userId, ctx.auth.userId]
  );
  const contacts = await contactsSvc.copySelection(ws(ctx), row.id, ins.lastID);
  await audit(ctx, 'mail.campaign_duplicated', { resourceType: 'mail_campaign', resourceId: ins.lastID, metadata: { from: row.id, ...contacts } });
  return { campaign: await getOne(ctx, ins.lastID), contactsDropped: contacts.dropped, listsDropped: wanted.length - listIds.length, senderDropped: !!row.from_email && !fromEmail };
}

/**
 * Deletes a campaign. Drafts, approved and failed ones: anyone who composes. Sent ones: only those
 * who send (it removes the history here; unsubscribes and bounces stay in the stop-list). A campaign
 * being sent right now cannot be deleted.
 */
async function remove(ctx, id) {
  const row = await requireRow(ctx, id);
  // needs_review: an old campaign from the Zoho days whose outcome was never settled; deleted like a sent one.
  const sent = row.status === 'submitted' || row.status === 'needs_review';
  if (!EDITABLE.includes(row.status) && !sent) throw httpError(409, 'A campaign that is being sent cannot be deleted. Wait until it finishes.', 'NOT_DELETABLE');
  if (sent && !ctx.auth.capabilities.has('mail.send')) throw httpError(403, 'Only people who can send campaigns can delete a sent campaign.', 'FORBIDDEN');
  await run("DELETE FROM mail_campaigns WHERE id = ? AND workspace_id = ? AND status IN ('draft', 'approved', 'failed', 'submitted', 'needs_review')", [row.id, ws(ctx)]);
  await audit(ctx, sent ? 'mail.campaign_deleted_after_send' : 'mail.campaign_deleted', { resourceType: 'mail_campaign', resourceId: row.id });
  return { deleted: true };
}

/** Selected contacts: a change needs a new approval, because the audience is part of what was approved. */
async function getContacts(ctx, id) {
  return contactsSvc.selection(ctx, (await requireRow(ctx, id)).id);
}

async function changeContacts(ctx, id, input, change) {
  const row = await editableRow(ctx, id);
  const result = await change(ctx, row, input, () => resetToDraft(ctx, row));
  return { ...result, campaign: await getOne(ctx, row.id) };
}

const setContactLeads = (ctx, id, input) => changeContacts(ctx, id, input, contactsSvc.setLeads);
const removeContacts = (ctx, id, input) => changeContacts(ctx, id, input, contactsSvc.removeContacts);

/** Leads to choose from, with why each one can or cannot be emailed (marketing: consent required). */
const leadOptions = (ctx, query) => require('../productEmails/service').listRecipients(ctx, query, { maxSelect: contactsSvc.MAX_CONTACTS, maxPageSize: 2000, requireConsent: false });

/** The contact lists a campaign can go to, with their counts. */
async function audiences(ctx) {
  const all_ = await require('../contacts/listService').lists(ctx);
  const mailLists = all_.lists.map(l => ({ id: l.id, name: l.name, reachable: l.reachable, total: l.total, noConsent: l.noConsent || 0 }));
  return { mailLists, note: 'Campaigns are sent with Amazon SES to your contact lists and selected contacts.' };
}

function publicBaseUrl() {
  const base = (process.env.APP_BASE_URL || '').replace(/\/$/, '');
  try {
    const u = new URL(base);
    if (u.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && u.hostname === 'localhost')) return null;
    return base;
  } catch (e) {
    return null;
  }
}

/** Problems block approval and sending; warnings are shown. */
async function validateRow(ctx, row, { checkSes = true } = {}) {
  const problems = [];
  const warnings = [];
  const html = row.html_content || '';
  if (!String(row.subject || '').trim()) problems.push('Add a subject.');
  if (!row.from_email) problems.push('Add the sender email (an address or domain verified in Amazon SES).');
  else if (PUBLIC_DOMAINS.test(row.from_email)) problems.push('Use a sender address on your own domain: public mailbox domains (Gmail, Yahoo, Outlook...) fail email authentication when sent through Amazon SES.');
  if (!html.trim()) problems.push('Add the email content.');
  if (html.length > MAX_HTML) problems.push(`Content exceeds ${MAX_HTML} characters.`);
  const placeholders = unresolvedPlaceholders({ subject: String(row.subject || '').replace(MERGE_TAG_RE, ''), html: html.replace(MERGE_TAG_RE, '') });
  const tokens = placeholders.filter(p => new RegExp(`^${TOKEN_RE.source}$`).test(p) && !new RegExp(`^${PERSONAL_TOKEN_RE.source}$`, 'i').test(p));
  const brackets = placeholders.filter(p => !new RegExp(`^${TOKEN_RE.source}$`).test(p));
  if (brackets.length) problems.push(`Replace the placeholders: ${brackets.join(', ')}.`);
  if (tokens.length) problems.push(`These personalization fields cannot be filled: ${tokens.join(', ')}. Only {{first_name}} and {{last_name}} are supported in campaigns; replace the others with text.`);
  const contacts = await contactsSvc.assess(ws(ctx), row.id);
  const eligible = contacts.filter(c => c.eligible).length;
  const listIds = parse(row.mail_list_ids_json, []);
  const mailLists = await mailListsOf(ws(ctx), listIds, picksOf(row));
  const listPeople = mailLists.reduce((n, l) => n + l.reachable, 0);
  if (listIds.length && mailLists.length !== listIds.length) problems.push('Some chosen lists were deleted. Choose the lists again (Recipients).');
  const noConsent = mailLists.reduce((n, l) => n + l.noConsent, 0);
  if (!eligible && !listPeople) {
    problems.push(mailLists.length ? (noConsent
      ? `Nobody in the chosen lists can be emailed: ${noConsent.toLocaleString('en-US')} contact(s) withdrew marketing consent, and the others are unsubscribed or bounced. Choose other lists.`
      : 'Nobody in the chosen lists can be emailed (all unsubscribed or bounced). Choose other lists.') : contacts.length ? 'None of the selected contacts can be emailed. Choose others or a list.' : 'Choose at least one contact list.');
  }
  if (noConsent && (listPeople || eligible)) warnings.push(`${noConsent.toLocaleString('en-US')} contact(s) in the chosen lists withdrew marketing consent and are left out of this campaign.`);
  if (listPeople) warnings.push(`${listPeople.toLocaleString('en-US')} contact(s) from ${mailLists.map(l => `"${l.name}"${l.picked ? ` (${l.picked.toLocaleString('en-US')} chosen)` : ''}`).join(', ')} will be emailed one by one with Amazon SES.`);
  if (eligible) warnings.push(`${eligible} selected contact(s) will be emailed with Amazon SES.`);
  if (usesNames(row.subject, html)) warnings.push('Personalized with merge tags: each person sees their own name, and leads without a contact person see their business name (e.g. "Big Red Packaging team"). Anyone without a name sees the tag\'s default value.');
  if (contacts.length > eligible) warnings.push(`${contacts.length - eligible} selected contact(s) cannot be emailed and will be skipped.`);
  if (html && !UNSUB_TAG_RE.test(html)) problems.push('Add an unsubscribe link: tick "Add unsubscribe link" (Email content). Marketing email must let people unsubscribe.');
  // The email as a recipient gets it: every merge tag must be filled in (nothing like $[...]$ left).
  const hasOrgTag = /\$\[HF:ORGADDRESS\]\$/i.test(html);
  const orgAddress = hasOrgTag ? await sesCampaigns().orgAddressOf(ws(ctx)) : null;
  if (hasOrgTag && !orgAddress) problems.push('Add your business address in Email Campaigns → Settings → Amazon SES: the email uses $[HF:ORGADDRESS]$ (your postal address, which anti-spam laws ask for).');
  const sample = sesCampaigns().renderFor(row, { email: 'someone@example.com', first_name: 'Priya', last_name: 'Nair' },
    { orgAddress: orgAddress || (hasOrgTag ? 'address' : null), unsubscribeUrl: 'https://example.invalid/u', viewUrl: 'https://example.invalid/v' });
  if (sample.unresolved.length) problems.push(`These merge tags cannot be filled in: ${sample.unresolved.slice(0, 5).join(', ')}. Remove them or replace them with text.`);
  if (/href=["']https?:\/\/(www\.)?example\.(com|org|net)\b/i.test(html)) problems.push('Replace the sample link (example.com) with your own web page.');
  if (/<img[^>]+src=["'](?!https:\/\/|data:)/i.test(html)) warnings.push('Some images do not use https:// URLs; they may not show in mail clients.');
  if (!publicBaseUrl()) problems.push('The server needs a public https APP_BASE_URL: unsubscribe links and open/click tracking point to Marketech.ai.');
  warnings.push('Sent with Amazon SES at your account\'s sending rate. The sender address (or its domain) must be verified in Amazon SES, and the account must be out of the SES sandbox to email anyone.');

  // Deliverability: content that looks like spam, the bounce/complaint brake and the warm-up allowance.
  const dl = require('../ses/deliverability');
  for (const i of dl.contentReport({ subject: row.subject, html }).issues) warnings.push(`Deliverability: ${i.message}`);
  const hl = await dl.health(ws(ctx));
  if (hl.stopped) problems.push(hl.message);
  else if (hl.message) warnings.push(hl.message);
  if (row.from_email && (eligible || listPeople)) {
    const w = await dl.warmup(ws(ctx), dl.domainOf(row.from_email));
    const people = eligible + listPeople;
    if (w.cap !== null && people > (w.remaining || 0)) warnings.push(`Warm-up: ${w.domain} is on day ${w.day} of warm-up and may send ${w.cap} emails in 24 hours (${w.remaining} left now). This campaign sends ${w.remaining} now and the rest over the next days, automatically.`);
  }

  const cfg = await sesSettings.sesConfig(ws(ctx)).catch(() => null);
  if (!cfg) problems.push('Amazon SES is not set up: add the region and access keys in Email Campaigns → Settings → Amazon SES.');
  else if (checkSes && row.from_email && !PUBLIC_DOMAINS.test(row.from_email)) {
    try {
      const v = await require('../ses/sesClient').identityVerified(cfg, row.from_email);
      if (!v.verified) problems.push(`${row.from_email} is not verified in Amazon SES. Verify the address or its domain in the SES console, or use a verified sender.`);
    } catch (err) {
      problems.push(err.message);
    }
  }
  return { ready: problems.length === 0, problems, warnings };
}

async function validate(ctx, id) {
  return validateRow(ctx, await requireRow(ctx, id));
}

async function approve(ctx, id) {
  const row = await requireRow(ctx, id);
  if (row.status !== 'draft') throw httpError(409, row.status === 'approved' ? 'This version is already approved.' : `A ${row.status.replace('_', ' ')} campaign cannot be approved.`, 'NOT_APPROVABLE');
  const v = await validateRow(ctx, row);
  if (!v.ready) throw Object.assign(httpError(400, v.problems.join(' '), 'NOT_READY'), { details: v });
  const r = await run(
    "UPDATE mail_campaigns SET status = 'approved', approved_version = version, approved_by = ?, approved_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = ? AND workspace_id = ? AND status = 'draft' AND version = ?",
    [ctx.auth.userId, row.id, ws(ctx), row.version]
  );
  if (!r.changes) throw httpError(409, 'The campaign changed meanwhile. Reload and try again.', 'CONFLICT');
  await audit(ctx, 'mail.campaign_approved', { resourceType: 'mail_campaign', resourceId: row.id, metadata: { version: row.version } });
  return getOne(ctx, row.id);
}

// ------------------------------------------------------------------ sending (Amazon SES)

/**
 * Sends an approved campaign with Amazon SES. Claimed first (approved/failed → submitting), so it
 * runs once; the worker then emails the recipients (sesCampaigns). A failed send can be sent again:
 * it continues with the people not yet emailed, never emailing anyone twice.
 */
async function send(ctx, id, { confirm } = {}) {
  if (confirm !== true) throw httpError(400, 'Explicit confirmation (confirm: true) is required to send a campaign.', 'CONFIRMATION_REQUIRED');
  const row = await requireRow(ctx, id);
  await checkSender(ctx, row.from_email, row);
  if (!['approved', 'failed'].includes(row.status) || row.approved_version !== row.version) {
    const msg = { submitting: 'This campaign is being sent right now.', submitted: 'This campaign was already sent.' }[row.status] || 'Approve the campaign before sending it.';
    throw httpError(409, msg, row.status === 'submitted' ? 'ALREADY_SUBMITTED' : row.status === 'submitting' ? 'SUBMIT_IN_PROGRESS' : 'NOT_APPROVED');
  }
  // The approval must still be backed by an active member allowed to send, in an active workspace.
  const authProblem = await workerAuthorizationProblem(ws(ctx), row.approved_by, 'mail.send');
  if (authProblem) throw httpError(409, `${authProblem.message} Approve the campaign again.`, authProblem.code);
  const v = await validateRow(ctx, row);
  if (!v.ready) throw Object.assign(httpError(400, v.problems.join(' '), 'NOT_READY'), { details: v });

  const claim = await run(
    "UPDATE mail_campaigns SET status = 'submitting', submitted_by = ?, provider_code = NULL, provider_message = NULL, updated_at = UTC_TIMESTAMP() WHERE id = ? AND workspace_id = ? AND status IN ('approved', 'failed') AND approved_version = version AND version = ?",
    [ctx.auth.userId, row.id, ws(ctx), row.version]
  );
  if (!claim.changes) throw httpError(409, 'This campaign is being sent right now.', 'SUBMIT_IN_PROGRESS');
  await audit(ctx, 'mail.campaign_submit_started', { resourceType: 'mail_campaign', resourceId: row.id, metadata: { version: row.version } });
  try {
    await sesCampaigns().start(ctx, { ...row, submitted_by: ctx.auth.userId });
  } catch (err) {
    await run('UPDATE mail_campaigns SET status = ?, provider_code = ?, provider_message = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?',
      ['failed', String(err.code || 'ERROR').slice(0, 20), String(err.message || '').slice(0, 500), row.id]);
    await audit(ctx, 'mail.campaign_submit_failed', { resourceType: 'mail_campaign', resourceId: row.id, metadata: { code: err.code || null } });
    throw err;
  }
  return getOne(ctx, row.id);
}

/** Figures from Marketech.ai's own records (SES events arrive through SNS); a waiting part is started. */
/** Whether each link in the campaign email works (on request; SSRF-safe). */
async function checkLinks(ctx, id) {
  const row = await requireRow(ctx, id);
  const links = await require('../ses/deliverability').checkLinks(row.html_content || '');
  return { links, broken: links.filter(l => !l.ok).length };
}

async function refresh(ctx, id) {
  const row = await requireRow(ctx, id);
  if (row.provider !== 'ses') return getOne(ctx, row.id);
  if (row.status === 'submitting') await sesCampaigns().kick(ws(ctx), row.id).catch(() => false);
  const report = await sesCampaigns().report(row);
  await run('UPDATE mail_campaigns SET report_json = ?, last_checked_at = UTC_TIMESTAMP() WHERE id = ?', [JSON.stringify(report), row.id]);
  return getOne(ctx, row.id);
}

// ------------------------------------------------------------------ communication history

/**
 * Everything with one campaign recipient, for "Follow up → History": the emails sent to them and
 * received from them in this workspace (Sent Mail and Inbox), and the calls made to them from this
 * workspace (by email, or by the last 9 digits of their number), with each call's transcript as a
 * conversation when it was transcribed. Read only. For roles with mail.send.
 */
async function recipientHistory(ctx, id, { email, phone } = {}) {
  await requireRow(ctx, id);
  const addr = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr) || addr.length > 255) throw httpError(400, 'Give the recipient\'s email address.', 'VALIDATION_ERROR');
  const h = await personHistory(ws(ctx), { email: addr, phone, emailScope: mailAccess.emailScope(ctx, 'e') });
  await audit(ctx, 'mail.campaign_recipient_history_viewed', { resourceType: 'mail_campaign', resourceId: Number(id), metadata: { emails: h.emails.length, calls: h.calls.length } });
  return h;
}

/**
 * Every email to or from one person (Sent Mail and Inbox) and every follow-up call with them, made
 * from this workspace's campaigns or from their lead. Shared by a campaign's Follow up → History
 * and a lead's Follow-ups tab. Callers check access first.
 */
async function personHistory(workspaceId, { email, phone, leadId = null, emailScope = null } = {}) {
  const addr = String(email || '').trim().toLowerCase();
  const hasAddr = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr) && addr.length <= 255;
  const digits = String(phone || '').replace(/\D/g, '');
  const tail = digits.length >= 7 ? digits.slice(-9) : null;
  const emails = hasAddr ? await all(
    `SELECT id, sender, sender_email, recipient_email, recipient_name, subject, body, status, smtp_status, sent_at, received_at
     FROM emails e WHERE e.workspace_id = ? AND (LOWER(TRIM(e.recipient_email)) = ? OR LOWER(TRIM(e.sender_email)) = ?)${emailScope ? ` AND ${emailScope.sql}` : ''}
     ORDER BY COALESCE(e.received_at, e.sent_at) DESC, e.id DESC LIMIT 50`, [workspaceId, addr, addr, ...(emailScope ? emailScope.params : [])]) : [];
  const logs = require('../../calling/callLogService');
  const match = [];
  const params = [];
  if (hasAddr || tail) {
    const who = [hasAddr ? 'l.email = ?' : null, tail ? "RIGHT(REGEXP_REPLACE(l.phone, '[^0-9]', ''), 9) = ?" : null].filter(Boolean).join(' OR ');
    match.push(`(l.campaign_id IN (SELECT id FROM mail_campaigns WHERE workspace_id = ?) AND (${who}))`);
    params.push(workspaceId, ...(hasAddr ? [addr] : []), ...(tail ? [tail] : []));
  }
  if (leadId) {
    match.push('(l.lead_workspace_id = ? AND l.lead_id = ?)'); params.push(workspaceId, leadId);
    // Calls to this lead's number made by members of this workspace before calls were linked to leads
    // (e.g. with the 📞 in the Leads list): matched on the last 9 digits of the number.
    if (tail) {
      match.push(`(l.lead_id IS NULL AND l.campaign_id IS NULL AND RIGHT(REGEXP_REPLACE(l.phone, '[^0-9]', ''), 9) = ?
        AND l.user_id IN (SELECT user_id FROM workspace_members WHERE workspace_id = ? AND status = 'Active'))`);
      params.push(tail, workspaceId);
    }
  }
  const calls = match.length ? await all(`${logs.SELECT} WHERE ${match.join(' OR ')} ORDER BY l.started_at DESC, l.id DESC LIMIT 50`, params) : [];
  const text = v => String(v || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    emails: emails.map(e => {
      const inbound = String(e.sender_email || '').trim().toLowerCase() === addr;
      return { id: e.id, direction: inbound ? 'received' : 'sent', subject: e.subject || '(no subject)', status: e.status || null,
        at: inbound ? (e.received_at || e.sent_at) : (e.sent_at || e.received_at), preview: text(e.body).slice(0, 600) };
    }),
    // The conversation is the transcript text (empty unless the call was transcribed).
    calls: calls.map(r => ({ ...logs.present(r), campaignId: r.campaign_id || null, leadId: r.lead_id || null, followupId: r.followup_id || null, conversation: logs.conversation(r) }))
  };
}

// ------------------------------------------------------------------ unsubscribes

/**
 * Each email carries its recipient's own unsubscribe link to Marketech.ai's page for the campaign
 * (signed per campaign). The page asks to confirm (link scanners do not unsubscribe anyone), then adds
 * the address to the stop-list and marks it unsubscribed in every contact list. One-click
 * unsubscribe (List-Unsubscribe-Post) posts to the same address.
 */
const unsubSecret = () => process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || 'marketech-unsubscribe';
const unsubSig = (workspaceId, id) => crypto.createHmac('sha256', unsubSecret()).update(`campaign-unsubscribe:${workspaceId}:${id}`).digest('hex').slice(0, 32);
const unsubToken = row => `${row.id}-${unsubSig(row.workspace_id, row.id)}`;

/** The campaign of an unsubscribe token, and whether the address was one it went to. */
async function unsubscribeTarget(token, email) {
  const m = /^(\d{1,10})-([a-f0-9]{32})$/.exec(String(token || ''));
  const addr = String(email || '').trim().toLowerCase();
  if (!m || !addr || addr.length > 255 || !addr.includes('@')) return null;
  const row = await get('SELECT id, workspace_id FROM mail_campaigns WHERE id = ?', [Number(m[1])]);
  if (!row || !crypto.timingSafeEqual(Buffer.from(unsubSig(row.workspace_id, row.id)), Buffer.from(m[2]))) return null;
  const sentTo = await get('SELECT 1 AS x FROM mail_campaign_recipients WHERE campaign_id = ? AND email = ? LIMIT 1', [row.id, addr]);
  const known = sentTo || await get('SELECT 1 AS x FROM mail_contacts WHERE workspace_id = ? AND email = ? LIMIT 1', [row.workspace_id, addr]);
  if (!known) return null;
  return { workspaceId: row.workspace_id, campaignId: row.id, email: addr };
}

/** The public page's work: confirm (apply=false) or unsubscribe (apply=true). Null: link not valid. */
async function unsubscribeFromCampaign(token, email, { apply }) {
  const t = await unsubscribeTarget(token, email);
  if (!t) return null;
  if (apply) {
    await require('../productEmails/service').applyUnsubscribe(t.workspaceId, { email: t.email, leadId: null, source: 'campaign_link', reference: `campaign:${t.campaignId}` });
    await run(`UPDATE mail_list_members mm JOIN mail_contacts c ON c.id = mm.contact_id SET mm.status = 'unsubscribed'
      WHERE c.workspace_id = ? AND c.email = ?`, [t.workspaceId, t.email]);
  }
  const s = await get('SELECT 1 AS x FROM email_suppressions WHERE workspace_id = ? AND email = ?', [t.workspaceId, t.email]);
  return { unsubscribed: !!s, email: t.email };
}

// ------------------------------------------------------------------ recipients' activity

const PAGE_SIZE = 50;

/** Per-recipient activity (sent, opened, clicked, bounced, …) from Marketech.ai's records. */
async function recipientActivity(ctx, id, { activity, page = 1, q = '' } = {}) {
  if (!sesCampaigns().ACTIVITY_SQL[activity]) throw httpError(400, `Unknown activity. Use one of: ${Object.keys(sesCampaigns().ACTIVITY_SQL).join(', ')}.`, 'VALIDATION_ERROR');
  const row = await requireRow(ctx, id);
  const p = Math.max(1, Math.min(1000, parseInt(page, 10) || 1));
  if (row.provider !== 'ses' || !['submitted', 'submitting', 'failed'].includes(row.status)) return { available: false, reason: 'not_sent', recipients: [], page: 1, pageSize: PAGE_SIZE };
  const r = await sesCampaigns().activity(row, activity, p, PAGE_SIZE, q);
  const recipients = (await withLeadDetails(ws(ctx), r.recipients)).map(x => ({ ...x, name: x.name || x.contactName || null }));
  await audit(ctx, 'mail.campaign_recipients_viewed', { resourceType: 'mail_campaign', resourceId: row.id, metadata: { activity, page: p, count: recipients.length, searched: !!String(q || '').trim() } });
  return { available: true, recipients, page: p, pageSize: PAGE_SIZE, hasMore: r.hasMore };
}

const CLIENT_LABEL = { google_proxy: 'Gmail', yahoo_proxy: 'Yahoo Mail', outlook: 'Outlook', scanner: 'Security scanner (likely automatic)', unknown: null };

/**
 * Every click (or open) of one recipient of a sent campaign, newest first: when it happened, which link (clicks),
 * and the mail app when known. Two clicks on the same link within 10 seconds are one (a double click).
 */
async function recipientEvents(ctx, id, { email, type = 'clicked' } = {}) {
  if (!['clicked', 'opened'].includes(type)) throw httpError(400, 'Use type clicked or opened.', 'VALIDATION_ERROR');
  const addr = String(email || '').trim().toLowerCase();
  if (!addr || addr.length > 255) throw httpError(400, 'Choose a recipient.', 'VALIDATION_ERROR');
  const row = await requireRow(ctx, id);
  const r = await get('SELECT tracking_id FROM mail_campaign_recipients WHERE campaign_id = ? AND version = ? AND LOWER(email) = ? LIMIT 1', [row.id, row.version, addr]);
  if (!r) throw httpError(404, 'This person is not a recipient of this campaign.', 'NOT_FOUND');
  const events = r.tracking_id ? await all(`SELECT e.occurred_at, e.client_hint, e.detail, l.url FROM mail_events e LEFT JOIN mail_tracked_links l ON l.id = e.link_id AND l.workspace_id = e.workspace_id
      WHERE e.workspace_id = ? AND e.tracking_id = ? AND e.event_type = ? AND e.outcome = 'applied' ORDER BY e.occurred_at DESC, e.id DESC LIMIT 500`, [ws(ctx), r.tracking_id, type]) : [];
  const iso = v => (v instanceof Date ? v.toISOString() : (v ? new Date(String(v).replace(' ', 'T') + 'Z').toISOString() : null));
  await audit(ctx, 'mail.campaign_recipient_events_viewed', { resourceType: 'mail_campaign', resourceId: row.id, metadata: { type, count: events.length } });
  return { type, email: addr, events: events.map(e => ({ at: iso(e.occurred_at), url: type === 'clicked' ? (e.url || null) : null, link: type === 'clicked' ? (e.detail || e.url || null) : null, app: CLIENT_LABEL[e.client_hint] ?? null, likelyAutomatic: e.client_hint === 'scanner' })) };
}

/** Adds the matching lead's details (by email): business, contact person, phone, product and status. */
async function withLeadDetails(workspaceId, contacts) {
  const emails = [...new Set(contacts.map(c => String(c.email || '').trim().toLowerCase()).filter(Boolean))];
  const byEmail = new Map();
  if (emails.length) {
    const rows = await all(
      `SELECT l.id, l.name, l.company_name, l.phone, l.status, l.product_interest, LOWER(TRIM(l.email)) AS email, p.name AS product_name
       FROM leads l LEFT JOIN digital_products p ON p.workspace_id = l.workspace_id AND p.id = l.product_id
       WHERE l.workspace_id = ? AND LOWER(TRIM(l.email)) IN (${emails.map(() => '?').join(',')}) ORDER BY l.id DESC`,
      [workspaceId, ...emails]);
    for (const r of rows) if (!byEmail.has(r.email)) byEmail.set(r.email, r);
  }
  return contacts.map(c => {
    const l = byEmail.get(String(c.email || '').trim().toLowerCase());
    return {
      ...c,
      leadId: l ? l.id : null,
      company: (l && l.company_name) || c.company || null,
      contactName: (l && l.name) || c.name || null,
      phone: (l && l.phone) || c.phone || null,
      product: l ? (l.product_name || l.product_interest || null) : null,
      leadStatus: l ? l.status || null : null
    };
  });
}

module.exports = {
  recipientEvents,
  personHistory, checkLinks,
  unsubscribeTokenOf: row => unsubToken(row), recipientHistory, unsubscribeFromCampaign, list, getOne, create, update, duplicate, remove,
  getContacts, setContactLeads, removeContacts, leadOptions, audiences, listPickOptions, validate, approve, send, refresh, recipientActivity,
  picksOf, MAX_PICKS
};
