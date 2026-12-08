// Fills the member guide with the values of your setup and prints it.
// The language follows LANGUAGE (en → docs/GUIDE.md, de → docs/ANLEITUNG.md).
// Usage:  PUBLIC_URL=https://briefkasten.example.org OPERATOR=Alex npm run --silent anleitung > guide.md
import { readFileSync } from 'node:fs';

const url = (process.env.PUBLIC_URL ?? '').replace(/\/+$/, '');
const op = process.env.OPERATOR ?? process.env.BETREIBER ?? '';
const de = (process.env.LANGUAGE ?? 'en').toLowerCase() === 'de';
if (!url || !op) {
  console.error('Please set PUBLIC_URL and OPERATOR, e.g. PUBLIC_URL=https://briefkasten.example.org OPERATOR=Alex');
  process.exit(1);
}
const tpl = readFileSync(new URL(de ? '../docs/ANLEITUNG.md' : '../docs/GUIDE.md', import.meta.url), 'utf8');
process.stdout.write(
  tpl.replace(/<!--.*?-->\n/s, '')
    .replaceAll('{{PUBLIC_URL}}', url)
    .replaceAll('{{OPERATOR}}', op)
    .replaceAll('{{BETREIBER}}', op),
);
