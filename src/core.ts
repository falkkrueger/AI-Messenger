// Business logic of the mailbox. Every function receives the acting member (and optionally one of
// their AI instances) and acts exclusively on their behalf. There is no function through which a member
// acts on behalf of another member.

import type { DB } from './db.js';
import { tx } from './db.js';
import { hashPassword, inviteCode, normalizeInviteCode, randomId, sha256, verifyPassword } from './crypto.js';
import { HoursFormatError, formatLocal, isOpenAt, isValidTimezone, nextOpening, parseWindows } from './hours.js';
import { tr } from './i18n.js';

export class BkError extends Error {
  constructor(message: string, public code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' = 'invalid') {
    super(message);
  }
}

export interface Member {
  id: string;
  name: string;
  pw_hash: string;
  is_admin: number;
  status: 'active' | 'suspended';
  invited_by: string | null;
  created_at: number;
  agent_window: string | null;
  approval_window: string | null;
  timezone: string;
  public_hint: string | null;
}

export interface Group {
  id: string;
  name: string;
  description: string;
  created_by: string | null;
  created_at: number;
}

export interface Message {
  id: string;
  sender_id: string;
  recipient_id: string | null;
  group_id: string | null;
  thread_id: string;
  reply_to: string | null;
  body: string;
  created_at: number;
  sender_label: string | null; // sender's instance, e.g. “Hermes @ server1”
  sender_instance_id: string | null;
  recipient_instance_id: string | null; // set = internal message between one's own AIs
}

export interface MessageView {
  id: string;
  from: string;
  to: string; // "you", the recipient's name or "Group: X"
  groupName: string | null;
  threadId: string;
  replyTo: string | null;
  sentAt: string; // ISO
  read: boolean;
  body: string;
}

export interface CoreOptions {
  maxMessageBytes: number;
  retentionDays: number;
  now?: () => number;
}

/** Who acts: the person alone (CLI, tests) or one specific AI instance of that person (MCP). */
export type ActorRef = string | { memberId: string; instanceId: string };

export interface Instance {
  id: string;
  member_id: string;
  name: string;
  host: string;
  visible: number;
  can_send: number;
  can_groups: number;
  can_invite: number;
  can_profile: number;
  can_admin: number;
  contacts_all: number;
  groups_all: number;
  self_mode: 'none' | 'all' | 'some'; // exchange with one's own other AIs
  created_at: number;
}

export type Right = 'send' | 'groups' | 'invite' | 'profile' | 'admin';
export const RIGHTS: Record<Right, string> = {
  send: 'send and reply to messages',
  groups: 'create, join, invite to, decide on requests for and leave groups',
  invite: 'create invite codes for new people',
  profile: 'change opening hours',
  admin: 'admin tools (suspend members)',
};
/** Localised description of a right. */
export const rightLabel = (r: Right) => tr(RIGHTS[r]);

/** “Hermes @ server1” or “Claude” */
export function instanceLabel(name: string, host: string): string {
  return host ? `${name} @ ${host}` : name;
}

interface Ctx {
  id: string; // member ID
  m: Member;
  inst: Instance | null;
  reader: string; // key for the read status: instance ID or '' (no instance)
}

const INSTANCE_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,38}[\p{L}\p{N}]$|^[\p{L}\p{N}]$/u;

export function validateInstanceName(name: string, label = tr('AI name')): string {
  const n = name.trim().replace(/\s+/g, ' ');
  if (!INSTANCE_RE.test(n)) throw new BkError(tr('{label}: 1–40 characters: letters, digits, spaces, dot, hyphen or underscore.', { label }));
  return n;
}

const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,38}[\p{L}\p{N}]$/u;
const GROUP_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._\-–&,()!?']{0,58}[\p{L}\p{N})!?.]$/u;

export function validateName(name: string): string {
  const n = name.trim().replace(/\s+/g, ' ');
  if (!NAME_RE.test(n)) throw new BkError(tr('Name: 2–40 characters: letters, digits, spaces, dot, hyphen or underscore.'));
  return n;
}

export function validatePassword(pw: string): void {
  if (pw.length < 10) throw new BkError(tr('The password must be at least 10 characters long.'));
  if (pw.length > 200) throw new BkError(tr('The password is too long (max. 200 characters).'));
}

export class Core {
  readonly now: () => number;
  constructor(public db: DB, public opts: CoreOptions) {
    this.now = opts.now ?? Date.now;
  }

  // ---------- Helpers ----------

