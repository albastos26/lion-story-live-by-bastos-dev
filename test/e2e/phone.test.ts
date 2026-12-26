import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { devices, type Browser } from 'playwright-core';
import { lanAddresses } from '../../server/config.ts';
import { grant, world, type World } from '../helpers.ts';
import { enterLive, mediaConfig, motion, openBrowser, playing, signIn } from './kit.ts';

// The phone path: another device opens the HTTPS address of this computer. Chromium imitates the phones here.
const ip = lanAddresses()[0], cfg = mediaConfig(2, { httpsPort: 21047 });
const skip = ip ? false : 'this computer has no network address';
const opts = { timeout: 90_000, skip };
const base = `https://${ip}:21047`;
let w: World, browser: Browser;
before(async () => { if (!skip) { w = await world(cfg); // The address is this computer itself, so a company proxy must not be asked.
  browser = await openBrowser(['--no-proxy-server']); } });
after(async () => { await browser?.close(); await w?.dispose(); });

test('the certificate is valid for the Wi-Fi address once its authority is trusted', opts, async () => {
  const ca = fs.readFileSync(path.join(cfg.dataDir, 'tls', 'ca.crt'));
  const get = (over: https.RequestOptions, url = '/') => new Promise<{ status: number; body: string }>((ok, bad) => https.get(base + url, { agent: false, ...over }, (r) => { let body = ''; r.on('data', (d) => (body += d)).on('end', () => ok({ status: r.statusCode!, body })); }).on('error', bad));
  assert.equal((await get({ ca })).status, 200);
  await assert.rejects(get({}), /certificate/i);
  assert.equal((await get({ ca }, '/lion-story-ca.crt')).body.replace(/\s/g, ''), ca.toString().replace(/\s/g, ''));
  assert.equal((await get({ ca }, '/ca.key')).body.includes('PRIVATE KEY'), false);
});

test('a phone goes live over HTTPS and another phone watches, both in English', opts, async () => {
  const phone = await browser.newContext({ ...devices['Pixel 7'], ignoreHTTPSErrors: true, locale: 'en-GB' });
  const studio = await signIn(phone, base, 'org@test.local');
  assert.equal((await phone.cookies()).find((c) => c.name === 'lion_session')?.secure, true);
  await studio.goto(`${base}/studio/${w.concertId}`);
  assert.equal(await studio.evaluate(() => isSecureContext), true);
  await studio.getByRole('button', { name: 'Turn on the camera' }).tap();
  await studio.getByRole('button', { name: 'Go live' }).tap();
  await studio.getByRole('button', { name: 'End the live show' }).waitFor({ timeout: 15_000 });

  const fan = await enterLive(await browser.newContext({ ...devices['iPhone 15'], ignoreHTTPSErrors: true, locale: 'en-GB' }), base, await grant(w.app, w.concertId, 'Fay Fan'));
  await playing(fan);
  assert.ok((await motion(fan)).changed > 20);
  for (const p of [studio, fan]) assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out of the phone screen');
});
