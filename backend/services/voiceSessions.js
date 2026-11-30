const { run, get, all } = require('../db/database');
const providerKeys = require('../lib/providerKeys');
const { recordUsage } = require('../lib/usage');

/**
 * Mark voice agent minutes. The browser reports each ElevenLabs conversation when it connects; once it is over,
 * its length is read from ElevenLabs (the workspace's own account) and recorded as usage. The length never comes
 * from the browser. Conversations that never reported an end are picked up the next time the workspace starts one
 * or opens AI & Usage.
 */
const MAX_CHECKS = 20;
const CONV_ID = /^[A-Za-z0-9_-]{6,128}$/;

async function started(workspaceId, userId, conversationId) {
  if (!CONV_ID.test(String(conversationId || ''))) throw Object.assign(new Error('Invalid conversation id.'), { status: 400, code: 'VALIDATION_ERROR', expose: true });
  await run(`INSERT INTO voice_sessions (workspace_id, user_id, conversation_id, started_at) VALUES (?, ?, ?, UTC_TIMESTAMP())
    ON DUPLICATE KEY UPDATE id = id`, [workspaceId, userId || null, conversationId]);
  return { ok: true };
}

async function lengthFromElevenLabs(apiKey, conversationId) {
  const res = await fetch(`https://api.elevenlabs.io/v1/convai/conversations/${encodeURIComponent(conversationId)}`, { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(10000) });
  if (res.status === 404) return { done: true, seconds: 0 };
  if (!res.ok) return { done: false };
  const d = await res.json().catch(() => ({}));
  const seconds = Number(d?.metadata?.call_duration_secs);
  const over = ['done', 'failed'].includes(d?.status);
  return over ? { done: true, seconds: Number.isFinite(seconds) ? Math.max(0, seconds) : 0 } : { done: false };
}

/** Records the minutes of a workspace's finished conversations (at most `limit` per call). */
async function settle(workspaceId, { conversationId = null, limit = 10 } = {}) {
  const key = (await providerKeys.loadKeys(workspaceId)).elevenlabs?.apiKey;
  if (!key) return { settled: 0 };
  const rows = conversationId
    ? await all('SELECT * FROM voice_sessions WHERE workspace_id = ? AND conversation_id = ? AND recorded = 0', [workspaceId, conversationId])
    : await all(`SELECT * FROM voice_sessions WHERE workspace_id = ? AND recorded = 0 AND checks < ${MAX_CHECKS} AND started_at < UTC_TIMESTAMP() - INTERVAL 2 MINUTE ORDER BY id LIMIT ${Number(limit)}`, [workspaceId]);
  let settled = 0;
  for (const r of rows) {
    let out;
    try { out = await lengthFromElevenLabs(key, r.conversation_id); } catch { out = { done: false }; }
    if (!out.done) { await run('UPDATE voice_sessions SET checks = checks + 1 WHERE id = ?', [r.id]); continue; }
    const claim = await run('UPDATE voice_sessions SET recorded = 1, duration_seconds = ?, ended_at = COALESCE(ended_at, UTC_TIMESTAMP()) WHERE id = ? AND recorded = 0', [Math.round(out.seconds), r.id]);
    if (!claim.changes) continue;
    if (out.seconds > 0) {
      await recordUsage({ workspaceId, category: 'voice_agent_minutes', providerKey: 'elevenlabs', quantity: Math.ceil(out.seconds / 60), unit: 'minute', referenceType: 'voice_session', referenceId: r.id });
    }
    settled++;
  }
  return { settled };
}

/** The browser says the conversation ended: note it, and record its minutes if ElevenLabs already has them. */
async function ended(workspaceId, conversationId) {
  if (!CONV_ID.test(String(conversationId || ''))) throw Object.assign(new Error('Invalid conversation id.'), { status: 400, code: 'VALIDATION_ERROR', expose: true });
  await run('UPDATE voice_sessions SET ended_at = COALESCE(ended_at, UTC_TIMESTAMP()) WHERE workspace_id = ? AND conversation_id = ?', [workspaceId, conversationId]);
  return settle(workspaceId, { conversationId });
}

module.exports = { started, ended, settle };
