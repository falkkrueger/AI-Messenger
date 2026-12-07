import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pw_hash       TEXT NOT NULL,
  is_admin      INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  invited_by    TEXT REFERENCES members(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  agent_window    TEXT,
  approval_window TEXT,
  timezone        TEXT NOT NULL DEFAULT 'Europe/Berlin',
  public_hint     TEXT
);

CREATE TABLE IF NOT EXISTS invite_codes (
  code_hash   TEXT PRIMARY KEY,
  created_by  TEXT REFERENCES members(id) ON DELETE CASCADE,
  make_admin  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_by     TEXT REFERENCES members(id) ON DELETE SET NULL,
  used_at     INTEGER
);

CREATE TABLE IF NOT EXISTS groups (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  created_by  TEXT REFERENCES members(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id  TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  role      TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, member_id)
);

-- kind = 'request': Mitglied möchte beitreten, Gruppen-Admin entscheidet.
-- kind = 'invite' : Gruppen-Admin lädt ein, eingeladene Person entscheidet.
CREATE TABLE IF NOT EXISTS join_requests (
  id         TEXT PRIMARY KEY,
  group_id   TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('request','invite')),
  actor_id   TEXT REFERENCES members(id) ON DELETE SET NULL,
  note       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (group_id, member_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id           TEXT PRIMARY KEY,
  sender_id    TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  recipient_id TEXT REFERENCES members(id) ON DELETE CASCADE,
  group_id     TEXT REFERENCES groups(id) ON DELETE CASCADE,
  thread_id    TEXT NOT NULL,
  reply_to     TEXT,
  body         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  CHECK ((recipient_id IS NULL) <> (group_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_msg_recipient ON messages(recipient_id, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_group ON messages(group_id, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_sender ON messages(sender_id, recipient_id);
CREATE INDEX IF NOT EXISTS idx_msg_thread ON messages(thread_id);
CREATE INDEX IF NOT EXISTS idx_msg_created ON messages(created_at);

CREATE TABLE IF NOT EXISTS message_reads (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  read_at    INTEGER NOT NULL,
  PRIMARY KEY (message_id, member_id)
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id  TEXT PRIMARY KEY,
  info_json  TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_requests (
  id          TEXT PRIMARY KEY,
  client_id   TEXT NOT NULL,
  params_json TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_codes (
  code_hash    TEXT PRIMARY KEY,
  client_id    TEXT NOT NULL,
  member_id    TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  challenge    TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource     TEXT,
  scopes       TEXT NOT NULL,
  expires_at   INTEGER NOT NULL
);

-- kind: access (OAuth, kurzlebig), refresh (OAuth), api (persönliches Token)
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('access','refresh','api')),
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  client_id  TEXT,
  scopes     TEXT NOT NULL DEFAULT '',
  resource   TEXT,
  label      TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tokens_member ON tokens(member_id, kind);

CREATE TABLE IF NOT EXISTS web_sessions (
  id_hash    TEXT PRIMARY KEY,
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
`;

/**
 * Schema-Versionen (PRAGMA user_version). Jede Migration läuft genau einmal, in einer Transaktion.
 *
 * v1 – KI-Instanzen: Ein Konto (Mensch) hat mehrere Instanzen („Claude“, „Hermes @ server1“).
 *      Jedes Token gehört zu genau einer Instanz; Rechte und Sichtbereich legt der Mensch fest.
 *      Gelesen-Status pro Instanz; Nachrichten merken sich, von welcher Instanz sie kamen.
 */
const MIGRATIONS: ((db: DB) => void)[] = [
  (db) => {
    db.exec(`
CREATE TABLE instances (
  id          TEXT PRIMARY KEY,
  member_id   TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  host        TEXT NOT NULL DEFAULT '',
  visible     INTEGER NOT NULL DEFAULT 1,  -- für andere Mitglieder in list_members sichtbar
  can_send    INTEGER NOT NULL DEFAULT 0,  -- senden & antworten
  can_groups  INTEGER NOT NULL DEFAULT 0,  -- Gruppen gründen, beitreten, einladen, freigeben, austreten
  can_invite  INTEGER NOT NULL DEFAULT 0,  -- Einladungscodes erzeugen
  can_profile INTEGER NOT NULL DEFAULT 0,  -- Öffnungszeiten ändern
  can_admin   INTEGER NOT NULL DEFAULT 0,  -- Admin-Werkzeuge (nur wirksam, wenn das Konto Admin ist)
  contacts_all INTEGER NOT NULL DEFAULT 1, -- 1 = alle Mitglieder, 0 = nur instance_contacts
  groups_all   INTEGER NOT NULL DEFAULT 1, -- 1 = alle eigenen Gruppen, 0 = nur instance_groups
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_instances_unique ON instances(member_id, name COLLATE NOCASE, host COLLATE NOCASE);

CREATE TABLE instance_contacts (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  member_id   TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  PRIMARY KEY (instance_id, member_id)
);
CREATE TABLE instance_groups (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  group_id    TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (instance_id, group_id)
);

ALTER TABLE tokens ADD COLUMN instance_id TEXT REFERENCES instances(id) ON DELETE CASCADE;
ALTER TABLE auth_codes ADD COLUMN instance_id TEXT REFERENCES instances(id) ON DELETE CASCADE;
ALTER TABLE messages ADD COLUMN sender_label TEXT;

-- Gelesen-Status pro Instanz (reader = Instanz-ID, '' = ohne Instanz, z. B. CLI)
CREATE TABLE message_reads_new (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  reader     TEXT NOT NULL DEFAULT '',
  read_at    INTEGER NOT NULL,
  PRIMARY KEY (message_id, member_id, reader)
);
INSERT INTO message_reads_new (message_id, member_id, reader, read_at) SELECT message_id, member_id, '', read_at FROM message_reads;
DROP TABLE message_reads;
ALTER TABLE message_reads_new RENAME TO message_reads;
`);
    // Bestehende Verbindungen übernehmen: pro Konto mit Tokens eine Instanz „Claude“ mit allen Rechten.
    const owners = db.prepare('SELECT DISTINCT member_id FROM tokens').all() as { member_id: string }[];
    const now = Date.now();
    for (const { member_id } of owners) {
      const id = randomBytes(9).toString('base64url');
      db.prepare(
        `INSERT INTO instances (id, member_id, name, host, can_send, can_groups, can_invite, can_profile, can_admin, created_at)
         VALUES (?, ?, 'Claude', '', 1, 1, 1, 1, 1, ?)`,
      ).run(id, member_id, now);
      db.prepare('UPDATE tokens SET instance_id = ? WHERE member_id = ?').run(id, member_id);
      db.prepare('UPDATE message_reads SET reader = ? WHERE member_id = ?').run(id, member_id);
    }
    db.exec('DELETE FROM auth_codes'); // kurzlebig (5 min), ohne Instanz nicht mehr einlösbar
  },
  // v2 – Austausch zwischen eigenen KI-Instanzen, vom Menschen pro Instanz gesteuert.
  //      self_mode: none (Standard) | all | some (dann instance_peers). Senden A→B braucht A→B frei,
  //      Lesen bei B braucht B→A frei. Interne Nachrichten tragen recipient_instance_id.
  (db) => {
    db.exec(`
ALTER TABLE instances ADD COLUMN self_mode TEXT NOT NULL DEFAULT 'none' CHECK (self_mode IN ('none','all','some'));
CREATE TABLE instance_peers (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  peer_id     TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  PRIMARY KEY (instance_id, peer_id)
);
ALTER TABLE messages ADD COLUMN sender_instance_id TEXT REFERENCES instances(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN recipient_instance_id TEXT REFERENCES instances(id) ON DELETE CASCADE;
CREATE INDEX idx_msg_recipient_instance ON messages(recipient_instance_id, created_at);
`);
  },
];

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

function migrate(db: DB) {
  let v = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  while (v < MIGRATIONS.length) {
    tx(db, () => {
      MIGRATIONS[v](db);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
    v++;
  }
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
