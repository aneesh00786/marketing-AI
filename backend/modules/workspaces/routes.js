const express = require('express');
const { z } = require('zod');
const authService = require('../../services/authService');
const { LEGACY_WORKSPACE_ID, requireCapability } = require('../../middleware/auth');
const members = require('./memberService');
const profiles = require('./profileService');
const { audit } = require('../../lib/audit');
const { rateLimit } = require('../../lib/rateLimit');

/**
 * Workspaces of the signed-in user: list, create, switch. Mounted before the legacy
 * (workspace 1 only) gate so every workspace can use it. A workspace id from the browser is
 * never trusted: switching and creating always check (or create) an active membership on the
 * server and return a new token scoped to that workspace.
 */
const router = express.Router();
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(err => {
  if (err instanceof z.ZodError) {
    return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', error: err.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
  }
  if (err.status && err.status < 500) return res.status(err.status).json({ success: false, code: err.code, error: err.message });
  next(err);
});

// Signed-in members only (tool-secret calls have no user and cannot switch or create).
const member = (req, res, next) => (req.auth && req.auth.userId
  ? next()
  : res.status(401).json({ success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' }));

const createLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyFn: req => `workspaces.create:${req.auth?.userId || req.ip}`,
  message: 'Too many workspaces created. Please try again later.'
});

// Audit entries belong to the workspace acted on (the new one), keeping request id and IP.
const auditCtx = (req, workspaceId) => ({ auth: { ...req.auth, workspaceId }, requestId: req.requestId, ip: req.ip });

/** Workspace-1-only (legacy) modules work only in that workspace; the UI says so elsewhere. */
const describe = w => ({ ...w, legacyModules: w.id === LEGACY_WORKSPACE_ID });

router.get('/api/v1/workspaces', member, wrap(async (req, res) => {
  const workspaces = await authService.listMemberships(req.auth.userId);
  res.json({ success: true, currentWorkspaceId: req.auth.workspaceId, workspaces: workspaces.map(describe) });
}));

router.post('/api/v1/workspaces', member, createLimit, wrap(async (req, res) => {
  const v = z.object({
    name: z.string().trim().min(2, 'Enter a workspace name (at least 2 characters).').max(100),
    industry: z.string().trim().max(100).optional().nullable()
  }).strict().parse(req.body || {});
  const session = await authService.createWorkspaceForUser(req.auth.userId, v);
  await audit(auditCtx(req, session.workspace.id), 'workspace.created', { resourceType: 'workspace', resourceId: session.workspace.id });
  res.json({ success: true, ...session, workspace: describe(session.workspace), workspaces: session.workspaces.map(describe) });
}));

router.post(['/api/v1/auth/switch-workspace', '/api/auth/switch-workspace'], member, wrap(async (req, res) => {
  const v = z.object({ workspaceId: z.union([z.number().int().positive(), z.string().regex(/^\d+$/).transform(Number)]) }).strict().parse(req.body || {});
  const session = await authService.switchWorkspace(req.auth.userId, v.workspaceId);
  await audit(auditCtx(req, session.workspace.id), 'auth.workspace_switched', { resourceType: 'workspace', resourceId: session.workspace.id, metadata: { from: req.auth.workspaceId } });
  res.json({ success: true, ...session, workspace: describe(session.workspace), workspaces: session.workspaces.map(describe) });
}));

// ---------------------------------------------------------------- members & invitations
// The workspace is always the session's; target users and invitations are checked against it.
const inviteLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, keyFn: req => `members.invite:${req.auth?.workspaceId}:${req.auth?.userId || req.ip}`, message: 'Too many invitations. Please try again later.' });
const answerLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, keyFn: req => `invitations.answer:${req.auth?.userId || req.ip}`, message: 'Too many attempts. Please wait a few minutes.' });

// Business profile of the current workspace (read: any member; write: Owners/Admins).
router.get(['/api/v1/business-profile', '/api/business-profile', '/api/workspaces/current'], member, wrap(async (req, res) => {
  res.json({ success: true, ...(await profiles.getProfile(req)) });
}));

router.put(['/api/v1/business-profile', '/api/business-profile'], member, requireCapability('settings.manage'), wrap(async (req, res) => {
  const r = await profiles.updateProfile(req, req.body);
  await audit(auditCtx(req, req.auth.workspaceId), r.created ? 'workspace.business_profile_created' : 'workspace.business_profile_updated', { resourceType: 'business_profile', resourceId: r.profile.id, metadata: { fields: r.fields } });
  res.json({ success: true, message: 'Business profile updated successfully', businessProfile: r.profile });
}));

