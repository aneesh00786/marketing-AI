const { AsyncLocalStorage } = require('async_hooks');
const { run, get, all } = require('../db/database');
const secretBox = require('./secretBox');

/**
 * Each workspace's own AI and third-party accounts. A workspace adds its API keys (AI & Usage → Providers) and
 * buys credit from the providers directly. The platform's keys are never used for a workspace: a feature whose
 * provider is not connected stops and says which key to add.
 *
 * Keys are encrypted at rest (secretBox) and decrypted only on the server, for the provider call. The browser
 * sees the last 4 characters at most.
 *
 * Code that cannot pass the workspace down (the media providers, Google Places) reads the key with keyFor(provider)
 * inside withWorkspace(workspaceId, fn) (an AsyncLocalStorage scope set by the routes and the background jobs).
 */
const PROVIDERS = {
  openai: {
    name: 'OpenAI', groups: ['text', 'image'], usedFor: 'AI writing and images',
    keysUrl: 'https://platform.openai.com/api-keys', billingUrl: 'https://platform.openai.com/settings/organization/billing/overview',
    settings: { model: { label: 'Writing model', placeholder: 'gpt-4o-mini' } }
  },
  gemini: {
    name: 'Google Gemini', groups: ['text'], usedFor: 'AI writing',
    keysUrl: 'https://aistudio.google.com/apikey', billingUrl: 'https://aistudio.google.com/usage',
    settings: { model: { label: 'Model', placeholder: 'gemini-1.5-flash' } }
  },
  groq: {
    name: 'Groq', groups: ['text'], usedFor: 'AI writing (fast)',
    keysUrl: 'https://console.groq.com/keys', billingUrl: 'https://console.groq.com/settings/billing',
    settings: { model: { label: 'Model', placeholder: 'openai/gpt-oss-20b' } }
  },
  openrouter: {
    name: 'OpenRouter', groups: ['text'], usedFor: 'AI writing (many models)',
    keysUrl: 'https://openrouter.ai/settings/keys', billingUrl: 'https://openrouter.ai/settings/credits',
    settings: { model: { label: 'Model', placeholder: 'meta-llama/llama-3.1-8b-instruct' } }
  },
  elevenlabs: {
    name: 'ElevenLabs', groups: ['voice'], usedFor: 'Mark voice agent and voice-overs',
    keysUrl: 'https://elevenlabs.io/app/settings/api-keys', billingUrl: 'https://elevenlabs.io/app/subscription',
    settings: { agentId: { label: 'Agent ID (for Mark)', placeholder: 'agent_…' }, voiceId: { label: 'Voice-over voice ID', placeholder: '21m00Tcm4TlvDq8EZOHo' } }
  },
  fal: {
    name: 'fal', groups: ['image'], usedFor: 'AI images (FLUX)',
    keysUrl: 'https://fal.ai/dashboard/keys', billingUrl: 'https://fal.ai/dashboard/billing', settings: {}
  },
  heygen: {
    name: 'HeyGen', groups: ['avatar'], usedFor: 'AI presenter videos (talking presenters)',
    keysUrl: 'https://app.heygen.com/settings?nav=API', billingUrl: 'https://app.heygen.com/settings?nav=Subscriptions%20%26%20API', settings: {}
  },
  google_places: {
    name: 'Google Places', groups: ['places'], usedFor: 'AI Lead Discovery',
    keysUrl: 'https://console.cloud.google.com/apis/credentials', billingUrl: 'https://console.cloud.google.com/billing', settings: {}
  }
};
const PROVIDER_KEYS = Object.keys(PROVIDERS);
const TEXT_PROVIDERS = PROVIDER_KEYS.filter(k => PROVIDERS[k].groups.includes('text'));
const IMAGE_PROVIDERS = PROVIDER_KEYS.filter(k => PROVIDERS[k].groups.includes('image'));

const tableMissing = err => err && (err.code === 'ER_NO_SUCH_TABLE' || /no such table/i.test(err.message || ''));
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, code, expose: true });
}

