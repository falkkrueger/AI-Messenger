import { describe, it, expect } from 'vitest';
import { parseWindows, isOpenAt, nextOpening, HoursFormatError } from '../src/hours.js';

const TZ = 'Europe/Berlin';
// Mi 10.12.2025 – Winterzeit, Berlin = UTC+1
const at = (d: number, h: number, m = 0) => Date.UTC(2025, 11, d, h - 1, m);

describe('Öffnungszeiten-Parser', () => {
  it('versteht Bereiche, Listen und täglich', () => {
    const w = parseWindows('Mo-Fr 18:00-21:00; Sa,So 10:00-12:00');
    expect(w).toHaveLength(2);
    expect(w[0].days).toEqual([false, true, true, true, true, true, false]);
    expect(w[1].days).toEqual([true, false, false, false, false, false, true]);
    expect(parseWindows('täglich 08:00-20:00')[0].days.every(Boolean)).toBe(true);
  });

  it('lehnt Unsinn ab', () => {
    for (const bad of ['abends', 'Mo 25:00-26:00', 'Xy 10:00-11:00', 'Fr-Mo 10:00-11:00', 'Mo 10:00-10:00', '']) {
      expect(() => parseWindows(bad)).toThrow(HoursFormatError);
    }
  });

  it('offen/zu mit Zeitzone', () => {
    const w = parseWindows('Mo-Fr 18:00-21:00');
    expect(isOpenAt(w, TZ, at(10, 18, 30))).toBe(true);
    expect(isOpenAt(w, TZ, at(10, 21, 0))).toBe(false);
    expect(isOpenAt(w, TZ, at(13, 19, 0))).toBe(false); // Samstag
  });

  it('Fenster über Mitternacht', () => {
    const w = parseWindows('Fr 22:00-02:00');
    expect(isOpenAt(w, TZ, at(12, 23, 0))).toBe(true); // Fr 23:00
    expect(isOpenAt(w, TZ, at(13, 1, 30))).toBe(true); // Sa 01:30
    expect(isOpenAt(w, TZ, at(13, 2, 30))).toBe(false);
  });

  it('nächste Öffnung minutengenau', () => {
    const w = parseWindows('Mo-Fr 18:07-21:00');
    expect(nextOpening(w, TZ, at(10, 12, 0))).toBe(at(10, 18, 7));
    expect(nextOpening(w, TZ, at(12, 22, 0))).toBe(at(15, 18, 7)); // Fr abends → Montag
    expect(nextOpening(w, TZ, at(10, 19, 0))).toBe(at(10, 19, 0)); // gerade offen
  });
});
