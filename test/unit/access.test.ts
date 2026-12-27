import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { cleanPhone, maskPhone, shortName } from '../../server/access.ts';
import { Paypack, sinc } from '../../server/tickets.ts';
import { cloudflareToken, Video } from '../../server/video.ts';
import { enter, grant, Person, request, splitLink, testConfig, world, type World } from '../helpers.ts';

const studio = (w: World, m: string, u: string, b?: object) => w.organizer.call(m, `/api/studio/concerts/${w.concertId}${u}`, b);
const canWatch = async (w: World, p: Person) => (await p.call('GET', `/api/concerts/${w.concertId}`)).json.concert;

describe('Sinc: request, validation, link, one device', () => {
  let w: World;
  before(async () => { w = await world(); });
  after(() => w.dispose());

  test('a request waits, gives no link, and is visible only in the same browser', async () => {
    const p = new Person(w.base), r = await request(p, w.concertId);
    assert.equal(r.status, 201);
    assert.match(r.json.code, /^[0-9a-f]{32}$/);
    assert.match(r.setCookie, /HttpOnly/i); assert.match(r.setCookie, /SameSite=Lax/i); assert.match(r.setCookie, /Max-Age=604800/);
    const mine = await p.call('GET', `/api/requests/${r.json.code}`);
    assert.equal(mine.json.status, 'waiting');
    assert.equal(mine.json.link, null);
    assert.equal((await new Person(w.base).call('GET', `/api/requests/${r.json.code}`)).status, 403);
    assert.equal((await canWatch(w, p)).canWatch, false);
    assert.equal((await canWatch(w, p)).request, r.json.code);
    assert.equal((await request(p, w.concertId)).json.code, r.json.code, 'sending the same form twice does not make a second request');
  });

  test('the whole way: validate, open the link, enter, and only one browser gets in', async () => {
    const p = new Person(w.base), { code } = (await request(p, w.concertId, { phone: '+250 788 111 222', ticket: 'WAY-1' })).json;
    const row = (await studio(w, 'GET', '/accesses')).json.accesses.find((a: any) => a.ticket === 'WAY-1');
    assert.equal(row.phone, '0788111222');
    assert.equal(row.link, null, 'no link before validation');
    assert.equal((await studio(w, 'POST', `/accesses/${row.id}/status`, { status: 'paid' })).status, 200);
    const { link } = (await p.call('GET', `/api/requests/${code}`)).json;
    const { k } = splitLink(link);
    // A preview by WhatsApp only looks at the link.
    const preview = new Person(w.base);
    assert.equal((await preview.call('GET', `/api/access/${code}?k=${k}`)).json.state, 'ready');
    assert.equal((await canWatch(w, preview)).canWatch, false);
    const [a, b] = [new Person(w.base), new Person(w.base)];
    const both = await Promise.all([enter(a, link), enter(b, link)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'two devices at the same moment: only one succeeds');
    const [inside, outside] = both[0].status === 200 ? [a, b] : [b, a];
    assert.equal((await canWatch(w, inside)).canWatch, true);
    assert.equal((await canWatch(w, outside)).canWatch, false);
    assert.equal((await enter(inside, link)).status, 200, 'the same browser may come back');
    const stored = (await w.app.accesses.byCode(code))!;
    assert.ok(![...inside.cookies.values()].includes(stored.device_hash!), 'only a fingerprint of the device is stored');
  });

  test('a wrong or changed link is refused', async () => {
    const link = await grant(w.app, w.concertId, 'Lina Link'), { code, k } = splitLink(link);
    for (const bad of ['', 'x', k.replace(/.$/, k.endsWith('0') ? '1' : '0')]) assert.equal((await new Person(w.base).call('POST', `/api/access/${code}/enter`, { k: bad })).status, 403);
    assert.equal((await new Person(w.base).call('POST', `/api/access/${'0'.repeat(32)}/enter`, { k })).status, 403);
  });

  test('a new link turns off the old link and the old device, and closes their room', async () => {
    const old = await grant(w.app, w.concertId, 'Nora New'), p = new Person(w.base), { code } = splitLink(old);
    await enter(p, old);
    const room = p.room(w.concertId);
    await room.until((m) => m.t === 'hello');
    const closed = new Promise<number>((ok) => room.ws.on('close', ok));
    const { id } = (await w.app.accesses.byCode(code))!;
    assert.equal((await studio(w, 'POST', `/accesses/${id}/new-link`, {})).status, 200);
    assert.equal(await closed, 4403);
    assert.equal((await canWatch(w, p)).access, 'replaced');
    assert.equal((await enter(p, old)).status, 403);
    const fresh = w.app.accesses.linkPath((await w.app.accesses.byId(id))!), phone = new Person(w.base);
    assert.notEqual(fresh, old);
    assert.equal((await enter(phone, fresh)).status, 200);
    assert.equal((await canWatch(w, phone)).canWatch, true);
  });

  test('blocking closes the room at once, restoring opens the same device again', async () => {
    const link = await grant(w.app, w.concertId, 'Bob Blocked'), p = new Person(w.base), { id } = (await w.app.accesses.byCode(splitLink(link).code))!;
    await enter(p, link);
    const room = p.room(w.concertId);
    await room.until((m) => m.t === 'hello');
    const closed = new Promise<number>((ok) => room.ws.on('close', ok));
    await studio(w, 'POST', `/accesses/${id}/status`, { status: 'blocked' });
    assert.equal(await closed, 4403);
    assert.equal((await canWatch(w, p)).access, 'blocked');
    assert.equal((await p.call('GET', `/media/${w.concertId}/hls/high/index.m3u8`)).status, 403);
    assert.equal(await p.room(w.concertId).refused, 403);
    await studio(w, 'POST', `/accesses/${id}/status`, { status: 'paid' });
    assert.equal((await canWatch(w, p)).canWatch, true);
  });

  test('only the allowed changes of status are possible', async () => {
    const make = async (status: any) => (await w.app.accesses.create((await w.app.shows.get(w.concertId))!, { name: 'Sam Status', phone: '0781112223', ticket: '', ip: '', status })).id;
    const go = async (id: number, status: string) => (await studio(w, 'POST', `/accesses/${id}/status`, { status })).status;
    assert.equal(await go(await make('waiting'), 'blocked'), 409);
    assert.equal(await go(await make('paid'), 'failed'), 409);
    assert.equal(await go(await make('blocked'), 'failed'), 409);
    const id = await make('waiting');
    assert.equal(await go(id, 'failed'), 200);
    assert.equal(await go(id, 'paid'), 200, 'validate anyway');
  });

  test('the same ticket presented twice is flagged', async () => {
    for (const [name, ticket] of [['Kim One', 'dup-9'], ['Kim Two', ' DUP 9 ']]) await request(new Person(w.base), w.concertId, { name, ticket, phone: name.endsWith('One') ? '0791000001' : '0791000002' });
    const two = (await studio(w, 'GET', '/accesses')).json.accesses.filter((a: any) => a.name.startsWith('Kim'));
    assert.deepEqual(two.map((a: any) => a.sameTicket), [1, 1]);
  });

  test('a list creates valid accesses and reports bad lines', async () => {
    const lines = 'nom, téléphone, billet\nAda Liste, 0781000001, L-1\nBen Liste; +257 61 000 002; L-2\nCara Liste, 12345, L-3\nAda Liste, 0781000001, L-1';
    const r = await studio(w, 'POST', '/accesses', { lines });
    assert.equal(r.json.created, 2);
    assert.deepEqual(r.json.errors.map((e: any) => e.line), [4, 5]);
    const ada = (await studio(w, 'GET', '/accesses')).json.accesses.find((a: any) => a.ticket === 'L-1');
    assert.equal(ada.status, 'paid');
    assert.equal((await enter(new Person(w.base), ada.link)).status, 200);
    assert.equal((await studio(w, 'POST', '/accesses', { lines: 'A B, 0781000001, X\n'.repeat(501) })).status, 400);
  });

  test('the organizer’s browser cannot use up a personal link', async () => {
    const link = await grant(w.app, w.concertId, 'Olaf Other');
    assert.equal((await enter(w.organizer, link)).json.error.code, 'organizer');
    assert.equal((await enter(new Person(w.base), link)).status, 200);
  });

  test('wrong input is refused in the language of the browser', async () => {
    const ask = (over: object, lang = 'fr') => new Person(w.base).call('POST', `/api/concerts/${w.concertId}/requests`, { name: 'Aline', phone: '0781234567', ticket: 'A-1', ...over }, { 'accept-language': lang });
    for (const [over, field] of [[{ name: 'x'.repeat(101) }, 'name'], [{ name: '' }, 'name'], [{ phone: '0751234567' }, 'phone'], [{ ticket: 'x'.repeat(61) }, 'ticket'], [{ ticket: '' }, 'ticket']] as const) {
      const r = await ask(over);
      assert.equal(r.status, 400); assert.equal(r.json.error.field, field);
    }
    assert.match((await ask({ name: '' })).json.error.message, /Entrez votre nom/);
    assert.match((await ask({ name: '' }, 'en-GB,en;q=0.9')).json.error.message, /Enter your name/);
  });

  test('five requests per phone in ten minutes', async () => {
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await request(new Person(w.base), w.concertId, { phone: '0729999999', ticket: `R-${i}` })).status);
    assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
  });

  test('changes need the X-Live header, and pages cannot be framed or stored', async () => {
    const p = new Person(w.base);
    assert.equal((await p.call('POST', `/api/concerts/${w.concertId}/requests`, {}, { 'x-live': '' })).status, 403);
    const page = await p.call('GET', '/');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('referrer-policy'), 'strict-origin');
  });

  test('ended closes requests, chat and picture; "before" opens again', async () => {
    await studio(w, 'POST', '/start', {});
    await studio(w, 'POST', '/end', {});
    assert.equal((await request(new Person(w.base), w.concertId, { phone: '0780000099' })).json.error.code, 'closed');
    assert.equal((await w.fan.call('POST', `/api/concerts/${w.concertId}/chat`, { body: 'hey' })).json.error.code, 'chat_closed');
    assert.equal((await w.fan.call('GET', `/media/${w.concertId}/hls/high/index.m3u8`)).json.error.code, 'not_live');
    await w.app.shows.settle();
    assert.equal((await studio(w, 'POST', '/back', {})).json.concert.status, 'scheduled');
    const before = (await w.app.shows.get(w.concertId))!.starts_at;
    await studio(w, 'POST', '/postpone', {});
    assert.equal((await w.app.shows.get(w.concertId))!.starts_at - before, 15 * 60_000);
    assert.equal((await request(new Person(w.base), w.concertId, { phone: '0780000099' })).status, 201);
  });
});

