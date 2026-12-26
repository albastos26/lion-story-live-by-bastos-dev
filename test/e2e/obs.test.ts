import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { after, before, test } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import { grant, health, world, type World } from '../helpers.ts';
import { enterLive, french, loudness, mediaConfig, motion, openBrowser, playing, signIn } from './kit.ts';

// ffmpeg stands in for OBS: it sends the same thing (RTMP with H.264 and AAC) to the same address with the same key.
const skip = spawnSync('ffmpeg', ['-version']).error ? 'ffmpeg is not installed' : false;
const cfg = mediaConfig(1);
const opts = { timeout: 90_000, skip };
let w: World, browser: Browser, studio: Page, fan: Page;
const running = new Set<ChildProcess>();

function obs(streamKey: string) {
  const p = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=440',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '30', '-b:v', '2M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'flv',
    `rtmp://127.0.0.1:${cfg.rtmpPort}/live/${streamKey}`], { stdio: 'ignore' });
  running.add(p);
  const exit = new Promise<number | null>((r) => p.on('exit', (code) => { running.delete(p); r(code); }));
  return { stop: () => p.kill(), exit };
}
const keyOnScreen = () => studio.evaluate(async (id) => { const c = (await (await fetch(`/api/studio/concerts/${id}`)).json()).concert; return `${c.id}?key=${c.streamKey}`; }, w.concertId);
const until = async (what: string, test: () => Promise<boolean>, ms = 15_000) => { const end = Date.now() + ms; while (!(await test())) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 100)); } };

before(async () => {
  if (skip) return;
  w = await world(cfg); browser = await openBrowser();
  studio = await signIn(await browser.newContext({ ...french, viewport: { width: 1280, height: 900 } }), w.base, 'org@test.local');
  await studio.goto(`${w.base}/studio/${w.concertId}`);
  await studio.getByRole('button', { name: 'OBS ou caméra pro' }).click();
  fan = await enterLive(await browser.newContext({ ...french, viewport: { width: 1280, height: 800 } }), w.base, await grant(w.app, w.concertId, 'Fay Fan'));
});
after(async () => { for (const p of running) p.kill('SIGKILL'); await browser?.close(); await w?.dispose(); });

test('a wrong stream key is refused', opts, async () => {
  const code = await obs(`${w.concertId}?key=wrong`).exit;
  assert.notEqual(code, 0);
  assert.equal((await health(w)).online, false);
});

let show: ReturnType<typeof obs>;
test('the studio previews the OBS picture while fans still wait, then goes live', opts, async () => {
  assert.ok(await studio.getByRole('button', { name: 'Passer en direct' }).isDisabled());
  show = obs(await keyOnScreen());
  await studio.locator('.hint', { hasText: 'L’image arrive' }).waitFor({ timeout: 15_000 });
  await studio.waitForFunction(() => (document.querySelector<HTMLVideoElement>('.monitor video')?.videoWidth ?? 0) > 0, null, { timeout: 20_000 });
  await fan.getByText('Le direct commence dans').waitFor();
  assert.equal(await fan.evaluate(async (id) => (await fetch(`/media/${id}/hls/high/index.m3u8`)).status, w.concertId), 403);

  await studio.getByRole('button', { name: 'Passer en direct' }).click();
  await playing(fan, 'hls', 25_000);
  const m = await motion(fan);
  assert.ok(m.changed > 20 && m.width === 1280, `moving 720p picture ${JSON.stringify(m)}`);
  assert.ok((await loudness(fan)) > 0.01, 'sound arrives');
  assert.match(await studio.locator('.health').innerText(), /Mbit\/s[\s\S]*1280 × 720[\s\S]*OBS ou RTMP/);
});

test('a new key cuts the old sender off, and OBS with the new key brings the picture back', opts, async () => {
  await studio.getByRole('button', { name: 'Créer une nouvelle clé' }).click();
  await studio.getByRole('dialog').getByRole('button', { name: 'Créer la clé' }).click();
  await show.exit;
  await until('server notices', async () => !(await health(w)).online);
  await fan.locator('.player[data-state="playing"]').waitFor({ state: 'detached', timeout: 20_000 });
  show = obs(await keyOnScreen());
  await playing(fan, 'hls', 25_000);
  assert.ok((await motion(fan)).changed > 20);
});

test('WHIP works with the key as bearer token, and not without it', opts, async () => {
  show.stop(); await show.exit;
  await until('server notices', async () => !(await health(w)).online);
  const key = (await keyOnScreen()).split('key=')[1];
  // A signed-out browser plays the encoder here, so only the key opens the door.
  const encoder = await (await browser.newContext()).newPage();
  await encoder.goto(w.base);
  const send = (token: string) => encoder.evaluate(async ({ id, token }) => {
    const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    const pc = new RTCPeerConnection();
    s.getTracks().forEach((t) => pc.addTransceiver(t, { direction: 'sendonly', streams: [s] }));
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise<void>((r) => { if (pc.iceGatheringState === 'complete') r(); pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && r(); });
    const res = await fetch(`/whip/${id}`, { method: 'POST', headers: { 'content-type': 'application/sdp', authorization: `Bearer ${token}` }, body: pc.localDescription!.sdp });
    if (res.status === 201) { await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() }); (window as any).encoder = pc; }
    return res.status;
  }, { id: w.concertId, token });
  assert.ok([401, 403].includes(await send('wrong')));
  assert.equal(await send(key), 201);
  await playing(fan, undefined, 25_000);
  assert.ok((await motion(fan)).changed > 20);
});
