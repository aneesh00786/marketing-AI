const { z } = require('zod');
const db = require('../../../db/database');
const { get } = db;
const { audit } = require('../../../lib/audit');
const { generateStructured, untrusted } = require('../../../lib/aiStructured');
const providerKeys = require('../../../lib/providerKeys');
const heygen = require('../../../lib/heygen');
const videoTools = require('../../../lib/videoTools');
const brandKits = require('./brandKitService');

/**
 * Presenter videos (Video Studio → Presenter video): a person speaking to camera, scene by scene, like short
 * promotional videos. The user chooses the presenter and voice for each scene, the script (written by Mark from the
 * campaign's product, then edited) and the background, logo, music and end card. HeyGen (the workspace's own account)
 * makes and joins the scenes; FFmpeg then adds word-by-word captions, the logo, music and the end card.
 */
const ws = ctx => ctx.auth.workspaceId;
const httpError = (status, message, code, details) => Object.assign(new Error(message), { status, code, expose: true, details });
const parse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const gen = () => require('./generationService');
const SIZES = { '9:16': { width: 720, height: 1280 }, '16:9': { width: 1280, height: 720 }, '1:1': { width: 1080, height: 1080 } };
const MAX_POLLS = 150; // about 50 minutes at 20 s

function heygenKey(workspaceId, keys) {
  const k = keys?.heygen?.apiKey || providerKeys.keyFor('heygen');
  if (!k) throw providerKeys.keyRequired('heygen', 'Presenter videos');
  return k;
}

// ------------------------------------------------------------------ presenters and voices (cached briefly)
const cache = new Map();
async function options(ctx) {
  const keys = await providerKeys.loadKeys(ws(ctx));
  const key = heygenKey(ws(ctx), keys);
  const hit = cache.get(ws(ctx));
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.value;
  const [avatars, voices] = await Promise.all([heygen.avatars(key), heygen.voices(key)]);
  const value = { avatars: avatars.slice(0, 600), voices: voices.slice(0, 1200) };
  cache.set(ws(ctx), { at: Date.now(), value });
  return value;
}

// ------------------------------------------------------------------ the script
const scriptInput = z.object({
  campaignId: z.number().int().positive(),
  language: z.string().trim().min(2).max(40).optional().default('English'),
  scenes: z.number().int().min(1).max(8).optional().default(4),
  seconds: z.number().int().min(15).max(120).optional().default(40),
  tone: z.string().trim().max(60).optional().default(''),
  instruction: z.string().trim().max(500).optional().default('')
});
const ScriptSchema = z.object({
  title: z.string().min(1).max(200),
  scenes: z.array(z.object({ text: z.string().min(1).max(600), visual: z.string().max(300).optional().default('') })).min(1).max(8),
  caption: z.string().max(2000).optional().default(''),
  hashtags: z.array(z.string().max(60)).max(15).optional().default([])
});

/** Mark writes a spoken script from the campaign's product (the user edits it before creating). */
async function writeScript(ctx, raw) {
  const v = scriptInput.parse(raw || {});
  const info = await gen().requireProductCampaign(ctx, v.campaignId);
  const words = Math.round(v.seconds * 2.4);
  const { contextPrompt } = require('./campaignContext');
  const { data } = await generateStructured({
    workspaceId: ws(ctx),
    system: 'You write short promotional video scripts spoken by one presenter to camera (Reels, Shorts). Natural, warm, confident speech; short sentences; no stage directions inside the spoken text; never invent prices, discounts, numbers or claims that are not in the product facts.',
    prompt: `${contextPrompt(info, untrusted)}

Write a ${v.seconds}-second presenter video script in ${v.language}${/hinglish/i.test(v.language) ? ' (Hindi words written in Latin letters mixed with English, as people speak in India)' : ''}.
Split it into exactly ${v.scenes} scenes; about ${words} spoken words in total. Scene 1 is a hook that stops scrolling; the last scene is a clear call to action${info.brief?.call_to_action ? ` ("${String(info.brief.call_to_action).slice(0, 80)}")` : ''}.${v.tone ? ` Tone: ${v.tone}.` : ''}${v.instruction ? ` Also: ${v.instruction}` : ''}
For each scene give "text" (exactly what the presenter says) and "visual" (where the presenter is, e.g. "modern office corridor with the brand logo on the wall").
Also give a "title", a social "caption" and up to 8 "hashtags".
JSON: {"title": "...", "scenes": [{"text": "...", "visual": "..."}], "caption": "...", "hashtags": ["#..."]}`,
    schema: ScriptSchema,
    referenceType: 'presenter_script',
    referenceId: v.campaignId,
    maxTokens: 1800
  });
  return { script: data };
}

