// Self-test against the running server (from outside, via the public address). Works with LANGUAGE=en and de.
// Creates three test users, runs through invitation, AI instances and rights, API token, OAuth 2.1
// (DCR + PKCE + refresh rotation), direct messages, group with approval and opening hours, and deletes
// all accounts at the end.
//
// Usage:  BK_URL=https://briefkasten.example.org BK_CODE=<invite code> node scripts/selbsttest.mjs
// The first test user redeems BK_CODE (e.g. from `cli.js setup` while there is no admin yet).

import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = (process.env.BK_URL ?? '').replace(/\/+$/, '');
const CODE = process.env.BK_CODE ?? '';
if (!BASE || !CODE) {
  console.error('Please set BK_URL and BK_CODE.');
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
/** Grant all rights to an instance via the account page (as the human does). */
async function grantAll(cookie, id, name, host) {
  const page = await (await formPost('/konto/instanz/speichern', {
    id, name, host, visible: 'on', r_send: 'on', r_groups: 'on', r_invite: 'on', r_profile: 'on', r_admin: 'on', contacts_mode: 'all', groups_mode: 'all',
  }, { cookie })).text();
  return /gespeichert|saved/.test(page);
}
/** Sign in on /konto, create an AI instance, grant rights, create an API token. */
async function apiTokenFor(user) {
  const login = await formPost('/konto/login', { name: user.name, password: user.pw });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  user.cookie = cookie;
  const created = await (await formPost('/konto/instanz/neu', INST, { cookie })).text();
  const id = instanceId(created, `${INST.name} @ ${INST.host}`);
  const granted = id ? await grantAll(cookie, id, INST.name, INST.host) : false;
  const page = await (await formPost('/konto/token/neu', { instance_id: id ?? '', label: 'Selbsttest' }, { cookie })).text();
  return { status: login.status, cookie, created: /angelegt – sie darf zunächst nur lesen|created – it may only read at first/.test(created), granted, token: /<p class="token">([^<]+)<\/p>/.exec(page)?.[1] };
}

let cA, cB, cC;
try {
  // ---------- 1. Invitation & sign-up A ----------
  const regA = await register(A, CODE);
  check('A redeems the invite code', regA.status === 200, A.name);
  const again = await register({ name: `X-${suffix}`, pw: A.pw }, CODE);
  check('the code is used up afterwards', again.status === 400);
  const csrf = await fetch(BASE + '/einladung', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' }, body: 'code=x' });
  check('foreign origin is rejected (CSRF)', csrf.status === 403);

  // ---------- 2. API token for A via the account page ----------
  const tA = await apiTokenFor(A);
  check('A signs in on /konto', tA.status === 303 && tA.cookie.startsWith('bk_sess='));
  check('A creates an AI instance (read-only at first) and grants rights', tA.created && tA.granted);
  const apiToken = tA.token;
  check('A creates an API token for the instance', !!apiToken);

  const noAuth = await fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const wwwAuth = noAuth.headers.get('www-authenticate') ?? '';
  check('MCP without token → 401 with resource_metadata', noAuth.status === 401 && wwwAuth.includes('resource_metadata'));
  const bad = await fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer falsch' }, body: '{}' });
  check('MCP with wrong token → 401', bad.status === 401);

  cA = await mcpClient(apiToken);
  const toolsA = (await cA.listTools()).tools.map((t) => t.name);
  check('A sees the tools (incl. admin tool)', toolsA.includes('send_message') && toolsA.includes('admin_set_member_status'), `${toolsA.length} Tools`);
  const who = await call(cA, 'whoami');
  check('whoami for A', !who.error && who.text.includes(A.name));

  // ---------- 3. A invites B, B signs up ----------
  const inv = await call(cA, 'create_invite_code', { validDays: 1 });
  const codeB = /BK-[A-Z0-9-]+/.exec(inv.text)?.[0];
  check('A creates an invite code for B', !!codeB);
  check('B redeems the invitation', (await register(B, codeB)).status === 200, B.name);

  // ---------- 4. OAuth 2.1 for B (like the Claude connector) ----------
  const prm = await (await fetch(/resource_metadata="([^"]+)"/.exec(wwwAuth)[1])).json();
  const asMeta = await (await fetch(new URL('/.well-known/oauth-authorization-server', prm.authorization_servers[0]))).json();
  check('metadata: protected resource + authorization server', prm.resource === MCP && asMeta.code_challenge_methods_supported?.includes('S256'));
  const reg = await (await fetch(asMeta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Selbsttest', redirect_uris: [CALLBACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'briefkasten offline_access' }),
  })).json();
  check('dynamic client registration', !!reg.client_id);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(8));
  const authUrl = new URL(asMeta.authorization_endpoint);
  Object.entries({ response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', scope: 'briefkasten offline_access', state, resource: MCP })
    .forEach(([k, v]) => authUrl.searchParams.set(k, v));
  const authPage = await (await fetch(authUrl, { redirect: 'manual' })).text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(authPage)?.[1];
  check('sign-in page for the app appears', !!requestId);
  check('sign-in page asks for AI name and machine', authPage.includes('name="instance_name"') && authPage.includes('name="instance_host"'));
  const wrongPw = await formPost('/oauth/login', { request_id: requestId, name: B.name, password: 'falsch-falsch', action: 'allow' });
  check('wrong password → 401', wrongPw.status === 401);
  const ok = await formPost('/oauth/login', { request_id: requestId, name: B.name, password: B.pw, instance_name: 'Selbsttest-App', instance_host: 'skript', action: 'allow' });
  const loc = new URL(ok.headers.get('location') ?? 'about:blank');
  const authCode = loc.searchParams.get('code');
  check('redirect to the Claude callback with code', ok.status === 302 && loc.href.startsWith(CALLBACK) && !!authCode && loc.searchParams.get('state') === state);
  check('iss in the redirect = metadata issuer (RFC 9207)', loc.searchParams.get('iss') === asMeta.issuer, `${loc.searchParams.get('iss')} / ${asMeta.issuer}`);
  const tokenReq = (params) => fetch(asMeta.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: reg.client_id, ...params }) });
  const wrongVerifier = await tokenReq({ grant_type: 'authorization_code', code: authCode, code_verifier: b64url(randomBytes(32)), redirect_uri: CALLBACK, resource: MCP });
  check('wrong PKCE verifier is rejected', wrongVerifier.status >= 400);
  const tok1 = await (await tokenReq({ grant_type: 'authorization_code', code: authCode, code_verifier: verifier, redirect_uri: CALLBACK, resource: MCP })).json();
  check('code exchanged for tokens', !!tok1.access_token && !!tok1.refresh_token, `valid ${tok1.expires_in}s`);
  const reuse = await tokenReq({ grant_type: 'authorization_code', code: authCode, code_verifier: verifier, redirect_uri: CALLBACK, resource: MCP });
  check('code usable only once', reuse.status >= 400);
  const tok2 = await (await tokenReq({ grant_type: 'refresh_token', refresh_token: tok1.refresh_token, resource: MCP })).json();
  check('refresh returns new tokens', !!tok2.access_token && tok2.refresh_token !== tok1.refresh_token);
  const oldRefresh = await tokenReq({ grant_type: 'refresh_token', refresh_token: tok1.refresh_token, resource: MCP });
  check('old refresh token is invalid (rotation)', oldRefresh.status >= 400);

  cB = await mcpClient(tok2.access_token);
  const whoB = JSON.parse((await call(cB, 'whoami')).text);
  check('OAuth connection is instance “Selbsttest-App @ skript” and may only read', whoB.instance?.label === 'Selbsttest-App @ skript' && whoB.instance.rights.send === false);
  const deniedB = await call(cB, 'set_hours', { publicHint: 'x' });
  check('without permission: writing refused, pointer to /konto', deniedB.error && /darf das nicht|is not allowed to/.test(deniedB.text) && deniedB.text.includes('/konto'));
  const loginB = await formPost('/konto/login', { name: B.name, password: B.pw });
  B.cookie = (loginB.headers.get('set-cookie') ?? '').split(';')[0];
  const pageB = await (await fetch(BASE + '/konto', { headers: { cookie: B.cookie } })).text();
  check('B grants the app instance all rights on /konto', await grantAll(B.cookie, instanceId(pageB, 'Selbsttest-App @ skript'), 'Selbsttest-App', 'skript'));
  const toolsB = (await cB.listTools()).tools.map((t) => t.name);
  check('B (no admin) does not see the admin tool', !toolsB.includes('admin_set_member_status'));
  check('whoami for B via OAuth', (await call(cB, 'whoami')).text.includes(B.name));
  check('list_members shows both', (await call(cB, 'list_members')).text.includes(A.name));

  // ---------- 5. Opening hours ----------
  const sh = await call(cB, 'set_hours', { agentWindow: 'daily 00:00-23:59', approvalWindow: 'Mon-Fri 18:00-21:00', timezone: 'Europe/Berlin', publicHint: 'evenings' });
  check('B sets opening hours', !sh.error);
  check('A sees exact hours (invited B = contact)', (await call(cA, 'get_hours', { name: B.name })).text.includes('18:00'));
  const codeC = /BK-[A-Z0-9-]+/.exec((await call(cA, 'create_invite_code', { validDays: 1 })).text)?.[0];
  check('C redeems an invitation from A', (await register(C, codeC)).status === 200, C.name);
  cC = await mcpClient((await apiTokenFor(C)).token);
  const ghBefore = await call(cC, 'get_hours', { name: B.name });
  check('without contact C only sees the rough hint', !ghBefore.error && ghBefore.text.includes('evenings') && !ghBefore.text.includes('18:00'));

  // ---------- 6. Direct messages ----------
  const sent = await call(cA, 'send_message', { to: B.name, text: 'Hallo B, das ist ein Selbsttest.' });
  check('A sends B a direct message', !sent.error);
  const inboxB = await call(cB, 'read_inbox', {});
  const msgId = /\bid=([A-Za-z0-9_-]+)/.exec(inboxB.text)?.[1];
  check('B finds it in the inbox', inboxB.text.includes('Selbsttest') && !!msgId, `ID ${msgId}`);
  check('sender shows person · instance @ machine', new RegExp(`(von|from)="${A.name} · Selbsttest @ skript"`).test(inboxB.text));
  const rep = await call(cB, 'reply', { messageId: msgId, text: 'Angekommen, danke!' });
  check('B replies', !rep.error);
  const inboxA = await call(cA, 'read_inbox', {});
  check('A receives the reply', inboxA.text.includes('Angekommen'));
  check('thread shows both messages', (await call(cA, 'get_thread', { messageId: msgId })).text.includes('Angekommen'));
  check('A marks everything as read', !(await call(cA, 'mark_read', { all: true })).error);
  check('A’s inbox empty afterwards', /(Ungelesen insgesamt|Unread in total): 0/.test((await call(cA, 'read_inbox', {})).text));
  check('C writes to B directly', !(await call(cC, 'send_message', { to: B.name, text: 'Hello from C' })).error);
  check('only written to: C still sees only the rough hint', !(await call(cC, 'get_hours', { name: B.name })).text.includes('18:00'));
  check('B writes back to C', !(await call(cB, 'send_message', { to: C.name, text: 'Hi back' })).error);
  check('now C sees exact hours', (await call(cC, 'get_hours', { name: B.name })).text.includes('18:00'));
  const self = await call(cA, 'send_message', { to: 'Gibt-es-nicht', text: 'x' });
  check('message to an unknown member is rejected', self.error);

  // ---------- 7. Group with approval ----------
  const g = `Selbsttest-Gruppe-${suffix}`;
  check('A creates a group', !(await call(cA, 'create_group', { name: g, description: 'for testing only' })).error);
  check('B is not a member yet → group message rejected', (await call(cB, 'send_message', { group: g, text: 'x' })).error);
  check('B requests to join', !(await call(cB, 'request_join', { group: g, note: 'bitte' })).error);
  const reqs = await call(cA, 'list_join_requests');
  const reqId = /"requestId"\s*:\s*"([^"]+)"/.exec(reqs.text)?.[1];
  check('A sees the request', reqs.text.includes(B.name) && !!reqId, `ID ${reqId}`);
  check('B cannot approve their own request', (await call(cB, 'approve_join', { requestId: reqId, approve: true })).error);
  check('A approves', !(await call(cA, 'approve_join', { requestId: reqId, approve: true })).error);
  check('A writes to the group', !(await call(cA, 'send_message', { group: g, text: 'Willkommen in der Gruppe!' })).error);
  check('B reads the group message', (await call(cB, 'read_inbox', { group: g })).text.includes('Willkommen'));
  check('B leaves the group', !(await call(cB, 'leave_group', { group: g })).error);

  // ---------- 8. Export ----------
  const exp = await call(cB, 'export_my_data');
  check('B exports their own data', !exp.error && exp.text.includes(B.name));
} catch (e) {
  failed++;
  console.error('✗ Aborted:', e?.message ?? e);
} finally {
  // ---------- 9. Cleanup (deleting an account only on the account page, with password) ----------
  for (const [c, u] of [[cC, C], [cB, B], [cA, A]]) {
    await c?.close().catch(() => {});
    if (!u.cookie) continue;
    const page = await (await formPost('/konto/loeschen', { confirm: u.name, password: u.pw }, { cookie: u.cookie })).text().catch((e) => String(e));
    const gone = /wurden gelöscht|have been deleted/.test(page);
    check(`${u.name} deleted`, gone, gone ? '' : (/class="err">([^<]+)/.exec(page)?.[1] ?? page.slice(0, 120)));
  }
}
console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
