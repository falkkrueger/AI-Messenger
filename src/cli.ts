// Admin commands for operating the mailbox. Run on the server or in the container, see README:
//   runuser -u briefkasten -- bash -c 'set -a; . /etc/briefkasten/briefkasten.env; set +a; node dist/cli.js <command> [arguments]'
// Every command also has its original German name (e.g. "members" = "mitglieder").

import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { BkError, Core } from './core.js';
import { setLang } from './i18n.js';

const cfg = loadConfig();
setLang(cfg.language);
const db = openDb(cfg.dbPath);
const core = new Core(db, { maxMessageBytes: cfg.maxMessageBytes, retentionDays: cfg.retentionDays });

const ALIASES: Record<string, string> = {
  einladung: 'invite', mitglieder: 'members', instanzen: 'instances', sperren: 'suspend', entsperren: 'reactivate',
  loeschen: 'delete', aufraeumen: 'cleanup', statistik: 'stats',
};
const [rawCmd, ...args] = process.argv.slice(2);
const cmd = ALIASES[rawCmd] ?? rawCmd;
const yes = (v: string | undefined) => ['yes', 'ja'].includes(String(v));
const no = (v: string | undefined) => ['no', 'nein'].includes(String(v));

function usage(): never {
  console.log(`Commands (German names in brackets also work):
  setup                          one-time admin invite code (only while there is no admin)
  invite <AdminName> [days]      create an invite code on behalf of an admin   [einladung]
  members                        list members (name, status, admin, invited by) [mitglieder]
  instances <Name>               list a member's AI instances with rights      [instanzen]
  suspend <Name> / reactivate <Name>                                            [sperren / entsperren]
  admin <Name> yes|no            grant/revoke admin rights (also ja|nein)
  delete <Name>                  delete an account including its data          [loeschen]
  cleanup                        delete expired messages/tokens now            [aufraeumen]
  stats                          counts (no content)                           [statistik]`);
  process.exit(1);
}

type Row = Record<string, unknown>;
try {
  switch (cmd) {
    case 'setup': {
      const code = core.createBootstrapInvite();
      console.log(`Admin invite code (valid 7 days, single use):\n\n  ${code}\n\nRedeem at ${new URL('/einladung', cfg.publicUrl).href}`);
      break;
    }
    case 'invite': {
      if (!args[0]) usage();
      const admin = core.memberByName(args[0]);
      if (admin.is_admin !== 1) throw new BkError('Admins only.');
      const r = core.createInviteCode(admin.id, args[1] ? Number(args[1]) : 14);
      console.log(`${r.code}  (valid until ${r.expiresAt})`);
      break;
    }
    case 'members': {
      const rows = db.prepare(
        `SELECT m.name, m.status, m.is_admin, i.name AS invited_by, date(m.created_at/1000,'unixepoch') AS since
         FROM members m LEFT JOIN members i ON i.id = m.invited_by ORDER BY m.created_at`,
      ).all() as Row[];
      console.table(rows);
      break;
    }
    case 'instances': {
      if (!args[0]) usage();
      const m = core.memberByName(args[0]);
      console.table(core.listInstances(m.id).map((i) => ({
        instance: i.label, visible: !!i.visible, send: !!i.can_send, groups: !!i.can_groups, invite: !!i.can_invite,
        hours: !!i.can_profile, admin: !!i.can_admin,
        contacts: i.contacts ? i.contacts.length : 'all', groupScope: i.groups ? i.groups.length : 'all',
        ownAIs: i.self_mode === 'some' ? i.peers!.length : i.self_mode,
        tokens: (db.prepare('SELECT COUNT(*) AS n FROM tokens WHERE instance_id = ?').get(i.id) as { n: number }).n,
      })));
      break;
    }
    case 'suspend':
    case 'reactivate': {
      if (!args[0]) usage();
      const m = core.memberByName(args[0]);
      db.prepare('UPDATE members SET status = ? WHERE id = ?').run(cmd === 'suspend' ? 'suspended' : 'active', m.id);
      if (cmd === 'suspend') db.prepare('DELETE FROM tokens WHERE member_id = ?').run(m.id);
      console.log(`${m.name}: ${cmd === 'suspend' ? 'suspended' : 'reactivated'}`);
      break;
    }
    case 'admin': {
      if (!args[0] || !(yes(args[1]) || no(args[1]))) usage();
      const m = core.memberByName(args[0]);
      db.prepare('UPDATE members SET is_admin = ? WHERE id = ?').run(yes(args[1]) ? 1 : 0, m.id);
      console.log(`${m.name}: admin = ${yes(args[1]) ? 'yes' : 'no'}`);
      break;
    }
    case 'delete': {
      if (!args[0]) usage();
      const m = core.memberByName(args[0]);
      core.deleteAccount(m.id, m.name);
      console.log(`${m.name}: deleted`);
      break;
    }
    case 'cleanup':
      console.log(core.purgeExpired());
      break;
    case 'stats': {
      const c = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
      console.table({ members: c('members'), instances: c('instances'), groups: c('groups'), messages: c('messages'), oauth_clients: c('oauth_clients'), tokens: c('tokens') });
      break;
    }
    default:
      usage();
  }
} catch (e) {
  if (e instanceof BkError) {
    console.error(`Error: ${e.message}`);
    process.exit(2);
  }
  throw e;
} finally {
  db.close();
}
