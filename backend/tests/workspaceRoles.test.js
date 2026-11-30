const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

// Designations: each workspace defines its own roles below Owner and Admin, with the permissions it chooses.
// Changes apply to members on their next request; Owner and Admin stay fixed.
const db = () => h.db();
let W; let MEM; let OTHER;
const api = (who, method, p, body) => h.api(method, p, { token: who.token, body });
const roles = who => api(who, 'GET', '/api/v1/workspace/roles').then(r => r.data);
const caps = async who => (await api(who, 'GET', '/api/v1/auth/me')).data.capabilities;

test.before(async () => {
  await h.prepareDatabase();
  W = await h.createWorkspace({ name: 'Designations' });
  MEM = await h.addMember(W.workspaceId, 'Member');
  OTHER = await h.createWorkspace({ name: 'Another company' });
});
test.after(() => h.shutdown());

test('a workspace starts with Owner and Admin (fixed) and Marketing Manager, Approver and Member (editable)', async () => {
  const r = await roles(W);
  assert.deepEqual(r.system.map(x => x.name), ['Workspace Owner', 'Workspace Admin']);
  assert.deepEqual(r.roles.map(x => x.name), ['Approver', 'Marketing Manager', 'Member']);
  assert.ok(r.roles.find(x => x.name === 'Member').capabilities.includes('mail.compose'));
  assert.equal(r.roles.find(x => x.name === 'Member').members, 1);
  const offered = r.catalog.flatMap(g => g.capabilities.map(c => c.key));
  for (const reserved of ['members.manage', 'workspace.manage', 'billing.manage']) assert.ok(!offered.includes(reserved), `${reserved} is for Owners/Admins only`);
  assert.deepEqual(await caps(MEM), [...new Set(await caps(MEM))], 'no duplicates');
  assert.ok((await caps(MEM)).includes('leads.manage'), 'existing members keep their permissions');
});

test('an Admin creates a designation with chosen permissions (prerequisites added, Owner-only ones dropped) and gives it to a member', async () => {
  const create = await api(W, 'POST', '/api/v1/workspace/roles', { name: 'Sales Executive', description: 'Field sales', capabilities: ['leads.manage', 'mail.send', 'members.manage', 'nonsense'] });
  assert.equal(create.status, 200, JSON.stringify(create.data));
  assert.deepEqual(create.data.role.capabilities, ['leads.view', 'leads.manage', 'mail.view', 'mail.send']);
  const sales = await h.addMember(W.workspaceId, 'Member');
  assert.equal((await api(W, 'PATCH', `/api/v1/workspace/members/${sales.userId}`, { role: 'Sales Executive' })).status, 200);
  assert.deepEqual((await caps(sales)).sort(), ['leads.manage', 'leads.view', 'mail.send', 'mail.view']);
  assert.equal((await api(sales, 'POST', '/api/v1/leads', { name: 'From a designation' })).status, 200);
  assert.equal((await api(sales, 'GET', '/api/v1/workspace/members')).status, 403, 'not chosen: members.view');

  // Changing the designation's permissions applies on the member's next request.
  const id = create.data.role.id;
  const edit = await api(W, 'PATCH', `/api/v1/workspace/roles/${id}`, { capabilities: ['leads.view', 'members.view'] });
  assert.deepEqual([edit.status, edit.data.role.removed.includes('leads.manage')], [200, true]);
  assert.equal((await api(sales, 'POST', '/api/v1/leads', { name: 'Not any more' })).status, 403);
  assert.equal((await api(sales, 'GET', '/api/v1/workspace/members')).status, 200);
  assert.ok(await db().get("SELECT 1 AS x FROM audit_logs WHERE workspace_id = ? AND action = 'workspace.role_updated'", [W.workspaceId]));
});

test('renaming moves members and pending invitations; a designation in use cannot be deleted', async () => {
  const id = (await api(W, 'POST', '/api/v1/workspace/roles', { name: 'Telecaller', capabilities: ['leads.view'] })).data.role.id;
  const t = await h.addMember(W.workspaceId, 'Telecaller');
  const inv = await api(W, 'POST', '/api/v1/workspace/invitations', { email: `new-${Date.now()}@client-co.io`, role: 'Telecaller' });
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  assert.equal((await api(W, 'PATCH', `/api/v1/workspace/roles/${id}`, { name: 'Calling Agent' })).status, 200);
  assert.equal((await db().get('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [W.workspaceId, t.userId])).role, 'Calling Agent');
  assert.equal((await db().get("SELECT role FROM workspace_invitations WHERE workspace_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", [W.workspaceId])).role, 'Calling Agent');
  assert.ok((await caps(t)).includes('leads.view'), 'the member keeps the permissions');
  const busy = await api(W, 'DELETE', `/api/v1/workspace/roles/${id}`);
  assert.deepEqual([busy.status, busy.data.code], [409, 'ROLE_IN_USE']);
  assert.match(busy.data.error, /1 member and 1 pending invitation/);
});

test('names are checked; Owners and Admins stay fixed; only Owners/Admins edit; nothing crosses workspaces', async () => {
  for (const name of ['', 'Workspace Admin', 'admin', 'Owner', '<script>']) {
    assert.equal((await api(W, 'POST', '/api/v1/workspace/roles', { name, capabilities: [] })).status, 400, JSON.stringify(name));
  }
  assert.equal((await api(W, 'POST', '/api/v1/workspace/roles', { name: 'member', capabilities: [] })).data.code, 'DUPLICATE_ROLE', 'names are compared without case');
  assert.equal((await api(W, 'POST', '/api/v1/workspace/roles', { name: 'Member', capabilities: [] })).data.code, 'DUPLICATE_ROLE');
  assert.equal((await api(MEM, 'POST', '/api/v1/workspace/roles', { name: 'Sneaky', capabilities: ['leads.manage'] })).status, 403);
  assert.equal((await roles(MEM)).roles.length > 0, true, 'members may read them');
  // A designation of one workspace is not a role in another.
  const other = await h.addMember(OTHER.workspaceId, 'Member');
  const r = await api(OTHER, 'PATCH', `/api/v1/workspace/members/${other.userId}`, { role: 'Sales Executive' });
  assert.equal(r.status, 400);
  const theirs = (await roles(W)).roles.find(x => x.name === 'Approver');
  assert.equal((await api(OTHER, 'PATCH', `/api/v1/workspace/roles/${theirs.id}`, { capabilities: ['leads.manage'] })).status, 404);
  assert.equal((await api(OTHER, 'DELETE', `/api/v1/workspace/roles/${theirs.id}`)).status, 404);
});

test('an unused designation can be deleted, and then cannot be given to anyone; a default deleted stays deleted', async () => {
  const id = (await api(W, 'POST', '/api/v1/workspace/roles', { name: 'Intern', capabilities: ['leads.view'] })).data.role.id;
  assert.equal((await api(W, 'DELETE', `/api/v1/workspace/roles/${id}`)).status, 200);
  const m = await h.addMember(W.workspaceId, 'Member');
  assert.equal((await api(W, 'PATCH', `/api/v1/workspace/members/${m.userId}`, { role: 'Intern' })).status, 400);
  const approver = (await roles(W)).roles.find(x => x.name === 'Approver');
  assert.equal((await api(W, 'DELETE', `/api/v1/workspace/roles/${approver.id}`)).status, 200);
  assert.ok(!(await roles(W)).roles.some(x => x.name === 'Approver'), 'not seeded again');
});
