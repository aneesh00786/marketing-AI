/** Shared bits for AI & Usage (workspace) and Platform Admin → Usage. */
export interface ServiceUsage {
  service: string; label: string; units: string; why: string; providers: string[]; used: number;
  byProvider: { service: string; provider: string; quantity: number }[];
}
export interface DailyRow { date: string; [service: string]: number | string; }

export const SERVICE_ICONS: Record<string, string> = { ai_text: '✍️', ai_media: '🎨', voice_agent: '🎙️', lead_discovery: '🧭', calls: '📞', email: '✉️' };
export const PROVIDER_ICONS: Record<string, string> = { openai: '🟢', gemini: '🔷', groq: '⚡', openrouter: '🔀', elevenlabs: '🎙️', fal: '🖼️', runway: '🎬', heygen: '🧑‍💼', google_places: '📍' };
export const GROUPS: { key: string; label: string; hint: string }[] = [
  { key: 'text', label: 'AI writing', hint: 'Emails, posts, lead advice and Mark’s text replies. Connect at least one; the one you choose is used first.' },
  { key: 'voice', label: 'Voice', hint: 'Mark’s live voice (needs your ElevenLabs Agent ID) and Social Studio voice-overs.' },
  { key: 'image', label: 'Images & video', hint: 'Social Studio images, carousels and videos.' },
  { key: 'avatar', label: 'AI presenter', hint: 'Talking-presenter videos in Video Studio (a person speaking your script to camera).' },
  { key: 'places', label: 'Lead discovery', hint: 'AI Lead Discovery searches on Google Places.' }
];

export function fmt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return Math.round(Number(n)).toLocaleString();
}

/** A usage row's provider key in plain words. */
export function providerLabel(k: string): string {
  const known: Record<string, string> = { heygen: 'HeyGen', telnyx: 'Telnyx', ses: 'Amazon SES', smtp: 'SMTP mailbox', zeptomail: 'ZeptoMail', google_places: 'Google Places', elevenlabs: 'ElevenLabs', unknown: 'Other' };
  return known[k] || k;
}

/** Daily bars for one service: heights in % of the largest day. */
export function barsFor(daily: DailyRow[], service: string): { date: string; value: number; pct: number }[] {
  const vals = daily.map(d => Number(d[service]) || 0);
  const max = Math.max(1, ...vals);
  return daily.map((d, i) => ({ date: d.date, value: vals[i], pct: Math.round((vals[i] / max) * 100) }));
}