// ------------------------------------------------------------------ creating the video
const sceneInput = z.object({
  text: z.string().trim().min(1).max(1500),
  avatarId: z.string().trim().min(1).max(200),
  avatarType: z.enum(['avatar', 'talking_photo']).optional().default('avatar'),
  voiceId: z.string().trim().min(1).max(200),
  backgroundAssetId: z.number().int().positive().nullable().optional(),
  backgroundColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional()
});
const presenterInput = z.object({
  title: z.string().trim().min(1).max(200),
  campaignId: z.number().int().positive().nullable().optional(),
  contentItemId: z.number().int().positive().nullable().optional(),
  aspect: z.enum(['9:16', '16:9', '1:1']).optional().default('9:16'),
  scenes: z.array(sceneInput).min(1).max(8),
  wordCaptions: z.boolean().optional().default(true),
  logoAssetId: z.number().int().positive().nullable().optional(),
  logoPosition: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right']).optional().default('top-right'),
  musicAssetId: z.number().int().positive().nullable().optional(),
  musicVolume: z.number().min(0).max(1).optional().default(0.15),
  endCardAssetId: z.number().int().positive().nullable().optional(),
  endCardSeconds: z.number().min(1).max(8).optional().default(3),
  confirm: z.boolean().optional()
});

async function generate(ctx, raw, { requestKey }) {
  const v = presenterInput.parse(raw || {});
  heygenKey(ws(ctx), await providerKeys.loadKeys(ws(ctx)));
  const g = gen();
  if (v.campaignId) await require('../contentService').assertCampaignInWorkspace(ws(ctx), v.campaignId);
  if (v.contentItemId) await require('../contentService').requireRow(ws(ctx), v.contentItemId);
  const images = [...v.scenes.map(s => s.backgroundAssetId), v.logoAssetId, v.endCardAssetId].filter(Boolean);
  await g.assertWorkspaceAssets(ws(ctx), [...new Set(images)], 'image');
  if (v.musicAssetId) await g.assertWorkspaceAssets(ws(ctx), [v.musicAssetId], 'audio');
  const finishing = v.wordCaptions || v.logoAssetId || v.musicAssetId || v.endCardAssetId;
  if (finishing && !videoTools.available()) throw httpError(501, 'Captions, logo, music and the end card need FFmpeg on the server (or set FFMPEG_PATH). Turn them off to create the video without them.', 'CAPABILITY');
  const { row, created } = await g.begin(ctx, 'presenter', { requestKey, input: { ...v, confirm: undefined }, purpose: 'presenter', campaignId: v.campaignId || null, contentItemId: v.contentItemId || null, confirm: v.confirm, provider: 'heygen', model: 'heygen-avatar' });
  if (created) await g.enqueue(row);
  return g.present(row);
}

