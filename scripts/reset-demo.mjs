// Moves the current data away and lets the next start create fresh demo data. Nothing is deleted.
import fs from 'node:fs';
import path from 'node:path';
const data = path.resolve(import.meta.dirname, '..', 'data');
if (!fs.existsSync(data)) console.log('Il n’y a rien à remettre à zéro.');
else {
  const old = `${data}-old-${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}`;
  fs.renameSync(data, old);
  console.log(`Les anciennes données sont dans ${old}\nLancez « npm start » pour une nouvelle démonstration.`);
}
