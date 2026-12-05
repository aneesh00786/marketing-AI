const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./helpers');

// Email campaign results: every click (and open) of one recipient, each with its own date and time and the link.
let W; let MEM; let camp; let tracking;
const tok = () => crypto.randomBytes(16).toString('hex');

test.before(async () => {
  await h.prepareDatabase();
  const { run } = h.db();
  W = await h.createWorkspace({ name: 'Click history' });
  MEM = await h.addMember(W.workspaceId, 'Member');
  camp = (await run("INSERT INTO mail_campaigns (workspace_id, name, status, provider, version, submitted_at, created_at, updated_at) VALUES (?, 'Spring', 'submitted', 'ses', 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP())", [W.workspaceId])).lastID;
  tracking = (await run("INSERT INTO mail_message_tracking (workspace_id, tracking_token, track_opens, track_clicks, delivery_status, status_rank, click_events, campaign_id, created_at, updated_at) VALUES (?, ?, 1, 1, 'delivered', 2, 3, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())", [W.workspaceId, tok(), camp])).lastID;
  await run("INSERT INTO mail_campaign_recipients (workspace_id, campaign_id, version, email, status, tracking_id, sent_at) VALUES (?, ?, 1, 'kim@kimco.io', 'sent', ?, UTC_TIMESTAMP())", [W.workspaceId, camp, tracking]);
  const link = (await run("INSERT INTO mail_tracked_links (workspace_id, tracking_id, link_token, url, url_hash, position) VALUES (?, ?, ?, 'https://shop.example.org/offer', ?, 1)", [W.workspaceId, tracking, tok(), tok() + tok()])).lastID;
  const ev = (type, at, hint, linkId) => run(`INSERT INTO mail_events (workspace_id, tracking_id, source, event_type, occurred_at, dedupe_key, link_id, detail, client_hint, outcome)
    VALUES (?, ?, 'smtp_link', ?, ?, ?, ?, ?, ?, 'applied')`, [W.workspaceId, tracking, type, at, tok() + tok(), linkId, linkId ? 'shop.example.org/offer' : null, hint]);
  await ev('clicked', '2026-11-30 07:27:10.000', 'unknown', link);
  await ev('clicked', '2026-12-01 09:05:42.000', 'outlook', link);
  await ev('clicked', '2026-12-02 15:30:00.000', 'scanner', link);
  await ev('opened', '2026-11-30 07:26:00.000', 'google_proxy', null);
});
test.after(() => h.shutdown());

const api = (who, q) => h.api('GET', `/api/v1/mail/campaigns/${camp}/recipients/events?${q}`, { token: who.token });

test('every click of a recipient is listed with its own date and time and the link, newest first; opens too', async () => {
  const r = await api(W, 'email=Kim%40kimco.io&type=clicked');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.events.map(e => e.at), ['2026-12-02T15:30:00.000Z', '2026-12-01T09:05:42.000Z', '2026-11-30T07:27:10.000Z']);
  assert.deepEqual([r.data.events[1].url, r.data.events[1].link, r.data.events[1].app], ['https://shop.example.org/offer', 'shop.example.org/offer', 'Outlook']);
  assert.equal(r.data.events[0].likelyAutomatic, true, 'a security scanner\'s click is marked');
  const o = await api(W, 'email=kim%40kimco.io&type=opened');
  assert.deepEqual([o.data.events.length, o.data.events[0].app, o.data.events[0].url], [1, 'Gmail', null]);
});

test('only people who may see campaign recipients; only recipients of that campaign; only clicks or opens', async () => {
  assert.equal((await api(MEM, 'email=kim%40kimco.io&type=clicked')).status, 403);
  assert.equal((await api(W, 'email=nobody%40example.org&type=clicked')).status, 404);
  assert.equal((await api(W, 'email=kim%40kimco.io&type=bounced')).status, 400);
  const other = await h.createWorkspace({ name: 'Other' });
  assert.equal((await api(other, 'email=kim%40kimco.io&type=clicked')).status, 404);
});
