import type Hls from 'hls.js';
import { api, type Stream } from './api.ts';
import { connected, handshake, hangUp } from './webrtc.ts';

export type Mode = 'auto' | 'high' | 'low' | 'steady';
export type PlayState = 'waiting' | 'connecting' | 'playing' | 'reconnecting' | 'ended';
export interface PlayerInfo { state: PlayState; needsTap: boolean; via: 'webrtc' | 'hls' | null; low: boolean; width: number; height: number; fps: number }

/**
 * Plays the live show and repairs itself.
 * WebRTC first (under a second behind the stage). If a firewall blocks it, or the feed is from OBS with
 * AAC sound, it uses low-latency HLS over normal HTTPS (a few seconds behind).
 */
export class LivePlayer {
  #video: HTMLVideoElement;
  #id: string;
  #onInfo: (i: PlayerInfo) => void;
  #askAgain: () => void;
  #stream: Stream | null = null;
  #mode: Mode = 'auto';
  #info: PlayerInfo = { state: 'waiting', needsTap: false, via: null, low: false, width: 0, height: 0, fps: 0 };
  #run = 0;
  #busy = false;
  #stop: (() => void) | null = null;
  #pc: RTCPeerConnection | null = null;
  #timer: number;
  #retry = 0;
  #fails = 0;
  #rtcFails = 0;
  #progress = { mark: -1, at: 0 };
  #frames = { n: 0, at: 0 };
  #trouble = 0;
  #autoLowUntil = 0;
  #everPlayed = false;

