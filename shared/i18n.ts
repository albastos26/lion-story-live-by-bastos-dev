/**
 * Texts are written in French in the code. Other languages are dictionaries with the French text as key,
 * so a new language is one more file here. test/unit/i18n.test.ts finds texts that are missing.
 */
import { en } from './en.ts';

export type Lang = 'fr' | 'en';
export const LANGS: Lang[] = ['fr', 'en'];
const BOOKS: Record<Exclude<Lang, 'fr'>, Record<string, string>> = { en };

export type Vars = Record<string, string | number>;
export function translate(lang: Lang, text: string, vars?: Vars): string {
  const out = lang === 'fr' ? text : BOOKS[lang][text] ?? text;
  return vars ? out.replace(/\{(\w+)\}/g, (all, k) => (k in vars ? String(vars[k]) : all)) : out;
}
/** First known language in the order the person prefers. French when none of them is known. */
export function pickLang(wanted: readonly string[]): Lang {
  for (const w of wanted) { const l = w.trim().slice(0, 2).toLowerCase(); if ((LANGS as string[]).includes(l)) return l as Lang; }
  return 'fr';
}
/** "fr-RW,fr;q=0.9,en;q=0.8" as sent by browsers. */
export const langOfHeader = (h: string | undefined): Lang =>
  pickLang((h ?? '').split(',').map((p) => { const [l, q] = p.split(';q='); return { l, q: q ? Number(q) || 0 : 1 }; }).sort((a, b) => b.q - a.q).map((x) => x.l));
