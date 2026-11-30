const { z } = require('zod');
const { run, get, all } = require('../../db/database');
const { crmAudit, httpError } = require('../crm/crmAccess');

/**
 * Call logs and their transcripts. Audio is held in memory only for as long as it takes Telnyx to
 * transcribe it, and is never written anywhere. A transcript exists only when the caller ticked
 * "Transcribe this call", which the log records. Only the person who made a call can add to it.
 */
const TELNYX_TRANSCRIBE_URL = 'https://api.telnyx.com/v2/ai/audio/transcriptions';
const DEFAULT_MODEL = 'openai/whisper-large-v3-turbo'; // the default Telnyx model is English only
const TIMEOUT_MS = 120000;
const PAGE_SIZE = 25;
const AUDIO_TYPES = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4' };
const TRACKS = { agent: 'agent_segments', customer: 'customer_segments' };
const NOT_CAPTURED = 'The browser did not capture the call audio.';

const NAME_SQL = "COALESCE(NULLIF(u.display_name, ''), u.email)";
const SELECT = `SELECT l.*, ${NAME_SQL} AS caller_name, c.full_name AS contact_name
  FROM crm_call_logs l LEFT JOIN users u ON u.id = l.user_id LEFT JOIN crm_contacts c ON c.id = l.contact_id`;

const endSchema = z.object({ durationSeconds: z.number().int().min(0).max(86400), answered: z.boolean(), audioCaptured: z.boolean().optional() }).strict();

const parse = v => { try { return JSON.parse(v) || []; } catch (err) { return []; } };
const likeOf = q => `%${String(q).slice(0, 100).replace(/[%_\\]/g, '\\$&')}%`;

function requireId(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, 'Invalid call id.', 'VALIDATION_ERROR');
  return n;
}

function present(r) {
  return {
    id: r.id,
    phone: r.phone,
    name: r.contact_name || r.name || null,
    contactId: r.contact_id,
    callerName: r.caller_name || null,
    answered: !!r.answered,
    durationSeconds: r.duration_seconds,
    transcribed: !!r.transcribe,
    transcriptStatus: r.transcript_status,
    transcriptError: r.transcript_error || null,
    transcriptModel: r.transcript_model || null,
    startedAt: r.started_at,
    endedAt: r.ended_at
  };
}

/** Both sides as one conversation, in time order (lines without timings keep their order, the caller's first). */
function conversation(r) {
  const side = (speaker, column) => parse(r[column]).map((s, i) => ({ speaker, start: s.start, end: s.end, text: s.text, i }));
  return [...side('agent', 'agent_segments'), ...side('customer', 'customer_segments')]
    .sort((a, b) => a.start - b.start || (a.speaker === b.speaker ? a.i - b.i : a.speaker === 'agent' ? -1 : 1))
    .map(({ i, ...line }) => line);
}

