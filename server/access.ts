import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Access, AccessStatus, Concert, Db, User } from './db.ts';
import { fail } from './errors.ts';
import { randomSecret, readCookie, safeEqual, sessionUser, sha, SESSION_MS } from './security.ts';
import type { TicketProvider, Verdict } from './tickets.ts';

export interface Viewer { user: User; access: Access | null }
export const COOKIE_MS = SESSION_MS; // 7 days
export const deviceCookie = (concertId: string) => `lion_live_${concertId}`;
export const requestCookie = (code: string) => `lion_demande_${code}`;

/** The hidden address of the organizer's door. Fans never see a link to it. */
export const adminPath = (secret: string) => process.env.ADMIN_PATH?.trim().replace(/^\/+|\/+$/g, '') || `regie-${crypto.createHmac('sha256', secret).update('porte').digest('hex').slice(0, 12)}`;
/** One secret per installation. Changing it cancels every link that was already sent. */
export function loadSecret(dataDir: string): string {
  const given = process.env.LIVE_SECRET?.trim();
  if (given) { if (given.length < 24) throw new Error('LIVE_SECRET est trop court : 24 caractères au moins.'); return given; }
  if (process.env.VERCEL) throw new Error('LIVE_SECRET manque dans les réglages.');
  const file = path.join(dataDir, 'live-secret');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  fs.mkdirSync(dataDir, { recursive: true });
  const s = randomSecret(32);
  fs.writeFileSync(file, s, { mode: 0o600 });
  return s;
}

/** 07[2389] and seven digits in Rwanda; other countries as +country and number. */
export function cleanPhone(raw: string, localOnly: boolean): string {
  let p = raw.replace(/[\s().\-\u00a0]/g, '').replace(/^00/, '+');
  p = p.replace(/^\+?250(?=7\d{8}$)/, '0');
  if (/^07[2389]\d{7}$/.test(p)) return p;
  if (!localOnly && /^\+[1-9]\d{7,14}$/.test(p) && !p.startsWith('+250')) return p;
  return fail(400, 'invalid', localOnly ? 'Entrez un numéro MTN ou Airtel du Rwanda, par exemple 0781234567.' : 'Entrez un numéro valide : 0781234567, ou +257… avec l’indicatif du pays.', { field: 'phone' });
}
export const maskPhone = (p: string) => `${p.slice(0, p.startsWith('+') ? 4 : 3)}•••••${p.slice(-2)}`;
/** What is shown on top of the picture, to discourage filming the screen. */
export const markOf = (a: Access) => `${maskPhone(a.phone)}  N° ${String(a.id).padStart(4, '0')}`;
/** "Aline Uwase" becomes "Aline U." for the other fans. */
export const shortName = (name: string) => { const [first, ...rest] = name.trim().split(/\s+/); const last = rest.filter((w) => /^\p{L}/u.test(w)).at(-1); return last ? `${first} ${[...last][0].toUpperCase()}.` : first; };

/** Who may see the show: request, validation, personal link, one device. */
export class Accesses {
  #db: Db; #secret: string; #tickets: TicketProvider;
  /** Set by the app: throws a viewer out of the room and off the picture. */
  onRevoke: (a: Access) => Promise<void> = async () => {};
  onChange: (concertId: string) => void = () => {};
  #checked = new Map<number, number>();

