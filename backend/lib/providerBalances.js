/**
 * The accounts the platform itself still pays for (Platform Admin → Usage): calling and transactional email. AI
 * providers are not here: every workspace connects and pays for its own (lib/providerKeys.js). Whether each is set
 * up, its live balance where the provider offers one through the API key, and a link to its billing page otherwise.
 * Keys never leave the server. Results are kept for 5 minutes so the page does not call the providers each time.
 */
const CACHE_MS = 5 * 60 * 1000;
let cache = null;

async function getJson(url, headers) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(url, { headers, signal: ctl.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok) { const e = new Error(body?.errors?.[0]?.detail || body?.error?.message || body?.detail?.message || body?.message || `HTTP ${res.status}`); e.status = res.status; throw e; }
    return body;
  } finally { clearTimeout(t); }
}

const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Each provider: env key, what it is used for, how to read its balance (when possible) and its billing page. */
const PROVIDERS = [
  { key: 'telnyx', name: 'Telnyx', usedFor: 'Calls, call transcription', env: 'TELNYX_API_KEY', dashboard: 'https://portal.telnyx.com/#/app/billing',
    async balance(k) {
      const d = (await getJson('https://api.telnyx.com/v2/balance', { Authorization: `Bearer ${k}` }))?.data || {};
      return { amount: num(d.available_credit ?? d.balance), currency: d.currency || 'USD', detail: d.credit_limit && Number(d.credit_limit) ? `Balance ${d.balance} ${d.currency || ''}, credit limit ${d.credit_limit}` : null };
    } },
  { key: 'zeptomail', name: 'ZeptoMail', usedFor: 'Transactional email', env: 'ZEPTOMAIL_TOKEN', dashboard: 'https://www.zoho.com/zeptomail/' }
];

async function providerBalances({ refresh = false } = {}) {
  if (!refresh && cache && Date.now() - cache.at < CACHE_MS) return { ...cache.value, cached: true };
  const providers = await Promise.all(PROVIDERS.map(async p => {
    const key = process.env[p.env];
    const base = { key: p.key, name: p.name, usedFor: p.usedFor, configured: !!key, dashboard: p.dashboard, live: !!p.balance };
    if (!key) return { ...base, status: 'not_configured' };
    if (!p.balance) return { ...base, status: 'dashboard_only', note: 'The provider does not show the balance through an API key. Open its billing page.' };
    try { return { ...base, status: 'ok', ...(await p.balance(key)) }; } catch (err) {
      return { ...base, status: 'error', error: err.status === 401 || err.status === 403 ? 'The key was refused (it may lack permission to read the balance).' : String(err.message || 'Could not read the balance.').slice(0, 200) };
    }
  }));
  const value = { providers, checkedAt: new Date().toISOString() };
  cache = { at: Date.now(), value };
  return { ...value, cached: false };
}

module.exports = { providerBalances, PROVIDERS, _resetCache: () => { cache = null; } };
