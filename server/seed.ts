import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { hashPassword, newStreamKey, randomId } from './security.ts';

const WORDS = 'amber anchor basil birch bronze candle canyon cedar cinder clover cobalt copper coral cotton crimson curtain dune ember falcon fern flint forest gable garnet ginger harbor hazel indigo island ivory jasper juniper lantern laurel linen lumen maple marble meadow mosaic nectar oak ocean olive opal orchid pepper pine plaza quartz raven river saffron sierra silver spruce thunder timber topaz tulip velvet violet walnut willow'.split(' ');
export const readablePassword = () => `${Array.from({ length: 4 }, () => WORDS[crypto.randomInt(WORDS.length)]).join('-')}-${crypto.randomInt(10, 100)}`;

/** What the official poster says. The organizer can change everything in the Studio. */
export const FIRST_CONCERT = {
  title: 'Love and Unity Concert', venue: 'Copenhagen Lounge, Kicukiro, Kigali', startsAt: Date.parse('2026-12-26T16:00:00+02:00'), cover: '/affiche.webp',
  description: '3e édition. Lion Story Band avec Mighty Popo et d’autres artistes invités, et une exposition d’art.\n\nDe 16 h à 23 h au Copenhagen Lounge, et en direct ici pour ceux qui sont loin.\n\nUn billet donne accès à une personne, sur un seul appareil.',
};
/** Creates the organizer and the first concert in an empty database. Gives back the password, which is shown once. */
export async function firstSetup(db: Db, email: string, given?: string): Promise<{ email: string; password: string } | null> {
  if (await db.get('SELECT 1 one FROM users LIMIT 1')) return null;
  const now = Date.now(), password = given || readablePassword(), c = FIRST_CONCERT;
  const hash = await hashPassword(password);
  // Online, two servers can start at the same moment: only the one that creates the account goes on.
  const mine = await db.tx(async (db) => {
    if (!(await db.run("INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?,?,?,'organizer',?) ON CONFLICT (email) DO NOTHING", 'Lion Story', email.toLowerCase(), hash, now))) return false;
    await db.run("INSERT INTO concerts (id, title, description, venue, starts_at, price_cents, currency, status, cover, stream_key, created_at) VALUES (?,?,?,?,?,?,'RWF','scheduled',?,?,?)", randomId(10), c.title, c.description, c.venue, c.startsAt, 50_000, c.cover, newStreamKey(), now);
    return true;
  });
  if (!mine) return null;
  return { email: email.toLowerCase(), password };
}
/** The same on the organizer's own computer, with the login written to a local file. */
export async function setupHere(db: Db, door: string, cfg: Config): Promise<boolean> {
  const made = await firstSetup(db, 'organisateur@lionstory.local');
  if (!made) return false;
  fs.writeFileSync(path.join(cfg.dataDir, 'connexion-organisateur.txt'), ['Lion Story Live : connexion de l’organisateur. Gardez ce fichier pour vous.', '', `  Adresse :      http://localhost:${cfg.httpPort}/${door}`, `  E-mail :       ${made.email}`, `  Mot de passe : ${made.password}`, ''].join('\r\n'), { mode: 0o600 });
  return true;
}
