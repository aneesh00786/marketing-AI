const { all, get } = require('../db/database');

/**
 * Usage of the paid AI and third-party services, per workspace: this month, the last 30 days, and platform-wide.
 * Workspaces pay the AI providers directly (their own keys, lib/providerKeys.js); this only reports what was used.
 * Usage is recorded in usage_ledger (lib/usage.recordUsage); AI images and video count the Social Studio's credits.
 */
const SERVICES = {
  ai_text: { label: 'AI writing', units: 'requests', categories: ['ai_text'], why: 'Email and post writing, lead advice, Mark the assistant, product extraction', providers: ['openai', 'gemini', 'groq', 'openrouter'] },
  ai_media: { label: 'AI images & video', units: 'credits', categories: [], why: 'Social Studio images and carousels, presenter videos and voice-overs', providers: ['openai', 'fal', 'heygen', 'elevenlabs'] },
  voice_agent: { label: 'Mark voice agent', units: 'minutes', categories: ['voice_agent_minutes'], why: 'Live conversations with Mark', providers: ['elevenlabs'] },
  lead_discovery: { label: 'Lead discovery', units: 'Google requests', categories: ['places_search', 'places_details'], why: 'AI Lead Discovery searches and live business details', providers: ['google_places'] },
  calls: { label: 'Calls', units: 'minutes', categories: ['call_minutes'], why: 'Calls from the browser (CRM, Leads, campaigns)', providers: [] },
  email: { label: 'Emails sent', units: 'emails', categories: ['email_sent'], why: 'Every email the workspace sends (password resets are not counted)', providers: [] }
};
const SERVICE_KEYS = Object.keys(SERVICES);
const CATEGORY_SERVICE = Object.fromEntries(SERVICE_KEYS.flatMap(s => SERVICES[s].categories.map(c => [c, s])));
const MEDIA_CATEGORIES = ['ai_image', 'ai_video', 'ai_voice', 'ai_carousel', 'ai_video_edit'];

const monthStart = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1)).toISOString().slice(0, 19).replace('T', ' '); };
const safe = p => p.catch(err => { if (err && err.code === 'ER_NO_SUCH_TABLE') return []; throw err; });
const dayKey = d => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

/** This month's usage per service for many workspaces: { [workspaceId]: { [service]: number } }. */
async function monthByWorkspace(workspaceIds) {
  const ids = [...new Set(workspaceIds.map(Number).filter(Boolean))];
  if (!ids.length) return {};
  const ph = ids.map(() => '?').join(',');
  const since = monthStart();
  const rows = await all(`SELECT workspace_id, category, COALESCE(SUM(quantity), 0) AS q FROM usage_ledger WHERE workspace_id IN (${ph}) AND created_at >= ? GROUP BY workspace_id, category`, [...ids, since]);
  const media = await safe(all(`SELECT workspace_id, COALESCE(SUM(credits), 0) AS q FROM social_content_generations WHERE workspace_id IN (${ph}) AND status = 'completed' AND completed_at >= ? GROUP BY workspace_id`, [...ids, since]));
  const out = Object.fromEntries(ids.map(id => [id, Object.fromEntries(SERVICE_KEYS.map(s => [s, 0]))]));
  for (const r of rows) { const s = CATEGORY_SERVICE[r.category]; if (s) out[r.workspace_id][s] += Number(r.q) || 0; }
  for (const r of media) out[r.workspace_id].ai_media += Number(r.q) || 0;
  return out;
}

/** This month per service and provider for one workspace: [{ service, provider, quantity }]. */
async function byProvider(workspaceId) {
  const since = monthStart();
  const rows = await all(`SELECT category, COALESCE(provider_key, 'unknown') AS provider, COALESCE(SUM(quantity), 0) AS q FROM usage_ledger
    WHERE workspace_id = ? AND created_at >= ? GROUP BY category, provider`, [workspaceId, since]);
  const media = await safe(all(`SELECT COALESCE(provider, 'unknown') AS provider, COALESCE(SUM(credits), 0) AS q FROM social_content_generations
    WHERE workspace_id = ? AND status = 'completed' AND completed_at >= ? GROUP BY provider`, [workspaceId, since]));
  const acc = {};
  const add = (service, provider, q) => { const k = `${service}|${provider}`; (acc[k] = acc[k] || { service, provider, quantity: 0 }).quantity += Number(q) || 0; };
  for (const r of rows) { const s = CATEGORY_SERVICE[r.category]; if (s) add(s, r.provider, r.q); }
  for (const r of media) add('ai_media', r.provider, r.q);
  return Object.values(acc);
}

