const { get, all } = require('../../db/database');
const usage = require('../../lib/usageReport');
const providerKeys = require('../../lib/providerKeys');
const { providerBalances } = require('../../lib/providerBalances');

/**
 * Platform Admin → Usage: what each workspace used this month and which AI accounts it connected (never the keys;
 * workspaces pay their providers directly), platform-wide usage by provider, and the balances of the accounts the
 * platform itself still pays for (calling, transactional email).
 */
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const MAX_LIST = 200;

async function overview(query = {}) {
  const q = String(query.q || '').trim().slice(0, 100);
  const params = [];
  let where = "WHERE w.status = 'Active'";
  if (q) { where += ' AND w.name LIKE ?'; params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`); }
  const rows = await all(`SELECT w.id, w.name FROM workspaces w ${where} ORDER BY w.id DESC LIMIT ${MAX_LIST + 1}`, params);
  const list = rows.slice(0, MAX_LIST);
  const month = await usage.monthByWorkspace(list.map(r => r.id));
  const connected = await providerKeys.connectedByWorkspace(list.map(r => r.id));
  return {
    month: usage.monthStart().slice(0, 7),
    services: usage.SERVICE_KEYS.map(s => ({ service: s, label: usage.SERVICES[s].label, units: usage.SERVICES[s].units })),
    usage: await usage.platformUsage(),
    workspaces: list.map(r => ({ id: r.id, name: r.name, usage: month[r.id], providers: connected[r.id] || [] })),
    truncated: rows.length > MAX_LIST
  };
}

async function workspaceUsage(rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Choose a workspace.', 'VALIDATION_ERROR');
  const w = await get('SELECT id, name, status FROM workspaces WHERE id = ?', [id]);
  if (!w) throw httpError(404, 'Workspace not found.', 'NOT_FOUND');
  const providers = (await providerKeys.list(id)).providers.map(p => ({ provider: p.provider, name: p.name, usedFor: p.usedFor, connected: p.connected, status: p.status, checkedAt: p.checkedAt }));
  return { workspace: w, providers, ...(await usage.summary(id)) };
}

const balances = query => providerBalances({ refresh: query.refresh === '1' });

module.exports = { overview, workspaceUsage, balances };
