import { openDb } from '../src/db.js';
import { Core } from '../src/core.js';

export function makeCore(now = () => Date.now()) {
  const db = openDb(':memory:');
  const core = new Core(db, { maxMessageBytes: 20 * 1024, retentionDays: 90, now });
  return { db, core };
}

/** Admin + zwei eingeladene Mitglieder. */
export async function seed(core: Core) {
  const adminCode = core.createBootstrapInvite();
  const admin = await core.redeemInvite(adminCode, 'Admin', 'admin-passwort-123');
  const c1 = core.createInviteCode(admin.id).code;
  const anna = await core.redeemInvite(c1, 'Anna', 'anna-passwort-123');
  const c2 = core.createInviteCode(anna.id).code;
  const ben = await core.redeemInvite(c2, 'Ben', 'ben-passwort-1234');
  const c3 = core.createInviteCode(admin.id).code;
  const cleo = await core.redeemInvite(c3, 'Cleo', 'cleo-passwort-123');
  return { admin, anna, ben, cleo };
}
