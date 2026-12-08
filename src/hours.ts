// Opening hours: "Mon-Fri 18:00-21:00; Sat,Sun 10:00-12:00" or "daily 08:00-20:00".
// German day names are accepted as well ("Mo-Fr 18:00-21:00", "täglich 08:00-20:00").
// Windows across midnight are allowed ("Fri 22:00-01:00").

import { locale, tr } from './i18n.js';

// Index = JS getDay(); each entry lists accepted spellings (English, German)
const DAYS = [['sun', 'so'], ['mon', 'mo'], ['tue', 'di'], ['wed', 'mi'], ['thu', 'do'], ['fri', 'fr'], ['sat', 'sa']] as const;

export interface Window {
  days: boolean[]; // 7 entries, index as getDay()
  start: number; // minutes since 0:00
  end: number; // minutes since 0:00 (may be < start → across midnight)
}

export class HoursFormatError extends Error {}

function parseTime(t: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (!m) throw new HoursFormatError(tr('Time “{time}” is not in the format HH:MM', { time: t }));
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) throw new HoursFormatError(tr('Invalid time “{time}”', { time: t }));
  return h * 60 + min;
}

function dayIndex(d: string): number {
  const i = DAYS.findIndex((x) => (x as readonly string[]).includes(d.trim().toLowerCase()));
  if (i < 0) throw new HoursFormatError(tr('Unknown weekday “{day}” (allowed: Mon Tue Wed Thu Fri Sat Sun)', { day: d }));
  return i;
}

function parseDays(spec: string): boolean[] {
  const days = Array(7).fill(false) as boolean[];
  const s = spec.trim().toLowerCase();
  if (['daily', 'täglich', 'taeglich', 'mo-so', 'mon-sun'].includes(s)) return days.map(() => true);
  for (const part of spec.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const range = p.split('-');
    if (range.length === 1) {
      days[dayIndex(range[0])] = true;
    } else if (range.length === 2) {
      // order Mon..Sun
      const order = [1, 2, 3, 4, 5, 6, 0];
      const a = order.indexOf(dayIndex(range[0]));
      const b = order.indexOf(dayIndex(range[1]));
      if (a > b) throw new HoursFormatError(tr('Day range “{range}” must go in order Mon→Sun', { range: p }));
      for (let i = a; i <= b; i++) days[order[i]] = true;
    } else {
      throw new HoursFormatError(tr('Cannot understand days “{days}”', { days: p }));
    }
  }
  if (!days.some(Boolean)) throw new HoursFormatError(tr('No weekdays given'));
  return days;
}

export function parseWindows(spec: string): Window[] {
  if (spec.length > 200) throw new HoursFormatError(tr('Too long (max. 200 characters)'));
  const out: Window[] = [];
  for (const raw of spec.split(';')) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(.+?)\s+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(part);
    if (!m) throw new HoursFormatError(tr('“{part}” is not in the format “Mon-Fri 18:00-21:00”', { part }));
    const start = parseTime(m[2]);
    const end = parseTime(m[3]);
    if (start === end) throw new HoursFormatError(tr('Window “{part}” has length 0', { part }));
    out.push({ days: parseDays(m[1]), start, end });
  }
  if (out.length === 0) throw new HoursFormatError(tr('No time window given'));
  if (out.length > 14) throw new HoursFormatError(tr('At most 14 time windows'));
  return out;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('de-DE', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function localParts(ts: number, tz: string): { day: number; minute: number } {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    fmtCache.set(tz, f);
  }
  const parts = f.formatToParts(new Date(ts));
  const wd = parts.find((p) => p.type === 'weekday')!.value;
  const h = Number(parts.find((p) => p.type === 'hour')!.value);
  const m = Number(parts.find((p) => p.type === 'minute')!.value);
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd);
  return { day, minute: h * 60 + m };
}

export function isOpenAt(windows: Window[], tz: string, ts: number): boolean {
  const { day, minute } = localParts(ts, tz);
  for (const w of windows) {
    if (w.start < w.end) {
      if (w.days[day] && minute >= w.start && minute < w.end) return true;
    } else {
      // across midnight: start day from start, next day until end
      if (w.days[day] && minute >= w.start) return true;
      const prev = (day + 6) % 7;
      if (w.days[prev] && minute < w.end) return true;
    }
  }
  return false;
}

/** Next point in time (ms) when the window is open; null if none within 8 days. */
export function nextOpening(windows: Window[], tz: string, from: number): number | null {
  if (isOpenAt(windows, tz, from)) return from;
  const step = 5 * 60_000;
  const startMinute = Math.floor(from / 60_000) * 60_000;
  for (let t = startMinute + step; t < from + 8 * 86_400_000; t += step) {
    if (isOpenAt(windows, tz, t)) {
      // step back to the exact minute
      let u = t;
      while (u - 60_000 > from && isOpenAt(windows, tz, u - 60_000)) u -= 60_000;
      return u;
    }
  }
  return null;
}

export function formatLocal(ts: number, tz: string): string {
  return new Intl.DateTimeFormat(locale(), {
    timeZone: tz,
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts)) + ` (${tz})`;
}
