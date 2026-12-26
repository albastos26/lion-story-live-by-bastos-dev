/**
 * The picture through Cloudflare Realtime: the Studio sends once, the service hands it to every viewer.
 * The secret stays here. A browser only ever gets the connection data for its own picture, after its access was checked.
 */
import { fail } from './errors.ts';

export interface RealtimeKeys { appId: string; secret: string; base?: string }
interface TrackAnswer { mid?: string; trackName?: string; errorCode?: string; errorDescription?: string }
interface Answer { sessionId?: string; sessionDescription?: { type: string; sdp: string }; tracks?: TrackAnswer[]; requiresImmediateRenegotiation?: boolean; errorCode?: string; errorDescription?: string }
export const LAYERS = { high: 'f', low: 'q' } as const;

export class Realtime {
  #url: string; #secret: string;
  constructor(k: RealtimeKeys) { this.#url = `${k.base ?? 'https://rtc.live.cloudflare.com/v1'}/apps/${encodeURIComponent(k.appId)}`; this.#secret = k.secret; }

  async #call(method: string, path: string, body?: object): Promise<Answer> {
    const r = await fetch(this.#url + path, { method, headers: { authorization: `Bearer ${this.#secret}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(12_000) })
      .catch(() => fail(503, 'engine_down', 'Le système vidéo ne répond pas. Réessayez dans un instant.'));
    const a = (await r.json().catch(() => ({}))) as Answer;
    const bad = a.errorCode ? a : a.tracks?.find((t) => t.errorCode);
    if (!r.ok || bad) {
      console.error('[video]', method, path.replace(/[0-9a-f]{20,}/g, '…'), r.status, bad?.errorCode, bad?.errorDescription);
      if (bad?.errorCode === 'not_found_track_error' || bad?.errorCode === 'empty_track_error') fail(404, 'no_signal', 'Il n’y a pas encore d’image.');
      fail(502, 'media_error', 'Le système vidéo a refusé la connexion.');
    }
    return a;
  }
  /** The camera: browser offer in, service answer out. */
  async publish(sdp: string, mids: { video: string; audio: string }) {
    const { sessionId } = await this.#call('POST', '/sessions/new');
    const a = await this.#call('POST', `/sessions/${sessionId}/tracks/new`, { sessionDescription: { type: 'offer', sdp }, tracks: [{ location: 'local', mid: mids.video, trackName: 'video' }, { location: 'local', mid: mids.audio, trackName: 'audio' }] });
    return { session: sessionId!, sdp: a.sessionDescription!.sdp };
  }
  /** A viewer, step 1: the service makes the offer. */
  async watch(camera: string, low: boolean) {
    const { sessionId } = await this.#call('POST', '/sessions/new');
    const from = { location: 'remote', sessionId: camera };
    const a = await this.#call('POST', `/sessions/${sessionId}/tracks/new`, { tracks: [
      { ...from, trackName: 'video', simulcast: { preferredRid: low ? LAYERS.low : LAYERS.high, priorityOrdering: 'asciibetical', ridNotAvailable: 'asciibetical' } },
      { ...from, trackName: 'audio' },
    ] });
    return { session: sessionId!, sdp: a.sessionDescription!.sdp, mids: (a.tracks ?? []).map((t) => t.mid!).filter(Boolean) };
  }
  /** A viewer, step 2: the browser's answer. */
  async answer(session: string, sdp: string) { await this.#call('PUT', `/sessions/${encodeURIComponent(session)}/renegotiate`, { sessionDescription: { type: 'answer', sdp } }); }
  /** Cuts a connection from this side, whatever the browser does. */
  async cut(session: string, mids: string[]) { await this.#call('PUT', `/sessions/${encodeURIComponent(session)}/tracks/close`, { tracks: mids.map((mid) => ({ mid })), force: true }); }
}
