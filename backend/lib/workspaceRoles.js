/**
 * Designations (workspace roles). Workspace Owner and Workspace Admin are fixed: they run the workspace and always
 * have every permission (Admin all but billing). Every other role is a designation the workspace defines itself, with
 * the permissions chosen for it (workspace_roles, migration 070). A new workspace starts with Marketing Manager,
 * Approver and Member, which its Owners and Admins can then edit, rename or delete, and add their own.
 *
 * A member's role is the designation's name (workspace_members.role), read on every request, so a change to a
 * designation applies to its members at once. Routes check capabilities, never role names.
 */
const { get, all, run, withTransaction } = require('../db/database');
const { CAPABILITIES, ROLE_CAPABILITIES } = require('./permissions');

const OWNER = 'Workspace Owner';
const ADMIN = 'Workspace Admin';
const SYSTEM_ROLES = [OWNER, ADMIN];
/** What makes someone an Owner or Admin: never part of a designation. */
const RESERVED = ['workspace.manage', 'members.manage', 'billing.manage'];

/** The permissions a designation can have, grouped and labelled for the editor. Order = how they are shown. */
const CATALOG = [
  { group: 'Team', caps: [['members.view', 'See the team and their roles'], ['agents.use', 'Use the AI agents and Mark']] },
  { group: 'Leads', caps: [['leads.view', 'See leads'], ['leads.manage', 'Add, edit, assign and delete leads'], ['leads.email', 'Email a lead from the Leads page']] },
  { group: 'Mail Center', caps: [['mail.view', 'Open Mail Center (own mail)'], ['mail.compose', 'Write email and drafts'], ['mail.send', 'Send email and approve drafts'],
    ['mail.send_transactional', 'Send transactional email'], ['mail.view_all', 'See everyone\'s mail'], ['mail.configure', 'Manage mail settings']] },
  { group: 'Social media & content', caps: [['content.create', 'Create posts and content'], ['content.approve', 'Approve or reject content'], ['content.publish', 'Schedule and publish posts'],
    ['inbox.view', 'Read the social inbox'], ['inbox.reply', 'Reply in the social inbox']] },
  { group: 'Campaigns & analytics', caps: [['campaigns.manage', 'Plan and run AI campaigns'], ['analytics.view', 'See dashboards and analytics'], ['usage.view', 'See AI usage'],
    ['integrations.manage', 'Connect social and ad accounts'], ['settings.manage', 'Edit the business profile']] },
  { group: 'Team performance', caps: [['performance.view_team', 'See the whole team\'s performance'], ['performance.compare', 'Compare staff'], ['performance.export', 'Export team reports'],
    ['performance.view_transcripts', 'Read others\' call transcripts'], ['performance.manage_targets', 'Set staff targets'], ['performance.configure_scoring', 'Configure performance scoring'],
    ['performance.schedule_reports', 'Schedule performance reports']] }
];
const ASSIGNABLE = CATALOG.flatMap(g => g.caps.map(([k]) => k));
/** A permission that only works with another one: the other is added with it. */
const REQUIRES = {
  'leads.manage': 'leads.view', 'leads.email': 'leads.view',
  'mail.compose': 'mail.view', 'mail.send': 'mail.view', 'mail.send_transactional': 'mail.send', 'mail.view_all': 'mail.view', 'mail.configure': 'mail.view',
  'inbox.reply': 'inbox.view',
  'performance.view_team': 'analytics.view', 'performance.compare': 'analytics.view', 'performance.export': 'analytics.view', 'performance.view_transcripts': 'analytics.view',
  'performance.manage_targets': 'analytics.view', 'performance.configure_scoring': 'analytics.view', 'performance.schedule_reports': 'analytics.view'
};
const DEFAULTS = require('../migrations/070_workspace_roles').DEFAULTS;
const DESCRIPTIONS = require('../migrations/070_workspace_roles').DESCRIPTIONS;

function httpError(status, message, code) { return Object.assign(new Error(message), { status, code, expose: true }); }

/** Known permissions only, each with what it needs, in catalogue order. */
function cleanCapabilities(list) {
  const want = new Set((Array.isArray(list) ? list : []).map(String).filter(c => ASSIGNABLE.includes(c)));
  for (const c of [...want]) { let r = REQUIRES[c]; while (r) { want.add(r); r = REQUIRES[r]; } }
  return ASSIGNABLE.filter(c => want.has(c));
}