/** The error for a feature whose provider is not connected. */
function keyRequired(providers, feature) {
  const list = [].concat(providers);
  const names = list.map(p => PROVIDERS[p]?.name || p);
  const which = names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}` : names[0];
  const err = httpError(409, `${feature} needs your own ${which} API key. A workspace Owner or Admin can add it in AI & Usage → Providers.`, 'PROVIDER_KEY_REQUIRED');
  err.providers = list;
  return err;
}

/** All of a workspace's connected providers, decrypted: { provider: { apiKey, settings, status } }. */
async function loadKeys(workspaceId) {
  if (!workspaceId) return {};
  const rows = await all('SELECT provider, key_ciphertext, settings_json, status FROM workspace_provider_keys WHERE workspace_id = ?', [workspaceId])
    .catch(err => { if (tableMissing(err)) return []; throw err; });
  const out = {};
  for (const r of rows) {
    let apiKey = null;
    try { apiKey = secretBox.decrypt(r.key_ciphertext); } catch { apiKey = null; }
    if (apiKey) out[r.provider] = { apiKey, settings: parse(r.settings_json, {}), status: r.status };
  }
  return out;
}

async function prefsOf(workspaceId) {
  const r = await get('SELECT text_provider, image_provider FROM workspace_ai_settings WHERE workspace_id = ?', [workspaceId]).catch(err => { if (tableMissing(err)) return null; throw err; });
  return { textProvider: r?.text_provider || null, imageProvider: r?.image_provider || null };
}

/**
 * The AI writing providers to try, in order: the workspace's chosen one first, then its other connected ones.
 * [{ provider, apiKey, model }]
 */
async function textChain(workspaceId) {
  const keys = await loadKeys(workspaceId);
  const { textProvider } = await prefsOf(workspaceId);
  const order = [textProvider, ...TEXT_PROVIDERS].filter((p, i, a) => p && a.indexOf(p) === i && keys[p]);
  return order.map(p => ({ provider: p, apiKey: keys[p].apiKey, model: keys[p].settings.model || null }));
}

// ------------------------------------------------------------------ per-request / per-job scope
const scope = new AsyncLocalStorage();

/** Runs fn with the workspace's keys available to keyFor()/settingsFor() (also across awaits). */
async function withWorkspace(workspaceId, fn) {
  const keys = await loadKeys(workspaceId);
  const prefs = workspaceId ? await prefsOf(workspaceId) : {};
  return scope.run({ workspaceId, keys, prefs }, fn);
}

/** Express middleware: the signed-in workspace's keys for the rest of the request. */
function middleware() {
  return (req, res, next) => {
    const ws = req.auth?.workspaceId;
    if (!ws) return next();
    withWorkspace(ws, () => new Promise(resolve => { res.on('finish', resolve); res.on('close', resolve); next(); })).catch(next);
  };
}

const current = () => scope.getStore() || null;
function keyFor(provider) { return current()?.keys?.[provider]?.apiKey || null; }
function settingsFor(provider) { return current()?.keys?.[provider]?.settings || {}; }
function preferred(kind) { return kind === 'image' ? current()?.prefs?.imageProvider || null : null; }

// ------------------------------------------------------------------ checking a key
const TIMEOUT = 10000;
async function probe(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, ok: res.ok, body };
}

/**
 * A read-only call that tells whether the provider accepts the key (never one that costs money).
 * { status: 'connected' | 'invalid' | 'unverified', message, balance? }
 */
async function verify(provider, apiKey, settings = {}) {
  try {
    if (provider === 'openai') { const r = await probe('https://api.openai.com/v1/models', { Authorization: `Bearer ${apiKey}` }); return r.ok ? ok() : bad(r); }
    if (provider === 'groq') { const r = await probe('https://api.groq.com/openai/v1/models', { Authorization: `Bearer ${apiKey}` }); return r.ok ? ok() : bad(r); }
    if (provider === 'gemini') { const r = await probe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { 'x-goog-api-key': apiKey }); return r.ok ? ok() : bad(r); }
    if (provider === 'openrouter') { const r = await probe('https://openrouter.ai/api/v1/key', { Authorization: `Bearer ${apiKey}` }); return r.ok ? ok() : bad(r); }
    if (provider === 'heygen') {
      // HeyGen's current check (v3); older accounts and APIs answer the v2 quota call instead.
      const r = await probe('https://api.heygen.com/v3/users/me', { 'X-Api-Key': apiKey });
      if (r.ok) return ok();
      if (r.status === 401 || r.status === 403) return bad(r);
      const q = await probe('https://api.heygen.com/v2/user/remaining_quota', { 'X-Api-Key': apiKey });
      return q.ok ? ok() : bad(q);
    }
    if (provider === 'elevenlabs') {
      const r = await probe('https://api.elevenlabs.io/v1/user/subscription', { 'xi-api-key': apiKey });
      // A restricted key may not read the subscription; it is still accepted when ElevenLabs says only that permission is missing.
      const missingPerm = r.status === 401 && r.body?.detail?.status === 'missing_permissions';
      if (!r.ok && !missingPerm) return bad(r);
      if (settings.agentId) {
        const a = await probe(`https://api.elevenlabs.io/v1/convai/agents/${encodeURIComponent(settings.agentId)}`, { 'xi-api-key': apiKey });
        if (a.status === 404) return { status: 'invalid', message: 'The key works, but this ElevenLabs account has no agent with that Agent ID.' };
        if (a.status === 401 || a.status === 403) return { status: 'invalid', message: 'The key cannot use voice agents (it needs the ElevenLabs Agents permission).' };
      }
      return ok(missingPerm ? 'Connected. This key cannot read the account balance.' : undefined);
    }
    // fal and Google Places have no free check: the key is saved and checked on first use.
    return { status: 'unverified', message: 'Saved. It is checked the first time it is used.' };
  } catch (err) {
    return { status: 'unverified', message: `Saved, but ${PROVIDERS[provider].name} could not be reached to check it (${err.name === 'TimeoutError' ? 'timed out' : 'network error'}).` };
  }
  function ok(message) { return { status: 'connected', message: message || 'Connected.' }; }
  function bad(r) {
    const why = r.body?.error?.message || r.body?.detail?.message || r.body?.message || r.body?.error || `HTTP ${r.status}`;
    return r.status === 401 || r.status === 403 || r.status === 400
      ? { status: 'invalid', message: `${PROVIDERS[provider].name} refused this key: ${String(typeof why === 'string' ? why : JSON.stringify(why)).slice(0, 200)}` }
      : { status: 'unverified', message: `Saved, but ${PROVIDERS[provider].name} did not confirm it (HTTP ${r.status}).` };
  }
}

