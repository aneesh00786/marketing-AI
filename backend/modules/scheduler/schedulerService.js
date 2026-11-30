const { z } = require('zod');
const { run, get, all } = require('../../db/database');
const { audit } = require('../../lib/audit');
const time = require('../../lib/time');

/**
 * Scheduler: the workspace's calendar of demos, appointments, meetings, calls and tasks.
 *
 * Every event belongs to one workspace (always from the session). Times are UTC on the server; the browser sends and
 * shows them in the person's own time zone. Owners and Admins (members.manage) see and change every event; everyone
 * else sees the events they created or are assigned to, and changes those. An event linked to a lead needs the
 * person to be able to see that lead. Overlapping events for the same person are allowed but reported back
 * (conflicts), so the screen can warn.
 *
 * Lead follow-ups (a call, meeting, demo or appointment scheduled from Leads) are shown on the calendar too, read
 * from lead_followups (one source of truth): the same people see them as on the Leads page. They are changed through
 * the Leads follow-up API, which the Scheduler screen calls when one is moved or completed.
 */
const TYPES = ['demo', 'appointment', 'meeting', 'call', 'task', 'other'];
const STATUSES = ['scheduled', 'completed', 'cancelled', 'no_show'];
const MAX_RANGE_DAYS = 120;
const MAX_EVENTS = 1000;

const ws = ctx => ctx.auth.workspaceId;
const me = ctx => Number(ctx.auth.userId) || 0;
const seesAll = ctx => !!ctx.auth.capabilities?.has?.('members.manage');
function httpError(status, message, code) { return Object.assign(new Error(message), { status, code, expose: true }); }

const iso = z.string().refine(v => !Number.isNaN(Date.parse(v)) && /T|\d{2}:\d{2}/.test(v), 'Use a full date and time.');
const blank = s => z.preprocess(v => (v === '' ? null : v), s.nullable());
const eventSchema = z.object({
  title: z.string().trim().min(1, 'Enter a title.').max(200),
  type: z.enum(TYPES),
  start: iso,
  end: iso,
  allDay: z.boolean(),
  timezone: blank(z.string().max(64)),
  location: blank(z.string().trim().max(500)),
  description: blank(z.string().trim().max(5000)),
  leadId: blank(z.number().int().positive()),
  contactName: blank(z.string().trim().max(255)),
  contactEmail: blank(z.string().trim().max(255).email('Enter a valid email address.')),
  contactPhone: blank(z.string().trim().max(50)),
  assignedUserId: blank(z.number().int().positive()),
  status: z.enum(STATUSES),
  reminderMinutes: blank(z.number().int().min(0).max(10080))
}).partial().strict();

const sqlTime = v => time.toDbDateTime(new Date(v));
const isoOut = v => (v instanceof Date ? v.toISOString() : v ? new Date(`${String(v).replace(' ', 'T')}Z`).toISOString() : null);

const SELECT = `SELECT e.*, l.name AS lead_name, COALESCE(NULLIF(u.display_name, ''), u.email) AS assignee_name, COALESCE(NULLIF(c.display_name, ''), c.email) AS creator_name
  FROM scheduler_events e
  LEFT JOIN leads l ON l.id = e.lead_id AND l.workspace_id = e.workspace_id
  LEFT JOIN users u ON u.id = e.assigned_user_id
  LEFT JOIN users c ON c.id = e.created_by`;

function present(r, ctx) {
  return {
    id: r.id, title: r.title, type: r.event_type, start: isoOut(r.start_at), end: isoOut(r.end_at), allDay: !!Number(r.all_day), timezone: r.timezone || null,
    location: r.location || null, description: r.description || null,
    leadId: r.lead_id || null, leadName: r.lead_name || null,
    contactName: r.contact_name || null, contactEmail: r.contact_email || null, contactPhone: r.contact_phone || null,
    assignedUserId: r.assigned_user_id || null, assigneeName: r.assignee_name || null,
    status: r.status, reminderMinutes: r.reminder_minutes ?? null,
    createdBy: r.creator_name || null, createdAt: isoOut(r.created_at), updatedAt: isoOut(r.updated_at),
    canEdit: canEdit(ctx, r)
  };
}

const canEdit = (ctx, r) => seesAll(ctx) || Number(r.created_by) === me(ctx) || Number(r.assigned_user_id) === me(ctx);
const visibleSql = ctx => (seesAll(ctx) ? { sql: '1 = 1', params: [] } : { sql: '(e.created_by = ? OR e.assigned_user_id = ?)', params: [me(ctx), me(ctx)] });

