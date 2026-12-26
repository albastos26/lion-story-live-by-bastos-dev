import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const lit = String.raw`'((?:[^'\\\n]|\\.)*)'`;
const plain = (s: string) => s.replace(/\\n/g, '\n').replace(/\\'/g, "'");
/** Every French text that a visitor can see, found in the source code. */
export function texts(): Map<string, string> {
  const found = new Map<string, string>();
  const scan = (dir: string, patterns: RegExp[]) => {
    for (const f of fs.readdirSync(path.join(root, dir), { recursive: true }) as string[]) {
      if (!/\.tsx?$/.test(f)) continue;
      const code = fs.readFileSync(path.join(root, dir, f), 'utf8');
      for (const p of patterns) for (const m of code.matchAll(p)) for (const s of m.slice(1)) if (s && /[A-Za-zÀ-ÿ]/.test(s)) found.set(plain(s), f);
    }
  };
  scan('web/src', [new RegExp(String.raw`\bt\(\s*${lit}`, 'g'), new RegExp(String.raw`\btn\([^'\n]*?${lit},\s*${lit}`, 'g'), new RegExp(String.raw`\blabel: ${lit}`, 'g')]);
  scan('server', [
    new RegExp(String.raw`\bfail\(\d+, (?:'\w+'|a\.status), ${lit}`, 'g'), new RegExp(String.raw`\bslow\([^\n]*?, ${lit}(?:, \{[^\n]*\})?\);`, 'g'), new RegExp(String.raw`ShowError\('\w+', ${lit}`, 'g'),
    new RegExp(String.raw`\b(?:say|t)\(${lit}`, 'g'), new RegExp(String.raw`message: ${lit}`, 'g'), new RegExp(String.raw`(?:min\(\d+, |=> )${lit}`, 'g'), new RegExp(String.raw`[?:] ${lit}(?=[ ,;)])`, 'g'),
  ].map((r) => r));
  // In the server code the patterns also catch strings that nobody reads.
  for (const [k, f] of found) if (!/\.tsx$|^(api|chat|capture|webrtc|publisher|ui)\.ts/.test(f) && (!/[ ’éèêàçôû]|^[A-ZÉ][a-zé]+$/.test(k) || /^(SELECT|INSERT|UPDATE|DELETE|Bearer|Billets :|Vidéo :|camera=|\s)|https:/.test(k) || f === 'cert.ts' || f === 'seed.ts')) found.delete(k);
  return found;
}
if (process.argv[1] === import.meta.filename) for (const [k, f] of texts()) console.log(`${JSON.stringify(k)}  // ${f}`);