async function createLog(ctx, { phone, name, contactId, transcribe, campaignId = null, email = null, leadId = null, leadWorkspaceId = null, followupId = null }) {
  const ins = await run(
    `INSERT INTO crm_call_logs (user_id, contact_id, phone, name, transcribe, transcript_status, campaign_id, email, lead_id, lead_workspace_id, followup_id, started_at)
     VALUES (?, ?, ?, ?, ?, 'none', ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [ctx.auth.userId, contactId ?? null, phone, name ? String(name).slice(0, 255) : null, transcribe ? 1 : 0,
      campaignId || null, email ? String(email).trim().toLowerCase().slice(0, 255) : null, leadId || null, leadWorkspaceId || null, followupId || null]
  );
  return ins.lastID;
}

async function requireOwnLog(ctx, rawId) {
  const row = await get('SELECT * FROM crm_call_logs WHERE id = ? AND user_id = ?', [requireId(rawId), ctx.auth.userId]);
  if (!row) throw httpError(404, 'Call not found.', 'NOT_FOUND');
  return row;
}

/** Recorded once, when the call ends. A transcript is expected only if it was asked for and answered. */
async function endLog(ctx, rawId, input) {
  const v = endSchema.parse(input || {});
  const row = await requireOwnLog(ctx, rawId);
  const wanted = row.transcribe && v.answered;
  const status = !wanted ? 'none' : v.audioCaptured === false ? 'failed' : 'pending';
  const why = wanted && v.audioCaptured === false ? NOT_CAPTURED : null;
  const ended = await run('UPDATE crm_call_logs SET duration_seconds = ?, answered = ?, transcript_status = ?, transcript_error = ?, ended_at = UTC_TIMESTAMP() WHERE id = ? AND ended_at IS NULL', [v.durationSeconds, v.answered ? 1 : 0, status, why, row.id]);
  // Call minutes for the workspace's usage and credits (started minutes, as Telnyx bills them).
  if (ended.changes && v.durationSeconds > 0 && ctx.auth.workspaceId) {
    await require('../../lib/usage').recordUsage({ workspaceId: ctx.auth.workspaceId, category: 'call_minutes', providerKey: 'telnyx', quantity: Math.ceil(v.durationSeconds / 60), unit: 'minute', referenceType: 'call', referenceId: row.id }).catch(() => null);
  }
  // A call made for a scheduled lead follow-up is linked to it (and completes it when answered).
  if (ended.changes && row.lead_id && row.followup_id) {
    await require('../leads/followups/activityService').linkCallToFollowup(row.lead_workspace_id, row.lead_id, row.followup_id, row.id, v.answered, row.user_id);
  }
  return { status };
}

/**
 * Model: TELNYX_TRANSCRIPTION_MODEL, else deepgram/nova-3, which returns timed sentences (so the two
 * sides can be shown as one conversation) and handles mixed languages (TELNYX_TRANSCRIPTION_LANGUAGE,
 * default "multi"). Deepgram only takes mp3/wav, so the browser's webm is converted with FFmpeg in
 * memory (nothing written to disk). Without FFmpeg, or if Deepgram refuses the audio, the call is
 * transcribed with openai/whisper-large-v3-turbo instead (text only, no timings).
 */
const TIMED_MODEL = 'deepgram/nova-3';

/** webm/ogg/mp4 audio → 16 kHz mono mp3, through FFmpeg pipes (null when FFmpeg is not available). */
function toMp3(buffer) {
  const video = require('../../lib/videoTools');
  if (!video.available()) return Promise.resolve(null);
  return new Promise(resolve => {
    const { spawn } = require('child_process');
    let p;
    try {
      p = spawn(video.binary(), ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-f', 'mp3', 'pipe:1']);
    } catch { return resolve(null); }
    const out = [];
    const t = setTimeout(() => { p.kill('SIGKILL'); resolve(null); }, 60000);
    p.stdout.on('data', d => out.push(d));
    p.on('error', () => { clearTimeout(t); resolve(null); });
    p.on('close', code => { clearTimeout(t); const b = Buffer.concat(out); resolve(code === 0 && b.length ? b : null); });
    p.stdin.on('error', () => null);
    p.stdin.end(buffer);
  });
}

async function telnyxTranscribe({ buffer, type, name, model, apiKey, deepgram }) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type }), name);
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  if (deepgram) {
    form.append('language', process.env.TELNYX_TRANSCRIPTION_LANGUAGE || 'multi');
    form.append('model_config', JSON.stringify({ smart_format: true, punctuate: true, utterances: true }));
  }
  let res;
  try {
    res = await fetch(TELNYX_TRANSCRIBE_URL, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw httpError(502, 'Telnyx could not be reached, so this call was not transcribed.', 'TELNYX_UNREACHABLE');
  }
  if (!res.ok) {
    // Telnyx explains a refusal in errors[0].detail (e.g. an unsupported model or a key without AI access).
    const body = await res.json().catch(() => null);
    // Never pass on anything that could be a credential (the key itself or key-like tokens).
    const detail = String(body?.errors?.[0]?.detail || body?.errors?.[0]?.title || body?.error?.message || '')
      .split(apiKey || '\u0000').join('[key]').replace(/\bKEY[0-9A-Za-z_-]{10,}/g, '[key]').replace(/\s+/g, ' ').slice(0, 200);
    console.error(`[calling] Telnyx transcription (${model}) returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    const hint = res.status === 401 || res.status === 403 ? ' Check that TELNYX_WEBRTC_API_KEY may use Telnyx AI (speech to text).' : '';
    throw Object.assign(httpError(502, `Telnyx could not transcribe this call (HTTP ${res.status}${detail ? `: ${detail}` : ''}).${hint}`, 'TRANSCRIPTION_FAILED'), { providerStatus: res.status });
  }
  const data = await res.json().catch(() => null);
  if (!data) throw httpError(502, 'Telnyx could not transcribe this call.', 'TRANSCRIPTION_FAILED');
  return data;
}

