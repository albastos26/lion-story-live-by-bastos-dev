import { shownStatus } from '../shared/over.ts';
import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { lanAddresses, TIME_ZONE, type Config } from './config.ts';
import { adminPath, COOKIE_MS, deviceCookie, requestCookie, cleanPhone, type Accesses, type Viewer } from './access.ts';
import type { Access, Concert, Db, User } from './db.ts';
import { fail, HttpError, slow } from './errors.ts';
import { langOfHeader, translate, type Vars } from '../shared/i18n.ts';
import { mediaPath, type Media, type Quality } from './media.ts';
import { PRESENT_MS, type Hub } from './hub.ts';
import { ShowError, type Shows } from './shows.ts';
import { Realtime } from './realtime.ts';
import { MIN_PAYPACK_CENTS, type TicketProvider } from './tickets.ts';
import type { Video } from './video.ts';
import {
  RateLimiter, SharedLimiter, SESSION_COOKIE, SESSION_MS, clientIp, createSession, decoyHash, destroySession, isHttps,
  newStreamKey, randomId, readCookie, safeEqual, sameOrigin, sessionUser, verifyPassword,
} from './security.ts';

z.config({ customError: () => 'Vérifiez le formulaire.' });
const line = (max: number) => z.string().trim().max(max).refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s.replace(/\u200d/g, '')), 'Ce texte contient des caractères non autorisés.');
const requestSchema = z.object({
  name: line(100).pipe(z.string().min(2, 'Entrez votre nom.')),
  phone: z.string().max(40),
  ticket: line(60).default(''),
});
const loginSchema = z.object({ email: z.string().max(200), password: z.string().max(200), door: z.string().max(200) });
const concertSchema = z.object({
  title: line(90).pipe(z.string().min(2, 'Donnez un titre au concert.')),
  description: z.string().trim().max(3000).default(''),
  venue: line(120).default(''),
  startsAt: z.number().int().min(0).max(8.64e15),
  priceCents: z.number().int().min(0).max(1_000_000_000),
  currency: z.enum(['RWF', 'BIF', 'USD', 'EUR']),
  status: z.enum(['draft', 'scheduled', 'cancelled', 'live', 'ended']),
  autoStart: z.boolean().default(false),
  recordEnabled: z.boolean().default(true),
  replayEnabled: z.boolean().default(false),
});

