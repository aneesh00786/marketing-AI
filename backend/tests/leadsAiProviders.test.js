process.env.AI_ROUTE_RATE_MAX = '1000';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

// AI writing uses only the workspace's own AI accounts (AI & Usage → Providers), its chosen provider first; the
// platform's keys (Telnyx AI, OpenAI, ...) are never used for a workspace. All providers are mocked.
let A;
let prodA;
const db = () => h.db();

function routes(calls, { groq = true } = {}) {
  const list = [{
    match: u => u.startsWith('https://api.telnyx.com/'),
    respond: () => { calls.telnyx++; return h.json(200, { choices: [{ message: { content: 'telnyx answer' } }] }); }
  }];
  if (groq) {
    list.push(h.groqRoute(req => {
      calls.groq++;
      const prompt = req.messages.map(m => m.content).join(' ');
      if (/KINDS OF BUSINESSES/.test(prompt)) return JSON.stringify({ categories: [{ name: 'Wholesale distributors', why: 'resellers' }] });
      if (/Assess how well each business/.test(prompt)) return JSON.stringify({ results: [] });
      return 'Call them this week to qualify their need.';
    }));
  } else {
    list.push({ match: u => u.startsWith('https://api.groq.com/'), respond: () => { calls.groq++; return h.json(500, {}); } });
  }
  list.push({ match: u => u.startsWith('https://places.googleapis.com/'), respond: () => h.json(200, { places: [{ id: 'ChIJproviderTest01', displayName: { text: 'Biz' }, businessStatus: 'OPERATIONAL' }] }) });
  return list;
}

test.before(async () => {
  await h.prepareDatabase();
  process.env.TELNYX_API_KEY = 'KEY01_test_telnyx_key';
  A = await h.createWorkspace({ name: 'Leads AI providers' });
  await h.connectProvider(A.workspaceId, 'google_places', 'test-places-key');
  prodA = (await db().run("INSERT INTO digital_products (workspace_id, name, status, created_at) VALUES (?, 'VanSales App', 'Active', UTC_TIMESTAMP())", [A.workspaceId])).lastID;
});
test.after(() => { process.env.TELNYX_API_KEY = ''; return h.shutdown(); });

test('lead follow-up advice and AI Lead Discovery never call Telnyx', async () => {
  const calls = { telnyx: 0, groq: 0 };
  const mock = h.mockFetch(routes(calls));
  try {
    const lead = (await h.api('POST', '/api/v1/leads', { token: A.token, body: { name: 'Lead One', productId: prodA } })).data.lead;
    const advice = await h.api('POST', `/api/v1/leads/${lead.id}/ai-qualify`, { token: A.token });
    assert.equal(advice.status, 200, JSON.stringify(advice.data));
    assert.equal(advice.data.ai.available, true);
    assert.equal(advice.data.lead.aiSuggestion, 'Call them this week to qualify their need.');

    const plan = await h.api('POST', '/api/v1/leads/discovery/plan', { token: A.token, body: { businessType: 'B2B businesses', countryCode: 'IN', productId: prodA, expandCategories: true } });
    assert.deepEqual(plan.data.plan.categories, ['B2B businesses', 'Wholesale distributors']);

    const search = await h.api('POST', '/api/v1/leads/discovery/search', { token: A.token, body: { businessType: 'Retailers', countryCode: 'IN', productId: prodA, scope: 'country', maxRequests: 1 } });
    assert.equal(search.status, 200, JSON.stringify(search.data));
    assert.equal(search.data.ai.available, true, 'product fit ran on another provider');
  } finally { mock.restore(); }
  assert.equal(calls.telnyx, 0, 'Telnyx is never called by Leads');
  assert.ok(calls.groq >= 3);
  const providers = await db().all("SELECT DISTINCT provider_key FROM usage_ledger WHERE workspace_id = ? AND category = 'ai_text'", [A.workspaceId]);
  assert.ok(providers.length && providers.every(p => !/telnyx/i.test(p.provider_key)));
});

