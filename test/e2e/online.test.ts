import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import { grant, world, type World } from '../helpers.ts';
import { enterLive, french, loudness, mediaConfig, motion, openBrowser, playing, signIn } from './kit.ts';
import { realtimeService } from './service.ts';

// The way the site runs online: no video engine here, three cameras on one PC, everything through the outside service.
let w: World, browser: Browser, cams: Browser, svc: Awaited<ReturnType<typeof realtimeService>>, studio: Page, fan: Page;
const opts = { timeout: 90_000 };
const until = async (what: string, test: () => Promise<boolean>, ms = 15_000) => { const end = Date.now() + ms; while (!(await test())) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 100)); } };
before(async () => {
  browser = await openBrowser();
  cams = await openBrowser(['--use-fake-device-for-media-stream=device-count=3']);
  svc = await realtimeService(browser);
  w = await world(mediaConfig(Number(process.env.SLOT ?? 8), { mtx: null, video: { mode: 'realtime', realtime: svc.keys } }));
});
after(async () => { await cams?.close(); await w?.dispose(); await browser?.close(); svc?.stop(); });

test('fans never see a way to the Studio; the hidden address opens it', opts, async () => {
  const p = await (await browser.newContext(french)).newPage();
  await p.goto(w.base);
  await p.getByRole('heading', { name: 'Test show' }).waitFor();
  assert.doesNotMatch(await p.content(), /studio|organisateur|regie-/i);
  for (const path of ['/studio', `/studio/${w.concertId}`, '/connexion', '/admin', '/regie-000000000000']) {
    await p.goto(w.base + path);
    await p.getByRole('heading', { name: 'Cette page n’existe pas' }).waitFor();
  }
  await p.context().close();
  studio = await signIn(await cams.newContext({ ...french, viewport: { width: 1280, height: 900 } }), w.base, 'org@test.local');
});

test('the camera goes live through the service and a fan receives picture and sound', opts, async () => {
  fan = await enterLive(await browser.newContext(french), w.base, await grant(w.app, w.concertId, 'Fay Fan', '0780000001'));
  await studio.goto(`${w.base}/studio/${w.concertId}`);
  await studio.getByRole('button', { name: 'Allumer la caméra' }).click();
  await studio.getByRole('button', { name: 'Passer en direct' }).click();
  await playing(fan, 'webrtc', 25_000);
  const m = await motion(fan);
  assert.ok(m.changed > 20, JSON.stringify(m));
  assert.ok((await loudness(fan)) > 0.01, 'sound arrives');
  await studio.locator('.health').getByText('Bonne connexion').waitFor({ timeout: 15_000 });
  const asked = svc.log.find((l) => l.body?.tracks?.[0]?.location === 'remote')!.body.tracks[0];
  assert.deepEqual(asked.simulcast, { preferredRid: 'f', priorityOrdering: 'asciibetical', ridNotAvailable: 'asciibetical' });
  assert.match(svc.log.find((l) => l.body?.sessionDescription?.type === 'offer')!.body.sessionDescription.sdp, /a=simulcast:send f;q/, 'two sizes are offered');
  const seen = await (await fan.evaluateHandle(async (id) => (await fetch(`/api/concerts/${id}/room`)).text(), w.concertId)).jsonValue();
  assert.ok(!seen.includes((await w.app.shows.get(w.concertId))!.cam_session!), 'the camera’s full session name stays on the server');
});

test('three cameras stay open, and a cut reaches the fan without a gap', opts, async () => {
  await studio.getByRole('button', { name: 'Régie multi-caméras' }).click();
  await until('three tiles', async () => (await studio.locator('.tile').count()) === 3);
  const session = (await w.app.shows.get(w.concertId))!.cam_session;
  // The browser's second fake camera shows a preview but sends nothing, like a faulty capture card.
  await studio.keyboard.press('2');
  await studio.getByText('n’envoie pas d’image. Retour à la précédente.').waitFor();
  await until('back on camera 1', async () => (await studio.locator('.tile[aria-pressed="true"] b').innerText()) === '1');
  await studio.keyboard.press('3');
  await until('the cut', async () => (await studio.locator('.tile[aria-pressed="true"] b').innerText()) === '3');
  assert.ok((await motion(fan)).changed > 20);
  assert.equal(await fan.locator('.player').getAttribute('data-state'), 'playing');
  assert.equal((await w.app.shows.get(w.concertId))!.cam_session, session, 'the same connection carries the other camera');
  await studio.getByRole('button', { name: 'Fermer la régie' }).click();
  assert.ok((await motion(fan)).changed > 20, 'the camera on air stays on when the desk closes');
});

test('no access: no picture; blocked: the service itself cuts the connection', opts, async () => {
  assert.equal((await w.stranger.call('POST', `/media/${w.concertId}/watch`, {})).status, 403);
  const ben = await enterLive(await browser.newContext(french), w.base, await grant(w.app, w.concertId, 'Ben Bloqué', '0720000009'));
  await playing(ben);
  const { id } = (await w.organizer.call('GET', `/api/studio/concerts/${w.concertId}/accesses`)).json.accesses.find((a: any) => a.name === 'Ben Bloqué');
  const n = svc.log.length;
  await w.organizer.call('POST', `/api/studio/concerts/${w.concertId}/accesses/${id}/status`, { status: 'blocked' });
  await ben.getByRole('heading', { name: 'Accès bloqué' }).waitFor({ timeout: 6000 });
  const cut = svc.log.slice(n).find((l) => l.path.endsWith('/tracks/close'));
  assert.equal(cut?.body.force, true);
  await ben.context().close();
  assert.ok((await motion(fan)).changed > 20, 'others keep watching');
});

test('a lost camera connection comes back by itself', opts, async () => {
  const old = (await w.app.shows.get(w.concertId))!.cam_session!;
  await svc.kill(old);
  await until('a new camera connection', async () => { const s = (await w.app.shows.get(w.concertId))!.cam_session; return !!s && s !== old; }, 40_000);
  const n = svc.log.length;
  await until('the picture moves again', async () => (await fan.locator('.player').getAttribute('data-state')) === 'playing' && (await motion(fan)).changed > 20, 30_000).catch(async (e) => { console.log(await fan.locator('.player').getAttribute('data-state'), await motion(fan), await studio.locator('.notice, .verdict').allInnerTexts(), svc.log.slice(n).map((l) => `${l.method} ${l.path}`)); throw e; });
});

test('ending cuts the camera on the service and closes the room', opts, async () => {
  await studio.getByRole('button', { name: 'Terminer le direct' }).click();
  await studio.getByRole('dialog').getByRole('button', { name: 'Terminer le direct' }).click();
  await fan.getByRole('heading', { name: 'Le concert est terminé' }).waitFor();
  assert.equal((await fan.evaluate(async (id) => (await fetch(`/media/${id}/watch`, { method: 'POST', headers: { 'x-live': '1', 'content-type': 'application/json' }, body: '{}' })).status, w.concertId)), 403);
  assert.equal((await w.app.shows.get(w.concertId))!.cam_session, null);
});
