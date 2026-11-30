const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

// Scheduler: the workspace calendar. Works in every workspace; members see their own events, Owners/Admins all.
const db = () => h.db();
let W; let MEM; let MEM2; let OTHER;
const api = (who, method, p, body) => h.api(method, `/api/v1/scheduler${p}`, { token: who.token, body });
const at = (days, hour = 10, min = 0) => { const d = new Date(Date.now() + days * 864e5); d.setUTCHours(hour, min, 0, 0); return d.toISOString(); };
const range = (from = -2, to = 10) => `from=${encodeURIComponent(at(from, 0))}&to=${encodeURIComponent(at(to, 0))}`;
const event = async (who, extra = {}) => {
  const r = await api(who, 'POST', '/events', { title: 'Demo for Kim', type: 'demo', start: at(1, 10), end: at(1, 11), ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};

test.before(async () => {
  await h.prepareDatabase();
  W = await h.createWorkspace({ name: 'Scheduler co' });
  MEM = await h.addMember(W.workspaceId, 'Member');
  MEM2 = await h.addMember(W.workspaceId, 'Member');
  OTHER = await h.createWorkspace({ name: 'Another co' });
});
test.after(() => h.shutdown());

test('any workspace can schedule (not only workspace 1); times are UTC and come back as ISO', async () => {
  const { event: e, conflicts } = await event(W, { location: 'https://meet.example.com/abc', contactName: 'Kim', contactEmail: 'kim@kimco.io', timezone: 'Asia/Kolkata', reminderMinutes: 30 });
  assert.deepEqual([e.type, e.start, e.end, e.allDay, e.status, e.timezone, e.reminderMinutes, e.canEdit], ['demo', at(1, 10), at(1, 11), false, 'scheduled', 'Asia/Kolkata', 30, true]);
  assert.deepEqual(conflicts, []);
  const list = (await api(W, 'GET', `/events?${range()}`)).data;
  assert.ok(list.events.some(x => x.id === e.id));
  assert.deepEqual(list.types, ['demo', 'appointment', 'meeting', 'call', 'task', 'other']);
  assert.equal((await api(OTHER, 'GET', `/events/${e.id}`)).status, 404, 'other workspaces never see it');
});

test('members see and change only their own events; Owners/Admins see all and can give events to others', async () => {
  const mine = (await event(MEM, { title: 'Mine' })).event;
  const theirs = (await event(MEM2, { title: 'Theirs' })).event;
  const seen = (await api(MEM, 'GET', `/events?${range()}`)).data.events.map(x => x.title);
  assert.ok(seen.includes('Mine') && !seen.includes('Theirs'));
  assert.equal((await api(MEM, 'PATCH', `/events/${theirs.id}`, { title: 'x' })).status, 404);
  assert.equal((await api(MEM, 'POST', '/events', { title: 'For you', type: 'call', start: at(2), end: at(2, 11), assignedUserId: MEM2.userId })).status, 403);
  const given = (await event(W, { title: 'Given to MEM', assignedUserId: MEM.userId })).event;
  assert.equal(given.assigneeName !== null, true);
  assert.ok((await api(MEM, 'GET', `/events?${range()}`)).data.events.some(x => x.id === given.id), 'the assignee sees it');
  assert.equal((await api(MEM, 'PATCH', `/events/${given.id}`, { status: 'completed' })).status, 200, 'the assignee can update it');
  const all = (await api(W, 'GET', `/events?${range()}`)).data.events.map(x => x.title);
  assert.ok(all.includes('Mine') && all.includes('Theirs'));
  assert.ok((await api(W, 'GET', `/events?${range()}&assignee=${MEM2.userId}`)).data.events.every(x => x.assignedUserId === MEM2.userId));
  assert.equal((await api(W, 'POST', '/events', { title: 'x', type: 'call', start: at(2), end: at(2, 11), assignedUserId: OTHER.userId })).data.code, 'INVALID_ASSIGNEE');
  void mine;
});

test('rescheduling (a drag) moves start and end; overlapping events are reported, not refused; cancelled ones are hidden by default', async () => {
  const a = (await event(MEM, { title: 'First', start: at(3, 9), end: at(3, 10) })).event;
  const b = await event(MEM, { title: 'Overlaps', start: at(3, 9, 30), end: at(3, 10, 30) });
  assert.deepEqual(b.conflicts.map(c => c.id), [a.id]);
  const moved = (await api(MEM, 'PATCH', `/events/${b.event.id}`, { start: at(3, 14), end: at(3, 15) })).data;
  assert.deepEqual([moved.event.start, moved.event.end, moved.conflicts.length], [at(3, 14), at(3, 15), 0]);
  await api(MEM, 'PATCH', `/events/${a.id}`, { status: 'cancelled' });
  assert.ok(!(await api(MEM, 'GET', `/events?${range()}`)).data.events.some(x => x.id === a.id));
  assert.ok((await api(MEM, 'GET', `/events?${range()}&includeCancelled=1`)).data.events.some(x => x.id === a.id));
});

test('invalid events are refused; all-day events get a full day', async () => {
  for (const body of [{ type: 'demo', start: at(1), end: at(1, 11) }, { title: 'x', type: 'party', start: at(1), end: at(1, 11) }, { title: 'x', type: 'call', start: at(1, 11), end: at(1, 10) },
    { title: 'x', type: 'call', start: 'soon', end: at(1) }, { title: 'x', type: 'call', start: at(1), end: at(40) }, { title: 'x', type: 'call', start: at(1), end: at(1, 11), contactEmail: 'nope' }]) {
    assert.equal((await api(MEM, 'POST', '/events', body)).status, 400, JSON.stringify(body));
  }
  const day = (await event(MEM, { title: 'Conference', type: 'other', allDay: true, start: at(5, 0), end: at(5, 0) })).event;
  assert.deepEqual([day.allDay, day.end], [true, at(6, 0)]);
  assert.equal((await api(W, 'GET', '/events?from=x&to=y')).status, 400);
  assert.equal((await api(W, 'GET', `/events?from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(200))}`)).status, 400, 'range capped');
});

test('a linked lead must be one the person can see; deleting needs the same rights as editing', async () => {
  const lead = (await db().run("INSERT INTO leads (workspace_id, name, email, status, owner_user_id, created_by_user_id, lead_source, created_at) VALUES (?, 'Kim Co', 'kim@kimco.io', 'New', ?, ?, 'manual', UTC_TIMESTAMP())", [W.workspaceId, MEM2.userId, MEM2.userId])).lastID;
  assert.equal((await api(MEM, 'POST', '/events', { title: 'x', type: 'demo', start: at(1), end: at(1, 11), leadId: lead })).status, 404, 'not their lead');
  const e = (await event(MEM2, { leadId: lead })).event;
  assert.equal(e.leadName, 'Kim Co');
  assert.ok((await api(MEM2, 'GET', `/events?${range()}&leadId=${lead}`)).data.events.some(x => x.id === e.id));
  assert.equal((await api(MEM, 'DELETE', `/events/${e.id}`)).status, 404);
  assert.equal((await api(MEM2, 'DELETE', `/events/${e.id}`)).status, 200);
});

test('a member without the Scheduler section is refused; events soon are in the bell', async () => {
  await db().run('UPDATE workspace_members SET module_access_json = ? WHERE workspace_id = ? AND user_id = ?', [JSON.stringify(['leads']), W.workspaceId, MEM2.userId]);
  assert.equal((await api(MEM2, 'GET', `/events?${range()}`)).data.code, 'MODULE_ACCESS_REQUIRED');
  await db().run('UPDATE workspace_members SET module_access_json = NULL WHERE workspace_id = ? AND user_id = ?', [W.workspaceId, MEM2.userId]);
  const soon = new Date(Date.now() + 2 * 3600e3);
  const e = (await event(MEM2, { title: 'Call with Lee', type: 'call', start: soon.toISOString(), end: new Date(soon.getTime() + 1800e3).toISOString() })).event;
  const bell = (await h.api('GET', '/api/v1/notifications', { token: MEM2.token })).data.notifications;
  const n = bell.find(x => x.link?.eventId === e.id);
  assert.ok(n, JSON.stringify(bell.map(x => x.title)));
  assert.deepEqual([n.kind, n.link.route], ['event_upcoming', 'appointments']);
});

test('calls, meetings, demos and appointments scheduled on a lead show on the Scheduler; done ones stay (marked completed), cancelled ones drop off', async () => {
  const lead = (await db().run("INSERT INTO leads (workspace_id, name, email, status, owner_user_id, created_by_user_id, lead_source, created_at) VALUES (?, 'Ravi Traders', 'ravi@ravi.io', 'New', ?, ?, 'manual', UTC_TIMESTAMP())", [W.workspaceId, MEM.userId, MEM.userId])).lastID;
  const fu = async (body) => {
    const r = await h.api('POST', `/api/v1/leads/${lead}/followups`, { token: MEM.token, body: { priority: 'medium', ...body } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data.followup;
  };
  const call = await fu({ title: 'Call Ravi', type: 'call', dueAt: at(2, 9) });
  const appt = await fu({ title: 'Site visit', type: 'appointment', dueAt: at(2, 12), durationMinutes: 90 });
  assert.equal(appt.durationMinutes, 90);
  const list = async (who, extra = '') => (await api(who, 'GET', `/events?${range()}${extra}`)).data.events;
  const mine = await list(MEM);
  const c = mine.find(x => x.id === `followup-${call.id}`);
  const a = mine.find(x => x.id === `followup-${appt.id}`);
  assert.ok(c && a, JSON.stringify(mine.map(x => x.id)));
  assert.deepEqual([c.source, c.type, c.followupType, c.leadName, c.start, c.end, c.canEdit], ['lead_followup', 'call', 'call', 'Ravi Traders', at(2, 9), at(2, 9, 30), true]);
  assert.deepEqual([a.type, a.start, a.end], ['appointment', at(2, 12), at(2, 13, 30)]);
  assert.ok(!(await list(MEM2)).some(x => x.source === 'lead_followup' && x.leadId === lead), 'not someone else\'s lead');
  assert.ok((await list(W)).some(x => x.id === `followup-${call.id}`), 'admins see all');
  assert.ok(!(await list(MEM, '&source=scheduler')).some(x => x.source === 'lead_followup'));
  await h.api('PATCH', `/api/v1/leads/${lead}/followups/${call.id}`, { token: MEM.token, body: { action: 'complete' } });
  await h.api('PATCH', `/api/v1/leads/${lead}/followups/${appt.id}`, { token: MEM.token, body: { dueAt: at(3, 15), durationMinutes: 45 } });
  const after = await list(MEM);
  assert.equal(after.find(x => x.id === `followup-${call.id}`)?.status, 'completed', 'done stays, marked completed');
  const moved = after.find(x => x.id === `followup-${appt.id}`);
  assert.deepEqual([moved.start, moved.end], [at(3, 15), at(3, 15, 45)]);
  await h.api('PATCH', `/api/v1/leads/${lead}/followups/${appt.id}`, { token: MEM.token, body: { action: 'cancel' } });
  assert.ok(!(await list(MEM)).some(x => x.id === `followup-${appt.id}`), 'cancelled drops off');
});