/** Live balance on the workspace's own account, where the provider offers one through the key. */
async function balance(provider, apiKey) {
  try {
    if (provider === 'elevenlabs') {
      const r = await probe('https://api.elevenlabs.io/v1/user/subscription', { 'xi-api-key': apiKey });
      if (!r.ok) return null;
      const limit = Number(r.body.character_limit), used = Number(r.body.character_count);
      return Number.isFinite(limit) && Number.isFinite(used) ? { amount: Math.max(0, limit - used), unit: 'credits', used, limit, plan: r.body.tier || null,
        renewsAt: r.body.next_character_count_reset_unix ? new Date(r.body.next_character_count_reset_unix * 1000).toISOString() : null } : null;
    }
    if (provider === 'openrouter') {
      const r = await probe('https://openrouter.ai/api/v1/credits', { Authorization: `Bearer ${apiKey}` });
      if (r.ok && r.body?.data) { const t = Number(r.body.data.total_credits), u = Number(r.body.data.total_usage); return { amount: Math.round((t - u) * 100) / 100, currency: 'USD', used: u, limit: t }; }
      const k = await probe('https://openrouter.ai/api/v1/key', { Authorization: `Bearer ${apiKey}` });
      return k.ok && k.body?.data && k.body.data.limit_remaining !== null && k.body.data.limit_remaining !== undefined ? { amount: Number(k.body.data.limit_remaining), currency: 'USD' } : null;
    }
    if (provider === 'heygen') {
      const r = await probe('https://api.heygen.com/v2/user/remaining_quota', { 'X-Api-Key': apiKey });
      const q = r.ok ? Number(r.body?.data?.remaining_quota) : NaN;
      if (Number.isFinite(q)) return { amount: q, unit: 'API quota' };
      // v3: the wallet balance, when the account is billed from a wallet.
      const me = await probe('https://api.heygen.com/v3/users/me', { 'X-Api-Key': apiKey });
      const d = me.body?.data || me.body || {};
      const bal = Number(d.wallet?.remaining_balance ?? d.wallet?.balance ?? d.balance);
      return Number.isFinite(bal) ? { amount: bal, currency: d.wallet?.currency || 'USD' } : null;
    }
  } catch { return null; }
  return null;
}

