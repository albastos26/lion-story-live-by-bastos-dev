import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser, Page } from 'playwright-core';

/**
 * A stand-in for Cloudflare Realtime with the same addresses and answers, as written in its documentation.
 * The media part is a browser page that receives the camera and passes it on. It cannot test two picture sizes.
 */
export async function realtimeService(browser: Browser, secret = 'app-secret') {
  const page: Page = await (await browser.newContext()).newPage();
  await page.evaluate(() => {
    const all: Record<string, { pc: RTCPeerConnection; tracks: Record<string, MediaStreamTrack> }> = {};
    const ready = (pc: RTCPeerConnection) => new Promise<void>((r) => { if (pc.iceGatheringState === 'complete') return r(); setTimeout(r, 1500); pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && r(); });
    (window as any).svc = {
      create(id: string) { all[id] = { pc: new RTCPeerConnection(), tracks: {} }; },
      async publish(id: string, sdp: string, names: Record<string, string>) {
        const { pc, tracks } = all[id];
        pc.ontrack = (e) => { tracks[names[e.transceiver.mid!]] = e.track; const v = document.createElement('video'); v.muted = true; v.srcObject = new MediaStream([e.track]); void v.play().catch(() => {}); document.body.append(v); };
        await pc.setRemoteDescription({ type: 'offer', sdp }); await pc.setLocalDescription(await pc.createAnswer()); await ready(pc);
        return pc.localDescription!.sdp;
      },
      async subscribe(id: string, from: string, names: string[]) {
        const { pc } = all[id], src = all[from];
        if (!src || names.some((n) => !src.tracks[n])) return null;
        const t = names.map((n) => pc.addTransceiver(src.tracks[n], { direction: 'sendonly' }));
        await pc.setLocalDescription(await pc.createOffer()); await ready(pc);
        return { sdp: pc.localDescription!.sdp, mids: t.map((x) => x.mid) };
      },
      answer: (id: string, sdp: string) => all[id].pc.setRemoteDescription({ type: 'answer', sdp }),
      close(id: string) { const s = all[id]; if (s) { for (const t of s.pc.getSenders()) void t.replaceTrack(null); s.pc.close(); delete all[id]; } },
      open: () => Object.values(all).filter((s) => s.pc.connectionState === 'connected').length,
    };
  });
  const svc = <T>(name: string, ...args: unknown[]) => page.evaluate(([n, a]) => (window as any).svc[n as string](...(a as unknown[])), [name, args]) as Promise<T>;
  const log: { method: string; path: string; body: any }[] = [];
  let n = 0;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const d of req) raw += d;
    const body = raw ? JSON.parse(raw) : undefined, path = req.url!.replace('/v1/apps/app-1', ''), id = path.split('/')[2];
    log.push({ method: req.method!, path, body });
    const send = (s: number, o: object) => res.writeHead(s, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (req.headers.authorization !== `Bearer ${secret}`) return send(401, { errorCode: 'unauthorized', errorDescription: 'no' });
    try {
      if (path === '/sessions/new') { if (raw) return send(400, { errorCode: 'invalid_params' }); const s = `${String(++n).padStart(4, '0')}${'ab'.repeat(14)}`; await svc('create', s); return send(201, { sessionId: s }); }
      if (path.endsWith('/tracks/new') && body.tracks[0].location === 'local') { const sdp = await svc<string>('publish', id, body.sessionDescription.sdp, Object.fromEntries(body.tracks.map((t: any) => [t.mid, t.trackName]))); return send(200, { sessionDescription: { type: 'answer', sdp }, tracks: body.tracks }); }
      if (path.endsWith('/tracks/new')) { const r = await svc<{ sdp: string; mids: string[] } | null>('subscribe', id, body.tracks[0].sessionId, body.tracks.map((t: any) => t.trackName)); return r ? send(200, { requiresImmediateRenegotiation: true, sessionDescription: { type: 'offer', sdp: r.sdp }, tracks: body.tracks.map((t: any, i: number) => ({ ...t, mid: r.mids[i] })) }) : send(200, { tracks: body.tracks.map((t: any) => ({ ...t, errorCode: 'not_found_track_error' })) }); }
      if (path.endsWith('/renegotiate')) { await svc('answer', id, body.sessionDescription.sdp); return send(200, {}); }
      if (path.endsWith('/tracks/close')) { await svc('close', id); return send(200, { tracks: body.tracks }); }
      send(404, { errorCode: 'not_found' });
    } catch (e) { send(500, { errorCode: 'internal_error', errorDescription: (e as Error).message }); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { keys: { appId: 'app-1', secret, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }, log, open: () => svc<number>('open'), kill: (id: string) => svc('close', id), stop: () => { server.closeAllConnections(); server.close(); } };
}