/** Events overlapping [from, to), the person's own (or, for Owners/Admins, everyone's or one member's). */
async function listEvents(ctx, query = {}) {
  const from = Date.parse(query.from || '');
  const to = Date.parse(query.to || '');
  if (Number.isNaN(from) || Number.isNaN(to) || to <= from) throw httpError(400, 'Give a from and to time (ISO).', 'VALIDATION_ERROR');
  if ((to - from) / 864e5 > MAX_RANGE_DAYS) throw httpError(400, `Ask for at most ${MAX_RANGE_DAYS} days at a time.`, 'VALIDATION_ERROR');
  const vis = visibleSql(ctx);
  const where = ['e.workspace_id = ?', 'e.start_at < ?', 'e.end_at > ?', vis.sql];
  const params = [ws(ctx), sqlTime(to), sqlTime(from), ...vis.params];
  if (query.assignee === 'me') { where.push('(e.assigned_user_id = ? OR (e.assigned_user_id IS NULL AND e.created_by = ?))'); params.push(me(ctx), me(ctx)); }
  else if (query.assignee && seesAll(ctx)) { where.push('e.assigned_user_id = ?'); params.push(Number(query.assignee) || 0); }
  if (TYPES.includes(query.type)) { where.push('e.event_type = ?'); params.push(query.type); }
  if (query.leadId) { where.push('e.lead_id = ?'); params.push(Number(query.leadId) || 0); }
  if (query.includeCancelled !== '1') where.push("e.status <> 'cancelled'");
  const rows = await all(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY e.start_at, e.id LIMIT ${MAX_EVENTS + 1}`, params);
  // Plus the lead follow-ups in the same range (calls, meetings, demos, appointments scheduled from Leads).
  const followups = query.source === 'scheduler' ? [] : await listFollowups(ctx, query, from, to);
  const events = [...rows.slice(0, MAX_EVENTS).map(r => ({ ...present(r, ctx), source: 'scheduler' })), ...followups]
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return { events: events.slice(0, MAX_EVENTS), truncated: rows.length > MAX_EVENTS || events.length > MAX_EVENTS, types: TYPES, statuses: STATUSES };
}

// ---------------------------------------------------------------- lead follow-ups on the calendar
/** Scheduler type of a follow-up type (email, WhatsApp, SMS and general follow-ups are tasks). */
const FOLLOWUP_TO_TYPE = { call: 'call', meeting: 'meeting', demo: 'demo', appointment: 'appointment', email: 'task', whatsapp: 'task', sms: 'task', general: 'task' };
const TYPE_TO_FOLLOWUPS = { call: ['call'], meeting: ['meeting'], demo: ['demo'], appointment: ['appointment'], task: ['email', 'whatsapp', 'sms', 'general'], other: [] };
const followupMinutes = f => Number(f.duration_minutes) || (['meeting', 'demo', 'appointment'].includes(f.followup_type) ? 60 : 30);

async function listFollowups(ctx, query, from, to) {
  if (!ctx.auth.capabilities?.has?.('leads.view')) return [];
  if (query.type === 'other') return [];
  const vis = require('../../lib/leadAccess').visibleSql(ctx, 'l');
  const where = ['f.workspace_id = ?', 'f.due_at < ?', 'DATE_ADD(f.due_at, INTERVAL COALESCE(f.duration_minutes, 60) MINUTE) > ?', vis.sql,
    query.includeCancelled === '1' ? '1 = 1' : "f.status <> 'cancelled'"];
  const params = [ws(ctx), sqlTime(to), sqlTime(from), ...vis.params];
  if (!seesAll(ctx) || query.assignee === 'me') { where.push('(f.assigned_user_id = ? OR (f.assigned_user_id IS NULL AND f.created_by = ?))'); params.push(me(ctx), me(ctx)); }
  else if (query.assignee) { where.push('f.assigned_user_id = ?'); params.push(Number(query.assignee) || 0); }
  if (TYPES.includes(query.type)) { const t = TYPE_TO_FOLLOWUPS[query.type]; where.push(`f.followup_type IN (${t.map(() => '?').join(',')})`); params.push(...t); }
  if (query.leadId) { where.push('f.lead_id = ?'); params.push(Number(query.leadId) || 0); }
  const rows = await all(`SELECT f.*, l.name AS lead_name, l.email AS lead_email, l.phone AS lead_phone, COALESCE(NULLIF(u.display_name, ''), u.email) AS assignee_name
    FROM lead_followups f JOIN leads l ON l.id = f.lead_id AND l.workspace_id = f.workspace_id LEFT JOIN users u ON u.id = f.assigned_user_id
    WHERE ${where.join(' AND ')} ORDER BY f.due_at LIMIT ${MAX_EVENTS}`, params).catch(err => { if (err.code === 'ER_NO_SUCH_TABLE') return []; throw err; });
  const manage = ctx.auth.capabilities?.has?.('leads.manage');
  return rows.map(f => {
    const start = new Date(isoOut(f.due_at));
    return {
      id: `followup-${f.id}`, source: 'lead_followup', followupId: f.id, followupType: f.followup_type,
      title: f.title, type: FOLLOWUP_TO_TYPE[f.followup_type] || 'task', start: start.toISOString(), end: new Date(start.getTime() + followupMinutes(f) * 60000).toISOString(),
      allDay: false, timezone: null, location: null, description: f.description || null,
      leadId: f.lead_id, leadName: f.lead_name, contactName: f.lead_name, contactEmail: f.lead_email || null, contactPhone: f.lead_phone || null,
      assignedUserId: f.assigned_user_id || null, assigneeName: f.assignee_name || null,
      status: f.status === 'pending' ? 'scheduled' : f.status, reminderMinutes: f.reminder_minutes ?? null, durationMinutes: f.duration_minutes ?? null,
      // Changed through the Leads follow-up API, which checks the lead itself.
      canEdit: !!manage && (seesAll(ctx) || Number(f.assigned_user_id) === me(ctx) || Number(f.created_by) === me(ctx))
    };
  });
}

async function requireEvent(ctx, rawId) {
  const vis = visibleSql(ctx);
  const row = await get(`${SELECT} WHERE e.id = ? AND e.workspace_id = ? AND ${vis.sql}`, [Number(rawId) || 0, ws(ctx), ...vis.params]);
  if (!row) throw httpError(404, 'Event not found.', 'NOT_FOUND');
  return row;
}

/** Checks what the event points at: a lead the person may see, an active member of this workspace. */
async function checkLinks(ctx, v) {
  if (v.leadId) await require('../../lib/leadAccess').requireLeadAccess(ctx, v.leadId, 'view');
  if (v.assignedUserId) {
    const m = await get("SELECT 1 AS x FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND status = 'Active'", [ws(ctx), v.assignedUserId]);
    if (!m) throw httpError(400, 'Choose an active member of this workspace.', 'INVALID_ASSIGNEE');
    if (!seesAll(ctx) && v.assignedUserId !== me(ctx)) throw httpError(403, 'Only Owners and Admins can give events to other people.', 'FORBIDDEN');
  }
  if (v.timezone && !time.isValidTimeZone(v.timezone)) throw httpError(400, 'Unknown time zone.', 'VALIDATION_ERROR');
}

/** Other scheduled events of the same person that overlap (shown as a warning; nothing is refused). */
async function conflictsFor(ctx, { id = 0, start, end, assignee }) {
  if (!assignee) return [];
  const rows = await all(`SELECT id, title, start_at, end_at FROM scheduler_events WHERE workspace_id = ? AND id <> ? AND status = 'scheduled' AND all_day = 0
    AND (assigned_user_id = ? OR (assigned_user_id IS NULL AND created_by = ?)) AND start_at < ? AND end_at > ? ORDER BY start_at LIMIT 5`,
  [ws(ctx), id, assignee, assignee, end, start]);
  return rows.map(r => ({ id: r.id, title: r.title, start: isoOut(r.start_at), end: isoOut(r.end_at) }));
}

function times(v, current = {}) {
  const start = v.start !== undefined ? new Date(v.start) : current.start;
  let end = v.end !== undefined ? new Date(v.end) : current.end;
  const allDay = v.allDay !== undefined ? v.allDay : current.allDay;
  if (!start || !end) throw httpError(400, 'Give a start and an end.', 'VALIDATION_ERROR');
  if (end <= start) {
    if (allDay) end = new Date(start.getTime() + 864e5);
    else throw httpError(400, 'The end must be after the start.', 'VALIDATION_ERROR');
  }
  if ((end - start) / 864e5 > 31) throw httpError(400, 'An event can last at most 31 days.', 'VALIDATION_ERROR');
  return { start, end, allDay: !!allDay };
}

async function createEvent(ctx, input) {
  const v = eventSchema.parse(input || {});
  if (!v.title) throw httpError(400, 'Enter a title.', 'VALIDATION_ERROR');
  const t = times(v);
  await checkLinks(ctx, v);
  const assignee = v.assignedUserId ?? me(ctx);
  const ins = await run(`INSERT INTO scheduler_events (workspace_id, title, event_type, start_at, end_at, all_day, timezone, location, description, lead_id,
      contact_name, contact_email, contact_phone, assigned_user_id, status, reminder_minutes, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`, [
    ws(ctx), v.title, v.type || 'meeting', sqlTime(t.start), sqlTime(t.end), t.allDay ? 1 : 0, v.timezone ?? null, v.location ?? null, v.description ?? null,
    v.leadId ?? null, v.contactName ?? null, v.contactEmail ?? null, v.contactPhone ?? null, assignee, v.status || 'scheduled', v.reminderMinutes ?? null, me(ctx)]);
  await audit(ctx, 'scheduler.event_created', { resourceType: 'scheduler_event', resourceId: ins.lastID, metadata: { type: v.type || 'meeting', leadId: v.leadId || null } });
  const row = await requireEvent(ctx, ins.lastID);
  return { event: present(row, ctx), conflicts: t.allDay ? [] : await conflictsFor(ctx, { id: row.id, start: sqlTime(t.start), end: sqlTime(t.end), assignee }) };
}

const COLUMNS = { title: 'title', type: 'event_type', allDay: 'all_day', timezone: 'timezone', location: 'location', description: 'description', leadId: 'lead_id',
  contactName: 'contact_name', contactEmail: 'contact_email', contactPhone: 'contact_phone', assignedUserId: 'assigned_user_id', status: 'status', reminderMinutes: 'reminder_minutes' };

/** Edits an event (including a drag to a new time). Only Owners/Admins, its creator and its assignee may. */
async function updateEvent(ctx, rawId, input) {
  const row = await requireEvent(ctx, rawId);
  if (!canEdit(ctx, row)) throw httpError(403, 'Only its creator, the person it is for, or an Admin can change this event.', 'FORBIDDEN');
  const v = eventSchema.parse(input || {});
  const t = times(v, { start: new Date(isoOut(row.start_at)), end: new Date(isoOut(row.end_at)), allDay: !!Number(row.all_day) });
  await checkLinks(ctx, v);
  const sets = ['start_at = ?', 'end_at = ?', 'all_day = ?'];
  const params = [sqlTime(t.start), sqlTime(t.end), t.allDay ? 1 : 0];
  for (const [k, col] of Object.entries(COLUMNS)) {
    if (k === 'allDay' || v[k] === undefined) continue;
    sets.push(`${col} = ?`); params.push(v[k]);
  }
  await run(`UPDATE scheduler_events SET ${sets.join(', ')}, updated_at = UTC_TIMESTAMP() WHERE id = ? AND workspace_id = ?`, [...params, row.id, ws(ctx)]);
  await audit(ctx, 'scheduler.event_updated', { resourceType: 'scheduler_event', resourceId: row.id, metadata: { fields: Object.keys(v) } });
  const fresh = await requireEvent(ctx, row.id);
  const assignee = fresh.assigned_user_id || fresh.created_by;
  return { event: present(fresh, ctx), conflicts: t.allDay || fresh.status !== 'scheduled' ? [] : await conflictsFor(ctx, { id: fresh.id, start: sqlTime(t.start), end: sqlTime(t.end), assignee }) };
}

async function deleteEvent(ctx, rawId) {
  const row = await requireEvent(ctx, rawId);
  if (!canEdit(ctx, row)) throw httpError(403, 'Only its creator, the person it is for, or an Admin can delete this event.', 'FORBIDDEN');
  await run('DELETE FROM scheduler_events WHERE id = ? AND workspace_id = ?', [row.id, ws(ctx)]);
  await audit(ctx, 'scheduler.event_deleted', { resourceType: 'scheduler_event', resourceId: row.id, metadata: { type: row.event_type } });
  return { deleted: true };
}

/** People events can be given to (Owners/Admins: everyone active; others: themselves). */
async function team(ctx) {
  const rows = seesAll(ctx)
    ? await all("SELECT u.id, COALESCE(NULLIF(u.display_name, ''), u.email) AS name FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.status = 'Active' ORDER BY name", [ws(ctx)])
    : await all("SELECT u.id, COALESCE(NULLIF(u.display_name, ''), u.email) AS name FROM users u WHERE u.id = ?", [me(ctx)]);
  return { team: rows.map(r => ({ id: r.id, name: r.name })), canSeeAll: seesAll(ctx), me: me(ctx) };
}

module.exports = { TYPES, STATUSES, listEvents, createEvent, updateEvent, deleteEvent, team, requireEvent, present };
