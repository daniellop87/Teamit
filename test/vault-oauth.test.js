// Inicio de sesión OAuth (Microsoft 365 / Entra ID primero) en el vault: código de dispositivo, renovación antes de que
// caduque, lo que recibe un agente (solo el token de acceso), el aviso en la Bandeja cuando hay que volver a entrar y que
// nada secreto acabe en los registros. Microsoft nunca se llama de verdad: todo va contra un fetch simulado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createVault, FOREVER, accountFromIdToken } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { describe as describeSecret, suggest, shortReason } from '../src/vault/catalog.js';
import { buildInbox } from '../src/inbox.js';
import { describedRequests } from '../src/vault_view.js';

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const CLIENT_ID = '11111111-2222-3333-4444-555555555555';
const DEVICE_CODE = 'device-code-muy-secreto-0001';
const REFRESH_1 = 'refresh-token-secreto-primero-0001';
const REFRESH_2 = 'refresh-token-secreto-segundo-0002';
const ACCESS = (n) => `access-token-secreto-${n}-eyJ0eXAi`;
const TOKEN_URL = 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token';
const DEVICE_URL = 'https://login.microsoftonline.com/organizations/oauth2/v2.0/devicecode';
const jwt = (claims) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'firma'].join('.');
const ID_TOKEN = jwt({ preferred_username: 'ana@contoso.com', name: 'Ana Ruiz', tid: 'tid-contoso' });
const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

