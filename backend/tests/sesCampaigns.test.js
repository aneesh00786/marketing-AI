const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./helpers');

// Campaigns sent with Amazon SES. SES and SNS are local fakes behind the fetch mock (unmatched
// requests fail loudly): no real AWS call is made and nothing is ever sent.
const db = () => h.db();
process.env.APP_BASE_URL = 'https://app.marketech.test';
process.env.SES_SEND_INLINE = '0';

const sns = () => require('../modules/mail/ses/snsWebhook');
const sesCampaigns = () => require('../modules/mail/ses/sesCampaigns');

/** Fake SES v2: account, identities, outbound emails (each recorded with its decoded MIME). */
function fakeSes() {
  const s = { sent: [], calls: [], verified: new Set(['acme-co.io']), sendResponder: null, account: { SendingEnabled: true, ProductionAccessEnabled: true, SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 3 } } };
  s.routes = [{
    match: u => /^https:\/\/email\.[a-z0-9-]+\.amazonaws\.com\/v2\/email\//.test(u),
    respond: (url, init) => {
      const u = new URL(url);
      const auth = String(init.headers.Authorization || '');
      s.calls.push({ method: init.method, path: u.pathname, auth });
      if (!/^AWS4-HMAC-SHA256 Credential=AKIATESTKEY0000001\/\d{8}\/us-east-1\/ses\/aws4_request, SignedHeaders=[a-z;-]+, Signature=[a-f0-9]{64}$/.test(auth)) {
        return h.json(403, { message: 'The security token included in the request is invalid.' }, { 'x-amzn-ErrorType': 'UnrecognizedClientException' });
      }
      if (u.pathname === '/v2/email/account') return h.json(200, s.account);
      const idm = /^\/v2\/email\/identities\/(.+)$/.exec(u.pathname);
      if (idm) {
        const id = decodeURIComponent(idm[1]);
        return s.verified.has(id) ? h.json(200, { VerifiedForSendingStatus: true }) : h.json(404, { message: 'Not found' }, { 'x-amzn-ErrorType': 'NotFoundException' });
      }
      if (u.pathname === '/v2/email/outbound-emails' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        if (s.sendResponder) { const r = s.sendResponder(body); if (r) return r; }
        const raw = Buffer.from(body.Content.Raw.Data, 'base64').toString('utf8');
        const id = `0100${crypto.randomBytes(12).toString('hex')}-000000`;
        s.sent.push({ id, to: body.Destination.ToAddresses[0], from: body.FromEmailAddress, raw, configurationSet: body.ConfigurationSetName, tags: Object.fromEntries(body.EmailTags.map(t => [t.Name, t.Value])) });
        return h.json(200, { MessageId: id });
      }
      return h.json(404, { message: 'Unknown' });
    }
  }];
  return s;
}

// SNS signing key (the fake certificate URL returns its public key).
const snsKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const CERT_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:marketech-ses-events';
function signed(m) {
  const msg = { SignatureVersion: '2', SigningCertURL: CERT_URL, Timestamp: new Date().toISOString(), TopicArn: TOPIC, MessageId: crypto.randomUUID(), ...m };
  msg.Signature = crypto.createSign('RSA-SHA256').update(sns().stringToSign(msg)).sign(snsKeys.privateKey, 'base64');
  return msg;
}
const subscribeVisits = [];

let S;
let mock;
test.before(async () => {
  await h.prepareDatabase();
  process.env.APP_BASE_URL = 'https://app.marketech.test';
  sns().setFetchForTests(async url => {
    if (url === CERT_URL) return snsKeys.publicKey.export({ type: 'spki', format: 'pem' });
    if (url.startsWith('https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription')) { subscribeVisits.push(url); return '<ConfirmSubscriptionResponse/>'; }
    throw new Error(`unexpected fetch ${url}`);
  });
});
test.beforeEach(() => { S = fakeSes(); mock = h.mockFetch(S.routes); });
test.afterEach(() => mock.restore());
test.after(() => h.shutdown());

const capi = (ws, method, p, body) => h.api(method, `/api/v1/mail/campaigns${p}`, { token: ws.token, body });
const sapi = (ws, method, p, body) => h.api(method, `/api/v1/mail/ses${p}`, { token: ws.token, body });
const row = id => db().get('SELECT * FROM mail_campaigns WHERE id = ?', [id]);
const KEYS = { region: 'us-east-1', accessKeyId: 'AKIATESTKEY0000001', secretAccessKey: 'testSecretKey/abcdefghijklmnop1234', configurationSet: 'marketech-events', maxPerSecond: 50 };

async function sesWorkspace(name) {
  const ws = await h.createWorkspace({ name: `${name} ${Date.now()}` });
  const r = await sapi(ws, 'PUT', '/settings', KEYS);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // Everyone sends from their own confirmed addresses ("My sender email").
  for (const e of ['news@acme-co.io', 'support@thrivewoo.com', 'news@not-verified.io']) await h.verifiedSender(ws, ws.workspaceId, e);
  return ws;
}

/** A contact list whose people gave marketing consent (with method and evidence). */
async function consentedList(ws, people, name = 'Customers') {
  const list = await capi(ws, 'POST', '/contact-lists', { name, contacts: people });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  for (const p of people) {
    await db().run(`INSERT INTO leads (workspace_id, name, email, status, marketing_consent, marketing_consent_method, marketing_consent_evidence, marketing_consent_obtained_at, created_at, updated_at)
      VALUES (?, ?, ?, 'New', 'granted', 'web_form', 'Signed up on the website', '2026-10-01', UTC_TIMESTAMP(), UTC_TIMESTAMP())`, [ws.workspaceId, p.name, p.email.toLowerCase()]);
  }
  return list.data.list.id;
}

const CAMPAIGN = {
  name: 'November offer', subject: 'Hi {{first_name}}, our November offer', fromName: 'Acme', fromEmail: 'news@acme-co.io',
  html: '<p>Hello $[FNAME|there]$,</p><p>See <a href="https://acme-co.io/offer">the offer</a>.</p><p><a href="$[LI:UNSUBSCRIBE]$">Unsubscribe</a></p>',
};