  /** @param askAgain asks the server for the state again, when an outside video address stopped working */
  constructor(video: HTMLVideoElement, concertId: string, onInfo: (i: PlayerInfo) => void, askAgain: () => void = () => {}) {
    this.#askAgain = askAgain;
    this.#video = video; this.#id = concertId; this.#onInfo = onInfo;
    this.#timer = window.setInterval(() => void this.#check(), 1000);
    document.addEventListener('visibilitychange', this.#visible);
  }
  destroy() {
    clearInterval(this.#timer);
    clearTimeout(this.#retry);
    document.removeEventListener('visibilitychange', this.#visible);
    this.#run++;
    this.#teardown();
  }

  #set(p: Partial<PlayerInfo>) {
    const next = { ...this.#info, ...p };
    if (JSON.stringify(next) === JSON.stringify(this.#info)) return;
    this.#info = next;
    this.#onInfo(next);
  }
  // Phones pause video in the background; pick up at the live moment when the fan comes back.
  #visible = () => { if (!document.hidden && this.#wanted() && this.#video.paused && !this.#info.needsTap) void this.#play(); };

  #wanted() { return !!this.#stream?.signal && (this.#stream.webrtc || this.#stream.hls); }

  /** Called with every state message from the server. */
  update(s: Stream) {
    const before = this.#stream;
    this.#stream = s;
    if (!this.#wanted()) {
      clearTimeout(this.#retry);
      this.#run++; this.#busy = false; this.#fails = 0;
      this.#teardown();
      this.#set({ state: s.status === 'ended' ? 'ended' : this.#everPlayed || s.status === 'live' ? 'reconnecting' : 'waiting', via: null });
      return;
    }
    const newFeed = !before?.signal || before.source !== s.source || before.webrtc !== s.webrtc;
    if (newFeed || (!this.#stop && !this.#busy)) void this.#connect();
    else if (this.#info.low && !s.low) void this.#connect();
  }
  setMode(m: Mode) {
    if (m === this.#mode) return;
    this.#mode = m; this.#autoLowUntil = 0; this.#trouble = 0;
    if (this.#wanted()) void this.#connect();
  }
  /** After a tap the browser allows sound. */
  async tap() {
    this.#video.muted = false;
    await this.#video.play().catch(() => {});
    this.#set({ needsTap: false });
  }

  #teardown() {
    this.#stop?.();
    this.#stop = null; this.#pc = null;
    this.#progress = { mark: -1, at: performance.now() };
  }

  async #connect() {
    clearTimeout(this.#retry);
    const run = ++this.#run;
    this.#busy = true;
    this.#teardown();
    this.#set({ state: this.#everPlayed ? 'reconnecting' : 'connecting' });
    const s = this.#stream!;
    const low = s.low && (this.#mode === 'low' || (this.#mode === 'auto' && performance.now() < this.#autoLowUntil));
    const rtc = s.webrtc && this.#mode !== 'steady' && (this.#rtcFails < 2 || !s.hls);
    try {
      if (rtc) await this.#openWebrtc(run, low); else await this.#openHls(run, low);
      if (run !== this.#run) return;
      this.#set({ via: rtc ? 'webrtc' : 'hls', low });
      this.#firstFrames(run);
      await this.#play();
    } catch {
      if (run !== this.#run) return;
      if (rtc) this.#rtcFails++;
      this.#teardown();
      this.#again();
    } finally {
      if (run === this.#run) this.#busy = false;
    }
  }
  #again() {
    if (this.#stream?.external) this.#askAgain();
    this.#set({ state: this.#everPlayed ? 'reconnecting' : 'connecting' });
    clearTimeout(this.#retry);
    this.#retry = window.setTimeout(() => this.#wanted() && void this.#connect(), Math.min(400 * 2 ** this.#fails++, 5000));
  }

  /** Online: the server asks the video service for a connection made for this viewer, the browser accepts it. */
  async #openSfu(run: number, low: boolean) {
    const o = await api<{ session: string; sdp: string }>('POST', `/media/${this.#id}/watch`, { low });
    if (run !== this.#run) return;
    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle', iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] }), media = new MediaStream();
    try {
      pc.addEventListener('track', (e) => media.addTrack(e.track));
      await pc.setRemoteDescription({ type: 'offer', sdp: o.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await api('POST', `/media/${this.#id}/watch/${o.session}`, { sdp: pc.localDescription!.sdp });
      await connected(pc, 9000);
      if (run !== this.#run) return pc.close();
      this.#attach(pc, media, run, () => pc.close());
    } catch (e) { pc.close(); throw e; }
  }
  #attach(pc: RTCPeerConnection, media: MediaStream, run: number, close: () => void) {
    this.#video.srcObject = media;
    this.#pc = pc;
    this.#stop = () => { close(); this.#video.srcObject = null; };
    pc.addEventListener('connectionstatechange', () => {
      if (run === this.#run && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) { this.#teardown(); this.#again(); }
    });
  }

  async #openWebrtc(run: number, low: boolean) {
    if (this.#stream!.sfu) return this.#openSfu(run, low);
    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
    let url = '';
    const close = () => { hangUp(url); pc.close(); };
    try {
      const media = new MediaStream();
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
      pc.addEventListener('track', (e) => media.addTrack(e.track));
      ({ sessionUrl: url } = await handshake(pc, `/media/${this.#id}/whep?q=${low ? 'low' : 'high'}`));
      await connected(pc, 7000);
      if (run !== this.#run) return close();
      this.#attach(pc, media, run, close);
    } catch (e) { close(); throw e; }
  }

  async #openHls(run: number, low: boolean) {
    const url = this.#stream?.external?.url ?? `/media/${this.#id}/hls/${low ? 'low' : 'high'}/index.m3u8`;
    const { default: HlsLib } = await import('hls.js');
    if (run !== this.#run) return;
    if (!HlsLib.isSupported()) {
      if (!this.#video.canPlayType('application/vnd.apple.mpegurl')) throw new Error('no HLS support');
      this.#video.src = url;
      this.#stop = () => { this.#video.removeAttribute('src'); this.#video.load(); };
      return;
    }
    const steady = this.#mode === 'steady';
    const hls: Hls = new HlsLib({ lowLatencyMode: !steady, ...(steady ? { liveSyncDurationCount: 5 } : { maxLiveSyncPlaybackRate: 1.1 }), backBufferLength: 20 });
    this.#stop = () => hls.destroy();
    hls.on(HlsLib.Events.ERROR, (_e, d) => {
      if (!d.fatal || run !== this.#run) return;
      if (d.type === HlsLib.ErrorTypes.MEDIA_ERROR && this.#fails < 2) { this.#fails++; hls.recoverMediaError(); return; }
      this.#teardown(); this.#again();
    });
    hls.loadSource(url);
    hls.attachMedia(this.#video);
  }

  async #play() {
    try { await this.#video.play(); } catch (e) {
      // Browsers block sound until the first tap. Show the picture silently and offer a button.
      if ((e as DOMException).name === 'NotAllowedError') {
        this.#video.muted = true;
        this.#set({ needsTap: true });
        await this.#video.play().catch(() => {});
      }
    }
  }

  /** Opens the curtain on the second real frame instead of waiting for the next check. */
  #firstFrames(run: number) {
    const v = this.#video;
    v.requestVideoFrameCallback?.(() => v.requestVideoFrameCallback(() => {
      if (run !== this.#run || !this.#stop) return;
      this.#everPlayed = true;
      this.#set({ state: 'playing', width: v.videoWidth, height: v.videoHeight });
    }));
  }

  /** Once a second: is the picture really moving? */
  async #check() {
    if (!this.#stop) return;
    const v = this.#video, now = performance.now();
    let mark = v.currentTime;
    if (this.#pc) {
      for (const s of (await this.#pc.getStats()).values() as Iterable<any>) {
        if (s.type !== 'inbound-rtp' || s.kind !== 'video') continue;
        mark = s.framesDecoded ?? 0;
        const loss = s.packetsLost / Math.max(1, s.packetsReceived + s.packetsLost);
        const frozen = (s.totalFreezesDuration ?? 0) as number;
        this.#judge(loss, frozen);
      }
    }
    const total = v.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
    const fps = Math.max(0, Math.round(((total - this.#frames.n) * 1000) / Math.max(1, now - this.#frames.at)));
    this.#frames = { n: total, at: now };
    if (mark !== this.#progress.mark) {
      const first = this.#progress.mark === -1;
      this.#progress = { mark, at: now };
      if (!first && v.videoWidth) {
        this.#everPlayed = true; this.#fails = 0; this.#rtcFails = this.#info.via === 'webrtc' ? 0 : this.#rtcFails;
        this.#set({ state: 'playing', width: v.videoWidth, height: v.videoHeight, fps });
      }
    } else if (now - this.#progress.at > (this.#pc ? 4000 : 9000) && !document.hidden && !(v.paused && this.#info.needsTap)) {
      if (v.paused) { void this.#play(); this.#progress.at = now; return; }
      if (this.#pc && !this.#everPlayed) this.#rtcFails++;
      this.#teardown(); this.#again();
    }
    if (this.#autoLowUntil && now > this.#autoLowUntil && this.#info.low && this.#mode === 'auto') { this.#autoLowUntil = 0; void this.#connect(); }
  }
  #last = { loss: 0, frozen: 0 };
  /** Auto mode: after repeated trouble use the small picture for a minute, then try the big one again. */
  #judge(loss: number, frozen: number) {
    const bad = loss > this.#last.loss + 0.01 || frozen > this.#last.frozen + 0.3;
    this.#last = { loss, frozen };
    this.#trouble = Math.max(0, this.#trouble + (bad ? 2 : -1));
    if (this.#trouble > 8 && this.#mode === 'auto' && this.#stream?.low && !this.#info.low) {
      this.#trouble = 0;
      this.#autoLowUntil = performance.now() + 60_000;
      void this.#connect();
    }
  }
}
