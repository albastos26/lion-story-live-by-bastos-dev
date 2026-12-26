import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import { localCertificate } from '../../server/cert.ts';
import { grant, world, type World } from '../helpers.ts';
import { enterLive, french, mediaConfig, motion, openBrowser, playing, signIn } from './kit.ts';

// A stand-in for Cloudflare Stream: it checks the signature like the real service and serves a live picture made by ffmpeg.
const skip = spawnSync('ffmpeg', ['-version']).error ? 'ffmpeg is not installed' : false;
const opts = { timeout: 60_000, skip };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lion-outside-'));
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
let w: World, browser: Browser, ff: ChildProcess, cloud: https.Server, studio: Page, fan: Page;
const answers: number[] = [];

before(async () => {
  if (skip) return;
  ff = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=440', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'hls', '-hls_time', '1', '-hls_list_size', '6', '-hls_flags', 'delete_segments', path.join(dir, 'video.m3u8')], { stdio: 'ignore' });
  cloud = https.createServer(await localCertificate(dir, []), (req, res) => {
    const [, token, , file] = new URL(req.url!, 'https://x').pathname.split('/');
    const [h, b, s] = (token ?? '').split('.');
    const ok = !!s && crypto.verify('RSA-SHA256', Buffer.from(`${h}.${b}`), publicKey, Buffer.from(s, 'base64url')) && JSON.parse(Buffer.from(b, 'base64url').toString()).sub === 'live-1';
    const at = path.join(dir, path.basename(file ?? ''));
    const status = !ok ? 401 : fs.existsSync(at) ? 200 : 404;
    answers.push(status);
    res.writeHead(status, { 'access-control-allow-origin': '*', 'content-type': at.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t', 'cache-control': 'no-store' });
    res.end(status === 200 ? fs.readFileSync(at) : '');
  });
  await new Promise<void>((r) => cloud.listen(0, '127.0.0.1', r));
  const domain = `localhost:${(cloud.address() as AddressInfo).port}`;
  w = await world(mediaConfig(4, { mtx: null, video: { mode: 'cloudflare', cloudflare: { domain, inputId: 'live-1', keyId: 'k', keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } } }));
  browser = await openBrowser();
});
after(async () => { ff?.kill(); await browser?.close(); await w?.dispose(); cloud?.closeAllConnections(); cloud?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('signed outside video: fans get it only during the show, and it plays', opts, async () => {
  const ctx = { ...french, ignoreHTTPSErrors: true };
  studio = await signIn(await browser.newContext(ctx), w.base, 'org@test.local');
  await studio.goto(`${w.base}/studio/${w.concertId}`);
  fan = await enterLive(await browser.newContext(ctx), w.base, await grant(w.app, w.concertId, 'Fay Fan', '0780000001'));
  await fan.getByText('Le direct commence dans').waitFor();
  assert.equal(answers.length, 0, 'nobody asked the video service before the show');
  await studio.getByRole('button', { name: 'Passer en direct' }).click();
  await playing(fan, 'hls', 25_000);
  const m = await motion(fan);
  assert.ok(m.changed > 20 && m.width === 640, JSON.stringify(m));
  assert.match(await fan.locator('.mark').innerText(), /078•••••01/);
  await studio.getByRole('button', { name: 'Terminer le direct' }).click();
  await studio.getByRole('dialog').getByRole('button', { name: 'Terminer le direct' }).click();
  await fan.getByRole('heading', { name: 'Le concert est terminé' }).waitFor();
  assert.ok(answers.includes(200) && !answers.includes(401));
});

test('Upstream player: shown in a frame with the mark on top, gone when the access is blocked', opts, async () => {
  const other = await world(mediaConfig(5, { mtx: null, video: { mode: 'upstream', upstreamUrl: 'https://studio.upstream.so/embed/example' } }));
  try {
    const ctx = await browser.newContext(french);
    await ctx.route('https://studio.upstream.so/**', (r) => r.fulfill({ contentType: 'text/html', body: '<body style="background:#123">player</body>' }));
    const link = await grant(other.app, other.concertId, 'Una Upstream', '0790000005'), page = await enterLive(ctx, other.base, link);
    assert.equal(await page.locator('iframe').count(), 0);
    await other.organizer.call('POST', `/api/studio/concerts/${other.concertId}/start`, {});
    await page.frameLocator('.player iframe').getByText('player').waitFor();
    assert.match(await page.locator('.mark').innerText(), /079•••••05/);
    const { id } = (await other.organizer.call('GET', `/api/studio/concerts/${other.concertId}/accesses`)).json.accesses.find((a: any) => a.name === 'Una Upstream');
    await other.organizer.call('POST', `/api/studio/concerts/${other.concertId}/accesses/${id}/status`, { status: 'blocked' });
    await page.getByRole('heading', { name: 'Accès bloqué' }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('iframe').count(), 0);
  } finally { await other.dispose(); }
});