/** Background job (inside the workspace's key scope): start at HeyGen, poll, then finish with FFmpeg. */
async function run(row) {
  const g = gen();
  const v = parse(row.input_json, {});
  const out = parse(row.output_json, {});
  const key = heygenKey(row.workspace_id);
  const media = require('../mediaStore');
  if (!row.provider_job_id) {
    // Scene backgrounds: library images uploaded to the HeyGen account (works without a public URL).
    const uploaded = {};
    for (const id of [...new Set(v.scenes.map(s => s.backgroundAssetId).filter(Boolean))]) {
      const a = await get("SELECT public_id, mime_type FROM assets WHERE workspace_id = ? AND id = ? AND status <> 'deleted'", [row.workspace_id, id]);
      if (!a) throw httpError(404, 'A background image was deleted from the library.', 'NOT_FOUND');
      const buf = await require('fs').promises.readFile(media.filePath(row.workspace_id, a.public_id));
      uploaded[id] = (await heygen.uploadImage(key, buf, a.mime_type)).id;
    }
    const size = SIZES[v.aspect] || SIZES['9:16'];
    const videoId = await heygen.start(key, {
      title: v.title, width: size.width, height: size.height, captions: true,
      scenes: v.scenes.map(s => ({ text: s.text, avatarId: s.avatarId, avatarType: s.avatarType, voiceId: s.voiceId,
        background: s.backgroundAssetId ? { imageAssetId: uploaded[s.backgroundAssetId] } : { color: s.backgroundColor || '#F4F6FB' } }))
    });
    await run_('UPDATE social_content_generations SET provider_job_id = ?, output_json = ?, status = \'processing\', updated_at = UTC_TIMESTAMP() WHERE id = ?', [videoId, JSON.stringify({ ...out, polls: 0 }), row.id]);
    await g.pollLater(row, 30);
    return { status: 'processing' };
  }
  const st = await heygen.status(key, row.provider_job_id);
  if (st.status === 'processing') {
    const polls = (out.polls || 0) + 1;
    if (polls > MAX_POLLS) throw httpError(504, 'HeyGen did not finish the video in time.', 'PROVIDER_TIMEOUT');
    await run_('UPDATE social_content_generations SET output_json = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?', [JSON.stringify({ ...out, polls, progress: Math.min(0.9, polls * 0.04) }), row.id]);
    await g.pollLater(row, 20);
    return { status: 'processing' };
  }
  if (st.status === 'failed') throw httpError(502, `HeyGen: ${st.error}`, 'PROVIDER_FAILED');

  const file = await downloader(st.videoUrl, { timeoutMs: 180000, maxBytes: 600 * 1024 * 1024 });
  if (file.status >= 400) throw httpError(502, 'HeyGen finished, but the video could not be downloaded. Try again.', 'PROVIDER_DOWNLOAD');
  const ctx = g.workerCtx(row);
  let videoId = await media.storeBuffer(ctx, file.buffer, { title: v.title, source: 'ai', generationId: row.id, campaignId: row.campaign_id, extraMeta: { ai: { provider: 'heygen', presenter: true, scenes: v.scenes.length } } });
  const assets = [{ id: videoId, type: 'video' }];

  // Word timings: HeyGen's captions when it gives them, else the script spread over the video.
  let words = null;
  if (v.wordCaptions) {
    let cues = [];
    if (st.captionUrl) {
      try { const c = await downloader(st.captionUrl, { timeoutMs: 30000, maxBytes: 2 * 1024 * 1024 }); if (c.status < 400) cues = videoTools.parseSrt(c.buffer.toString('utf8')); } catch { cues = []; }
    }
    if (!cues.length) {
      const dur = Number(st.duration) || Number((await get('SELECT duration_seconds FROM assets WHERE id = ?', [videoId]))?.duration_seconds) || 0;
      cues = dur ? videoTools.cuesFromScript(v.scenes.map(s => s.text).join(' '), dur) : [];
    }
    words = videoTools.wordsFromCues(cues);
  }
  // Only what the user chose is added (the brand kit logo is just the default choice in the screen).
  if ((words?.length || v.logoAssetId || v.musicAssetId || v.endCardAssetId) && videoTools.available()) {
    const r = await g.editVideoFile(ctx, videoId, { title: `${v.title} (final)`, generationId: row.id, words, logoAssetId: v.logoAssetId || null, logoPosition: v.logoPosition,
      musicAssetId: v.musicAssetId || null, musicVolume: v.musicVolume ?? 0.15, outroAssetId: v.endCardAssetId || null, outroSeconds: v.endCardSeconds || 3 });
    videoId = r.id;
    assets.push({ id: videoId, type: 'video', edited: true });
  }
  for (const a of assets) a.publicId = (await get('SELECT public_id FROM assets WHERE id = ?', [a.id])).public_id;
  await g.attachToContent(row, [videoId]);
  const est = g.estimateOf('presenter', v);
  return g.complete(row, { ...out, assets, videoAssetId: videoId, wordCaptions: !!words?.length }, { credits: est.credits, costUsd: est.costUsd, provider: 'heygen', model: 'heygen-avatar' });
}
const run_ = (sql, params) => db.run(sql, params);
/** HeyGen's files are fetched through the SSRF-safe downloader; tests replace it. */
let downloader = (url, opts) => require('../../../lib/safeFetch').safeFetchBuffer(url, opts);
function setDownloaderForTests(fn) { downloader = fn || ((url, opts) => require('../../../lib/safeFetch').safeFetchBuffer(url, opts)); }

/** The workspace brand kit's logo, offered as the default logo. */
async function defaults(ctx) {
  const kit = await brandKits.resolve(ws(ctx), null).catch(() => null);
  return { logoAssetId: kit?.logoAssetId || null };
}

module.exports = { options, writeScript, generate, run, defaults, SIZES, setDownloaderForTests };