/** Adds the default designations to a workspace once (a designation deleted later is never added back). */
async function ensureSeeded(workspaceId) {
  const w = await get('SELECT roles_seeded_at FROM workspaces WHERE id = ?', [workspaceId]).catch(() => null);
  if (!w || w.roles_seeded_at) return;
  for (const [name, caps] of Object.entries(DEFAULTS)) {
    await run('INSERT IGNORE INTO workspace_roles (workspace_id, name, description, capabilities_json, created_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP())',
      [workspaceId, name, DESCRIPTIONS[name], JSON.stringify(caps)]);
  }
  await run('UPDATE workspaces SET roles_seeded_at = UTC_TIMESTAMP() WHERE id = ? AND roles_seeded_at IS NULL', [workspaceId]);
}

const parseCaps = json => { try { return JSON.parse(json || '[]'); } catch { return []; } };

/** The permissions of a role in a workspace (a Set). An unknown role has none (fails closed). */
async function roleCapabilities(workspaceId, role) {
  if (SYSTEM_ROLES.includes(role)) return new Set(ROLE_CAPABILITIES[role]);
  let row = await get('SELECT capabilities_json FROM workspace_roles WHERE workspace_id = ? AND name = ?', [workspaceId, role]).catch(err => {
    if (err.code === 'ER_NO_SUCH_TABLE') return { fallback: true };
    throw err;
  });
  // Before migration 070: the built-in roles.
  if (row && row.fallback) return new Set(ROLE_CAPABILITIES[role] || []);
  if (!row) {
    await ensureSeeded(workspaceId);
    row = await get('SELECT capabilities_json FROM workspace_roles WHERE workspace_id = ? AND name = ?', [workspaceId, role]);
  }
  return new Set(row ? parseCaps(row.capabilities_json).filter(c => ASSIGNABLE.includes(c)) : []);
}

/** Whether a role can be given to a member: Owner, Admin, or one of the workspace's designations. */
async function roleExists(workspaceId, role) {
  if (SYSTEM_ROLES.includes(role)) return true;
  await ensureSeeded(workspaceId);
  return !!(await get('SELECT 1 AS x FROM workspace_roles WHERE workspace_id = ? AND name = ?', [workspaceId, role]));
}

/** Role names for pickers: Owner, Admin, then the designations A–Z. */
async function roleNames(workspaceId) {
  await ensureSeeded(workspaceId);
  const rows = await all('SELECT name FROM workspace_roles WHERE workspace_id = ? ORDER BY name', [workspaceId]);
  return [...SYSTEM_ROLES, ...rows.map(r => r.name)];
}

const present = (r, counts) => ({
  id: r.id, name: r.name, description: r.description || null, capabilities: cleanCapabilities(parseCaps(r.capabilities_json)),
  members: Number(counts.get(r.name) || 0), system: false
});

/** Everything the designations editor needs. */
async function listRoles(workspaceId) {
  await ensureSeeded(workspaceId);
  const rows = await all('SELECT * FROM workspace_roles WHERE workspace_id = ? ORDER BY name', [workspaceId]);
  const counts = new Map((await all("SELECT role, COUNT(*) AS n FROM workspace_members WHERE workspace_id = ? AND status = 'Active' GROUP BY role", [workspaceId])).map(r => [r.role, r.n]));
  return {
    system: SYSTEM_ROLES.map(name => ({ name, description: name === OWNER ? 'Owns the workspace: every permission, including billing.' : 'Runs the workspace: every permission except billing.',
      capabilities: ROLE_CAPABILITIES[name].filter(c => ASSIGNABLE.includes(c)), members: Number(counts.get(name) || 0), system: true })),
    roles: rows.map(r => present(r, counts)),
    catalog: CATALOG.map(g => ({ group: g.group, capabilities: g.caps.map(([key, label]) => ({ key, label, requires: REQUIRES[key] || null })) }))
  };
}

const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} &/().,'-]{0,49}$/u;
function cleanName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw httpError(400, 'Enter a name for the designation.', 'VALIDATION_ERROR');
  if (!NAME_RE.test(name)) throw httpError(400, 'Use letters, numbers, spaces and simple punctuation (up to 50 characters).', 'VALIDATION_ERROR');
  if (SYSTEM_ROLES.some(s => s.toLowerCase() === name.toLowerCase()) || /^(owner|admin)$/i.test(name)) {
    throw httpError(400, `"${name}" is a built-in role. Choose another name.`, 'RESERVED_NAME');
  }
  return name;
}
const cleanDescription = d => (d === undefined ? undefined : (String(d ?? '').trim().slice(0, 255) || null));