async function sentCampaign(ws, people) {
  const listId = await consentedList(ws, people);
  const c = (await capi(ws, 'POST', '', { ...CAMPAIGN, mailListIds: [listId] })).data.campaign;
  const v = (await capi(ws, 'POST', `/${c.id}/validate`, {})).data.validation;
  assert.equal(v.ready, true, JSON.stringify(v));
  assert.equal((await capi(ws, 'POST', `/${c.id}/approve`, {})).status, 200);
  const s = await capi(ws, 'POST', `/${c.id}/send`, { confirm: true });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  return c;
}
const nextJob = ws => db().get("SELECT * FROM background_jobs WHERE workspace_id = ? AND job_type = 'ses_campaign_send' AND status = 'queued' ORDER BY id DESC LIMIT 1", [ws.workspaceId]);
async function runJobs(ws) {
  for (let i = 0; i < 10; i++) {
    const job = await nextJob(ws);
    if (!job) return;
    await db().run("UPDATE background_jobs SET status = 'running' WHERE id = ?", [job.id]);
    const out = await sesCampaigns().runSendJob(job); if (process.env.DEBUG_JOBS) console.log('JOB', JSON.stringify(out));
    await db().run("UPDATE background_jobs SET status = 'succeeded' WHERE id = ?", [job.id]);
  }
}

test('SES settings: the secret is stored encrypted and never returned; the connection test reads the account; SES needs keys first', async () => {
  const ws = await h.createWorkspace({ name: `SES settings ${Date.now()}` });
  assert.equal((await sapi(ws, 'GET', '/settings')).data.ses.configured, false, 'not set up until keys are saved');
  const saved = await sapi(ws, 'PUT', '/settings', KEYS);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.ses.configured, true);
  assert.equal(saved.data.ses.accessKeyId, 'AKIA…0001', 'masked');
  assert.ok(!JSON.stringify(saved.data).includes(KEYS.secretAccessKey), 'the secret is never returned');
  const stored = await db().get('SELECT ses_secret_ciphertext FROM mail_delivery_settings WHERE workspace_id = ?', [ws.workspaceId]);
  assert.ok(stored.ses_secret_ciphertext && !stored.ses_secret_ciphertext.includes(KEYS.secretAccessKey), 'encrypted at rest');
  assert.match(saved.data.ses.notificationUrl, /^https:\/\/app\.marketech\.test\/api\/v1\/mail\/t\/webhooks\/ses\/[a-f0-9]{32}$/);
  const t = await sapi(ws, 'POST', '/test', {});
  assert.equal(t.status, 200, JSON.stringify(t.data));
  assert.deepEqual([t.data.account.productionAccess, t.data.account.maxSendRate], [true, 14]);
  S.account.ProductionAccessEnabled = false;
  assert.match((await sapi(ws, 'POST', '/test', {})).data.message, /sandbox/);
  const other = await h.createWorkspace({ name: `SES other ${Date.now()}` });
  assert.equal((await sapi(other, 'GET', '/settings')).data.ses.configured, false, 'another workspace has its own settings');
});

