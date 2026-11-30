const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

// Each workspace connects its own AI accounts (AI & Usage → Providers). Keys are checked with the provider,
// stored encrypted, never returned, and used only for that workspace.
const db = () => h.db();
let W; let ADMIN; let MEM; let OTHER; let PLATFORM;
const api = (who, method, p, body) => h.api(method, `/api/v1/workspace${p}`, { token: who.token, body });
const openaiOk = calls => ({ match: u => u === 'https://api.openai.com/v1/models', respond: (u, init) => { calls.push(init.headers.Authorization); return h.json(200, { data: [] }); } });
const openaiBad = { match: u => u === 'https://api.openai.com/v1/models', respond: () => h.json(401, { error: { message: 'Incorrect API key provided' } }) };

test.before(async () => {
  await h.prepareDatabase();
  W = await h.createWorkspace({ name: 'Own keys', aiKey: false });
  ADMIN = await h.addMember(W.workspaceId, 'Workspace Admin');
  MEM = await h.addMember(W.workspaceId, 'Member');
  OTHER = await h.createWorkspace({ name: 'Other keys', aiKey: false });
  PLATFORM = await h.createWorkspace({ name: 'Platform home' });
  await db().run("INSERT INTO workspace_members (workspace_id, user_id, role, status) VALUES (1, ?, 'Workspace Owner', 'Active') ON DUPLICATE KEY UPDATE role = 'Workspace Owner', status = 'Active'", [PLATFORM.userId]);
});
test.after(() => h.shutdown());

test('a key is checked with the provider before it is saved; a refused key is not saved; the key is never returned', async () => {
  let mock = h.mockFetch([openaiBad]);
  let r;
  try { r = await api(W, 'PUT', '/ai-providers/openai', { apiKey: 'sk-wrong-1234567890' }); } finally { mock.restore(); }
  assert.deepEqual([r.status, r.data.code], [400, 'PROVIDER_KEY_INVALID']);
  assert.match(r.data.error, /refused this key/);
  assert.equal((await db().get("SELECT COUNT(*) AS n FROM workspace_provider_keys WHERE workspace_id = ? AND provider = 'openai'", [W.workspaceId])).n, 0);

  const calls = [];
  mock = h.mockFetch([openaiOk(calls)]);
  try { r = await api(W, 'PUT', '/ai-providers/openai', { apiKey: 'sk-good-key-ABCD', settings: { model: 'gpt-4o', junk: 'x' } }); } finally { mock.restore(); }
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(calls, ['Bearer sk-good-key-ABCD']);
  const p = r.data.providers.find(x => x.provider === 'openai');
  assert.deepEqual([p.connected, p.status, p.maskedKey, p.settings], [true, 'connected', '••••ABCD', { model: 'gpt-4o' }]);
  assert.doesNotMatch(JSON.stringify(r.data), /sk-good-key/);
  const row = await db().get("SELECT key_ciphertext FROM workspace_provider_keys WHERE workspace_id = ? AND provider = 'openai'", [W.workspaceId]);
  assert.doesNotMatch(row.key_ciphertext, /sk-good-key/, 'stored encrypted');
  const audit = await db().get("SELECT metadata_json FROM audit_logs WHERE action = 'workspace.ai_provider_saved' AND workspace_id = ? ORDER BY id DESC LIMIT 1", [W.workspaceId]);
  assert.doesNotMatch(audit.metadata_json, /sk-good/, 'the key is never in the audit log');
  const list = (await api(W, 'GET', '/ai-providers')).data;
  assert.equal(list.providers.length, 8);
  assert.doesNotMatch(JSON.stringify(list), /sk-good-key/);
  assert.equal((await api(OTHER, 'GET', '/ai-providers')).data.providers.find(x => x.provider === 'openai').connected, false, 'per workspace');
});

test('only Owners and Admins manage keys; members cannot see or change them', async () => {
  assert.equal((await api(MEM, 'GET', '/ai-providers')).status, 403);
  assert.equal((await api(MEM, 'PUT', '/ai-providers/groq', { apiKey: 'gsk_123456789' })).status, 403);
  assert.equal((await api(MEM, 'GET', '/usage')).status, 403);
  assert.equal((await api(ADMIN, 'GET', '/ai-providers')).status, 200);
  assert.equal((await api(W, 'PUT', '/ai-providers/nope', { apiKey: 'abcdefghij' })).status, 400);
  assert.equal((await api(W, 'PUT', '/ai-providers/openai', { apiKey: 'has spaces in it' })).status, 400);
});

