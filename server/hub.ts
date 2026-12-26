import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { markOf, shortName, type Accesses, type Viewer } from './access.ts';
import { marks, type Access, type Concert, type Db, type User } from './db.ts';
import { mediaPath, offline, type Media } from './media.ts';
import { RateLimiter, sameOrigin } from './security.ts';
import type { Video } from './video.ts';

export const REACTIONS = ['hearts', 'claps', 'flames'] as const;
export type Counts = Record<(typeof REACTIONS)[number], number>;
/** One batch every two seconds, with at most 15 of each kind. */
const BATCH_MAX = 15, BATCH_MS = 2000;
/** Close code that tells the page: your access is no longer valid. */
export const REFUSED = 4403;
const LOOK_MS = 1500, SAMPLE_MS = 5000;
/** A fan counts as present this long after the last sign of life. */
export const PRESENT_MS = 40_000;
/** The Studio reports every four seconds while it sends. */
const CAMERA_MS = 12_000;

interface Client { ws: WebSocket; user: User; access: { id: number; version: number } | null; studio: boolean; concertId: string; playing: boolean; alive: boolean; view: number | null; /** News that arrived while the first picture of the room was being read. */ early: string[] | null }
export interface PublicMessage { id: number; at: number; name: string; organizer: boolean; body: string; uid?: number }
interface MessageRow { id: number; created_at: number; name: string; role: string; body: string; user_id: number }
/** What this server last told the people in a room. The database is the truth; differences are sent. */
interface Told { stream: string; counts: Counts; chat: string; pinned: number | null; ids: Set<number>; last: number; viewers: number; waiting: number; changed: number }

/**
 * Live rooms. Several servers can hold people of the same show at once (online), so nothing important lives in memory:
 * every room looks at the database about every 1.5 seconds, and at once after a change made here.
 */
export class Hub {
  #db: Db; #media: Media; #accesses: Accesses; #video: Video;
  #wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  #rooms = new Map<string, Set<Client>>();
  #told = new Map<string, Told>();
  #batches = new RateLimiter(1, BATCH_MS - 300); // a little slack for uneven networks
  #timers: NodeJS.Timeout[] = [];
  #looking = new Map<string, Promise<void>>();
  #again = new Set<string>();