async function requireRole(workspaceId, rawId) {
  const row = await get('SELECT * FROM workspace_roles WHERE id = ? AND workspace_id = ?', [Number(rawId) || 0, workspaceId]);
  if (!row) throw httpError(404, 'Designation not found.', 'NOT_FOUND');
  return row;
}

async function createRole(workspaceId, userId, input = {}) {
  await ensureSeeded(workspaceId);
  const name = cleanName(input.name);
  const caps = cleanCapabilities(input.capabilities);
  const count = await get('SELECT COUNT(*) AS n FROM workspace_roles WHERE workspace_id = ?', [workspaceId]);
  if (Number(count.n) >= 50) throw httpError(409, 'A workspace can have at most 50 designations.', 'ROLE_LIMIT');
  try {
    const ins = await run('INSERT INTO workspace_roles (workspace_id, name, description, capabilities_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())',
      [workspaceId, name, cleanDescription(input.description) ?? null, JSON.stringify(caps), userId || null]);
    return { id: ins.lastID, name, capabilities: caps };
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw httpError(409, `There is already a designation called "${name}".`, 'DUPLICATE_ROLE');
    throw err;
  }
}

/**
 * Edits a designation. A new name moves its members and pending invitations to it (one transaction). Permissions
 * apply to its members on their next request. Returns what changed, for the audit log.
 */
async function updateRole(workspaceId, rawId, input = {}) {
  const row = await requireRole(workspaceId, rawId);
  const name = input.name === undefined ? row.name : cleanName(input.name);
  const caps = input.capabilities === undefined ? cleanCapabilities(parseCaps(row.capabilities_json)) : cleanCapabilities(input.capabilities);
  const description = cleanDescription(input.description);
  try {
    await withTransaction(async tx => {
      await tx.run('UPDATE workspace_roles SET name = ?, capabilities_json = ?, description = COALESCE(?, description), updated_at = UTC_TIMESTAMP() WHERE id = ?',
        [name, JSON.stringify(caps), description === undefined ? null : description, row.id]);
      if (description === null) await tx.run('UPDATE workspace_roles SET description = NULL WHERE id = ?', [row.id]);
      if (name !== row.name) {
        await tx.run('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND role = ?', [name, workspaceId, row.name]);
        await tx.run("UPDATE workspace_invitations SET role = ? WHERE workspace_id = ? AND role = ? AND status = 'pending'", [name, workspaceId, row.name]);
      }
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw httpError(409, `There is already a designation called "${name}".`, 'DUPLICATE_ROLE');
    throw err;
  }
  const before = cleanCapabilities(parseCaps(row.capabilities_json));
  return { id: row.id, from: row.name, name, capabilities: caps, added: caps.filter(c => !before.includes(c)), removed: before.filter(c => !caps.includes(c)) };
}

/** A designation still held by a member or a pending invitation cannot be deleted: move them to another first. */
async function deleteRole(workspaceId, rawId) {
  const row = await requireRole(workspaceId, rawId);
  const m = await get("SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = ? AND role = ? AND status = 'Active'", [workspaceId, row.name]);
  const i = await get("SELECT COUNT(*) AS n FROM workspace_invitations WHERE workspace_id = ? AND role = ? AND status = 'pending'", [workspaceId, row.name]);
  if (Number(m.n) || Number(i.n)) {
    const parts = [Number(m.n) ? `${m.n} member${Number(m.n) === 1 ? '' : 's'}` : null, Number(i.n) ? `${i.n} pending invitation${Number(i.n) === 1 ? '' : 's'}` : null].filter(Boolean);
    throw httpError(409, `${parts.join(' and ')} still ${Number(m.n) + Number(i.n) === 1 ? 'has' : 'have'} the ${row.name} designation. Give them another one first.`, 'ROLE_IN_USE');
  }
  await run('DELETE FROM workspace_roles WHERE id = ?', [row.id]);
  return { id: row.id, name: row.name, deleted: true };
}

module.exports = {
  OWNER, ADMIN, SYSTEM_ROLES, RESERVED, CATALOG, ASSIGNABLE, REQUIRES,
  cleanCapabilities, ensureSeeded, roleCapabilities, roleExists, roleNames, listRoles, createRole, updateRole, deleteRole
};