// Designations (roles below Owner and Admin): anyone who sees the team may read them; Owners and Admins edit them.
const designations = require('../../lib/workspaceRoles');
// AI & Usage (Owners/Admins): the workspace's own AI and third-party accounts (keys are never returned) and usage.
const providerKeys = require('../../lib/providerKeys');
const manageWs = [member, requireCapability('workspace.manage')];
router.get('/api/v1/workspace/ai-providers', ...manageWs, wrap(async (req, res) => {
  res.json({ success: true, ...(await providerKeys.list(req.auth.workspaceId, { withBalances: req.query.balances === '1' })) });
}));
router.put('/api/v1/workspace/ai-providers/:provider', ...manageWs, wrap(async (req, res) => {
  const v = z.object({ apiKey: z.string().max(500).optional(), settings: z.record(z.string().max(200)).optional() }).strict().parse(req.body || {});
  const r = await providerKeys.save(req.auth.workspaceId, req.params.provider, v, req.auth.userId);
  // Never the key itself: only which provider, whether a new key was given and the result.
  await audit(req, 'workspace.ai_provider_saved', { resourceType: 'ai_provider', metadata: { provider: req.params.provider, newKey: !!v.apiKey, status: r.status } });
  if (req.params.provider === 'elevenlabs') require('../../services/voiceStatus').clearVoiceStatusCache(req.auth.workspaceId);
  res.json({ success: true, result: r, ...(await providerKeys.list(req.auth.workspaceId)) });
}));
router.post('/api/v1/workspace/ai-providers/:provider/check', ...manageWs, wrap(async (req, res) => {
  const r = await providerKeys.recheck(req.auth.workspaceId, req.params.provider);
  res.json({ success: true, result: r, ...(await providerKeys.list(req.auth.workspaceId, { withBalances: true })) });
}));
router.delete('/api/v1/workspace/ai-providers/:provider', ...manageWs, wrap(async (req, res) => {
  await providerKeys.remove(req.auth.workspaceId, req.params.provider);
  await audit(req, 'workspace.ai_provider_removed', { resourceType: 'ai_provider', metadata: { provider: req.params.provider } });
  if (req.params.provider === 'elevenlabs') require('../../services/voiceStatus').clearVoiceStatusCache(req.auth.workspaceId);
  res.json({ success: true, ...(await providerKeys.list(req.auth.workspaceId)) });
}));
router.put('/api/v1/workspace/ai-preferences', ...manageWs, wrap(async (req, res) => {
  const v = z.object({ textProvider: z.string().max(32).nullable().optional(), imageProvider: z.string().max(32).nullable().optional() }).strict().parse(req.body || {});
  const prefs = await providerKeys.setPreferences(req.auth.workspaceId, v, req.auth.userId);
  await audit(req, 'workspace.ai_preferences_changed', { resourceType: 'workspace', metadata: prefs });
  res.json({ success: true, ...prefs });
}));
router.get('/api/v1/workspace/usage', ...manageWs, wrap(async (req, res) => {
  await require('../../services/voiceSessions').settle(req.auth.workspaceId).catch(() => null);
  res.json({ success: true, ...(await require('../../lib/usageReport').summary(req.auth.workspaceId)) });
}));
router.get('/api/v1/workspace/roles', member, requireCapability('members.view'), wrap(async (req, res) => res.json({ success: true, ...(await designations.listRoles(req.auth.workspaceId)) })));
router.post('/api/v1/workspace/roles', member, requireCapability('members.manage'), wrap(async (req, res) => {
  const r = await designations.createRole(req.auth.workspaceId, req.auth.userId, req.body || {});
  await audit(req, 'workspace.role_created', { resourceType: 'workspace_role', resourceId: r.id, metadata: { name: r.name, capabilities: r.capabilities } });
  res.json({ success: true, role: r });
}));
router.patch('/api/v1/workspace/roles/:id', member, requireCapability('members.manage'), wrap(async (req, res) => {
  const r = await designations.updateRole(req.auth.workspaceId, req.params.id, req.body || {});
  await audit(req, 'workspace.role_updated', { resourceType: 'workspace_role', resourceId: r.id, metadata: { from: r.from, name: r.name, added: r.added, removed: r.removed } });
  res.json({ success: true, role: r });
}));
router.delete('/api/v1/workspace/roles/:id', member, requireCapability('members.manage'), wrap(async (req, res) => {
  const r = await designations.deleteRole(req.auth.workspaceId, req.params.id);
  await audit(req, 'workspace.role_deleted', { resourceType: 'workspace_role', resourceId: r.id, metadata: { name: r.name } });
  res.json({ success: true, ...r });
}));
router.get('/api/v1/workspace/members', member, requireCapability('members.view'), wrap(async (req, res) => res.json({ success: true, ...(await members.listMembers(req)) })));
router.post('/api/v1/workspace/invitations', member, requireCapability('members.manage'), inviteLimit, wrap(async (req, res) => res.json({ success: true, ...(await members.invite(req, req.body)) })));
router.post('/api/v1/workspace/invitations/:id/resend', member, requireCapability('members.manage'), inviteLimit, wrap(async (req, res) => res.json({ success: true, ...(await members.resend(req, req.params.id)) })));
router.post('/api/v1/workspace/invitations/:id/cancel', member, requireCapability('members.manage'), wrap(async (req, res) => res.json({ success: true, ...(await members.cancel(req, req.params.id)) })));
router.patch('/api/v1/workspace/members/:userId', member, requireCapability('members.manage'), wrap(async (req, res) => res.json({ success: true, ...(await members.changeRole(req, req.params.userId, req.body)) })));
// Per-member permission grants (Owners/Admins: members.manage). Only grantable capabilities are accepted.
router.put('/api/v1/workspace/members/:userId/grants/:capability', member, requireCapability('members.manage'), wrap(async (req, res) => res.json({ success: true, ...(await members.grantCapability(req, req.params.userId, req.params.capability)) })));
router.delete('/api/v1/workspace/members/:userId/grants/:capability', member, requireCapability('members.manage'), wrap(async (req, res) => res.json({ success: true, ...(await members.revokeCapability(req, req.params.userId, req.params.capability)) })));
// Sections a member can open (Owners/Admins: members.manage), and CRM access (platform admin only).
// "Log in as user" (Owners/Admins): signs the caller out and returns a session as that member.
router.post('/api/v1/workspace/members/:userId/login-as', member, requireCapability('members.manage'), wrap(async (req, res) => {
  const session = await members.loginAs(req, req.params.userId);
  res.json({ success: true, ...session, workspace: describe(session.workspace), workspaces: session.workspaces.map(describe), impersonating: true });
}));
router.put('/api/v1/workspace/members/:userId/modules', member, requireCapability('members.manage'), wrap(async (req, res) => res.json({ success: true, ...(await members.setModules(req, req.params.userId, req.body)) })));
router.put('/api/v1/workspace/members/:userId/calling', member, requireCapability('members.manage'), wrap(async (req, res) => res.json({ success: true, ...(await members.setCalling(req, req.params.userId, req.body)) })));
router.put('/api/v1/workspace/members/:userId/crm', member, requireCapability('members.manage'), wrap(async (req, res) => res.json({ success: true, ...(await members.setCrmAccess(req, req.params.userId, req.body)) })));
router.delete('/api/v1/workspace/members/:userId', member, requireCapability('members.manage'), wrap(async (req, res) => res.json({ success: true, ...(await members.removeMember(req, req.params.userId)) })));

