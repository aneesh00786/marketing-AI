const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('./helpers');
const fx = require('./mediaFixtures');

// Presenter videos (Video Studio): HeyGen with the workspace's own key. HeyGen and the AI writer are mocked.
const STORAGE = fs.mkdtempSync(path.join(os.tmpdir(), 'mkt-presenter-test-'));
process.env.SOCIAL_MEDIA_STORAGE_DIR = STORAGE;
process.env.STUDIO_INLINE = '0';
process.env.STUDIO_AI_RATE_PER_MIN = '1000';
const db = () => h.db();
const gen = () => require('../modules/social/studio/generationService');
const presenter = () => require('../modules/social/studio/presenterService');
const sapi = (ws, method, p, body) => h.api(method, `/api/v1/social/studio${p}`, { token: ws.token, body });
const HG = 'https://api.heygen.com/';
let W; let campaignId; let bgId;

async function runJobs(ws) {
  for (let i = 0; i < 10; i++) {
    const job = await db().get("SELECT * FROM background_jobs WHERE workspace_id = ? AND job_type = 'studio_generation' AND status = 'queued' ORDER BY id LIMIT 1", [ws.workspaceId]);
    if (!job) return;
    await db().run("UPDATE background_jobs SET status = 'running' WHERE id = ?", [job.id]);
    await gen().runJob(job);
    await db().run("UPDATE background_jobs SET status = 'succeeded' WHERE id = ?", [job.id]);
  }
}

test.before(async () => {
  await h.prepareDatabase();
  W = await h.createWorkspace({ name: 'Presenter co' });
  const prod = await h.api('POST', '/api/v1/products', { token: W.token, body: { name: 'VanSales', url: 'https://vansales.example.org', description: 'Order booking for van sales teams.', features: ['Route planning'] } });
  campaignId = (await h.api('POST', '/api/v1/social/campaigns', { token: W.token, body: { name: 'Launch', productId: prod.data.productId, platforms: ['instagram'] } })).data.campaign.id;
  const media = require('../modules/social/mediaStore');
  bgId = await media.storeBuffer(W.ctx, fx.jpeg(720, 1280), { title: 'Office', source: 'upload' });
});
test.after(() => { presenter().setDownloaderForTests(null); fs.rmSync(STORAGE, { recursive: true, force: true }); return h.shutdown(); });

test('without its own HeyGen key the presenter option says what to add; nothing is sent to HeyGen', async () => {
  const mock = h.mockFetch([]);
  try {
    const caps = (await sapi(W, 'GET', '/capabilities')).data.capabilities;
    assert.deepEqual([caps.presenter.available, /HeyGen API key/.test(caps.presenter.reason)], [false, true]);
    const r = await sapi(W, 'GET', '/presenter/options');
    assert.deepEqual([r.status, r.data.code], [409, 'PROVIDER_KEY_REQUIRED']);
  } finally { mock.restore(); }
  assert.equal(mock.calls.length, 0);
});

test('Mark writes the script from the campaign\'s product, in the chosen language and number of scenes', async () => {
  let prompt = '';
  const mock = h.mockFetch([h.groqRoute(req => { prompt = req.messages.map(m => m.content).join(' '); return JSON.stringify({ title: 'VanSales in 30s', scenes: [{ text: 'Apne distribution ko control karo.', visual: 'office' }, { text: 'Aaj hi demo book karo!', visual: 'balcony' }], caption: 'Try it', hashtags: ['#vansales'] }); })]);
  let r;
  try { r = await sapi(W, 'POST', '/presenter/script', { campaignId, language: 'Hinglish', scenes: 2, seconds: 30 }); } finally { mock.restore(); }
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.script.scenes.length, 2);
  assert.match(prompt, /Hinglish/);
  assert.match(prompt, /VanSales/);
  assert.match(prompt, /exactly 2 scenes/);
});

