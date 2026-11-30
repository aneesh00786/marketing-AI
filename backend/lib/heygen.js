/**
 * HeyGen (talking-presenter videos), with the workspace's own API key (lib/providerKeys.js). Used by the Video
 * Studio's Presenter video: several scenes, each with its own presenter, voice and background, joined by HeyGen.
 * Calls are server-side only; the key never reaches the browser.
 */
const API = 'https://api.heygen.com';
const UPLOAD = 'https://upload.heygen.com';

function heygenError(message, { code = 'PROVIDER_ERROR', status = 502, retryable = false } = {}) {
  return Object.assign(new Error(message), { code, status, expose: true, retryable });
}

async function call(key, url, { method = 'GET', body, headers = {}, timeoutMs = 30000 } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers: { 'X-Api-Key': key, Accept: 'application/json', ...headers }, body, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw heygenError(err?.name === 'TimeoutError' ? 'HeyGen did not answer in time. Try again.' : 'HeyGen could not be reached. Try again later.', { code: 'PROVIDER_UNREACHABLE', retryable: true });
  }
  const data = await res.json().catch(() => ({}));
  const msg = String(data?.error?.message || data?.message || data?.error || (typeof data?.error === 'object' ? JSON.stringify(data.error) : '') || `HTTP ${res.status}`).slice(0, 300);
  if (res.status === 401 || res.status === 403) throw heygenError(`HeyGen refused the API key: ${msg}`, { code: 'PROVIDER_AUTH' });
  if (res.status === 429) throw heygenError(`HeyGen is busy or your HeyGen quota is used up: ${msg}`, { code: 'PROVIDER_RATE_LIMIT', status: 429, retryable: true });
  if (!res.ok || (data && data.error && !data.data)) throw heygenError(`HeyGen: ${msg}`, { code: res.status === 400 ? 'PROVIDER_REJECTED' : 'PROVIDER_ERROR', status: res.status === 400 ? 400 : 502, retryable: res.status >= 500 });
  return data?.data ?? data;
}

/** Stock and the account's own presenters (avatars) and photo presenters (talking photos). */
async function avatars(key) {
  const d = await call(key, `${API}/v2/avatars`);
  const list = (d.avatars || []).map(a => ({ id: a.avatar_id, type: 'avatar', name: a.avatar_name || a.avatar_id, gender: a.gender || null, image: a.preview_image_url || null, video: a.preview_video_url || null, premium: !!a.premium }));
  const photos = (d.talking_photos || []).map(p => ({ id: p.talking_photo_id, type: 'talking_photo', name: p.talking_photo_name || 'Photo presenter', gender: null, image: p.preview_image_url || null, video: null, premium: false }));
  return [...photos, ...list];
}

async function voices(key) {
  const d = await call(key, `${API}/v2/voices`);
  return (d.voices || []).map(v => ({ id: v.voice_id, name: v.name || v.display_name || v.voice_id, language: v.language || null, gender: v.gender || null, preview: v.preview_audio || null }));
}

async function remainingQuota(key) {
  const d = await call(key, `${API}/v2/user/remaining_quota`, { timeoutMs: 10000 });
  return d?.remaining_quota ?? null;
}

/** Uploads an image (a scene background) to the HeyGen account; returns its asset id. */
async function uploadImage(key, buffer, mime) {
  const d = await call(key, `${UPLOAD}/v1/asset`, { method: 'POST', body: buffer, headers: { 'Content-Type': mime || 'image/jpeg' }, timeoutMs: 60000 });
  const id = d?.id || d?.asset_id || d?.image_key;
  if (!id) throw heygenError('HeyGen did not accept the background image.', { retryable: true });
  return { id: String(id), url: d?.url || null };
}

/**
 * Starts a video. scenes: [{ text, avatarId, avatarType, voiceId, background: { color } | { imageAssetId } }].
 * Returns HeyGen's video id.
 */
async function start(key, { title, scenes, width, height, captions = true }) {
  const video_inputs = scenes.map(s => ({
    character: s.avatarType === 'talking_photo' ? { type: 'talking_photo', talking_photo_id: s.avatarId } : { type: 'avatar', avatar_id: s.avatarId, avatar_style: 'normal' },
    voice: { type: 'text', input_text: s.text, voice_id: s.voiceId, speed: s.speed || 1 },
    background: s.background?.imageAssetId ? { type: 'image', image_asset_id: s.background.imageAssetId, fit: 'cover' } : { type: 'color', value: s.background?.color || '#F4F6FB' }
  }));
  const d = await call(key, `${API}/v2/video/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: String(title || 'Presenter video').slice(0, 100), video_inputs, dimension: { width, height }, caption: !!captions }) });
  if (!d?.video_id) throw heygenError('HeyGen did not return a video id.', { retryable: true });
  return String(d.video_id);
}

/** { status: 'processing' | 'completed' | 'failed', videoUrl?, captionUrl?, duration?, error? } */
async function status(key, videoId) {
  const d = await call(key, `${API}/v1/video_status.get?video_id=${encodeURIComponent(videoId)}`);
  const st = String(d?.status || '').toLowerCase();
  if (st === 'completed') return { status: 'completed', videoUrl: d.video_url, captionUrl: d.caption_url || null, duration: d.duration ?? null };
  if (st === 'failed') return { status: 'failed', error: d?.error?.message || d?.error?.detail || (typeof d?.error === 'string' ? d.error : 'HeyGen could not create the video.') };
  return { status: 'processing' };
}

module.exports = { avatars, voices, remainingQuota, uploadImage, start, status, heygenError };
