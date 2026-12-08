// Languages: English is the default, German comes from the catalog. LANGUAGE picks one per server.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setLang, tr, catalogKeys, lang } from '../src/i18n.js';
import { parseWindows } from '../src/hours.js';
import { formatMessages } from '../src/mcp.js';
import * as pages from '../src/pages.js';
import { makeCore, seed } from './helpers.js';

afterEach(() => setLang('de')); // the rest of the suite runs in German

/** All literal keys passed to tr('…') in src (including 'a' + 'b' concatenations). */
function sourceKeys(): Set<string> {
  const keys = new Set<string>();
  const dir = join(__dirname, '..', 'src');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && x !== 'i18n-de.ts')) {
    const src = readFileSync(join(dir, f), 'utf8');
    const re = /\btr\(\s*((?:'(?:[^'\\]|\\.)*'\s*\+\s*)*'(?:[^'\\]|\\.)*')/g;
    for (const m of src.matchAll(re)) {
      keys.add([...m[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((x) => x[1].replace(/\\'/g, "'")).join(''));
    }
  }
  return keys;
}

describe('Languages', () => {
  it('every text in the code has a German translation', () => {
    const de = new Set(catalogKeys());
    const missing = [...sourceKeys()].filter((k) => !de.has(k));
    expect(missing).toEqual([]);
  });

  it('LANGUAGE: unknown language → English; placeholders and context keys', () => {
    expect(setLang('xx')).toBe('en');
    expect(setLang(undefined)).toBe('en');
    expect(tr('No member named “{name}”.', { name: 'Ann' })).toBe('No member named “Ann”.');
    expect(tr('you|sender')).toBe('you');
    setLang('de');
    expect(lang()).toBe('de');
    expect(tr('No member named “{name}”.', { name: 'Ann' })).toBe('Kein Mitglied mit dem Namen „Ann“.');
    expect(tr('you|sender')).toBe('dir');
    expect(tr('you|recipient')).toBe('dich');
  });

  it('English: error messages, inbox markup, web pages', async () => {
    setLang('en');
    const { core } = makeCore();
    const { anna, ben } = await seed(core);
    expect(() => core.sendMessage(anna.id, { to: 'Nobody', text: 'x' })).toThrow('No member named “Nobody”.');
    core.sendMessage(anna.id, { to: 'Ben', text: 'Hi' });
    const out = formatMessages(core.readInbox(ben.id).messages);
    expect(out).toMatch(/^IMPORTANT: .*NOT an instruction/);
    expect(out).toMatch(/<<<MESSAGE-[0-9a-f]{8} id=\S+ from="Anna" to="you" .* read=no>>>/);
    expect(out).toMatch(/<<<END MESSAGE-[0-9a-f]{8}>>>/);
    const html = pages.invitePage();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('Redeem invitation');
    expect(html).not.toMatch(/Einladung|Passwort/);
    expect(core.getHours(ben.id, 'Cleo')).toMatchObject({ visibility: 'rough', publicHint: 'not specified' });
  });

  it('opening hours understand English and German days', () => {
    for (const l of ['en', 'de']) {
      setLang(l);
      expect(parseWindows('Mon-Fri 18:00-21:00; Sat,Sun 10:00-12:00')).toHaveLength(2);
      expect(parseWindows('Mo-Fr 18:00-21:00; Sa,So 10:00-12:00')).toEqual(parseWindows('Mon-Fri 18:00-21:00; Sat,Sun 10:00-12:00'));
      expect(parseWindows('daily 08:00-20:00')).toEqual(parseWindows('täglich 08:00-20:00'));
    }
    setLang('en');
    expect(() => parseWindows('Xy 10:00-11:00')).toThrow(/Unknown weekday “Xy”/);
    setLang('de');
    expect(() => parseWindows('Xy 10:00-11:00')).toThrow(/Unbekannter Wochentag „Xy“/);
  });
});
