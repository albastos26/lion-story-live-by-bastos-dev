import type { SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','organizer')),
    chat_banned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE concerts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    venue TEXT NOT NULL DEFAULT '',
    starts_at INTEGER NOT NULL,
    price_cents INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'RWF',
    cover TEXT,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','live','ended','cancelled')),
    live_started_at INTEGER,
    ended_at INTEGER,
    stream_key TEXT NOT NULL,
    auto_start INTEGER NOT NULL DEFAULT 0,
    record_enabled INTEGER NOT NULL DEFAULT 1,
    replay_enabled INTEGER NOT NULL DEFAULT 0,
    replay_status TEXT NOT NULL DEFAULT 'none' CHECK (replay_status IN ('none','processing','ready','failed')),
    chat_enabled INTEGER NOT NULL DEFAULT 1,
    slow_mode INTEGER NOT NULL DEFAULT 0,
    pinned_message_id INTEGER,
    -- The camera on the realtime service: its session, its tracks and what the Studio last reported.
    cam_session TEXT,
    cam_seen INTEGER,
    cam_info TEXT,
    hearts INTEGER NOT NULL DEFAULT 0,
    claps INTEGER NOT NULL DEFAULT 0,
    flames INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  -- One row per ticket ("commande"). The user row behind it is only the name in the chat.
  CREATE TABLE accesses (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    concert_id TEXT NOT NULL REFERENCES concerts(id),
    user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
    phone TEXT NOT NULL,
    ticket TEXT NOT NULL DEFAULT '',
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('sinc','paypack')),
    reference TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','paid','failed','blocked')),
    link_version INTEGER NOT NULL DEFAULT 1,
    device_hash TEXT UNIQUE,
    ip TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    paid_at INTEGER,
    seen_at INTEGER,
    changed_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX accesses_by_concert ON accesses (concert_id, status);
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    concert_id TEXT NOT NULL REFERENCES concerts(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE INDEX messages_by_concert ON messages (concert_id, id);
  CREATE TABLE mutes (
    concert_id TEXT NOT NULL REFERENCES concerts(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    until INTEGER NOT NULL,
    PRIMARY KEY (concert_id, user_id)
  );
  CREATE TABLE views (
    id INTEGER PRIMARY KEY,
    concert_id TEXT NOT NULL REFERENCES concerts(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    started_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL
  );
  CREATE INDEX views_by_concert ON views (concert_id, user_id);
  CREATE TABLE samples (
    concert_id TEXT NOT NULL REFERENCES concerts(id),
    at INTEGER NOT NULL,
    viewers INTEGER NOT NULL,
    PRIMARY KEY (concert_id, at)
  ) WITHOUT ROWID;
  CREATE TABLE replay_parts (
    concert_id TEXT NOT NULL REFERENCES concerts(id),
    part INTEGER NOT NULL,
    file TEXT NOT NULL,
    seconds REAL NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (concert_id, part)
  );
  -- Which picture connections a viewer has open, so that a blocked access loses them at once.
  CREATE TABLE pictures (
    session TEXT PRIMARY KEY,
    concert_id TEXT NOT NULL REFERENCES concerts(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    mids TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX pictures_by_user ON pictures (user_id);
  CREATE TABLE files (name TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL);
  -- Attempts for limits that must hold across several servers.
  CREATE TABLE attempts (what TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX attempts_by_what ON attempts (what, at);
  `,
];

type Value = SQLInputValue;
type Rows = { rows: unknown[]; changes: number };
type Exec = (sql: string, args: Value[]) => Promise<Rows>;

/**
 * One small interface over two databases: a SQLite file on the organizer's computer, or Postgres online.
 * The SQL is written so that both understand it.
 */
export class Db {
  #exec: Exec; #begin: <T>(fn: (exec: Exec) => Promise<T>) => Promise<T>; #close: () => Promise<void>;
  constructor(exec: Exec, begin: <T>(fn: (exec: Exec) => Promise<T>) => Promise<T>, close: () => Promise<void> = async () => {}) { this.#exec = exec; this.#begin = begin; this.#close = close; }
  async get<T>(sql: string, ...args: Value[]): Promise<T | undefined> { return (await this.#exec(sql, args)).rows[0] as T | undefined; }
  async all<T>(sql: string, ...args: Value[]): Promise<T[]> { return (await this.#exec(sql, args)).rows as T[]; }
  /** Gives back how many rows changed. */
  async run(sql: string, ...args: Value[]): Promise<number> { return (await this.#exec(sql, args)).changes; }
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T> { return this.#begin((exec) => fn(new Db(exec, (inner) => inner(exec)))); }
  close() { return this.#close(); }
}
/** `IN (?,?,?)` for a list. */
export const marks = (list: unknown[]) => list.map(() => '?').join(',');

export async function openSqlite(file: string): Promise<Db> {
  const { DatabaseSync } = await import('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
  const cache = new Map<string, ReturnType<typeof raw.prepare>>();
  const now: Exec = async (sql, args) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = raw.prepare(sql)));
    if (/^\s*(SELECT|WITH)|\bRETURNING\b/i.test(sql)) return { rows: s.all(...args), changes: 0 };
    return { rows: [], changes: Number(s.run(...args).changes) };
  };
  // There is one connection, so everybody else waits while a transaction is open.
  let line: Promise<unknown> = Promise.resolve();
  const queue = <T>(fn: () => Promise<T>): Promise<T> => { const p = line.then(fn, fn); line = p.catch(() => {}); return p; };
  const db = new Db((sql, args) => queue(() => now(sql, args)), (fn) => queue(async () => {
    raw.exec('BEGIN IMMEDIATE');
    try { const out = await fn(now); raw.exec('COMMIT'); return out; } catch (e) { raw.exec('ROLLBACK'); throw e; }
  }), async () => { await line; cache.clear(); raw.close(); });
  const { user_version: v } = raw.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let i = v; i < MIGRATIONS.length; i++) { raw.exec(`BEGIN; ${MIGRATIONS[i]}; PRAGMA user_version = ${i + 1}; COMMIT;`); }
  return db;
}

/** What is needed from a Postgres driver. Tests use an embedded Postgres here. */
export interface PgLike { query(sql: string, args?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null; affectedRows?: number }>; exec(sql: string): Promise<unknown> }
export const toPg = (sql: string) => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`); };
const pgSchema = (sql: string) => sql.replaceAll('INTEGER PRIMARY KEY', 'BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY').replace(/\bINTEGER\b/g, 'BIGINT').replace(/\bREAL\b/g, 'DOUBLE PRECISION').replace(/\bBLOB\b/g, 'BYTEA').replaceAll(' COLLATE NOCASE', '').replaceAll(' WITHOUT ROWID', '');
export const pgExec = (c: PgLike): Exec => async (sql, args) => { const r = await c.query(toPg(sql), args); return { rows: r.rows, changes: r.rowCount ?? r.affectedRows ?? 0 }; };
export async function migratePg(c: PgLike) {
  // Several servers can start at the same moment; only one may create the tables.
  await c.exec('BEGIN');
  try {
    await c.query('SELECT pg_advisory_xact_lock(4711)');
    await c.exec('CREATE TABLE IF NOT EXISTS lion_schema (version BIGINT NOT NULL)');
    const v = Number(((await c.query('SELECT COALESCE(MAX(version), 0) v FROM lion_schema')).rows[0] as { v: number }).v);
    for (let i = v; i < MIGRATIONS.length; i++) { await c.exec(pgSchema(MIGRATIONS[i])); await c.query('INSERT INTO lion_schema (version) VALUES ($1)', [i + 1]); }
    await c.exec('COMMIT');
  } catch (e) { await c.exec('ROLLBACK'); throw e; }
}

export async function openPostgres(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(20, Number); pg.types.setTypeParser(1700, Number); // big counts and sums as plain numbers
  const pool = new pg.Pool({ connectionString: url.replace(/([?&])sslmode=(require|prefer|verify-ca)\b/, '$1sslmode=verify-full'), max: 5, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
  pool.on('error', (e) => console.error('[base]', e.message));
  const like = (c: { query(sql: string, args?: unknown[]): Promise<any> }): PgLike => ({ query: (s, a) => c.query(s, a), exec: (s) => c.query(s) });
  const first = await pool.connect();
  try { await migratePg(like(first)); } finally { first.release(); }
  return new Db(pgExec(like(pool)), async (fn) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const out = await fn(pgExec(like(c))); await c.query('COMMIT'); return out; } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }, () => pool.end());
}

export interface User {
  id: number; name: string; email: string | null; password_hash: string | null;
  role: 'fan' | 'organizer'; chat_banned: number; created_at: number;
}
export type ConcertStatus = 'draft' | 'scheduled' | 'live' | 'ended' | 'cancelled';
export interface Concert {
  id: string; title: string; description: string; venue: string; starts_at: number;
  price_cents: number; currency: string; cover: string | null; status: ConcertStatus;
  live_started_at: number | null; ended_at: number | null; stream_key: string;
  auto_start: number; record_enabled: number; replay_enabled: number;
  replay_status: 'none' | 'processing' | 'ready' | 'failed';
  chat_enabled: number; slow_mode: number; pinned_message_id: number | null;
  cam_session: string | null; cam_seen: number | null; cam_info: string | null;
  hearts: number; claps: number; flames: number; created_at: number;
}
export type AccessStatus = 'waiting' | 'paid' | 'failed' | 'blocked';
export interface Access {
  id: number; code: string; concert_id: string; user_id: number; phone: string; ticket: string;
  amount_cents: number; currency: string; mode: 'sinc' | 'paypack'; reference: string | null;
  status: AccessStatus; link_version: number; device_hash: string | null; ip: string;
  created_at: number; paid_at: number | null; seen_at: number | null; changed_at: number;
}
