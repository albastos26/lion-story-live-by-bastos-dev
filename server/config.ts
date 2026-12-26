import path from 'node:path';
import os from 'node:os';
import { loadVideo, type VideoSettings } from './video.ts';

/** The show is in Kigali, whatever the clock of the server or the fan says. */
export const TIME_ZONE = 'Africa/Kigali';

export interface Config {
  rootDir: string;
  dataDir: string;
  distDir: string;
  /** Plain HTTP, only reachable from this computer. */
  httpHost: string;
  httpPort: number;
  /** HTTPS for phones and other devices on the same Wi-Fi. 0 disables it. */
  httpsPort: number;
  /** Media ports that cameras and viewers connect to directly. */
  rtmpPort: number;
  webrtcPort: number;
  /** Local-only ports used between this server and MediaMTX. */
  mtx: { bin: string; api: number; webrtc: number; hls: number; playback: number; auth: number } | null;
  /** Address fans use, for the personal links. Empty: the address on the local network. */
  publicUrl: string;
  /** Postgres address when the site runs online; empty means a file on this computer. */
  databaseUrl: string;
  /** The site runs on Vercel: no files, no built-in video, several servers at once. */
  online: boolean;
  video: VideoSettings;
  /** Extra public addresses to offer to WebRTC clients (for a server on the internet). */
  publicHosts: string[];
}

const num = (name: string, fallback: number) => {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${name} doit être un numéro de port, pas "${v}"`);
  return n;
};

export function loadConfig(): Config {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const exe = process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx';
  const base = num('MEDIA_INTERNAL_PORT', 18880);
  return {
    rootDir,
    dataDir: path.resolve(process.env.DATA_DIR || path.join(rootDir, 'data')),
    distDir: path.join(rootDir, 'dist'),
    httpHost: process.env.HTTP_HOST || '127.0.0.1',
    httpPort: num('HTTP_PORT', 8080),
    httpsPort: num('HTTPS_PORT', 8443),
    rtmpPort: num('RTMP_PORT', 1935),
    webrtcPort: num('WEBRTC_PORT', 8189),
    mtx: {
      bin: process.env.MEDIAMTX_BIN || path.join(rootDir, 'vendor', 'mediamtx', exe),
      api: base, webrtc: base + 1, hls: base + 2, playback: base + 3, auth: base + 4,
    },
    databaseUrl: (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim(),
    online: !!process.env.VERCEL,
    publicUrl: (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
    video: loadVideo(),
    publicHosts: (process.env.PUBLIC_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

/** IPv4 addresses of this computer on the local network, most likely Wi-Fi/Ethernet first. */
export function lanAddresses(): string[] {
  const out: { ip: string; score: number }[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const virtual = /virtual|vethernet|vmware|vbox|docker|wsl|hyper-v|tailscale|br-|veth/i.test(name);
      const home = a.address.startsWith('192.168.') || a.address.startsWith('10.');
      out.push({ ip: a.address, score: (virtual ? 10 : 0) + (home ? 0 : 1) });
    }
  }
  return out.sort((a, b) => a.score - b.score).map((x) => x.ip);
}
