import { api, ApiError } from './api.ts';
import { connected, gathered, handshake, hangUp } from './webrtc.ts';

export type PublishState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'taken_over' | 'refused';
export interface SendStats { kbps: number; fps: number; width: number; height: number; lossPct: number | null; lost: number | null; rttMs: number | null; limitedBy: string; /** Seconds since this connection began. */ age: number }
export const PRESETS = {
  '1080': { label: 'Full HD (1080p), demande environ 6 Mbit/s en envoi', width: 1920, height: 1080, bitrate: 4_500_000 },
  '720': { label: 'HD (720p), demande environ 4 Mbit/s en envoi', width: 1280, height: 720, bitrate: 2_500_000 },
  '480': { label: 'Simple (480p), pour une connexion faible', width: 854, height: 480, bitrate: 1_000_000 },
} as const;
export type Preset = keyof typeof PRESETS;

interface Leg { pc: RTCPeerConnection; url: string; id: string | null }

/** Sends the camera to the server and keeps it there: reconnects by itself until told to stop. */
export class Publisher {
  state: PublishState = 'idle';
  reason = '';
  #concertId: string;
  #onChange: (s: PublishState, reason: string) => void;
  #onStats: (s: SendStats | null) => void;
  #stream: MediaStream | null = null;
  #bitrate = 2_500_000;
  #dataSaver = true;
  #high: Leg | null = null;
  #low: Leg | null = null;
  #lastId: string | null = null;
  #run = 0;
  #timer = 0;
  #since = 0;
  #unseen = 0;
  #prev: { at: number; bytes: number } | null = null;

  /** True when the site runs online and the picture goes through the video service. */
  online = false;
  #session = '';
  #beat = 0;
  constructor(concertId: string, onChange: (s: PublishState, reason: string) => void, onStats: (s: SendStats | null) => void) {
    this.#concertId = concertId; this.#onChange = onChange; this.#onStats = onStats;
  }
  get active() { return this.state === 'connecting' || this.state === 'live' || this.state === 'reconnecting'; }

  #set(s: PublishState, reason = '') { this.state = s; this.reason = reason; this.#onChange(s, reason); }

