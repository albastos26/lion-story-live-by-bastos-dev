import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import { randomSecret, safeEqual } from './security.ts';

export type Quality = 'high' | 'low';
export const mediaPath = (concertId: string, q: Quality = 'high') => `live/${concertId}${q === 'low' ? '-low' : ''}`;

export interface Track { codec: string; codecProps?: { width?: number; height?: number } | null }
export interface PathState {
  online: boolean;
  /** Which connection is sending right now, used to notice a second camera taking over. */
  sourceId: string | null;
  source: 'browser' | 'rtmp' | null;
  codecs: string[];
  width: number | null;
  height: number | null;
  bitrateKbps: number;
  packetsLost: number | null;
  packetsReceived: number | null;
  jitterMs: number | null;
}
interface ApiPath {
  name: string; online: boolean; inboundBytes: number;
  source: { id: string; type: string } | null; tracks2: Track[];
}

/** Everything the rest of the server needs from the video engine. Tests can supply a fake. */
export interface Media extends EventEmitter<{ path: [name: string, state: PathState]; tick: [] }> {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly ready: boolean;
  state(name: string): PathState | undefined;
  setRecording(concertId: string, on: boolean): Promise<void>;
  /** Waits until the picture has fully arrived, at most `ms`. */
  settled(name: string, ms: number): Promise<boolean>;
  kick(name: string, which?: 'all' | 'publisher' | 'viewers'): Promise<void>;
  exportReplay(concertId: string, from: number, to: number, outDir: string): Promise<ReplayPart[]>;
  dropRecordings(concertId: string): void;
}
export interface ReplayPart { file: string; seconds: number; bytes: number }

/** Without any data for this long, a camera counts as lost. */
const SILENT_MS = 3000;

export class MediaMtx extends EventEmitter<{ path: [string, PathState]; tick: [] }> implements Media {
  #cfg: Config;
  #ports: NonNullable<Config['mtx']>;
  /** Fresh on every start. Only this server and MediaMTX know it. */
  readonly secret = randomSecret();
  #allowKeyPublish: (concertId: string, key: string) => Promise<boolean>;
  #proc: ChildProcess | null = null;
  #auth: http.Server | null = null;
  #timer: NodeJS.Timeout | null = null;
  #stopping = false;
  #restartDelay = 500;
  #paths = new Map<string, PathState>();
  #bytes = new Map<string, { at: number; bytes: number; heard: number; source: string }>();
  ready = false;

  constructor(cfg: Config, allowKeyPublish: (concertId: string, key: string) => Promise<boolean>) {
    super();
    if (!cfg.mtx) throw new Error('media is not configured');
    this.#cfg = cfg;
    this.#ports = cfg.mtx;
    this.#allowKeyPublish = allowKeyPublish;
  }

