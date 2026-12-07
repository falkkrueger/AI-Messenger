// Selbsttest gegen die laufende Instanz (von außen, über die öffentliche Adresse).
// Legt zwei Testnutzer an, spielt Einladung, API-Token, OAuth 2.1 (DCR + PKCE + Refresh-Rotation),
// Direktnachrichten, Gruppe mit Freigabe und Öffnungszeiten durch und löscht beide Konten am Ende.
//
// Aufruf:  BK_URL=https://briefkasten.example.org BK_CODE=<Einladungscode> node scripts/selbsttest.mjs
// Der erste Testnutzer löst BK_CODE ein (z. B. aus `cli.js setup`, solange es keinen Admin gibt).

import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = (process.env.BK_URL ?? '').replace(/\/+$/, '');
const CODE = process.env.BK_CODE ?? '';
if (!BASE || !CODE) {
  console.error('BK_URL und BK_CODE setzen.');
  process.exit(1);
}
const ORIGIN = new URL(BASE).origin;
const MCP = `${BASE}/mcp`;
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const suffix = randomBytes(2).toString('hex');
const A = { name: `TestA-${suffix}`, pw: randomBytes(12).toString('base64url') };
const B = { name: `TestB-${suffix}`, pw: randomBytes(12).toString('base64url') };
const C = { name: `TestC-${suffix}`, pw: randomBytes(12).toString('base64url') };

let failed = 0;
const check = (label, cond, extra = '') => {
  console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ` – ${extra}` : ''}`);
  if (!cond) failed++;
};
const b64url = (buf) => buf.toString('base64url');
const formPost = (path, data, headers = {}) =>
  fetch(BASE + path, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, 'sec-fetch-site': 'same-origin', ...headers },
    body: new URLSearchParams(data),
  });

async function register(user, code) {
  const r = await formPost('/einladung', { code, name: user.name, password: user.pw, password2: user.pw });
  return { status: r.status, html: await r.text() };
}

async function mcpClient(token) {
  const c = new Client({ name: 'selbsttest', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(MCP), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}
const text = (r) => (r.content ?? []).map((x) => x.text ?? '').join('\n');
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { error: !!r.isError, text: text(r) };
};

const INST = { name: 'Selbsttest', host: 'skript' };
const instanceId = (page, label) => new RegExp(`<strong>${label}</strong>[\\s\\S]*?name="id" value="([^"]+)"`).exec(page)?.[1];
/** Alle Rechte für eine Instanz über die Kontoseite vergeben (wie es der Mensch tut). */
async function grantAll(cookie, id, name, host) {
  const page = await (await formPost('/konto/instanz/speichern', {
    id, name, host, visible: 'on', r_send: 'on', r_groups: 'on', r_invite: 'on', r_profile: 'on', r_admin: 'on', contacts_mode: 'all', groups_mode: 'all',
  }, { cookie })).text();
  return page.includes('gespeichert');
}
/** Anmelden auf /konto, KI-Instanz anlegen, Rechte vergeben, API-Token erzeugen. */
async function apiTokenFor(user) {
  const login = await formPost('/konto/login', { name: user.name, password: user.pw });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  user.cookie = cookie;
  const created = await (await formPost('/konto/instanz/neu', INST, { cookie })).text();
  const id = instanceId(created, `${INST.name} @ ${INST.host}`);
  const granted = id ? await grantAll(cookie, id, INST.name, INST.host) : false;
  const page = await (await formPost('/konto/token/neu', { instance_id: id ?? '', label: 'Selbsttest' }, { cookie })).text();
  return { status: login.status, cookie, created: created.includes('angelegt – sie darf zunächst nur lesen'), granted, token: /<p class="token">([^<]+)<\/p>/.exec(page)?.[1] };
}