test('providers without a free check are saved as unverified; options change without re-entering the key; remove and preferences', async () => {
  let r = await api(W, 'PUT', '/ai-providers/google_places', { apiKey: 'AIzaTestPlacesKey9' });
  assert.equal(r.data.providers.find(x => x.provider === 'google_places').status, 'unverified');
  const mock = h.mockFetch([{ match: u => u.startsWith('https://api.elevenlabs.io/v1/user/subscription'), respond: () => h.json(200, { tier: 'creator', character_count: 100, character_limit: 1000 }) },
    { match: u => u.startsWith('https://api.elevenlabs.io/v1/convai/agents/'), respond: () => h.json(200, {}) }]);
  try {
    r = await api(W, 'PUT', '/ai-providers/elevenlabs', { apiKey: 'xi-test-key-1234', settings: { agentId: 'agent_x' } });
    assert.equal(r.data.providers.find(x => x.provider === 'elevenlabs').settings.agentId, 'agent_x');
    r = await api(W, 'PUT', '/ai-providers/elevenlabs', { settings: { agentId: 'agent_y', voiceId: 'v1' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.providers.find(x => x.provider === 'elevenlabs').settings, { agentId: 'agent_y', voiceId: 'v1' });
    const withBal = (await api(W, 'GET', '/ai-providers?balances=1')).data.providers.find(x => x.provider === 'elevenlabs');
    assert.deepEqual([withBal.balance.amount, withBal.balance.plan], [900, 'creator'], 'the workspace account\'s own balance');
  } finally { mock.restore(); }
  assert.equal((await api(W, 'PUT', '/ai-preferences', { textProvider: 'gemini' })).status, 200);
  assert.equal((await api(W, 'PUT', '/ai-preferences', { textProvider: 'fal' })).status, 400, 'fal does not write text');
  assert.equal((await api(W, 'GET', '/ai-providers')).data.textProvider, 'gemini');
  assert.equal((await api(W, 'DELETE', '/ai-providers/google_places')).status, 200);
  assert.equal((await api(W, 'DELETE', '/ai-providers/google_places')).status, 404);
});

test('usage: this month by service and provider, and 30 days; the Platform Admin sees every workspace\'s usage and connected providers (never keys)', async () => {
  await db().run("INSERT INTO usage_ledger (workspace_id, category, quantity, unit, provider_key, created_at) VALUES (?, 'ai_text', 4, 'request', 'OpenAI (gpt-4o)', UTC_TIMESTAMP()), (?, 'call_minutes', 7, 'minute', 'telnyx', UTC_TIMESTAMP())", [W.workspaceId, W.workspaceId]);
  const u = (await api(W, 'GET', '/usage')).data;
  const text = u.services.find(s => s.service === 'ai_text');
  assert.equal(text.used, 4);
  assert.deepEqual(text.byProvider.map(p => [p.provider, p.quantity]), [['OpenAI (gpt-4o)', 4]]);
  assert.equal(u.services.find(s => s.service === 'calls').used, 7);
  assert.deepEqual(u.services.map(s => s.service), ['ai_text', 'ai_media', 'voice_agent', 'lead_discovery', 'calls', 'email']);
  assert.equal(u.daily.length, 30);

  assert.equal((await h.api('GET', '/api/v1/platform/usage', { token: W.token })).status, 403);
  const o = (await h.api('GET', `/api/v1/platform/usage?q=${encodeURIComponent('Own keys')}`, { token: PLATFORM.token })).data;
  const row = o.workspaces.find(x => x.id === W.workspaceId);
  assert.equal(row.usage.ai_text, 4);
  assert.ok(row.providers.some(p => p.provider === 'openai'));
  assert.doesNotMatch(JSON.stringify(o), /sk-good-key|xi-test-key/);
  const d = (await h.api('GET', `/api/v1/platform/workspaces/${W.workspaceId}/usage`, { token: PLATFORM.token })).data;
  assert.equal(d.providers.length, 8);
  assert.equal(d.services.find(s => s.service === 'calls').used, 7);
});
