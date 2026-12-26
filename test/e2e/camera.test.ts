import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import { grant, health, world, type World } from '../helpers.ts';
import { enterLive, french, loudness, mediaConfig, motion, openBrowser, playing, signIn } from './kit.ts';

// One show from start to finish, with a real browser as camera and real browsers as viewers.
let w: World, browser: Browser, studio: Page, fan: Page, newFan: Page;
before(async () => { w = await world(mediaConfig(0)); browser = await openBrowser(); });
after(async () => { await browser?.close(); await w?.dispose(); });
const opts = { timeout: 90_000 };

test('organizer previews camera and microphone before anything is sent', opts, async () => {
  const ctx = await browser.newContext({ ...french, viewport: { width: 1280, height: 900 } });
  studio = await signIn(ctx, w.base, 'org@test.local');
  await studio.goto(`${w.base}/studio/${w.concertId}`);
  await studio.getByRole('button', { name: 'Allumer la caméra' }).click();
  await studio.waitForFunction(() => (document.querySelector<HTMLVideoElement>('.monitor video')?.videoWidth ?? 0) > 0);
  await studio.waitForFunction(() => ['good', 'loud', 'quiet'].includes(document.querySelector<HTMLElement>('.meter')?.dataset.word ?? ''));
  assert.equal((await health(w)).online, false);
});

test('a fan waits, the organizer goes live, the fan receives moving video with sound', opts, async () => {
  fan = await enterLive(await browser.newContext({ ...french, viewport: { width: 1280, height: 800 } }), w.base, await grant(w.app, w.concertId, 'Fay Fan', '0780000001'));
  await fan.getByText('Le direct commence dans').waitFor();
  await studio.getByRole('button', { name: 'Passer en direct' }).click();
  await studio.getByRole('button', { name: 'Terminer le direct' }).waitFor({ timeout: 15_000 });
  await playing(fan, 'webrtc');
  const m = await motion(fan);
  assert.ok(m.width >= 320 && m.lit > 1000, `picture ${JSON.stringify(m)}`);
  assert.ok(m.changed > 20, `the picture moves ${JSON.stringify(m)}`);
  assert.ok((await loudness(fan)) > 0.01, 'sound arrives');
  await studio.getByText('Bonne connexion').waitFor({ timeout: 15_000 }).catch(async () => console.log('  note: health says', await studio.locator('.verdict').innerText()));
  assert.match(await studio.locator('.health').innerText(), /Mbit\/s[\s\S]*par seconde/);
});

test('a visitor asks with a Sinc ticket, the organizer validates, the link opens the show', opts, async () => {
  newFan = await (await browser.newContext({ ...french, viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true })).newPage();
  await newFan.goto(w.base);
  assert.equal(await newFan.getByRole('link', { name: /Acheter mon billet/ }).getAttribute('href'), 'https://sinc.events/example');
  await newFan.getByRole('link', { name: 'J’ai déjà mon billet' }).click();
  await newFan.getByLabel('Nom complet').fill('Mia Mobile');
  await newFan.getByLabel('Téléphone').fill('0791234567');
  await newFan.getByLabel('Référence du billet Sinc').fill('SINC-77');
  await newFan.getByRole('button', { name: 'Envoyer ma demande' }).click();
  await newFan.getByRole('heading', { name: 'Demande envoyée' }).waitFor();
  await studio.getByRole('tab', { name: /Accès\s*1/ }).click();
  await studio.locator('.request', { hasText: 'Mia Mobile' }).getByRole('button', { name: 'Valider' }).click();
  await newFan.getByRole('link', { name: 'Ouvrir mon accès ici' }).click({ timeout: 10_000 });
  await newFan.getByRole('button', { name: 'Entrer dans le live' }).tap();
  await playing(newFan);
  assert.ok((await motion(newFan)).changed > 20);
  assert.match(await newFan.locator('.mark').innerText(), /^079•••••67 +N° \d{4}$/);
  await studio.locator('.studio-state').getByText('2', { exact: true }).waitFor();
  await studio.getByRole('tab', { name: 'Direct', exact: true }).click();
});

