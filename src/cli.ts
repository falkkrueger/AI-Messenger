// Admin-Kommandos für den Betrieb. Aufruf auf dem Server bzw. im Container, siehe README:
//   runuser -u briefkasten -- bash -c 'set -a; . /etc/briefkasten/briefkasten.env; set +a; node dist/cli.js <kommando> [argumente]'

import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { BkError, Core } from './core.js';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const core = new Core(db, { maxMessageBytes: cfg.maxMessageBytes, retentionDays: cfg.retentionDays });

const [cmd, ...args] = process.argv.slice(2);

function usage(): never {
  console.log(`Kommandos:
  setup                         Einmaliger Admin-Einladungscode (nur solange es keinen Admin gibt)
  einladung <AdminName> [Tage]  Einladungscode im Namen eines Admins erzeugen
  mitglieder                    Mitglieder auflisten (Name, Status, Admin, eingeladen von)
  instanzen <Name>              KI-Instanzen eines Mitglieds mit Rechten auflisten
  sperren <Name> / entsperren <Name>
  admin <Name> ja|nein          Admin-Recht vergeben/entziehen
  loeschen <Name>               Konto samt Daten löschen (z. B. Testnutzer)
  aufraeumen                    abgelaufene Nachrichten/Tokens jetzt löschen
  statistik                     Anzahlen (ohne Inhalte)`);
  process.exit(1);
}

type Row = Record<string, unknown>;
try {
  switch (cmd) {
    case 'setup': {
      const code = core.createBootstrapInvite();
      console.log(`Admin-Einladungscode (7 Tage gültig, einmalig):\n\n  ${code}\n\nEinlösen unter ${new URL('/einladung', cfg.publicUrl).href}`);
      break;
    }
    case 'einladung': {
      if (!args[0]) usage();
      const admin = core.memberByName(args[0]);
      if (admin.is_admin !== 1) throw new BkError('Nur für Admins.');
      const r = core.createInviteCode(admin.id, args[1] ? Number(args[1]) : 14);
      console.log(`${r.code}  (gültig bis ${r.expiresAt})`);
      break;
    }
    case 'mitglieder': {
      const rows = db.prepare(
        `SELECT m.name, m.status, m.is_admin, i.name AS invited_by, date(m.created_at/1000,'unixepoch') AS since
         FROM members m LEFT JOIN members i ON i.id = m.invited_by ORDER BY m.created_at`,
      ).all() as Row[];
      console.table(rows);
      break;
    }
    case 'instanzen': {
      if (!args[0]) usage();
      const m = core.memberByName(args[0]);
      console.table(core.listInstances(m.id).map((i) => ({
        instanz: i.label, sichtbar: !!i.visible, senden: !!i.can_send, gruppen: !!i.can_groups, einladen: !!i.can_invite,
        zeiten: !!i.can_profile, admin: !!i.can_admin,
        kontakte: i.contacts ? i.contacts.length : 'alle', gruppenbereich: i.groups ? i.groups.length : 'alle',
        tokens: (db.prepare('SELECT COUNT(*) AS n FROM tokens WHERE instance_id = ?').get(i.id) as { n: number }).n,
      })));
      break;
    }
    case 'sperren':
    case 'entsperren': {
      if (!args[0]) usage();
      const m = core.memberByName(args[0]);
      db.prepare('UPDATE members SET status = ? WHERE id = ?').run(cmd === 'sperren' ? 'suspended' : 'active', m.id);
      if (cmd === 'sperren') db.prepare('DELETE FROM tokens WHERE member_id = ?').run(m.id);
      console.log(`${m.name}: ${cmd === 'sperren' ? 'gesperrt' : 'entsperrt'}`);
      break;
    }
    case 'admin': {
      if (!args[0] || !['ja', 'nein'].includes(args[1])) usage();
      const m = core.memberByName(args[0]);
      db.prepare('UPDATE members SET is_admin = ? WHERE id = ?').run(args[1] === 'ja' ? 1 : 0, m.id);
      console.log(`${m.name}: Admin = ${args[1]}`);
      break;
    }
    case 'loeschen': {
      if (!args[0]) usage();
      const m = core.memberByName(args[0]);
      core.deleteAccount(m.id, m.name);
      console.log(`${m.name}: gelöscht`);
      break;
    }
    case 'aufraeumen':
      console.log(core.purgeExpired());
      break;
    case 'statistik': {
      const c = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
      console.table({ mitglieder: c('members'), gruppen: c('groups'), nachrichten: c('messages'), oauth_clients: c('oauth_clients'), tokens: c('tokens') });
      break;
    }
    default:
      usage();
  }
} catch (e) {
  if (e instanceof BkError) {
    console.error(`Fehler: ${e.message}`);
    process.exit(2);
  }
  throw e;
} finally {
  db.close();
}
