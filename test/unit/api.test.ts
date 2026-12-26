import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { RateLimiter } from '../../server/security.ts';
import { concertInput, enter, grant, PASSWORD, Person, request, world, type World } from '../helpers.ts';

let w: World;
before(async () => { w = await world(); });
after(() => w.dispose());
const db = () => w.app.db;

describe('organizer sign-in', () => {
  test('passwords and session tokens are not stored in readable form', async () => {
    const u = (await db().get<{ password_hash: string }>("SELECT * FROM users WHERE email = 'org@test.local'"))!;
    assert.match(u.password_hash, /^scrypt\$/);
    assert.ok(!u.password_hash.includes(PASSWORD));
    const token = w.organizer.cookies.get('lion_session')!;
    assert.ok(token && !(await db().all<{ token_hash: string }>('SELECT * FROM sessions')).some((s) => s.token_hash === token));
  });
  test('wrong password and unknown email get the same answer; the 9th failure in 15 minutes is blocked', async () => {
    const a = await new Person(w.base).login('org@test.local', 'wrong');
    const b = await new Person(w.base).login('nobody@test.local', 'wrong');
    assert.equal(a.status, 401);
    assert.deepEqual(a.json, b.json);
    const from = (password: string) => new Person(w.base).call('POST', '/api/login', { email: 'org@test.local', password, door: Person.door }, { 'cf-connecting-ip': '203.0.113.9' });
    const codes = [];
    for (let i = 0; i < 9; i++) codes.push((await from('wrong')).status);
    assert.deepEqual(codes, [...Array(8).fill(401), 429]);
    assert.equal((await from(PASSWORD)).status, 429, 'also the right password has to wait');
  });
  test('signing out ends the session on the server', async () => {
    const p = new Person(w.base);
    await p.login('org@test.local');
    const stolen = p.cookies.get('lion_session')!;
    await p.call('POST', '/api/logout', {});
    p.cookies.set('lion_session', stolen);
    assert.equal((await p.call('GET', '/api/me')).json.user, null);
  });
  test('requests from another website are refused', async () => {
    const r = await w.organizer.call('POST', '/api/logout', {}, { origin: 'https://evil.example' });
    assert.equal(r.status, 403);
    const room = w.fan.room(w.concertId, false, 'https://evil.example');
    assert.equal(await room.refused, 403);
  });
});

describe('the gate', () => {
  test('drafts are invisible and take no requests', async () => {
    const d = await w.organizer.call('POST', '/api/studio/concerts', concertInput({ title: 'Secret', status: 'draft' }));
    const id = d.json.concert.id;
    assert.equal((await w.fan.call('GET', `/api/concerts/${id}`)).status, 404);
    assert.ok(!(await w.fan.call('GET', '/api/concerts')).text.includes('Secret'));
    assert.equal((await request(w.stranger, id)).status, 409);
  });
  test('an access for one concert does not open another', async () => {
    const id = (await w.organizer.call('POST', '/api/studio/concerts', concertInput({ title: 'Other' }))).json.concert.id;
    assert.equal((await w.fan.call('GET', `/api/concerts/${id}`)).json.concert.canWatch, false);
    assert.equal(await w.fan.room(id).refused, 403);
  });
  test('without an access every media and chat address is closed', async () => {
    const id = w.concertId;
    const urls: [string, string][] = [['POST', `/media/${id}/whep`], ['GET', `/media/${id}/hls/high/index.m3u8`], ['GET', `/media/${id}/replay/1`], ['GET', `/api/concerts/${id}/replay`], ['POST', `/api/concerts/${id}/chat`]];
    for (const [m, u] of urls) {
      const sdp = u.endsWith('whep') ? { 'content-type': 'application/sdp' } : undefined;
      const body = m === 'GET' ? undefined : sdp ? 'v=0' : { body: 'hi' };
      assert.equal((await w.stranger.call(m, u, body, sdp)).status, 403, `${m} ${u} without access`);
    }
    assert.equal(await w.stranger.room(id).refused, 403);
  });
  test('a fan gets the picture only while the show is live', async () => {
    const r = await w.fan.call('GET', `/media/${w.concertId}/hls/high/index.m3u8`);
    assert.equal(r.json.error.code, 'not_live');
  });
});

