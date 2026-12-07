// Eigener kleiner OAuth-2.1-Autorisierungsserver nach MCP-Authorization-Spezifikation.
// Endpunkte/Validierung liefert das MCP-SDK (mcpAuthRouter), hier liegen Speicherung,
// Anmeldeseite und Token-Ausgabe. Tokens werden nur als SHA-256-Hash gespeichert.

import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidTokenError, InvalidRequestError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { DB } from './db.js';
import { randomToken, sha256 } from './crypto.js';
import type { Config } from './config.js';
import { loginPage } from './pages.js';

export const SCOPES = ['briefkasten', 'offline_access'];

/** Vorschlag für den Instanznamen aus dem Namen der App (z. B. „Claude“). */
export function suggestInstanceName(clientName?: string): string {
  const n = (clientName ?? '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 40);
  return /^[\p{L}\p{N}]/u.test(n) ? n.replace(/[ ._-]+$/, '') : 'KI';
}

export class ClientsStore implements OAuthRegisteredClientsStore {
  constructor(private db: DB) {}
  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.db.prepare('SELECT info_json FROM oauth_clients WHERE client_id = ?').get(clientId) as { info_json: string } | undefined;
    return row ? (JSON.parse(row.info_json) as OAuthClientInformationFull) : undefined;
  }
  registerClient(client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'> & Partial<OAuthClientInformationFull>): OAuthClientInformationFull {
    const count = (this.db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as { n: number }).n;
    if (count > 5000) throw new InvalidRequestError('Zu viele registrierte Clients.');
    for (const uri of client.redirect_uris ?? []) {
      const u = new URL(uri);
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
        throw new InvalidRequestError('redirect_uri muss https oder ein lokaler http-Loopback sein.');
      }
    }
    const full = { ...client } as OAuthClientInformationFull;
    if (!full.client_id) full.client_id = randomToken('bkc_', 16);
    full.client_id_issued_at ??= Math.floor(Date.now() / 1000);
    if (typeof full.client_name === 'string') full.client_name = full.client_name.slice(0, 100);
    this.db.prepare('INSERT INTO oauth_clients (client_id, info_json, created_at) VALUES (?, ?, ?)').run(full.client_id, JSON.stringify(full), Date.now());
    return full;
  }
}

interface StoredParams extends Omit<AuthorizationParams, 'resource'> {
  resource?: string;
}

