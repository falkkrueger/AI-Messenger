// Füllt die Mitglieder-Anleitung mit den Werten eurer Einrichtung und gibt sie aus.
// Aufruf:  PUBLIC_URL=https://briefkasten.example.org BETREIBER=Alex npm run --silent anleitung > anleitung.md
import { readFileSync } from 'node:fs';

const url = (process.env.PUBLIC_URL ?? '').replace(/\/+$/, '');
const op = process.env.BETREIBER ?? '';
if (!url || !op) {
  console.error('Bitte PUBLIC_URL und BETREIBER setzen, z. B. PUBLIC_URL=https://briefkasten.example.org BETREIBER=Alex');
  process.exit(1);
}
const tpl = readFileSync(new URL('../docs/ANLEITUNG.md', import.meta.url), 'utf8');
process.stdout.write(tpl.replace(/<!-- Vorlage:.*?-->\n/s, '').replaceAll('{{PUBLIC_URL}}', url).replaceAll('{{BETREIBER}}', op));
