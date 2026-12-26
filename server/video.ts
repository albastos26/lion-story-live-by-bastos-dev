/**
 * Where the fans' picture comes from. Exactly one source is active (VIDEO in .env).
 *
 * local       the built-in engine: phone, laptop or OBS straight to this server, checked on every request
 * realtime    the same Studio, but the picture goes through Cloudflare Realtime (free up to 1000 GB a month), for the site online
 * cloudflare  Cloudflare Stream, a paid service with an address signed for 6 hours (for large audiences)
 * upstream    Upstream player in a frame, limited to the allowed domain on their side
 * hls         any .m3u8 address (weak: the address can be shared)
 */
import crypto from 'node:crypto';
import type { RealtimeKeys } from './realtime.ts';

export type VideoMode = 'local' | 'realtime' | 'cloudflare' | 'upstream' | 'hls';
export interface ExternalVideo { url: string; frame: boolean }
export interface VideoSettings {
  mode: VideoMode;
  cloudflare?: { domain: string; inputId: string; keyId: string; keyPem: string };
  realtime?: RealtimeKeys;
  upstreamUrl?: string;
  hlsUrl?: string;
}
const HOURS_6 = 6 * 3600;
const need = (name: string) => process.env[name]?.trim() || (() => { throw new Error(`${name} manque dans les réglages.`); })();

export function loadVideo(): VideoSettings {
  const mode = (process.env.VIDEO?.trim() || (process.env.VERCEL ? 'realtime' : 'local')) as VideoMode;
  if (mode === 'local') return { mode };
  // The rest of the site may already be online before the video service is connected.
  if (mode === 'realtime' && !process.env.REALTIME_APP_ID && !process.env.REALTIME_APP_SECRET) return { mode };
  if (mode === 'realtime') return { mode, realtime: { appId: need('REALTIME_APP_ID'), secret: need('REALTIME_APP_SECRET') } };
  if (mode === 'cloudflare') {
    const raw = need('CLOUDFLARE_KEY_PEM').replaceAll('\\n', '\n');
    // Cloudflare hands the key out as base64 text of the PEM file; both forms are accepted.
    const keyPem = raw.includes('BEGIN') ? raw : Buffer.from(raw, 'base64').toString();
    try { crypto.createPrivateKey(keyPem); } catch { throw new Error('CLOUDFLARE_KEY_PEM n’est pas une clé valide.'); }
    const domain = need('CLOUDFLARE_DOMAIN').replace(/^https:\/\//, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9.-]+$/i.test(domain)) throw new Error('CLOUDFLARE_DOMAIN n’est pas un domaine valide.');
    return { mode, cloudflare: { domain, inputId: need('CLOUDFLARE_INPUT_ID'), keyId: need('CLOUDFLARE_KEY_ID'), keyPem } };
  }
  if (mode === 'upstream') {
    const upstreamUrl = need('UPSTREAM_URL');
    if (!upstreamUrl.startsWith('https://studio.upstream.so/embed/')) throw new Error('UPSTREAM_URL doit commencer par https://studio.upstream.so/embed/');
    return { mode, upstreamUrl };
  }
  if (mode === 'hls') {
    const hlsUrl = need('HLS_URL');
    if (!/^https:\/\/.+\.m3u8(\?.*)?$/.test(hlsUrl)) throw new Error('HLS_URL doit être une adresse https qui finit par .m3u8');
    return { mode, hlsUrl };
  }
  throw new Error(`VIDEO=${mode} n’existe pas. Choix possibles : local, realtime, cloudflare, upstream, hls.`);
}

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** Signed viewing token as described by Cloudflare Stream: RS256, limited to one video and 6 hours. */
export function cloudflareToken(c: NonNullable<VideoSettings['cloudflare']>, now = Date.now()) {
  const body = `${b64({ alg: 'RS256', kid: c.keyId })}.${b64({ sub: c.inputId, kid: c.keyId, exp: Math.floor(now / 1000) + HOURS_6 })}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), c.keyPem).toString('base64url')}`;
}

export class Video {
  readonly settings: VideoSettings;
  #cached: { at: number; url: string } | null = null;
  constructor(s: VideoSettings) { this.settings = s; }
  get local() { return this.settings.mode === 'local'; }
  /** The picture comes from the Studio in the browser, not from an outside player. */
  get studio() { return this.local || this.settings.mode === 'realtime'; }
  /** The address for a viewer whose access has just been checked. Never call it for anyone else. */
  external(): ExternalVideo | null {
    const s = this.settings;
    if (s.mode === 'local' || s.mode === 'realtime') return null;
    if (s.mode === 'upstream') return { url: s.upstreamUrl!, frame: true };
    if (s.mode === 'hls') return { url: s.hlsUrl!, frame: false };
    // One token serves everyone for ten minutes, so that a full room does not mean hundreds of signatures per second.
    if (!this.#cached || Date.now() - this.#cached.at > 600_000) this.#cached = { at: Date.now(), url: `https://${s.cloudflare!.domain}/${cloudflareToken(s.cloudflare!)}/manifest/video.m3u8` };
    return { url: this.#cached.url, frame: false };
  }
  /** Extra addresses the pages may load, for the content security policy. */
  csp() {
    const s = this.settings;
    // The pieces of a foreign .m3u8 may live on any host, so that mode has to be wider.
    const media = s.mode === 'cloudflare' ? ` https://${s.cloudflare!.domain}` : s.mode === 'hls' ? ' https:' : '';
    return { media, frame: s.mode === 'upstream' ? 'https://studio.upstream.so' : "'none'" };
  }
  /** Asks the external service whether a picture is there. */
  async test(): Promise<{ ok: boolean; message: string; vars?: Record<string, string | number> }> {
    const e = this.external();
    if (!e) return { ok: true, message: '' };
    try {
      const r = await fetch(e.url, { signal: AbortSignal.timeout(8000), redirect: 'follow' });
      const text = (await r.text()).slice(0, 2000);
      if (!r.ok) return { ok: false, message: 'Pas de signal (réponse {n}). Vérifiez que OBS envoie bien l’image.', vars: { n: r.status } };
      if (e.frame) return { ok: true, message: 'Le lecteur répond. Vérifiez l’image dans l’aperçu.' };
      return text.startsWith('#EXTM3U') ? { ok: true, message: 'Le signal vidéo arrive.' } : { ok: false, message: 'L’adresse répond, mais ce n’est pas une vidéo en direct.' };
    } catch { return { ok: false, message: 'Le service vidéo ne répond pas.' }; }
  }
}