test('presenter video: chosen presenter, voice and background per scene go to HeyGen (own key); confirmed first; polled; stored and attached', async () => {
  await h.connectProvider(W.workspaceId, 'heygen', 'hg-workspace-key');
  const sent = [];
  let state = 'processing';
  const mock = h.mockFetch([
    { match: u => u === `${HG}v2/avatars`, respond: () => h.json(200, { data: { avatars: [{ avatar_id: 'Anna_1', avatar_name: 'Anna', gender: 'female', preview_image_url: 'https://x/a.png' }], talking_photos: [{ talking_photo_id: 'tp1', talking_photo_name: 'My photo' }] } }) },
    { match: u => u === `${HG}v2/voices`, respond: () => h.json(200, { data: { voices: [{ voice_id: 'v_hi', name: 'Priya', language: 'Hindi', gender: 'female' }] } }) },
    { match: u => u === 'https://upload.heygen.com/v1/asset', respond: (u, init) => { sent.push({ upload: init.headers['X-Api-Key'] }); return h.json(200, { data: { id: 'img-asset-1' } }); } },
    { match: u => u === `${HG}v2/video/generate`, respond: (u, init) => { sent.push({ key: init.headers['X-Api-Key'], body: JSON.parse(init.body) }); return h.json(200, { data: { video_id: 'vid-123' } }); } },
    { match: u => u.startsWith(`${HG}v1/video_status.get?video_id=vid-123`), respond: () => h.json(200, { data: state === 'completed' ? { status: 'completed', video_url: 'https://files.heygen.ai/vid-123.mp4', duration: 9 } : { status: state } }) }
  ]);
  presenter().setDownloaderForTests(async () => ({ status: 200, buffer: fx.mp4({ width: 720, height: 1280, seconds: 9 }) }));
  try {
    const opts = (await sapi(W, 'GET', '/presenter/options')).data;
    assert.deepEqual(opts.avatars.map(a => [a.id, a.type]), [['tp1', 'talking_photo'], ['Anna_1', 'avatar']]);
    assert.equal(opts.voices[0].language, 'Hindi');

    const body = { title: 'Launch reel', campaignId, aspect: '9:16', wordCaptions: false,
      scenes: [{ text: 'Apne distribution ko control karo.', avatarId: 'Anna_1', voiceId: 'v_hi', backgroundAssetId: bgId }, { text: 'Aaj hi demo book karo!', avatarId: 'tp1', avatarType: 'talking_photo', voiceId: 'v_hi', backgroundColor: '#112233' }] };
    const first = await sapi(W, 'POST', '/ai/presenter', { ...body, requestKey: 'presenter-key-0001' });
    assert.deepEqual([first.status, first.data.code], [409, 'CONFIRMATION_REQUIRED']);
    assert.ok(first.data.details.estimate.credits > 0);
    const r = await sapi(W, 'POST', '/ai/presenter', { ...body, requestKey: 'presenter-key-0001', confirm: true });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    await runJobs(W);   // uploads the background, starts the video, polls once (processing)
    const startCall = sent.find(s => s.body);
    assert.equal(startCall.key, 'hg-workspace-key', 'the workspace\'s own HeyGen key');
    assert.deepEqual(startCall.body.dimension, { width: 720, height: 1280 });
    assert.deepEqual(startCall.body.video_inputs.map(i => [i.character.type, i.character.avatar_id || i.character.talking_photo_id, i.voice.voice_id, i.voice.input_text, i.background.type]),
      [['avatar', 'Anna_1', 'v_hi', 'Apne distribution ko control karo.', 'image'], ['talking_photo', 'tp1', 'v_hi', 'Aaj hi demo book karo!', 'color']]);
    assert.equal(startCall.body.video_inputs[0].background.image_asset_id, 'img-asset-1');
    state = 'completed';
    await db().run("UPDATE background_jobs SET run_at = UTC_TIMESTAMP() WHERE workspace_id = ? AND status = 'queued'", [W.workspaceId]);
    await runJobs(W);
    const g = (await sapi(W, 'GET', `/generations/${r.data.generation.id}`)).data.generation;
    assert.equal(g.status, 'completed', JSON.stringify(g.error));
    assert.equal(g.provider, 'heygen');
    assert.equal(g.assets.filter(a => a.type === 'video').length, 1);
  } finally { mock.restore(); }
});

test('word captions: HeyGen sentence timings become word timings; groups of up to 3 words with the spoken word highlighted', () => {
  const v = require('../lib/videoTools');
  const words = v.wordsFromCues(v.parseSrt('1\n00:00:00,000 --> 00:00:02,000\nApne brand ko grow karo\n'));
  assert.deepEqual(words.map(w => w.text), ['Apne', 'brand', 'ko', 'grow', 'karo']);
  assert.ok(Math.abs(words[4].end - 2) < 0.001);
  assert.deepEqual(v.chunkWords(words).map(c => c.map(w => w.text).join(' ')), ['Apne brand ko', 'grow karo']);
  const ass = v.karaokeAss(words, { width: 720, height: 1280 });
  assert.match(ass, /PlayResY: 1280/);
  assert.match(ass, /Apne \{\\c&H00FFFF&\}brand\{\\c&HFFFFFF&\} ko/);
});
