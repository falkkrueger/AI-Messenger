// AI instances: several AIs per account, distinguishable (name @ machine); the person sets rights and scope.
import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeCore, seed } from './helpers.js';
import { openDb } from '../src/db.js';
import { BkError, type Core, type Member } from '../src/core.js';

const ALL = { send: true, groups: true, invite: true, profile: true, admin: true };

let core: Core;
let db: ReturnType<typeof makeCore>['db'];
let admin: Member, anna: Member, ben: Member, cleo: Member;

beforeEach(async () => {
  ({ core, db } = makeCore());
  ({ admin, anna, ben, cleo } = await seed(core));
});

const as = (m: Member, i: { id: string }) => ({ memberId: m.id, instanceId: i.id });

describe('Creating instances', () => {
  it('a new instance may only read; name + machine unique, same name on another machine allowed', () => {
    const h1 = core.findOrCreateInstance(anna.id, 'Hermes', 'server1');
    expect(h1).toMatchObject({ can_send: 0, can_groups: 0, can_invite: 0, can_profile: 0, can_admin: 0, contacts_all: 1, groups_all: 1 });
    expect(core.findOrCreateInstance(anna.id, 'hermes', 'SERVER1').id).toBe(h1.id); // wiederverwendet
    const h2 = core.findOrCreateInstance(anna.id, 'Hermes', 'server2');
    expect(h2.id).not.toBe(h1.id);
    expect(core.findOrCreateInstance(anna.id, 'Claude').host).toBe('');
    expect(() => core.updateInstance(anna.id, h2.id, { host: 'server1' })).toThrow(/schon eine Instanz/);
    expect(() => core.findOrCreateInstance(anna.id, '  ')).toThrow(BkError);
  });

  it('someone else\'s instance cannot be used or managed', () => {
    const i = core.findOrCreateInstance(anna.id, 'Claude', '', ALL);
    expect(() => core.whoami({ memberId: ben.id, instanceId: i.id })).toThrow(/gibt es nicht mehr/);
    expect(() => core.updateInstance(ben.id, i.id, { rights: { send: true } })).toThrow(/nicht gefunden/);
    expect(() => core.deleteInstance(ben.id, i.id)).toThrow(/nicht gefunden/);
  });

  it('whoami shows instance, rights and scope', () => {
    const i = core.findOrCreateInstance(anna.id, 'Hermes', 'pc');
    core.updateInstance(anna.id, i.id, { contacts: [ben.id] });
    const w = core.whoami(as(anna, i)) as { instance: { label: string; rights: Record<string, boolean>; contacts: string[] } };
    expect(w.instance.label).toBe('Hermes @ pc');
    expect(w.instance.rights.send).toBe(false);
    expect(w.instance.contacts).toEqual(['Ben']);
  });

  it('list_members shows others\' visible instances, one\'s own always', () => {
    core.findOrCreateInstance(anna.id, 'Claude');
    const hidden = core.findOrCreateInstance(anna.id, 'Geheim', 'laptop');
    core.updateInstance(anna.id, hidden.id, { visible: false });
    const ownBen = core.findOrCreateInstance(ben.id, 'Hermes', 'pi');
    const fromBen = core.listMembers(as(ben, ownBen)).find((x) => x.name === 'Anna')!;
    expect(fromBen.instances).toEqual(['Claude']);
    const fromAnna = core.listMembers(anna.id).find((x) => x.name === 'Anna')!;
    expect(fromAnna.instances).toEqual(['Claude', 'Geheim @ laptop']);
  });
});

