import { getLang, locale, t } from './i18n.ts';

export class ApiError extends Error {
  status: number; code: string; field?: string; retryAfterMs?: number;
  constructor(status: number, body: { code?: string; message?: string; field?: string; retryAfterMs?: number } = {}) {
    super(body.message ?? t('Le serveur ne répond pas. Vérifiez votre connexion et réessayez.'));
    this.status = status; this.code = body.code ?? 'offline'; this.field = body.field; this.retryAfterMs = body.retryAfterMs;
  }
}

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(url, {
      method, credentials: 'same-origin',
      // The server refuses changes without X-Live, which other websites cannot send.
      headers: { 'x-live': '1', 'accept-language': getLang(), ...(body === undefined ? {} : { 'content-type': body instanceof Blob ? body.type : 'application/json' }) },
      body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
    });
  } catch { throw new ApiError(0); }
  const json = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, json?.error);
  return json as T;
}

export interface Me { id: number; name: string; email: string; organizer: boolean }
export interface Site { tickets: 'sinc' | 'paypack'; shopUrl: string | null; payCode: string | null; localPhoneOnly: boolean; video: 'local' | 'realtime' | 'cloudflare' | 'upstream' | 'hls' }
export type Status = 'draft' | 'scheduled' | 'live' | 'ended' | 'cancelled';
export type Replay = 'none' | 'processing' | 'ready' | 'failed';
export interface Concert {
  id: string; title: string; description: string; venue: string; startsAt: number; priceCents: number; currency: string;
  cover: string | null; status: Status; liveStartedAt: number | null; endedAt: number | null; replay: Replay;
  canWatch: boolean; access: 'ok' | 'none' | 'blocked' | 'replaced'; request: string | null;
}
export interface StudioConcert extends Concert {
  autoStart: boolean; recordEnabled: boolean; replayEnabled: boolean; chatEnabled: boolean; slowMode: number; streamKey: string; valid: number; waiting: number;
}
export interface Stream { status: Status; signal: boolean; webrtc: boolean; hls: boolean; low: boolean; source: string | null; startedAt: number | null; startsAt: number; replay: Replay; sfu: boolean; external: { url: string; frame: boolean } | null }
export interface Message { id: number; at: number; name: string; organizer: boolean; body: string; uid?: number }
export interface Health {
  engine: boolean; online: boolean; source: 'browser' | 'rtmp' | null; sourceId: string | null; width: number | null; height: number | null;
  bitrateKbps: number; packetsLost: number | null; packetsReceived: number | null; jitterMs: number | null; codecs: string[]; low: boolean;
}

export const money = (cents: number, currency: string) =>
  cents === 0 ? t('Gratuit') : new Intl.NumberFormat(locale(), { style: 'currency', currency, currencyDisplay: 'code', minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);

const KIGALI = 'Africa/Kigali';
const format = (ms: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale(), o).format(ms);
export const when = (ms: number) => {
  const time = format(ms, { hour: '2-digit', minute: '2-digit', timeZone: KIGALI }), mine = format(ms, { hour: '2-digit', minute: '2-digit' });
  const day = format(ms, { weekday: 'long', day: 'numeric', month: 'long', timeZone: KIGALI });
  return {
    day: day[0].toUpperCase() + day.slice(1),
    short: format(ms, { day: 'numeric', month: 'long', year: 'numeric', timeZone: KIGALI }),
    /** Always the hour of the show, plus the visitor's own when it is a different one. */
    time: t('{h}, heure de Kigali', { h: time }) + (mine === time ? '' : ` (${t('{h} chez vous', { h: mine })})`),
  };
};
/** Kigali is two hours ahead of UTC all year. */
export const toKigaliInput = (ms: number) => new Date(ms + 2 * 3600_000).toISOString().slice(0, 16);
export const fromKigaliInput = (v: string) => Date.parse(`${v}:00+02:00`);
export const clock = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, two = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
};
