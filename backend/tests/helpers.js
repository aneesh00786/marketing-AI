/**
 * Shared test setup. Tests run against a dedicated database (default tradesage_test)
 * and never touch the application database. All provider HTTP calls are mocked:
 * these are NOT live integration tests against Meta/LinkedIn/Google.
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

process.env.DB_NAME = process.env.TEST_DB_NAME || 'tradesage_test';
if (!/_test$/.test(process.env.DB_NAME)) {
  throw new Error(`Refusing to run tests against non-test database "${process.env.DB_NAME}".`);
}
process.env.DB_CLIENT = 'mysql';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32 ? process.env.JWT_SECRET : 'test-secret-'.padEnd(48, 'x');
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
// Deterministic AI routing in tests: only the mocked Groq endpoint is "configured".
for (const k of ['TELNYX_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY']) process.env[k] = '';
// Media providers too (tests mock them per case): a real key in .env must never reach a test.
for (const k of ['FAL_KEY', 'RUNWAY_API_KEY', 'AI_IMAGE_PROVIDER', 'AI_VIDEO_PROVIDER', 'AI_VOICE_PROVIDER', 'AWS_SES_REGION', 'AWS_SES_ACCESS_KEY_ID', 'AWS_SES_SECRET_ACCESS_KEY', 'AWS_SES_CONFIGURATION_SET']) process.env[k] = '';
process.env.GROQ_API_KEY = 'test-groq-key';
// Tests never send real email: no server mailbox credentials, and SMTP/IMAP only to hosts tests choose.
for (const k of ['ZEPTOMAIL_TOKEN', 'SMTP_PASS', 'IMAP_PASS', 'MAIL_ALLOW_PRIVATE_HOSTS']) process.env[k] = '';
process.env.APP_BASE_URL = 'http://localhost:8000';
// The shared test database accumulates AI usage across runs; quota tests lower this themselves.
process.env.SOCIAL_AI_MONTHLY_REQUEST_LIMIT = '1000000';
process.env.FRONTEND_URL = 'http://localhost:4200';

const crypto = require('crypto');

// No test may reach a real host. Unmocked requests to providers (AI, ZeptoMail, Zoho, social APIs),
// SMTP/IMAP connections and DNS lookups of public names fail as unreachable instead; only local
// addresses (the test server and database) resolve. Tests mock what they need with mockFetch.
(function blockNetwork() {
  const dns = require('dns');
  const isLocal = host => /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0)$/i.test(String(host || ''));
  const refused = host => Object.assign(new Error(`Tests never contact external hosts (${host}).`), { code: 'ENOTFOUND' });
  const lookup = dns.lookup;
  dns.lookup = function (host, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (isLocal(host) || require('net').isIP(String(host))) return lookup.call(dns, host, opts, cb);
    process.nextTick(() => cb(refused(host)));
  };
  const plookup = dns.promises.lookup;
  dns.promises.lookup = async (host, opts) => {
    if (isLocal(host) || require('net').isIP(String(host))) return plookup(host, opts);
    throw refused(host);
  };
  const realFetch = globalThis.fetch;
  globalThis.__realFetch = realFetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    let host = '';
    try { host = new URL(url).hostname; } catch { /* relative or malformed */ }
    if (!isLocal(host.replace(/^\[|\]$/g, ''))) throw Object.assign(new TypeError('fetch failed'), { cause: refused(host) });
    return realFetch(input, init);
  };
})();

let prepared = null;