/** Daily usage per service for the last `days` days (UTC dates). */
async function daily(workspaceId, days = 30) {
  const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const rows = await all(`SELECT DATE(created_at) AS d, category, COALESCE(SUM(quantity), 0) AS q FROM usage_ledger WHERE workspace_id = ? AND created_at >= ? GROUP BY DATE(created_at), category`, [workspaceId, since]);
  const media = await safe(all(`SELECT DATE(completed_at) AS d, COALESCE(SUM(credits), 0) AS q FROM social_content_generations WHERE workspace_id = ? AND status = 'completed' AND completed_at >= ? GROUP BY DATE(completed_at)`, [workspaceId, since]));
  const out = {};
  for (let i = 0; i < days; i++) out[new Date(Date.now() - (days - 1 - i) * 864e5).toISOString().slice(0, 10)] = Object.fromEntries(SERVICE_KEYS.map(s => [s, 0]));
  for (const r of rows) { const s = CATEGORY_SERVICE[r.category]; if (s && out[dayKey(r.d)]) out[dayKey(r.d)][s] += Number(r.q) || 0; }
  for (const r of media) if (out[dayKey(r.d)]) out[dayKey(r.d)].ai_media += Number(r.q) || 0;
  return Object.entries(out).map(([date, v]) => ({ date, ...v }));
}

/** One workspace's usage summary: each service this month, by provider, and the last 30 days. */
async function summary(workspaceId) {
  const month = (await monthByWorkspace([workspaceId]))[workspaceId];
  const providers = await byProvider(workspaceId);
  const n = new Date();
  return {
    month: monthStart().slice(0, 7),
    monthEndsAt: new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1)).toISOString(),
    services: SERVICE_KEYS.map(s => ({ service: s, label: SERVICES[s].label, units: SERVICES[s].units, why: SERVICES[s].why, providers: SERVICES[s].providers,
      used: month[s], byProvider: providers.filter(p => p.service === s).sort((a, b) => b.quantity - a.quantity) })),
    daily: await daily(workspaceId, 30)
  };
}

/** Platform-wide this month, by service and provider. */
async function platformUsage() {
  const since = monthStart();
  const rows = await all(`SELECT category, COALESCE(provider_key, 'unknown') AS provider, COALESCE(SUM(quantity), 0) AS q, COUNT(DISTINCT workspace_id) AS ws
    FROM usage_ledger WHERE created_at >= ? GROUP BY category, provider`, [since]);
  const media = await safe(all(`SELECT COALESCE(provider, 'unknown') AS provider, COALESCE(SUM(credits), 0) AS q, COUNT(DISTINCT workspace_id) AS ws
    FROM social_content_generations WHERE status = 'completed' AND completed_at >= ? GROUP BY provider`, [since]));
  const acc = {};
  const add = (service, provider, q, ws) => {
    const k = `${service}|${provider}`;
    const r = (acc[k] = acc[k] || { service, label: SERVICES[service].label, units: SERVICES[service].units, provider, quantity: 0, workspaces: 0 });
    r.quantity += Number(q) || 0; r.workspaces = Math.max(r.workspaces, Number(ws) || 0);
  };
  for (const r of rows) { const s = CATEGORY_SERVICE[r.category]; if (s) add(s, r.provider, r.q, r.ws); }
  for (const r of media) add('ai_media', r.provider, r.q, r.ws);
  return Object.values(acc).sort((a, b) => SERVICE_KEYS.indexOf(a.service) - SERVICE_KEYS.indexOf(b.service) || b.quantity - a.quantity);
}

module.exports = { SERVICES, SERVICE_KEYS, CATEGORY_SERVICE, MEDIA_CATEGORIES, monthStart, monthByWorkspace, byProvider, daily, summary, platformUsage };