describe('roles', () => {
  test('fans and visitors cannot use any studio address', async () => {
    const id = w.concertId;
    const urls: [string, string][] = [['GET', '/concerts'], ['POST', '/concerts'], ['PUT', `/concerts/${id}`], ['DELETE', `/concerts/${id}`], ['POST', `/concerts/${id}/start`], ['POST', `/concerts/${id}/end`], ['POST', `/concerts/${id}/key`], ['POST', `/concerts/${id}/whip`], ['PUT', `/concerts/${id}/cover`], ['GET', `/concerts/${id}/stats`], ['GET', `/concerts/${id}/accesses`], ['GET', `/concerts/${id}/accesses.csv`], ['POST', `/concerts/${id}/accesses`], ['POST', `/concerts/${id}/accesses/1/status`], ['POST', `/concerts/${id}/accesses/1/new-link`], ['POST', `/concerts/${id}/back`], ['POST', `/concerts/${id}/postpone`], ['GET', `/concerts/${id}/signal`], ['POST', `/concerts/${id}/ban`], ['POST', `/concerts/${id}/mute`], ['PUT', `/concerts/${id}/pin`], ['PUT', `/concerts/${id}/chat`], ['DELETE', `/concerts/${id}/messages/1`], ['GET', '/info']];
    for (const [m, u] of urls) {
      assert.equal((await w.fan.call(m, `/api/studio${u}`, m === 'GET' ? undefined : {})).status, 401, `${m} ${u} as fan`);
      assert.equal((await new Person(w.base).call(m, `/api/studio${u}`, m === 'GET' ? undefined : {})).status, 401, `${m} ${u} signed out`);
    }
    assert.equal(await w.fan.room(id, true).refused, 403);
  });
  test('the stream key never appears in answers to fans', async () => {
    const key = (await w.organizer.call('GET', `/api/studio/concerts/${w.concertId}`)).json.concert.streamKey;
    assert.ok(key.startsWith('lsk_'));
    for (const u of ['/api/concerts', `/api/concerts/${w.concertId}`, `/api/concerts/${w.concertId}/room`]) assert.ok(!(await w.fan.call('GET', u)).text.includes(key));
  });
  test('the stream key works for that concert only, and a new key replaces it', async () => {
    const get = async () => (await w.organizer.call('GET', `/api/studio/concerts/${w.concertId}`)).json.concert.streamKey as string;
    const old = await get();
    const post = (key: string) => new Person(w.base).call('POST', `/whip/${w.concertId}`, 'not sdp', { 'content-type': 'application/sdp', authorization: `Bearer ${key}` });
    assert.equal((await post('lsk_wrong')).status, 401);
    assert.equal((await post(old)).status, 400, 'the right key gets as far as the SDP check');
    await w.organizer.call('POST', `/api/studio/concerts/${w.concertId}/key`, {});
    assert.notEqual(await get(), old);
    assert.equal((await post(old)).status, 401);
  });
  test('covers must really be pictures', async () => {
    const r = await w.organizer.call('PUT', `/api/studio/concerts/${w.concertId}/cover`, '<script>alert(1)</script>', { 'content-type': 'image/png' });
    assert.equal(r.status, 415);
  });
  test('status changes to live and ended only through the buttons', async () => {
    const r = await w.organizer.call('PUT', `/api/studio/concerts/${w.concertId}`, concertInput({ status: 'live' }));
    assert.equal(r.status, 409);
  });
});