// From the invitation link before signing in (public: the link's token is the proof). A new person
// sets their password and joins in one step; an existing account signs in and accepts below.
const joinLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, keyFn: req => `invitations.join:${req.ip}`, message: 'Too many attempts. Please wait a few minutes.' });
router.post('/api/v1/invitations/public-preview', joinLimit, wrap(async (req, res) => res.json({ success: true, ...(await members.publicPreview(req.body)) })));
router.post('/api/v1/invitations/signup', joinLimit, wrap(async (req, res) => {
  const session = await members.signUpWithInvitation(req.body, { requestId: req.requestId, ip: req.ip });
  res.json({ success: true, ...session, workspace: describe(session.workspace), workspaces: session.workspaces.map(describe) });
}));

// The invited person (any signed-in account; the invitation's email must match theirs).
router.get('/api/v1/invitations', member, wrap(async (req, res) => res.json({ success: true, invitations: await members.myInvitations(req) })));
router.post('/api/v1/invitations/preview', member, answerLimit, wrap(async (req, res) => res.json({ success: true, ...(await members.preview(req, req.body)) })));
router.post('/api/v1/invitations/accept', member, answerLimit, wrap(async (req, res) => {
  const r = await members.accept(req, req.body);
  res.json({ success: true, ...r, session: { ...r.session, workspace: describe(r.session.workspace), workspaces: r.session.workspaces.map(describe) } });
}));
router.post('/api/v1/invitations/decline', member, answerLimit, wrap(async (req, res) => res.json({ success: true, ...(await members.decline(req, req.body)) })));

module.exports = router;
