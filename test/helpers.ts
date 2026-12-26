import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig, type Config } from '../server/config.ts';
import { Db, migratePg, pgExec, type PgLike } from '../server/db.ts';
import { startServer, type Running } from '../server/server.ts';
import { hashPassword } from '../server/security.ts';
import { sinc, type TicketProvider } from '../server/tickets.ts';

export const PASSWORD = 'correct-horse-battery';

export function testConfig(over: Partial<Config> = {}): Config {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lion-test-'));
  return { ...loadConfig(), dataDir, httpPort: 0, httpsPort: 0, mtx: null, databaseUrl: '', online: false, publicUrl: '', video: { mode: 'local' }, ...over };
}

export async function addOrganizer(db: Db, name: string, email: string) {
  await db.run("INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?,?,?,'organizer',?)", name, email, await hashPassword(PASSWORD), Date.now());
}

/** A small browser stand-in: keeps its cookies and sends the headers a real page would send. */
export class Person {
  cookies = new Map<string, string>();
  /** The hidden address of the organizer's door. */
  static door = '';
  get cookie() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
  base: string;
  constructor(base: string) { this.base = base; }
  async call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = await fetch(this.base + url, {
      method, redirect: 'manual',
      headers: { origin: this.base, 'x-live': '1', ...(this.cookie ? { cookie: this.cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const set = r.headers.getSetCookie();
    for (const c of set) { const [pair] = c.split(';'), at = pair.indexOf('='); if (/Max-Age=0|Expires=Thu, 01 Jan 1970/.test(c)) this.cookies.delete(pair.slice(0, at)); else this.cookies.set(pair.slice(0, at), pair.slice(at + 1)); }
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text, headers: r.headers, setCookie: set.join('\n') };
  }
  login(email: string, password = PASSWORD) { return this.call('POST', '/api/login', { email, password, door: Person.door }); }
  /** Opens the live room and collects everything the server sends. */
  room(concertId: string, studio = false, origin = this.base) {
    const ws = new WebSocket(`${this.base.replace('http', 'ws')}/ws?concert=${concertId}${studio ? '&studio=1' : ''}`, { headers: { cookie: this.cookie, origin } });
    const got: any[] = [];
    const waiting: { test: (m: any) => boolean; ok: (m: any) => void }[] = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      got.push(m);
      for (const w of [...waiting]) if (w.test(m)) { waiting.splice(waiting.indexOf(w), 1); w.ok(m); }
    });
    const refused = new Promise<number>((ok) => ws.on('unexpected-response', (_r, res) => { ok(res.statusCode ?? 0); ws.terminate(); }));
    ws.on('error', () => {});
    return {
      ws, got, refused,
      send: (m: object) => ws.send(JSON.stringify(m)),
      until: (test: (m: any) => boolean, ms = 4000) => new Promise<any>((ok, bad) => {
        const seen = got.find(test);
        if (seen) return ok(seen);
        waiting.push({ test, ok });
        setTimeout(() => bad(new Error(`nothing matching arrived; got ${JSON.stringify(got.map((g) => g.t))}`)), ms).unref();
      }),
      close: () => ws.terminate(),
    };
  }
}

/** A real Postgres inside the test process, to run the same tests as on the online database. */
async function embeddedPostgres(): Promise<Db> {
  const { PGlite, types } = await import('@electric-sql/pglite');
  const pg = await PGlite.create({ parsers: { [types.INT8]: Number, [types.NUMERIC]: Number } });
  await migratePg(pg as unknown as PgLike);
  return new Db(pgExec(pg as unknown as PgLike), (fn) => pg.transaction((tx) => fn(pgExec(tx as unknown as PgLike))) as never, () => pg.close());
}

export interface World { app: Running; base: string; organizer: Person; fan: Person; stranger: Person; concertId: string; dispose(): Promise<void> }

/** A server with an organizer, a fan with a valid access, a stranger, and an announced concert. */
export async function world(cfg = testConfig(), tickets: TicketProvider = sinc()): Promise<World> {
  const app = await startServer(cfg, { tickets, ...(process.env.TEST_PG ? { db: await embeddedPostgres() } : {}) });
  Person.door = app.door;
  const base = `http://localhost:${app.httpPort}`;
  await addOrganizer(app.db, 'Olga Organizer', 'org@test.local');
  const [organizer, fan, stranger] = [new Person(base), new Person(base), new Person(base)];
  await organizer.login('org@test.local');
  const made = await organizer.call('POST', '/api/studio/concerts', concertInput());
  const concertId = made.json.concert.id as string;
  if (tickets.id === 'sinc') await enter(fan, await grant(app, concertId, 'Fay Fan', '0780000001', 'SINC-1'));
  return { app, base, organizer, fan, stranger, concertId, dispose: async () => { await app.close(); fs.rmSync(cfg.dataDir, { recursive: true, force: true }); } };
}
export const concertInput = (over: object = {}) => ({ title: 'Test show', description: '', venue: '', startsAt: Date.now() + 3600_000, priceCents: 50_000, currency: 'RWF', status: 'scheduled', ...over });

let ip = 0;
/** A validated access; gives back the path of its personal link. */
export async function grant(app: Running, concertId: string, name: string, phone = `078${String(1_000_000 + ++ip).slice(-7)}`, ticket = `T-${phone}`) {
  return app.accesses.linkPath(await app.accesses.create((await app.shows.get(concertId))!, { name, phone, ticket, ip: '', status: 'paid' }));
}
export const splitLink = (link: string) => { const u = new URL(link, 'http://x'); return { code: u.pathname.split('/').pop()!, k: u.searchParams.get('k')! }; };
export const enter = (p: Person, link: string) => { const { code, k } = splitLink(link); return p.call('POST', `/api/access/${code}/enter`, { k }); };
export const request = (p: Person, concertId: string, over: object = {}) => p.call('POST', `/api/concerts/${concertId}/requests`, { name: 'Aline Uwase', phone: '0781234567', ticket: 'ABC-123', ...over });
export const health = async (w: World) => w.app.hub.health((await w.app.shows.get(w.concertId))!);
