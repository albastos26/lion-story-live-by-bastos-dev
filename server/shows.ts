import path from 'node:path';
import fs from 'node:fs';
import type { Config } from './config.ts';
import type { Concert, Db } from './db.ts';
import type { Hub } from './hub.ts';
import { mediaPath, type Media } from './media.ts';

export class ShowError extends Error {
  code: string; vars?: Record<string, string>;
  constructor(code: string, message: string, vars?: Record<string, string>) { super(message); this.code = code; this.vars = vars; }
}

/** The life of a show: start, end, resume, and turning the recording into a replay. */
export class Shows {
  #db: Db; #media: Media; #hub: Hub; #cfg: Config;
  /** Stops the camera on the outside service, set by the app. */
  cutCamera: (c: Concert) => Promise<void> = async () => {};
  #jobs = new Set<Promise<void>>();
  /** When a camera last began to connect, per concert. */
  readonly connecting = new Map<string, number>();

  constructor(db: Db, media: Media, hub: Hub, cfg: Config) {
    this.#db = db; this.#media = media; this.#hub = hub; this.#cfg = cfg;
    media.on('path', async (name, state) => {
      const id = /^live\/([a-z0-9]{10})$/.exec(name)?.[1];
      if (!id || !state.online) return;
      const c = await this.get(id).catch(() => undefined);
      if (c?.auto_start && c.status === 'scheduled') this.start(id).catch((e) => console.error('[show] auto start:', e.message));
    });
  }

  get(id: string) { return this.#db.get<Concert>('SELECT * FROM concerts WHERE id = ?', id); }
  replayDir(id: string) { return path.join(this.#cfg.dataDir, 'replays', id); }

  /** After a restart: keep recording live shows and finish replays that were interrupted. */
  async recover() {
    for (const c of await this.#db.all<Concert>("SELECT * FROM concerts WHERE status = 'live'")) if (c.record_enabled) await this.#media.setRecording(c.id, true);
    for (const c of await this.#db.all<Concert>("SELECT * FROM concerts WHERE replay_status = 'processing'")) this.#process(c.id);
  }

  async start(id: string) {
    const c = await this.get(id);
    if (!c) throw new ShowError('not_found', 'Ce concert n’existe pas.');
    if (c.status === 'live') return c;
    if (c.status === 'draft' || c.status === 'cancelled') throw new ShowError('not_published', 'Mettez d’abord le concert sur « Annoncé » dans les réglages.');
    if (c.replay_status === 'processing') throw new ShowError('busy', 'La vidéo du concert est encore en préparation. Réessayez dans un instant.');
    const other = await this.#db.get<Concert>("SELECT * FROM concerts WHERE status = 'live' AND id <> ?", id);
    if (other) throw new ShowError('other_live', '« {title} » est encore en direct. Terminez-le d’abord.', { title: other.title });
    // Changing the recording setting while a camera is still connecting would cut that connection.
    if (Date.now() - (this.connecting.get(id) ?? 0) < 10_000) await this.#media.settled(mediaPath(id), 6000);
    if (c.record_enabled) await this.#media.setRecording(id, true);
    await this.#db.run("UPDATE concerts SET status = 'live', live_started_at = COALESCE(live_started_at, ?), ended_at = NULL, replay_status = 'none' WHERE id = ?", Date.now(), id);
    this.#hub.nudge(id);
    return (await this.get(id))!;
  }

  async end(id: string) {
    const c = await this.get(id);
    if (!c) throw new ShowError('not_found', 'Ce concert n’existe pas.');
    if (c.status !== 'live') throw new ShowError('not_live', 'Ce concert n’est pas en direct.');
    await this.#hub.sample();
    await this.#db.run("UPDATE concerts SET status = 'ended', ended_at = ?, replay_status = ? WHERE id = ?", Date.now(), c.record_enabled ? 'processing' : 'none', id);
    this.#hub.nudge(id);
    await this.cutCamera(c);
    // Disconnect camera and viewers at the media level too, not only on screen.
    await this.#media.kick(mediaPath(id)).catch((e) => console.error('[show] kick:', e.message));
    await this.#media.kick(mediaPath(id, 'low')).catch(() => {});
    if (c.record_enabled) this.#process(id);
    return (await this.get(id))!;
  }

  /** Back to "before": the countdown returns and nobody gets the picture. A camera that is sending stays connected. */
  async back(id: string) {
    const c = await this.get(id);
    if (!c) throw new ShowError('not_found', 'Ce concert n’existe pas.');
    if (c.status !== 'live' && c.status !== 'ended') throw new ShowError('not_live', 'Ce concert n’a pas encore commencé.');
    if (c.replay_status === 'processing') throw new ShowError('busy', 'La vidéo du concert est encore en préparation. Réessayez dans un instant.');
    await this.#hub.sample();
    await this.#db.run("UPDATE concerts SET status = 'scheduled', live_started_at = NULL, ended_at = NULL, replay_status = 'none' WHERE id = ?", id);
    this.#hub.nudge(id);
    await this.cutCamera(c);
    for (const q of ['high', 'low'] as const) await this.#media.kick(mediaPath(id, q), 'viewers').catch((e) => console.error('[show] kick:', e.message));
    if (c.record_enabled) await this.#media.setRecording(id, false).catch(() => {});
    return (await this.get(id))!;
  }

  #process(id: string) {
    const job = (async () => {
      let status = 'failed';
      try {
        await new Promise((r) => setTimeout(r, 1500)); // let the engine finish writing the last seconds
        const c = (await this.get(id))!;
        const dir = this.replayDir(id);
        fs.rmSync(dir, { recursive: true, force: true });
        const parts = await this.#media.exportReplay(id, c.live_started_at ?? 0, c.ended_at ?? Date.now(), dir);
        await this.#media.setRecording(id, false).catch(() => {});
        await this.#db.tx(async (db) => {
          await db.run('DELETE FROM replay_parts WHERE concert_id = ?', id);
          for (const [i, p] of parts.entries()) await db.run('INSERT INTO replay_parts (concert_id, part, file, seconds, bytes) VALUES (?,?,?,?,?)', id, i + 1, path.relative(this.#cfg.dataDir, p.file), p.seconds, p.bytes);
        });
        status = parts.length ? 'ready' : 'none';
      } catch (e) {
        console.error('[show] replay failed (the raw recording is kept):', (e as Error).message);
      }
      try {
        await this.#db.run('UPDATE concerts SET replay_status = ? WHERE id = ?', status, id);
        this.#hub.nudge(id);
      } catch { /* server is shutting down; recover() repeats the work */ }
    })();
    this.#jobs.add(job);
    job.finally(() => this.#jobs.delete(job));
  }
  /** Wait for replay work before closing the database. */
  async settle(ms = 5000) {
    await Promise.race([Promise.allSettled([...this.#jobs]), new Promise((r) => setTimeout(r, ms).unref())]);
  }
}