  constructor(db: Db, secret: string, tickets: TicketProvider) { this.#db = db; this.#secret = secret; this.#tickets = tickets; }

  #hmac(...parts: (string | number)[]) { return crypto.createHmac('sha256', this.#secret).update(parts.join('|')).digest('hex'); }
  linkKey(a: Access) { return this.#hmac('lien', a.code, a.link_version); }
  linkPath(a: Access) { return `/acces/${a.code}?k=${this.linkKey(a)}`; }
  requestKey(code: string) { return this.#hmac('demande', code); }

  byId(id: number) { return this.#db.get<Access>('SELECT * FROM accesses WHERE id = ?', id); }
  async byCode(code: string) { return /^[0-9a-f]{32}$/.test(code) ? await this.#db.get<Access>('SELECT * FROM accesses WHERE code = ?', code) : undefined; }
  byReference(ref: string) { return this.#db.get<Access>('SELECT * FROM accesses WHERE reference = ?', ref); }
  async user(a: Access) { return (await this.#db.get<User>('SELECT * FROM users WHERE id = ?', a.user_id))!; }

  async create(c: Concert, o: { name: string; phone: string; ticket: string; ip: string; status?: AccessStatus }): Promise<Access> {
    const now = Date.now();
    return this.#db.tx(async (db) => {
      const u = await db.get<{ id: number }>("INSERT INTO users (name, role, created_at) VALUES (?, 'fan', ?) RETURNING id", o.name, now);
      return (await db.get<Access>('INSERT INTO accesses (code, concert_id, user_id, phone, ticket, amount_cents, currency, mode, status, ip, created_at, paid_at, changed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *',
        crypto.randomBytes(16).toString('hex'), c.id, u!.id, o.phone, o.ticket, this.#tickets.id === 'sinc' ? 0 : c.price_cents, c.currency, this.#tickets.id, o.status ?? 'waiting', o.ip, now, o.status === 'paid' ? now : null, now))!;
    });
  }
  async setReference(a: Access, ref: string) { await this.#db.run('UPDATE accesses SET reference = ? WHERE id = ?', ref, a.id); }

  /** waiting → paid or failed, failed → paid, paid ↔ blocked. Everything else is refused. */
  async setStatus(a: Access, to: AccessStatus): Promise<Access> {
    const allowed: Record<AccessStatus, AccessStatus[]> = { waiting: ['paid', 'failed'], failed: ['paid'], paid: ['blocked'], blocked: ['paid'] };
    if (!allowed[a.status].includes(to)) fail(409, 'bad_status', 'Cette demande a déjà changé. Rechargez la liste.');
    const now = Date.now(), done = await this.#db.run('UPDATE accesses SET status = ?, paid_at = COALESCE(paid_at, ?), changed_at = ? WHERE id = ? AND status = ?', to, to === 'paid' ? now : null, now, a.id, a.status);
    if (!done) fail(409, 'bad_status', 'Cette demande a déjà changé. Rechargez la liste.');
    if (to === 'blocked') await this.onRevoke(a);
    this.onChange(a.concert_id);
    return (await this.byId(a.id))!;
  }
  async newLink(a: Access): Promise<Access> {
    if (a.status !== 'paid') fail(409, 'bad_status', 'Validez d’abord cet accès.');
    await this.#db.run('UPDATE accesses SET link_version = link_version + 1, device_hash = NULL, seen_at = NULL, changed_at = ? WHERE id = ?', Date.now(), a.id);
    await this.onRevoke(a);
    this.onChange(a.concert_id);
    return (await this.byId(a.id))!;
  }

  /** Asks the payment provider about a waiting request, at most every four seconds. */
  async refresh(a: Access): Promise<Access> {
    if (a.status !== 'waiting' || this.#tickets.id !== 'paypack' || a.mode !== 'paypack') return a;
    if (Date.now() - (this.#checked.get(a.id) ?? 0) < 4000) return a;
    this.#checked.set(a.id, Date.now());
    let v: Verdict = 'waiting';
    try { v = await this.#tickets.check({ reference: a.reference, amountCents: a.amount_cents }); } catch (e) { console.error('[paypack]', (e as Error).message); }
    const now = (await this.byId(a.id))!;
    if (v === 'waiting' || now.status !== 'waiting') return now;
    this.#checked.delete(a.id);
    return this.setStatus(now, v);
  }

  /** The link is right when code, version and key belong together. */
  linkOk(a: Access | undefined, key: string): a is Access { return safeEqual(key, a ? this.linkKey(a) : 'x'.repeat(64)) && !!a; }

  /** Ties the access to one browser. Two devices at the same moment cannot both succeed. */
  async enter(a: Access): Promise<string> {
    const token = crypto.randomBytes(32).toString('base64url');
    const done = await this.#db.run("UPDATE accesses SET device_hash = ?, changed_at = ? WHERE id = ? AND link_version = ? AND status = 'paid' AND mode = ? AND device_hash IS NULL", sha(token), Date.now(), a.id, a.link_version, this.#tickets.id);
    if (!done) fail(409, 'other_device', 'Cet accès est déjà utilisé sur un autre appareil. Demandez un nouveau lien à l’organisateur.');
    return token;
  }

  /** The access tied to this browser, whatever its status. */
  async ofDevice(req: IncomingMessage, concertId: string): Promise<{ access: Access | null; hadCookie: boolean }> {
    const token = readCookie(req, deviceCookie(concertId));
    if (!token) return { access: null, hadCookie: false };
    return { access: await this.#db.get<Access>('SELECT * FROM accesses WHERE device_hash = ? AND concert_id = ?', sha(token), concertId) ?? null, hadCookie: true };
  }
  valid(a: Access | null | undefined): a is Access { return !!a && a.status === 'paid' && a.mode === this.#tickets.id && !!a.device_hash; }
  /** Checked again on every request and regularly in the open room. */
  async stillValid(accessId: number, version: number) { const a = await this.byId(accessId); return this.valid(a) && a.link_version === version; }

  /** The organizer by session, a fan by the cookie of this device. */
  async viewer(req: IncomingMessage, concertId: string): Promise<Viewer | null> {
    const organizer = await sessionUser(this.#db, req);
    if (organizer) return { user: organizer, access: null };
    const { access } = await this.ofDevice(req, concertId);
    return this.valid(access) ? { user: await this.user(access), access } : null;
  }

  /** The newest open request made by this browser for this concert. */
  async pendingOf(req: IncomingMessage, concertId: string): Promise<Access | null> {
    const codes = [...(req.headers.cookie ?? '').matchAll(/(?:^|;\s*)lion_demande_([0-9a-f]{32})=([0-9a-f]{64})/g)].filter(([, code, key]) => safeEqual(key, this.requestKey(code))).slice(0, 20);
    const found = (await Promise.all(codes.map(([, code]) => this.byCode(code)))).filter((a): a is Access => a?.concert_id === concertId);
    return found.sort((a, b) => b.id - a.id)[0] ?? null;
  }
}
