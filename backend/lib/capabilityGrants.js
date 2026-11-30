/**
 * Per-member capability grants on top of the member's role (workspace_member_capability_grants).
 *
 * Only capabilities listed in GRANTABLE are honoured, and only while the member's current role
 * includes the prerequisite capability. Everything fails closed: an unknown capability, an
 * ineligible role, or an error reading grants (e.g. before migration 025) gives the role's
 * capabilities and nothing more.
 */
const { all } = require('../db/database');
const { roleCapabilities } = require('./workspaceRoles');

const GRANTABLE = {
  // A Member writes email but does not send it; this lets one member send as well.
  'mail.send': { requires: 'mail.compose', label: 'Send email' },
  'mail.send_transactional': { requires: 'mail.send', label: 'Send transactional email (Compose)' },
  // See every draft, email and campaign in Mail Center, not only one's own (Owners/Admins always do).
  'leads.email': { requires: 'leads.view', label: 'Email leads (from the Leads page)' },
  'mail.configure': { requires: 'mail.view', label: 'Manage mail settings (mailbox, marketing approval, tracking, Amazon SES)' },
  'mail.view_all': { requires: 'mail.view', label: 'View all mail (everyone\'s drafts, emails and campaigns)' },
  // Team Performance for everyone (Owners/Admins always have it): e.g. a Marketing Manager leading the team.
  'performance.view_team': { requires: 'analytics.view', label: 'View team performance' },
  // Set and change staff targets (Owners/Admins always can).
  'performance.manage_targets': { requires: 'analytics.view', label: 'Manage staff targets' },
  // Each needs "View team performance" to matter (except scoring); Owners/Admins always have them.
  'performance.compare': { requires: 'analytics.view', label: 'Compare staff' },
  'performance.export': { requires: 'analytics.view', label: 'Export team reports' },
  'performance.view_transcripts': { requires: 'analytics.view', label: 'View call transcripts of others' },
  'performance.configure_scoring': { requires: 'analytics.view', label: 'Configure performance scoring' },
  'performance.schedule_reports': { requires: 'analytics.view', label: 'Schedule performance reports' }
};

/**
 * 'role' (already included), 'eligible' (may be granted) or 'not_eligible', given the role's permissions (a Set from
 * workspaceRoles.roleCapabilities: roles are designations each workspace defines).
 */
function eligibility(roleCaps, capability) {
  const g = GRANTABLE[capability];
  if (!g) return 'not_eligible';
  if (roleCaps.has(capability)) return 'role';
  return roleCaps.has(g.requires) ? 'eligible' : 'not_eligible';
}

/** The member's capabilities: their role's (designation's) capabilities plus grants it currently qualifies for. */
async function effectiveCapabilities(workspaceId, userId, role) {
  const roleCaps = await roleCapabilities(workspaceId, role);
  const caps = new Set(roleCaps);
  let rows = [];
  try {
    rows = await all('SELECT capability FROM workspace_member_capability_grants WHERE workspace_id = ? AND user_id = ?', [workspaceId, userId]);
  } catch {
    return caps; // fail closed: role only
  }
  for (const r of rows) {
    if (eligibility(roleCaps, r.capability) === 'eligible') caps.add(r.capability);
  }
  return caps;
}

module.exports = { GRANTABLE, eligibility, effectiveCapabilities };