export class BriefkastenOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: ClientsStore;
  readonly mcpUrl: string;

  constructor(private db: DB, private cfg: Config) {
    this.clientsStore = new ClientsStore(db);
    this.mcpUrl = new URL('/mcp', cfg.publicUrl).href;
  }

  /** Zeigt die Anmeldeseite. Die eigentliche Freigabe passiert in completeAuthorization(). */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && !this.resourceOk(params.resource.href)) {
      throw new InvalidRequestError('Unbekannte resource.');
    }
    const id = randomToken('', 24);
    const stored: StoredParams = { ...params, resource: params.resource?.href };
    this.db.prepare('INSERT INTO auth_requests (id, client_id, params_json, expires_at) VALUES (?, ?, ?, ?)')
      .run(id, client.client_id, JSON.stringify(stored), Date.now() + 10 * 60_000);
    res.status(200).type('html').send(loginPage({ requestId: id, clientName: client.client_name ?? 'Unbekannte Anwendung', redirectHost: new URL(params.redirectUri).host, instanceName: suggestInstanceName(client.client_name) }));
  }

  /** Nach erfolgreicher Anmeldung: Code erzeugen, Redirect-URL zurückgeben. */
  completeAuthorization(requestId: string, memberId: string, instanceId: string): string {
    const row = this.db.prepare('SELECT * FROM auth_requests WHERE id = ?').get(requestId) as
      | { client_id: string; params_json: string; expires_at: number }
      | undefined;
    if (!row || row.expires_at < Date.now()) throw new InvalidRequestError('Die Anmeldung ist abgelaufen. Bitte in der App neu verbinden.');
    this.db.prepare('DELETE FROM auth_requests WHERE id = ?').run(requestId);
    const p = JSON.parse(row.params_json) as StoredParams;
    const code = randomToken('', 32);
    const scopes = (p.scopes?.length ? p.scopes : ['briefkasten']).filter((s) => SCOPES.includes(s));
    this.db.prepare(
      'INSERT INTO auth_codes (code_hash, client_id, member_id, instance_id, challenge, redirect_uri, resource, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(sha256(code), row.client_id, memberId, instanceId, p.codeChallenge, p.redirectUri, p.resource ?? null, scopes.join(' '), Date.now() + 5 * 60_000);
    const url = new URL(p.redirectUri);
    url.searchParams.set('code', code);
    if (p.state !== undefined) url.searchParams.set('state', p.state);
    url.searchParams.set('iss', this.issuer());
    return url.href;
  }

  /**
   * Issuer für den iss-Parameter (RFC 9207). Muss Zeichen für Zeichen dem "issuer" der Metadaten entsprechen,
   * die mcpAuthRouter aus issuerUrl.href erzeugt (mit Schrägstrich am Ende) – sonst bricht Claude die Verbindung ab.
   */
  private issuer(): string {
    return this.cfg.publicUrl.href;
  }

  /** Ablehnen: Fehler-Redirect an den Client. */
  denyAuthorization(requestId: string): string | null {
    const row = this.db.prepare('SELECT * FROM auth_requests WHERE id = ?').get(requestId) as { params_json: string } | undefined;
    if (!row) return null;
    this.db.prepare('DELETE FROM auth_requests WHERE id = ?').run(requestId);
    const p = JSON.parse(row.params_json) as StoredParams;
    const url = new URL(p.redirectUri);
    url.searchParams.set('error', 'access_denied');
    if (p.state !== undefined) url.searchParams.set('state', p.state);
    url.searchParams.set('iss', this.issuer());
    return url.href;
  }

  authRequestInfo(requestId: string): { clientName: string; redirectHost: string; instanceName: string } | null {
    const row = this.db.prepare('SELECT * FROM auth_requests WHERE id = ? AND expires_at > ?').get(requestId, Date.now()) as
      | { client_id: string; params_json: string }
      | undefined;
    if (!row) return null;
    const client = this.clientsStore.getClient(row.client_id);
    const p = JSON.parse(row.params_json) as StoredParams;
    return { clientName: client?.client_name ?? 'Unbekannte Anwendung', redirectHost: new URL(p.redirectUri).host, instanceName: suggestInstanceName(client?.client_name) };
  }

  private resourceOk(resource: string): boolean {
    const norm = (s: string) => s.replace(/#.*$/, '').replace(/\/$/, '');
    return norm(resource) === norm(this.mcpUrl) || norm(resource) === norm(this.cfg.publicUrl.href);
  }

  private codeRow(client: OAuthClientInformationFull, code: string) {
    const row = this.db.prepare('SELECT * FROM auth_codes WHERE code_hash = ?').get(sha256(code)) as
      | { client_id: string; member_id: string; instance_id: string | null; challenge: string; redirect_uri: string; resource: string | null; scopes: string; expires_at: number }
      | undefined;
    if (!row || row.client_id !== client.client_id || row.expires_at < Date.now()) throw new InvalidGrantError('Ungültiger oder abgelaufener Code.');
    return row;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.codeRow(client, code).challenge;
  }

  private issueTokens(memberId: string, instanceId: string, clientId: string, scopes: string[], resource: string | null): OAuthTokens {
    const access = randomToken('bka_');
    const now = Date.now();
    const ins = this.db.prepare(
      'INSERT INTO tokens (token_hash, kind, member_id, instance_id, client_id, scopes, resource, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    ins.run(sha256(access), 'access', memberId, instanceId, clientId, scopes.join(' '), resource, now, now + this.cfg.accessTokenTtlSec * 1000);
    const tokens: OAuthTokens = { access_token: access, token_type: 'Bearer', expires_in: this.cfg.accessTokenTtlSec, scope: scopes.join(' ') };
    const refresh = randomToken('bkr_');
    ins.run(sha256(refresh), 'refresh', memberId, instanceId, clientId, scopes.join(' '), resource, now, now + this.cfg.refreshTokenTtlSec * 1000);
    tokens.refresh_token = refresh;
    return tokens;
  }

  private memberActive(memberId: string): boolean {
    const m = this.db.prepare('SELECT status FROM members WHERE id = ?').get(memberId) as { status: string } | undefined;
    return m?.status === 'active';
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL,
  ): Promise<OAuthTokens> {
    const row = this.codeRow(client, code);
    // Code ist einmalig
    this.db.prepare('DELETE FROM auth_codes WHERE code_hash = ?').run(sha256(code));
    if (redirectUri !== undefined && redirectUri !== row.redirect_uri) throw new InvalidGrantError('redirect_uri passt nicht.');
    if (resource && row.resource && resource.href !== row.resource) throw new InvalidGrantError('resource passt nicht.');
    if (!this.memberActive(row.member_id)) throw new InvalidGrantError('Konto gesperrt oder gelöscht.');
    if (!row.instance_id) throw new InvalidGrantError('Code ohne KI-Instanz.');
    return this.issueTokens(row.member_id, row.instance_id, client.client_id, row.scopes.split(' ').filter(Boolean), row.resource ?? this.mcpUrl);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const h = sha256(refreshToken);
    const row = this.db.prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'refresh'").get(h) as
      | { member_id: string; instance_id: string | null; client_id: string; scopes: string; resource: string | null; expires_at: number }
      | undefined;
    if (!row || !row.instance_id || row.client_id !== client.client_id || row.expires_at < Date.now()) throw new InvalidGrantError('Ungültiges Refresh-Token.');
    if (!this.memberActive(row.member_id)) throw new InvalidGrantError('Konto gesperrt oder gelöscht.');
    if (resource && row.resource && resource.href !== row.resource) throw new InvalidGrantError('resource passt nicht.');
    const granted = row.scopes.split(' ').filter(Boolean);
    const req = scopes?.length ? scopes : granted;
    if (!req.every((s) => granted.includes(s))) throw new InvalidGrantError('Scope nicht erlaubt.');
    // Rotation: altes Refresh-Token wird ungültig
    this.db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(h);
    return this.issueTokens(row.member_id, row.instance_id, client.client_id, req, row.resource ?? this.mcpUrl);
  }

  /** Akzeptiert OAuth-Access-Tokens (bka_…) und persönliche API-Tokens (bk_…). */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = this.db.prepare(
      `SELECT t.*, m.status FROM tokens t JOIN members m ON m.id = t.member_id WHERE t.token_hash = ? AND t.kind IN ('access','api')`,
    ).get(sha256(token)) as
      | { kind: string; member_id: string; instance_id: string | null; client_id: string | null; scopes: string; expires_at: number | null; status: string; last_used: number | null }
      | undefined;
    // Jedes Token gehört zu genau einer KI-Instanz (gelöschte Instanz → Token per CASCADE weg)
    if (!row || row.status !== 'active' || !row.instance_id) throw new InvalidTokenError('Invalid token');
    if (row.expires_at !== null && row.expires_at < Date.now()) throw new InvalidTokenError('Token expired');
    if (row.kind === 'api' && (row.last_used ?? 0) < Date.now() - 3600_000) {
      // nur grob (stündlich) festhalten, wann ein API-Token zuletzt benutzt wurde
      this.db.prepare('UPDATE tokens SET last_used = ? WHERE token_hash = ?').run(Date.now(), sha256(token));
    }
    return {
      token,
      clientId: row.client_id ?? 'api-token',
      scopes: row.kind === 'api' ? ['briefkasten'] : row.scopes.split(' ').filter(Boolean),
      // API-Tokens laufen nicht ab; das SDK verlangt trotzdem ein Ablaufdatum.
      expiresAt: row.expires_at ? Math.floor(row.expires_at / 1000) : Math.floor(Date.now() / 1000) + 86_400,
      resource: new URL(this.mcpUrl),
      extra: { memberId: row.member_id, instanceId: row.instance_id, kind: row.kind },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    this.db.prepare("DELETE FROM tokens WHERE token_hash = ? AND client_id = ? AND kind IN ('access','refresh')").run(sha256(request.token), client.client_id);
  }
}

// ---------- Persönliche API-Tokens ----------

export function createApiToken(db: DB, memberId: string, instanceId: string, label: string): string {
  const inst = db.prepare('SELECT 1 FROM instances WHERE id = ? AND member_id = ?').get(instanceId, memberId);
  if (!inst) throw new Error('KI-Instanz nicht gefunden.');
  const l = label.trim().slice(0, 60) || 'API-Token';
  const n = (db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE member_id = ? AND kind = 'api'").get(memberId) as { n: number }).n;
  if (n >= 10) throw new Error('Höchstens 10 API-Tokens pro Person.');
  const token = randomToken('bk_');
  db.prepare("INSERT INTO tokens (token_hash, kind, member_id, instance_id, label, created_at) VALUES (?, 'api', ?, ?, ?, ?)").run(sha256(token), memberId, instanceId, l, Date.now());
  return token;
}

export function listApiTokens(db: DB, memberId: string) {
  return (db.prepare("SELECT token_hash, instance_id, label, created_at, last_used FROM tokens WHERE member_id = ? AND kind = 'api' ORDER BY created_at").all(memberId) as {
    token_hash: string; instance_id: string; label: string; created_at: number; last_used: number | null;
  }[]).map((t) => ({ id: t.token_hash.slice(0, 12), instanceId: t.instance_id, label: t.label, createdAt: t.created_at, lastUsed: t.last_used }));
}

export function revokeApiToken(db: DB, memberId: string, idPrefix: string): boolean {
  if (!/^[0-9a-f]{12}$/.test(idPrefix)) return false;
  const r = db.prepare("DELETE FROM tokens WHERE member_id = ? AND kind = 'api' AND substr(token_hash, 1, 12) = ?").run(memberId, idPrefix);
  return r.changes > 0;
}

export function listOAuthSessions(db: DB, memberId: string) {
  return (db.prepare(
    "SELECT t.client_id, t.instance_id, MAX(t.created_at) AS last FROM tokens t WHERE t.member_id = ? AND t.kind = 'refresh' GROUP BY t.client_id, t.instance_id",
  ).all(memberId) as { client_id: string; instance_id: string; last: number }[]).map((r) => {
    const c = db.prepare('SELECT info_json FROM oauth_clients WHERE client_id = ?').get(r.client_id) as { info_json: string } | undefined;
    return { clientId: r.client_id, instanceId: r.instance_id, name: c ? (JSON.parse(c.info_json).client_name ?? 'Unbekannt') : 'Unbekannt', lastLogin: r.last };
  });
}

export function revokeOAuthClient(db: DB, memberId: string, clientId: string, instanceId: string) {
  db.prepare("DELETE FROM tokens WHERE member_id = ? AND client_id = ? AND instance_id = ? AND kind IN ('access','refresh')").run(memberId, clientId, instanceId);
}