  /** Resolves when the server has the picture for the first time. */
  async start(stream: MediaStream, opts: { bitrate: number; dataSaver: boolean }) {
    this.stop();
    this.#stream = stream; this.#bitrate = opts.bitrate; this.#dataSaver = opts.dataSaver;
    const run = ++this.#run;
    this.#set('connecting');
    try {
      await this.#connect(run, false);
    } catch (e) {
      if (run === this.#run) { this.#drop(); this.#set('idle'); }
      throw e;
    }
    this.#timer = window.setInterval(() => void this.#measure(), 1000);
  }

  stop() {
    this.#run++;
    clearInterval(this.#timer);
    this.#drop();
    this.#lastId = null; this.#prev = null;
    this.#onStats(null);
    if (this.state !== 'idle') this.#set('idle');
  }

  /** Pictures sent so far, or null when nothing is connected. */
  async frames(): Promise<number | null> {
    if (!this.#high) return null;
    for (const s of (await this.#high.pc.getStats()).values() as Iterable<any>) if (s.type === 'outbound-rtp' && s.kind === 'video' && (!s.rid || s.rid === 'f')) return s.framesSent ?? 0;
    return null;
  }

  /** Changes camera or microphone without interrupting the show. */
  async replaceTrack(track: MediaStreamTrack) {
    // Remembered too, so that a reconnect sends this camera and not the one from the start.
    if (this.#stream) this.#stream = new MediaStream([track, ...this.#stream.getTracks().filter((t) => t.kind !== track.kind)]);
    for (const leg of [this.#high, this.#low]) {
      const sender = leg?.pc.getTransceivers().find((t) => t.receiver.track.kind === track.kind)?.sender;
      await sender?.replaceTrack(track);
    }
  }

  /** The server reports every second whether it receives us. Three misses mean the line is dead. */
  serverSees(online: boolean, sourceId: string | null) {
    // Both sides agree that the line is gone: no need to wait any longer.
    if (this.state === 'live' && !online && this.#high && this.#high.pc.connectionState !== 'connected') return void this.#recover();
    if (this.state !== 'live' || Date.now() - this.#since < 5000) { this.#unseen = 0; return; }
    if (online && sourceId !== this.#lastId && this.#lastId) { this.#lose('taken_over'); return; }
    this.#unseen = online ? 0 : this.#unseen + 1;
    if (this.#unseen >= 3) this.#recover();
  }

  #lose(state: 'taken_over' | 'refused', reason = '') {
    this.#run++;
    clearInterval(this.#timer);
    this.#drop();
    this.#onStats(null);
    this.#set(state, reason);
  }
  #drop() {
    for (const leg of [this.#high, this.#low]) if (leg) { hangUp(leg.url); leg.pc.close(); }
    this.#high = this.#low = null;
  }

  async #open(q: 'high' | 'low', reconnect: boolean): Promise<Leg> {
    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
    try {
      const [video] = this.#stream!.getVideoTracks(), [audio] = this.#stream!.getAudioTracks();
      if (video) {
        const height = Math.min(video.getSettings().height ?? 720, video.getSettings().width ?? 1280);
        const tr = pc.addTransceiver(video, {
          direction: 'sendonly', streams: [this.#stream!],
          sendEncodings: [q === 'high' ? { maxBitrate: this.#bitrate, maxFramerate: 30 } : { maxBitrate: 450_000, maxFramerate: 25, scaleResolutionDownBy: Math.max(1, height / 360) }],
        });
        preferH264(tr);
      }
      if (audio) pc.addTransceiver(audio, { direction: 'sendonly', streams: [this.#stream!], sendEncodings: [{ maxBitrate: q === 'high' ? 160_000 : 64_000 }] });
      const again = reconnect && this.#lastId && q === 'high' ? `&reconnect=${this.#lastId}` : '';
      const kbps = Math.round((q === 'high' ? this.#bitrate * 0.5 : 300_000) / 1000);
      const { sessionUrl, id } = await handshake(pc, `/api/studio/concerts/${this.#concertId}/whip?q=${q}${again}`, (sdp) => startAt(musicOpus(sdp), kbps));
      try { await connected(pc, 10_000); } catch (e) { hangUp(sessionUrl); throw e; }
      return { pc, url: sessionUrl, id };
    } catch (e) { pc.close(); throw e; }
  }

  /** One connection with two sizes in it; the service gives each viewer the one that fits. */
  async #openOnline(reconnect: boolean): Promise<Leg> {
    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle', iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] });
    try {
      const [v] = this.#stream!.getVideoTracks(), [a] = this.#stream!.getAudioTracks();
      const video = pc.addTransceiver(v ?? 'video', { direction: 'sendonly', sendEncodings: [{ rid: 'f', maxBitrate: this.#bitrate }, { rid: 'q', scaleResolutionDownBy: 2.5, maxBitrate: 400_000 }] });
      const audio = pc.addTransceiver(a ?? 'audio', { direction: 'sendonly', sendEncodings: [{ maxBitrate: 160_000 }] });
      preferH264(video);
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      const url = `/api/studio/concerts/${this.#concertId}/camera`;
      const r = await api<{ session: string; sdp: string }>('POST', url, { sdp: pc.localDescription!.sdp, video: video.mid, audio: audio.mid, ...(reconnect ? { reconnect: this.#session } : {}) });
      await pc.setRemoteDescription({ type: 'answer', sdp: startAt(musicOpus(r.sdp), Math.round(this.#bitrate * 0.5 / 1000)) });
      await connected(pc, 12_000);
      // Fans are told only when frames really leave this device.
      for (let i = 0; i < 40 && !(await sending(pc)); i++) await wait(150);
      this.#session = r.session;
      await api('PUT', url, { session: r.session, first: true, kbps: 0, width: v?.getSettings().width ?? 0, height: v?.getSettings().height ?? 0, lost: null });
      return { pc, url: `${url}/${r.session}`, id: r.session };
    } catch (e) { pc.close(); throw e; }
  }

  async #connect(run: number, reconnect: boolean) {
    const leg = this.online ? await this.#openOnline(reconnect) : await this.#open('high', reconnect);
    if (run !== this.#run) { hangUp(leg.url); leg.pc.close(); return; }
    this.#high = leg; this.#lastId = leg.id; this.#since = Date.now(); this.#unseen = 0; this.#prev = null;
    this.#watch(leg.pc);
    this.#set('live');
    if (this.#dataSaver && !this.online) void this.#openLow(run);
  }
  /** The small picture is a bonus: if it fails, the main one continues and it is tried again later. */
  async #openLow(run: number) {
    while (run === this.#run && this.#high) {
      try {
        const leg = await this.#open('low', false);
        if (run !== this.#run || !this.#high) { hangUp(leg.url); leg.pc.close(); return; }
        this.#low = leg;
        await new Promise<void>((lost) => leg.pc.addEventListener('connectionstatechange', () => { if (leg.pc.connectionState === 'failed' || leg.pc.connectionState === 'closed') lost(); }));
        leg.pc.close();
        if (this.#low === leg) this.#low = null;
      } catch { /* try again below */ }
      await wait(5000);
    }
  }
  #watch(pc: RTCPeerConnection) {
    let grace = 0;
    pc.addEventListener('connectionstatechange', () => {
      if (pc !== this.#high?.pc) return;
      clearTimeout(grace);
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.#recover();
      // Short dropouts often heal on their own.
      else if (pc.connectionState === 'disconnected') grace = window.setTimeout(() => pc === this.#high?.pc && pc.connectionState !== 'connected' && this.#recover(), 1500);
    });
  }

  async #recover() {
    if (this.state !== 'live') return;
    const run = ++this.#run;
    this.#drop();
    this.#onStats(null);
    this.#set('reconnecting');
    for (let i = 0; run === this.#run; i++) {
      try { return await this.#connect(run, true); } catch (e) {
        if (run !== this.#run) return;
        if (e instanceof ApiError && e.code === 'taken_over') return this.#lose('taken_over');
        if (e instanceof ApiError && [401, 403, 409].includes(e.status)) return this.#lose('refused', e.message);
      }
      await wait(Math.min(500 * 2 ** i, 4000));
    }
  }

  async #measure() {
    const pc = this.#high?.pc;
    if (!pc) return;
    let v: any, remote: any, rtt: number | null = null;
    for (const s of (await pc.getStats()).values()) {
      if (s.type === 'outbound-rtp' && s.kind === 'video' && (!s.rid || s.rid === 'f')) v = s;
      if (s.type === 'remote-inbound-rtp' && s.kind === 'video') remote = s;
      if (s.type === 'candidate-pair' && s.nominated && s.currentRoundTripTime !== undefined) rtt = s.currentRoundTripTime * 1000;
    }
    if (!v) return;
    const now = performance.now();
    const kbps = this.#prev ? ((v.bytesSent - this.#prev.bytes) * 8) / (now - this.#prev.at) : 0;
    this.#prev = { at: now, bytes: v.bytesSent };
    if (this.online && Date.now() - this.#beat > 4000) {
      this.#beat = Date.now();
      api('PUT', `/api/studio/concerts/${this.#concertId}/camera`, { session: this.#session, kbps: Math.max(0, kbps), width: v.frameWidth ?? 0, height: v.frameHeight ?? 0, lost: remote?.packetsLost ?? null }).catch((e) => { if (e instanceof ApiError && e.code === 'taken_over') this.#lose('taken_over'); });
    }
    this.#onStats({
      kbps: Math.max(0, Math.round(kbps)), fps: Math.round(v.framesPerSecond ?? 0), width: v.frameWidth ?? 0, height: v.frameHeight ?? 0,
      lossPct: remote?.fractionLost === undefined ? null : Math.round(remote.fractionLost * 1000) / 10, lost: remote?.packetsLost ?? null,
      rttMs: rtt === null ? null : Math.round(rtt), limitedBy: v.qualityLimitationReason ?? 'none', age: (Date.now() - this.#since) / 1000,
    });
  }
}

const sending = async (pc: RTCPeerConnection) => { for (const s of (await pc.getStats()).values() as Iterable<any>) if (s.type === 'outbound-rtp' && s.kind === 'video' && s.framesSent > 0) return true; return false; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** H.264 plays on every phone, can be recorded, and also works for viewers behind strict firewalls. */
function preferH264(tr: RTCRtpTransceiver) {
  const codecs = RTCRtpSender.getCapabilities?.('video')?.codecs;
  if (!codecs || !tr.setCodecPreferences) return;
  const rank = (c: { mimeType: string; sdpFmtpLine?: string }) => {
    const m = c.mimeType.toLowerCase();
    if (m === 'video/h264') return /packetization-mode=1/.test(c.sdpFmtpLine ?? '') ? (/profile-level-id=42/.test(c.sdpFmtpLine ?? '') ? 0 : 1) : 2;
    return m === 'video/vp9' ? 3 : m === 'video/vp8' ? 4 : 5;
  };
  try { tr.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b))); } catch { /* keep the browser's own order */ }
}
/** Music needs stereo and more than the telephone-like default bitrate. */
const musicOpus = (sdp: string) => sdp.replace(/a=fmtp:(\d+) ([^\r\n]*)/g, (all, pt, params) =>
  new RegExp(`a=rtpmap:${pt} opus/`, 'i').test(sdp) && !/stereo=1/.test(params) ? `a=fmtp:${pt} ${params};stereo=1;maxaveragebitrate=160000` : all);
/** Chrome otherwise begins at 0.3 Mbit/s and needs many seconds to reach a sharp picture. Others ignore this. */
function startAt(sdp: string, kbps: number) {
  const pts = new Set([...sdp.matchAll(/a=rtpmap:(\d+) (?:H264|VP8|VP9)\//gi)].map((m) => m[1]));
  const seen = new Set<string>();
  let out = sdp.replace(/a=fmtp:(\d+) ([^\r\n]*)/g, (all, pt) => { if (!pts.has(pt)) return all; seen.add(pt); return `${all};x-google-start-bitrate=${kbps}`; });
  out = out.replace(/a=rtpmap:(\d+) [^\r\n]*/g, (all, pt) => (pts.has(pt) && !seen.has(pt) ? `${all}\r\na=fmtp:${pt} x-google-start-bitrate=${kbps}` : all));
  return out;
}