  private one<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...(params as never[])) as T | undefined;
  }
  private all<T>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...(params as never[])) as T[];
  }
  private run(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).run(...(params as never[]));
  }

  getMember(id: string): Member | undefined {
    return this.one<Member>('SELECT * FROM members WHERE id = ?', id);
  }

  /** Returns the acting member or throws if it does not exist (any more) or is suspended. */
  actor(id: string): Member {
    const m = this.getMember(id);
    if (!m) throw new BkError(tr('Your account no longer exists.'), 'forbidden');
    if (m.status !== 'active') throw new BkError(tr('Your account is suspended. Please contact the admins.'), 'forbidden');
    return m;
  }

  /** Resolve the acting person and, if given, the instance. The instance must belong to the person. */
  private ctx(a: ActorRef): Ctx {
    const memberId = typeof a === 'string' ? a : a.memberId;
    const m = this.actor(memberId);
    if (typeof a === 'string') return { id: m.id, m, inst: null, reader: '' };
    const inst = this.one<Instance>('SELECT * FROM instances WHERE id = ? AND member_id = ?', a.instanceId, m.id);
    if (!inst) throw new BkError(tr('This AI instance no longer exists. Please reconnect.'), 'forbidden');
    return { id: m.id, m, inst, reader: inst.id };
  }

  /** Check a right of the instance (no instance = the human themselves = everything allowed). */
  private need(c: Ctx, right: Right) {
    if (!c.inst) return;
    const ok = { send: c.inst.can_send, groups: c.inst.can_groups, invite: c.inst.can_invite, profile: c.inst.can_profile, admin: c.inst.can_admin }[right];
    if (!ok) {
      throw new BkError(
        tr('This AI instance (“{label}”) is not allowed to {right}. Only the person themselves can enable that on their account page (/konto).',
          { label: instanceLabel(c.inst.name, c.inst.host), right: rightLabel(right) }), 'forbidden',
      );
    }
  }

  /** May the instance communicate directly with (or act concerning) this member? */
  private contactOk(c: Ctx, memberId: string): boolean {
    if (!c.inst || c.inst.contacts_all || memberId === c.id) return true;
    return !!this.one('SELECT 1 FROM instance_contacts WHERE instance_id = ? AND member_id = ?', c.inst.id, memberId);
  }

  /** Is the group allowed for the instance? */
  private groupOk(c: Ctx, groupId: string): boolean {
    if (!c.inst || c.inst.groups_all) return true;
    return !!this.one('SELECT 1 FROM instance_groups WHERE instance_id = ? AND group_id = ?', c.inst.id, groupId);
  }

  private needContact(c: Ctx, t: Member) {
    if (!this.contactOk(c, t.id)) {
      throw new BkError(tr('This AI instance is not allowed to deal with “{name}”. Only the person themselves can change that on /konto.', { name: t.name }), 'forbidden');
    }
  }

  private needGroup(c: Ctx, g: Group) {
    if (!this.groupOk(c, g.id)) {
      throw new BkError(tr('This AI instance is not allowed in the group “{group}”. Only the person themselves can change that on /konto.', { group: g.name }), 'forbidden');
    }
  }

  /** May instance `inst` exchange messages with the own instance `otherId` (from the view of `inst`)? */
  private peerOk(inst: Instance, otherId: string | null): boolean {
    if (!otherId || otherId === inst.id || inst.self_mode === 'none') return false;
    if (inst.self_mode === 'all') return true;
    return !!this.one('SELECT 1 FROM instance_peers WHERE instance_id = ? AND peer_id = ?', inst.id, otherId);
  }

  /** Find an own instance by its label: “Hermes @ server1” or “Hermes” (if unambiguous). */
  private ownInstanceByLabel(memberId: string, label: string): Instance {
    const [name, host] = label.includes('@') ? label.split('@').map((x) => x.trim()) : [label.trim(), null];
    const rows = this.all<Instance>(
      `SELECT * FROM instances WHERE member_id = ? AND name = ? COLLATE NOCASE${host !== null ? ' AND host = ? COLLATE NOCASE' : ''}`,
      ...(host !== null ? [memberId, name, host] : [memberId, name]),
    );
    if (rows.length === 1) return rows[0];
    if (rows.length > 1) throw new BkError(tr('Several of your AIs are called “{name}” – please add the machine, e.g. “{name} @ {host}”.', { name, host: rows[0].host || tr('machine') }));
    throw new BkError(tr('You have no AI instance “{label}”.', { label }), 'not_found');
  }

  private labelOf(instanceId: string | null): string {
    if (!instanceId) return tr('(deleted AI)');
    const i = this.one<{ name: string; host: string }>('SELECT name, host FROM instances WHERE id = ?', instanceId);
    return i ? instanceLabel(i.name, i.host) : tr('(deleted AI)');
  }

  /** SQL conditions restricting received messages (alias m) to the instance's scope. */
  private scopeSql(c: Ctx): { sql: string; params: unknown[] } {
    if (!c.inst) return { sql: '', params: [] };
    let sql = '';
    const params: unknown[] = [];
    if (!c.inst.contacts_all) {
      // received direct messages only from allowed people
      sql += ' AND (m.group_id IS NOT NULL OR m.sender_id IN (SELECT member_id FROM instance_contacts WHERE instance_id = ?))';
      params.push(c.inst.id);
    }
    if (!c.inst.groups_all) {
      sql += ' AND (m.group_id IS NULL OR m.group_id IN (SELECT group_id FROM instance_groups WHERE instance_id = ?))';
      params.push(c.inst.id);
    }
    return { sql, params };
  }

  memberByName(name: string): Member {
    const m = this.one<Member>('SELECT * FROM members WHERE name = ? COLLATE NOCASE', name.trim());
    if (!m) throw new BkError(tr('No member named “{name}”.', { name }), 'not_found');
    return m;
  }

  groupByName(name: string): Group {
    const g = this.one<Group>('SELECT * FROM groups WHERE name = ? COLLATE NOCASE', name.trim());
    if (!g) throw new BkError(tr('No group named “{name}”.', { name }), 'not_found');
    return g;
  }

  private nameOf(id: string | null): string {
    if (!id) return tr('(deleted member)');
    return this.one<{ name: string }>('SELECT name FROM members WHERE id = ?', id)?.name ?? tr('(deleted member)');
  }

  groupRole(groupId: string, memberId: string): 'owner' | 'admin' | 'member' | null {
    return this.one<{ role: 'owner' | 'admin' | 'member' }>(
      'SELECT role FROM group_members WHERE group_id = ? AND member_id = ?', groupId, memberId,
    )?.role ?? null;
  }

  private isGroupAdmin(groupId: string, memberId: string): boolean {
    const r = this.groupRole(groupId, memberId);
    return r === 'owner' || r === 'admin';
  }

  // ---------- AI instances (managed only by the person themselves: account page, CLI) ----------

  listInstances(memberId: string) {
    return this.all<Instance>('SELECT * FROM instances WHERE member_id = ? ORDER BY created_at', memberId).map((i) => ({
      ...i,
      label: instanceLabel(i.name, i.host),
      contacts: i.contacts_all ? null : this.all<{ member_id: string }>('SELECT member_id FROM instance_contacts WHERE instance_id = ?', i.id).map((r) => r.member_id),
      groups: i.groups_all ? null : this.all<{ group_id: string }>('SELECT group_id FROM instance_groups WHERE instance_id = ?', i.id).map((r) => r.group_id),
      peers: i.self_mode === 'some' ? this.all<{ peer_id: string }>('SELECT peer_id FROM instance_peers WHERE instance_id = ?', i.id).map((r) => r.peer_id) : null,
    }));
  }

  getInstance(memberId: string, instanceId: string): Instance {
    const i = this.one<Instance>('SELECT * FROM instances WHERE id = ? AND member_id = ?', instanceId, memberId);
    if (!i) throw new BkError(tr('AI instance not found.'), 'not_found');
    return i;
  }

  /** Find an existing instance (same name + machine) or create it. New instances may only read. */
  findOrCreateInstance(memberId: string, name: string, host = '', rights?: Partial<Record<Right, boolean>>): Instance {
    this.actor(memberId);
    const n = validateInstanceName(name);
    const h = host.trim() === '' ? '' : validateInstanceName(host, tr('Machine'));
    const existing = this.one<Instance>(
      'SELECT * FROM instances WHERE member_id = ? AND name = ? COLLATE NOCASE AND host = ? COLLATE NOCASE', memberId, n, h,
    );
    if (existing) return existing;
    const count = this.one<{ n: number }>('SELECT COUNT(*) AS n FROM instances WHERE member_id = ?', memberId)!.n;
    if (count >= 20) throw new BkError(tr('At most 20 AI instances per person.'), 'conflict');
    const id = randomId();
    const r = rights ?? {};
    this.run(
      `INSERT INTO instances (id, member_id, name, host, can_send, can_groups, can_invite, can_profile, can_admin, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, memberId, n, h, r.send ? 1 : 0, r.groups ? 1 : 0, r.invite ? 1 : 0, r.profile ? 1 : 0, r.admin ? 1 : 0, this.now(),
    );
    return this.getInstance(memberId, id);
  }

  updateInstance(memberId: string, instanceId: string, input: {
    name?: string; host?: string; visible?: boolean;
    rights?: Partial<Record<Right, boolean>>;
    contacts?: 'all' | string[]; // member IDs
    groups?: 'all' | string[]; // group IDs
    peers?: 'none' | 'all' | string[]; // own other instances (IDs)
  }) {
    this.actor(memberId);
    const inst = this.getInstance(memberId, instanceId);
    const name = input.name !== undefined ? validateInstanceName(input.name) : inst.name;
    const host = input.host !== undefined ? (input.host.trim() === '' ? '' : validateInstanceName(input.host, tr('Machine'))) : inst.host;
    if ((name !== inst.name || host !== inst.host) && this.one(
      'SELECT 1 FROM instances WHERE member_id = ? AND name = ? COLLATE NOCASE AND host = ? COLLATE NOCASE AND id <> ?', memberId, name, host, inst.id,
    )) throw new BkError(tr('There already is an instance “{label}”.', { label: instanceLabel(name, host) }), 'conflict');
    const r = input.rights;
    const bit = (k: Right, old: number) => (r && k in r ? (r[k] ? 1 : 0) : old);
    tx(this.db, () => {
      this.run(
        `UPDATE instances SET name = ?, host = ?, visible = ?, can_send = ?, can_groups = ?, can_invite = ?, can_profile = ?, can_admin = ?,
           contacts_all = ?, groups_all = ?, self_mode = ? WHERE id = ?`,
        name, host, input.visible === undefined ? inst.visible : input.visible ? 1 : 0,
        bit('send', inst.can_send), bit('groups', inst.can_groups), bit('invite', inst.can_invite), bit('profile', inst.can_profile), bit('admin', inst.can_admin),
        input.contacts === undefined ? inst.contacts_all : input.contacts === 'all' ? 1 : 0,
        input.groups === undefined ? inst.groups_all : input.groups === 'all' ? 1 : 0,
        input.peers === undefined ? inst.self_mode : Array.isArray(input.peers) ? 'some' : input.peers,
        inst.id,
      );
      if (Array.isArray(input.contacts)) {
        this.run('DELETE FROM instance_contacts WHERE instance_id = ?', inst.id);
        for (const mid of input.contacts) {
          if (mid !== memberId && this.getMember(mid)) this.run('INSERT OR IGNORE INTO instance_contacts VALUES (?, ?)', inst.id, mid);
        }
      }
      if (input.peers !== undefined) {
        this.run('DELETE FROM instance_peers WHERE instance_id = ?', inst.id);
        for (const pid of Array.isArray(input.peers) ? input.peers : []) {
          if (pid !== inst.id && this.one('SELECT 1 FROM instances WHERE id = ? AND member_id = ?', pid, memberId)) {
            this.run('INSERT OR IGNORE INTO instance_peers VALUES (?, ?)', inst.id, pid);
          }
        }
      }
      if (Array.isArray(input.groups)) {
        this.run('DELETE FROM instance_groups WHERE instance_id = ?', inst.id);
        for (const gid of input.groups) {
          if (this.groupRole(gid, memberId)) this.run('INSERT OR IGNORE INTO instance_groups VALUES (?, ?)', inst.id, gid);
        }
      }
    });
    return this.getInstance(memberId, instanceId);
  }

  /** Delete an instance – all its tokens and connections end (CASCADE). */
  deleteInstance(memberId: string, instanceId: string) {
    const inst = this.getInstance(memberId, instanceId);
    this.run('DELETE FROM instances WHERE id = ?', inst.id);
    return { deleted: instanceLabel(inst.name, inst.host) };
  }

  // ---------- Invitations & accounts ----------

  memberCount(): number {
    return this.one<{ n: number }>('SELECT COUNT(*) AS n FROM members')!.n;
  }

  /** Einmaliger Admin-Bootstrap (CLI). Nur solange es keinen Admin gibt. */
  createBootstrapInvite(validDays = 7): string {
    const admins = this.one<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE is_admin = 1')!.n;
    if (admins > 0) throw new BkError(tr('There already is an admin. Bootstrap is no longer possible.'), 'conflict');
    const code = inviteCode();
    this.run(
      'INSERT INTO invite_codes (code_hash, created_by, make_admin, created_at, expires_at) VALUES (?, NULL, 1, ?, ?)',
      sha256(code), this.now(), this.now() + validDays * 86_400_000,
    );
    return code;
  }

  createInviteCode(a: ActorRef, validDays = 14): { code: string; expiresAt: string } {
    const c = this.ctx(a);
    this.need(c, 'invite');
    const actorId = c.id;
    if (!(validDays >= 1 && validDays <= 60)) throw new BkError(tr('Validity: 1 to 60 days.'));
    const open = this.one<{ n: number }>(
      'SELECT COUNT(*) AS n FROM invite_codes WHERE created_by = ? AND used_by IS NULL AND expires_at > ?', actorId, this.now(),
    )!.n;
    if (open >= 5) throw new BkError(tr('You already have 5 open invite codes. Wait until some are redeemed or have expired.'), 'conflict');
    const code = inviteCode();
    const expires = this.now() + validDays * 86_400_000;
    this.run(
      'INSERT INTO invite_codes (code_hash, created_by, make_admin, created_at, expires_at) VALUES (?, ?, 0, ?, ?)',
      sha256(code), actorId, this.now(), expires,
    );
    return { code, expiresAt: new Date(expires).toISOString() };
  }

  async redeemInvite(code: string, name: string, password: string): Promise<Member> {
    const n = validateName(name);
    validatePassword(password);
    const hash = sha256(normalizeInviteCode(code));
    const pwHash = await hashPassword(password);
    return tx(this.db, () => {
      const inv = this.one<{ created_by: string | null; make_admin: number; expires_at: number; used_by: string | null; used_at: number | null }>(
        'SELECT * FROM invite_codes WHERE code_hash = ?', hash,
      );
      if (!inv || inv.used_at !== null || inv.expires_at <= this.now()) {
        throw new BkError(tr('This invite code is invalid, expired or already used.'), 'forbidden');
      }
      if (inv.created_by) {
        const inviter = this.getMember(inv.created_by);
        if (!inviter || inviter.status !== 'active') throw new BkError(tr('This invite code is no longer valid.'), 'forbidden');
      }
      if (this.one('SELECT 1 FROM members WHERE name = ? COLLATE NOCASE', n)) {
        throw new BkError(tr('The name “{name}” is already taken.', { name: n }), 'conflict');
      }
      const id = randomId();
      this.run(
        'INSERT INTO members (id, name, pw_hash, is_admin, status, invited_by, created_at) VALUES (?, ?, ?, ?, \'active\', ?, ?)',
        id, n, pwHash, inv.make_admin, inv.created_by, this.now(),
      );
      this.run('UPDATE invite_codes SET used_by = ?, used_at = ? WHERE code_hash = ?', id, this.now(), hash);
      return this.getMember(id)!;
    });
  }

  /** Checks name + password. Returns active members only. */
  async authenticate(name: string, password: string): Promise<Member | null> {
    const m = this.one<Member>('SELECT * FROM members WHERE name = ? COLLATE NOCASE', name.trim());
    if (!m) {
      // spend the same time so that names cannot be guessed from the response time
      await verifyPassword(password, 'scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
      return null;
    }
    const ok = await verifyPassword(password, m.pw_hash);
    if (!ok || m.status !== 'active') return null;
    return m;
  }

  async changePassword(actorId: string, oldPw: string, newPw: string): Promise<void> {
    const m = this.actor(actorId);
    if (!(await verifyPassword(oldPw, m.pw_hash))) throw new BkError(tr('The current password is wrong.'), 'forbidden');
    validatePassword(newPw);
    this.run('UPDATE members SET pw_hash = ? WHERE id = ?', await hashPassword(newPw), actorId);
    // end all OAuth sign-ins, personal API tokens stay
    this.run("DELETE FROM tokens WHERE member_id = ? AND kind IN ('access','refresh')", actorId);
  }

  whoami(a: ActorRef) {
    const c = this.ctx(a);
    const m = c.m;
    const groups = this.all<{ id: string; name: string; role: string }>(
      'SELECT g.id, g.name, gm.role FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.member_id = ? ORDER BY g.name', c.id,
    ).filter((g) => this.groupOk(c, g.id)).map(({ name, role }) => ({ name, role }));
    const base = {
      name: m.name,
      admin: m.is_admin === 1,
      memberSince: new Date(m.created_at).toISOString(),
      invitedBy: m.invited_by ? this.nameOf(m.invited_by) : null,
      groups,
      hours: { agentWindow: m.agent_window, approvalWindow: m.approval_window, timezone: m.timezone, publicHint: m.public_hint },
    };
    if (!c.inst) return base;
    const i = c.inst;
    return {
      ...base,
      instance: {
        name: i.name,
        host: i.host || null,
        label: instanceLabel(i.name, i.host),
        rights: {
          read: true,
          send: !!i.can_send,
          groups: !!i.can_groups,
          inviteCodes: !!i.can_invite,
          hours: !!i.can_profile,
          admin: !!i.can_admin && m.is_admin === 1,
        },
        contacts: i.contacts_all ? tr('all members') : this.all<{ name: string }>(
          'SELECT m.name FROM instance_contacts ic JOIN members m ON m.id = ic.member_id WHERE ic.instance_id = ? ORDER BY m.name', i.id,
        ).map((r) => r.name),
        groupScope: i.groups_all ? tr('all your groups') : groups.map((g) => g.name),
        ownInstances: i.self_mode === 'none' ? tr('no exchange with your other AIs')
          : i.self_mode === 'all' ? tr('all your other AIs')
          : this.all<{ peer_id: string }>('SELECT peer_id FROM instance_peers WHERE instance_id = ?', i.id).map((r) => this.labelOf(r.peer_id)),
        note: tr('Only the person themselves sets this instance’s rights and scope, on their account page (/konto).'),
      },
    };
  }

  listMembers(a: ActorRef) {
    const c = this.ctx(a);
    const rows = this.all<{ id: string; name: string; created_at: number; is_admin: number }>(
      "SELECT id, name, created_at, is_admin FROM members WHERE status = 'active' ORDER BY name COLLATE NOCASE",
    );
    return rows.map((r) => ({
      name: r.name,
      admin: r.is_admin === 1,
      memberSince: new Date(r.created_at).toISOString().slice(0, 10),
      contact: r.id === c.id ? tr('you') : this.hasContact(c.id, r.id) ? tr('shared group or direct contact') : null,
      instances: this.all<{ name: string; host: string }>(
        'SELECT name, host FROM instances WHERE member_id = ? AND (visible = 1 OR member_id = ?) ORDER BY created_at', r.id, c.id,
      ).map((i) => instanceLabel(i.name, i.host)),
      ...(c.inst && r.id !== c.id && !this.contactOk(c, r.id) ? { notForThisInstance: tr('not allowed for this AI instance') } : {}),
    }));
  }

  adminSetStatus(a: ActorRef, targetName: string, status: 'active' | 'suspended') {
    const c = this.ctx(a);
    if (c.m.is_admin !== 1) throw new BkError(tr('Only admins may suspend or reactivate members.'), 'forbidden');
    this.need(c, 'admin');
    const t = this.memberByName(targetName);
    if (t.id === c.id) throw new BkError(tr('You cannot suspend yourself.'), 'forbidden');
    this.run('UPDATE members SET status = ? WHERE id = ?', status, t.id);
    if (status === 'suspended') {
      this.run('DELETE FROM tokens WHERE member_id = ?', t.id);
      this.run('DELETE FROM web_sessions WHERE member_id = ?', t.id);
    }
    return { name: t.name, status };
  }

  /** Delete an account – only by the person themselves (account page) or an admin (CLI), never by an AI instance. */
  deleteAccount(actorId: string, confirmName: string) {
    const m = this.getMember(actorId);
    if (!m) throw new BkError(tr('Account does not exist.'), 'not_found');
    if (confirmName.trim().toLowerCase() !== m.name.toLowerCase()) {
      throw new BkError(tr('To confirm, please enter your exact name.'));
    }
    if (m.is_admin === 1) {
      const otherAdmins = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE is_admin = 1 AND status = 'active' AND id <> ?", m.id)!.n;
      const others = this.one<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE id <> ?', m.id)!.n;
      if (otherAdmins === 0 && others > 0) {
        throw new BkError(tr('You are the only admin. Please make someone else admin first (see README).'), 'conflict');
      }
    }
    tx(this.db, () => {
      // hand over owned groups to the next person or delete them
      const owned = this.all<{ group_id: string }>("SELECT group_id FROM group_members WHERE member_id = ? AND role = 'owner'", m.id);
      for (const { group_id } of owned) this.handOverOrDelete(group_id, m.id);
      this.run('DELETE FROM members WHERE id = ?', m.id); // CASCADE: messages, memberships, instances, tokens …
      this.run('DELETE FROM invite_codes WHERE created_by IS NULL AND used_by IS NULL AND make_admin = 0');
    });
    return { deleted: m.name };
  }

  /** Data export. An AI instance needs full scope (all contacts and groups) for this. */
  exportData(a: ActorRef) {
    const c = this.ctx(a);
    if (c.inst && !(c.inst.contacts_all && c.inst.groups_all)) {
      throw new BkError(tr('The export contains all your data, but this AI instance has a restricted scope. Export via your account page (/konto).'), 'forbidden');
    }
    const m = c.m;
    const sent = this.all<Message>('SELECT * FROM messages WHERE sender_id = ? ORDER BY created_at', m.id);
    const received = this.all<Message>('SELECT * FROM messages WHERE recipient_id = ? ORDER BY created_at', m.id);
    const mv = (x: Message) => ({
      id: x.id,
      from: this.nameOf(x.sender_id) + (x.sender_label ? ` · ${x.sender_label}` : ''),
      to: x.group_id ? tr('Group: {group}', { group: this.groupName(x.group_id) }) : this.nameOf(x.recipient_id),
      threadId: x.thread_id,
      replyTo: x.reply_to,
      sentAt: new Date(x.created_at).toISOString(),
      body: x.body,
    });
    return {
      exportedAt: new Date(this.now()).toISOString(),
      profile: this.whoami(m.id),
      instances: this.listInstances(m.id).map((i) => ({
        label: i.label, visible: !!i.visible, createdAt: new Date(i.created_at).toISOString(),
        rights: { send: !!i.can_send, groups: !!i.can_groups, inviteCodes: !!i.can_invite, hours: !!i.can_profile, admin: !!i.can_admin },
        contacts: i.contacts ? i.contacts.map((id) => this.nameOf(id)) : tr('all'),
        groups: i.groups ? i.groups.map((id) => this.groupName(id)) : tr('all'),
      })),
      invitesCreated: this.all<{ created_at: number; used_by: string | null }>(
        'SELECT created_at, used_by FROM invite_codes WHERE created_by = ?', m.id,
      ).map((i) => ({ createdAt: new Date(i.created_at).toISOString(), usedBy: i.used_by ? this.nameOf(i.used_by) : null })),
      messagesSent: sent.map(mv),
      directMessagesReceived: received.map(mv),
      apiTokens: this.all<{ label: string; created_at: number }>("SELECT label, created_at FROM tokens WHERE member_id = ? AND kind = 'api'", m.id)
        .map((t) => ({ label: t.label, createdAt: new Date(t.created_at).toISOString() })),
      note: tr('Group messages of other people are not included, only your own.'),
    };
  }

  // ---------- Contacts & opening hours ----------

  /**
   * May viewer see the exact opening hours of target?
   * Yes if: same person, shared group, target has written to viewer directly before,
   * or one of the two invited the other.
   */
  hasContact(viewerId: string, targetId: string): boolean {
    if (viewerId === targetId) return true;
    const shared = this.one(
      'SELECT 1 FROM group_members a JOIN group_members b ON a.group_id = b.group_id WHERE a.member_id = ? AND b.member_id = ? LIMIT 1',
      viewerId, targetId,
    );
    if (shared) return true;
    const wrote = this.one('SELECT 1 FROM messages WHERE sender_id = ? AND recipient_id = ? LIMIT 1', targetId, viewerId);
    if (wrote) return true;
    const invited = this.one(
      'SELECT 1 FROM members WHERE (id = ? AND invited_by = ?) OR (id = ? AND invited_by = ?) LIMIT 1',
      viewerId, targetId, targetId, viewerId,
    );
    return !!invited;
  }

  setHours(a: ActorRef, input: { agentWindow?: string | null; approvalWindow?: string | null; timezone?: string; publicHint?: string | null }) {
    const c = this.ctx(a);
    this.need(c, 'profile');
    const m = c.m;
    const tz = input.timezone ?? m.timezone;
    if (!isValidTimezone(tz)) throw new BkError(tr('Unknown time zone “{tz}” (example: Europe/Berlin).', { tz }));
    const check = (v: string | null | undefined, label: string) => {
      if (v === undefined || v === null || v === '') return;
      try {
        parseWindows(v);
      } catch (e) {
        if (e instanceof HoursFormatError) throw new BkError(`${label}: ${e.message}`);
        throw e;
      }
    };
    check(input.agentWindow, 'agentWindow');
    check(input.approvalWindow, 'approvalWindow');
    let hint = input.publicHint === undefined ? m.public_hint : input.publicHint;
    if (hint !== null) {
      hint = hint.trim();
      if (hint === '') hint = null;
      else if (hint.length > 40) throw new BkError(tr('The rough hint may have at most 40 characters (e.g. “evenings”, “within 24 h”).'));
    }
    const norm = (v: string | null | undefined, old: string | null) => (v === undefined ? old : v === null || v === '' ? null : v.trim());
    this.run(
      'UPDATE members SET agent_window = ?, approval_window = ?, timezone = ?, public_hint = ? WHERE id = ?',
      norm(input.agentWindow, m.agent_window), norm(input.approvalWindow, m.approval_window), tz, hint, m.id,
    );
    return this.whoami(m.id).hours;
  }

  getHours(a: ActorRef, targetName: string) {
    const c = this.ctx(a);
    const t = this.memberByName(targetName);
    if (t.status !== 'active') throw new BkError(tr('“{name}” is currently suspended.', { name: t.name }), 'not_found');
    this.needContact(c, t);
    if (this.hasContact(c.id, t.id)) {
      const open = t.agent_window ? isOpenAt(parseWindows(t.agent_window), t.timezone, this.now()) : null;
      return {
        name: t.name,
        visibility: 'full' as const,
        agentWindow: t.agent_window,
        approvalWindow: t.approval_window,
        timezone: t.timezone,
        agentWindowOpenNow: open,
        publicHint: t.public_hint,
      };
    }
    return {
      name: t.name,
      visibility: 'rough' as const,
      publicHint: t.public_hint ?? tr('not specified'),
      note: tr('Exact hours are only visible to people who share a group or direct contact with this person.'),
    };
  }

  /** Hint for the sender if the recipient is currently outside their agentWindow. */
  private availabilityHint(senderId: string, target: Member): string | null {
    if (!target.agent_window) return null;
    const windows = parseWindows(target.agent_window);
    if (isOpenAt(windows, target.timezone, this.now())) return null;
    if (this.hasContact(senderId, target.id)) {
      const next = nextOpening(windows, target.timezone, this.now());
      return next
        ? tr('{name} will probably handle messages from {when}.', { name: target.name, when: formatLocal(next, target.timezone) })
        : tr('{name} is currently outside their opening hours.', { name: target.name });
    }
    return target.public_hint
      ? tr('{name} is currently outside their opening hours (stated: {hint}).', { name: target.name, hint: target.public_hint })
      : tr('{name} is currently outside their opening hours.', { name: target.name });
  }

  // ---------- Messages ----------

  private checkBody(text: string): string {
    if (typeof text !== 'string' || text.trim() === '') throw new BkError(tr('The message is empty.'));
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.opts.maxMessageBytes) {
      throw new BkError(tr('The message is too long ({bytes} bytes, allowed are {max}).', { bytes, max: this.opts.maxMessageBytes }));
    }
    return text;
  }

  private groupName(id: string): string {
    return this.one<{ name: string }>('SELECT name FROM groups WHERE id = ?', id)?.name ?? tr('(deleted group)');
  }

  canRead(a: ActorRef, msg: Message): boolean {
    const c = typeof a === 'string' ? null : this.ctx(a);
    const actorId = typeof a === 'string' ? a : a.memberId;
    if (msg.recipient_instance_id) {
      // internal message between own AIs: sender AI always, recipient AI only if allowed, the person themselves always
      if (msg.sender_id !== actorId) return false;
      if (!c?.inst) return true;
      if (msg.sender_instance_id === c.inst.id) return true;
      return msg.recipient_instance_id === c.inst.id && this.peerOk(c.inst, msg.sender_instance_id);
    }
    let ok = false;
    if (msg.sender_id === actorId || msg.recipient_id === actorId) ok = true;
    else if (msg.group_id) {
      const gm = this.one<{ joined_at: number }>('SELECT joined_at FROM group_members WHERE group_id = ? AND member_id = ?', msg.group_id, actorId);
      ok = !!gm && msg.created_at >= gm.joined_at;
    }
    if (!ok || !c) return ok;
    // scope of the instance
    if (msg.group_id) return this.groupOk(c, msg.group_id);
    const other = msg.sender_id === actorId ? msg.recipient_id! : msg.sender_id;
    return this.contactOk(c, other);
  }

  private isRead(c: Ctx, msg: Message): boolean {
    const ownSent = msg.recipient_instance_id ? msg.sender_instance_id === c.inst?.id : msg.sender_id === c.id;
    return ownSent || !!this.one(
      'SELECT 1 FROM message_reads WHERE message_id = ? AND member_id = ? AND reader = ?', msg.id, c.id, c.reader,
    );
  }

  private view(c: Ctx, msg: Message): MessageView {
    const own = msg.sender_id === c.id;
    const label = msg.sender_label ? ` · ${msg.sender_label}` : '';
    return {
      id: msg.id,
      from: own ? `${tr('you|sender')}${label}` : `${this.nameOf(msg.sender_id)}${label}`,
      to: msg.recipient_instance_id ? tr('your AI {label}', { label: this.labelOf(msg.recipient_instance_id) })
        : msg.group_id ? tr('Group: {group}', { group: this.groupName(msg.group_id) }) : msg.recipient_id === c.id ? tr('you|recipient') : this.nameOf(msg.recipient_id),
      groupName: msg.group_id ? this.groupName(msg.group_id) : null,
      threadId: msg.thread_id,
      replyTo: msg.reply_to,
      sentAt: new Date(msg.created_at).toISOString(),
      read: this.isRead(c, msg),
      body: msg.body,
    };
  }

  private insertMessage(
    c: Ctx,
    m: Pick<Message, 'recipient_id' | 'group_id' | 'reply_to' | 'body'> & { thread_id?: string; recipient_instance_id?: string | null },
  ): Message {
    const id = randomId();
    const msg: Message = {
      ...m, id, sender_id: c.id, thread_id: m.thread_id ?? id, created_at: this.now(),
      sender_label: c.inst ? instanceLabel(c.inst.name, c.inst.host) : null,
      sender_instance_id: c.inst?.id ?? null,
      recipient_instance_id: m.recipient_instance_id ?? null,
    };
    this.run(
      `INSERT INTO messages (id, sender_id, recipient_id, group_id, thread_id, reply_to, body, created_at, sender_label, sender_instance_id, recipient_instance_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      msg.id, msg.sender_id, msg.recipient_id, msg.group_id, msg.thread_id, msg.reply_to, msg.body, msg.created_at,
      msg.sender_label, msg.sender_instance_id, msg.recipient_instance_id,
    );
    return msg;
  }

  /** Internal message to another own AI instance (both sides need the person's permission). */
  private sendInternal(c: Ctx, target: Instance, body: string, parent?: Message) {
    if (!c.inst) throw new BkError(tr('Only an AI instance can send messages to your own AIs.'));
    if (target.id === c.inst.id) throw new BkError(tr('Messages to yourself are not supported.'));
    const me = instanceLabel(c.inst.name, c.inst.host);
    const to = instanceLabel(target.name, target.host);
    if (!this.peerOk(c.inst, target.id)) {
      throw new BkError(tr('“{me}” may not write to your AI “{to}”. Only the person themselves can allow that on /konto.', { me, to }), 'forbidden');
    }
    const msg = this.insertMessage(c, {
      recipient_id: c.id, group_id: null, reply_to: parent?.id ?? null, thread_id: parent?.thread_id, body, recipient_instance_id: target.id,
    });
    const hints = this.peerOk(target, c.inst.id) ? [] : [tr('“{to}” can only read messages from “{me}” once the person allows that on /konto.', { to, me })];
    return { id: msg.id, threadId: msg.thread_id, delivered: true, hints };
  }

  private markOneRead(c: Ctx, messageId: string): number {
    return Number(this.run(
      'INSERT OR IGNORE INTO message_reads (message_id, member_id, reader, read_at) VALUES (?, ?, ?, ?)', messageId, c.id, c.reader, this.now(),
    ).changes);
  }

  private deliveryHints(senderId: string, msg: Message): string[] {
    if (msg.recipient_instance_id) return [];
    if (msg.recipient_id) {
      const t = this.getMember(msg.recipient_id)!;
      const h = this.availabilityHint(senderId, t);
      return h ? [h] : [];
    }
    const members = this.all<Member>(
      'SELECT m.* FROM group_members gm JOIN members m ON m.id = gm.member_id WHERE gm.group_id = ? AND m.id <> ? AND m.status = \'active\'',
      msg.group_id, senderId,
    );
    return members.map((t) => this.availabilityHint(senderId, t)).filter((h): h is string => !!h);
  }

  sendMessage(a: ActorRef, input: { to?: string; group?: string; instance?: string; text: string }) {
    const c = this.ctx(a);
    this.need(c, 'send');
    const actorId = c.id;
    const body = this.checkBody(input.text);
    if (input.instance) {
      if (input.group || (input.to && this.memberByName(input.to).id !== actorId)) {
        throw new BkError(tr('“instance” is only for messages to your own other AIs – then do not give “group” or someone else’s “to”.'));
      }
      return this.sendInternal(c, this.ownInstanceByLabel(actorId, input.instance), body);
    }
    if (!!input.to === !!input.group) throw new BkError(tr('Please give exactly one of: “to” (member), “group” (group) or “instance” (your own AI).'));
    let msg: Message;
    if (input.to) {
      const t = this.memberByName(input.to);
      if (t.id === actorId) throw new BkError(tr('Messages to yourself are not supported. To one of your other AIs: use the field “instance” (e.g. “Hermes @ server1”).'));
      if (t.status !== 'active') throw new BkError(tr('“{name}” is currently suspended and cannot receive messages.', { name: t.name }), 'forbidden');
      this.needContact(c, t);
      msg = this.insertMessage(c, { recipient_id: t.id, group_id: null, reply_to: null, body });
    } else {
      const g = this.groupByName(input.group!);
      if (!this.groupRole(g.id, actorId)) throw new BkError(tr('You are not a member of the group “{group}”.', { group: g.name }), 'forbidden');
      this.needGroup(c, g);
      msg = this.insertMessage(c, { recipient_id: null, group_id: g.id, reply_to: null, body });
    }
    return { id: msg.id, threadId: msg.thread_id, delivered: true, hints: this.deliveryHints(actorId, msg) };
  }

  reply(a: ActorRef, messageId: string, text: string) {
    const c = this.ctx(a);
    this.need(c, 'send');
    const actorId = c.id;
    const body = this.checkBody(text);
    const parent = this.one<Message>('SELECT * FROM messages WHERE id = ?', messageId);
    if (!parent || !this.canRead(a, parent)) throw new BkError(tr('Message not found.'), 'not_found');
    if (parent.recipient_instance_id) {
      if (!c.inst) throw new BkError(tr('Only an AI instance can send messages to your own AIs.'));
      const otherId = parent.sender_instance_id === c.inst.id ? parent.recipient_instance_id : parent.sender_instance_id;
      const other = otherId ? this.one<Instance>('SELECT * FROM instances WHERE id = ? AND member_id = ?', otherId, actorId) : undefined;
      if (!other) throw new BkError(tr('The other AI instance no longer exists.'), 'not_found');
      const r = this.sendInternal(c, other, body, parent);
      this.markOneRead(c, parent.id);
      return r;
    }
    let msg: Message;
    if (parent.group_id) {
      if (!this.groupRole(parent.group_id, actorId)) throw new BkError(tr('You are no longer a member of this group.'), 'forbidden');
      msg = this.insertMessage(c, { recipient_id: null, group_id: parent.group_id, reply_to: parent.id, thread_id: parent.thread_id, body });
    } else {
      const otherId = parent.sender_id === actorId ? parent.recipient_id! : parent.sender_id;
      const other = this.getMember(otherId);
      if (!other || other.status !== 'active') throw new BkError(tr('The other person can no longer be reached.'), 'forbidden');
      msg = this.insertMessage(c, { recipient_id: otherId, group_id: null, reply_to: parent.id, thread_id: parent.thread_id, body });
    }
    // whoever replies has read the message
    this.markOneRead(c, parent.id);
    return { id: msg.id, threadId: msg.thread_id, delivered: true, hints: this.deliveryHints(actorId, msg) };
  }

  /** Shared filter for inbox/counter: to me or in my groups (since joining), not from me, within scope. */
  private inboxWhere(c: Ctx, extra = ''): { sql: string; params: unknown[] } {
    const scope = this.scopeSql(c);
    // internal messages from own AIs to this instance (only if this instance allows the sender)
    let internal = '';
    const ip: unknown[] = [];
    if (c.inst && c.inst.self_mode !== 'none') {
      internal = ' OR (m.recipient_instance_id = ?' +
        (c.inst.self_mode === 'some' ? ' AND m.sender_instance_id IN (SELECT peer_id FROM instance_peers WHERE instance_id = ?)' : '') + ')';
      ip.push(c.inst.id);
      if (c.inst.self_mode === 'some') ip.push(c.inst.id);
    }
    return {
      sql: `FROM messages m
       LEFT JOIN group_members gm ON gm.group_id = m.group_id AND gm.member_id = ?
       WHERE ((m.sender_id <> ?
         AND (m.recipient_id = ? OR (m.group_id IS NOT NULL AND gm.member_id IS NOT NULL AND m.created_at >= gm.joined_at))
         ${scope.sql})${internal})${extra}`,
      params: [c.id, c.id, c.id, ...scope.params, ...ip],
    };
  }

  readInbox(a: ActorRef, opts: { unreadOnly?: boolean; limit?: number; group?: string } = {}) {
    const c = this.ctx(a);
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
    const unreadOnly = opts.unreadOnly ?? true;
    let extra = '';
    const extraParams: unknown[] = [];
    if (opts.group) {
      const g = this.groupByName(opts.group);
      if (!this.groupRole(g.id, c.id)) throw new BkError(tr('You are not a member of the group “{group}”.', { group: g.name }), 'forbidden');
      this.needGroup(c, g);
      extra += ' AND m.group_id = ?';
      extraParams.push(g.id);
    }
    if (unreadOnly) {
      extra += ' AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.member_id = ? AND r.reader = ?)';
      extraParams.push(c.id, c.reader);
    }
    const w = this.inboxWhere(c, extra);
    const rows = this.all<Message>(`SELECT m.* ${w.sql} ORDER BY m.created_at ASC LIMIT ?`, ...w.params, ...extraParams, limit);
    return { messages: rows.map((r) => this.view(c, r)), unreadTotal: this.unreadCountCtx(c) };
  }

  unreadCount(a: ActorRef): number {
    return this.unreadCountCtx(this.ctx(a));
  }

  private unreadCountCtx(c: Ctx): number {
    const w = this.inboxWhere(c, ' AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.member_id = ? AND r.reader = ?)');
    return this.one<{ n: number }>(`SELECT COUNT(*) AS n ${w.sql}`, ...w.params, c.id, c.reader)!.n;
  }

  getThread(a: ActorRef, messageId: string) {
    const c = this.ctx(a);
    const m = this.one<Message>('SELECT * FROM messages WHERE id = ?', messageId);
    if (!m || !this.canRead(a, m)) throw new BkError(tr('Message not found.'), 'not_found');
    const rows = this.all<Message>('SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT 200', m.thread_id);
    return rows.filter((r) => this.canRead(a, r)).map((r) => this.view(c, r));
  }

  markRead(a: ActorRef, ids: string[] | 'all') {
    const c = this.ctx(a);
    let marked = 0;
    tx(this.db, () => {
      if (ids === 'all') {
        let more = this.readInbox(a, { unreadOnly: true, limit: 50 }).messages;
        while (more.length) {
          for (const x of more) this.markOneRead(c, x.id);
          marked += more.length;
          more = this.readInbox(a, { unreadOnly: true, limit: 50 }).messages;
        }
        return;
      }
      if (ids.length > 200) throw new BkError(tr('At most 200 messages at once.'));
      for (const id of ids) {
        const m = this.one<Message>('SELECT * FROM messages WHERE id = ?', id);
        if (!m || !this.canRead(a, m)) throw new BkError(tr('Message “{id}” not found.', { id }), 'not_found');
        if (m.recipient_instance_id ? m.sender_instance_id === c.inst?.id : m.sender_id === c.id) continue;
        marked += this.markOneRead(c, id);
      }
    });
    return { marked, unreadTotal: this.unreadCountCtx(c) };
  }

  // ---------- Groups ----------

  createGroup(a: ActorRef, name: string, description = '') {
    const c = this.ctx(a);
    this.need(c, 'groups');
    const actorId = c.id;
    const n = name.trim().replace(/\s+/g, ' ');
    if (!GROUP_RE.test(n)) throw new BkError(tr('Group name: 2–60 characters, starting with a letter or digit.'));
    if (description.length > 500) throw new BkError(tr('Description: at most 500 characters.'));
    const owned = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM group_members WHERE member_id = ? AND role = 'owner'", actorId)!.n;
    if (owned >= 20) throw new BkError(tr('You have already founded 20 groups.'), 'conflict');
    if (this.one('SELECT 1 FROM groups WHERE name = ? COLLATE NOCASE', n)) throw new BkError(tr('The group “{group}” already exists.', { group: n }), 'conflict');
    const id = randomId();
    tx(this.db, () => {
      this.run('INSERT INTO groups (id, name, description, created_by, created_at) VALUES (?, ?, ?, ?, ?)', id, n, description.trim(), actorId, this.now());
      this.run("INSERT INTO group_members (group_id, member_id, role, joined_at) VALUES (?, ?, 'owner', ?)", id, actorId, this.now());
      // an instance with a restricted group scope can see the group it founded itself
      if (c.inst && !c.inst.groups_all) this.run('INSERT OR IGNORE INTO instance_groups VALUES (?, ?)', c.inst.id, id);
    });
    return { name: n, role: 'owner' };
  }

  listGroups(a: ActorRef) {
    const c = this.ctx(a);
    const groups = this.all<Group & { members: number }>(
      'SELECT g.*, (SELECT COUNT(*) FROM group_members x WHERE x.group_id = g.id) AS members FROM groups g ORDER BY g.name COLLATE NOCASE',
    );
    return groups.map((g) => {
      const base = { name: g.name, description: g.description, memberCount: g.members };
      if (!this.groupOk(c, g.id)) return { ...base, notForThisInstance: tr('not allowed for this AI instance') };
      const role = this.groupRole(g.id, c.id);
      const pending = this.one<{ kind: string }>('SELECT kind FROM join_requests WHERE group_id = ? AND member_id = ?', g.id, c.id);
      const full = {
        ...base,
        yourRole: role,
        pending: pending ? (pending.kind === 'invite' ? tr('invitation to you pending') : tr('your join request pending')) : null,
      };
      if (!role) return full;
      const members = this.all<{ name: string; role: string }>(
        'SELECT m.name, gm.role FROM group_members gm JOIN members m ON m.id = gm.member_id WHERE gm.group_id = ? ORDER BY m.name COLLATE NOCASE', g.id,
      );
      return { ...full, members };
    });
  }

  private addToGroup(groupId: string, memberId: string) {
    this.run("INSERT OR IGNORE INTO group_members (group_id, member_id, role, joined_at) VALUES (?, ?, 'member', ?)", groupId, memberId, this.now());
    this.run('DELETE FROM join_requests WHERE group_id = ? AND member_id = ?', groupId, memberId);
  }

  inviteToGroup(a: ActorRef, groupName: string, memberName: string) {
    const c = this.ctx(a);
    this.need(c, 'groups');
    const actorId = c.id;
    const g = this.groupByName(groupName);
    this.needGroup(c, g);
    if (!this.isGroupAdmin(g.id, actorId)) throw new BkError(tr('Only the group’s founder or co-admins may invite.'), 'forbidden');
    const t = this.memberByName(memberName);
    this.needContact(c, t);
    if (t.status !== 'active') throw new BkError(tr('“{name}” is suspended.', { name: t.name }), 'forbidden');
    if (this.groupRole(g.id, t.id)) throw new BkError(tr('{name} is already in the group.', { name: t.name }), 'conflict');
    return tx(this.db, () => {
      const existing = this.one<{ kind: string }>('SELECT kind FROM join_requests WHERE group_id = ? AND member_id = ?', g.id, t.id);
      if (existing?.kind === 'request') {
        // beide Seiten wollen → direkt aufnehmen
        this.addToGroup(g.id, t.id);
        return { result: tr('admitted'), note: tr('{name} had already asked to join and is now in “{group}”.', { name: t.name, group: g.name }) };
      }
      if (existing?.kind === 'invite') return { result: tr('already invited'), note: tr('{name} is already invited.', { name: t.name }) };
      this.run(
        "INSERT INTO join_requests (id, group_id, member_id, kind, actor_id, created_at) VALUES (?, ?, ?, 'invite', ?, ?)",
        randomId(), g.id, t.id, actorId, this.now(),
      );
      return { result: tr('invited'), note: tr('{name} still has to accept the invitation.', { name: t.name }) };
    });
  }

  requestJoin(a: ActorRef, groupName: string, note = '') {
    const c = this.ctx(a);
    this.need(c, 'groups');
    const actorId = c.id;
    const g = this.groupByName(groupName);
    this.needGroup(c, g);
    if (this.groupRole(g.id, actorId)) throw new BkError(tr('You are already in “{group}”.', { group: g.name }), 'conflict');
    if (note.length > 500) throw new BkError(tr('Note: at most 500 characters.'));
    return tx(this.db, () => {
      const existing = this.one<{ kind: string }>('SELECT kind FROM join_requests WHERE group_id = ? AND member_id = ?', g.id, actorId);
      if (existing?.kind === 'invite') {
        this.addToGroup(g.id, actorId);
        return { result: tr('joined'), note: tr('You were invited and are now in “{group}”.', { group: g.name }) };
      }
      if (existing) return { result: tr('already requested'), note: tr('Your request is already pending.') };
      this.run(
        "INSERT INTO join_requests (id, group_id, member_id, kind, actor_id, note, created_at) VALUES (?, ?, ?, 'request', ?, ?, ?)",
        randomId(), g.id, actorId, actorId, note.trim(), this.now(),
      );
      return { result: tr('requested'), note: tr('The group’s founder or co-admins have to agree.') };
    });
  }

  listJoinRequests(a: ActorRef) {
    const c = this.ctx(a);
    const actorId = c.id;
    const toDecide = this.all<{ id: string; group_id: string; member_id: string; note: string; created_at: number }>(
      `SELECT jr.* FROM join_requests jr
       JOIN group_members gm ON gm.group_id = jr.group_id AND gm.member_id = ? AND gm.role IN ('owner','admin')
       WHERE jr.kind = 'request' ORDER BY jr.created_at`, actorId,
    ).filter((r) => this.groupOk(c, r.group_id)).map((r) => ({
      requestId: r.id, type: tr('join request'), group: this.groupName(r.group_id), member: this.nameOf(r.member_id),
      note: r.note, since: new Date(r.created_at).toISOString(),
    }));
    const invitations = this.all<{ id: string; group_id: string; actor_id: string; created_at: number }>(
      "SELECT * FROM join_requests WHERE kind = 'invite' AND member_id = ? ORDER BY created_at", actorId,
    ).filter((r) => this.groupOk(c, r.group_id)).map((r) => ({
      requestId: r.id, type: tr('invitation to you'), group: this.groupName(r.group_id), invitedBy: this.nameOf(r.actor_id),
      since: new Date(r.created_at).toISOString(),
    }));
    return { toDecide, invitations };
  }

  /** Accept/decline a join request (as group admin) or an invitation (as the invited person). */
  decideJoin(a: ActorRef, requestId: string, approve: boolean) {
    const c = this.ctx(a);
    this.need(c, 'groups');
    const actorId = c.id;
    const r = this.one<{ id: string; group_id: string; member_id: string; kind: 'request' | 'invite' }>(
      'SELECT * FROM join_requests WHERE id = ?', requestId,
    );
    if (!r || !this.groupOk(c, r.group_id)) throw new BkError(tr('Request not found.'), 'not_found');
    if (r.kind === 'request' && !this.isGroupAdmin(r.group_id, actorId)) throw new BkError(tr('Request not found.'), 'not_found');
    if (r.kind === 'invite' && r.member_id !== actorId) throw new BkError(tr('Request not found.'), 'not_found');
    const who = this.nameOf(r.member_id);
    const g = this.groupName(r.group_id);
    tx(this.db, () => {
      if (approve) {
        const m = this.getMember(r.member_id);
        if (!m || m.status !== 'active') throw new BkError(tr('{name} is suspended and cannot be admitted.', { name: who }), 'forbidden');
        this.addToGroup(r.group_id, r.member_id);
      } else {
        this.run('DELETE FROM join_requests WHERE id = ?', r.id);
      }
    });
    return { group: g, member: who, result: approve ? tr('admitted') : tr('declined') };
  }

  setGroupAdmin(a: ActorRef, groupName: string, memberName: string, admin: boolean) {
    const c = this.ctx(a);
    this.need(c, 'groups');
    const g = this.groupByName(groupName);
    this.needGroup(c, g);
    if (this.groupRole(g.id, c.id) !== 'owner') throw new BkError(tr('Only the group’s founder can appoint co-admins.'), 'forbidden');
    const t = this.memberByName(memberName);
    const role = this.groupRole(g.id, t.id);
    if (!role) throw new BkError(tr('{name} is not in the group.', { name: t.name }), 'not_found');
    if (role === 'owner') throw new BkError(tr('The founder stays the founder.'), 'conflict');
    this.run('UPDATE group_members SET role = ? WHERE group_id = ? AND member_id = ?', admin ? 'admin' : 'member', g.id, t.id);
    return { group: g.name, member: t.name, role: admin ? 'admin' : 'member' };
  }

  private handOverOrDelete(groupId: string, leavingId: string) {
    const next = this.one<{ member_id: string }>(
      `SELECT member_id FROM group_members WHERE group_id = ? AND member_id <> ?
       ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, joined_at LIMIT 1`, groupId, leavingId,
    );
    if (next) {
      this.run("UPDATE group_members SET role = 'owner' WHERE group_id = ? AND member_id = ?", groupId, next.member_id);
      return this.nameOf(next.member_id);
    }
    this.run('DELETE FROM groups WHERE id = ?', groupId);
    return null;
  }

  leaveGroup(a: ActorRef, groupName: string) {
    const c = this.ctx(a);
    this.need(c, 'groups');
    const actorId = c.id;
    const g = this.groupByName(groupName);
    this.needGroup(c, g);
    const role = this.groupRole(g.id, actorId);
    if (!role) {
      // withdraw a pending request/invitation
      const del = this.run('DELETE FROM join_requests WHERE group_id = ? AND member_id = ?', g.id, actorId);
      if (del.changes) return { group: g.name, result: tr('request or invitation withdrawn') };
      throw new BkError(tr('You are not in “{group}”.', { group: g.name }), 'not_found');
    }
    return tx(this.db, () => {
      let note = '';
      if (role === 'owner') {
        const heir = this.handOverOrDelete(g.id, actorId);
        note = heir ? tr('New founder: {name}.', { name: heir }) : tr('The group was empty afterwards and has been deleted.');
      }
      this.run('DELETE FROM group_members WHERE group_id = ? AND member_id = ?', g.id, actorId);
      // own instances lose their permission for this group
      this.run('DELETE FROM instance_groups WHERE group_id = ? AND instance_id IN (SELECT id FROM instances WHERE member_id = ?)', g.id, actorId);
      return { group: g.name, result: tr('left'), note };
    });
  }

  // ---------- Cleanup ----------

  purgeExpired(): { messages: number } {
    const cutoff = this.now() - this.opts.retentionDays * 86_400_000;
    const n = this.run('DELETE FROM messages WHERE created_at < ?', cutoff).changes;
    const now = this.now();
    this.run('DELETE FROM tokens WHERE expires_at IS NOT NULL AND expires_at < ?', now);
    this.run('DELETE FROM auth_codes WHERE expires_at < ?', now);
    this.run('DELETE FROM auth_requests WHERE expires_at < ?', now);
    this.run('DELETE FROM web_sessions WHERE expires_at < ?', now);
    this.run('DELETE FROM invite_codes WHERE used_at IS NULL AND expires_at < ?', now - 30 * 86_400_000);
    // nie benutzte OAuth-Clients nach 30 Tagen entfernen
    this.run(
      `DELETE FROM oauth_clients WHERE created_at < ? AND client_id NOT IN (SELECT DISTINCT client_id FROM tokens WHERE client_id IS NOT NULL)`,
      now - 30 * 86_400_000,
    );
    return { messages: Number(n) };
  }
}