test('a concert whose date is long gone is over for the public, until it gets a new date', async () => {
  const w = await world(), p = new Person(w.base), seen = async () => (await p.call('GET', '/api/concerts')).json.concerts[0].status;
  const date = (hours: number) => w.app.db.run('UPDATE concerts SET starts_at = ? WHERE id = ?', Date.now() + hours * 3600_000, w.concertId);
  await date(-11); assert.equal(await seen(), 'scheduled');
  await date(-13); assert.equal(await seen(), 'ended');
  assert.equal((await request(p, w.concertId)).status, 409, 'no more ticket requests');
  assert.equal((await w.organizer.call('GET', '/api/studio/concerts')).json.concerts[0].status, 'scheduled', 'the organizer can still use it');
  await date(24); assert.equal(await seen(), 'scheduled');
  await w.dispose();
});

test('changing the secret cancels all links', async () => {
  const cfg = testConfig(), w = await world(cfg), { code, k } = splitLink(await grant(w.app, w.concertId, 'Sia Secret'));
  process.env.LIVE_SECRET = 'another-secret-of-enough-length';
  try {
    const { Accesses, loadSecret } = await import('../../server/access.ts');
    const other = new Accesses(w.app.db, loadSecret(cfg.dataDir), sinc());
    assert.equal(w.app.accesses.linkOk(await w.app.accesses.byCode(code), k), true);
    assert.equal(other.linkOk(await other.byCode(code), k), false);
  } finally { delete process.env.LIVE_SECRET; }
  await w.dispose();
});