// ------------------------------------------------------------------ managing a workspace's keys
const mask = last4 => (last4 ? `••••${last4}` : '••••');

/** What the screen shows: every provider, whether it is connected (masked), its options and links. */
async function list(workspaceId, { withBalances = false } = {}) {
  const rows = await all('SELECT provider, key_ciphertext, key_last4, settings_json, status, status_message, checked_at, updated_at FROM workspace_provider_keys WHERE workspace_id = ?', [workspaceId])
    .catch(err => { if (tableMissing(err)) return []; throw err; });
  const by = Object.fromEntries(rows.map(r => [r.provider, r]));
  const prefs = await prefsOf(workspaceId);
  const providers = await Promise.all(PROVIDER_KEYS.map(async k => {
    const p = PROVIDERS[k]; const r = by[k];
    const out = { provider: k, name: p.name, groups: p.groups, usedFor: p.usedFor, keysUrl: p.keysUrl, billingUrl: p.billingUrl,
      settingFields: Object.entries(p.settings).map(([key, f]) => ({ key, ...f })),
      connected: !!r, maskedKey: r ? mask(r.key_last4) : null, settings: r ? parse(r.settings_json, {}) : {},
      status: r ? r.status : 'not_connected', statusMessage: r?.status_message || null,
      checkedAt: r?.checked_at ? new Date(String(r.checked_at).includes('T') ? r.checked_at : String(r.checked_at).replace(' ', 'T') + 'Z').toISOString() : null };
    if (withBalances && r) {
      let key = null; try { key = secretBox.decrypt(r.key_ciphertext); } catch { key = null; }
      out.balance = key ? await balance(k, key) : null;
    }
    return out;
  }));
  return { providers, textProvider: prefs.textProvider, imageProvider: prefs.imageProvider, textProviders: TEXT_PROVIDERS, imageProviders: IMAGE_PROVIDERS };
}

function cleanSettings(provider, settings) {
  const allowed = Object.keys(PROVIDERS[provider].settings);
  const out = {};
  for (const k of allowed) {
    const v = settings && typeof settings[k] === 'string' ? settings[k].trim().slice(0, 200) : '';
    if (v) out[k] = v;
  }
  return out;
}

/**
 * Saves (or replaces) a workspace's key, after asking the provider. A key the provider refuses is not saved.
 * Without apiKey, only the options change (the saved key is kept and checked again with them).
 */
async function save(workspaceId, provider, { apiKey, settings } = {}, userId = null) {
  if (!PROVIDERS[provider]) throw httpError(400, 'Unknown provider.', 'VALIDATION_ERROR');
  const existing = await get('SELECT key_ciphertext, settings_json FROM workspace_provider_keys WHERE workspace_id = ? AND provider = ?', [workspaceId, provider]);
  const key = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : (existing ? secretBox.decrypt(existing.key_ciphertext) : null);
  if (!key) throw httpError(400, 'Paste the API key.', 'VALIDATION_ERROR');
  if (key.length < 8 || key.length > 500 || /\s/.test(key)) throw httpError(400, 'That does not look like an API key.', 'VALIDATION_ERROR');
  const opts = settings === undefined && existing ? parse(existing.settings_json, {}) : cleanSettings(provider, settings);
  const check = await verify(provider, key, opts);
  if (check.status === 'invalid') throw Object.assign(httpError(400, check.message, 'PROVIDER_KEY_INVALID'), { check });
  await run(`INSERT INTO workspace_provider_keys (workspace_id, provider, key_ciphertext, key_last4, settings_json, status, status_message, checked_at, created_by, updated_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())
    ON DUPLICATE KEY UPDATE key_ciphertext = VALUES(key_ciphertext), key_last4 = VALUES(key_last4), settings_json = VALUES(settings_json), status = VALUES(status),
      status_message = VALUES(status_message), checked_at = VALUES(checked_at), updated_by = VALUES(updated_by), updated_at = UTC_TIMESTAMP()`,
  [workspaceId, provider, secretBox.encrypt(key), key.slice(-4), JSON.stringify(opts), check.status, check.message, userId, userId]);
  return { status: check.status, message: check.message };
}

