// Tiny i18n: source texts are English, other languages come from a catalog.
// The language is chosen once per server via the LANGUAGE environment variable (en | de).
// Keys may carry a context after "|" (e.g. "you|sender") when one English word has several translations;
// the context is not shown in English.

import { DE } from './i18n-de.js';

export type Lang = 'en' | 'de';
export const LANGS: Lang[] = ['en', 'de'];

let current: Lang = 'en';

export function setLang(lang: string | undefined): Lang {
  current = lang && (LANGS as string[]).includes(lang) ? (lang as Lang) : 'en';
  return current;
}

export function lang(): Lang {
  return current;
}

/** Locale for dates and numbers. */
export function locale(): string {
  return current === 'de' ? 'de-DE' : 'en-GB';
}

/** Translate an English source text; {name} placeholders are filled from vars. */
export function tr(key: string, vars?: Record<string, string | number>): string {
  let s = current === 'de' ? (DE[key] ?? key) : key;
  if (current !== 'de' || !(key in DE)) s = s.split('|')[0];
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
  return s;
}

/** All keys of the German catalog (for the completeness test). */
export const catalogKeys = () => Object.keys(DE);