  constructor(db: Db, media: Media, accesses: Accesses, video: Video) {
    this.#db = db; this.#media = media; this.#accesses = accesses; this.#video = video;
    media.on('path', (name) => { const id = /^live\/([a-z0-9]{10})/.exec(name)?.[1]; if (id) this.nudge(id); });
    media.on('tick', () => { for (const id of this.#rooms.keys()) void this.#health(id); });
    this.#timers.push(
      setInterval(() => { for (const id of this.#rooms.keys()) this.nudge(id); }, LOOK_MS),
      setInterval(() => void this.sample().catch(this.#log), SAMPLE_MS),
      setInterval(() => void this.#heartbeat().catch(this.#log), 15_000),
    );
    if (!video.local) this.#timers.push(setInterval(() => { for (const id of this.#rooms.keys()) void this.#health(id); }, 2000));
    for (const t of this.#timers) t.unref();
  }
  #log = (e: Error) => console.error('[salle]', e.message);

  async close() {
    this.#timers.forEach(clearInterval);
    for (const c of this.#clients()) await this.#setPlaying(c, false).catch(() => {});
    for (const c of this.#wss.clients) c.terminate();
    this.#wss.close();
    await Promise.allSettled([...this.#looking.values()]);
  }
  *#clients() { for (const room of this.#rooms.values()) yield* room; }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const refuse = (code: string) => socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`);
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/ws') return refuse('404 Not Found');
      if (!sameOrigin(req)) return refuse('403 Forbidden');
      const concert = await this.#concert(url.searchParams.get('concert') ?? '');
      if (!concert) return refuse('404 Not Found');
      const studio = url.searchParams.get('studio') === '1', viewer = await this.#accesses.viewer(req, concert.id);
      if (!viewer || (studio && viewer.user.role !== 'organizer')) return refuse('403 Forbidden');
      this.#wss.handleUpgrade(req, socket, head, (ws) => void this.#join(ws, viewer, concert, studio).catch((e) => { this.#log(e); ws.terminate(); }));
    } catch (e) { this.#log(e as Error); refuse('500 Internal Server Error'); }
  }

  async #join(ws: WebSocket, viewer: Viewer, concert: Concert, studio: boolean) {
    const { user, access } = viewer, id = concert.id;
    const c: Client = { ws, user, access: access && { id: access.id, version: access.link_version }, studio, concertId: id, playing: false, alive: true, view: null, early: [] };
    let wantsPlaying = false;
    ws.on('pong', () => (c.alive = true));
    ws.on('error', () => ws.terminate());
    ws.on('message', (raw) => {
      let m: Record<string, unknown>;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'playing') { wantsPlaying = m.on === true; void this.#setPlaying(c, wantsPlaying).catch(this.#log); }
      // The page asks again when an outside address stopped working, for example because it expired.
      else if (m.t === 'state') void this.#concert(id).then((now) => now && this.#send([c], { t: 'state', ...this.stream(now) })).catch(this.#log);
      else if (m.t === 'react') void this.react(id, user.id, m).catch(this.#log);
    });
    ws.on('close', () => {
      const room = this.#rooms.get(id);
      room?.delete(c);
      if (room && !room.size) { this.#rooms.delete(id); this.#told.delete(id); }
      void (async () => {
        await this.#setPlaying(c, false);
        if (c.access && ![...(this.#rooms.get(id) ?? [])].some((o) => o.access?.id === c.access!.id)) await this.#db.run('UPDATE accesses SET seen_at = NULL WHERE id = ?', c.access.id);
        this.nudge(id);
      })().catch(this.#log);
    });
    if (access) await this.seen(access.id);
    // Join first and read afterwards: a change in between is kept and sent after the first picture, never lost.
    if (!this.#told.has(id)) { const told = await this.#look(id, (await this.#concert(id))!); if (!this.#told.has(id)) this.#told.set(id, told); }
    if (ws.readyState !== WebSocket.OPEN) { if (!this.#rooms.has(id)) this.#told.delete(id); return; }
    let room = this.#rooms.get(id);
    if (!room) this.#rooms.set(id, (room = new Set()));
    room.add(c);
    const hello = JSON.stringify({ t: 'hello', ...(await this.snapshot(id, viewer, studio)) }), early = c.early!;
    c.early = null;
    if (ws.readyState !== WebSocket.OPEN) return;
    for (const raw of [hello, ...early]) ws.send(raw);
    this.nudge(id);
  }

  #concert(id: string) { return this.#db.get<Concert>('SELECT * FROM concerts WHERE id = ?', id); }
  #send(to: Iterable<Client>, msg: object) {
    const raw = JSON.stringify(msg);
    // A client that cannot keep up is skipped for this message instead of filling memory.
    for (const c of to) {
      if (c.early) c.early.push(raw);
      else if (c.ws.readyState === WebSocket.OPEN && c.ws.bufferedAmount < 1_000_000) c.ws.send(raw);
    }
  }

  // ---------- noticing changes ----------
  /** Look at this room soon. Many calls together cost one look. */
  nudge(id: string) {
    if (!this.#rooms.has(id)) return;
    if (this.#looking.has(id)) { this.#again.add(id); return; }
    const p = this.#sync(id).catch(this.#log).finally(() => { this.#looking.delete(id); if (this.#again.delete(id)) this.nudge(id); });
    this.#looking.set(id, p);
  }
  async #look(id: string, c: Concert): Promise<Told & { rows: MessageRow[] }> {
    const [rows, viewers, waiting, last] = await Promise.all([this.#messages(id), this.viewers(id), this.waiting(id), this.#db.get<{ v: number }>('SELECT COALESCE(MAX(changed_at), 0) v FROM accesses WHERE concert_id = ?', id)]);
    return { rows, stream: JSON.stringify(this.stream(c)), counts: this.counts(c), chat: `${c.chat_enabled}|${c.slow_mode}`, pinned: c.pinned_message_id, ids: new Set(rows.map((r) => r.id)), last: Math.max(0, ...rows.map((r) => r.id)), viewers, waiting, changed: last!.v };
  }
  async #sync(id: string) {
    const c = await this.#concert(id), before = this.#told.get(id);
    if (!c || !before) return;
    const now = await this.#look(id, c), room = this.#rooms.get(id);
    if (!room) return;
    const all = [...room], studio = all.filter((x) => x.studio), fans = all.filter((x) => !x.studio);
    now.last = Math.max(now.last, before.last);
    this.#told.set(id, now);
    if (now.changed !== before.changed) await this.#recheck(id, before.changed, all);
    if (now.stream !== before.stream) {
      this.#send(all, { t: 'state', ...this.stream(c) });
      for (const x of all) void this.#setPlaying(x, x.playing).catch(this.#log);
    }
    if (REACTIONS.some((k) => now.counts[k] !== before.counts[k])) this.#send(all, { t: 'reactions', totals: now.counts, add: Object.fromEntries(REACTIONS.map((k) => [k, Math.max(0, now.counts[k] - before.counts[k])])) });
    for (const r of now.rows) if (r.id > before.last) { this.#send(studio, { t: 'chat', m: this.#message(r, true) }); this.#send(fans, { t: 'chat', m: this.#message(r, false) }); }
    const first = Math.min(...now.ids), gone = [...before.ids].filter((x) => !now.ids.has(x) && (x >= first || now.ids.size < 100));
    if (gone.length) this.#send(all, { t: 'chat_deleted', ids: gone });
    if (now.pinned !== before.pinned) for (const x of [true, false]) this.#send(x ? studio : fans, { t: 'pin', m: await this.#pinned(c, x) });
    if (now.chat !== before.chat) this.#send(all, { t: 'chat_settings', enabled: !!c.chat_enabled, slow: c.slow_mode });
    if (now.viewers !== before.viewers) this.#send(all, { t: 'viewers', n: now.viewers });
    if (now.waiting !== before.waiting || now.changed !== before.changed) this.#send(studio, { t: 'accesses', waiting: now.waiting, at: now.changed });
  }
  /** Somebody was blocked, moved to a new link, or lost the chat: tell exactly them. */
  async #recheck(id: string, since: number, all: Client[]) {
    const rows = await this.#db.all<Access & { chat_banned: number; until: number | null }>('SELECT a.*, u.chat_banned, (SELECT until FROM mutes m WHERE m.user_id = u.id AND m.concert_id = a.concert_id) AS until FROM accesses a JOIN users u ON u.id = a.user_id WHERE a.concert_id = ? AND a.changed_at >= ?', id, since);
    for (const a of rows) for (const c of all) {
      if (c.access?.id !== a.id) continue;
      if (!this.#accesses.valid(a) || a.link_version !== c.access.version) { void this.#setPlaying(c, false).catch(this.#log); c.ws.close(REFUSED, 'access'); }
      else this.#send([c], { t: 'you', banned: !!a.chat_banned, mutedUntil: a.until && a.until > Date.now() ? a.until : null });
    }
  }
  /** Marks an access as changed, so that every server notices. */
  async touch(accessUserId: number) { await this.#db.run('UPDATE accesses SET changed_at = ? WHERE user_id = ?', Date.now(), accessUserId); }
  async seen(accessId: number) { await this.#db.run('UPDATE accesses SET seen_at = ? WHERE id = ?', Date.now(), accessId); }

  // ---------- what a page needs to know ----------
  #camera(c: Concert) { return c.cam_session && Date.now() - (c.cam_seen ?? 0) < CAMERA_MS ? c.cam_session : null; }
  /** How to play the show right now. */
  stream(concert: Concert) {
    const live = concert.status === 'live', base = { status: concert.status, startsAt: concert.starts_at, startedAt: concert.live_started_at, sfu: false, external: null };
    if (!this.#video.studio) {
      // Everybody in the room has a valid access, but the address leaves the server only during the show.
      const external = this.#video.external()!;
      return { ...base, signal: live, webrtc: false, hls: !external.frame, low: false, source: live ? 'external' : null, replay: 'none', external: live ? external : null };
    }
    if (!this.#video.local) {
      const camera = this.#camera(concert);
      // A short piece is enough to notice a new camera connection; the full name stays on the server.
      return { ...base, sfu: true, signal: !!camera, webrtc: true, hls: false, low: true, source: camera && camera.slice(0, 8), replay: 'none' };
    }
    const high = this.#media.state(mediaPath(concert.id)), low = this.#media.state(mediaPath(concert.id, 'low')), codecs = high?.codecs ?? [];
    // Browsers cannot play AAC sound over WebRTC, so OBS/RTMP feeds go out as low-latency HLS.
    const webrtc = !!high?.online && !codecs.some((c) => /MPEG-4 Audio|AAC|MPEG-1\/2 Audio|AC-3/i.test(c));
    return { ...base, signal: !!high?.online, webrtc, hls: !!high?.online && !codecs.includes('VP8'), low: !!low?.online && !!high?.online, source: high?.sourceId ?? null, replay: concert.replay_enabled ? concert.replay_status : 'none' };
  }
  health(c: Concert) {
    if (this.#video.local) {
      const { online, source, width, height, bitrateKbps, packetsLost, packetsReceived, jitterMs, codecs, sourceId } = this.#media.state(mediaPath(c.id)) ?? offline();
      return { engine: this.#media.ready, online, source, sourceId, width, height, bitrateKbps, packetsLost, packetsReceived, jitterMs, codecs, low: !!this.#media.state(mediaPath(c.id, 'low'))?.online };
    }
    const camera = this.#camera(c), info = camera && c.cam_info ? JSON.parse(c.cam_info) as { kbps: number; width: number; height: number; lost: number | null } : null;
    return { ...offline(), engine: true, online: !!camera, sourceId: camera, source: camera ? 'browser' : null, width: info?.width ?? null, height: info?.height ?? null, bitrateKbps: info?.kbps ?? 0, packetsLost: info?.lost ?? null, low: !!camera };
  }
  async #health(id: string) {
    const studio = [...(this.#rooms.get(id) ?? [])].filter((c) => c.studio);
    if (!studio.length) return;
    try { const c = await this.#concert(id); if (c) this.#send(studio, { t: 'health', ...this.health(c) }); } catch (e) { this.#log(e as Error); }
  }

  async viewers(id: string) { return (await this.#db.get<{ n: number }>("SELECT COUNT(*) n FROM accesses WHERE concert_id = ? AND status = 'paid' AND seen_at > ?", id, Date.now() - PRESENT_MS))!.n; }
  async waiting(id: string) { return (await this.#db.get<{ n: number }>("SELECT COUNT(*) n FROM accesses WHERE concert_id = ? AND status = 'waiting'", id))!.n; }
  counts(c: Concert): Counts { return { hearts: c.hearts, claps: c.claps, flames: c.flames }; }
  #messages(id: string) { return this.#db.all<MessageRow>('SELECT * FROM (SELECT m.*, u.name, u.role FROM messages m JOIN users u ON u.id = m.user_id WHERE m.concert_id = ? AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT 100) AS newest ORDER BY id', id); }
  #message(row: MessageRow, studio: boolean): PublicMessage {
    return { id: row.id, at: row.created_at, name: studio || row.role === 'organizer' ? row.name : shortName(row.name), organizer: row.role === 'organizer', body: row.body, ...(studio ? { uid: row.user_id } : {}) };
  }
  async #pinned(c: Concert, studio: boolean) {
    const row = c.pinned_message_id && await this.#db.get<MessageRow>('SELECT m.*, u.name, u.role FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ? AND m.deleted_at IS NULL', c.pinned_message_id);
    return row ? this.#message(row, studio) : null;
  }
  async snapshot(id: string, { user, access }: Viewer, studio: boolean) {
    const c = (await this.#concert(id))!;
    const [rows, viewers, pinned, mute, me, waiting] = await Promise.all([this.#messages(id), this.viewers(id), this.#pinned(c, studio),
      this.#db.get<{ until: number }>('SELECT until FROM mutes WHERE concert_id = ? AND user_id = ? AND until > ?', id, user.id, Date.now()), this.#db.get<User>('SELECT * FROM users WHERE id = ?', user.id), studio ? this.waiting(id) : 0]);
    return {
      stream: this.stream(c), viewers, reactions: this.counts(c),
      chat: { enabled: !!c.chat_enabled, slow: c.slow_mode, messages: rows.map((r) => this.#message(r, studio)), pinned },
      you: { mark: access ? markOf(access) : null, name: user.role === 'organizer' ? user.name : shortName(user.name), organizer: user.role === 'organizer', mutedUntil: mute?.until ?? null, banned: !!me?.chat_banned },
      ...(studio ? { health: this.health(c), waiting } : {}),
    };
  }

  async react(id: string, userId: number, m: Record<string, unknown>) {
    const add = Object.fromEntries(REACTIONS.map((k) => [k, Number.isInteger(m[k]) ? Math.min(BATCH_MAX, Math.max(0, m[k] as number)) : 0])) as Counts;
    if (!REACTIONS.some((k) => add[k]) || (await this.#concert(id))?.status !== 'live' || this.#batches.hit(String(userId))) return;
    if (await this.#db.run("UPDATE concerts SET hearts = hearts + ?, claps = claps + ?, flames = flames + ? WHERE id = ? AND status = 'live'", add.hearts, add.claps, add.flames, id)) this.nudge(id);
  }

  // ---------- watch time and curve ----------
  // One row per stretch of watching, extended while the player reports that it plays.
  async #setPlaying(c: Client, on: boolean) {
    c.playing = on;
    const counts = on && !!c.access && !c.studio && (await this.#concert(c.concertId))?.status === 'live', now = Date.now();
    if (counts && c.view === null) {
      c.view = 0; // taken, so that two quick calls do not open two rows
      c.view = (await this.#db.get<{ id: number }>('INSERT INTO views (concert_id, user_id, started_at, last_at) VALUES (?,?,?,?) RETURNING id', c.concertId, c.user.id, now, now))!.id;
    } else if (!counts && c.view) { const v = c.view; c.view = null; await this.#db.run('UPDATE views SET last_at = ? WHERE id = ?', now, v); }
  }
  async sample() {
    const now = Date.now(), open = [...this.#clients()].map((c) => c.view).filter((v): v is number => !!v);
    for (let i = 0; i < open.length; i += 200) { const part = open.slice(i, i + 200); await this.#db.run(`UPDATE views SET last_at = ? WHERE id IN (${marks(part)})`, now, ...part); }
    for (const id of this.#rooms.keys()) {
      if ((await this.#concert(id))?.status !== 'live') continue;
      // Two servers may write the same moment; the later one wins.
      await this.#db.run('INSERT INTO samples (concert_id, at, viewers) VALUES (?,?,?) ON CONFLICT (concert_id, at) DO UPDATE SET viewers = excluded.viewers', id, Math.floor(now / SAMPLE_MS) * SAMPLE_MS, await this.viewers(id));
    }
  }
  async #heartbeat() {
    const here: number[] = [];
    for (const c of [...this.#clients()]) {
      if (!c.alive) { c.ws.terminate(); continue; }
      if (c.access) here.push(c.access.id);
      c.alive = false;
      c.ws.ping();
    }
    for (let i = 0; i < here.length; i += 200) { const part = here.slice(i, i + 200); await this.#db.run(`UPDATE accesses SET seen_at = ? WHERE id IN (${marks(part)})`, Date.now(), ...part); }
  }
}