/** Timed lines: the model's segments, else its words grouped into sentences, else the text split into sentences. */
function linesOf(data) {
  const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
  const segs = (Array.isArray(data.segments) ? data.segments : []).map(x => ({ start: Number(x.start) || 0, end: Number(x.end) || 0, text: clean(x.text) })).filter(x => x.text);
  if (segs.length) return segs;
  const words = Array.isArray(data.words) ? data.words : [];
  if (words.length) {
    const out = [];
    let cur = null;
    for (const w of words) {
      const text = clean(w.punctuated_word || w.word);
      if (!text) continue;
      const start = Number(w.start) || 0;
      // A new line after a sentence end or a pause of more than a second.
      if (!cur || /[.?!]$/.test(cur.text) || start - cur.end > 1) { cur = { start, end: Number(w.end) || start, text }; out.push(cur); }
      else { cur.text += ` ${text}`; cur.end = Number(w.end) || cur.end; }
    }
    return out;
  }
  const text = clean(data.text);
  // No timings at all: one line per sentence, in order.
  return text ? (text.match(/[^.?!]+[.?!]*/g) || [text]).map(t => ({ start: 0, end: 0, text: t.trim() })).filter(x => x.text) : [];
}

/** English (or not set / mixed): distil-whisper, which takes webm and returns timings, can stand in for Deepgram. */
const englishCalls = () => /^(|multi|en(-[a-z]{2})?)$/i.test(String(process.env.TELNYX_TRANSCRIPTION_LANGUAGE || '').trim());
const TIMED_WEBM_MODEL = 'distil-whisper/distil-large-v2';

/**
 * One side of a call → timed lines, plus which model made them and why (stored with the call):
 * 1. deepgram/nova-3 on the audio converted to mp3 (needs FFmpeg);
 * 2. otherwise distil-whisper/distil-large-v2 on the webm itself (timed, English);
 * 3. otherwise openai/whisper-large-v3-turbo (any language, text only).
 */
async function transcribeAudio(buffer, contentType, apiKey) {
  const model = process.env.TELNYX_TRANSCRIPTION_MODEL || TIMED_MODEL;
  const refusedByModel = err => err.providerStatus >= 400 && err.providerStatus < 500 && err.providerStatus !== 401 && err.providerStatus !== 403;
  const original = { buffer, type: contentType, name: `call.${AUDIO_TYPES[contentType]}` };
  let why = '';
  if (model.startsWith('deepgram/')) {
    const mp3 = await toMp3(buffer);
    if (mp3) {
      try {
        const lines = linesOf(await telnyxTranscribe({ buffer: mp3, type: 'audio/mpeg', name: 'call.mp3', model, apiKey, deepgram: true }));
        return Object.assign(lines, { model });
      } catch (err) {
        if (!refusedByModel(err)) throw err;
        why = `${model} refused the audio`;
      }
    } else {
      why = 'FFmpeg is not installed on the server';
      console.warn(`[calling] ${why}: ${model} needs mp3, so a fallback model is used (install FFmpeg for timed transcripts)`);
    }
    if (englishCalls()) {
      try {
        const lines = linesOf(await telnyxTranscribe({ ...original, model: TIMED_WEBM_MODEL, apiKey, deepgram: false }));
        return Object.assign(lines, { model: `${TIMED_WEBM_MODEL} (${why})` });
      } catch (err) {
        if (!refusedByModel(err)) throw err;
        why += `; ${TIMED_WEBM_MODEL} refused it too`;
      }
    }
  }
  const fallback = model.startsWith('deepgram/') ? DEFAULT_MODEL : model;
  const lines = linesOf(await telnyxTranscribe({ ...original, model: fallback, apiKey, deepgram: false }));
  return Object.assign(lines, { model: why ? `${fallback} (${why}; no timings)` : fallback });
}