async function prepareDatabase() {
  if (prepared) return prepared;
  prepared = (async () => {
    // The test database is built the same way as every other: by the migrations alone.
    const { migrate } = require('../db/migrate');
    await migrate({ log: () => {}, createDatabase: true });
    // Isolate runs: jobs left queued by an earlier run must not be picked up by this one.
    const { run } = require('../db/database');
    await run("UPDATE background_jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
    await run("UPDATE publishing_jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
    // The platform workspace (1) has its own AI account too, like every workspace in these tests.
    await connectProvider(1, 'groq');
  })();
  return prepared;
}

const db = () => require('../db/database');

/** Creates an isolated workspace with one member of the given role and returns a signed token. */
/**
 * Connects a workspace's own provider account (lib/providerKeys.js), stored encrypted as the app stores it.
 * Test workspaces get a Groq key by default: AI calls in tests go to the mocked Groq endpoint with it.
 */
async function connectProvider(workspaceId, provider, apiKey = process.env.GROQ_API_KEY || 'test-groq-key', settings = {}) {
  const { run } = db();
  const secretBox = require('../lib/secretBox');
  await run(`INSERT INTO workspace_provider_keys (workspace_id, provider, key_ciphertext, key_last4, settings_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'connected', UTC_TIMESTAMP(), UTC_TIMESTAMP())
    ON DUPLICATE KEY UPDATE key_ciphertext = VALUES(key_ciphertext), key_last4 = VALUES(key_last4), settings_json = VALUES(settings_json), status = 'connected'`,
  [workspaceId, provider, secretBox.encrypt(apiKey), apiKey.slice(-4), JSON.stringify(settings)]);
}

async function createWorkspace({ role = 'Workspace Owner', name = 'Test Workspace', aiKey = true } = {}) {
  const { run } = db();
  const { createToken, hashPassword } = require('../services/authService');
  const suffix = crypto.randomBytes(6).toString('hex');
  const email = `user-${suffix}@example.test`;
  const user = await run(
    "INSERT INTO users (email, password_hash, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'Active', UTC_TIMESTAMP(), UTC_TIMESTAMP())",
    [email, hashPassword('correct-horse-battery'), `User ${suffix}`]
  );
  const wsRes = await run(
    "INSERT INTO workspaces (name, slug, owner_email, plan, status, created_at) VALUES (?, ?, ?, 'Starter', 'Active', UTC_TIMESTAMP())",
    [`${name} ${suffix}`, `ws-${suffix}`, email]
  );
  await run(
    "INSERT INTO workspace_members (workspace_id, user_id, role, status, created_at) VALUES (?, ?, ?, 'Active', UTC_TIMESTAMP())",
    [wsRes.lastID, user.lastID, role]
  );
  if (aiKey) await connectProvider(wsRes.lastID, 'groq');
  const { capabilitiesForRole } = require('../lib/permissions');
  return {
    workspaceId: wsRes.lastID,
    userId: user.lastID,
    email,
    token: createToken({ userId: user.lastID, workspaceId: wsRes.lastID, email, role }),
    ctx: { auth: { workspaceId: wsRes.lastID, userId: user.lastID, role, capabilities: capabilitiesForRole(role) } }
  };
}

async function addMember(workspaceId, role) {
  const { run } = db();
  const { createToken, hashPassword } = require('../services/authService');
  const suffix = crypto.randomBytes(6).toString('hex');
  const email = `member-${suffix}@example.test`;
  const user = await run(
    "INSERT INTO users (email, password_hash, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'Active', UTC_TIMESTAMP(), UTC_TIMESTAMP())",
    [email, hashPassword('correct-horse-battery'), `Member ${suffix}`]
  );
  await run(
    "INSERT INTO workspace_members (workspace_id, user_id, role, status, created_at) VALUES (?, ?, ?, 'Active', UTC_TIMESTAMP())",
    [workspaceId, user.lastID, role]
  );
  const { capabilitiesForRole } = require('../lib/permissions');
  return {
    userId: user.lastID,
    token: createToken({ userId: user.lastID, workspaceId, email, role }),
    ctx: { auth: { workspaceId, userId: user.lastID, role, capabilities: capabilitiesForRole(role) } }
  };
}

const ALL_META_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'pages_read_user_content', 'pages_manage_engagement', 'read_insights', 'instagram_basic', 'instagram_content_publish', 'instagram_manage_comments', 'instagram_manage_insights'];

/** Inserts a connected account with an encrypted credential, as an OAuth callback would. */
async function createAccount(workspaceId, { accountType = 'facebook_page', providerKey = 'meta', scopes = ALL_META_SCOPES, secret = { access_token: 'page-token-SECRET', user_access_token: 'user-token-SECRET', meta_user_id: 'u1' }, externalId = null, status = 'connected', tokenExpiresAt = null } = {}) {
  const { run } = db();
  const secretBox = require('../lib/secretBox');
  const cred = await run(
    'INSERT INTO provider_credentials (workspace_id, provider_key, secret_ciphertext, access_expires_at, created_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP())',
    [workspaceId, providerKey, secretBox.encryptJson(secret), tokenExpiresAt]
  );
  const ext = externalId || `ext-${crypto.randomBytes(5).toString('hex')}`;
  const acc = await run(
    `INSERT INTO social_accounts (workspace_id, provider_key, account_type, external_account_id, display_name, username, credential_id, scopes_json, status, token_expires_at, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [workspaceId, providerKey, accountType, ext, `Account ${ext}`, accountType === 'instagram_business' ? 'brand' : null, cred.lastID, JSON.stringify(scopes), status, tokenExpiresAt, JSON.stringify({ meta_user_id: secret.meta_user_id || null })]
  );
  return { id: acc.lastID, externalId: ext, credentialId: cred.lastID };
}

/**
 * Replaces global fetch with a router. Each route: { match: (url, init) => bool, respond: (url, init) => ({ status, json, headers }) | Error }.
 * Unmatched requests fail loudly so no test can reach a real provider.
 */
function mockFetch(allRoutes) {
  // SMTP routes (smtpRoute below) stub nodemailer instead of fetch.
  const smtp = allRoutes.filter(r => r && r.smtp);
  const routes = allRoutes.filter(r => !(r && r.smtp));
  const smtpRestore = smtp.length ? installSmtp(smtp[0]) : () => {};
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push({ url, method: init.method || 'GET', body: init.body });
    const route = routes.find(r => r.match(url, init));
    if (!route) throw Object.assign(new Error(`Unmocked request: ${init.method || 'GET'} ${url}`), { cause: { code: 'ECONNREFUSED' } });
    const out = await route.respond(url, init);
    if (out instanceof Error) throw out;
    const headers = new Headers(out.headers || {});
    return new Response(out.json !== undefined ? JSON.stringify(out.json) : (out.text || ''), { status: out.status || 200, headers });
  };
  return { calls, restore: () => { globalThis.fetch = original; smtpRestore(); } };
}

const json = (status, body, headers) => ({ status, json: body, headers });

/**
 * Stubbed SMTP mailbox for mockFetch (marketing email goes only through an approved SMTP mailbox,
 * never ZeptoMail). record(msg) gets { auth: SMTP user, from, to, subject, html, text, headers };
 * respond(msg) may return json(5xx) (connection dropped during DATA: unknown outcome) or json(4xx,
 * { error }) (clear rejection, message kept). The stubbed host is allowed only while installed.
 */
function smtpRoute(record, respond) {
  return { smtp: true, record, respond };
}
function installSmtp(route) {
  const nodemailer = require('nodemailer');
  const original = nodemailer.createTransport;
  const hosts = process.env.MAIL_ALLOW_PRIVATE_HOSTS;
  process.env.MAIL_ALLOW_PRIVATE_HOSTS = 'true'; // no DNS lookups of the stubbed SMTP host
  nodemailer.createTransport = opts => ({
    sendMail: async m => {
      const msg = { auth: opts?.auth?.user, from: m.from, to: m.to, subject: m.subject, html: m.html, text: m.text, headers: m.headers || {} };
      if (route.record) route.record(msg);
      const out = route.respond ? await route.respond(msg) : null;
      if (out && out.status >= 500) throw Object.assign(new Error('Connection closed during DATA'), { code: 'ETIMEDOUT', command: 'DATA' });
      if (out && out.status >= 400) {
        const e = out.json?.error;
        throw Object.assign(new Error(typeof e === 'string' ? e : (e?.message || `Recipient rejected (${out.status})`)), { code: 'EENVELOPE', responseCode: out.status });
      }
      return { messageId: `<stub-${Date.now()}-${Math.random().toString(16).slice(2)}@smtp.test>`, response: '250 OK', accepted: [m.to] };
    }
  });
  return () => {
    nodemailer.createTransport = original;
    if (hosts === undefined) delete process.env.MAIL_ALLOW_PRIVATE_HOSTS; else process.env.MAIL_ALLOW_PRIVATE_HOSTS = hosts;
  };
}

/** Configures an SMTP mailbox for the workspace and approves it for marketing (Owner/Admin token). */
async function useMarketingSmtp(ws, sender, extra = {}) {
  const host = `smtp.${String(sender).split('@')[1] || 'mail.test'}`;
  const r = await api('POST', '/api/v1/mail/config', { token: ws.token, body: { provider: 'custom_smtp', smtp_host: host, smtp_port: 587, smtp_user: sender, smtp_pass: 'pw', sender_email: sender, sender_name: 'Test', ...extra } });
  if (r.status !== 200) throw new Error(`mail config failed: ${JSON.stringify(r.data)}`);
  const ok = await api('POST', '/api/v1/mail/marketing', { token: ws.token, body: { approved: true, confirm: true, note: 'Provider allows marketing (test)' } });
  if (ok.status !== 200) throw new Error(`marketing approval failed: ${JSON.stringify(ok.data)}`);
}

/** Mocked Groq chat completion returning `content`. */
function groqRoute(contentFn) {
  return {
    match: url => url.startsWith('https://api.groq.com/'),
    respond: (url, init) => json(200, { choices: [{ message: { content: typeof contentFn === 'function' ? contentFn(JSON.parse(init.body)) : contentFn } }] })
  };
}

let server = null;
async function startApp() {
  if (server) return server;
  const app = require('../server');
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  return server;
}

// rawBody: send a non-JSON body as is (set its Content-Type in headers).
async function api(method, pathName, { token, body: reqBody, rawBody, headers = {} } = {}) {
  const s = await startApp();
  const { port } = s.address();
  const original = globalThis.__realFetch || globalThis.fetch;
  const res = await original(`http://127.0.0.1:${port}${pathName}`, {
    method,
    redirect: 'manual',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(reqBody ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: rawBody !== undefined ? rawBody : (reqBody ? JSON.stringify(reqBody) : undefined)
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = text; }
  // Everyone sends from their own confirmed address: whoever saves the workspace's mail settings with a
  // sender address gets that address as their own confirmed sender (as an Owner would confirm it).
  if (method === 'POST' && pathName === '/api/v1/mail/config' && res.status === 200 && token && reqBody?.sender_email) {
    const p = require('../services/authService').verifyToken(token);
    if (p?.userId) await db().run("INSERT IGNORE INTO member_sender_addresses (workspace_id, user_id, email, status, verified_at, created_at, updated_at) VALUES (?, ?, ?, 'verified', UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP())",
      [p.workspaceId, p.userId, String(reqBody.sender_email).trim().toLowerCase()]).catch(() => null);
  }
  return { status: res.status, data, headers: res.headers };
}

async function shutdown() {
  if (server) await new Promise(r => server.close(r));
  server = null;
  await db().closeDatabase();
}

/** Gives a member a verified personal sender address ("My sender email"), as if they clicked the link. */
async function verifiedSender(member, workspaceId, email = null) {
  const addr = email || `staff-${member.userId}-${crypto.randomBytes(3).toString('hex')}@company-mail.io`;
  await db().run("INSERT IGNORE INTO member_sender_addresses (workspace_id, user_id, email, display_name, status, verified_at, created_at, updated_at) VALUES (?, ?, ?, NULL, 'verified', UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP())",
    [workspaceId, member.userId, addr]);
  return addr;
}

module.exports = {
  verifiedSender,
  prepareDatabase,
  connectProvider,
  createWorkspace,
  addMember,
  createAccount,
  mockFetch,
  smtpRoute,
  useMarketingSmtp,
  json,
  groqRoute,
  api,
  startApp,
  shutdown,
  ALL_META_SCOPES,
  db
};