describe('Rights per instance', () => {
  it('without rights: send, reply, groups, invitations, hours blocked – reading works', () => {
    const ro = core.findOrCreateInstance(anna.id, 'Leser');
    core.sendMessage(ben.id, { to: 'Anna', text: 'Hallo' });
    const msg = core.readInbox(as(anna, ro)).messages[0];
    expect(msg.body).toBe('Hallo');
    const forbidden = /darf das nicht/;
    expect(() => core.sendMessage(as(anna, ro), { to: 'Ben', text: 'x' })).toThrow(forbidden);
    expect(() => core.reply(as(anna, ro), msg.id, 'x')).toThrow(forbidden);
    expect(() => core.createGroup(as(anna, ro), 'Neu')).toThrow(forbidden);
    expect(() => core.createInviteCode(as(anna, ro))).toThrow(forbidden);
    expect(() => core.setHours(as(anna, ro), { publicHint: 'abends' })).toThrow(forbidden);
    // marking as read is allowed (the instance's own status)
    expect(core.markRead(as(anna, ro), 'all').marked).toBe(1);
  });

  it('granting rights takes effect immediately', () => {
    const i = core.findOrCreateInstance(anna.id, 'Hermes');
    expect(() => core.sendMessage(as(anna, i), { to: 'Ben', text: 'x' })).toThrow();
    core.updateInstance(anna.id, i.id, { rights: { send: true } });
    expect(core.sendMessage(as(anna, i), { to: 'Ben', text: 'jetzt' }).delivered).toBe(true);
  });

  it('admin right only works if the account is admin and the instance has it', () => {
    const plain = core.findOrCreateInstance(admin.id, 'Claude', '', { send: true });
    expect(() => core.adminSetStatus(as(admin, plain), 'Ben', 'suspended')).toThrow(/darf das nicht/);
    const full = core.findOrCreateInstance(admin.id, 'Admin-KI', '', ALL);
    expect(core.adminSetStatus(as(admin, full), 'Ben', 'suspended').status).toBe('suspended');
    const annaFull = core.findOrCreateInstance(anna.id, 'Claude', '', ALL);
    expect(() => core.adminSetStatus(as(anna, annaFull), 'Cleo', 'suspended')).toThrow(/Nur Admins/);
  });

  it('export via an AI only with full scope', () => {
    const i = core.findOrCreateInstance(anna.id, 'Claude', '', ALL);
    expect(core.exportData(as(anna, i)).profile.name).toBe('Anna');
    core.updateInstance(anna.id, i.id, { contacts: [ben.id] });
    expect(() => core.exportData(as(anna, i))).toThrow(/eingeschränkten Sichtbereich/);
  });
});

describe('Scope: contacts', () => {
  it('instance only for Ben: sees/writes only Ben, not Cleo', () => {
    const i = core.findOrCreateInstance(anna.id, 'Hermes', 'pc', { send: true });
    core.updateInstance(anna.id, i.id, { contacts: [ben.id] });
    const fromBen = core.sendMessage(ben.id, { to: 'Anna', text: 'von Ben' });
    const fromCleo = core.sendMessage(cleo.id, { to: 'Anna', text: 'von Cleo' });
    const inbox = core.readInbox(as(anna, i));
    expect(inbox.messages.map((m) => m.body)).toEqual(['von Ben']);
    expect(inbox.unreadTotal).toBe(1);
    expect(() => core.getThread(as(anna, i), fromCleo.id)).toThrow(/nicht gefunden/);
    expect(() => core.reply(as(anna, i), fromCleo.id, 'x')).toThrow(/nicht gefunden/);
    expect(() => core.markRead(as(anna, i), [fromCleo.id])).toThrow(/nicht gefunden/);
    expect(core.getThread(as(anna, i), fromBen.id)).toHaveLength(1);
    expect(() => core.sendMessage(as(anna, i), { to: 'Cleo', text: 'x' })).toThrow(/nicht freigegeben/);
    expect(() => core.getHours(as(anna, i), 'Cleo')).toThrow(/nicht freigegeben/);
    expect(core.sendMessage(as(anna, i), { to: 'Ben', text: 'ok' }).delivered).toBe(true);
    // without an instance (the person herself) Anna sees everything
    expect(core.readInbox(anna.id).messages).toHaveLength(2);
    const members = core.listMembers(as(anna, i));
    expect(members.find((x) => x.name === 'Cleo')).toMatchObject({ notForThisInstance: 'nicht freigegeben' });
    expect(members.find((x) => x.name === 'Ben')).not.toHaveProperty('notForThisInstance');
  });

  it('invalid IDs (others\', one\'s own) are ignored when saving', () => {
    const i = core.findOrCreateInstance(anna.id, 'X');
    core.updateInstance(anna.id, i.id, { contacts: [ben.id, anna.id, 'gibtsnicht'] });
    expect(core.listInstances(anna.id)[0].contacts).toEqual([ben.id]);
  });
});