test('phones, masks and short names', () => {
  assert.equal(cleanPhone('+250 78 123 45 67', true), '0781234567');
  assert.equal(cleanPhone('00257 61 000 003', false), '+25761000003');
  for (const bad of ['0771234567', '078123456', '+250751234567', 'abc']) assert.throws(() => cleanPhone(bad, false));
  assert.throws(() => cleanPhone('+25761000003', true));
  assert.equal(maskPhone('0781234567'), '078•••••67');
  assert.equal(shortName('Aline Uwase'), 'Aline U.');
  assert.equal(shortName('Aline'), 'Aline');
});

describe('Paypack', () => {
  test('Paypack: only its own answer with the right reference, kind, status and amount validates', async () => {
    const seen: string[] = [];
    let event: any = null, expired = true;
    const fake = http.createServer((req, res) => {
      let raw = ''; req.on('data', (d) => (raw += d)).on('end', () => {
        seen.push(`${req.method} ${req.url}`);
        const send = (s: number, o: object) => res.writeHead(s, { 'content-type': 'application/json' }).end(JSON.stringify(o));
        if (req.url === '/api/auth/agents/authorize') return send(200, { access: expired ? 'old' : 'good' });
        if (req.headers.authorization !== 'Bearer good') { expired = false; return send(401, {}); }
        if (req.url === '/api/transactions/cashin') { assert.deepEqual(JSON.parse(raw), { number: '0781234567', amount: 500 }); return send(200, { ref: 'ref-1', status: 'pending' }); }
        send(200, { transactions: event ? [{ event_kind: 'transaction:processed', data: event }] : [] });
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    const pay = new Paypack('id', 'secret', `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api/`);
    const w = await world(testConfig(), pay), p = new Person(w.base);
    assert.equal((await request(p, w.concertId, { phone: '+25761000003', ticket: '' })).status, 400, 'Rwandan numbers only');
    const { code } = (await request(p, w.concertId, { ticket: '' })).json;
    const a = (await w.app.accesses.byCode(code))!;
    assert.equal(a.reference, 'ref-1');
    const good = { ref: 'ref-1', kind: 'CASHIN', status: 'successful', amount: 500 };
    for (const [bad, answer] of [[null, 'waiting'], [{ ...good, ref: 'other' }, 'waiting'], [{ ...good, kind: 'CASHOUT' }, 'waiting'], [{ ...good, amount: 499 }, 'waiting'], [{ ...good, status: 'pending' }, 'waiting'], [{ ...good, status: 'failed' }, 'failed'], [good, 'paid']] as const) {
      event = bad;
      assert.equal(await pay.check({ reference: 'ref-1', amountCents: 50_000 }), answer);
    }
    event = null;
    await fetch(`${w.base}/paypack/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: good }) });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await w.app.accesses.byCode(code))!.status, 'waiting', 'a forged webhook changes nothing');
    event = good;
    await new Promise((r) => setTimeout(r, 4100));
    assert.equal((await p.call('GET', `/api/requests/${code}`)).json.status, 'paid');
    await w.dispose(); fake.closeAllConnections(); fake.close();
  });
});

describe('outside video', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const cloudflare = { domain: 'customer-x.cloudflarestream.com', inputId: 'input1', keyId: 'key1', keyPem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString() };
  test('the Cloudflare address is signed for one video and six hours', () => {
    const [h, b, s] = cloudflareToken(cloudflare, 1_000_000).split('.');
    assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${b}`), publicKey, Buffer.from(s, 'base64url')));
    assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'RS256', kid: 'key1' });
    assert.deepEqual(JSON.parse(Buffer.from(b, 'base64url').toString()), { sub: 'input1', kid: 'key1', exp: 1000 + 6 * 3600 });
    assert.match(new Video({ mode: 'cloudflare', cloudflare }).external()!.url, /^https:\/\/customer-x\.cloudflarestream\.com\/.+\/manifest\/video\.m3u8$/);
  });
  test('the address leaves the server only for a valid access and only during the show', async () => {
    const w = await world(testConfig({ video: { mode: 'cloudflare', cloudflare } })), f = w.fan.room(w.concertId);
    const hello = await f.until((m) => m.t === 'hello');
    assert.equal(hello.stream.external, null);
    assert.ok(!JSON.stringify([(await w.fan.call('GET', '/api/concerts')).json, (await w.stranger.call('GET', `/api/concerts/${w.concertId}`)).json, (await w.fan.call('GET', '/api/me')).json]).includes('cloudflarestream'));
    await studio(w, 'POST', '/start', {});
    const live = await f.until((m) => m.t === 'state' && m.status === 'live');
    assert.match(live.external.url, /cloudflarestream\.com/);
    assert.equal(await w.stranger.room(w.concertId).refused, 403);
    assert.equal((await w.stranger.call('GET', `/api/concerts/${w.concertId}/room`)).status, 403);
    assert.match((await w.stranger.call('GET', '/')).headers.get('content-security-policy')!, /connect-src [^;]*https:\/\/customer-x\.cloudflarestream\.com/);
    f.got.length = 0;
    await studio(w, 'POST', '/end', {});
    assert.equal((await f.until((m) => m.t === 'state' && m.status === 'ended')).external, null);
    f.close(); await w.dispose();
  });
});