const IMAGE_TYPES: [ext: string, test: (b: Buffer) => boolean][] = [
  ['jpg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['png', (b) => b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))],
  ['webp', (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP'],
];

export interface AppDeps { cfg: Config; db: Db; media: Media; hub: Hub; shows: Shows; accesses: Accesses; tickets: TicketProvider; video: Video; secret: string }

export function createApp({ cfg, db, media, hub, shows, accesses, tickets, video, secret }: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  const door = adminPath(secret);
  const realtime = video.settings.realtime ? new Realtime(video.settings.realtime) : null;

  const limits = {
    login: new SharedLimiter(db, 'login', 8, 15 * 60_000),
    door: new SharedLimiter(db, 'door', 20, 15 * 60_000),
    requestPhone: new SharedLimiter(db, 'phone', 5, 10 * 60_000),
    requestIp: new SharedLimiter(db, 'ip', 30, 10 * 60_000),
    enter: new RateLimiter(30, 60_000),
    webhook: new RateLimiter(120, 60_000),
    whip: new RateLimiter(30, 60_000),
    watch: new RateLimiter(60, 60_000),
  };
  const extra = video.csp();

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': `default-src 'self'; connect-src 'self' ws: wss:${extra.media}; img-src 'self' data: blob:; media-src 'self' blob:${extra.media}; frame-src ${extra.frame}; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      'Permissions-Policy': 'camera=(self), microphone=(self), screen-wake-lock=(self), fullscreen=(self)',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
    });
    if (!/^\/(assets|uploads)\//.test(req.path)) res.set('Cache-Control', 'no-store');
    next();
  });

  // ---------- helpers ----------
  const userOf = async (req: Request) => sessionUser(db, req);
  const needOrganizer = async (req: Request): Promise<User> => {
    const u = await userOf(req) ?? fail(401, 'signed_out', 'Connectez-vous d’abord.');
    if (u.role !== 'organizer') fail(403, 'forbidden', 'Réservé à l’organisateur.');
    return u;
  };
  const concertOr404 = async (id: unknown): Promise<Concert> => await shows.get(String(id)) ?? fail(404, 'not_found', 'Ce concert n’existe pas.');
  const publicUser = (u: User | null) => u && { id: u.id, name: u.name, email: u.email, organizer: u.role === 'organizer' };
  const publicConcert = (c: Concert) => ({
    id: c.id, title: c.title, description: c.description, venue: c.venue, startsAt: c.starts_at,
    priceCents: c.price_cents, currency: c.currency, cover: c.cover && (c.cover.startsWith('/') ? c.cover : `/uploads/${c.cover}`), status: shownStatus(c.status, c.starts_at),
    liveStartedAt: c.live_started_at, endedAt: c.ended_at, replay: c.replay_enabled ? c.replay_status : 'none',
  });
  /** The concert as this browser may see it. `access` says why the door is closed. */
  const forVisitor = async (req: Request, c: Concert) => {
    const viewer = await accesses.viewer(req, c.id), { access, hadCookie } = await accesses.ofDevice(req, c.id);
    const pending = viewer ? null : await accesses.pendingOf(req, c.id);
    return {
      ...publicConcert(c), canWatch: !!viewer,
      access: viewer ? 'ok' : access?.status === 'blocked' ? 'blocked' : hadCookie && !access ? 'replaced' : 'none',
      request: pending && !pending.device_hash && pending.link_version === 1 ? pending.code : null,
    };
  };
  const studioConcert = async (c: Concert) => ({
    ...publicConcert(c), status: c.status, autoStart: !!c.auto_start, recordEnabled: !!c.record_enabled, replayEnabled: !!c.replay_enabled,
    replay: c.replay_status, chatEnabled: !!c.chat_enabled, slowMode: c.slow_mode, streamKey: c.stream_key,
    valid: (await db.get<{ n: number }>("SELECT COUNT(*) n FROM accesses WHERE concert_id = ? AND status = 'paid'", c.id))!.n,
    waiting: await hub.waiting(c.id),
  });
  const setCookie = (req: Request, res: Response, name: string, value: string) => void res.cookie(name, value, { httpOnly: true, sameSite: 'lax', secure: isHttps(req), maxAge: COOKIE_MS, path: '/' });
  const setSession = async (req: Request, res: Response, userId: number) =>
    void res.cookie(SESSION_COOKIE, await createSession(db, userId), { httpOnly: true, sameSite: 'lax', secure: isHttps(req), maxAge: SESSION_MS, path: '/' });

  // Requests that change something must come from our own pages. OBS uses /whip/ with its own key.
  app.use((req, _res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !/^\/(whip|paypack)\//.test(req.path)) {
      if (!sameOrigin(req)) fail(403, 'bad_origin', 'Cette demande vient d’un autre site.');
      // Another website cannot add this header without asking the browser first.
      if (!/\/(whep|whip)(\/|$)/.test(req.path) && req.headers['x-live'] !== '1') fail(403, 'bad_origin', 'Cette demande ne vient pas de cette page.');
    }
    next();
  });
  app.use(['/api', '/media/:id/watch'], express.json({ limit: '200kb' }));

  // ---------- organizer sign-in ----------
  const site = { tickets: tickets.id, shopUrl: tickets.shopUrl, payCode: tickets.payCode, localPhoneOnly: tickets.localPhoneOnly, video: video.settings.mode };
  app.get('/api/me', async (req, res) => void res.json({ user: publicUser(await userOf(req)), site }));

  /** Tells the page whether this address is the organizer's door. Any other address looks like a missing page. */
  app.get('/api/door/:slug', async (req, res) => {
    const ip = clientIp(req);
    slow(await limits.door.peek(ip), 'Trop d’essais. Attendez quelques minutes avant de recommencer.');
    if (!safeEqual(String(req.params.slug), door)) { await limits.door.hit(ip); fail(404, 'not_found', 'Introuvable.'); }
    res.json({ ok: true });
  });

  app.post('/api/login', async (req, res) => {
    const b = loginSchema.parse(req.body), ip = clientIp(req);
    if (!safeEqual(b.door, door)) fail(404, 'not_found', 'Introuvable.');
    slow(await limits.login.peek(ip), 'Trop d’essais. Attendez quelques minutes avant de recommencer.');
    const u = await db.get<User>("SELECT * FROM users WHERE email = ? AND role = 'organizer'", b.email.trim().toLowerCase());
    const ok = await verifyPassword(b.password, u?.password_hash ?? (await decoyHash()));
    if (!u || !ok) { await limits.login.hit(ip); return fail(401, 'bad_login', 'L’adresse e-mail ou le mot de passe n’est pas correct.'); }
    await limits.login.clear(ip);
    await setSession(req, res, u.id);
    res.json({ user: publicUser(u) });
  });

  app.post('/api/logout', async (req, res) => {
    const t = readCookie(req, SESSION_COOKIE);
    if (t) await destroySession(db, t);
    res.clearCookie(SESSION_COOKIE, { path: '/' }).json({ ok: true });
  });

  // ---------- concerts and access ----------
  app.get('/api/concerts', async (req, res) => {
    const list = await db.all<Concert>("SELECT * FROM concerts WHERE status <> 'draft' ORDER BY starts_at");
    res.json({ now: Date.now(), concerts: await Promise.all(list.map((c) => forVisitor(req, c))) });
  });
  app.get('/api/concerts/:id', async (req, res) => {
    const c = await concertOr404(req.params.id);
    if (c.status === 'draft' && !await userOf(req)) fail(404, 'not_found', 'Ce concert n’existe pas.');
    res.json({ now: Date.now(), concert: await forVisitor(req, c) });
  });

  /** Step 1: name, phone and ticket reference. Creates a waiting request. */
  app.post('/api/concerts/:id/requests', async (req, res) => {
    const c = await concertOr404(req.params.id);
    if (!['scheduled', 'live'].includes(shownStatus(c.status, c.starts_at))) fail(409, 'closed', 'Les accès à ce concert sont fermés.');
    const b = requestSchema.parse(req.body);
    const phone = cleanPhone(b.phone, tickets.localPhoneOnly);
    if (tickets.id === 'sinc' && b.ticket.length < 3) fail(400, 'invalid', 'Entrez la référence de votre billet Sinc.', { field: 'ticket' });
    const mine = await accesses.pendingOf(req, c.id);
    if (mine?.status === 'waiting' && mine.phone === phone && mine.ticket === b.ticket) return void res.json({ code: mine.code });
    if (tickets.id === 'paypack' && (c.currency !== 'RWF' || c.price_cents < MIN_PAYPACK_CENTS)) fail(409, 'price', 'Le prix de ce concert n’est pas encore réglé. Contactez l’organisateur.');
    slow(Math.max(await limits.requestIp.peek(clientIp(req)), await limits.requestPhone.peek(phone)), 'Trop de demandes. Attendez quelques minutes.');
    await limits.requestIp.hit(clientIp(req)); await limits.requestPhone.hit(phone);
    const a = await accesses.create(c, { name: b.name, phone, ticket: b.ticket, ip: clientIp(req) });
    try {
      const ref = await tickets.begin({ phone, amountCents: a.amount_cents });
      if (ref) await accesses.setReference(a, ref);
    } catch (e) {
      console.error('[billets]', (e as Error).message);
      await accesses.setStatus(a, 'failed');
      return fail(502, 'payment', 'La demande de paiement n’a pas pu partir. Vérifiez le numéro et réessayez.');
    }
    setCookie(req, res, requestCookie(a.code), accesses.requestKey(a.code));
    hub.nudge(c.id);
    res.status(201).json({ code: a.code });
  });

  /** The waiting page: only for the browser that made the request. */
  const ownRequest = async (req: Request): Promise<Access> => {
    const code = String(req.params.code), key = readCookie(req, requestCookie(code)) ?? '';
    const a = await accesses.byCode(code);
    return a && safeEqual(key, accesses.requestKey(code)) ? a : fail(403, 'not_yours', 'Cette demande a été faite sur un autre appareil ou un autre navigateur.');
  };
  app.get('/api/requests/:code', async (req, res) => {
    const a = await accesses.refresh(await ownRequest(req)), c = await concertOr404(a.concert_id);
    // After "new link" only the organizer hands out the link, so that the old device cannot pick it up here.
    const link = a.status === 'paid' && a.link_version === 1 ? accesses.linkPath(a) : null;
    res.json({ status: a.status, number: a.id, name: (await accesses.user(a)).name, phone: a.phone, ticket: a.ticket, mode: a.mode, amountCents: a.amount_cents, currency: a.currency, link, used: !!a.device_hash, mine: (await accesses.viewer(req, c.id))?.access?.id === a.id, concert: publicConcert(c) });
  });
  /** Paypack only rings the bell here. What it says is not used: we ask Paypack ourselves. */
  app.post('/paypack/webhook', express.json({ limit: '32kb' }), async (req, res) => {
    if (tickets.id !== 'paypack') fail(404, 'not_found', 'Introuvable.');
    slow(limits.webhook.hit('all'), 'Trop de demandes.');
    const ref = req.body?.data?.ref ?? req.body?.ref;
    const a = typeof ref === 'string' ? await accesses.byReference(ref) : undefined;
    if (a) void await accesses.refresh(a).catch((e) => console.error('[paypack]', (e as Error).message));
    res.json({ ok: true });
  });

  /** Step 2: the personal link. Looking at it changes nothing, so a WhatsApp preview does not use it up. */
  const byLink = async (req: Request, key: unknown): Promise<Access> => {
    slow(limits.enter.hit(clientIp(req)), 'Trop d’essais. Attendez une minute.');
    const a = await accesses.byCode(String(req.params.code));
    return accesses.linkOk(a, typeof key === 'string' ? key : '') ? a : fail(403, 'bad_link', 'Ce lien n’est pas valable. Il a peut-être été remplacé par un nouveau.');
  };
  app.get('/api/access/:code', async (req, res) => {
    const a = await byLink(req, req.query.k), mine = (await accesses.ofDevice(req, a.concert_id)).access?.id === a.id;
    const state = a.status === 'blocked' ? 'blocked' : a.status !== 'paid' || a.mode !== tickets.id ? 'waiting' : mine ? 'mine' : a.device_hash ? 'used' : 'ready';
    res.json({ state, name: (await accesses.user(a)).name, organizer: !!await userOf(req), concert: publicConcert(await concertOr404(a.concert_id)) });
  });
  app.post('/api/access/:code/enter', async (req, res) => {
    const a = await byLink(req, req.body?.k);
    if (await userOf(req)) fail(409, 'organizer', 'Vous êtes connecté comme organisateur. Ouvrir ce lien ici bloquerait l’appareil du spectateur.');
    if (a.status !== 'paid') fail(403, a.status, a.status === 'blocked' ? 'Cet accès est bloqué.' : 'Cet accès n’est pas encore validé.');
    if (accesses.valid((await accesses.ofDevice(req, a.concert_id)).access) && (await accesses.ofDevice(req, a.concert_id)).access!.id === a.id) return void res.json({ concertId: a.concert_id });
    setCookie(req, res, deviceCookie(a.concert_id), await accesses.enter(a));
    hub.nudge(a.concert_id);
    res.json({ concertId: a.concert_id });
  });

  // ---------- chat ----------
  const needSeat = async (req: Request): Promise<Viewer & { u: User; c: Concert }> => {
    const c = await concertOr404(req.params.id);
    const v = await accesses.viewer(req, c.id) ?? fail(403, 'no_access', 'Il faut un accès validé pour ce concert.');
    return { ...v, u: v.user, c };
  };
  app.post('/api/concerts/:id/chat', async (req, res) => {
    const { u, c } = await needSeat(req);
    const body = line(300).pipe(z.string().min(1, 'Écrivez d’abord un message.')).parse(req.body?.body);
    const now = Date.now();
    if (u.role !== 'organizer') {
      if (u.chat_banned) fail(403, 'banned', 'L’organisateur a coupé votre chat.');
      if (c.status === 'ended' || c.status === 'cancelled') fail(403, 'chat_closed', 'Le concert est terminé, le chat est fermé.');
      if (!c.chat_enabled) fail(403, 'chat_off', 'Le chat est coupé pour le moment.');
      const mute = await db.get<{ until: number }>('SELECT until FROM mutes WHERE concert_id = ? AND user_id = ? AND until > ?', c.id, u.id, now);
      if (mute) fail(403, 'muted', 'L’organisateur a coupé votre chat pour quelques minutes.', { until: mute.until });
      const last = await db.get<{ at: number | null }>('SELECT MAX(created_at) AS at FROM messages WHERE concert_id = ? AND user_id = ?', c.id, u.id);
      const wait = Math.max(2, c.slow_mode) * 1000 - (now - (last?.at ?? 0));
      slow(wait, 'Attendez {n} s avant le prochain message.', { n: Math.ceil(wait / 1000) });
    }
    const r = (await db.get<{ id: number }>('INSERT INTO messages (concert_id, user_id, body, created_at) VALUES (?,?,?,?) RETURNING id', c.id, u.id, body, now))!;
    hub.nudge(c.id);
    res.status(201).json({ id: r.id });
  });

  /** The same information as the live connection, for browsers or networks that block WebSockets. */
  app.get('/api/concerts/:id/room', async (req, res) => {
    const { u, c, access } = await needSeat(req);
    if (access) await hub.seen(access.id);
    res.json(await hub.snapshot(c.id, { user: u, access }, u.role === 'organizer' && req.query.studio === '1'));
  });

  // ---------- media: every request passes the ticket check here ----------
  const quality = (v: unknown): Quality => (v === 'low' ? 'low' : 'high');
  const sdp = express.text({ type: 'application/sdp', limit: '64kb' });

  /** Connections opened with the stream key, so that a new key can end exactly those. */
  const keySessions = new Set<string>();
  /** Open pictures per viewer, so that a blocked access loses the picture at once and not only the page. */
  const pictures = new Map<number, Set<string>>();
  const closePicture = (address: string) => fetch(`http://127.0.0.1:${cfg.mtx!.webrtc}/${address}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => {});
  const cut = async (rows: { session: string; mids: string }[]) => {
    for (let i = 0; i < rows.length; i += 20) await Promise.allSettled(rows.slice(i, i + 20).map((p) => realtime!.cut(p.session, p.mids.split(','))));
  };
  accesses.onRevoke = async (a) => {
    hub.nudge(a.concert_id);
    if (realtime) {
      const open = await db.all<{ session: string; mids: string }>('SELECT session, mids FROM pictures WHERE user_id = ?', a.user_id);
      await db.run('DELETE FROM pictures WHERE user_id = ?', a.user_id);
      await cut(open);
    }
    for (const address of pictures.get(a.user_id) ?? []) void closePicture(address);
    pictures.delete(a.user_id);
  };
  accesses.onChange = (id) => hub.nudge(id);
  // Ending a show stops the camera on the service itself, and with it the picture of everybody.
  shows.cutCamera = async (c) => {
    if (!realtime) return;
    await db.run('UPDATE concerts SET cam_session = NULL, cam_seen = NULL, cam_info = NULL WHERE id = ?', c.id);
    if (c.cam_session) await cut([{ session: c.cam_session, mids: '0,1' }]);
    await db.run('DELETE FROM pictures WHERE concert_id = ?', c.id);
  };

  /** Forwards one WebRTC handshake to the video engine and rewrites the session address to ours. */
  async function handshake(req: Request, res: Response, kind: 'whip' | 'whep', name: string, sessionUrl: (secret: string) => string, viewer?: Viewer) {
    if (kind === 'whip') shows.connecting.set(String(req.params.id), Date.now());
    if (typeof req.body !== 'string' || !req.body.startsWith('v=0')) fail(400, 'bad_sdp', 'La demande de connexion n’est pas valable.');
    if (!media.ready || !cfg.mtx) return fail(503, 'engine_down', 'Le système vidéo redémarre. Réessayez dans un instant.');
    const r = await fetch(`http://127.0.0.1:${cfg.mtx.webrtc}/${name}/${kind}`, {
      method: 'POST', headers: { 'content-type': 'application/sdp', authorization: `Bearer ${(media as unknown as { secret: string }).secret}` },
      body: req.body as string, signal: AbortSignal.timeout(15_000),
    }).catch(() => fail(503, 'engine_down', 'Le système vidéo ne répond pas. Réessayez dans un instant.'));
    const answer = await r.text();
    if (r.status !== 201) {
      if (r.status === 404) fail(404, 'no_signal', 'Il n’y a pas encore d’image.');
      fail(502, 'media_error', 'Le système vidéo a refusé la connexion.');
    }
    const secret = new URL(r.headers.get('location') ?? '', 'http://x').pathname.split('/').pop() ?? '';
    for (const h of ['etag', 'id', 'accept-patch', 'link']) { const v = r.headers.get(h); if (v) res.set(h, v); }
    if (viewer?.access) {
      const address = `${name}/${kind}/${secret}`;
      // The access may have been blocked while the engine was answering.
      if (!await accesses.stillValid(viewer.access.id, viewer.access.link_version)) { void closePicture(address); fail(403, 'no_access', 'Cet accès n’est plus valable.'); }
      let open = pictures.get(viewer.user.id);
      if (!open) pictures.set(viewer.user.id, (open = new Set()));
      open.add(address);
    }
    res.status(201).set({ 'Content-Type': 'application/sdp', Location: sessionUrl(secret) }).send(answer);
    return r.headers.get('id');
  }
  async function hangUp(req: Request, res: Response, kind: 'whip' | 'whep', name: string) {
    const secret = String(req.params.secret);
    if (!/^[0-9a-f-]{36}$/.test(secret)) return fail(404, 'not_found', 'Connexion inconnue.');
    for (const open of pictures.values()) open.delete(`${name}/${kind}/${secret}`);
    if (cfg.mtx) await closePicture(`${name}/${kind}/${secret}`);
    res.status(200).end();
  }

  /** Fans only get the picture during the show. The organizer can also check it beforehand. */
  const needStream = async (req: Request) => {
    const seat = await needSeat(req);
    if (seat.u.role !== 'organizer' && seat.c.status !== 'live') fail(403, 'not_live', 'Le concert n’est pas en direct.');
    return seat;
  };
  app.post('/media/:id/whep', sdp, async (req, res) => {
    const seat = await needStream(req), { u, c } = seat;
    slow(limits.watch.hit(String(u.id)), 'Trop d’essais de connexion. Attendez une minute.');
    const q = quality(req.query.q);
    await handshake(req, res, 'whep', mediaPath(c.id, q), (s) => `/media/${c.id}/whep/${s}?q=${q}`, seat);
  });
  app.delete('/media/:id/whep/:secret', async (req, res) => {
    const { c } = await needSeat(req);
    return hangUp(req, res, 'whep', mediaPath(c.id, quality(req.query.q)));
  });

  // The same gate for the online service: check the access, then ask the service for this one viewer.
  /** Above this many people everybody new gets the smaller picture, to stay inside the free allowance. */
  const FULL_PICTURE = 200;
  const answerSchema = z.object({ sdp: z.string().min(10).max(60_000).startsWith('v=0') });
  app.post('/media/:id/watch', async (req, res) => {
    const { u, c, access } = await needStream(req);
    slow(limits.watch.hit(String(u.id)), 'Trop d’essais de connexion. Attendez une minute.');
    if (!realtime) return fail(404, 'not_found', 'Introuvable.');
    if (!hub.stream(c).signal) fail(404, 'no_signal', 'Il n’y a pas encore d’image.');
    const w = await realtime.watch(c.cam_session!, req.body?.low === true || (await hub.viewers(c.id)) > FULL_PICTURE);
    if (access) {
      const now = Date.now();
      await db.run('DELETE FROM pictures WHERE user_id = ? AND created_at < ?', u.id, now - 12 * 3600_000);
      await db.run('INSERT INTO pictures (session, concert_id, user_id, mids, created_at) VALUES (?,?,?,?,?)', w.session, c.id, u.id, w.mids.join(','), now);
      // The access may have been blocked while the service was answering.
      if (!await accesses.stillValid(access.id, access.link_version)) { await cut([{ session: w.session, mids: w.mids.join(',') }]); fail(403, 'no_access', 'Cet accès n’est plus valable.'); }
    }
    res.status(201).json({ session: w.session, sdp: w.sdp });
  });
  app.post('/media/:id/watch/:session', async (req, res) => {
    const { u, access } = await needStream(req);
    const { sdp } = answerSchema.parse(req.body), session = String(req.params.session);
    if (!realtime || (access && !await db.get('SELECT 1 one FROM pictures WHERE session = ? AND user_id = ?', session, u.id))) return fail(404, 'not_found', 'Introuvable.');
    await realtime.answer(session, sdp);
    res.json({ ok: true });
  });

  app.get('/media/:id/hls/:q/:file', async (req, res) => {
    const { c } = await needStream(req);
    const file = String(req.params.file);
    if (!/^[\w.-]+\.(m3u8|mp4|m4s|ts)$/.test(file) || !cfg.mtx) return fail(404, 'not_found', 'Introuvable.');
    const upstream = http.get({
      host: '127.0.0.1', port: cfg.mtx.hls, path: `/${mediaPath(c.id, quality(req.params.q))}/${file}${new URL(req.url, 'http://x').search}`,
      headers: { authorization: `Bearer ${(media as unknown as { secret: string }).secret}` }, timeout: 15_000,
    }, (up) => {
      res.status(up.statusCode ?? 502);
      if (up.headers['content-type']) res.set('Content-Type', up.headers['content-type']);
      if (up.headers['content-length']) res.set('Content-Length', up.headers['content-length']);
      if (up.headers['content-encoding']) res.set('Content-Encoding', String(up.headers['content-encoding']));
      up.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => (res.headersSent ? res.destroy() : void res.status(502).json({ error: { code: 'media_error', message: 'Le système vidéo ne répond pas. Réessayez dans un instant.' } })));
    res.on('close', () => upstream.destroy());
  });

  app.get('/api/concerts/:id/replay', async (req, res) => {
    const { u, c } = await needSeat(req);
    if (c.replay_status !== 'ready' || (!c.replay_enabled && u.role !== 'organizer')) fail(404, 'no_replay', 'Il n’y a pas de rediffusion pour ce concert.');
    const parts = await db.all<{ part: number; seconds: number; bytes: number }>('SELECT part, seconds, bytes FROM replay_parts WHERE concert_id = ? ORDER BY part', c.id);
    res.json({ parts: parts.map((p) => ({ ...p, url: `/media/${c.id}/replay/${p.part}` })) });
  });
  app.get('/media/:id/replay/:part', async (req, res) => {
    const { u, c } = await needSeat(req);
    if (!c.replay_enabled && u.role !== 'organizer') fail(404, 'no_replay', 'Il n’y a pas de rediffusion pour ce concert.');
    const p = await db.get<{ file: string }>('SELECT file FROM replay_parts WHERE concert_id = ? AND part = ?', c.id, Number(req.params.part) || 0);
    if (!p) return fail(404, 'not_found', 'Introuvable.');
    res.type('video/mp4').sendFile(path.join(cfg.dataDir, p.file), { cacheControl: false });
  });

  // ---------- professional cameras: OBS over WHIP with the stream key ----------
  const keyConcert = async (req: Request): Promise<Concert> => {
    slow(limits.whip.hit(clientIp(req)), 'Trop d’essais de connexion. Attendez une minute.');
    const c = await shows.get(String(req.params.id));
    const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!c || !key || !safeEqual(key, c.stream_key)) return fail(401, 'bad_key', 'La clé de diffusion n’est pas correcte.');
    return c;
  };
  const canPublish = (c: Concert) => { if (c.status !== 'scheduled' && c.status !== 'live') fail(409, 'not_open', 'Ce concert n’est pas ouvert à la diffusion.'); };
  app.post('/whip/:id', sdp, async (req, res) => {
    const c = await keyConcert(req);
    canPublish(c);
    const session = await handshake(req, res, 'whip', mediaPath(c.id), (s) => `/whip/${c.id}/${s}`);
    if (session) keySessions.add(session);
  });
  app.delete('/whip/:id/:secret', async (req, res) => hangUp(req, res, 'whip', mediaPath((await keyConcert(req)).id)));

  // ---------- studio ----------
  const studio = express.Router();
  app.use('/api/studio', async (req, _res, next) => { await needOrganizer(req); next(); }, studio);

  studio.get('/info', async (_req, res) => void res.json({ publicUrl: cfg.publicUrl, lan: lanAddresses(), httpPort: cfg.httpPort, httpsPort: cfg.httpsPort, rtmpPort: cfg.rtmpPort, online: cfg.online, engine: media.ready }));
  studio.get('/concerts', async (_req, res) => void res.json({ concerts: await Promise.all((await db.all<Concert>('SELECT * FROM concerts ORDER BY starts_at DESC')).map(studioConcert)) }));
  studio.get('/concerts/:id', async (req, res) => void res.json({ concert: await studioConcert(await concertOr404(req.params.id)) }));

  studio.post('/concerts', async (req, res) => {
    const b = concertSchema.parse(req.body);
    if (b.status === 'live' || b.status === 'ended') fail(400, 'bad_status', 'Un nouveau concert commence comme brouillon ou annoncé.');
    const id = randomId(10);
    await db.run('INSERT INTO concerts (id, title, description, venue, starts_at, price_cents, currency, status, stream_key, auto_start, record_enabled, replay_enabled, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, b.title, b.description, b.venue, b.startsAt, b.priceCents, b.currency, b.status, newStreamKey(), +b.autoStart, +b.recordEnabled, +b.replayEnabled, Date.now());
    res.status(201).json({ concert: await studioConcert((await shows.get(id))!) });
  });
  studio.put('/concerts/:id', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const b = concertSchema.parse(req.body);
    // Live and ended are reached with the Start and End buttons, not by editing.
    const fixed = c.status === 'live' || c.status === 'ended';
    if (b.status !== c.status && (fixed || b.status === 'live' || b.status === 'ended')) fail(409, 'bad_status', 'Utilisez les boutons du direct pour changer cet état.');
    await db.run('UPDATE concerts SET title=?, description=?, venue=?, starts_at=?, price_cents=?, currency=?, status=?, auto_start=?, record_enabled=?, replay_enabled=? WHERE id=?',
      b.title, b.description, b.venue, b.startsAt, b.priceCents, b.currency, b.status, +b.autoStart, +b.recordEnabled, +b.replayEnabled, c.id);
    if (c.status === 'live' && b.recordEnabled !== !!c.record_enabled) await media.setRecording(c.id, b.recordEnabled);
    hub.nudge(c.id);
    res.json({ concert: await studioConcert((await shows.get(c.id))!) });
  });
  studio.delete('/concerts/:id', async (req, res) => {
    const c = await concertOr404(req.params.id);
    if (c.status !== 'draft' || await db.get('SELECT 1 FROM accesses WHERE concert_id = ?', c.id)) fail(409, 'in_use', 'Seul un brouillon sans demande peut être supprimé. Annulez plutôt le concert.');
    await db.tx(async (tx) => {
      for (const t of ['messages', 'mutes', 'views', 'samples', 'replay_parts', 'pictures']) await tx.run(`DELETE FROM ${t} WHERE concert_id = ?`, c.id);
      await tx.run('DELETE FROM concerts WHERE id = ?', c.id);
    });
    if (c.cover) await db.run('DELETE FROM files WHERE name = ?', c.cover);
    res.json({ ok: true });
  });
  studio.put('/concerts/:id/cover', express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '4mb' }), async (req, res) => {
    const c = await concertOr404(req.params.id);
    const buf = req.body as unknown;
    const type = Buffer.isBuffer(buf) ? IMAGE_TYPES.find(([, test]) => test(buf)) : undefined;
    if (!type) return fail(415, 'bad_image', 'Choisissez une image JPG, PNG ou WebP de 4 Mo au plus.');
    const name = `${c.id}-${randomId(8)}.${type[0]}`;
    await db.run('INSERT INTO files (name, type, data) VALUES (?,?,?)', name, `image/${type[0] === 'jpg' ? 'jpeg' : type[0]}`, buf as Buffer);
    await db.run('UPDATE concerts SET cover = ? WHERE id = ?', name, c.id);
    if (c.cover) await db.run('DELETE FROM files WHERE name = ?', c.cover);
    res.json({ concert: await studioConcert((await shows.get(c.id))!) });
  });
  studio.delete('/concerts/:id/cover', async (req, res) => {
    const c = await concertOr404(req.params.id);
    if (c.cover) await db.run('DELETE FROM files WHERE name = ?', c.cover);
    await db.run('UPDATE concerts SET cover = NULL WHERE id = ?', c.id);
    res.json({ concert: await studioConcert((await shows.get(c.id))!) });
  });

  studio.post('/concerts/:id/start', async (req, res) => void res.json({ concert: await studioConcert(await shows.start(String(req.params.id))) }));
  studio.post('/concerts/:id/end', async (req, res) => void res.json({ concert: await studioConcert(await shows.end(String(req.params.id))) }));
  studio.post('/concerts/:id/back', async (req, res) => void res.json({ concert: await studioConcert(await shows.back(String(req.params.id))) }));
  studio.post('/concerts/:id/postpone', async (req, res) => {
    const c = await concertOr404(req.params.id);
    if (c.status !== 'scheduled' && c.status !== 'draft') fail(409, 'bad_status', 'Le concert a déjà commencé.');
    await db.run('UPDATE concerts SET starts_at = starts_at + ? WHERE id = ?', 15 * 60_000, c.id);
    hub.nudge(c.id);
    res.json({ concert: await studioConcert((await shows.get(c.id))!) });
  });
  studio.get('/concerts/:id/signal', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const online = hub.health(c).online;
    const r = video.studio ? { ok: online, message: online ? 'Le signal vidéo arrive.' : 'Aucune image n’arrive pour le moment.' } : await video.test();
    const lang = langOfHeader(req.headers['accept-language']);
    res.json({ ok: r.ok, message: translate(lang, r.message, 'vars' in r ? r.vars : undefined) });
  });
  studio.post('/concerts/:id/key', async (req, res) => {
    const c = await concertOr404(req.params.id);
    await db.run('UPDATE concerts SET stream_key = ? WHERE id = ?', newStreamKey(), c.id);
    // Whoever is using the old key is disconnected and cannot come back with it.
    const now = media.state(mediaPath(c.id));
    if (now?.source === 'rtmp' || (now?.sourceId && keySessions.has(now.sourceId))) await media.kick(mediaPath(c.id), 'publisher');
    res.json({ concert: await studioConcert((await shows.get(c.id))!) });
  });
  studio.post('/concerts/:id/whip', sdp, async (req, res) => {
    const c = await concertOr404(req.params.id);
    canPublish(c);
    const q = quality(req.query.q);
    // An automatic reconnect must not push out another camera that has taken over in the meantime.
    const now = media.state(mediaPath(c.id));
    if (q === 'high' && req.query.reconnect !== undefined && now?.online && now.sourceId !== req.query.reconnect) fail(409, 'taken_over', 'Une autre caméra envoie déjà l’image.');
    await handshake(req, res, 'whip', mediaPath(c.id, q), (s) => `/api/studio/concerts/${c.id}/whip/${s}?q=${q}`);
  });
  /** The Studio sends its camera through the online service. */
  studio.post('/concerts/:id/camera', async (req, res) => {
    const c = await concertOr404(req.params.id);
    canPublish(c);
    const b = answerSchema.extend({ video: z.string().max(8), audio: z.string().max(8), reconnect: z.string().max(100).optional() }).parse(req.body);
    if (!realtime) return fail(503, 'no_video', 'Le service vidéo n’est pas encore connecté au site.');
    // An automatic reconnect must not push out another camera that has taken over in the meantime.
    if (b.reconnect !== undefined && hub.stream(c).signal && c.cam_session !== b.reconnect) fail(409, 'taken_over', 'Une autre caméra envoie déjà l’image.');
    const p = await realtime.publish(b.sdp, b);
    res.status(201).json({ session: p.session, sdp: p.sdp });
  });
  /** Said when the camera is connected, and then every few seconds. Fans are told as soon as it is there. */
  studio.put('/concerts/:id/camera', async (req, res) => {
    const c = await concertOr404(req.params.id);
    canPublish(c);
    const b = z.object({ session: z.string().min(8).max(100), first: z.boolean().default(false), kbps: z.number().min(0).max(100_000), width: z.number().min(0).max(8000), height: z.number().min(0).max(8000), lost: z.number().nullable() }).parse(req.body);
    if (!b.first && c.cam_session !== b.session && hub.stream(c).signal) fail(409, 'taken_over', 'Une autre caméra envoie déjà l’image.');
    const before = c.cam_session;
    await db.run('UPDATE concerts SET cam_session = ?, cam_seen = ?, cam_info = ? WHERE id = ?', b.session, Date.now(), JSON.stringify({ kbps: Math.round(b.kbps), width: b.width, height: b.height, lost: b.lost }), c.id);
    if (before !== b.session) { hub.nudge(c.id); if (before && b.first) void cut([{ session: before, mids: '0,1' }]); }
    if (c.auto_start && c.status === 'scheduled') await shows.start(c.id);
    res.json({ ok: true });
  });
  studio.delete('/concerts/:id/camera/:session', async (req, res) => {
    const done = await db.run('UPDATE concerts SET cam_session = NULL, cam_seen = NULL, cam_info = NULL WHERE id = ? AND cam_session = ?', String(req.params.id), String(req.params.session));
    if (done) hub.nudge(String(req.params.id));
    res.json({ ok: true });
  });
  studio.delete('/concerts/:id/whip/:secret', async (req, res) => hangUp(req, res, 'whip', mediaPath((await concertOr404(req.params.id)).id, quality(req.query.q))));

  // chat moderation
  studio.delete('/concerts/:id/messages/:mid', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const mid = Number(req.params.mid) || 0;
    const r = await db.run('UPDATE messages SET deleted_at = ? WHERE id = ? AND concert_id = ? AND deleted_at IS NULL', Date.now(), mid, c.id);
    if (!r) fail(404, 'not_found', 'Ce message est déjà supprimé.');
    if (c.pinned_message_id === mid) await db.run('UPDATE concerts SET pinned_message_id = NULL WHERE id = ?', c.id);
    hub.nudge(c.id);
    res.json({ ok: true });
  });
  studio.put('/concerts/:id/pin', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const { messageId } = z.object({ messageId: z.number().int().nullable() }).parse(req.body);
    if (messageId !== null && !await db.get('SELECT 1 FROM messages WHERE id = ? AND concert_id = ? AND deleted_at IS NULL', messageId, c.id)) fail(404, 'not_found', 'Ce message n’existe plus.');
    await db.run('UPDATE concerts SET pinned_message_id = ? WHERE id = ?', messageId, c.id);
    hub.nudge(c.id);
    res.json({ ok: true });
  });
  studio.put('/concerts/:id/chat', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const b = z.object({ enabled: z.boolean(), slow: z.number().int().min(0).max(300) }).parse(req.body);
    await db.run('UPDATE concerts SET chat_enabled = ?, slow_mode = ? WHERE id = ?', +b.enabled, b.slow, c.id);
    hub.nudge(c.id);
    res.json({ ok: true });
  });
  const fanOr404 = async (id: unknown): Promise<User> => {
    const u = await db.get<User>('SELECT * FROM users WHERE id = ?', Number(id) || 0) ?? fail(404, 'not_found', 'Cette personne n’existe pas.');
    if (u.role === 'organizer') fail(400, 'organizer', 'On ne peut pas couper le chat de l’organisateur.');
    return u;
  };
  studio.post('/concerts/:id/mute', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const b = z.object({ userId: z.number().int(), minutes: z.number().int().min(0).max(1440) }).parse(req.body);
    const u = await fanOr404(b.userId);
    const until = Date.now() + b.minutes * 60_000;
    if (b.minutes) await db.run('INSERT INTO mutes (concert_id, user_id, until) VALUES (?,?,?) ON CONFLICT (concert_id, user_id) DO UPDATE SET until = excluded.until', c.id, u.id, until);
    else await db.run('DELETE FROM mutes WHERE concert_id = ? AND user_id = ?', c.id, u.id);
    await hub.touch(u.id);
    hub.nudge(c.id);
    res.json({ ok: true });
  });
  studio.post('/concerts/:id/ban', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const b = z.object({ userId: z.number().int(), banned: z.boolean() }).parse(req.body);
    const u = await fanOr404(b.userId);
    await db.run('UPDATE users SET chat_banned = ? WHERE id = ?', +b.banned, u.id);
    if (b.banned) {
      await db.run('UPDATE messages SET deleted_at = ? WHERE concert_id = ? AND user_id = ? AND deleted_at IS NULL', Date.now(), c.id, u.id);
      await db.run('UPDATE concerts SET pinned_message_id = NULL WHERE id = ? AND pinned_message_id IN (SELECT id FROM messages WHERE user_id = ?)', c.id, u.id);
    }
    await hub.touch(u.id);
    hub.nudge(c.id);
    res.json({ ok: true });
  });

  // statistics
  studio.get('/concerts/:id/stats', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const one = async <T>(sql: string) => (await db.get<T>(sql, c.id))!;
    const samples = await db.all<{ at: number; viewers: number }>('SELECT at, viewers FROM samples WHERE concert_id = ? ORDER BY at', c.id);
    const step = Math.max(1, Math.ceil(samples.length / 240));
    const series: { at: number; viewers: number }[] = [];
    // Keep the highest value of each group so that a short peak stays visible.
    for (let i = 0; i < samples.length; i += step) { const g = samples.slice(i, i + step); series.push({ at: g[0].at, viewers: Math.max(...g.map((s) => s.viewers)) }); }
    const views = await one<{ people: number; ms: number }>('SELECT COUNT(DISTINCT user_id) people, COALESCE(SUM(last_at - started_at), 0) ms FROM views WHERE concert_id = ?');
    const sales = await one<{ sold: number; cents: number }>("SELECT COUNT(*) sold, COALESCE(SUM(amount_cents), 0) cents FROM accesses WHERE concert_id = ? AND status IN ('paid','blocked')");
    res.json({
      viewers: await hub.viewers(c.id), peak: samples.reduce((m, s) => Math.max(m, s.viewers), c.status === 'live' ? await hub.viewers(c.id) : 0), series, reactions: hub.counts(c),
      messages: (await one<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE concert_id = ? AND deleted_at IS NULL')).n,
      requests: (await one<{ n: number }>('SELECT COUNT(*) n FROM accesses WHERE concert_id = ?')).n,
      // Sinc keeps the money and the amounts, so there is nothing to add up here.
      valid: sales.sold, revenueCents: tickets.id === 'sinc' ? null : sales.cents, currency: c.currency,
      watched: views.people, avgWatchSeconds: views.people ? Math.round(views.ms / views.people / 1000) : 0,
    });
  });
  interface Row extends Access { name: string; ms: number; messages: number; chat_banned: number }
  const rows = async (c: Concert) => await db.all<Row>(`
    SELECT a.*, u.name, u.chat_banned,
      (SELECT COALESCE(SUM(last_at - started_at), 0) FROM views v WHERE v.user_id = u.id) ms,
      (SELECT COUNT(*) FROM messages m WHERE m.user_id = u.id AND m.deleted_at IS NULL) messages
    FROM accesses a JOIN users u ON u.id = a.user_id WHERE a.concert_id = ? ORDER BY a.id DESC`, c.id);
  const ticketKey = (t: string) => t.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
  studio.get('/concerts/:id/accesses', async (req, res) => {
    const c = await concertOr404(req.params.id), list = await rows(c), recent = Date.now() - PRESENT_MS;
    // The same ticket presented more than once is the first thing the organizer has to see.
    const count = new Map<string, number>();
    for (const a of list) { const k = ticketKey(a.ticket); if (k && a.status !== 'failed') count.set(k, (count.get(k) ?? 0) + 1); }
    res.json({ accesses: list.map((a) => ({
      id: a.id, uid: a.user_id, name: a.name, phone: a.phone, ticket: a.ticket, status: a.status, mode: a.mode, createdAt: a.created_at, paidAt: a.paid_at,
      amountCents: a.amount_cents, currency: a.currency, reference: a.reference, sameTicket: a.status === 'failed' ? 0 : (count.get(ticketKey(a.ticket)) ?? 1) - 1,
      link: a.status === 'paid' ? accesses.linkPath(a) : null, version: a.link_version, device: !!a.device_hash, here: (a.seen_at ?? 0) > recent,
      watchSeconds: Math.round(a.ms / 1000), messages: a.messages, chatBlocked: !!a.chat_banned,
    })) });
  });
  const accessOr404 = async (req: Request): Promise<Access> => {
    const a = await accesses.byId(Number(req.params.aid) || 0);
    return a && a.concert_id === req.params.id ? a : fail(404, 'not_found', 'Cet accès n’existe pas.');
  };
  studio.post('/concerts/:id/accesses/:aid/status', async (req, res) => {
    const { status } = z.object({ status: z.enum(['paid', 'failed', 'blocked']) }).parse(req.body);
    await accesses.setStatus(await accessOr404(req), status);
    res.json({ ok: true });
  });
  studio.post('/concerts/:id/accesses/:aid/new-link', async (req, res) => {
    await accesses.newLink(await accessOr404(req));
    res.json({ ok: true });
  });
  /** One person per line: name, phone, ticket. Good lines are created, bad ones are reported. */
  studio.post('/concerts/:id/accesses', async (req, res) => {
    const c = await concertOr404(req.params.id);
    const { lines } = z.object({ lines: z.string().max(150_000) }).parse(req.body);
    const all = lines.split(/\r?\n/).map((text, i) => ({ text: text.trim(), line: i + 1 })).filter((l) => l.text);
    if (all.length > 500) fail(400, 'too_long', 'La liste est limitée à 500 lignes.');
    const lang = langOfHeader(req.headers['accept-language']), errors: { line: number; text: string; message: string }[] = [];
    const known = new Set((await rows(c)).filter((a) => a.status === 'paid').map((a) => `${a.phone}|${ticketKey(a.ticket)}`));
    let created = 0;
    for (const { text, line: n } of all) {
      const [name = '', phone = '', ...rest] = text.split(/\s*[,;\t]\s*/);
      if (n === 1 && !/\d/.test(text)) continue; // a heading
      try {
        const b = requestSchema.parse({ name, phone, ticket: rest.join(' ').trim() });
        const p = cleanPhone(b.phone, false), key = `${p}|${ticketKey(b.ticket)}`;
        if (known.has(key)) fail(409, 'known', 'Cette personne a déjà un accès avec ce billet.');
        await accesses.create(c, { name: b.name, phone: p, ticket: b.ticket, ip: '', status: 'paid' });
        known.add(key); created++;
      } catch (e) {
        const message = e instanceof HttpError ? e.message : e instanceof z.ZodError && e.issues[0].path[0] === 'name' ? 'Entrez votre nom.' : 'Écrivez : nom, téléphone, billet.';
        errors.push({ line: n, text: text.slice(0, 80), message: translate(lang, message) });
      }
    }
    if (created) hub.nudge(c.id);
    res.json({ created, errors });
  });
  studio.get('/concerts/:id/accesses.csv', async (req, res) => {
    const c = await concertOr404(req.params.id), lang = langOfHeader(req.headers['accept-language']), t = (x: string) => translate(lang, x);
    // A leading = + - @ would run as a formula in Excel, so such cells get a quote mark in front.
    const cell = (v: string | number) => { let s = String(v); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return `"${s.replaceAll('"', '""')}"`; };
    const names = { waiting: t('En attente'), paid: t('Validé'), failed: t('Refusé'), blocked: t('Bloqué') };
    const local = new Intl.DateTimeFormat('sv-SE', { timeZone: TIME_ZONE, dateStyle: 'short', timeStyle: 'short' });
    const table = [[t('Commande'), t('Nom'), t('Téléphone'), t('Billet'), t('État'), t('Demandé le (heure de Kigali)'), t('Minutes regardées'), t('Messages')],
      ...(await rows(c)).map((a) => [a.id, a.name, a.phone, a.ticket, names[a.status], local.format(a.created_at), (a.ms / 60_000).toFixed(1), a.messages])];
    res.type('text/csv; charset=utf-8').attachment(`acces-${c.id}.csv`).send('\ufeff' + table.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n');
  });

  app.use('/api', () => fail(404, 'not_found', 'Introuvable.'));
  app.use('/media', () => fail(404, 'not_found', 'Introuvable.'));

  // ---------- files ----------
  app.get('/uploads/:name', async (req, res) => {
    const f = await db.get<{ type: string; data: Uint8Array }>('SELECT type, data FROM files WHERE name = ?', String(req.params.name));
    if (!f) return fail(404, 'not_found', 'Introuvable.');
    res.set('Cache-Control', 'public, max-age=2592000, immutable').type(f.type).send(Buffer.from(f.data));
  });
  app.get('/lion-story-ca.crt', async (_req, res) => {
    const file = path.join(cfg.dataDir, 'tls', 'ca.crt');
    if (!fs.existsSync(file)) return fail(404, 'not_found', 'Introuvable.');
    res.type('application/x-x509-ca-cert').send(fs.readFileSync(file));
  });
  app.use('/assets', express.static(path.join(cfg.distDir, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
  app.use(express.static(cfg.distDir, { index: false }));
  app.get('/{*page}', async (_req, res) => {
    const page = path.join(cfg.distDir, 'index.html');
    if (!fs.existsSync(page)) return void res.status(503).type('text').send('The pages are not built yet. Run: npm run build');
    res.type('html').send(fs.readFileSync(page));
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const say = (text: string, vars?: Vars) => translate(langOfHeader(req.headers['accept-language']), text, vars);
    const send = (status: number, code: string, message: string, extra?: object) => void res.status(status).json({ error: { code, message, ...extra } });
    if (err instanceof HttpError) { const { vars, ...extra } = (err.extra ?? {}) as { vars?: Vars }; return send(err.status, err.code, say(err.message, vars), extra); }
    if (err instanceof ShowError) return send(err.code === 'not_found' ? 404 : 409, err.code, say(err.message, err.vars));
    if (err instanceof z.ZodError) {
      const { path: at, message } = err.issues[0];
      return send(400, 'invalid', say(message), { field: at.join('.') });
    }
    const status = (err as { status?: number })?.status;
    if (status && status >= 400 && status < 500) return send(status, 'bad_request', say(status === 413 ? 'Le fichier est trop lourd.' : 'La demande n’est pas valable.'));
    const ref = crypto.randomBytes(4).toString('hex');
    console.error(`[error ${ref}]`, err);
    send(500, 'server', say('Un problème est survenu sur le serveur (référence {ref}).', { ref }));
  });
  return app;
}
