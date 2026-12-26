import assert from 'node:assert/strict';
import { test } from 'node:test';
import { en } from '../../shared/en.ts';
import { langOfHeader, pickLang, translate } from '../../shared/i18n.ts';
import { texts } from '../texts.ts';

test('every text has an English version with the same variables', () => {
  const missing = [...texts()].filter(([k]) => !(k in en)).map(([k, f]) => `${f}: ${k}`);
  assert.deepEqual(missing, []);
  const vars = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
  assert.deepEqual(Object.entries(en).filter(([k, v]) => vars(k) !== vars(v)).map(([k]) => k), []);
});
test('the language follows the browser, with French when it is neither', () => {
  assert.equal(langOfHeader('en-US,en;q=0.9,fr;q=0.8'), 'en');
  assert.equal(langOfHeader('rw,fr;q=0.8,en;q=0.9'), 'en');
  assert.equal(langOfHeader('fr-RW'), 'fr');
  assert.equal(langOfHeader('rw'), 'fr');
  assert.equal(langOfHeader(undefined), 'fr');
  assert.equal(pickLang(['', 'rn-BI', 'en-GB', 'fr']), 'en');
  assert.equal(translate('en', 'Attendez {n} s', { n: 3 }), 'Wait 3 s');
});
