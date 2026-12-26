import { LANGS, pickLang, translate, type Lang, type Vars } from '../../shared/i18n.ts';

const KEY = 'lion_langue';
const saved = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
/** A choice made here wins, then the languages of the browser, then French. */
let lang: Lang = pickLang([saved() ?? '', ...(navigator.languages ?? [navigator.language])]);
document.documentElement.lang = lang;

export const getLang = () => lang;
export const otherLang = () => LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length];
export function setLang(l: Lang) {
  lang = l;
  document.documentElement.lang = l;
  try { localStorage.setItem(KEY, l); } catch { /* private mode: the choice lasts until the page closes */ }
}
/** French text in, text in the language of the visitor out. */
export const t = (text: string, vars?: Vars) => translate(lang, text, vars);
/** Singular or plural, by the rules of the language. `{n}` is the number. */
export const tn = (n: number, one: string, many: string, vars?: Vars) => t(new Intl.PluralRules(lang).select(n) === 'one' ? one : many, { n: num(n), ...vars });
export const locale = () => (lang === 'fr' ? 'fr-FR' : 'en-GB');
export const num = (n: number) => n.toLocaleString(locale());