/** Checks a saved key again (the provider may have revoked it, or credit ran out). */
async function recheck(workspaceId, provider) {
  const r = await get('SELECT key_ciphertext, settings_json FROM workspace_provider_keys WHERE workspace_id = ? AND provider = ?', [workspaceId, provider]);
  if (!r) throw httpError(404, 'This provider is not connected.', 'NOT_FOUND');
  const check = await verify(provider, secretBox.decrypt(r.key_ciphertext), parse(r.settings_json, {}));
  await run('UPDATE workspace_provider_keys SET status = ?, status_message = ?, checked_at = UTC_TIMESTAMP() WHERE workspace_id = ? AND provider = ?', [check.status, check.message, workspaceId, provider]);
  return check;
}

async function remove(workspaceId, provider) {
  const r = await run('DELETE FROM workspace_provider_keys WHERE workspace_id = ? AND provider = ?', [workspaceId, provider]);
  if (!r.changes) throw httpError(404, 'This provider is not connected.', 'NOT_FOUND');
}

async function setPreferences(workspaceId, { textProvider, imageProvider } = {}, userId = null) {
  if (textProvider !== undefined && textProvider !== null && !TEXT_PROVIDERS.includes(textProvider)) throw httpError(400, 'Choose an AI writing provider.', 'VALIDATION_ERROR');
  if (imageProvider !== undefined && imageProvider !== null && !IMAGE_PROVIDERS.includes(imageProvider)) throw httpError(400, 'Choose an image provider.', 'VALIDATION_ERROR');
  const cur = await prefsOf(workspaceId);
  const next = { textProvider: textProvider === undefined ? cur.textProvider : textProvider, imageProvider: imageProvider === undefined ? cur.imageProvider : imageProvider };
  await run(`INSERT INTO workspace_ai_settings (workspace_id, text_provider, image_provider, updated_by, updated_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP())
    ON DUPLICATE KEY UPDATE text_provider = VALUES(text_provider), image_provider = VALUES(image_provider), updated_by = VALUES(updated_by), updated_at = UTC_TIMESTAMP()`,
  [workspaceId, next.textProvider, next.imageProvider, userId]);
  return next;
}

/** Which providers each workspace has connected (Platform Admin overview; no keys). */
async function connectedByWorkspace(workspaceIds) {
  const ids = [...new Set(workspaceIds.map(Number).filter(Boolean))];
  if (!ids.length) return {};
  const rows = await all(`SELECT workspace_id, provider, status FROM workspace_provider_keys WHERE workspace_id IN (${ids.map(() => '?').join(',')})`, ids)
    .catch(err => { if (tableMissing(err)) return []; throw err; });
  const out = Object.fromEntries(ids.map(id => [id, []]));
  for (const r of rows) out[r.workspace_id].push({ provider: r.provider, name: PROVIDERS[r.provider]?.name || r.provider, status: r.status });
  return out;
}

module.exports = {
  PROVIDERS, PROVIDER_KEYS, TEXT_PROVIDERS, IMAGE_PROVIDERS,
  loadKeys, textChain, withWorkspace, middleware, keyFor, settingsFor, preferred, current,
  verify, balance, list, save, recheck, remove, setPreferences, connectedByWorkspace, keyRequired
};
