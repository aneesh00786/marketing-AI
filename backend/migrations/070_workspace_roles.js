/**
 * Designations: each workspace defines its own roles below Owner and Admin (e.g. "Sales Executive", "Approver")
 * with the permissions each one has. Workspace Owner and Workspace Admin stay fixed in code.
 *
 * workspace_roles: one row per designation of a workspace (name unique per workspace; permissions as a JSON list).
 * workspaces.roles_seeded_at: set once the defaults (Marketing Manager, Approver, Member, with the permissions they
 * had in code) were added, so a designation an admin deletes is never added back. Every existing workspace is
 * seeded here; a new workspace is seeded on first use (lib/workspaceRoles.js).
 * Members keep their role name in workspace_members.role, so nothing about existing members changes.
 * Reversible: down() drops the table and the column (the code then falls back to the built-in roles).
 */
const DEFAULTS = {
  'Marketing Manager': ['members.view', 'agents.use', 'content.create', 'content.approve', 'content.publish', 'campaigns.manage',
    'analytics.view', 'inbox.view', 'inbox.reply', 'usage.view', 'leads.view', 'leads.manage', 'mail.view', 'mail.compose', 'mail.send'],
  Approver: ['members.view', 'agents.use', 'content.approve', 'analytics.view', 'inbox.view', 'leads.view', 'mail.view', 'mail.send'],
  Member: ['members.view', 'agents.use', 'content.create', 'analytics.view', 'inbox.view', 'leads.view', 'leads.manage', 'mail.view', 'mail.compose']
};
const DESCRIPTIONS = {
  'Marketing Manager': 'Runs campaigns and content, works leads, and writes and sends email.',
  Approver: 'Approves content and drafts and sends email.',
  Member: 'Works leads and writes content and email drafts for approval.'
};

module.exports = {
  id: '070_workspace_roles',
  DEFAULTS,
  DESCRIPTIONS,
  async up(db) {
    await db.ensureTable('workspace_roles', `CREATE TABLE workspace_roles (
      id INT AUTO_INCREMENT PRIMARY KEY,
      workspace_id INT NOT NULL,
      name VARCHAR(50) NOT NULL,
      description VARCHAR(255) NULL,
      capabilities_json TEXT NOT NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL,
      UNIQUE KEY uq_workspace_role_name (workspace_id, name),
      KEY idx_workspace_roles_ws (workspace_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.ensureColumn('workspaces', 'roles_seeded_at', 'DATETIME NULL');
    const workspaces = await db.query('SELECT id FROM workspaces WHERE roles_seeded_at IS NULL');
    for (const w of workspaces) {
      for (const [name, caps] of Object.entries(DEFAULTS)) {
        await db.query('INSERT IGNORE INTO workspace_roles (workspace_id, name, description, capabilities_json, created_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP())',
          [w.id, name, DESCRIPTIONS[name], JSON.stringify(caps)]);
      }
      await db.query('UPDATE workspaces SET roles_seeded_at = UTC_TIMESTAMP() WHERE id = ?', [w.id]);
    }
  },
  async down(db) {
    await db.query('DROP TABLE IF EXISTS workspace_roles').catch(() => null);
    await db.query('ALTER TABLE workspaces DROP COLUMN roles_seeded_at').catch(() => null);
  }
};