/** Un «Microsoft» simulado: respuestas en cola para el código de dispositivo y para la renovación. */
function fakeMicrosoft() {
  const calls = [];
  const queue = { device: [], refresh: [] };
  let n = 0;
  const fetch = async (url, init = {}) => {
    const body = Object.fromEntries(new URLSearchParams(String(init.body ?? '')));
    calls.push({ url, body, headers: init.headers ?? {} });
    if (url === DEVICE_URL) return reply(200, { device_code: DEVICE_CODE, user_code: 'ABCD-EFGH', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5, message: 'texto' });
    if (url === TOKEN_URL && body.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') return queue.device.shift() ?? reply(400, { error: 'authorization_pending' });
    if (url === TOKEN_URL && body.grant_type === 'refresh_token') {
      const next = queue.refresh.shift();
      if (next) return next;
      n += 1;
      return reply(200, { token_type: 'Bearer', access_token: ACCESS(`r${n}`), expires_in: 3600, refresh_token: REFRESH_2, id_token: ID_TOKEN });
    }
    if (url.startsWith('https://graph.microsoft.com/')) return reply(200, { displayName: 'Ana', userPrincipalName: 'ana@contoso.com' });
    throw new Error('llamada inesperada a ' + url);
  };
  return { fetch, calls, queue };
}

function setup() {
  const db = openDb(':memory:');
  migrate(db, MIGRATIONS);
  let t = 1_800_000_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const ms = fakeMicrosoft();
  const vault = createVault({ db, key: parseKey(newKey()), env: {}, now: clock.now, fetch: ms.fetch });
  return { db, vault, clock, ms };
}
const mkM365 = (vault, extra = {}) => vault.create({ name: 'm365-contoso', type: 'oauth2', scope: 'project', project_id: 'p1', description: 'Microsoft 365 de Contoso', fields: { client_id: CLIENT_ID }, params: { provider: 'microsoft' }, ...extra }, 'user:ana');
const signIn = async ({ vault, ms }, id) => {
  const d = await vault.oauthDeviceStart(id, 'user:ana');
  ms.queue.device.push(reply(200, { token_type: 'Bearer', access_token: ACCESS('d1'), expires_in: 3600, refresh_token: REFRESH_1, id_token: ID_TOKEN, scope: 'User.Read' }));
  const r = await vault.oauthDevicePoll(d.flow_id);
  assert.equal(r.status, 'ok');
  return r;
};

test('Microsoft: las direcciones salen del inquilino, los permisos por defecto incluyen offline_access y el inquilino se valida', () => {
  const { vault } = setup();
  const id = mkM365(vault);
  const s = vault.get(id);
  assert.equal(s.params.device_url, DEVICE_URL);
  assert.equal(s.params.token_url, TOKEN_URL);
  assert.equal(s.params.auth_url, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize');
  assert.equal(s.params.flow, 'device_code');
  assert.match(s.params.scopes, /^offline_access openid profile https:\/\/graph\.microsoft\.com\/\.default$/);
  assert.equal(s.oauth.status, 'pending', 'sin iniciar sesión todavía');
  assert.deepEqual(s.env.map((e) => e.env), ['M365_CONTOSO_ACCESS_TOKEN', 'M365_CONTOSO_AUTH_HEADER', 'M365_CONTOSO_TOKEN_EXPIRES_AT']);
  const t2 = vault.create({ name: 'm365-otro', type: 'oauth2', scope: 'global', fields: { client_id: CLIENT_ID }, params: { provider: 'microsoft', tenant: 'contoso.onmicrosoft.com', scopes: 'User.Read' } }, 'user:ana');
  assert.equal(vault.get(t2).params.scopes, 'offline_access User.Read', 'sin offline_access no habría refresh token');
  assert.match(vault.get(t2).params.token_url, /contoso\.onmicrosoft\.com\/oauth2\/v2\.0\/token$/);
  assert.throws(() => vault.create({ name: 'm365-malo', type: 'oauth2', scope: 'global', fields: { client_id: CLIENT_ID }, params: { provider: 'microsoft', tenant: '../evil' } }, 'user:ana'), /tenant no valido/);
  assert.throws(() => vault.create({ name: 'oauth-sin', type: 'oauth2', scope: 'global', fields: { client_id: CLIENT_ID }, params: { provider: 'generic', scopes: 'x' } }, 'user:ana'), /token_url/);
  assert.throws(() => vault.create({ name: 'oauth-http', type: 'oauth2', scope: 'global', fields: { client_id: CLIENT_ID }, params: { provider: 'generic', token_url: 'http://idp.example.com/token', device_url: 'https://idp.example.com/device', scopes: 'x' } }, 'user:ana'), /https/);
  assert.throws(() => vault.create({ name: 'm365-extra', type: 'oauth2', scope: 'global', fields: { client_id: CLIENT_ID, password: 'no-se-admite' }, params: { provider: 'microsoft' } }, 'user:ana'), /no admite el campo password/);
});

test('código de dispositivo: authorization_pending, slow_down (respeta y alarga el intervalo), y al entrar guarda el refresh token cifrado y la cuenta', async () => {
  const { db, vault, clock, ms } = setup();
  const id = mkM365(vault);
  const d = await vault.oauthDeviceStart(id, 'user:ana');
  assert.equal(d.user_code, 'ABCD-EFGH');
  assert.equal(d.verification_uri, 'https://microsoft.com/devicelogin');
  assert.equal(d.interval, 5);
  assert.ok(!JSON.stringify(d).includes(DEVICE_CODE), 'el device_code no sale del servidor');
  const start = ms.calls.find((c) => c.url === DEVICE_URL);
  assert.deepEqual(start.body, { client_id: CLIENT_ID, scope: 'offline_access openid profile https://graph.microsoft.com/.default' });

  assert.equal((await vault.oauthDevicePoll(d.flow_id)).status, 'pending', 'authorization_pending');
  const polls = () => ms.calls.filter((c) => c.body.grant_type === 'urn:ietf:params:oauth:grant-type:device_code').length;
  assert.equal(polls(), 1);
  assert.equal((await vault.oauthDevicePoll(d.flow_id)).status, 'pending');
  assert.equal(polls(), 1, 'antes del intervalo no se vuelve a preguntar a Microsoft');
  clock.advance(5000);
  ms.queue.device.push(reply(400, { error: 'slow_down' }));
  const slow = await vault.oauthDevicePoll(d.flow_id);
  assert.deepEqual([slow.status, slow.interval], ['pending', 10], 'slow_down suma 5 segundos');
  clock.advance(5000);
  await vault.oauthDevicePoll(d.flow_id);
  assert.equal(polls(), 2, 'con slow_down espera el intervalo nuevo');
  clock.advance(5000);
  ms.queue.device.push(reply(200, { token_type: 'Bearer', access_token: ACCESS('d1'), expires_in: 3600, refresh_token: REFRESH_1, id_token: ID_TOKEN }));
  const ok = await vault.oauthDevicePoll(d.flow_id);
  assert.equal(ok.status, 'ok');
  assert.deepEqual(ok.account, { username: 'ana@contoso.com', name: 'Ana Ruiz', tenant: 'tid-contoso' });
  const tokenCall = ms.calls.at(-1);
  assert.deepEqual(Object.keys(tokenCall.body).sort(), ['client_id', 'device_code', 'grant_type']);
  assert.equal(tokenCall.body.device_code, DEVICE_CODE);

  const s = vault.get(id);
  assert.equal(s.oauth.status, 'ok');
  assert.equal(s.oauth.account.username, 'ana@contoso.com');
  assert.equal(s.oauth.token_expires_at, clock.now() + 3600_000);
  assert.equal(s.version, 2, 'el refresh token es una versión nueva, cifrada');
  const raw = JSON.stringify(db.prepare('SELECT * FROM secret_versions').all()) + JSON.stringify(db.prepare('SELECT * FROM oauth_tokens').all());
  for (const v of [REFRESH_1, ACCESS('d1'), DEVICE_CODE, CLIENT_ID]) assert.ok(!raw.includes(v), `${v.slice(0, 14)} no está en claro`);
  assert.equal((await vault.oauthDevicePoll(d.flow_id)).status, 'expired', 'el flujo es de un solo uso');
});

test('código de dispositivo: expired_token, authorization_declined y caducidad local paran la espera', async () => {
  const { vault, clock, ms } = setup();
  const id = mkM365(vault);
  let d = await vault.oauthDeviceStart(id, 'user:ana');
  ms.queue.device.push(reply(400, { error: 'expired_token' }));
  assert.equal((await vault.oauthDevicePoll(d.flow_id)).status, 'expired');
  d = await vault.oauthDeviceStart(id, 'user:ana');
  ms.queue.device.push(reply(400, { error: 'authorization_declined' }));
  assert.equal((await vault.oauthDevicePoll(d.flow_id)).status, 'declined');
  d = await vault.oauthDeviceStart(id, 'user:ana');
  clock.advance(901_000);
  assert.equal((await vault.oauthDevicePoll(d.flow_id)).status, 'expired', 'pasados los 15 minutos no se pregunta más');
  d = await vault.oauthDeviceStart(id, 'user:ana');
  ms.queue.device.push(reply(400, { error: 'invalid_client', error_description: 'AADSTS7000218 con datos del inquilino' }));
  const bad = await vault.oauthDevicePoll(d.flow_id);
  assert.equal(bad.status, 'error');
  assert.match(bad.error, /invalid_client/);
  assert.ok(!bad.error.includes('AADSTS'), 'la descripción del proveedor no se copia');
  assert.equal(vault.get(id).oauth.status, 'pending');
  await assert.rejects(vault.oauthDeviceStart(vault.create({ name: 'tok', type: 'token', scope: 'global', fields: { token: 'valor-123456' } }), 'user:ana'), /código de dispositivo/);
});

test('el agente recibe un token de acceso que se renueva antes de caducar; nunca el refresh token ni el secreto de la aplicación', async () => {
  const env = setup();
  const { vault, clock, ms } = env;
  const id = mkM365(vault, { fields: { client_id: CLIENT_ID, client_secret: 'secreto-de-la-app-0001' }, agent_ids: ['m365-admin'] });
  await signIn(env, id);
  const ctx = { projectId: 'p1', agentId: 'm365-admin', mode: 'plan' };
  const r1 = await vault.forRun(ctx);
  assert.equal(r1.env.M365_CONTOSO_ACCESS_TOKEN, ACCESS('d1'), 'el token del inicio de sesión, sin pedir otro');
  assert.equal(r1.env.M365_CONTOSO_AUTH_HEADER, `Bearer ${ACCESS('d1')}`);
  assert.ok(r1.env.M365_CONTOSO_TOKEN_EXPIRES_AT);
  const all = JSON.stringify(r1.env) + JSON.stringify(r1.used);
  for (const v of [REFRESH_1, 'secreto-de-la-app-0001', CLIENT_ID]) assert.ok(!all.includes(v), 'el agente no recibe ' + v.slice(0, 12));
  assert.deepEqual(r1.used[0].hosts, ['graph.microsoft.com'], 'puede salir a Graph');
  assert.match(r1.used[0].hint, /AUTH_HEADER/);
  assert.equal(ms.calls.filter((c) => c.body.grant_type === 'refresh_token').length, 0);

  // A falta de menos de 5 minutos, se renueva antes de entregarlo.
  clock.advance(56 * 60_000);
  const r2 = await vault.forRun(ctx);
  const refresh = ms.calls.filter((c) => c.body.grant_type === 'refresh_token');
  assert.equal(refresh.length, 1);
  assert.equal(refresh[0].body.refresh_token, REFRESH_1);
  assert.equal(refresh[0].body.client_secret, 'secreto-de-la-app-0001', 'una app confidencial envía su secreto al proveedor');
  assert.equal(r2.env.M365_CONTOSO_ACCESS_TOKEN, ACCESS('r1'));
  assert.equal(vault.get(id).version, 3, 'Microsoft rotó el refresh token: se guarda el nuevo');
  await vault.forRun(ctx);
  assert.equal(ms.calls.filter((c) => c.body.grant_type === 'refresh_token').length, 1, 'mientras valga, se reutiliza');

  // Tapado en todo lo que escriba el agente.
  const out = r2.redact(`curl -H "Authorization: Bearer ${ACCESS('r1')}" y ${REFRESH_2} y ${encodeURIComponent(ACCESS('r1'))}`);
  assert.ok(!out.includes(ACCESS('r1')) && !out.includes(REFRESH_2));
  assert.match(out, /\[secreto:m365-contoso\]/);
  assert.deepEqual((await vault.forRun({ projectId: 'p1', agentId: 'otro', mode: 'plan' })).used, [], 'otro agente no la recibe');
});

test('el token se guarda cifrado y sobrevive a un reinicio; cambiar la clave maestra lo conserva', async () => {
  const env = setup();
  await signIn(env, mkM365(env.vault));
  const newK = newKey();
  env.vault.rewrap(newK);
  const v2 = createVault({ db: env.db, key: parseKey(newK), env: {}, now: env.clock.now, fetch: env.ms.fetch });
  const r = await v2.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  assert.equal(r.env.M365_CONTOSO_ACCESS_TOKEN, ACCESS('d1'), 'otro proceso lee el token guardado, sin pedir otro');
  assert.equal(env.ms.calls.filter((c) => c.body.grant_type === 'refresh_token').length, 0);
});

test('si Microsoft ya no acepta el refresh token: «hay que volver a iniciar sesión», aviso en la Bandeja solo para quien decide, y fuera al volver a entrar', async () => {
  const env = setup();
  const { vault, clock, ms } = env;
  const id = mkM365(vault);
  await signIn(env, id);
  clock.advance(58 * 60_000);
  ms.queue.refresh.push(reply(400, { error: 'invalid_grant', error_description: 'AADSTS70043: token caducado para ana@contoso.com' }));
  const r = await vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  assert.equal(r.env.M365_CONTOSO_ACCESS_TOKEN, undefined, 'sin token vigente no se entrega nada');
  assert.match(r.errors[0].error, /invalid_grant/);
  assert.equal(vault.get(id).oauth.status, 'reauth');
  assert.deepEqual(vault.health().reauth, ['m365-contoso']);
  // Un fallo de red no es «volver a entrar».
  const other = mkM365(vault, { name: 'm365-red' });
  await signIn(env, other);
  clock.advance(58 * 60_000);
  ms.queue.refresh.push({ ok: false, status: 503, text: async () => 'no json' });
  await vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' }).catch(() => {});
  assert.equal(vault.get(other).oauth.status, 'ok', 'un 503 se reintenta, no pide volver a entrar');

  const main = openDb(':memory:');
  migrate(main);
  seedDefaultTeam(main);
  const admin = { admin: true, sql: () => ({ clause: '1 = 1', args: [] }), isManager: () => true, can: () => true };
  const member = { admin: false, sql: () => ({ clause: '0 = 1', args: [] }), isManager: () => false, can: () => false };
  const box = buildInbox(main, { username: 'ana' }, admin, clock.now(), { vault });
  const card = box.items.find((i) => i.kind === 'reauth');
  assert.equal(card.title, 'Hay que volver a iniciar sesión en Microsoft 365');
  assert.equal(card.key, `reauth:${id}`);
  assert.equal(card.severity, 'normal');
  assert.equal(card.actions[0].method, 'GO');
  assert.equal(card.actions[0].path, `#/credenciales/entrar/${id}`);
  assert.ok(box.counts.waiting >= 1 && box.counts.credentials >= 1);
  assert.equal(buildInbox(main, { username: 'bea' }, member, clock.now(), { vault }).items.some((i) => i.kind === 'reauth'), false, 'un miembro no decide sobre el vault');
  for (const i of box.items) assert.ok(!JSON.stringify(i).includes('AADSTS'), 'el texto del proveedor no llega a la Bandeja');

  await signIn(env, id);
  assert.equal(vault.get(id).oauth.status, 'ok');
  assert.equal(buildInbox(main, { username: 'ana' }, admin, clock.now(), { vault }).items.some((i) => i.key === `reauth:${id}`), false, 'al volver a entrar, la tarjeta se va');
});

test('renovación en segundo plano: solo las que se usan y antes de que caduquen', async () => {
  const env = setup();
  const { vault, clock, ms } = env;
  const id = mkM365(vault);
  await signIn(env, id);
  assert.deepEqual(await vault.refreshDue(), { refreshed: 0, failed: 0 }, 'quedan 60 minutos');
  clock.advance(52 * 60_000);
  assert.deepEqual(await vault.refreshDue(), { refreshed: 1, failed: 0 });
  assert.equal(vault.get(id).oauth.token_expires_at, clock.now() + 3600_000);
  clock.advance(3 * 86_400_000);
  const before = ms.calls.length;
  assert.deepEqual(await vault.refreshDue(), { refreshed: 0, failed: 0 }, 'una que nadie usa desde hace días no se renueva sola');
  assert.equal(ms.calls.length, before);
});

test('en los registros no hay ningún secreto: ni tokens, ni refresh tokens, ni device_code, ni el texto del proveedor', async () => {
  const env = setup();
  const { db, vault, clock, ms } = env;
  const id = mkM365(vault, { fields: { client_id: CLIENT_ID, client_secret: 'secreto-de-la-app-0001' } });
  const d = await vault.oauthDeviceStart(id, 'user:ana');
  ms.queue.device.push(reply(400, { error: 'slow_down' }));
  await vault.oauthDevicePoll(d.flow_id);
  await signIn(env, id);
  await vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  clock.advance(58 * 60_000);
  ms.queue.refresh.push(reply(400, { error: 'invalid_grant', error_description: 'AADSTS70043 ana@contoso.com' }));
  await vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  await vault.test(id, 'user:ana');
  const audit = JSON.stringify(db.prepare('SELECT * FROM vault_audit').all());
  for (const v of [REFRESH_1, REFRESH_2, ACCESS('d1'), ACCESS('r1'), DEVICE_CODE, 'secreto-de-la-app-0001', 'AADSTS', ID_TOKEN]) assert.ok(!audit.includes(v), `el registro no lleva ${v.slice(0, 16)}`);
  assert.ok(vault.auditLog({ action: 'oauth_authorized' }).length >= 1);
  assert.ok(vault.auditLog({ action: 'token_error' }).length >= 1);
  assert.equal(JSON.stringify(vault.list()).includes(ACCESS('d1')), false);
});

test('conceder con duración: 1 hora, hoy, 7 días o siempre; una concesión vale aunque la credencial sea de otro proyecto', () => {
  const { vault, clock } = setup();
  const id = vault.create({ name: 'solo-p1', type: 'token', scope: 'project', project_id: 'p1', fields: { token: 'valor-del-token-p1' } }, 'user:ana');
  assert.deepEqual(vault.resolveForRun({ projectId: 'p2', agentId: 'redes', mode: 'plan' }).used, []);
  const q = vault.createRequest({ agent_id: 'redes', project_id: 'p2', secret: 'solo-p1', reason: 'Revisar algo' });
  vault.decideRequest(q, 'approve', { actor: 'user:ana', duration: '1h' });
  assert.deepEqual(vault.resolveForRun({ projectId: 'p2', agentId: 'redes', mode: 'plan' }).used.map((u) => u.name), ['solo-p1'], 'la concesión vale en p2');
  assert.deepEqual(vault.resolveForRun({ projectId: 'p2', agentId: 'docs', mode: 'plan' }).used, [], 'solo para ese agente');
  clock.advance(3_600_001);
  assert.deepEqual(vault.resolveForRun({ projectId: 'p2', agentId: 'redes', mode: 'plan' }).used, [], 'una hora y se acaba');
  const t = clock.now();
  assert.equal(vault.grantUntil({ duration: '7d' }), t + 7 * 86_400_000);
  assert.equal(vault.grantUntil({ duration: 'always' }), FOREVER);
  const today = vault.grantUntil({ duration: 'today' });
  assert.ok(today >= t + 3_600_000 && new Date(today).getDate() === new Date(t + (today - t > 3_600_000 ? 0 : 3_600_000)).getDate());
  assert.throws(() => vault.grantUntil({ duration: 'mañana' }), /duration/);
  const q2 = vault.createRequest({ agent_id: 'redes', project_id: 'p2', secret: 'solo-p1', reason: 'otra vez' });
  vault.decideRequest(q2, 'approve', { actor: 'user:ana', duration: 'always' });
  assert.equal(vault.grants().find((g) => g.request_id === q2).forever, true);
  clock.advance(400 * 86_400_000);
  vault.sweep();
  assert.deepEqual(vault.resolveForRun({ projectId: 'p2', agentId: 'redes', mode: 'plan' }).used.map((u) => u.name), ['solo-p1'], 'siempre es siempre (hasta que se retira)');
  void id;
});

test('nombres para personas y sugerencias: «Microsoft 365 Partner» lleva a la credencial de Microsoft', () => {
  const connectors = [{ id: 'c-gestion', name: 'Gestión BandIT' }, { id: 'c-plenit', name: 'Plenit' }];
  const list = [
    { id: '1', name: 'elevenlabs', type: 'service_key', params: { service: 'elevenlabs' }, env: [] },
    { id: '2', name: 'mcp-gestion-bandit-cf-access-client-secret', type: 'generic', connector_id: 'c-gestion', env: [{ env: 'CF_ACCESS_CLIENT_SECRET' }], params: {} },
    { id: '3', name: 'mcp-gestion-bandit-api-key', type: 'generic', connector_id: 'c-gestion', env: [{ env: 'GESTION_API_KEY' }], params: {} },
    { id: '4', name: 'mcp-plenit-plenit-session', type: 'generic', connector_id: 'c-plenit', env: [{ env: 'PLENIT_SESSION' }], params: {} },
    { id: '5', name: 'm365-bandit', type: 'oauth2', params: { provider: 'microsoft' }, env: [] },
  ];
  const label = (i) => describeSecret(list[i], { connectors }).label;
  assert.equal(label(0), 'ElevenLabs');
  assert.equal(label(1), 'Gestión BandIT · Cloudflare Access (secreto)');
  assert.equal(label(2), 'Gestión BandIT · API key');
  assert.equal(label(3), 'Plenit · sesión');
  assert.equal(label(4), 'Microsoft 365 · inicio de sesión (OAuth)');
  const s = suggest({ wanted: 'Login Partner Center / Microsoft 365 Partner (GDAP) de BandIT', reason: 'Revisar las relaciones GDAP' }, list, { connectors });
  assert.equal(s[0].id, '5');
  assert.ok(s[0].score >= 6);
  assert.ok(!s.some((x) => x.id === '1'), 'las de uso interno nunca se ofrecen a un agente');
  assert.equal(shortReason('necesito revisar las relaciones GDAP de los clientes. Además, no existe ninguna credencial con ese nombre'), 'Necesito revisar las relaciones GDAP de los clientes.');
  assert.deepEqual(accountFromIdToken(jwt({ upn: 'x@y.com' })), { username: 'x@y.com' });
  assert.equal(accountFromIdToken('basura'), null);
});

test('las peticiones llegan a la Bandeja como decisión, con quién, qué, por qué y para qué tarea; al decidir se van', () => {
  const { vault } = setup();
  const main = openDb(':memory:');
  migrate(main);
  seedDefaultTeam(main);
  const agent = main.prepare('SELECT id, name FROM agents LIMIT 1').get();
  main.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Contoso', 1)").run();
  const m365 = mkM365(vault);
  const q = vault.createRequest({ agent_id: agent.id, project_id: 'p1', secret: 'Login Partner Center / Microsoft 365 Partner (GDAP)', reason: 'Necesito revisar las relaciones GDAP de los clientes en Partner Center. Sin acceso no puedo seguir.' });
  const admin = { admin: true, sql: () => ({ clause: '1 = 1', args: [] }), isManager: () => true, can: () => true };
  const member = { admin: false, sql: () => ({ clause: '0 = 1', args: [] }), isManager: () => true, can: () => true };
  const box = buildInbox(main, { username: 'ana' }, admin, Date.now(), { vault });
  const card = box.items.find((i) => i.key === `access:${q}`);
  assert.ok(card, 'la petición está en la Bandeja');
  assert.equal(card.kind, 'access');
  assert.equal(card.severity, 'normal', '«Atención»: levanta la mano igual que una aprobación');
  assert.equal(card.who.name, agent.name);
  assert.equal(card.tldr, 'Necesito revisar las relaciones GDAP de los clientes en Partner Center.');
  assert.deepEqual(card.suggestion, { id: m365, label: 'Microsoft 365 · inicio de sesión (OAuth)', suggested: true });
  assert.ok(card.facts.some((f) => f.label === 'Proyecto' && f.value === 'Contoso'));
  const grant = card.actions.find((a) => a.id === 'grant');
  assert.deepEqual(grant.choices.map((c) => c.id), ['1h', 'today', '7d', 'always']);
  assert.equal(grant.choices[3].body.secret_id, m365);
  assert.ok(card.actions.some((a) => a.id === 'create' && a.method === 'GO' && a.path === `#/credenciales/peticion/${q}/crear`), '«Crear credencial» cuando no existe');
  assert.ok(card.actions.some((a) => a.id === 'reject'));
  assert.equal(box.counts.credentials, 1);
  assert.ok(box.counts.waiting >= 1);
  assert.equal(buildInbox(main, { username: 'bea' }, member, Date.now(), { vault }).items.some((i) => i.kind === 'access'), false, 'solo los administradores deciden sobre el vault');
  const described = describedRequests(main, vault)[0];
  assert.equal(described.project.name, 'Contoso');
  vault.decideRequest(q, 'approve', { actor: 'user:ana', ...grant.choices[1].body });
  assert.equal(buildInbox(main, { username: 'ana' }, admin, Date.now(), { vault }).items.some((i) => i.kind === 'access'), false, 'concedida, desaparece');
  const q2 = vault.createRequest({ agent_id: agent.id, project_id: 'p1', secret: 'algo raro', reason: '' });
  const c2 = buildInbox(main, { username: 'ana' }, admin, Date.now(), { vault }).items.find((i) => i.key === `access:${q2}`);
  assert.equal(c2.actions[0].id, 'create', 'sin nada que encaje, lo primero es crearla');
  assert.ok(!c2.actions.some((a) => a.id === 'grant'));
  vault.decideRequest(q2, 'reject', { actor: 'user:ana' });
  assert.equal(buildInbox(main, { username: 'ana' }, admin, Date.now(), { vault }).items.some((i) => i.kind === 'access'), false, 'rechazada, desaparece');
});