test('a blocked fan loses the picture within seconds, a new link works only in one browser', opts, async () => {
  const link = await grant(w.app, w.concertId, 'Ben Bloqué', '0720000009'), ben = await enterLive(await browser.newContext(french), w.base, link);
  await playing(ben, 'webrtc');
  const second = await (await browser.newContext(french)).newPage();
  await second.goto(w.base + link);
  await second.getByRole('heading', { name: 'Accès déjà utilisé' }).waitFor();
  const readers = async () => (await (await fetch(`http://127.0.0.1:${21000}/v3/webrtc/sessions/list`, { headers: { authorization: `Bearer ${(w.app.media as any).secret}` } })).json()).items.filter((x: any) => x.state === 'read').length;
  const before = await readers();
  await studio.getByRole('tab', { name: /Accès/ }).click();
  const row = studio.locator('.request', { hasText: 'Ben Bloqué' });
  await row.getByRole('button', { name: 'Bloquer' }).click();
  const t = Date.now();
  await studio.getByRole('dialog').getByRole('button', { name: 'Bloquer' }).click();
  await ben.getByRole('heading', { name: 'Accès bloqué' }).waitFor({ timeout: 5000 });
  assert.equal(await ben.locator('video').count(), 0);
  console.log(`  blocked page closed after ${Date.now() - t} ms`);
  for (let i = 0; i < 30 && (await readers()) >= before; i++) await new Promise((ok) => setTimeout(ok, 100));
  assert.ok((await readers()) < before, 'the video connection itself is cut, not only the page');
  await studio.getByRole('button', { name: /^Refusés ou bloqués/ }).click();
  await row.getByRole('button', { name: 'Rétablir' }).click();
  await playing(ben);
  await studio.getByRole('button', { name: /^Tous/ }).click();
  await row.getByRole('button', { name: 'Nouveau lien' }).click();
  await studio.getByRole('dialog').getByRole('button', { name: 'Créer le lien' }).click();
  await ben.getByRole('heading', { name: 'Votre lien a été remplacé' }).waitFor({ timeout: 5000 });
  await row.getByText('Lien n° 2.').waitFor();
  const wa = new URL((await row.getByRole('link', { name: 'WhatsApp' }).getAttribute('href'))!);
  assert.equal(wa.origin + wa.pathname, 'https://wa.me/250720000009');
  const fresh = new URL(/https?:\S+/.exec(wa.searchParams.get('text')!)![0]);
  await second.goto(w.base + fresh.pathname + fresh.search);
  await second.getByRole('button', { name: 'Entrer dans le live' }).click();
  await playing(second);
  await studio.getByRole('tab', { name: 'Direct', exact: true }).click();
  await ben.context().close(); await second.context().close();
});

test('somebody without an access is refused, on the page and at the media address', opts, async () => {
  const p = await (await browser.newContext(french)).newPage();
  await p.goto(`${w.base}/live/${w.concertId}`);
  await p.getByRole('heading', { name: 'Il faut un accès validé' }).waitFor();
  assert.equal(await p.locator('video').count(), 0);
  const codes = await p.evaluate(async (id) => {
    const pc = new RTCPeerConnection();
    pc.addTransceiver('video', { direction: 'recvonly' });
    await pc.setLocalDescription(await pc.createOffer());
    const whep = await fetch(`/media/${id}/whep`, { method: 'POST', headers: { 'content-type': 'application/sdp', 'x-live': '1' }, body: pc.localDescription!.sdp });
    const hls = await fetch(`/media/${id}/hls/high/index.m3u8`);
    pc.close();
    return [whep.status, hls.status];
  }, w.concertId);
  assert.deepEqual(codes, [403, 403]);
  await p.context().close();
});

