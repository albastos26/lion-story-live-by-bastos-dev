import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { IncomingMessage } from 'node:http';
import type { Db, User } from './db.ts';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number, o: crypto.ScryptOptions) => Promise<Buffer>;
// OWASP-recommended scrypt cost (N=2^17, r=8, p=1), about 128 MB for the moment of each check.
const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, 32, COST);
  return `scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, N, r, p, salt, key] = stored.split('$');
  if (kind !== 'scrypt') return false;
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(password.normalize('NFKC'), Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p, maxmem: COST.maxmem });
  return crypto.timingSafeEqual(got, want);
}

/** Checked when the email is unknown, so that response time does not reveal which emails exist. */
let decoy: Promise<string> | undefined;
export const decoyHash = () => (decoy ??= hashPassword(crypto.randomBytes(12).toString('hex')));

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const randomId = (len = 10) => Array.from({ length: len }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
export const randomSecret = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
export const newStreamKey = () => `lsk_${randomId(28)}`;
export function safeEqual(a: string, b: string): boolean {
  const h = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}
export const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export const SESSION_COOKIE = 'lion_session';
export const SESSION_MS = 7 * 24 * 3600_000;

/** Only a hash of the token is stored, so a leaked database does not contain usable sessions. */
export async function createSession(db: Db, userId: number): Promise<string> {
  const token = randomSecret(32);
  const now = Date.now();
  await db.run('DELETE FROM sessions WHERE expires_at < ?', now);
  await db.run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)', sha(token), userId, now, now + SESSION_MS);
  return token;
}
export const destroySession = async (db: Db, token: string) => void await db.run('DELETE FROM sessions WHERE token_hash = ?', sha(token));

export function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
}
export async function sessionUser(db: Db, req: IncomingMessage): Promise<User | null> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  return (await db.get<User>('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?', sha(token), Date.now())) ?? null;
}

const loopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
/** Forwarding headers are only believed when they come from a tunnel running on this computer. */
export function clientIp(req: IncomingMessage): string {
  // Vercel sets this itself and drops what a visitor sends.
  if (process.env.VERCEL && typeof req.headers['x-real-ip'] === 'string') return req.headers['x-real-ip'];
  const direct = req.socket.remoteAddress ?? '';
  if (!loopback(direct)) return direct;
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string') return cf;
  const xff = req.headers['x-forwarded-for'];
  const last = (Array.isArray(xff) ? xff.join(',') : xff)?.split(',').pop()?.trim();
  return last || direct;
}
export function isHttps(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted || process.env.VERCEL) return true;
  return loopback(req.socket.remoteAddress ?? '') && req.headers['x-forwarded-proto'] === 'https';
}
/** Blocks other websites from acting in a signed-in visitor's name. */
export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return req.headers['sec-fetch-site'] === undefined || req.headers['sec-fetch-site'] === 'same-origin';
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

/** Sliding-window limiter kept in memory: enough for one server, resets on restart. */
export class RateLimiter {
  #hits = new Map<string, number[]>();
  #max: number;
  #windowMs: number;
  constructor(max: number, windowMs: number) {
    this.#max = max;
    this.#windowMs = windowMs;
  }
  /** The milliseconds to wait, without counting this as an attempt. */
  peek(key: string, now = Date.now()): number {
    const list = (this.#hits.get(key) ?? []).filter((t) => t > now - this.#windowMs);
    return list.length >= this.#max ? list[0] + this.#windowMs - now : 0;
  }
  /** Returns 0 if allowed, otherwise the milliseconds to wait. */
  hit(key: string, now = Date.now()): number {
    if (this.#hits.size > 10_000) for (const [k, v] of this.#hits) if (v[v.length - 1] <= now - this.#windowMs) this.#hits.delete(k);
    const list = (this.#hits.get(key) ?? []).filter((t) => t > now - this.#windowMs);
    if (list.length >= this.#max) {
      this.#hits.set(key, list);
      return list[0] + this.#windowMs - now;
    }
    list.push(now);
    this.#hits.set(key, list);
    return 0;
  }
  clear(key: string) { this.#hits.delete(key); }
}

/** A limit kept in the database, for things that must hold across several servers. */
export class SharedLimiter {
  #db: Db; #what: string; #max: number; #windowMs: number;
  constructor(db: Db, what: string, max: number, windowMs: number) { this.#db = db; this.#what = what; this.#max = max; this.#windowMs = windowMs; }
  #key(key: string) { return `${this.#what}:${sha(key).slice(0, 32)}`; }
  /** The milliseconds to wait, without counting this as an attempt. */
  async peek(key: string): Promise<number> {
    const since = Date.now() - this.#windowMs, r = await this.#db.get<{ n: number; first: number }>('SELECT COUNT(*) n, MIN(at) first FROM attempts WHERE what = ? AND at > ?', this.#key(key), since);
    return r!.n >= this.#max ? Math.max(1, r!.first - since) : 0;
  }
  async hit(key: string) {
    if (Math.random() < 0.02) await this.#db.run('DELETE FROM attempts WHERE at < ?', Date.now() - 3600_000);
    await this.#db.run('INSERT INTO attempts (what, at) VALUES (?,?)', this.#key(key), Date.now());
  }
  async clear(key: string) { await this.#db.run('DELETE FROM attempts WHERE what = ?', this.#key(key)); }
}