test('without another provider, Leads AI is reported unavailable instead of falling back to Telnyx', async () => {
  const calls = { telnyx: 0, groq: 0 };
  const mock = h.mockFetch(routes(calls, { groq: false }));
  try {
    const lead = (await h.api('POST', '/api/v1/leads', { token: A.token, body: { name: 'Lead Two' } })).data.lead;
    const advice = await h.api('POST', `/api/v1/leads/${lead.id}/ai-qualify`, { token: A.token });
    assert.equal(advice.data.ai.available, false);
    const plan = await h.api('POST', '/api/v1/leads/discovery/plan', { token: A.token, body: { businessType: 'B2B businesses', countryCode: 'IN', productId: prodA, expandCategories: true } });
    assert.match(plan.data.plan.ai.reason, /only your business type is searched/);
  } finally { mock.restore(); }
  assert.equal(calls.telnyx, 0);

  const { generateText } = require('../lib/aiStructured');
  const m2 = h.mockFetch(routes(calls, { groq: false }));
  try {
    await assert.rejects(generateText({ workspaceId: A.workspaceId, prompt: 'x', system: 'y' }), /Your AI provider \(Groq\) did not answer/);
  } finally { m2.restore(); }
});

test('no feature uses the platform\'s AI keys (Telnyx AI, OpenAI): only the workspace\'s own; its chosen provider goes first', async () => {
  const calls = { telnyx: 0, groq: 0, openai: [] };
  const openaiRoute = { match: u => u.startsWith('https://api.openai.com/'), respond: (u, init) => { calls.openai.push(init.headers.Authorization); return h.json(200, { choices: [{ message: { content: 'openai answer' } }] }); } };
  process.env.OPENAI_API_KEY = 'sk-server-never-used';
  const engine = require('../services/aiEngine');
  try {
    let mock = h.mockFetch([...routes(calls), openaiRoute]);
    let res;
    try { res = await engine.generateAiResponse('Hello there', 'Be brief.', A.workspaceId, { maxTokens: 20 }); } finally { mock.restore(); }
    assert.equal(calls.telnyx, 0, 'the platform Telnyx AI is never used');
    assert.deepEqual(calls.openai, [], 'the server OpenAI key is never used');
    assert.match(res.provider, /Groq/);

    // The workspace connects OpenAI and chooses it: it goes first, with the workspace key.
    await h.connectProvider(A.workspaceId, 'openai', 'sk-workspace-openai');
    await require('../lib/providerKeys').setPreferences(A.workspaceId, { textProvider: 'openai' });
    mock = h.mockFetch([...routes(calls), openaiRoute]);
    try { res = await engine.generateAiResponse('Hello there', 'Be brief.', A.workspaceId, { maxTokens: 20 }); } finally { mock.restore(); }
    assert.match(res.provider, /OpenAI/);
    assert.deepEqual(calls.openai, ['Bearer sk-workspace-openai']);
  } finally {
    delete process.env.OPENAI_API_KEY;
    await require('../lib/providerKeys').setPreferences(A.workspaceId, { textProvider: null });
    await db().run("DELETE FROM workspace_provider_keys WHERE workspace_id = ? AND provider = 'openai'", [A.workspaceId]);
  }

  // A workspace with no AI account: a clear "add your key" error, and no provider is called.
  const none = await h.createWorkspace({ name: 'No AI', aiKey: false });
  const { generateText } = require('../lib/aiStructured');
  const mock = h.mockFetch([]);
  try {
    await assert.rejects(generateText({ workspaceId: none.workspaceId, prompt: 'x', system: 'y' }), err => err.code === 'PROVIDER_KEY_REQUIRED' && /AI & Usage → Providers/.test(err.message));
  } finally { mock.restore(); }
  assert.equal(mock.calls.length, 0);
});
