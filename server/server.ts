import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createApp } from './app.ts';
import { localCertificate } from './cert.ts';
import { lanAddresses, type Config } from './config.ts';
import { openPostgres, openSqlite, type Concert, type Db } from './db.ts';
import { Hub } from './hub.ts';
import { FakeMedia, MediaMtx, type Media } from './media.ts';
import { Accesses, adminPath, loadSecret } from './access.ts';
import type { Access } from './db.ts';
import { loadTickets, type TicketProvider } from './tickets.ts';
import { Video } from './video.ts';
import { safeEqual } from './security.ts';
import { Shows } from './shows.ts';

export interface Running { db: Db; media: Media; hub: Hub; shows: Shows; accesses: Accesses; door: string; httpPort: number; httpsPort: number; close(): Promise<void> }

/** Everything except opening ports: the same for the computer at home and for Vercel. */
export async function createSite(cfg: Config, opts: { tickets?: TicketProvider; db?: Db } = {}) {
  const tickets = opts.tickets ?? loadTickets(), secret = loadSecret(cfg.dataDir), video = new Video(cfg.video);
  const db = opts.db ?? (cfg.databaseUrl ? await openPostgres(cfg.databaseUrl) : await openSqlite(path.join(cfg.dataDir, 'lion-live.db')));
  const accesses = new Accesses(db, secret, tickets);
  const keyOk = async (id: string, key: string) => {
    const c = await db.get<Concert>('SELECT * FROM concerts WHERE id = ?', id);
    return !!c && (c.status === 'scheduled' || c.status === 'live') && safeEqual(key, c.stream_key);
  };
  const media: Media = cfg.mtx && video.local ? new MediaMtx(cfg, keyOk) : new FakeMedia();
  const hub = new Hub(db, media, accesses, video);
  const shows = new Shows(db, media, hub, cfg);
  const app = createApp({ cfg, db, media, hub, shows, accesses, tickets, video, secret });
  const attach = (s: http.Server) => s.on('upgrade', (req, socket, head) => { socket.on('error', () => socket.destroy()); void hub.handleUpgrade(req, socket, head); });
  return { app, db, media, hub, shows, accesses, tickets, video, attach, door: adminPath(secret) };
}

export async function startServer(cfg: Config, opts: { tickets?: TicketProvider; db?: Db; beforeListen?: (db: Db, door: string) => Promise<void> } = {}): Promise<Running> {
  const { app, db, media, hub, shows, accesses, tickets, attach, door } = await createSite(cfg, opts);
  await opts.beforeListen?.(db, door);
  // Somebody may pay and close the page, so open Paypack requests are also followed from here.
  const follow = tickets.id !== 'paypack' ? null : setInterval(async () => {
    for (const a of await db.all<Access>("SELECT * FROM accesses WHERE status = 'waiting' AND created_at > ? LIMIT 50", Date.now() - 3600_000)) await accesses.refresh(a).catch((e) => console.error('[paypack]', e.message));
  }, 15_000);
  const servers: http.Server[] = [];
  const listen = async (s: http.Server, port: number, host: string) => {
    attach(s);
    await new Promise<void>((ok, bad) => s.once('error', bad).listen(port, host, ok));
    servers.push(s);
    return (s.address() as AddressInfo).port;
  };
  const close = async () => {
    if (follow) clearInterval(follow);
    await hub.close();
    for (const s of servers) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
    await shows.settle();
    await media.stop();
    await db.close();
  };
  try {
    const httpPort = await listen(http.createServer(app), cfg.httpPort, cfg.httpHost);
    let httpsPort = 0;
    if (cfg.httpsPort) httpsPort = await listen(https.createServer(await localCertificate(cfg.dataDir, lanAddresses()), app), cfg.httpsPort, '0.0.0.0');
    await media.start();
    await shows.recover();
    return { db, media, hub, shows, accesses, door, httpPort, httpsPort, close };
  } catch (e) {
    await close().catch(() => {});
    throw e;
  }
}