  get recordingsDir() { return path.join(this.#cfg.dataDir, 'recordings'); }

  async start() {
    if (!fs.existsSync(this.#ports.bin)) throw new Error(`The video engine is missing (${this.#ports.bin}). Run "npm run setup".`);
    await this.#startAuth();
    fs.mkdirSync(this.recordingsDir, { recursive: true });
    fs.writeFileSync(this.#configFile, JSON.stringify(this.#config(), null, 2), { mode: 0o600 });
    await this.#endLeftover();
    this.#spawn();
    const first = this.#proc!;
    for (let i = 0; i < 100 && !this.ready && first.exitCode === null; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (first.exitCode === null) await this.#poll();
    }
    if (!this.ready) throw new Error('The video engine did not start. See data/mediamtx.log. Another copy may already be running.');
    const loop = async () => {
      await this.#poll();
      if (!this.#stopping) this.#timer = setTimeout(loop, 1000);
    };
    this.#timer = setTimeout(loop, 1000);
  }

  async stop() {
    this.#stopping = true;
    if (this.#timer) clearTimeout(this.#timer);
    const p = this.#proc;
    if (p && p.exitCode === null) {
      await new Promise<void>((done) => {
        const t = setTimeout(() => p.kill('SIGKILL'), 3000);
        p.once('exit', () => { clearTimeout(t); done(); });
        p.kill();
      });
    }
    this.#auth?.closeAllConnections();
    await new Promise<void>((r) => (this.#auth ? this.#auth.close(() => r()) : r()));
  }

  get #pidFile() { return path.join(this.#cfg.dataDir, 'mediamtx.pid'); }
  /** If the server was killed (power cut, closed window), its video engine can survive and block the ports. */
  async #endLeftover() {
    const pid = fs.existsSync(this.#pidFile) ? Number(fs.readFileSync(this.#pidFile, 'utf8')) : 0;
    const answers = () => this.#api('GET', '/v3/info').then(() => true, () => false);
    if (!pid || !(await answers())) return;
    console.log('[media] closing a video engine left over from last time');
    try { process.kill(pid); } catch { /* already gone */ }
    for (let i = 0; i < 30 && (await answers()); i++) await new Promise((r) => setTimeout(r, 100));
  }

  get #configFile() { return path.join(this.#cfg.dataDir, 'mediamtx.json.yml'); }

  /** YAML accepts JSON, so the file is written as JSON to avoid quoting mistakes. */
  #config() {
    const p = this.#ports;
    const local = (port: number) => `127.0.0.1:${port}`;
    const record = {
      recordPath: path.join(this.recordingsDir, '%path', '%Y-%m-%d_%H-%M-%S-%f_%z').replaceAll('\\', '/'),
      recordFormat: 'fmp4', recordPartDuration: '1s', recordSegmentDuration: '1h', recordDeleteAfter: '0s',
    };
    return {
      logLevel: 'info', logDestinations: ['stdout'],
      authMethod: 'http', authHTTPAddress: `http://${local(p.auth)}/auth`,
      api: true, apiAddress: local(p.api),
      playback: true, playbackAddress: local(p.playback),
      rtsp: false, srt: false, moq: false, metrics: false, pprof: false,
      rtmp: this.#cfg.rtmpPort > 0, rtmpAddress: `:${this.#cfg.rtmpPort}`,
      hls: true, hlsAddress: local(p.hls), hlsAllowOrigins: [], hlsVariant: 'lowLatency', hlsAlwaysRemux: true, hlsCDNSecret: this.secret,
      webrtc: true, webrtcAddress: local(p.webrtc), webrtcAllowOrigins: [],
      webrtcLocalUDPAddress: `:${this.#cfg.webrtcPort}`, webrtcLocalTCPAddress: `:${this.#cfg.webrtcPort}`,
      webrtcAdditionalHosts: ['127.0.0.1', ...this.#cfg.publicHosts],
      pathDefaults: record,
      paths: { '~^live/[a-z0-9]{10}(-low)?$': { source: 'publisher', overridePublisher: true } },
    };
  }

  #spawn() {
    const log = fs.createWriteStream(path.join(this.#cfg.dataDir, 'mediamtx.log'));
    const child = spawn(this.#ports.bin, [this.#configFile], { cwd: this.#cfg.dataDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.#proc = child;
    if (child.pid) fs.writeFileSync(this.#pidFile, String(child.pid));
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on('error', (e) => console.error('[media] could not start:', e.message));
    child.on('exit', (code) => {
      log.end();
      this.ready = false;
      for (const name of [...this.#paths.keys()]) this.#set(name, offline());
      if (this.#stopping) return fs.rmSync(this.#pidFile, { force: true });
      if (!this.#timer) return; // failed during start(), which reports it
      console.error(`[media] video engine stopped (code ${code}), restarting`);
      setTimeout(() => !this.#stopping && this.#spawn(), this.#restartDelay);
      this.#restartDelay = Math.min(this.#restartDelay * 2, 10_000);
    });
  }

  /** MediaMTX asks here before every publish or read. This is the second lock behind the ticket check. */
  async #startAuth() {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; if (raw.length > 32_768) req.destroy(); });
      req.on('end', async () => {
        let ok = false;
        try {
          const a = JSON.parse(raw) as { token?: string; action: string; path: string; protocol: string; query?: string };
          if (a.token && safeEqual(a.token, this.secret)) ok = true;
          else if (a.action === 'publish' && a.protocol === 'rtmp') {
            const m = /^live\/([a-z0-9]{10})$/.exec(a.path);
            const key = new URLSearchParams(a.query ?? '').get('key');
            ok = !!m && !!key && (await this.#allowKeyPublish(m[1], key));
          }
        } catch { /* refused below */ }
        res.writeHead(ok ? 204 : 401).end();
      });
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(this.#ports.auth, '127.0.0.1', resolve));
    this.#auth = server;
  }

  async #api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
    const r = await fetch(`http://127.0.0.1:${this.#ports.api}${url}`, {
      method,
      headers: { authorization: `Bearer ${this.secret}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) throw Object.assign(new Error(`media ${method} ${url}: ${r.status} ${await r.text()}`), { status: r.status });
    return (await r.json()) as T;
  }

  async #poll() {
    try {
      const { items } = await this.#api<{ items: ApiPath[] }>('GET', '/v3/paths/list?itemsPerPage=200');
      if (!this.ready) { this.ready = true; this.#restartDelay = 500; }
      const seen = new Set<string>();
      for (const it of items) {
        seen.add(it.name);
        if (!it.online || !it.source) { this.#set(it.name, offline()); continue; }
        const now = Date.now();
        const prev = this.#bytes.get(it.name);
        const kbps = prev && it.inboundBytes >= prev.bytes ? ((it.inboundBytes - prev.bytes) * 8) / (now - prev.at) : 0;
        const heard = prev && prev.source === it.source.id && prev.bytes === it.inboundBytes ? prev.heard : now;
        this.#bytes.set(it.name, { at: now, bytes: it.inboundBytes, heard, source: it.source.id });
        // A phone that loses its signal or battery says no goodbye, and the engine only notices after half a minute.
        if (now - heard > SILENT_MS) { this.#set(it.name, offline(), true); continue; }
        const video = it.tracks2.find((t) => t.codecProps?.width);
        const rtc = it.source.type.toLowerCase().includes('webrtc');
        const s = rtc
          ? await this.#api<{ inboundRTPPackets: number; inboundRTPPacketsLost: number; inboundRTPPacketsJitter: number }>('GET', `/v3/webrtc/sessions/get/${it.source.id}`).catch(() => null)
          : null;
        this.#set(it.name, {
          online: true, sourceId: it.source.id, source: rtc ? 'browser' : 'rtmp',
          codecs: it.tracks2.map((t) => t.codec),
          width: video?.codecProps?.width ?? null, height: video?.codecProps?.height ?? null,
          bitrateKbps: Math.round(kbps),
          packetsLost: s?.inboundRTPPacketsLost ?? null, packetsReceived: s?.inboundRTPPackets ?? null,
          jitterMs: s ? Math.round(s.inboundRTPPacketsJitter * 10) / 10 : null,
        });
      }
      for (const name of this.#paths.keys()) if (!seen.has(name)) this.#set(name, offline());
    } catch { /* the engine is starting or restarting; the exit handler reports it */ }
    this.emit('tick');
  }

  #set(name: string, next: PathState, silent = false) {
    const prev = this.#paths.get(name);
    if (!next.online) { this.#paths.delete(name); if (!silent) this.#bytes.delete(name); if (!prev) return; }
    else this.#paths.set(name, next);
    if (!prev || prev.online !== next.online || prev.sourceId !== next.sourceId || prev.codecs.join() !== next.codecs.join()) this.emit('path', name, next);
  }

  state(name: string) { return this.#paths.get(name); }

  async settled(name: string, ms: number) {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
      if (this.#paths.get(name)?.online) return true;
      await this.#poll();
    }
    return !!this.#paths.get(name)?.online;
  }

  /** Only the main picture is recorded. Turning it on or off does not interrupt a running stream. */
  async setRecording(concertId: string, on: boolean) {
    const url = `/v3/config/paths/%s/${mediaPath(concertId)}`;
    if (on) await this.#api('POST', url.replace('%s', 'replace'), { source: 'publisher', overridePublisher: true, record: true });
    else await this.#api('DELETE', url.replace('%s', 'delete')).catch((e: { status?: number }) => { if (e.status !== 404) throw e; });
  }

  async kick(name: string, which: 'all' | 'publisher' | 'viewers' = 'all') {
    for (const kind of ['webrtc/sessions', 'rtmp/conns']) {
      const { items } = await this.#api<{ items: { id: string; path: string; state: string }[] }>('GET', `/v3/${kind}/list?itemsPerPage=1000`);
      for (const s of items) {
        if (s.path === name && (which === 'all' || (s.state === 'publish') === (which === 'publisher'))) await this.#api('POST', `/v3/${kind}/kick/${s.id}`).catch(() => {});
      }
    }
  }

  /** Turns the raw recording into ordinary MP4 files that every browser can seek in. */
  async exportReplay(concertId: string, from: number, to: number, outDir: string) {
    const base = `http://127.0.0.1:${this.#ports.playback}`;
    const headers = { authorization: `Bearer ${this.secret}` };
    const q = new URLSearchParams({ path: mediaPath(concertId) });
    const r = await fetch(`${base}/list?${q}`, { headers });
    if (r.status === 404) return [];
    if (!r.ok) throw new Error(`replay list failed: ${r.status} ${await r.text()}`);
    const spans = ((await r.json()) as { start: string; duration: number }[]).filter((s) => {
      const at = Date.parse(s.start);
      return s.duration >= 1 && at < to + 5000 && at + s.duration * 1000 > from - 5000;
    });
    fs.mkdirSync(outDir, { recursive: true });
    const parts: ReplayPart[] = [];
    for (const [i, s] of spans.entries()) {
      const g = new URLSearchParams({ path: mediaPath(concertId), start: s.start, duration: String(s.duration), format: 'mp4' });
      const file = path.join(outDir, `part-${i + 1}.mp4`);
      const res = await fetch(`${base}/get?${g}`, { headers });
      if (!res.ok || !res.body) throw new Error(`replay export failed: ${res.status} ${await res.text()}`);
      await fs.promises.writeFile(file, res.body);
      parts.push({ file, seconds: s.duration, bytes: fs.statSync(file).size });
    }
    return parts;
  }

  dropRecordings(concertId: string) {
    fs.rmSync(path.join(this.recordingsDir, mediaPath(concertId)), { recursive: true, force: true });
  }
}

export const offline = (): PathState => ({
  online: false, sourceId: null, source: null, codecs: [], width: null, height: null,
  bitrateKbps: 0, packetsLost: null, packetsReceived: null, jitterMs: null,
});

/** Stand-in used by the fast API tests, where no video is involved. */
export class FakeMedia extends EventEmitter<{ path: [string, PathState]; tick: [] }> implements Media {
  ready = true;
  states = new Map<string, PathState>();
  recording = new Map<string, boolean>();
  async start() {}
  async stop() {}
  state(name: string) { return this.states.get(name); }
  async settled() { return true; }
  async setRecording(id: string, on: boolean) { this.recording.set(id, on); }
  async kick() {}
  async exportReplay(): Promise<ReplayPart[]> { return []; }
  dropRecordings() {}
}