test('SES send: each consented person gets one personalized email with their unsubscribe link and tracking; a retried job sends nobody twice', async () => {
  const ws = await sesWorkspace('SES send');
  const people = [{ name: 'Priya Nair', email: 'priya@shop.io' }, { name: 'Kerala Traders', company: 'Kerala Traders', email: 'info@kt.in' }, { name: 'Sam Lee', email: 'sam@shop.io' }];
  const c = await sentCampaign(ws, people);
  let r = await row(c.id);
  assert.deepEqual([r.status, r.submit_stage, r.provider, r.upload_total], ['submitting', 'ses_send', 'ses', 3]);
  await runJobs(ws);
  r = await row(c.id);
  assert.equal(r.status, 'submitted');
  assert.equal(S.sent.length, 3);
  assert.deepEqual(S.sent.map(x => x.to).sort(), ['info@kt.in', 'priya@shop.io', 'sam@shop.io']);
  const priya = S.sent.find(x => x.to === 'priya@shop.io');
  assert.equal(priya.from, 'news@acme-co.io');
  assert.equal(priya.configurationSet, 'marketech-events');
  assert.equal(priya.tags.marketech_campaign, String(c.id));
  assert.match(priya.raw, /Subject: Hi Priya, our November offer/);
  assert.match(priya.raw, /Hello Priya,/);
  assert.match(priya.raw, /List-Unsubscribe:\s+<https:\/\/app\.marketech\.test\/api\/v1\/mail\/unsubscribe\/c\/\d+-[a-f0-9]{32}\?e=priya%40shop\.io>/);
  assert.match(priya.raw, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.match(priya.raw.replace(/=\r?\n/g, ''), /\/api\/v1\/mail\/t\/o\/[a-f0-9]{32}\.gif/, 'open pixel');
  assert.match(priya.raw.replace(/=\r?\n/g, ''), /\/api\/v1\/mail\/t\/c\/[a-f0-9]{32}/, 'tracked link');
  assert.ok(!/\$\[/.test(priya.raw), 'no merge tags left');
  assert.match(S.sent.find(x => x.to === 'info@kt.in').raw, /Hello Kerala Traders team,/, 'a business without a contact person is greeted by its name');
  const report = JSON.parse(r.report_json);
  assert.deepEqual([report.provider, report.emails_sent_count, report.delivered_count, report.opens_count], ['ses', 3, 0, 0]);
  // A repeated job (e.g. after a worker restart) emails nobody again.
  const old = await db().get("SELECT * FROM background_jobs WHERE workspace_id = ? AND job_type = 'ses_campaign_send' ORDER BY id LIMIT 1", [ws.workspaceId]);
  await db().run("UPDATE mail_campaigns SET status = 'submitting', submit_stage = 'ses_send' WHERE id = ?", [c.id]);
  await sesCampaigns().runSendJob(old);
  assert.equal(S.sent.length, 3, 'never sent twice');
});

test('SES events through SNS: the subscription is confirmed; delivered, opens, clicks, bounces and complaints reach the report; bounces and complaints are stopped', async () => {
  const ws = await sesWorkspace('SES events');
  const people = ['a', 'b', 'c'].map(k => ({ name: `Person ${k.toUpperCase()}`, email: `${k}@shop.io` }));
  const c = await sentCampaign(ws, people);
  await runJobs(ws);
  const url = (await sapi(ws, 'GET', '/settings')).data.ses.notificationUrl.replace('https://app.marketech.test', '');
  const post = msg => h.api('POST', url, { rawBody: JSON.stringify(msg), headers: { 'content-type': 'text/plain; charset=UTF-8' } });
  // Subscription confirmation: confirmed by visiting Amazon's SubscribeURL; the topic is then the only one accepted.
  const conf = await post(signed({ Type: 'SubscriptionConfirmation', Token: 'tok', Message: 'confirm', SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=tok' }));
  assert.equal(conf.status, 200);
  assert.equal(subscribeVisits.length, 1);
  assert.equal((await sapi(ws, 'GET', '/settings')).data.ses.snsTopicArn, TOPIC);
  const msgId = to => S.sent.find(x => x.to === to).id;
  const event = (type, to, extra = {}) => signed({ Type: 'Notification', Message: JSON.stringify({ eventType: type, mail: { messageId: msgId(to), timestamp: new Date().toISOString(), destination: [to] }, ...extra }) });
  for (const to of ['a@shop.io', 'b@shop.io']) assert.equal((await post(event('Delivery', to, { delivery: { timestamp: new Date().toISOString() } }))).status, 200);
  const bounce = event('Bounce', 'c@shop.io', { bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'c@shop.io', diagnosticCode: '550 5.1.1 user unknown' }], timestamp: new Date().toISOString() } });
  assert.equal((await post(bounce)).status, 200);
  assert.equal((await post(bounce)).data, 'Already handled', 'each SNS message once');
  assert.equal((await post(event('Complaint', 'b@shop.io', { complaint: { complaintFeedbackType: 'abuse', timestamp: new Date().toISOString() } }))).status, 200);
  // Not verified, or from another topic: refused, nothing recorded.
  const forged = event('Delivery', 'c@shop.io');
  forged.Signature = Buffer.from('x'.repeat(256)).toString('base64');
  assert.equal((await post(forged)).status, 403);
  assert.equal((await post(signed({ Type: 'Notification', TopicArn: 'arn:aws:sns:us-east-1:999:other', Message: '{}' }))).status, 403);
  const badCert = event('Delivery', 'a@shop.io');
  badCert.SigningCertURL = 'https://evil.example.com/cert.pem';
  assert.equal((await post(badCert)).status, 403, 'certificates only from Amazon SNS hosts');
  // Opens and clicks: Marketech.ai's own pixel and links.
  const a = S.sent.find(x => x.to === 'a@shop.io').raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
  const pixel = /\/api\/v1\/mail\/t\/o\/([a-f0-9]{32})\.gif/.exec(a)[0];
  const link = /\/api\/v1\/mail\/t\/c\/([a-f0-9]{32})/.exec(a)[0];
  assert.equal((await h.api('GET', pixel)).status, 200);
  const click = await h.api('GET', link);
  assert.ok([301, 302, 303, 307].includes(click.status), String(click.status));
  // The report and the stop-list.
  const fresh = (await capi(ws, 'POST', `/${c.id}/refresh`, {})).data.campaign;
  const rep = fresh.report;
  assert.deepEqual([rep.emails_sent_count, rep.delivered_count, rep.opens_count, rep.unique_clicks_count, rep.hardbounce_count, rep.spams_count],
    [3, 2, 1, 1, 1, 1]);
  const stops = await db().all('SELECT email, reason FROM email_suppressions WHERE workspace_id = ? ORDER BY email', [ws.workspaceId]);
  assert.deepEqual(stops.map(x => [x.email, x.reason]), [['b@shop.io', 'complaint'], ['c@shop.io', 'bounced']]);
  // Per-recipient activity.
  const opened = await capi(ws, 'GET', `/${c.id}/recipients?activity=opened`);
  assert.equal(opened.status, 200, JSON.stringify(opened.data));
  assert.deepEqual(opened.data.recipients.map(x => x.email), ['a@shop.io']);
  const bounced = (await capi(ws, 'GET', `/${c.id}/recipients?activity=hard_bounced`)).data.recipients;
  assert.deepEqual(bounced.map(x => [x.email, x.reason]), [['c@shop.io', '550 5.1.1 user unknown']]);
  // Search within a group: by email (case-insensitive part), nothing for no match; LIKE wildcards are literal.
  const found = (await capi(ws, 'GET', `/${c.id}/recipients?activity=sent&q=${encodeURIComponent('B@SHOP')}`)).data.recipients;
  assert.deepEqual(found.map(x => x.email), ['b@shop.io']);
  assert.deepEqual((await capi(ws, 'GET', `/${c.id}/recipients?activity=sent&q=nobody`)).data.recipients, []);
  assert.deepEqual((await capi(ws, 'GET', `/${c.id}/recipients?activity=sent&q=%25`)).data.recipients, [], '% is searched as text');
});

test('SES stops on a hard refusal with SES\'s reason; Send again continues with the people not yet emailed', async () => {
  const ws = await sesWorkspace('SES paused');
  const people = ['p1', 'p2', 'p3'].map(k => ({ name: `Person ${k}`, email: `${k}@shop.io` }));
  const c = await sentCampaign(ws, people);
  let n = 0;
  S.sendResponder = () => (++n === 2 ? h.json(400, { message: 'Sending is paused for this account.' }, { 'x-amzn-ErrorType': 'SendingPausedException' }) : null);
  await runJobs(ws);
  let r = await row(c.id);
  assert.deepEqual([r.status, r.provider_code], ['failed', 'SendingPausedExcepti']);
  assert.match(r.provider_message, /Sending is paused.*Send again continues/s);
  assert.equal(S.sent.length, 1);
  S.sendResponder = null;
  assert.equal((await capi(ws, 'POST', `/${c.id}/send`, { confirm: true })).status, 200);
  await runJobs(ws);
  r = await row(c.id);
  assert.equal(r.status, 'submitted');
  assert.deepEqual(S.sent.map(x => x.to).sort(), ['p1@shop.io', 'p2@shop.io', 'p3@shop.io'], 'each person exactly once');
});

test('SES checks before approval: an unverified sender, no unsubscribe link and withdrawn consent are refused', async () => {
  const ws = await sesWorkspace('SES checks');
  const listId = await consentedList(ws, [{ name: 'Ann', email: 'ann@shop.io' }]);
  const check = async body => (await capi(ws, 'POST', `/${(await capi(ws, 'POST', '', { ...CAMPAIGN, mailListIds: [listId], ...body })).data.campaign.id}/validate`, {})).data.validation;
  assert.ok((await check({ fromEmail: 'news@not-verified.io' })).problems.some(p => /not verified in Amazon SES/.test(p)));
  assert.ok((await check({ html: '<p>Hello</p>' })).problems.some(p => /unsubscribe link/.test(p)));
  const cold = (await capi(ws, 'POST', '/contact-lists', { name: 'Cold', contacts: [{ name: 'X', email: 'x@cold.io' }] })).data.list.id;
  assert.ok(!(await check({ mailListIds: [cold] })).problems.some(p => /consent/.test(p)), 'no recorded consent is not required');
  await db().run("INSERT INTO leads (workspace_id, name, email, status, marketing_consent, created_at, updated_at) VALUES (?, 'X', 'x@cold.io', 'New', 'withdrawn', UTC_TIMESTAMP(), UTC_TIMESTAMP())", [ws.workspaceId]);
  assert.ok((await check({ mailListIds: [cold] })).problems.some(p => /withdrew marketing consent/.test(p)));
  const aud = await capi(ws, 'GET', '/audiences');
  assert.equal(aud.status, 200);
  assert.ok(aud.data.mailLists.some(l => l.id === listId));
});

// ------------------------------------------------------------------ $[LI:VIEWINBROWSER]$ and $[HF:ORGADDRESS]$

const TAGGED = {
  ...CAMPAIGN, name: 'Tagged',
  html: '<p style="text-align:right"><a href="$[LI:VIEWINBROWSER]$">View in browser</a></p><p>Hello $[FNAME|there]$,</p><p>Our offer.</p><p>$[HF:ORGADDRESS]$</p><p><a href="$[LI:UNSUBSCRIBE]$">Unsubscribe</a></p>'
};
const setAddress = (ws, address) => h.api('PUT', '/api/v1/business-profile', { token: ws.token, body: { address } });

test('merge tags: each recipient gets their own View in browser link and the business address; nothing unresolved is sent', async () => {
  const ws = await sesWorkspace('SES tags');
  const saved = await setAddress(ws, 'Level 2, 10 Marine Drive\nKochi 682031 & Co');
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.businessProfile.address, 'Level 2, 10 Marine Drive\nKochi 682031 & Co', 'saving only the address creates the profile');
  const people = [{ name: 'Priya Nair', email: 'priya@shop.io' }, { name: 'Sam Lee', email: 'sam@shop.io' }, { name: 'Ann Roy', email: 'ann@shop.io' }];
  const listId = await consentedList(ws, people);
  const c = (await capi(ws, 'POST', '', { ...TAGGED, mailListIds: [listId] })).data.campaign;
  const v = (await capi(ws, 'POST', `/${c.id}/validate`, {})).data.validation;
  assert.equal(v.ready, true, JSON.stringify(v.problems));
  await capi(ws, 'POST', `/${c.id}/approve`, {});
  assert.equal((await capi(ws, 'POST', `/${c.id}/send`, { confirm: true })).status, 200);
  await runJobs(ws);
  assert.equal(S.sent.length, 3);
  const decode = raw => raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
  const views = S.sent.map(x => {
    const raw = decode(x.raw);
    assert.ok(!/\$\[/.test(raw), `no merge tag left for ${x.to}`);
    assert.match(raw, /Level 2, 10 Marine Drive<br \/>Kochi 682031 &amp; Co/, 'the address, with its line break, escaped');
    return { to: x.to, url: /https:\/\/app\.marketech\.test(\/api\/v1\/mail\/view\/[a-f0-9]{32})/.exec(raw)[1] };
  });
  assert.equal(new Set(views.map(x => x.url)).size, 3, 'a unique View in browser link per recipient');
  // Each link shows that person's email: their name, their unsubscribe link, no open pixel.
  for (const vw of views) {
    const page = await h.api('GET', vw.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /sandbox/);
    const first = people.find(p => p.email === vw.to).name.split(' ')[0];
    assert.match(page.data, new RegExp(`Hello ${first},`));
    assert.ok(page.data.includes(`e=${encodeURIComponent(vw.to)}`), 'their own unsubscribe link');
    assert.ok(!/\/api\/v1\/mail\/t\/o\//.test(page.data), 'viewing it is not counted as an open');
    assert.ok(!/\$\[/.test(page.data));
  }
  assert.equal((await h.api('GET', `/api/v1/mail/view/${'0'.repeat(32)}`)).status, 404);
});

test('merge tags: without a business address the campaign cannot be approved, and a send stops before emailing anyone', async () => {
  const ws = await sesWorkspace('SES no address');
  const listId = await consentedList(ws, [{ name: 'Ann', email: 'ann@noaddr.io' }]);
  const c = (await capi(ws, 'POST', '', { ...TAGGED, mailListIds: [listId] })).data.campaign;
  const v = (await capi(ws, 'POST', `/${c.id}/validate`, {})).data.validation;
  assert.equal(v.ready, false);
  assert.ok(v.problems.some(p => /Add your business address in Email Campaigns → Settings → Amazon SES/.test(p)), JSON.stringify(v.problems));
  assert.equal((await capi(ws, 'POST', `/${c.id}/approve`, {})).status, 400);
  // Approved before the address was removed: the worker still emails nobody with an unfilled tag.
  await db().run("UPDATE mail_campaigns SET status = 'approved', approved_version = version, approved_by = ? WHERE id = ?", [ws.userId, c.id]);
  const row = await db().get('SELECT * FROM mail_campaigns WHERE id = ?', [c.id]);
  await sesCampaigns().start({ auth: { workspaceId: ws.workspaceId, userId: ws.userId } }, row);
  await runJobs(ws);
  const after = await db().get('SELECT * FROM mail_campaigns WHERE id = ?', [c.id]);
  assert.deepEqual([after.status, after.provider_code], ['failed', 'UNRESOLVED_TAGS']);
  assert.match(after.provider_message, /\$\[HF:ORGADDRESS\]\$/);
  assert.equal(S.sent.length, 0, 'nobody was emailed');
});

test('merge tags: a tag that cannot be filled in (e.g. from an old template) is refused at approval', async () => {
  const ws = await sesWorkspace('SES bad tag');
  await setAddress(ws, '1 Main St');
  const listId = await consentedList(ws, [{ name: 'Ann', email: 'ann@badtag.io' }]);
  const c = (await capi(ws, 'POST', '', { ...TAGGED, html: `${TAGGED.html}<a href="$[LI:UPDATEPROFILE]$">Update</a>`, mailListIds: [listId] })).data.campaign;
  const v = (await capi(ws, 'POST', `/${c.id}/validate`, {})).data.validation;
  assert.ok(v.problems.some(p => /These merge tags cannot be filled in: \$\[LI:UPDATEPROFILE\]\$/.test(p)), JSON.stringify(v.problems));
  assert.ok(!v.problems.some(p => /VIEWINBROWSER|ORGADDRESS/.test(p)), 'the supported tags are fine');
});

test('sender: SES gets the campaign\'s From (support@thrivewoo.com), never the signed-in user\'s address; no Reply-To; the log names the sender and no secret', async () => {
  const ws = await sesWorkspace('SES sender');
  // The signed-in user's own address is a (verified) Gmail address: it must never become the sender.
  await db().run('UPDATE users SET email = ? WHERE id = ?', [`aneesh00786+${ws.userId}@gmail.com`, ws.userId]);
  S.verified.add('thrivewoo.com');
  const listId = await consentedList(ws, [{ name: 'Priya Nair', email: 'priya@shop.io' }]);
  const c = (await capi(ws, 'POST', '', { ...CAMPAIGN, fromName: 'ThriveWoo', fromEmail: 'support@thrivewoo.com', mailListIds: [listId] })).data.campaign;
  assert.equal((await capi(ws, 'POST', `/${c.id}/approve`, {})).status, 200);
  assert.equal((await capi(ws, 'POST', `/${c.id}/send`, { confirm: true })).status, 200);
  const logs = [];
  const info = console.info;
  console.info = (...a) => logs.push(a.join(' '));
  try { await runJobs(ws); } finally { console.info = info; }
  assert.equal(S.sent.length, 1);
  assert.equal(S.sent[0].from, 'support@thrivewoo.com', 'FromEmailAddress sent to SES');
  assert.match(S.sent[0].raw, /^From: ThriveWoo <support@thrivewoo\.com>$/m, 'the From header');
  assert.doesNotMatch(S.sent[0].raw, /^Reply-To:/mi, 'no Reply-To is set');
  assert.doesNotMatch(S.sent[0].raw, /aneesh00786/i, 'the signed-in user\'s address appears nowhere');
  const line = logs.find(l => l.startsWith('[ses] ') && l.includes('"send_part"'));
  assert.ok(line, 'one log line per part');
  const logged = JSON.parse(line.slice(6));
  assert.deepEqual([logged.workspaceId, logged.campaignId, logged.configuredFrom, logged.sesFrom, logged.replyTo], [ws.workspaceId, c.id, 'support@thrivewoo.com', 'support@thrivewoo.com', null]);
  assert.match(logged.operation, /outbound-emails/);
  assert.ok(!logs.join('\n').includes(KEYS.secretAccessKey) && !logs.join('\n').includes(KEYS.accessKeyId), 'no AWS keys in the logs');
});

test('SES sandbox: the recipient SES refuses as "not verified" is named as the recipient; once verified, Send again emails them', async () => {
  const ws = await sesWorkspace('SES sandbox');
  S.verified.add('thrivewoo.com');
  const listId = await consentedList(ws, [{ name: 'Aneesh', email: 'aneesh00786@gmail.com' }]);
  const c = (await capi(ws, 'POST', '', { ...CAMPAIGN, fromEmail: 'support@thrivewoo.com', mailListIds: [listId] })).data.campaign;
  assert.equal((await capi(ws, 'POST', `/${c.id}/approve`, {})).status, 200);
  assert.equal((await capi(ws, 'POST', `/${c.id}/send`, { confirm: true })).status, 200);
  S.sendResponder = body => h.json(400, { message: `Email address is not verified. The following identities failed the check in region AP-SOUTHEAST-4: ${body.Destination.ToAddresses[0]}` }, { 'x-amzn-ErrorType': 'MessageRejected' });
  await runJobs(ws);
  let r = await row(c.id);
  assert.equal(r.status, 'failed', 'nobody accepted: not sent');
  assert.match(r.provider_message, /aneesh00786@gmail\.com is the recipient, not the sender support@thrivewoo\.com: the SES account is in the sandbox in ap-southeast-4/);
  // The address is verified in SES now: Send again tries the refused person again.
  S.sendResponder = null;
  assert.equal((await capi(ws, 'POST', `/${c.id}/send`, { confirm: true })).status, 200);
  await runJobs(ws);
  r = await row(c.id);
  assert.equal(r.status, 'submitted');
  assert.deepEqual(S.sent.map(x => [x.to, x.from]), [['aneesh00786@gmail.com', 'support@thrivewoo.com']]);
  assert.equal(sesCampaigns().explainNotVerified('Amazon SES: Email address is not verified. The following identities failed the check in region US-EAST-1: support@thrivewoo.com', 'support@thrivewoo.com'),
    'Amazon SES: Email address is not verified. The following identities failed the check in region US-EAST-1: support@thrivewoo.com', 'a sender refusal is left as SES said it');
});

test('Send again: refused people are tried again; anyone sent or with an unclear outcome is never emailed twice', async () => {
  const ws = await sesWorkspace('SES retry');
  const people = ['a', 'b', 'c'].map(k => ({ name: k.toUpperCase(), email: `${k}@shop.io` }));
  const c = await sentCampaign(ws, people);
  S.sendResponder = () => h.json(400, { message: 'Email address is not verified.' }, { 'x-amzn-ErrorType': 'MessageRejected' });
  await runJobs(ws);
  assert.equal((await row(c.id)).status, 'failed');
  // Earlier outcomes kept from before: b was sent, c's outcome was unclear.
  await db().run("UPDATE mail_campaign_recipients SET status = 'sent' WHERE campaign_id = ? AND email = 'b@shop.io'", [c.id]);
  await db().run("UPDATE mail_campaign_recipients SET status = 'unknown' WHERE campaign_id = ? AND email = 'c@shop.io'", [c.id]);
  S.sendResponder = null;
  assert.equal((await capi(ws, 'POST', `/${c.id}/send`, { confirm: true })).status, 200);
  await runJobs(ws);
  assert.deepEqual(S.sent.map(x => x.to), ['a@shop.io'], 'only the refused person');
  const rec = await db().all('SELECT email, status FROM mail_campaign_recipients WHERE campaign_id = ? ORDER BY email', [c.id]);
  assert.deepEqual(rec.map(x => [x.email, x.status]), [['a@shop.io', 'sent'], ['b@shop.io', 'sent'], ['c@shop.io', 'unknown']]);
  assert.equal((await row(c.id)).status, 'submitted');
});

test('SNS topic: a topic in another region than SES is flagged; "Use a new topic" (or a new region) lets a new topic be confirmed; reports received are counted', async () => {
  const ws = await sesWorkspace('SES topic');
  const url = (await sapi(ws, 'GET', '/settings')).data.ses.notificationUrl.replace('https://app.marketech.test', '');
  const post = msg => h.api('POST', url, { rawBody: JSON.stringify(msg), headers: { 'content-type': 'text/plain; charset=UTF-8' } });
  const confirm = topic => post(signed({ Type: 'SubscriptionConfirmation', TopicArn: topic, Token: 'tok', Message: 'confirm', SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=tok' }));
  // Confirmed a us-east-1 topic, then SES moved to ap-southeast-4: flagged, and the new topic is refused (logged).
  assert.equal((await confirm(TOPIC)).status, 200);
  await db().run("UPDATE mail_delivery_settings SET ses_region = 'ap-southeast-4' WHERE workspace_id = ?", [ws.workspaceId]);
  let s = (await sapi(ws, 'GET', '/settings')).data.ses;
  assert.deepEqual([s.snsTopicRegion, s.snsRegionMismatch, s.eventsReceived], ['us-east-1', true, 0]);
  const MEL = 'arn:aws:sns:ap-southeast-4:123456789012:marketech-ses-events';
  const warns = [];
  const warn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try { assert.equal((await confirm(MEL)).status, 403); } finally { console.warn = warn; }
  assert.ok(warns.some(w => w.includes('Unknown topic') && w.includes(MEL)), 'the refusal is logged with both topics');
  // "Use a new topic": the new topic is confirmed and matches the SES region.
  assert.equal((await sapi(ws, 'PUT', '/settings', { forgetSnsTopic: true })).data.ses.snsTopicArn, null);
  assert.equal((await confirm(MEL)).status, 200);
  s = (await sapi(ws, 'GET', '/settings')).data.ses;
  assert.deepEqual([s.snsTopicArn, s.snsRegionMismatch], [MEL, false]);
  assert.equal((await post(signed({ Type: 'Notification', TopicArn: MEL, Message: JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'none' } }) }))).status, 200);
  s = (await sapi(ws, 'GET', '/settings')).data.ses;
  assert.equal(s.eventsReceived, 1);
  assert.ok(s.lastEventAt);
  // Changing the SES region forgets the topic too (it has to be in the new region).
  assert.equal((await sapi(ws, 'PUT', '/settings', { region: 'eu-west-1' })).data.ses.snsTopicArn, null);
});

// ------------------------------------------------------------------ deliverability

const dl = () => require('../modules/mail/ses/deliverability');

test('deliverability: the content check flags spam signals; a clean email passes', () => {
  const bad = dl().contentReport({
    subject: 'RE: FREE MONEY NOW!!!',
    html: '<img src="https://x.io/banner.png"><p>Click here</p><a href="https://bit.ly/abc">go</a> <a href="http://acme-co.io">acme</a> <a href="https://evil.example.net/login">www.mybank.com</a>'
  });
  const codes = bad.issues.map(i => i.code);
  for (const c of ['IMAGE_HEAVY', 'IMAGE_ALT', 'SHORTENER', 'HTTP_LINK', 'MISLEADING_LINK', 'SPAM_WORDS', 'SUBJECT_CAPS', 'SUBJECT_PUNCT', 'SUBJECT_FAKE_REPLY', 'NO_ADDRESS']) assert.ok(codes.includes(c), `${c} in ${codes}`);
  const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
  const good = dl().contentReport({ subject: 'Your November catalogue', html: `<p>${words}</p><img src="https://acme-co.io/a.png" alt="Product"><a href="https://www.acme-co.io/offer">acme-co.io/offer</a><p>$[HF:ORGADDRESS]$ <a href="$[LI:UNSUBSCRIBE]$">Unsubscribe</a></p>` });
  assert.deepEqual(good.issues, []);
});

test('deliverability: every email has one-click List-Unsubscribe headers, and the one-click POST unsubscribes', async () => {
  const ws = await sesWorkspace('SES headers');
  const c = await sentCampaign(ws, [{ name: 'Una', email: 'una@shop.io' }]);
  await runJobs(ws);
  const raw = S.sent[0].raw;
  const lu = /^List-Unsubscribe:\s*<([^>]+)>/m.exec(raw.replace(/\r?\n\s+/g, ' '));
  assert.ok(lu, 'List-Unsubscribe header');
  assert.match(raw, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
  assert.match(raw, /^From: Acme <news@acme-co\.io>$/m);
  const u = new URL(lu[1]);
  const res = await h.api('POST', u.pathname + u.search, { rawBody: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.status, 200);
  assert.ok(await db().get("SELECT 1 FROM email_suppressions WHERE workspace_id = ? AND email = 'una@shop.io' AND reason = 'unsubscribed'", [ws.workspaceId]));
  assert.ok(c.id);
});

test('deliverability: warm-up sends only today\'s allowance and continues by itself; it can be turned off', async () => {
  process.env.SES_WARMUP_START = '2';
  try {
    const ws = await sesWorkspace('SES warmup');
    const c = await sentCampaign(ws, ['a', 'b', 'c', 'd'].map(k => ({ name: k, email: `${k}@shop.io` })));
    await runJobs(ws);
    assert.equal(S.sent.length, 2, 'day 1 allowance');
    let r = await row(c.id);
    assert.deepEqual([r.status, r.zoho_status], ['submitting', 'Paused (warm-up)']);
    assert.match(r.provider_message, /Warm-up: acme-co\.io may send 2 emails a day on day 1.*sent automatically from/);
    const job = await db().get("SELECT run_at FROM background_jobs WHERE workspace_id = ? AND job_type = 'ses_campaign_send' AND status = 'queued'", [ws.workspaceId]);
    assert.ok(new Date(`${String(job.run_at instanceof Date ? job.run_at.toISOString() : job.run_at)}`).getTime() > Date.now() + 10 * 60000, 'continues later');
    const s = (await sapi(ws, 'GET', '/settings')).data.ses;
    assert.equal(s.warmupEnabled, true);
    // Turned off (a domain already warmed up elsewhere): the rest go out.
    assert.equal((await sapi(ws, 'PUT', '/settings', { warmupEnabled: false })).data.ses.warmupEnabled, false);
    await db().run("UPDATE background_jobs SET run_at = UTC_TIMESTAMP() WHERE workspace_id = ? AND status = 'queued'", [ws.workspaceId]);
    await runJobs(ws);
    r = await row(c.id);
    assert.equal(r.status, 'submitted');
    assert.equal(S.sent.length, 4, 'everyone exactly once');
  } finally { delete process.env.SES_WARMUP_START; }
});

test('deliverability: at SES\'s pause levels of bounces, sending is paused and new campaigns cannot be approved', async () => {
  process.env.SES_HEALTH_MIN_SENT = '3';
  try {
    const ws = await sesWorkspace('SES health');
    const people = ['a', 'b', 'c', 'd'].map(k => ({ name: k, email: `${k}@shop.io` }));
    const c = await sentCampaign(ws, people);
    await runJobs(ws);
    await db().run("UPDATE mail_message_tracking SET bounced_at = UTC_TIMESTAMP() WHERE campaign_id = ? LIMIT 1", [c.id]);
    const hl = await dl().health(ws.workspaceId);
    assert.deepEqual([hl.sent, hl.bounceRate, hl.level, hl.stopped], [4, 25, 'critical', true]);
    const listId = await consentedList(ws, [{ name: 'E', email: 'e@shop.io' }], 'More');
    const c2 = (await capi(ws, 'POST', '', { ...CAMPAIGN, mailListIds: [listId] })).data.campaign;
    const v = (await capi(ws, 'POST', `/${c2.id}/validate`, {})).data.validation;
    assert.equal(v.ready, false);
    assert.ok(v.problems.some(p => /Sending is paused: .*bounce rate 25%/.test(p)), JSON.stringify(v.problems));
    // A campaign already sending stops before emailing anyone else.
    await db().run("UPDATE mail_campaigns SET status = 'approved', approved_version = version, approved_by = ? WHERE id = ?", [ws.userId, c2.id]);
    await db().run("UPDATE mail_campaigns SET status = 'submitting', submit_stage = 'ses_send', provider = 'ses' WHERE id = ?", [c2.id]);
    await sesCampaigns().prepare(ws.ctx, await row(c2.id));
    const out = await sesCampaigns().runSendJob({ workspace_id: ws.workspaceId, payload_json: JSON.stringify({ campaignId: c2.id, version: (await row(c2.id)).version, part: 0 }) });
    assert.deepEqual(out, { stopped: true, code: 'HEALTH_PAUSE' });
    assert.equal(S.sent.length, 4, 'nobody else emailed');
  } finally { delete process.env.SES_HEALTH_MIN_SENT; }
});

test('deliverability dashboard: rates from the workspace\'s own records only; delivered is never called inbox', async () => {
  const ws = await sesWorkspace('SES dash');
  const c = await sentCampaign(ws, [{ name: 'G', email: 'g1@gmail.com' }, { name: 'G2', email: 'g2@gmail.com' }, { name: 'B', email: 'b@shop.io' }, { name: 'X', email: 'x@shop.io' }]);
  S.sendResponder = body => (body.Destination.ToAddresses[0] === 'x@shop.io' ? h.json(400, { message: 'Rejected' }, { 'x-amzn-ErrorType': 'MessageRejected' }) : null);
  await runJobs(ws);
  await db().run("UPDATE mail_message_tracking SET delivered_at = UTC_TIMESTAMP() WHERE campaign_id = ?", [c.id]);
  await db().run("UPDATE mail_message_tracking t JOIN mail_campaign_recipients r ON r.id = t.campaign_recipient_id SET t.complained_at = UTC_TIMESTAMP() WHERE r.email = 'g1@gmail.com' AND r.campaign_id = ?", [c.id]);
  await db().run("INSERT INTO email_suppressions (workspace_id, email, reason, source, created_at) VALUES (?, 'b@shop.io', 'unsubscribed', 'campaign_link', UTC_TIMESTAMP() + INTERVAL 1 SECOND)", [ws.workspaceId]);
  const d = (await sapi(ws, 'GET', '/deliverability?days=30')).data;
  assert.deepEqual([d.totals.attempted, d.totals.sent, d.totals.delivered, d.totals.rejected, d.totals.complaints, d.totals.unsubscribes], [4, 3, 3, 1, 1, 1]);
  assert.deepEqual([d.rates.delivery, d.rates.rejection, d.rates.complaint, d.rates.unsubscribe], [100, 25, 33.33, 33.33]);
  assert.equal(d.receivers[0].receiver, 'Gmail');
  assert.equal(d.daily.length, 30);
  assert.equal(d.gmailReputation.available, false);
  assert.match(d.note, /may still be in the spam folder/);
  assert.equal(d.warmups[0].domain, 'acme-co.io');
  const other = await sesWorkspace('SES dash other');
  assert.equal((await sapi(other, 'GET', '/deliverability')).data.totals.sent, 0, 'another workspace sees nothing');
});

test('deliverability: links are checked on request (broken ones reported); campaign approval stays offline', async () => {
  const ws = await sesWorkspace('SES links');
  const listId = await consentedList(ws, [{ name: 'L', email: 'l@shop.io' }]);
  const c = (await capi(ws, 'POST', '', { ...CAMPAIGN, html: '<p>Hi</p><a href="https://acme-co.io/ok">ok</a> <a href="https://acme-co.io/gone">gone</a> <a href="$[LI:UNSUBSCRIBE]$">Unsubscribe</a>', mailListIds: [listId] })).data.campaign;
  dl().setLinkFetcherForTests(async url => ({ status: url.endsWith('/gone') ? 404 : 200 }));
  try {
    const r = await capi(ws, 'POST', `/${c.id}/check-links`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.broken, 1);
    assert.deepEqual(r.data.links.map(l => [l.url, l.ok]), [['https://acme-co.io/ok', true], ['https://acme-co.io/gone', false]]);
  } finally { dl().setLinkFetcherForTests(null); }
});

test('consent: contacts need no recorded consent (Zoho-imported or not); a lead who withdrew is left out', async () => {
  const ws = await sesWorkspace('SES no consent needed');
  const list = (await capi(ws, 'POST', '/contact-lists', { name: 'List', contacts: [{ name: 'Zed', email: 'zed@shop.io' }, { name: 'Con', email: 'con@shop.io' }, { name: 'Wit', email: 'wit@shop.io' }] })).data.list;
  await db().run("UPDATE mail_contacts SET source = 'zoho' WHERE workspace_id = ? AND email = 'zed@shop.io'", [ws.workspaceId]);
  await db().run("INSERT INTO leads (workspace_id, name, email, status, marketing_consent, created_at, updated_at) VALUES (?, 'Wit', 'wit@shop.io', 'New', 'withdrawn', UTC_TIMESTAMP(), UTC_TIMESTAMP())", [ws.workspaceId]);
  const recipients = require('../modules/mail/contacts/recipients');
  assert.deepEqual((await recipients.reachable(ws.workspaceId, list.id)).map(r => r.email).sort(), ['con@shop.io', 'zed@shop.io']);
  assert.equal(await recipients.withoutConsent(ws.workspaceId, list.id), 1);
});

test('opens: Opened counts only real opens (the open image); a click alone does not count as an open', async () => {
  const ws = await sesWorkspace('SES click open');
  const c = await sentCampaign(ws, [{ name: 'Cleo', email: 'cleo@shop.io' }]);
  await runJobs(ws);
  const raw = S.sent[0].raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
  const htmlPart = raw.slice(raw.indexOf('Content-Type: text/html'));
  assert.ok(htmlPart.indexOf('/api/v1/mail/t/o/') < htmlPart.indexOf('/api/v1/mail/t/c/'), 'the open image comes before the links (Gmail clips long email)');
  assert.equal((await h.api('GET', raw.match(/\/api\/v1\/mail\/t\/c\/[a-f0-9]{32}/)[0])).status, 302);
  let rep = (await capi(ws, 'POST', `/${c.id}/refresh`, {})).data.campaign.report;
  assert.deepEqual([rep.unique_clicks_count, rep.opens_count], [1, 0]);
  assert.equal((await h.api('GET', raw.match(/\/api\/v1\/mail\/t\/o\/[a-f0-9]{32}\.gif/)[0])).status, 200);
  rep = (await capi(ws, 'POST', `/${c.id}/refresh`, {})).data.campaign.report;
  assert.deepEqual([rep.unique_clicks_count, rep.opens_count, rep.unopened], [1, 1, 0]);
});

/** The HTML part of a sent MIME email, quoted-printable decoded (as a mail client reads it). */
function htmlOf(raw) {
  const part = raw.split(/\r?\n--/).find(p => /Content-Type: text\/html/i.test(p)) || '';
  const body = part.split(/\r?\n\r?\n/).slice(1).join('\n');
  const qp = /quoted-printable/i.test(part);
  return qp ? Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, x) => String.fromCharCode(parseInt(x, 16))), 'latin1').toString('utf8') : body;
}

test('open tracking end to end: a unique pixel per recipient, loaded like Gmail\'s image proxy, counted once, shown without a manual refresh', async () => {
  const ws = await sesWorkspace('SES opens e2e');
  const c = await sentCampaign(ws, [{ name: 'Olga', email: 'olga@shop.io' }, { name: 'Pete', email: 'pete@shop.io' }]);
  await runJobs(ws);
  const pixels = S.sent.map(s => (htmlOf(s.raw).match(/<img src="(https:\/\/app\.marketech\.test\/api\/v1\/mail\/t\/o\/[a-f0-9]{32}\.gif)"/) || [])[1]);
  assert.ok(pixels.every(Boolean), 'every email has the pixel, on the public https base URL');
  assert.notEqual(pixels[0], pixels[1], 'each recipient has their own');
  assert.ok(htmlOf(S.sent[0].raw).indexOf('/mail/t/o/') < htmlOf(S.sent[0].raw).indexOf('/mail/t/c/'), 'at the top of the body, before Gmail\'s clipping point');
  const olgaPixel = new URL(pixels[S.sent.findIndex(s => s.to === 'olga@shop.io')]).pathname;

  // Images blocked: nothing loads, nothing is counted.
  let rep = (await capi(ws, 'GET', `/${c.id}`)).data.campaign.report;
  assert.deepEqual([rep.opens_count, rep.open_events], [0, 0]);

  // Gmail's image proxy: no cookies, no login, its own user agent.
  const res = await h.api('GET', olgaPixel, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)' } });
  assert.equal(res.status, 200, 'no redirect, no login');
  assert.equal(res.headers.get('content-type'), 'image/gif');
  assert.equal(Number(res.headers.get('content-length')), require('../modules/mail/tracking/links').PIXEL_GIF.length, 'the 1x1 GIF');
  assert.match(res.headers.get('cache-control'), /no-store/, 'not cached, so later opens reach the server');
  // Loaded again at once (proxy retry, reload): unique opens are not inflated.
  await h.api('GET', olgaPixel);
  // An invalid token: the same image, nothing recorded.
  const bad = await h.api('GET', `/api/v1/mail/t/o/${'f'.repeat(32)}.gif`);
  assert.deepEqual([bad.status, bad.headers.get('content-type')], [200, 'image/gif']);

  // The campaign shows it on the next read (no Refresh needed), for the right person.
  await db().run('UPDATE mail_campaigns SET last_checked_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [c.id]);
  const listed = (await capi(ws, 'GET', '')).data.campaigns.find(x => x.id === c.id).report;
  assert.deepEqual([listed.opens_count, listed.open_percent], [1, null], 'no delivery reports yet: no rate (rates are of delivered emails)');
  const opened = (await capi(ws, 'GET', `/${c.id}/recipients?activity=opened`)).data.recipients.map(r => r.email);
  assert.deepEqual(opened, ['olga@shop.io']);
  const t = await db().get("SELECT t.workspace_id, t.campaign_id, t.open_events FROM mail_message_tracking t JOIN mail_campaign_recipients r ON r.id = t.campaign_recipient_id WHERE r.email = 'olga@shop.io' AND r.campaign_id = ?", [c.id]);
  assert.deepEqual([t.workspace_id, t.campaign_id, t.open_events], [ws.workspaceId, c.id, 1]);
  // Another workspace's campaigns are untouched.
  const other = await sesWorkspace('SES opens other');
  assert.deepEqual((await capi(other, 'GET', '')).data.campaigns, []);
});

test('engagement: unique clicks per recipient, click-through rate of delivered emails, clicks never counted as opens; SES\'s own Open/Click events are ignored and flagged', async () => {
  const ws = await sesWorkspace('SES engagement');
  const c = await sentCampaign(ws, ['a', 'b', 'c', 'd'].map(k => ({ name: k, email: `${k}@shop.io` })));
  await runJobs(ws);
  const linkOf = to => htmlOf(S.sent.find(s => s.to === to).raw).match(/\/api\/v1\/mail\/t\/c\/[a-f0-9]{32}/)[0];
  // a clicks twice (a quick double click counts once), b once; nobody's images load.
  for (const p of [linkOf('a@shop.io'), linkOf('a@shop.io'), linkOf('b@shop.io')]) assert.equal((await h.api('GET', p)).status, 302);
  // Delivery reports for three of the four.
  await db().run("UPDATE mail_message_tracking t JOIN mail_campaign_recipients r ON r.id = t.campaign_recipient_id SET t.delivered_at = UTC_TIMESTAMP() WHERE r.campaign_id = ? AND r.email <> 'd@shop.io'", [c.id]);
  // SES's own Open and Click events (its tracking on in the configuration set): ignored, flagged in Settings.
  const url = (await sapi(ws, 'GET', '/settings')).data.ses.notificationUrl.replace('https://app.marketech.test', '');
  const post = msg => h.api('POST', url, { rawBody: JSON.stringify(msg), headers: { 'content-type': 'text/plain; charset=UTF-8' } });
  const msgId = S.sent.find(s => s.to === 'c@shop.io').id;
  for (const kind of ['Open', 'Click']) {
    assert.equal((await post(signed({ Type: 'Notification', Message: JSON.stringify({ eventType: kind, mail: { messageId: msgId, timestamp: new Date().toISOString() } }) }))).data, 'Ignored');
  }
  assert.equal((await sapi(ws, 'GET', '/settings')).data.ses.sesEngagementTracking, true);
  const rep = (await capi(ws, 'POST', `/${c.id}/refresh`, {})).data.campaign.report;
  assert.deepEqual([rep.emails_sent_count, rep.delivered_count, rep.unique_clicks_count, rep.opens_count, rep.open_events], [4, 3, 2, 0, 0], 'clicks are not opens; SES events counted nowhere');
  assert.equal(rep.click_events, 2, 'total clicks counted separately (a double click within 10 seconds is one)');
  assert.equal(rep.click_through_percent, 66.7, 'unique clicks ÷ delivered');
  const other = await sesWorkspace('SES engagement other');
  assert.equal((await sapi(other, 'GET', '/settings')).data.ses.sesEngagementTracking, false);
});