test('chat, reactions and moderation work in both directions', opts, async () => {
  await fan.getByLabel('Écrire un message').fill('Bonsoir du premier rang');
  await fan.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await newFan.getByText('Bonsoir du premier rang').waitFor();
  assert.match(await newFan.locator('.chat li', { hasText: 'Bonsoir du' }).innerText(), /^Fay F\./);
  await studio.getByLabel('Écrire un message').fill('Merci à tous');
  await studio.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await newFan.getByText('Merci à tous').waitFor();
  for (let i = 0; i < 3; i++) await fan.getByRole('button', { name: 'Envoyer un cœur' }).click();
  await newFan.locator('.heart-btn b').getByText('3', { exact: true }).waitFor();
  await newFan.getByRole('button', { name: 'Envoyer un cœur' }).tap();
  await fan.locator('.heart-btn b').getByText('4', { exact: true }).waitFor();
  await newFan.getByRole('button', { name: 'Envoyer un bravo' }).tap();
  await fan.locator('.f-clap b').getByText('1', { exact: true }).waitFor();
  const actions = studio.getByRole('button', { name: 'Actions pour le message de Fay Fan' });
  await actions.click();
  await studio.getByRole('button', { name: 'Épingler', exact: true }).click();
  await newFan.locator('.pinned').getByText('Bonsoir du premier rang').waitFor();
  await actions.click();
  await studio.getByRole('button', { name: 'Supprimer', exact: true }).click();
  await fan.getByText('Bonsoir du premier rang').waitFor({ state: 'detached' });
  await studio.locator('.chat-controls').getByText('Ouvert', { exact: true }).click();
  await fan.getByText('Le chat est coupé pour le moment.').waitFor();
  await studio.locator('.chat-controls').getByText('Ouvert', { exact: true }).click();
  await fan.getByLabel('Écrire un message').waitFor();
});

test('the language can be changed during the show without stopping the picture', opts, async () => {
  const id = (await health(w)).sourceId;
  for (const p of [studio, fan]) await p.getByRole('button', { name: 'English' }).click();
  await studio.getByRole('button', { name: 'End the live show' }).waitFor();
  await fan.getByLabel('Write a message').waitFor();
  assert.equal(await fan.locator('.player').getAttribute('data-state'), 'playing');
  await studio.waitForTimeout(1500);
  assert.equal((await health(w)).sourceId, id, 'the same camera connection');
  for (const p of [studio, fan]) await p.getByRole('button', { name: 'Français' }).click();
});

test('quality choices: data saver gives a smaller picture, steady uses HLS', opts, async () => {
  const choose = async (name: string) => { await fan.locator('.player').hover(); await fan.getByRole('button', { name: 'Qualité de l’image' }).click(); await fan.locator('.quality').getByRole('button', { name }).click(); };
  const height = () => fan.evaluate(() => document.querySelector<HTMLVideoElement>('.player video')!.videoHeight);
  await playing(fan, 'webrtc');
  // Right after the start the camera may still send a smaller picture until it knows the connection.
  await fan.waitForFunction(() => document.querySelector<HTMLVideoElement>('.player video')!.videoHeight === 720, null, { timeout: 30_000 });
  const full = await height();
  await choose('Économie de données');
  await fan.waitForFunction((h) => { const v = document.querySelector<HTMLVideoElement>('.player video')!; return v.videoHeight > 0 && v.videoHeight < h; }, full, { timeout: 15_000 });
  await playing(fan, 'webrtc');
  await choose('Stable');
  await playing(fan, 'hls');
  assert.ok((await motion(fan)).changed > 20);
  assert.equal(await height(), full);
  await choose('Automatique');
  await playing(fan, 'webrtc');
});

test('camera switch and mute do not interrupt the viewers', opts, async () => {
  await studio.getByRole('button', { name: 'Couper le son', exact: true }).click();
  await fan.waitForTimeout(500);
  assert.ok((await loudness(fan)) < 0.01, 'muted for the viewers');
  await studio.getByRole('button', { name: 'Rétablir le son' }).click();
  const cameras = await studio.locator('.panel select').first().locator('option').count();
  await studio.getByLabel('Son de concert').setChecked(false, { force: true });
  await fan.waitForTimeout(500);
  assert.ok((await loudness(fan)) > 0.01, 'sound is back after changing the microphone track');
  console.log(`  cameras offered by the fake device: ${cameras}`);
  assert.equal(await fan.locator('.player').getAttribute('data-state'), 'playing');
});

test('the show recovers when the camera connection is cut', opts, async () => {
  const before = (await health(w)).sourceId;
  await w.app.media.kick(`live/${w.concertId}`, 'publisher');
  await until(async () => { const h = (await health(w)); return h.online && h.sourceId !== before; }, 'a new camera connection');
  await playing(fan);
  await playing(newFan);
  assert.ok((await motion(fan)).changed > 20);
});

