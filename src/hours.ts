// Öffnungszeiten: Format "Mo-Fr 18:00-21:00; Sa,So 10:00-12:00" oder "täglich 08:00-20:00".
// Fenster über Mitternacht sind erlaubt ("Fr 22:00-01:00").

const DAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'] as const; // Index = JS getDay()

export interface Window {
  days: boolean[]; // 7 Einträge, Index wie getDay()
  start: number; // Minuten seit 0:00
  end: number; // Minuten seit 0:00 (kann < start sein → über Mitternacht)
}

export class HoursFormatError extends Error {}

function parseTime(t: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (!m) throw new HoursFormatError(`Uhrzeit „${t}“ nicht im Format HH:MM`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) throw new HoursFormatError(`Ungültige Uhrzeit „${t}“`);
  return h * 60 + min;
}

function dayIndex(d: string): number {
  const i = DAYS.findIndex((x) => x.toLowerCase() === d.toLowerCase());
  if (i < 0) throw new HoursFormatError(`Unbekannter Wochentag „${d}“ (erlaubt: Mo Di Mi Do Fr Sa So)`);
  return i;
}

function parseDays(spec: string): boolean[] {
  const days = Array(7).fill(false) as boolean[];
  const s = spec.trim().toLowerCase();
  if (s === 'täglich' || s === 'taeglich' || s === 'mo-so') return days.map(() => true);
  for (const part of spec.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const range = p.split('-');
    if (range.length === 1) {
      days[dayIndex(range[0])] = true;
    } else if (range.length === 2) {
      // Reihenfolge Mo..So
      const order = [1, 2, 3, 4, 5, 6, 0];
      const a = order.indexOf(dayIndex(range[0]));
      const b = order.indexOf(dayIndex(range[1]));
      if (a > b) throw new HoursFormatError(`Tagesbereich „${p}“ muss in Reihenfolge Mo→So angegeben werden`);
      for (let i = a; i <= b; i++) days[order[i]] = true;
    } else {
      throw new HoursFormatError(`Tagesangabe „${p}“ nicht verständlich`);
    }
  }
  if (!days.some(Boolean)) throw new HoursFormatError('Keine Wochentage angegeben');
  return days;
}

export function parseWindows(spec: string): Window[] {
  if (spec.length > 200) throw new HoursFormatError('Angabe zu lang (max. 200 Zeichen)');
  const out: Window[] = [];
  for (const raw of spec.split(';')) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(.+?)\s+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(part);
    if (!m) throw new HoursFormatError(`„${part}“ nicht im Format „Mo-Fr 18:00-21:00“`);
    const start = parseTime(m[2]);
    const end = parseTime(m[3]);
    if (start === end) throw new HoursFormatError(`Fenster „${part}“ hat Länge 0`);
    out.push({ days: parseDays(m[1]), start, end });
  }
  if (out.length === 0) throw new HoursFormatError('Kein Zeitfenster angegeben');
  if (out.length > 14) throw new HoursFormatError('Höchstens 14 Zeitfenster');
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
      // über Mitternacht: Starttag ab start, Folgetag bis end
      if (w.days[day] && minute >= w.start) return true;
      const prev = (day + 6) % 7;
      if (w.days[prev] && minute < w.end) return true;
    }
  }
  return false;
}

/** Nächster Zeitpunkt (ms), zu dem das Fenster offen ist; null, wenn binnen 8 Tagen keiner. */
export function nextOpening(windows: Window[], tz: string, from: number): number | null {
  if (isOpenAt(windows, tz, from)) return from;
  const step = 5 * 60_000;
  const startMinute = Math.floor(from / 60_000) * 60_000;
  for (let t = startMinute + step; t < from + 8 * 86_400_000; t += step) {
    if (isOpenAt(windows, tz, t)) {
      // auf die Minute genau zurückgehen
      let u = t;
      while (u - 60_000 > from && isOpenAt(windows, tz, u - 60_000)) u -= 60_000;
      return u;
    }
  }
  return null;
}

export function formatLocal(ts: number, tz: string): string {
  return new Intl.DateTimeFormat('de-DE', {
    timeZone: tz,
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts)) + ` (${tz})`;
}