describe('live room, chat and moderation', () => {
  const studio = (m: string, u: string, b?: object) => w.organizer.call(m, `/api/studio/concerts/${w.concertId}${u}`, b);
  const post = (p: Person, body: string) => p.call('POST', `/api/concerts/${w.concertId}/chat`, { body });
  /** Fans may write every two seconds. */
  const say = async (p: Person, body: string) => { let r = await post(p, body); while (r.status === 429 && !(await w.app.shows.get(w.concertId))!.slow_mode) { await new Promise((ok) => setTimeout(ok, r.json.error.retryAfterMs + 5)); r = await post(p, body); } return r; };

  test('chat reaches both sides; only the studio sees user ids', async () => {
    const f = w.fan.room(w.concertId), o = w.organizer.room(w.concertId, true);
    await Promise.all([f.until((m) => m.t === 'hello'), o.until((m) => m.t === 'hello')]);
    await say(w.fan, 'Hello <b>band</b>');
    const inStudio = await o.until((m) => m.t === 'chat'), atFan = await f.until((m) => m.t === 'chat');
    assert.equal(atFan.m.body, 'Hello <b>band</b>', 'stored as text; the page never renders it as HTML');
    assert.equal(atFan.m.uid, undefined);
    assert.equal(atFan.m.name, 'Fay F.', 'other fans see a short name');
    assert.equal(inStudio.m.name, 'Fay Fan');
    assert.equal(typeof inStudio.m.uid, 'number');
    await say(w.organizer, 'Welcome!');
    assert.equal((await f.until((m) => m.t === 'chat' && m.m.organizer)).m.body, 'Welcome!');
    f.close(); o.close();
  });
  test('empty, too long and control-character messages are refused', async () => {
    assert.equal((await say(w.fan, '   ')).status, 400);
    assert.equal((await say(w.fan, 'x'.repeat(301))).status, 400);
    assert.equal((await say(w.fan, 'a\u202eb')).status, 400);
  });
  test('delete and pin are sent to everyone', async () => {
    const f = w.fan.room(w.concertId);
    await f.until((m) => m.t === 'hello');
    const { id } = (await say(w.fan, 'pin me')).json;
    assert.equal((await studio('PUT', '/pin', { messageId: id })).status, 200);
    assert.equal((await f.until((m) => m.t === 'pin')).m.id, id);
    await studio('DELETE', `/messages/${id}`);
    await f.until((m) => m.t === 'chat_deleted' && m.ids.includes(id));
    assert.equal((await f.until((m) => m.t === 'pin' && m.m === null)).m, null);
    const again = w.fan.room(w.concertId);
    const hello = await again.until((m) => m.t === 'hello');
    assert.ok(!hello.chat.messages.some((m: { id: number }) => m.id === id));
    f.close(); again.close();
  });
  test('chat off, slow mode, mute and ban stop a fan but not the organizer', async () => {
    await studio('PUT', '/chat', { enabled: false, slow: 0 });
    assert.equal((await say(w.fan, 'hey')).json.error.code, 'chat_off');
    assert.equal((await say(w.organizer, 'short break')).status, 201);
    await studio('PUT', '/chat', { enabled: true, slow: 30 });
    const p = new Person(w.base);
    await enter(p, await grant(w.app, w.concertId, 'Chatty'));
    assert.equal((await say(p, 'one')).status, 201);
    assert.equal((await say(p, 'two')).status, 429);
    await studio('PUT', '/chat', { enabled: true, slow: 0 });
    const uid = (await db().get<{ id: number }>("SELECT id FROM users WHERE name = 'Chatty'"))!.id;
    await studio('POST', '/mute', { userId: uid, minutes: 10 });
    assert.equal((await say(p, 'three')).json.error.code, 'muted');
    await studio('POST', '/mute', { userId: uid, minutes: 0 });
    assert.equal((await say(p, 'four')).status, 201);
    await studio('POST', '/ban', { userId: uid, banned: true });
    assert.equal((await say(p, 'five')).json.error.code, 'banned');
    assert.equal((await db().get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE user_id = ? AND deleted_at IS NULL', uid))!.n, 0, 'a ban also removes their messages');
    await studio('POST', '/ban', { userId: uid, banned: false });
    assert.equal((await say(p, 'six')).status, 201);
    assert.equal((await studio('POST', '/ban', { userId: 1, banned: true })).status, 400, 'an organizer cannot be banned');
  });
  test('one message every two seconds', async () => {
    await say(w.fan, 'first');
    assert.equal((await post(w.fan, 'second')).status, 429);
  });
  test('start, reactions, viewers, statistics, CSV and end', async () => {
    const f = w.fan.room(w.concertId), o = w.organizer.room(w.concertId, true);
    const hello = await f.until((m) => m.t === 'hello');
    assert.match(hello.you.mark, /^078•••••01 +N° 0001$/, 'masked phone and order number for the mark on the picture');
    await o.until((m) => m.t === 'hello');
    f.send({ t: 'react', hearts: 3 });
    await studio('POST', '/start', {});
    assert.equal((await f.until((m) => m.t === 'state' && m.status === 'live')).status, 'live');
    f.send({ t: 'playing', on: true });
    f.send({ t: 'react', hearts: 40, claps: 2, flames: -5, stars: 9 });
    f.send({ t: 'react', hearts: 5 });
    const got = await o.until((m) => m.t === 'reactions');
    assert.deepEqual(got.totals, { hearts: 15, claps: 2, flames: 0 }, 'at most 15 of a kind, one batch every two seconds, nothing before the show');
    await new Promise((r) => setTimeout(r, 500));
    await w.app.hub.sample();
    const s = (await studio('GET', '/stats')).json;
    assert.equal(s.viewers, 1, 'the organizer is not counted');
    assert.equal(s.peak, 1);
    assert.deepEqual(s.reactions, { hearts: 15, claps: 2, flames: 0 });
    assert.equal(s.revenueCents, null, 'Sinc keeps the money');
    assert.equal(s.watched, 1);
    await db().run("UPDATE users SET name = '=HYPERLINK(1)' WHERE name = 'Fay Fan'");
    const csv = await studio('GET', '/accesses.csv');
    assert.match(csv.headers.get('content-type')!, /text\/csv/);
    assert.ok(csv.text.includes(`"'=HYPERLINK(1)","0780000001"`), 'formulas are made harmless');
    const other = await w.organizer.call('POST', '/api/studio/concerts', concertInput({ title: 'Second' }));
    assert.equal((await w.organizer.call('POST', `/api/studio/concerts/${other.json.concert.id}/start`, {})).json.error.code, 'other_live');
    await studio('POST', '/end', {});
    assert.equal((await f.until((m) => m.t === 'state' && m.status === 'ended')).status, 'ended');
    f.close(); o.close();
  });
});

test('the rate limiter opens again after its window', () => {
  const r = new RateLimiter(2, 1000);
  assert.equal(r.hit('a', 0), 0);
  assert.equal(r.hit('a', 100), 0);
  assert.equal(r.hit('a', 200), 800);
  assert.equal(r.hit('b', 200), 0);
  assert.equal(r.hit('a', 1001), 0);
});