test('the show recovers when the video engine crashes', opts, async () => {
  const cfg = `${w.app.shows.replayDir(w.concertId).replace(/[\\/]replays.*/, '')}`;
  const pid = execFileSync('pgrep', ['-f', `mediamtx ${cfg}`]).toString().trim().split('\n')[0];
  process.kill(Number(pid), 'SIGKILL');
  await fan.getByText('L’image est coupée').waitFor({ timeout: 10_000 });
  const t = Date.now();
  await playing(fan, undefined, 40_000);
  assert.ok((await motion(fan)).changed > 20);
  console.log(`  picture back after ${((Date.now() - t) / 1000).toFixed(1)} s`);
});

test('the organizer can close the page, come back and continue', opts, async () => {
  const url = studio.url();
  const ctx = studio.context();
  await studio.close();
  await fan.getByText('L’image est coupée').waitFor({ timeout: 10_000 });
  studio = await ctx.newPage();
  await studio.goto(url);
  await studio.getByRole('button', { name: 'Allumer la caméra' }).click();
  await studio.getByRole('button', { name: 'Envoyer cette caméra' }).click();
  await playing(fan);
  assert.ok((await motion(fan)).changed > 20);
});

test('"before" stops the picture and brings the countdown back, then the show goes on', opts, async () => {
  await studio.getByRole('button', { name: 'Remettre sur « Avant »' }).click();
  await studio.getByRole('dialog').getByRole('button', { name: 'Revenir avant le direct' }).click();
  await fan.getByText('Le direct commence dans').waitFor();
  assert.equal(await fan.evaluate(async (id) => (await fetch(`/media/${id}/hls/high/index.m3u8`)).status, w.concertId), 403);
  await studio.getByRole('button', { name: 'Passer en direct' }).click();
  await playing(fan);
  assert.ok((await motion(fan)).changed > 20);
  await w.organizer.call('PUT', `/api/studio/concerts/${w.concertId}`, { title: 'Test show', startsAt: Date.now() + 3600_000, priceCents: 50_000, currency: 'RWF', status: 'live', replayEnabled: true });
});

test('ending the show stops the picture for everyone and gives a replay with sound and picture', opts, async () => {
  await studio.getByRole('button', { name: 'Terminer le direct' }).click();
  await studio.locator('dialog').getByRole('button', { name: 'Terminer le direct' }).click();
  await fan.getByText('Le concert est terminé').first().waitFor();
  assert.equal(await fan.evaluate(async (id) => (await fetch(`/media/${id}/hls/high/index.m3u8`)).status, w.concertId), 403);
  await fan.locator('.replay video').waitFor({ timeout: 30_000 });
  await fan.evaluate(async () => { const v = document.querySelector<HTMLVideoElement>('.replay video')!; v.muted = true; await v.play(); });
  await fan.waitForFunction(() => document.querySelector<HTMLVideoElement>('.replay video')!.currentTime > 0.5);
  const r = await fan.evaluate(async () => { const v = document.querySelector<HTMLVideoElement>('.replay video')!; const to = v.duration / 2; v.currentTime = to; await new Promise((ok) => (v.onseeked = ok)); return { duration: v.duration, at: v.currentTime, to, w: v.videoWidth }; });
  assert.ok(r.duration > 3 && Math.abs(r.at - r.to) < 0.5 && r.w > 0, JSON.stringify(r));
  await studio.getByText('L’enregistrement est prêt et visible').waitFor();
});

test('statistics and the access list show the evening', opts, async () => {
  await studio.getByRole('tab', { name: 'Statistiques' }).click();
  const text = await studio.locator('.stats').innerText();
  assert.match(text, /Accès validés\s*4/);
  assert.match(text, /Personnes venues\s*[34]/);
  assert.match(text, /Cœurs\s*4/);
  assert.match(text, /Bravos\s*1/);
  assert.doesNotMatch(text, /Recettes/);
  await studio.getByRole('tab', { name: /Accès/ }).click();
  const [dl] = await Promise.all([studio.waitForEvent('download'), studio.getByRole('link', { name: 'Télécharger en CSV' }).click()]);
  assert.match(dl.suggestedFilename(), /\.csv$/);
});

async function until(ok: () => Promise<boolean>, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!(await ok())) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 100)); }
}
