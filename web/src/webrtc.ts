import { ApiError } from './api.ts';
import { getLang, t } from './i18n.ts';

/** Waits until all own addresses are known, at most 1.5 seconds. */
export const gathered = (pc: RTCPeerConnection) => new Promise<void>((done) => {
  if (pc.iceGatheringState === 'complete') return done();
  const timer = setTimeout(done, 1500);
  pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); done(); } });
});

/** Shared WHIP/WHEP handshake: send the full offer once all local addresses are known, get the answer. */
export async function handshake(pc: RTCPeerConnection, url: string, tuneAnswer: (sdp: string) => string = (s) => s): Promise<{ sessionUrl: string; id: string | null }> {
  await pc.setLocalDescription(await pc.createOffer());
  await gathered(pc);
  let r: Response;
  try {
    r = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/sdp', 'x-live': '1', 'accept-language': getLang() }, body: pc.localDescription!.sdp });
  } catch { throw new ApiError(0); }
  if (!r.ok) throw new ApiError(r.status, (await r.json().catch(() => null))?.error);
  const answer = await r.text();
  const sessionUrl = r.headers.get('location') ?? '';
  try {
    await pc.setRemoteDescription({ type: 'answer', sdp: tuneAnswer(answer) });
  } catch (e) { hangUp(sessionUrl); throw e; }
  return { sessionUrl, id: r.headers.get('id') };
}
export const hangUp = (url: string) => { if (url) void fetch(url, { method: 'DELETE', credentials: 'same-origin', keepalive: true, headers: { 'x-live': '1' } }).catch(() => {}); };

/** Resolves when connected; rejects when the connection fails or takes too long. */
export const connected = (pc: RTCPeerConnection, ms: number) => new Promise<void>((ok, bad) => {
  const check = () => {
    if (pc.connectionState === 'connected') { clearTimeout(timer); ok(); }
    else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { clearTimeout(timer); bad(new Error(t('La connexion vidéo a échoué.'))); }
  };
  const timer = setTimeout(() => bad(new Error(t('La connexion vidéo a pris trop de temps.'))), ms);
  pc.addEventListener('connectionstatechange', check);
  check();
});