/** Takes one side of a finished call. The audio goes to Telnyx and is then dropped. */
async function addTrack(ctx, rawId, track, { buffer, contentType, apiKey }) {
  const column = TRACKS[track];
  if (!column) throw httpError(400, 'Unknown audio track.', 'VALIDATION_ERROR');
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!AUDIO_TYPES[type]) throw httpError(415, 'Unsupported audio format.', 'UNSUPPORTED_AUDIO');
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw httpError(400, 'No audio was received.', 'VALIDATION_ERROR');
  const row = await requireOwnLog(ctx, rawId);
  if (!row.transcribe) throw httpError(409, 'This call was not set to be transcribed ("Transcribe this call" was off when it started).', 'NOT_TRANSCRIBED');
  if (!row.ended_at) throw httpError(409, 'End the call before sending its audio.', 'CALL_NOT_ENDED');
  if (row.transcript_status === 'none') throw httpError(409, 'This call was not answered, so there is nothing to transcribe.', 'NOT_ANSWERED');
  // Audio that does arrive is used: an earlier "not captured" (e.g. a duplicate end of the same call
  // reported before the audio was ready) is reopened while nothing of the call has been transcribed.
  if (row.transcript_status === 'failed' && row.transcript_error === NOT_CAPTURED && row.agent_segments === null && row.customer_segments === null) {
    await run("UPDATE crm_call_logs SET transcript_status = 'pending', transcript_error = NULL WHERE id = ? AND transcript_status = 'failed'", [row.id]);
    row.transcript_status = 'pending';
    row.transcript_error = null;
  }
  if (row.transcript_status === 'failed') {
    throw httpError(409, `Transcribing this call already failed${row.transcript_error ? `: ${row.transcript_error}` : '.'} The audio is not kept, so it cannot be sent again.`, 'TRANSCRIPTION_FAILED');
  }
  if (row.transcript_status === 'done' || row[column] !== null) throw httpError(409, 'This side of the call has already been transcribed.', 'ALREADY_TRANSCRIBED');
  let segments;
  try {
    segments = await transcribeAudio(buffer, type, apiKey);
  } catch (err) {
    await run("UPDATE crm_call_logs SET transcript_status = 'failed', transcript_error = ? WHERE id = ?", [String(err.message || 'Transcription failed.').slice(0, 300), row.id]);
    throw err;
  }
  await run(`UPDATE crm_call_logs SET ${column} = ?, transcript_model = ? WHERE id = ?`, [JSON.stringify(segments), String(segments.model || '').slice(0, 120) || null, row.id]);
  await run("UPDATE crm_call_logs SET transcript_status = 'done' WHERE id = ? AND agent_segments IS NOT NULL AND customer_segments IS NOT NULL AND transcript_status = 'pending'", [row.id]);
  await crmAudit(ctx, 'calling.transcript_added', { resourceType: 'call', resourceId: row.id, metadata: { track } });
  const fresh = await get('SELECT transcript_status FROM crm_call_logs WHERE id = ?', [row.id]);
  return { status: fresh.transcript_status };
}

async function listCalls(query = {}) {
  const where = ['1 = 1'];
  const params = [];
  if (query.q) { where.push('(l.phone LIKE ? OR l.name LIKE ? OR c.full_name LIKE ?)'); params.push(...Array(3).fill(likeOf(query.q))); }
  if (query.contactId) { where.push('l.contact_id = ?'); params.push(requireId(query.contactId)); }
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const rows = await all(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY l.id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, params);
  const total = await get(`SELECT COUNT(*) AS n FROM crm_call_logs l LEFT JOIN crm_contacts c ON c.id = l.contact_id WHERE ${where.join(' AND ')}`, params);
  return { calls: rows.map(present), total: Number(total.n), page, pageSize: PAGE_SIZE };
}

async function requireCall(rawId) {
  const row = await get(`${SELECT} WHERE l.id = ?`, [requireId(rawId)]);
  if (!row) throw httpError(404, 'Call not found.', 'NOT_FOUND');
  return row;
}

/** Reading a transcript is audited: it is a record of what a customer said. */
async function getCall(ctx, rawId) {
  const row = await requireCall(rawId);
  if (row.transcribe) await crmAudit(ctx, 'calling.transcript_viewed', { resourceType: 'call', resourceId: row.id });
  return { call: { ...present(row), transcript: conversation(row) } };
}

/** Removes the text, for example when a customer asks. The log of the call stays. */
async function removeTranscript(ctx, rawId) {
  const row = await requireCall(rawId);
  await run("UPDATE crm_call_logs SET agent_segments = NULL, customer_segments = NULL, transcript_status = 'none', transcribe = 0 WHERE id = ?", [row.id]);
  await crmAudit(ctx, 'calling.transcript_removed', { resourceType: 'call', resourceId: row.id });
  return getCall(ctx, row.id);
}

module.exports = { linesOf, transcribeAudio, createLog, endLog, addTrack, listCalls, getCall, removeTranscript, present, conversation, SELECT, TRACKS };