describe('Scope: groups', () => {
  it('instance only for G1: G2 invisible, blocked; a group it founds itself is allowed', () => {
    core.createGroup(anna.id, 'G1');
    core.createGroup(anna.id, 'G2');
    for (const g of ['G1', 'G2']) {
      core.requestJoin(ben.id, g);
      const r = core.listJoinRequests(anna.id).toDecide.find((x) => x.group === g)!;
      core.decideJoin(anna.id, r.requestId, true);
    }
    const g1 = core.groupByName('G1');
    const i = core.findOrCreateInstance(anna.id, 'Hermes', '', { send: true, groups: true });
    core.updateInstance(anna.id, i.id, { groups: [g1.id] });
    core.sendMessage(ben.id, { group: 'G1', text: 'in G1' });
    const inG2 = core.sendMessage(ben.id, { group: 'G2', text: 'in G2' });
    expect(core.readInbox(as(anna, i)).messages.map((m) => m.body)).toEqual(['in G1']);
    expect(() => core.readInbox(as(anna, i), { group: 'G2' })).toThrow(/nicht freigegeben/);
    expect(() => core.sendMessage(as(anna, i), { group: 'G2', text: 'x' })).toThrow(/nicht freigegeben/);
    expect(() => core.getThread(as(anna, i), inG2.id)).toThrow(/nicht gefunden/);
    const groups = core.listGroups(as(anna, i));
    expect(groups.find((g) => g.name === 'G2')).toEqual({ name: 'G2', description: '', memberCount: 2, notForThisInstance: 'nicht freigegeben' });
    expect(groups.find((g) => g.name === 'G1')).toHaveProperty('members');
    expect((core.whoami(as(anna, i)) as { groups: { name: string }[] }).groups.map((g) => g.name)).toEqual(['G1']);
    core.createGroup(as(anna, i), 'G3');
    expect(core.sendMessage(as(anna, i), { group: 'G3', text: 'eigene' }).delivered).toBe(true);
    // the instance does not see join requests for groups it is not allowed in
    core.requestJoin(cleo.id, 'G2');
    expect(core.listJoinRequests(as(anna, i)).toDecide).toHaveLength(0);
    expect(core.listJoinRequests(anna.id).toDecide).toHaveLength(1);
  });

  it('leaving removes the group from the own instances\' permissions', () => {
    core.createGroup(ben.id, 'GX');
    core.requestJoin(anna.id, 'GX');
    core.decideJoin(ben.id, core.listJoinRequests(ben.id).toDecide[0].requestId, true);
    const i = core.findOrCreateInstance(anna.id, 'H');
    core.updateInstance(anna.id, i.id, { groups: [core.groupByName('GX').id] });
    expect(core.listInstances(anna.id)[0].groups).toHaveLength(1);
    core.leaveGroup(anna.id, 'GX');
    expect(core.listInstances(anna.id)[0].groups).toEqual([]);
  });
});