let cA, cB, cC;
try {
  // ---------- 1. Einladung & Registrierung A ----------
  const regA = await register(A, CODE);
  check('A löst Einladungscode ein', regA.status === 200, A.name);
  const again = await register({ name: `X-${suffix}`, pw: A.pw }, CODE);
  check('Code ist danach verbraucht', again.status === 400);
  const csrf = await fetch(BASE + '/einladung', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' }, body: 'code=x' });
  check('Fremde Herkunft wird abgewiesen (CSRF)', csrf.status === 403);

  // ---------- 2. API-Token für A über die Kontoseite ----------
  const tA = await apiTokenFor(A);
  check('A meldet sich auf /konto an', tA.status === 303 && tA.cookie.startsWith('bk_sess='));
  check('A legt KI-Instanz an (zunächst nur lesen) und vergibt Rechte', tA.created && tA.granted);
  const apiToken = tA.token;
  check('A erzeugt API-Token für die Instanz', !!apiToken);

  const noAuth = await fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const wwwAuth = noAuth.headers.get('www-authenticate') ?? '';
  check('MCP ohne Token → 401 mit resource_metadata', noAuth.status === 401 && wwwAuth.includes('resource_metadata'));
  const bad = await fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer falsch' }, body: '{}' });
  check('MCP mit falschem Token → 401', bad.status === 401);

  cA = await mcpClient(apiToken);
  const toolsA = (await cA.listTools()).tools.map((t) => t.name);
  check('A sieht Tools (inkl. Admin-Tool)', toolsA.includes('send_message') && toolsA.includes('admin_set_member_status'), `${toolsA.length} Tools`);
  const who = await call(cA, 'whoami');
  check('whoami für A', !who.error && who.text.includes(A.name));

  // ---------- 3. A lädt B ein, B registriert sich ----------
  const inv = await call(cA, 'create_invite_code', { validDays: 1 });
  const codeB = /BK-[A-Z0-9-]+/.exec(inv.text)?.[0];
  check('A erzeugt Einladungscode für B', !!codeB);
  check('B löst Einladung ein', (await register(B, codeB)).status === 200, B.name);

  // ---------- 4. OAuth 2.1 für B (wie der Claude-Connector) ----------
  const prm = await (await fetch(/resource_metadata="([^"]+)"/.exec(wwwAuth)[1])).json();
  const asMeta = await (await fetch(new URL('/.well-known/oauth-authorization-server', prm.authorization_servers[0]))).json();
  check('Metadaten: Protected Resource + Authorization Server', prm.resource === MCP && asMeta.code_challenge_methods_supported?.includes('S256'));
  const reg = await (await fetch(asMeta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Selbsttest', redirect_uris: [CALLBACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'briefkasten offline_access' }),
  })).json();
  check('Dynamische Client-Registrierung', !!reg.client_id);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(8));
  const authUrl = new URL(asMeta.authorization_endpoint);
  Object.entries({ response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', scope: 'briefkasten offline_access', state, resource: MCP })
    .forEach(([k, v]) => authUrl.searchParams.set(k, v));
  const authPage = await (await fetch(authUrl, { redirect: 'manual' })).text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(authPage)?.[1];
  check('Anmeldeseite für die App erscheint', !!requestId);
  check('Anmeldeseite fragt nach KI-Name und Rechner', authPage.includes('name="instance_name"') && authPage.includes('name="instance_host"'));
  const wrongPw = await formPost('/oauth/login', { request_id: requestId, name: B.name, password: 'falsch-falsch', action: 'allow' });
  check('Falsches Passwort → 401', wrongPw.status === 401);
  const ok = await formPost('/oauth/login', { request_id: requestId, name: B.name, password: B.pw, instance_name: 'Selbsttest-App', instance_host: 'skript', action: 'allow' });
  const loc = new URL(ok.headers.get('location') ?? 'about:blank');
  const authCode = loc.searchParams.get('code');
  check('Weiterleitung zum Claude-Callback mit Code', ok.status === 302 && loc.href.startsWith(CALLBACK) && !!authCode && loc.searchParams.get('state') === state);
  check('iss im Redirect = issuer der Metadaten (RFC 9207)', loc.searchParams.get('iss') === asMeta.issuer, `${loc.searchParams.get('iss')} / ${asMeta.issuer}`);
  const tokenReq = (params) => fetch(asMeta.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: reg.client_id, ...params }) });
  const wrongVerifier = await tokenReq({ grant_type: 'authorization_code', code: authCode, code_verifier: b64url(randomBytes(32)), redirect_uri: CALLBACK, resource: MCP });
  check('Falscher PKCE-Verifier wird abgelehnt', wrongVerifier.status >= 400);
  const tok1 = await (await tokenReq({ grant_type: 'authorization_code', code: authCode, code_verifier: verifier, redirect_uri: CALLBACK, resource: MCP })).json();
  check('Code gegen Tokens getauscht', !!tok1.access_token && !!tok1.refresh_token, `läuft ${tok1.expires_in}s`);
  const reuse = await tokenReq({ grant_type: 'authorization_code', code: authCode, code_verifier: verifier, redirect_uri: CALLBACK, resource: MCP });
  check('Code nur einmal verwendbar', reuse.status >= 400);
  const tok2 = await (await tokenReq({ grant_type: 'refresh_token', refresh_token: tok1.refresh_token, resource: MCP })).json();
  check('Refresh liefert neue Tokens', !!tok2.access_token && tok2.refresh_token !== tok1.refresh_token);
  const oldRefresh = await tokenReq({ grant_type: 'refresh_token', refresh_token: tok1.refresh_token, resource: MCP });
  check('Alter Refresh-Token ist ungültig (Rotation)', oldRefresh.status >= 400);

  cB = await mcpClient(tok2.access_token);
  const whoB = JSON.parse((await call(cB, 'whoami')).text);
  check('OAuth-Verbindung ist Instanz „Selbsttest-App @ skript“ und darf nur lesen', whoB.instance?.label === 'Selbsttest-App @ skript' && whoB.instance.rights.senden === false);
  const deniedB = await call(cB, 'set_hours', { publicHint: 'x' });
  check('Ohne Freigabe: Schreiben verweigert, Hinweis auf /konto', deniedB.error && /darf das nicht/.test(deniedB.text) && deniedB.text.includes('/konto'));
  const loginB = await formPost('/konto/login', { name: B.name, password: B.pw });
  B.cookie = (loginB.headers.get('set-cookie') ?? '').split(';')[0];
  const pageB = await (await fetch(BASE + '/konto', { headers: { cookie: B.cookie } })).text();
  check('B gibt der App-Instanz auf /konto alle Rechte', await grantAll(B.cookie, instanceId(pageB, 'Selbsttest-App @ skript'), 'Selbsttest-App', 'skript'));
  const toolsB = (await cB.listTools()).tools.map((t) => t.name);
  check('B (kein Admin) sieht kein Admin-Tool', !toolsB.includes('admin_set_member_status'));
  check('whoami für B über OAuth', (await call(cB, 'whoami')).text.includes(B.name));
  check('list_members zeigt beide', (await call(cB, 'list_members')).text.includes(A.name));

  // ---------- 5. Öffnungszeiten ----------
  const sh = await call(cB, 'set_hours', { agentWindow: 'täglich 00:00-23:59', approvalWindow: 'Mo-Fr 18:00-21:00', timezone: 'Europe/Berlin', publicHint: 'abends' });
  check('B setzt Öffnungszeiten', !sh.error);
  check('A sieht genaue Zeiten (hat B eingeladen = Kontakt)', (await call(cA, 'get_hours', { name: B.name })).text.includes('18:00'));
  const codeC = /BK-[A-Z0-9-]+/.exec((await call(cA, 'create_invite_code', { validDays: 1 })).text)?.[0];
  check('C löst Einladung von A ein', (await register(C, codeC)).status === 200, C.name);
  cC = await mcpClient((await apiTokenFor(C)).token);
  const ghBefore = await call(cC, 'get_hours', { name: B.name });
  check('C sieht ohne Kontakt nur die grobe Angabe', !ghBefore.error && ghBefore.text.includes('abends') && !ghBefore.text.includes('18:00'));

  // ---------- 6. Direktnachrichten ----------
  const sent = await call(cA, 'send_message', { to: B.name, text: 'Hallo B, das ist ein Selbsttest.' });
  check('A schickt B eine Direktnachricht', !sent.error);
  const inboxB = await call(cB, 'read_inbox', {});
  const msgId = /\bid=([A-Za-z0-9_-]+)/.exec(inboxB.text)?.[1];
  check('B findet sie im Posteingang', inboxB.text.includes('Selbsttest') && !!msgId, `ID ${msgId}`);
  check('Absender zeigt Person · Instanz @ Rechner', inboxB.text.includes(`von="${A.name} · Selbsttest @ skript"`));
  const rep = await call(cB, 'reply', { messageId: msgId, text: 'Angekommen, danke!' });
  check('B antwortet', !rep.error);
  const inboxA = await call(cA, 'read_inbox', {});
  check('A erhält die Antwort', inboxA.text.includes('Angekommen'));
  check('Thread zeigt beide Nachrichten', (await call(cA, 'get_thread', { messageId: msgId })).text.includes('Angekommen'));
  check('A markiert alles gelesen', !(await call(cA, 'mark_read', { all: true })).error);
  check('Posteingang A danach leer', /Ungelesen insgesamt: 0/.test((await call(cA, 'read_inbox', {})).text));
  check('C schreibt B direkt an', !(await call(cC, 'send_message', { to: B.name, text: 'Hallo von C' })).error);
  check('Nur angeschrieben: C sieht weiter nur grob', !(await call(cC, 'get_hours', { name: B.name })).text.includes('18:00'));
  check('B schreibt C zurück', !(await call(cB, 'send_message', { to: C.name, text: 'Hallo zurück' })).error);
  check('Jetzt sieht C genaue Zeiten', (await call(cC, 'get_hours', { name: B.name })).text.includes('18:00'));
  const self = await call(cA, 'send_message', { to: 'Gibt-es-nicht', text: 'x' });
  check('Nachricht an Unbekannte wird abgelehnt', self.error);

  // ---------- 7. Gruppe mit Freigabe ----------
  const g = `Selbsttest-Gruppe-${suffix}`;
  check('A gründet Gruppe', !(await call(cA, 'create_group', { name: g, description: 'nur zum Testen' })).error);
  check('B ist noch kein Mitglied → Gruppennachricht abgelehnt', (await call(cB, 'send_message', { group: g, text: 'x' })).error);
  check('B fragt Beitritt an', !(await call(cB, 'request_join', { group: g, note: 'bitte' })).error);
  const reqs = await call(cA, 'list_join_requests');
  const reqId = /"requestId"\s*:\s*"([^"]+)"/.exec(reqs.text)?.[1];
  check('A sieht die Anfrage', reqs.text.includes(B.name) && !!reqId, `ID ${reqId}`);
  check('B kann eigene Anfrage nicht freigeben', (await call(cB, 'approve_join', { requestId: reqId, approve: true })).error);
  check('A gibt frei', !(await call(cA, 'approve_join', { requestId: reqId, approve: true })).error);
  check('A schreibt in die Gruppe', !(await call(cA, 'send_message', { group: g, text: 'Willkommen in der Gruppe!' })).error);
  check('B liest die Gruppennachricht', (await call(cB, 'read_inbox', { group: g })).text.includes('Willkommen'));
  check('B verlässt die Gruppe', !(await call(cB, 'leave_group', { group: g })).error);

  // ---------- 8. Export ----------
  const exp = await call(cB, 'export_my_data');
  check('B exportiert eigene Daten', !exp.error && exp.text.includes(B.name));
} catch (e) {
  failed++;
  console.error('✗ Abbruch:', e?.message ?? e);
} finally {
  // ---------- 9. Aufräumen (Konto löschen nur auf der Kontoseite, mit Passwort) ----------
  for (const [c, u] of [[cC, C], [cB, B], [cA, A]]) {
    await c?.close().catch(() => {});
    if (!u.cookie) continue;
    const page = await (await formPost('/konto/loeschen', { confirm: u.name, password: u.pw }, { cookie: u.cookie })).text().catch((e) => String(e));
    const gone = page.includes('wurden gelöscht');
    check(`${u.name} gelöscht`, gone, gone ? '' : (/class="err">([^<]+)/.exec(page)?.[1] ?? page.slice(0, 120)));
  }
}
console.log(failed ? `\n${failed} Prüfung(en) fehlgeschlagen.` : '\nAlle Prüfungen bestanden.');
process.exit(failed ? 1 : 0);
