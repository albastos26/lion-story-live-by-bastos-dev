// Utilisation : npm run organizer -- name@example.com "Their Name"
// Creates an organizer, or gives an existing one a new password.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../server/config.ts';
import { openPostgres, openSqlite } from '../server/db.ts';
import { readablePassword } from '../server/seed.ts';
import { hashPassword } from '../server/security.ts';

const envFile = path.resolve(import.meta.dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const [email, name = 'Organisateur'] = process.argv.slice(2);
if (!email?.includes('@')) {
  console.error('Utilisation : npm run organizer -- name@example.com "Their Name"');
  process.exit(1);
}
const cfg = loadConfig(), db = cfg.databaseUrl ? await openPostgres(cfg.databaseUrl) : await openSqlite(path.join(cfg.dataDir, 'lion-live.db'));
const password = readablePassword(), hash = await hashPassword(password), mail = email.toLowerCase();
const known = await db.run("UPDATE users SET role = 'organizer', password_hash = ? WHERE email = ?", hash, mail);
if (!known) await db.run("INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?,?,?,'organizer',?)", name, mail, hash, Date.now());
await db.run('DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)', mail);
console.log(`${known ? 'Nouveau mot de passe.' : 'Organisateur créé.'}\n  E-mail :       ${mail}\n  Mot de passe : ${password}`);
await db.close();
