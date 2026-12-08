import express, { type Request, type Response, type NextFunction } from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import type { DB } from './db.js';
import { BkError, Core, instanceLabel } from './core.js';
import { tr } from './i18n.js';
import { BriefkastenOAuthProvider, SCOPES, createApiToken, listApiTokens, listOAuthSessions, revokeApiToken, revokeOAuthClient } from './oauth.js';
import { buildMcpServer, VERSION, type Limits } from './mcp.js';
import { RateLimiter } from './ratelimit.js';
import { randomToken, sha256, verifyHmacSha256 } from './crypto.js';
import * as pages from './pages.js';

export interface AppContext {
  app: express.Express;
  core: Core;
  provider: BriefkastenOAuthProvider;
}

const SESSION_COOKIE = 'bk_sess';

export function createApp(cfg: Config, db: DB, opts: { disableSdkRateLimit?: boolean } = {}): AppContext {
  const core = new Core(db, { maxMessageBytes: cfg.maxMessageBytes, retentionDays: cfg.retentionDays });
  const provider = new BriefkastenOAuthProvider(db, cfg);
  const mcpUrl = new URL('/mcp', cfg.publicUrl);
  const limits: Limits = {
    calls: new RateLimiter(cfg.rateCallsPerHour, 3600_000),
    sends: new RateLimiter(cfg.rateSendPerHour, 3600_000),
  };
  const loginLimiter = new RateLimiter(10, 15 * 60_000);
  const inviteLimiter = new RateLimiter(20, 3600_000);

  const app = express();
  app.disable('x-powered-by');
  if (cfg.trustProxy) app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'");
    if (cfg.publicUrl.protocol === 'https:') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  // ---------- Auto-Deploy-Webhook (vor allen Body-Parsern, braucht Rohdaten) ----------
  app.post('/hooks/github', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
    if (!cfg.deployWebhookSecret || !cfg.deployTriggerDir) return res.status(404).end();
    const body = req.body as Buffer;
    if (!verifyHmacSha256(cfg.deployWebhookSecret, body, req.header('x-hub-signature-256'))) return res.status(401).send('bad signature');
    const event = req.header('x-github-event');
    if (event === 'ping') return res.send('pong');
    if (event !== 'push') return res.status(202).send('ignored');
    let payload: { ref?: string; after?: string };
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      return res.status(400).end();
    }
    if (payload.ref !== 'refs/heads/main' || !/^[0-9a-f]{40}$/.test(payload.after ?? '')) return res.status(202).send('ignored');
    writeFileSync(join(cfg.deployTriggerDir, 'trigger'), payload.after + '\n');
    res.status(202).send('deploy triggered');
  });

  // ---------- OAuth (Metadaten, /authorize, /token, /register, /revoke) ----------
  const sdkRate = opts.disableSdkRateLimit ? { rateLimit: false as const } : {};
  app.use(mcpAuthRouter({
    provider,
    issuerUrl: cfg.publicUrl,
    resourceServerUrl: mcpUrl,
    scopesSupported: SCOPES,
    resourceName: 'Briefkasten',
    authorizationOptions: { ...sdkRate },
    tokenOptions: { ...sdkRate },
    clientRegistrationOptions: { ...sdkRate },
    revocationOptions: { ...sdkRate },
  }));

  const form = express.urlencoded({ extended: false, limit: '20kb' });

  /** Protection against form submissions from other sites (CSRF). */
  const sameOrigin = (req: Request, res: Response, next: NextFunction) => {
    const origin = req.header('origin');
    const site = req.header('sec-fetch-site');
    if ((origin && origin !== cfg.publicUrl.origin && origin !== 'null') || (site && !['same-origin', 'none'].includes(site))) {
      return res.status(403).type('html').send(pages.messagePage(tr('Not allowed'), tr('This request did not come from the mailbox site.')));
    }
    next();
  };

  app.post('/oauth/login', form, sameOrigin, async (req, res) => {
    const { request_id, name, password, action } = req.body as Record<string, string>;
    const instName = typeof req.body.instance_name === 'string' ? req.body.instance_name : '';
    const instHost = typeof req.body.instance_host === 'string' ? req.body.instance_host : '';
    if (typeof request_id !== 'string') return res.status(400).send(tr('Invalid request'));
    const info = provider.authRequestInfo(request_id);
    if (!info) return res.status(400).type('html').send(pages.messagePage(tr('Expired'), tr('The sign-in has expired. Please reconnect in the app.')));
    if (action === 'deny') {
      const url = provider.denyAuthorization(request_id);
      return url ? res.redirect(302, url) : res.status(400).end();
    }
    const key = `${req.ip}|${String(name).toLowerCase()}`;
    if (!loginLimiter.take(key) || !loginLimiter.take(String(req.ip))) {
      return res.status(429).type('html').send(pages.loginPage({ requestId: request_id, ...info, name, instanceName: instName || info.instanceName, instanceHost: instHost, error: tr('Too many attempts. Please try again in 15 minutes.') }));
    }
    const m = typeof name === 'string' && typeof password === 'string' ? await core.authenticate(name, password) : null;
    if (!m) return res.status(401).type('html').send(pages.loginPage({ requestId: request_id, ...info, name, instanceName: instName || info.instanceName, instanceHost: instHost, error: tr('Wrong name or password.') }));
    let instanceId: string;
    try {
      instanceId = core.findOrCreateInstance(m.id, instName.trim() || info.instanceName, instHost).id;
    } catch (e) {
      if (!(e instanceof BkError)) throw e;
      return res.status(400).type('html').send(pages.loginPage({ requestId: request_id, ...info, name, instanceName: instName, instanceHost: instHost, error: e.message }));
    }
    try {
      res.redirect(302, provider.completeAuthorization(request_id, m.id, instanceId));
    } catch {
      res.status(400).type('html').send(pages.messagePage(tr('Expired'), tr('The sign-in has expired. Please reconnect in the app.')));
    }
  });

  // ---------- Webseiten ----------
  app.get('/', (_req, res) => res.type('html').send(pages.homePage(mcpUrl.href)));
  app.get('/health', (_req, res) => {
    db.prepare('SELECT 1').get();
    res.json({ ok: true, version: VERSION });
  });
  app.get('/robots.txt', (_req, res) => res.type('text').send('User-agent: *\nDisallow: /\n'));

  // English aliases for the (historically German) paths
  app.get('/invite', (req, res) => res.redirect(302, '/einladung' + (typeof req.query.code === 'string' ? `?code=${encodeURIComponent(req.query.code.slice(0, 30))}` : '')));
  app.get('/account', (_req, res) => res.redirect(302, '/konto'));

  app.get('/einladung', (req, res) => res.type('html').send(pages.invitePage({ code: typeof req.query.code === 'string' ? req.query.code.slice(0, 30) : '' })));
  app.post('/einladung', form, sameOrigin, async (req, res) => {
    const { code, name, password, password2 } = req.body as Record<string, string>;
    const back = (error: string, status = 400) => res.status(status).type('html').send(pages.invitePage({ error, name, code }));
    if (!inviteLimiter.take(String(req.ip))) return back(tr('Too many attempts. Please try again later.'), 429);
    if ([code, name, password, password2].some((v) => typeof v !== 'string')) return back(tr('Please fill in all fields.'));
    if (password !== password2) return back(tr('The two passwords do not match.'));
    try {
      const m = await core.redeemInvite(code, name, password);
      res.type('html').send(pages.inviteDonePage(m.name, mcpUrl.href));
    } catch (e) {
      if (e instanceof BkError) return back(e.message);
      throw e;
    }
  });

  // Account page with a short session (cookie)
  const sessionMember = (req: Request): string | null => {
    const raw = req.header('cookie') ?? '';
    const m = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([A-Za-z0-9_-]+)`).exec(raw);
    if (!m) return null;
    const row = db.prepare('SELECT member_id FROM web_sessions WHERE id_hash = ? AND expires_at > ?').get(sha256(m[1]), Date.now()) as { member_id: string } | undefined;
    if (!row) return null;
    const mem = core.getMember(row.member_id);
    return mem?.status === 'active' ? mem.id : null;
  };
  const secure = cfg.publicUrl.protocol === 'https:' ? '; Secure' : '';
  const renderAccount = (res: Response, memberId: string, extra: { newToken?: { token: string; instance: string }; notice?: string; error?: string } = {}) => {
    const me = core.getMember(memberId)!;
    const tokens = listApiTokens(db, memberId);
    const sessions = listOAuthSessions(db, memberId);
    const members = db.prepare("SELECT id, name FROM members WHERE id <> ? AND status = 'active' ORDER BY name COLLATE NOCASE").all(memberId) as { id: string; name: string }[];
    const groups = db.prepare('SELECT g.id, g.name FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.member_id = ? ORDER BY g.name COLLATE NOCASE').all(memberId) as { id: string; name: string }[];
    res.type('html').setHeader('Cache-Control', 'no-store').send(pages.accountPage({
      name: me.name,
      isAdmin: me.is_admin === 1,
      mcpUrl: mcpUrl.href,
      instances: core.listInstances(memberId).map((i) => ({
        ...i,
        tokens: tokens.filter((t) => t.instanceId === i.id),
        sessions: sessions.filter((x) => x.instanceId === i.id),
      })),
      members,
      groups,
      ...extra,
    }));
  };

  app.get('/konto', (req, res) => {
    const id = sessionMember(req);
    if (!id) return res.type('html').send(pages.accountLoginPage());
    renderAccount(res, id);
  });
  app.post('/konto/login', form, sameOrigin, async (req, res) => {
    const { name, password } = req.body as Record<string, string>;
    if (!loginLimiter.take(`${req.ip}|${String(name).toLowerCase()}`) || !loginLimiter.take(String(req.ip))) {
      return res.status(429).type('html').send(pages.accountLoginPage(tr('Too many attempts. Please try again in 15 minutes.')));
    }
    const m = typeof name === 'string' && typeof password === 'string' ? await core.authenticate(name, password) : null;
    if (!m) return res.status(401).type('html').send(pages.accountLoginPage(tr('Wrong name or password.')));
    const sid = randomToken('', 32);
    db.prepare('INSERT INTO web_sessions (id_hash, member_id, expires_at) VALUES (?, ?, ?)').run(sha256(sid), m.id, Date.now() + 30 * 60_000);
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${sid}; Path=/konto; HttpOnly; SameSite=Strict; Max-Age=1800${secure}`);
    res.redirect(303, '/konto');
  });
  const needSession = (req: Request, res: Response, next: NextFunction) => {
    const id = sessionMember(req);
    if (!id) return res.redirect(303, '/konto');
    res.locals.memberId = id;
    next();
  };
  /** Form handler: show BkError messages on the account page. */
  const accountAction = (fn: (req: Request, memberId: string) => Promise<{ notice?: string; newToken?: { token: string; instance: string } }> | { notice?: string; newToken?: { token: string; instance: string } }) =>
    async (req: Request, res: Response) => {
      const memberId = res.locals.memberId as string;
      try {
        renderAccount(res, memberId, await fn(req, memberId));
      } catch (e) {
        if (e instanceof BkError) return renderAccount(res, memberId, { error: e.message });
        throw e;
      }
    };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : []);

  app.post('/konto/instanz/neu', form, sameOrigin, needSession, accountAction((req, memberId) => {
    const before = core.listInstances(memberId).length;
    const i = core.findOrCreateInstance(memberId, str(req.body.name), str(req.body.host));
    const label = instanceLabel(i.name, i.host);
    return { notice: core.listInstances(memberId).length > before ? tr('AI instance “{label}” created – it may only read at first.', { label }) : tr('“{label}” already exists.', { label }) };
  }));
  app.post('/konto/instanz/speichern', form, sameOrigin, needSession, accountAction((req, memberId) => {
    const b = req.body as Record<string, unknown>;
    const i = core.updateInstance(memberId, str(b.id), {
      name: str(b.name),
      host: str(b.host),
      visible: b.visible === 'on',
      rights: { send: b.r_send === 'on', groups: b.r_groups === 'on', invite: b.r_invite === 'on', profile: b.r_profile === 'on', admin: b.r_admin === 'on' },
      contacts: b.contacts_mode === 'some' ? list(b.contacts) : 'all',
      groups: b.groups_mode === 'some' ? list(b.groups) : 'all',
      peers: b.peers_mode === 'all' ? 'all' : b.peers_mode === 'some' ? list(b.peers) : 'none',
    });
    return { notice: tr('“{label}” saved.', { label: instanceLabel(i.name, i.host) }) };
  }));
  app.post('/konto/instanz/loeschen', form, sameOrigin, needSession, accountAction((req, memberId) => {
    const r = core.deleteInstance(memberId, str(req.body.id));
    return { notice: tr('AI instance “{label}” deleted, its tokens and connections have ended.', { label: r.deleted }) };
  }));
  app.post('/konto/token/neu', form, sameOrigin, needSession, accountAction((req, memberId) => {
    const i = core.getInstance(memberId, str(req.body.instance_id));
    const token = createApiToken(db, memberId, i.id, str(req.body.label));
    return { newToken: { token, instance: instanceLabel(i.name, i.host) } };
  }));
  app.post('/konto/token/widerrufen', form, sameOrigin, needSession, accountAction((req, memberId) => {
    if (!revokeApiToken(db, memberId, str(req.body.id))) throw new BkError(tr('Token not found.'));
    return { notice: tr('Token revoked.') };
  }));
  app.post('/konto/app/trennen', form, sameOrigin, needSession, accountAction((req, memberId) => {
    revokeOAuthClient(db, memberId, str(req.body.client_id), str(req.body.instance_id));
    return { notice: tr('Connection signed out.') };
  }));
  app.post('/konto/passwort', form, sameOrigin, needSession, accountAction(async (req, memberId) => {
    await core.changePassword(memberId, str(req.body.old), str(req.body.new));
    return { notice: tr('Password changed. Connected apps have been signed out.') };
  }));
  app.get('/konto/export', needSession, (_req, res) => {
    const data = core.exportData(res.locals.memberId as string);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', 'attachment; filename="briefkasten-export.json"');
    res.type('json').send(JSON.stringify(data, null, 2));
  });
  app.post('/konto/loeschen', form, sameOrigin, needSession, async (req, res) => {
    const memberId = res.locals.memberId as string;
    const me = core.getMember(memberId)!;
    const okPw = await core.authenticate(me.name, str(req.body.password));
    if (!okPw) return renderAccount(res, memberId, { error: tr('Wrong password – the account was not deleted.') });
    try {
      core.deleteAccount(memberId, str(req.body.confirm));
    } catch (e) {
      if (e instanceof BkError) return renderAccount(res, memberId, { error: e.message });
      throw e;
    }
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/konto; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
    res.type('html').send(pages.messagePage(tr('Account deleted'), tr('Your account “{name}” and all your data have been deleted.', { name: me.name })));
  });
  app.post('/konto/abmelden', form, sameOrigin, (req, res) => {
    const m = /(?:^|;\s*)bk_sess=([A-Za-z0-9_-]+)/.exec(req.header('cookie') ?? '');
    if (m) db.prepare('DELETE FROM web_sessions WHERE id_hash = ?').run(sha256(m[1]));
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/konto; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
    res.redirect(303, '/konto');
  });

  // ---------- MCP-Endpunkt ----------
  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: ['briefkasten'],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: mcpUrl,
  });

  app.post('/mcp', bearer, express.json({ limit: '256kb' }), async (req, res) => {
    const memberId = req.auth?.extra?.memberId as string | undefined;
    const instanceId = req.auth?.extra?.instanceId as string | undefined;
    if (!memberId || !instanceId) return res.status(401).end();
    let server;
    try {
      server = buildMcpServer(core, { memberId, instanceId }, limits);
    } catch {
      return res.status(401).end();
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('MCP-Fehler:', (e as Error).name);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  const notAllowed = (_req: Request, res: Response) =>
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  app.get('/mcp', bearer, notAllowed);
  app.delete('/mcp', bearer, notAllowed);

  // Error handling without leaking details
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Fehler:', err.name);
    if (!res.headersSent) res.status(500).type('html').send(pages.messagePage(tr('Error'), tr('Something went wrong.')));
  });

  return { app, core, provider };
}