test('two servers starting at the same moment create one organizer and one concert', async () => {
  const w = await world(), { firstSetup } = await import('../../server/seed.ts');
  await w.app.db.run('DELETE FROM accesses'); await w.app.db.run('DELETE FROM sessions'); await w.app.db.run('DELETE FROM concerts'); await w.app.db.run('DELETE FROM users');
  const made = await Promise.all([1, 2, 3].map(() => firstSetup(w.app.db, 'Me@Example.com', 'a-password-of-mine')));
  assert.equal(made.filter(Boolean).length, 1);
  assert.equal((await w.app.db.all('SELECT * FROM concerts')).length, 1);
  assert.equal((await w.app.db.all('SELECT * FROM users')).length, 1);
  await w.dispose();
});

test('a change at the very moment somebody joins is not lost', async () => {
  const w = await world();
  for (let i = 0; i < 12; i++) {
    const room = w.organizer.room(w.concertId, true);
    await new Promise((r) => setTimeout(r, i * 3));
    await w.app.accesses.create((await w.app.shows.get(w.concertId))!, { name: 'Late Request', phone: '0781111111', ticket: `J-${i}`, ip: '' }); // as another server would do it
    await room.until((m) => (m.t === 'hello' || m.t === 'accesses') && m.waiting === i + 1, 4000);
    room.close();
  }
  await w.dispose();
});