describe('Distinguishability and read status', () => {
  it('sender shows person · instance @ machine; messages without instance only the name', () => {
    const h = core.findOrCreateInstance(anna.id, 'Hermes', 'server1', { send: true });
    core.sendMessage(as(anna, h), { to: 'Ben', text: 'von Hermes' });
    core.sendMessage(anna.id, { to: 'Ben', text: 'von Anna selbst' });
    const froms = core.readInbox(ben.id).messages.map((m) => m.from);
    expect(froms).toEqual(['Anna · Hermes @ server1', 'Anna']);
    // eigene Nachricht im Thread einer anderen Instanz
    const c = core.findOrCreateInstance(anna.id, 'Claude', 'laptop', ALL);
    const id = core.readInbox(ben.id).messages[0].id;
    expect(core.getThread(as(anna, c), id)[0].from).toBe('dir · Hermes @ server1');
  });

  it('every instance has its own read status', () => {
    const c = core.findOrCreateInstance(anna.id, 'Claude', '', ALL);
    const h = core.findOrCreateInstance(anna.id, 'Hermes', 'pc');
    core.sendMessage(ben.id, { to: 'Anna', text: 'eins' });
    expect(core.markRead(as(anna, h), 'all').marked).toBe(1);
    expect(core.unreadCount(as(anna, h))).toBe(0);
    expect(core.unreadCount(as(anna, c))).toBe(1); // Claude still sees it as new
    expect(core.unreadCount(anna.id)).toBe(1);
    const m = core.readInbox(as(anna, c)).messages[0];
    core.reply(as(anna, c), m.id, 'gelesen');
    expect(core.unreadCount(as(anna, c))).toBe(0);
  });

  it('deleting an instance only ends its access, messages stay (with label)', () => {
    const h = core.findOrCreateInstance(anna.id, 'Hermes', 'pc', { send: true });
    core.sendMessage(as(anna, h), { to: 'Ben', text: 'bleibt' });
    expect(core.deleteInstance(anna.id, h.id).deleted).toBe('Hermes @ pc');
    expect(() => core.readInbox(as(anna, h))).toThrow(/gibt es nicht mehr/);
    expect(core.readInbox(ben.id).messages[0].from).toBe('Anna · Hermes @ pc');
  });
});

describe('Migrating existing databases', () => {
  it('v0 → v2: an account with tokens gets an instance “Claude” with all rights, tokens + read status attached', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bk-mig-'));
    const path = join(dir, 'alt.db');
    try {
      // rebuild the state before instances: current schema, then remove the instance parts
      const tmp = openDb(path);
      tmp.close();
      const raw = new DatabaseSync(path);
      raw.exec(`
        DROP INDEX idx_msg_recipient_instance;
        ALTER TABLE messages DROP COLUMN recipient_instance_id; ALTER TABLE messages DROP COLUMN sender_instance_id;
        DROP TABLE instance_peers;
        DROP TABLE instance_contacts; DROP TABLE instance_groups;
        ALTER TABLE tokens DROP COLUMN instance_id; ALTER TABLE auth_codes DROP COLUMN instance_id;
        ALTER TABLE messages DROP COLUMN sender_label; DROP TABLE instances;
        DROP TABLE message_reads;
        CREATE TABLE message_reads (message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
          member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, read_at INTEGER NOT NULL, PRIMARY KEY (message_id, member_id));
        INSERT INTO members (id, name, pw_hash, is_admin, created_at) VALUES ('m1', 'Admin', 'x', 1, 1), ('m2', 'Anna', 'x', 0, 1);
        INSERT INTO messages (id, sender_id, recipient_id, thread_id, body, created_at) VALUES ('n1', 'm2', 'm1', 'n1', 'hi', 1);
        INSERT INTO message_reads VALUES ('n1', 'm1', 5);
        INSERT INTO tokens (token_hash, kind, member_id, client_id, created_at) VALUES ('h1', 'refresh', 'm1', 'c1', 1), ('h2', 'api', 'm1', NULL, 1);
        PRAGMA user_version = 0;`);
      raw.close();
      const db2 = openDb(path);
      expect((db2.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
      const inst = db2.prepare('SELECT * FROM instances').all() as { id: string; member_id: string; name: string; can_send: number; can_admin: number; self_mode: string }[];
      expect(inst).toHaveLength(1);
      expect(inst[0]).toMatchObject({ member_id: 'm1', name: 'Claude', can_send: 1, can_admin: 1, self_mode: 'none' });
      expect(db2.prepare('SELECT COUNT(*) AS n FROM tokens WHERE instance_id = ?').get(inst[0].id)).toEqual({ n: 2 });
      expect(db2.prepare('SELECT reader FROM message_reads').get()).toEqual({ reader: inst[0].id });
      db2.close();
      // opening a second time does not migrate again
      const db3 = openDb(path);
      expect((db3.prepare('SELECT COUNT(*) AS n FROM instances').get() as { n: number }).n).toBe(1);
      db3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a new database starts directly at the latest version', () => {
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
  });
});

describe('Exchange between one\'s own AIs (controlled by the human)', () => {
  const setup = () => {
    const claude = core.findOrCreateInstance(anna.id, 'Claude', 'laptop', { send: true });
    const hermes = core.findOrCreateInstance(anna.id, 'Hermes', 'server1', { send: true });
    const third = core.findOrCreateInstance(anna.id, 'Hermes', 'server2', { send: true });
    return { claude, hermes, third };
  };

  it('default: no exchange – sending refused with a pointer to /konto', () => {
    const { claude } = setup();
    expect(() => core.sendMessage(as(anna, claude), { instance: 'Hermes @ server1', text: 'x' })).toThrow(/nicht schreiben.*\/konto/s);
  });

  it('both directions allowed: back and forth with thread, labels, own read status', () => {
    const { claude, hermes, third } = setup();
    core.updateInstance(anna.id, claude.id, { peers: [hermes.id] });
    core.updateInstance(anna.id, hermes.id, { peers: [claude.id] });
    const sent = core.sendMessage(as(anna, claude), { instance: 'Hermes @ server1', text: 'Hallo Hermes' });
    expect(sent.hints).toEqual([]);
    const inH = core.readInbox(as(anna, hermes));
    expect(inH.messages).toHaveLength(1);
    expect(inH.messages[0]).toMatchObject({ from: 'dir · Claude @ laptop', to: 'deine KI Hermes @ server1', body: 'Hallo Hermes', read: false });
    // another own AI, the person without an instance and other members do not see the internal message in their inbox
    expect(core.readInbox(as(anna, third)).messages).toHaveLength(0);
    expect(core.readInbox(ben.id).messages).toHaveLength(0);
    expect(() => core.getThread(as(anna, third), sent.id)).toThrow(/nicht gefunden/);
    expect(() => core.getThread(ben.id, sent.id)).toThrow(/nicht gefunden/);
    // the reply goes back to Claude
    core.reply(as(anna, hermes), inH.messages[0].id, 'Hallo Claude');
    const inC = core.readInbox(as(anna, claude));
    expect(inC.messages.map((m) => [m.from, m.body])).toEqual([['dir · Hermes @ server1', 'Hallo Claude']]);
    expect(core.getThread(as(anna, claude), sent.id).map((m) => m.body)).toEqual(['Hallo Hermes', 'Hallo Claude']);
    expect(core.unreadCount(as(anna, hermes))).toBe(0); // durch Antwort gelesen
    expect(core.unreadCount(as(anna, claude))).toBe(1);
    expect(core.markRead(as(anna, claude), 'all').marked).toBe(1);
  });

  it('only one direction allowed: delivered with a hint, the recipient reads only after approval', () => {
    const { claude, hermes } = setup();
    core.updateInstance(anna.id, claude.id, { peers: 'all' });
    const sent = core.sendMessage(as(anna, claude), { instance: 'hermes @ SERVER1', text: 'eins' });
    expect(sent.hints[0]).toMatch(/erst lesen, wenn/);
    expect(core.readInbox(as(anna, hermes)).messages).toHaveLength(0);
    expect(() => core.reply(as(anna, hermes), sent.id, 'x')).toThrow(/nicht gefunden/);
    core.updateInstance(anna.id, hermes.id, { peers: [claude.id] });
    expect(core.readInbox(as(anna, hermes)).messages.map((m) => m.body)).toEqual(['eins']);
    // Hermes may reply because Hermes→Claude is allowed
    expect(core.reply(as(anna, hermes), sent.id, 'zwei').delivered).toBe(true);
  });

  it('permission for specific AIs; senders not allowed stay invisible', () => {
    const { claude, hermes, third } = setup();
    core.updateInstance(anna.id, claude.id, { peers: 'all' });
    core.updateInstance(anna.id, third.id, { peers: 'all' });
    core.updateInstance(anna.id, hermes.id, { peers: [claude.id] });
    core.sendMessage(as(anna, claude), { instance: 'Hermes @ server1', text: 'von Claude' });
    core.sendMessage(as(anna, third), { instance: 'Hermes @ server1', text: 'von server2' });
    expect(core.readInbox(as(anna, hermes)).messages.map((m) => m.body)).toEqual(['von Claude']);
  });

  it('ambiguous name needs the machine; unknown AI; not to oneself; foreign "to" with instance', () => {
    const { claude } = setup();
    core.updateInstance(anna.id, claude.id, { peers: 'all' });
    expect(() => core.sendMessage(as(anna, claude), { instance: 'Hermes', text: 'x' })).toThrow(/mit Rechner/);
    expect(() => core.sendMessage(as(anna, claude), { instance: 'Gibtsnicht', text: 'x' })).toThrow(/keine KI-Instanz/);
    expect(() => core.sendMessage(as(anna, claude), { instance: 'Claude @ laptop', text: 'x' })).toThrow(/an dich selbst/);
    expect(() => core.sendMessage(as(anna, claude), { to: 'Ben', instance: 'Hermes @ server2', text: 'x' })).toThrow(/eigenen anderen KIs/);
    expect(() => core.sendMessage(as(anna, claude), { to: 'Anna', text: 'x' })).toThrow(/Feld „instance“/);
    // another member's instance cannot be addressed
    core.findOrCreateInstance(ben.id, 'BenKI');
    expect(() => core.sendMessage(as(anna, claude), { instance: 'BenKI', text: 'x' })).toThrow(/keine KI-Instanz/);
  });

  it('no internal sending without send right; permissions can only be saved for own instances', () => {
    const ro = core.findOrCreateInstance(anna.id, 'Leser');
    core.findOrCreateInstance(anna.id, 'Ziel');
    core.updateInstance(anna.id, ro.id, { peers: 'all' });
    expect(() => core.sendMessage(as(anna, ro), { instance: 'Ziel', text: 'x' })).toThrow(/darf das nicht/);
    const benInst = core.findOrCreateInstance(ben.id, 'BenKI');
    core.updateInstance(anna.id, ro.id, { peers: [benInst.id, ro.id] });
    expect(core.listInstances(anna.id).find((i) => i.id === ro.id)!.peers).toEqual([]);
  });

  it('whoami shows the permissions; a deleted recipient AI takes its internal messages with it', () => {
    const { claude, hermes } = setup();
    core.updateInstance(anna.id, claude.id, { peers: [hermes.id] });
    const w = core.whoami(as(anna, claude)) as { instance: { ownInstances: string[] } };
    expect(w.instance.ownInstances).toEqual(['Hermes @ server1']);
    const sent = core.sendMessage(as(anna, claude), { instance: 'Hermes @ server1', text: 'weg' });
    core.deleteInstance(anna.id, hermes.id);
    expect(() => core.getThread(as(anna, claude), sent.id)).toThrow(/nicht gefunden/);
  });
});
