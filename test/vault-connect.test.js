// «Conectar Microsoft 365» con un clic: Teamit entra con un código de dispositivo (aplicación de Microsoft), crea su propia
// aplicación en Entra ID con los permisos elegidos, da el consentimiento de administrador, guarda la credencial cifrada,
// inicia sesión con la aplicación nueva, crea el conector y concede la credencial al agente que la pidió.
// Microsoft nunca se llama de verdad: login.microsoftonline.com y Graph son un fetch simulado.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createConnectFlows } from '../src/vault_connect.js';
import { availableConnectors } from '../src/connectors.js';
import { connectScopes, connectProvider, GRAPH_APP_ID } from '../src/vault/catalog.js';
import { loopbackOverride } from '../src/vault/access.js';
import { createApp } from '../src/server.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const LOGIN = 'https://login.microsoftonline.com';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const BOOT_CLIENT = '14d82eec-204b-4c2f-b7e8-296a70dab67e';
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const APP_ID = '99999999-8888-7777-6666-555555555555';
const BOOT_TOKEN = 'token-de-preparacion-secreto-eyJboot0001';
const BOOT_REFRESH = 'refresh-de-preparacion-que-no-se-guarda-0001';
const BOOT_DEVICE = 'device-code-de-preparacion-secreto-0001';
const APP_DEVICE = 'device-code-de-la-app-secreto-0002';
const APP_REFRESH = 'refresh-token-de-la-app-teamit-0003';
const jwt = (claims) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'firma'].join('.');
const ID_TOKEN = jwt({ preferred_username: 'admin@contoso.com', name: 'Admin Contoso', tid: TENANT });
const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const ALL_SCOPES = [...new Set(connectProvider('microsoft').presets.flatMap((p) => [...p.read, ...p.write]).concat(['openid', 'profile', 'offline_access', 'User.Read']))];

/** Un Microsoft simulado: inicio de sesión (códigos de dispositivo y tokens) y la parte de Graph que usa Teamit. */
function fakeMicrosoft() {
  const calls = [];
  const st = { apps: [], sps: [], grants: [], n: 0 };
  const mode = { boot: [], app: [], grantDenied: false, appNotYet: 0, spReplica: 0, graphFail: null, graphScopes: 'key' };
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const isForm = String(init.headers?.['content-type'] ?? '').includes('urlencoded');
    const body = isForm ? Object.fromEntries(new URLSearchParams(String(init.body ?? ''))) : init.body ? JSON.parse(init.body) : null;
    calls.push({ method, url, body, auth: init.headers?.authorization ?? null });
    if (url.startsWith(LOGIN) && url.endsWith('/oauth2/v2.0/devicecode')) {
      if (body.client_id === BOOT_CLIENT) return reply(200, { device_code: BOOT_DEVICE, user_code: 'BOOT-1234', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 });
      if (body.client_id === APP_ID) {
        if (mode.appNotYet > 0) { mode.appNotYet -= 1; return reply(400, { error: 'unauthorized_client', error_description: 'AADSTS700016: Application not found in the directory' }); }
        return reply(200, { device_code: APP_DEVICE, user_code: 'APPS-5678', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 });
      }
      return reply(400, { error: 'invalid_client' });
    }
    if (url.startsWith(LOGIN) && url.endsWith('/oauth2/v2.0/token')) {
      if (body.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
        if (body.device_code === BOOT_DEVICE) return mode.boot.shift() ?? reply(400, { error: 'authorization_pending' });
        if (body.device_code === APP_DEVICE) return mode.app.shift() ?? reply(400, { error: 'authorization_pending' });
      }
      if (body.grant_type === 'refresh_token' && body.client_id === APP_ID) return reply(200, { access_token: `token-app-renovado-${++st.n}`, expires_in: 3600, refresh_token: APP_REFRESH, id_token: ID_TOKEN });
      return reply(400, { error: 'invalid_grant' });
    }
    if (url.startsWith(GRAPH)) {
      assert.equal(init.headers.authorization, `Bearer ${BOOT_TOKEN}`, 'Graph solo se llama con el token de preparación');
      const path = decodeURIComponent(url.slice(GRAPH.length));
      if (mode.graphFail && path.startsWith(mode.graphFail.path) && method === mode.graphFail.method) return reply(mode.graphFail.status, { error: { code: mode.graphFail.code, message: mode.graphFail.message } });
      if (path.startsWith('/organization')) return reply(200, { value: [{ id: TENANT, displayName: 'Contoso Ibérica' }] });
      // graphScopes: 'key' (la lista llega por la clave alternativa), 'filter' (solo con $filter sin $select) o 'none' (nunca llega).
      const graphSp = (withScopes) => ({ id: 'graph-sp-id', appId: GRAPH_APP_ID, ...(withScopes ? { oauth2PermissionScopes: ALL_SCOPES.map((v) => ({ id: `id-${v}`, value: v })) } : {}) });
      if (path.startsWith(`/servicePrincipals(appId='${GRAPH_APP_ID}')`)) {
        // 'huge': como la Graph de verdad, cientos de permisos con sus descripciones (bastante más de medio megabyte).
        if (mode.graphScopes === 'huge') {
          const filler = Array.from({ length: 1500 }, (_, n) => ({ id: `id-extra-${n}`, value: `Extra${n}.Read.All`, adminConsentDescription: 'x'.repeat(400), userConsentDescription: 'y'.repeat(400) }));
          return reply(200, { id: 'graph-sp-id', appId: GRAPH_APP_ID, oauth2PermissionScopes: [...filler, ...ALL_SCOPES.map((v) => ({ id: `id-${v}`, value: v }))] });
        }
        return reply(200, graphSp(mode.graphScopes === 'key'));
      }
      if (path.startsWith(`/servicePrincipals?$filter=appId eq '${GRAPH_APP_ID}'`)) return reply(200, { value: [graphSp(mode.graphScopes === 'filter' && !path.includes('$select'))] });
      if (path.startsWith('/applications') && method === 'GET') {
        const tag = /tags\/any\(t:t eq '([^']+)'\)/.exec(path)?.[1];
        const name = /displayName eq '((?:[^']|'')*)'/.exec(path)?.[1]?.replace(/''/g, "'");
        return reply(200, { value: st.apps.filter((a) => (tag ? (a.tags ?? []).includes(tag) : a.displayName === name)) });
      }
      if (path === '/applications' && method === 'POST') { const a = { id: 'app-object-1', appId: APP_ID, ...body }; st.apps.push(a); return reply(201, a); }
      if (path.startsWith('/applications/') && method === 'PATCH') { const a = st.apps.find((x) => x.id === path.split('/')[2]); Object.assign(a, body); return reply(204, {}); }
      if (path.startsWith('/servicePrincipals?') && method === 'GET') { const id = /appId eq '([^']+)'/.exec(path)[1]; return reply(200, { value: st.sps.filter((s) => s.appId === id) }); }
      if (path === '/servicePrincipals' && method === 'POST') {
        if (mode.spReplica > 0) { mode.spReplica -= 1; return reply(400, { error: { code: 'Request_BadRequest', message: 'The appId of the service principal does not reference a valid application object.' } }); }
        const s = { id: `sp-${body.appId}`, appId: body.appId }; st.sps.push(s); return reply(201, s);
      }
      if (path.startsWith('/oauth2PermissionGrants?') && method === 'GET') { const cid = /clientId eq '([^']+)'/.exec(path)[1]; return reply(200, { value: st.grants.filter((g) => g.clientId === cid) }); }
      if (path === '/oauth2PermissionGrants' && method === 'POST') {
        if (mode.grantDenied) return reply(403, { error: { code: 'Authorization_RequestDenied', message: 'Insufficient privileges to complete the operation.' } });
        const g = { id: `grant-${st.grants.length + 1}`, ...body }; st.grants.push(g); return reply(201, g);
      }
      if (path.startsWith('/oauth2PermissionGrants/') && method === 'PATCH') { const g = st.grants.find((x) => x.id === path.split('/')[2]); Object.assign(g, body); return reply(204, {}); }
    }
    throw new Error(`llamada inesperada a ${method} ${url}`);
  };
  return { fetch, calls, st, mode };
}

function setup({ ms = fakeMicrosoft() } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  let t = 1_800_000_000_000;
  const clock = { now: () => t, advance: (n) => { t += n; } };
  const vault = createVault({ db: vdb, key: parseKey(newKey()), env: { TEAMIT_VAULT_ALLOW_REVEAL: '1' }, now: clock.now, fetch: ms.fetch });
  const flows = createConnectFlows({ db, vault, fetch: ms.fetch, env: {}, now: clock.now, sleep: async () => {} });
  return { db, vdb, vault, flows, clock, ms };
}
const ok = (access, extra = {}) => reply(200, { token_type: 'Bearer', access_token: access, expires_in: 3600, id_token: ID_TOKEN, ...extra });
const dump = (d) => d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(({ name }) => JSON.stringify(d.prepare(`SELECT * FROM ${name}`).all())).join('\n');
const ADMIN = 'user:root';

/** Inicia sesión con el código de preparación: devuelve el estado justo después (ya ha creado la aplicación). */
async function bootstrap(ctx, options = { presets: ['directory', 'mail'] }) {
  const v = await ctx.flows.start('microsoft', options, ADMIN);
  ctx.clock.advance(5000);
  ctx.ms.mode.boot.push(ok(BOOT_TOKEN, { refresh_token: BOOT_REFRESH }));
  return { start: v, after: await ctx.flows.poll(v.id, ADMIN) };
}
async function appSignIn(ctx, id) {
  ctx.clock.advance(5000);
  ctx.ms.mode.app.push(ok('token-de-acceso-de-la-app-0001', { refresh_token: APP_REFRESH }));
  return ctx.flows.poll(id, ADMIN);
}

test('camino feliz: código, aplicación con permisos de Graph resueltos, consentimiento, credencial cifrada, conector y concesión al agente', async () => {
  const ctx = setup();
  const { flows, vault, db, vdb, ms, clock } = ctx;
  const reqId = vault.createRequest({ agent_id: 'it-manager', project_id: 'general', secret: 'Microsoft 365 (Graph) de Contoso', reason: 'Listar usuarios sin licencia' });

  const v = await flows.start('microsoft', { presets: ['directory', 'mail'], request_id: reqId, duration: '7d' }, ADMIN);
  assert.equal(v.status, 'waiting');
  assert.equal(v.step, 'signin');
  assert.equal(v.code.user_code, 'BOOT-1234');
  assert.equal(v.code.verification_uri, 'https://microsoft.com/devicelogin');
  assert.equal(v.code_for, 'bootstrap');
  assert.deepEqual(v.steps.map((s) => s.label), ['Inicia sesión', 'Creando la aplicación', 'Dando permisos', 'Conectando', 'Listo']);
  assert.ok(!JSON.stringify(v).includes(BOOT_DEVICE), 'el device_code no sale del servidor');
  const devCall = ms.calls.find((c) => c.url === `${LOGIN}/organizations/oauth2/v2.0/devicecode`);
  assert.equal(devCall.body.client_id, BOOT_CLIENT, 'Microsoft Graph Command Line Tools');
  assert.deepEqual(devCall.body.scope.split(' '), ['openid', 'profile', 'https://graph.microsoft.com/User.Read', 'https://graph.microsoft.com/Application.ReadWrite.All', 'https://graph.microsoft.com/DelegatedPermissionGrant.ReadWrite.All']);
  assert.ok(!devCall.body.scope.includes('offline_access'), 'no se pide refresh token para la preparación');

  assert.equal((await flows.poll(v.id, ADMIN)).status, 'waiting', 'authorization_pending');
  clock.advance(5000);
  ms.mode.boot.push(ok(BOOT_TOKEN, { refresh_token: BOOT_REFRESH }));
  const mid = await flows.poll(v.id, ADMIN);
  assert.equal(mid.step, 'connect');
  assert.equal(mid.status, 'waiting');
  assert.equal(mid.code.user_code, 'APPS-5678', 'segundo código: ya con la aplicación de Teamit');
  assert.equal(mid.code_for, 'app');
  assert.equal(mid.org, 'Contoso Ibérica');
  assert.deepEqual(mid.account, { username: 'admin@contoso.com', name: 'Admin Contoso', tenant: TENANT });
  assert.deepEqual(mid.steps.map((s) => s.state), ['done', 'done', 'done', 'active', 'todo']);
  assert.equal(flows._secretsInMemory(), 0, 'el token de preparación se tira en cuanto se han dado los permisos');

  // Lo que se ha pedido a Graph
  const created = ms.calls.find((c) => c.method === 'POST' && c.url === `${GRAPH}/applications`).body;
  assert.equal(created.displayName, 'Teamit – Contoso Ibérica');
  assert.equal(created.isFallbackPublicClient, true);
  assert.equal(created.signInAudience, 'AzureADMyOrg');
  assert.deepEqual(created.tags, ['teamit']);
  const want = connectScopes(connectProvider('microsoft'), ['directory', 'mail'], false);
  assert.deepEqual(want, ['openid', 'profile', 'offline_access', 'User.Read', 'User.Read.All', 'Group.Read.All', 'Mail.Read']);
  assert.deepEqual(created.requiredResourceAccess, [{ resourceAppId: GRAPH_APP_ID, resourceAccess: want.map((s) => ({ id: `id-${s}`, type: 'Scope' })) }], 'ids sacados de oauth2PermissionScopes de Graph');
  assert.ok(ms.calls.some((c) => c.method === 'POST' && c.url === `${GRAPH}/servicePrincipals` && c.body.appId === APP_ID));
  assert.deepEqual(ms.st.grants, [{ id: 'grant-1', clientId: `sp-${APP_ID}`, consentType: 'AllPrincipals', resourceId: 'graph-sp-id', scope: want.join(' ') }]);

  const done = await appSignIn(ctx, v.id);
  assert.equal(done.status, 'done');
  assert.equal(done.step, 'done');
  assert.ok(done.steps.every((s) => s.state === 'done'));
  assert.equal(done.connector.name, 'Microsoft 365 (Graph)');
  assert.deepEqual(done.granted, { request_id: reqId, agent_id: 'it-manager', duration: '7d' });

  // El conector: compartido, activo, sin secretos y con lo que necesita un agente para usarlo
  const conn = db.prepare('SELECT * FROM connectors WHERE id = ?').get(done.connector.id);
  assert.equal(conn.type, 'microsoft_graph');
  assert.equal(conn.scope, 'shared');
  assert.equal(conn.enabled, 1);
  const cfg = JSON.parse(conn.config);
  assert.equal(cfg.app_id, APP_ID);
  assert.equal(cfg.api, 'https://graph.microsoft.com/v1.0');
  assert.deepEqual(cfg.permissions, ['Leer usuarios y grupos', 'Correo']);
  assert.ok(availableConnectors(db, 'general').some((c) => c.id === conn.id), 'lo ven todos los proyectos');

  // La credencial: inicio de sesión de Microsoft ligado al conector, con el refresh token cifrado
  const s = vault.get(done.credential.id);
  assert.equal(s.name, 'microsoft-365-contoso-iberica');
  assert.equal(s.type, 'oauth2');
  assert.equal(s.connector_id, conn.id);
  assert.equal(s.level, 'read');
  assert.equal(s.params.tenant, TENANT);
  assert.equal(s.oauth.status, 'ok');
  assert.equal(s.oauth.account.username, 'admin@contoso.com');
  const fields = vault.reveal(s.id, ADMIN, 'comprobar en la prueba');
  assert.deepEqual(fields, { client_id: APP_ID, refresh_token: APP_REFRESH });
  const vaultRaw = dump(vdb);
  assert.ok(!vaultRaw.includes(APP_REFRESH), 'el refresh token va cifrado');
  assert.ok(!vaultRaw.includes('token-de-acceso-de-la-app-0001'), 'el token de acceso va cifrado');

  // La petición del agente queda concedida y una ejecución recibe solo el token de acceso
  assert.equal(vault.request(reqId).status, 'approved');
  assert.ok(vault.grants().some((g) => g.secret_id === s.id && g.agent_id === 'it-manager'));
  const run = await vault.forRun({ projectId: 'general', agentId: 'otro-agente', connectorIds: availableConnectors(db, 'general').map((c) => c.id) });
  assert.match(run.env.MICROSOFT_365_CONTOSO_IBERICA_AUTH_HEADER, /^Bearer /);
  run.cleanup?.();

  // Nada de la preparación queda en ninguna parte
  const everything = vaultRaw + dump(db) + JSON.stringify(done);
  for (const x of [BOOT_TOKEN, BOOT_REFRESH, BOOT_DEVICE, APP_DEVICE]) assert.ok(!everything.includes(x), `no se guarda ${x.slice(0, 20)}`);
  assert.ok(!JSON.stringify(Object.values(fields)).includes(BOOT_TOKEN));
  assert.equal(flows._secretsInMemory(), 0);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE type = 'vault_connect_done'").get());
});

test('reutiliza la aplicación de Teamit que ya existe (por etiqueta): la pone al día sin quitar nada y suma permisos al consentimiento', async () => {
  const ctx = setup();
  const { ms, flows, vault } = ctx;
  ms.st.apps.push({ id: 'app-object-1', appId: APP_ID, displayName: 'Teamit – Contoso Ibérica', signInAudience: 'AzureADMyOrg', tags: ['teamit'],
    requiredResourceAccess: [{ resourceAppId: 'otra-api', resourceAccess: [{ id: 'x', type: 'Scope' }] }, { resourceAppId: GRAPH_APP_ID, resourceAccess: [{ id: 'id-User.Read', type: 'Scope' }, { id: 'rol-1', type: 'Role' }] }],
    publicClient: { redirectUris: ['http://localhost'] } });
  ms.st.sps.push({ id: `sp-${APP_ID}`, appId: APP_ID });
  ms.st.grants.push({ id: 'grant-1', clientId: `sp-${APP_ID}`, consentType: 'AllPrincipals', resourceId: 'graph-sp-id', scope: 'User.Read openid' });
  ms.mode.appNotYet = 1; // Microsoft tarda en reconocerla: se reintenta solo

  const { after: mid } = await bootstrap(ctx, { presets: ['calendar'], audience: 'multi', write: true });
  assert.equal(mid.app.reused, true);
  assert.ok(!ms.calls.some((c) => c.method === 'POST' && c.url === `${GRAPH}/applications`), 'no crea otra');
  assert.ok(!ms.calls.some((c) => c.method === 'POST' && c.url === `${GRAPH}/servicePrincipals`), 'ni otra entidad de servicio');
  const app = ms.st.apps[0];
  assert.equal(app.signInAudience, 'AzureADMultipleOrgs', 'varias organizaciones (GDAP)');
  assert.equal(app.isFallbackPublicClient, true);
  assert.deepEqual(app.requiredResourceAccess[0], { resourceAppId: 'otra-api', resourceAccess: [{ id: 'x', type: 'Scope' }] }, 'lo de otras APIs se queda');
  const graphIds = app.requiredResourceAccess[1].resourceAccess.map((r) => r.id);
  assert.ok(graphIds.includes('rol-1') && graphIds.includes('id-Calendars.ReadWrite') && graphIds.includes('id-Calendars.Read'));
  assert.equal(graphIds.filter((x) => x === 'id-User.Read').length, 1, 'sin repetir');
  assert.deepEqual(app.publicClient.redirectUris, ['http://localhost', 'https://login.microsoftonline.com/common/oauth2/nativeclient']);
  assert.equal(ms.st.grants.length, 1);
  assert.match(ms.st.grants[0].scope, /^User\.Read openid profile offline_access Calendars\.Read Calendars\.ReadWrite$/);

  assert.equal(mid.step, 'connect');
  assert.equal(mid.code, null, 'todavía sin código: la aplicación se está registrando');
  assert.match(mid.message, /terminando de registrar/);
  ctx.clock.advance(8000);
  const retry = await flows.poll(mid.id, ADMIN);
  assert.equal(retry.code.user_code, 'APPS-5678');
  const done = await appSignIn(ctx, mid.id);
  assert.equal(done.status, 'done');
  const s = vault.get(done.credential.id);
  assert.equal(s.params.tenant, 'organizations', 'multiinquilino: cualquier cuenta de trabajo');
  assert.equal(s.level, 'write');

  // Otra vez: la credencial y el conector son los mismos y, como la sesión sigue valiendo, no hace falta otro código.
  const again = await bootstrap(ctx, { presets: ['calendar', 'teams'], audience: 'multi' });
  assert.equal(again.after.status, 'done', 'sin segundo código: el refresh token sigue valiendo');
  assert.equal(again.after.credential.id, s.id);
  assert.equal(again.after.credential.reused, true);
  assert.equal(again.after.connector.id, done.connector.id);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM connectors WHERE type = 'microsoft_graph'").get().n, 1);
  assert.equal(vault.list().length, 1);
});

test('si quien entra no es administrador: crea la aplicación, explica qué falta y da el enlace de consentimiento; luego se sigue', async () => {
  const ctx = setup();
  ctx.ms.mode.grantDenied = true;
  ctx.ms.mode.spReplica = 1;
  const { after: v } = await bootstrap(ctx);
  assert.equal(v.status, 'needs_admin');
  assert.equal(v.step, 'consent');
  assert.equal(v.steps.find((s) => s.id === 'consent').state, 'warn');
  assert.match(v.consent.reason, /administrador/);
  assert.match(v.consent.detail, /Insufficient privileges/);
  const u = new URL(v.consent.consent_url);
  assert.equal(u.origin + u.pathname, `${LOGIN}/${TENANT}/v2.0/adminconsent`);
  assert.equal(u.searchParams.get('client_id'), APP_ID);
  assert.equal(u.searchParams.get('redirect_uri'), 'https://login.microsoftonline.com/common/oauth2/nativeclient');
  assert.match(v.consent.entra_url, new RegExp(APP_ID));
  assert.equal(ctx.flows._secretsInMemory(), 0, 'el token de preparación se tira también aquí');
  assert.equal(ctx.vault.get(v.credential.id).oauth.status, 'pending', 'la credencial queda creada, pendiente de iniciar sesión');
  assert.equal((await ctx.flows.poll(v.id, ADMIN)).status, 'needs_admin', 'esperar no hace nada: hay que pulsar «Ya está aprobado»');

  const c = await ctx.flows.continue(v.id, ADMIN);
  assert.equal(c.step, 'connect');
  assert.equal(c.code.user_code, 'APPS-5678');
  const done = await appSignIn(ctx, v.id);
  assert.equal(done.status, 'done');
});

test('cuenta sin permiso para aprobar los permisos de la preparación (AADSTS65001): lo explica y manda a Opciones avanzadas', async () => {
  const ctx = setup();
  const v = await ctx.flows.start('microsoft', { presets: ['directory'] }, ADMIN);
  ctx.clock.advance(5000);
  ctx.ms.mode.boot.push(reply(400, { error: 'invalid_grant', error_description: 'AADSTS65001: The user or administrator has not consented to use the application.' }));
  const r = await ctx.flows.poll(v.id, ADMIN);
  assert.equal(r.status, 'error');
  assert.equal(r.error.retry, 'manual');
  assert.equal(r.error.code, 'AADSTS65001');
  assert.match(r.error.message, /administrador global.*Opciones avanzadas/);
  assert.ok(!ctx.ms.calls.some((c) => c.url.startsWith(GRAPH)), 'sin token no se toca Entra ID');
});

test('si la persona cancela o el código caduca: no se crea nada y se puede empezar otra vez; lo mismo con el código de la app', async () => {
  const ctx = setup();
  const a = await ctx.flows.start('microsoft', {}, ADMIN);
  ctx.clock.advance(5000);
  ctx.ms.mode.boot.push(reply(400, { error: 'authorization_declined' }));
  const r = await ctx.flows.poll(a.id, ADMIN);
  assert.deepEqual([r.status, r.error.code, r.error.retry], ['error', 'declined', 'restart']);
  assert.match(r.error.message, /cancel/);

  const b = await ctx.flows.start('microsoft', {}, ADMIN);
  ctx.clock.advance(901_000);
  const e = await ctx.flows.poll(b.id, ADMIN);
  assert.deepEqual([e.status, e.error.code], ['error', 'expired']);
  assert.match(e.error.message, /caducado/);
  assert.ok(!ctx.ms.calls.some((c) => c.url.startsWith(GRAPH)));
  assert.equal(ctx.vault.list().length, 0);
  assert.equal(ctx.flows._secretsInMemory(), 0);

  // Con la aplicación ya creada, si se cancela el segundo código se pide otro sin repetir nada.
  const { after: mid } = await bootstrap(ctx);
  ctx.clock.advance(5000);
  ctx.ms.mode.app.push(reply(400, { error: 'authorization_declined' }));
  const d = await ctx.flows.poll(mid.id, ADMIN);
  assert.deepEqual([d.status, d.error.retry], ['error', 'login']);
  const posts = ctx.ms.calls.filter((c) => c.method === 'POST' && c.url.startsWith(GRAPH)).length;
  const again = await ctx.flows.continue(mid.id, ADMIN);
  assert.equal(again.code.user_code, 'APPS-5678');
  assert.equal(ctx.ms.calls.filter((c) => c.method === 'POST' && c.url.startsWith(GRAPH)).length, posts, 'no vuelve a crear nada en Entra');
  assert.equal((await appSignIn(ctx, mid.id)).status, 'done');
});

test('un error de Graph se cuenta en castellano con el detalle de Microsoft, y el token de preparación se tira', async () => {
  const ctx = setup();
  ctx.ms.mode.graphFail = { method: 'POST', path: '/applications', status: 400, code: 'Request_BadRequest', message: 'Property signInAudience is invalid.' };
  const { after: v } = await bootstrap(ctx);
  assert.equal(v.status, 'error');
  assert.equal(v.step, 'app');
  assert.equal(v.steps.find((s) => s.id === 'app').state, 'error');
  assert.equal(v.error.message, 'Microsoft no ha aceptado la petición.');
  assert.equal(v.error.detail, 'Property signInAudience is invalid.');
  assert.equal(v.error.code, 'Request_BadRequest');
  assert.equal(ctx.flows._secretsInMemory(), 0);
  assert.ok(!dump(ctx.db).includes(BOOT_TOKEN) && !dump(ctx.vdb).includes(BOOT_TOKEN));
});

test('valida lo elegido, no deja continuar lo que no toca y cada conexión es de quien la empezó', async () => {
  const ctx = setup();
  await assert.rejects(ctx.flows.start('google', {}, ADMIN), /no sabe conectar/);
  await assert.rejects(ctx.flows.start('microsoft', { presets: ['nada'] }, ADMIN), /Permisos desconocidos/);
  await assert.rejects(ctx.flows.start('microsoft', { presets: [] }, ADMIN), /al menos un grupo/);
  await assert.rejects(ctx.flows.start('microsoft', { audience: 'todos' }, ADMIN), /audience/);
  await assert.rejects(ctx.flows.start('microsoft', { request_id: 'no-existe' }, ADMIN), /no existe/);
  const v = await ctx.flows.start('microsoft', {}, ADMIN);
  assert.deepEqual(v.scopes, ['openid', 'profile', 'offline_access', 'User.Read', 'User.Read.All', 'Group.Read.All'], 'por defecto: leer usuarios y grupos');
  assert.throws(() => ctx.flows.get(v.id, 'user:otro'), /ya no existe/);
  await assert.rejects(ctx.flows.continue(v.id, ADMIN), /no se puede continuar/);
  assert.deepEqual(ctx.flows.cancel(v.id, ADMIN), { cancelled: true });
  assert.throws(() => ctx.flows.get(v.id, ADMIN), /ya no existe/);
  assert.equal(ctx.flows.providers()[0].bootstrap_client, 'Microsoft Graph Command Line Tools');
});

test('el Microsoft simulado de desarrollo solo se acepta en este equipo (loopback)', () => {
  assert.equal(loopbackOverride('http://127.0.0.1:4810/'), 'http://127.0.0.1:4810');
  assert.equal(loopbackOverride('http://localhost:4810'), 'http://localhost:4810');
  assert.equal(loopbackOverride('https://evil.example.com'), null);
  assert.equal(loopbackOverride('http://10.0.0.5:80'), null);
  assert.equal(loopbackOverride(''), null);
});

// ------------------------------------------------------------------ por la API: solo administradores
let server;
after(() => { if (server) { server.worker.shutdown(100); server.closeAllConnections(); server.close(); } });

test('API: solo un administrador puede empezar «Conectar Microsoft 365»; el resto recibe 403', async () => {
  const ms = fakeMicrosoft();
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  const vault = createVault({ db: vdb, key: parseKey(newKey()), env: {}, fetch: ms.fetch });
  await createUser(db, { username: 'root', password: 'contrasena-larga-1', role: 'admin' });
  await createUser(db, { username: 'bea', password: 'contrasena-larga-1', role: 'member' });
  server = createApp({ db, vault, fetch: ms.fetch, runtime: async () => 'ok', connectOptions: { sleep: async () => {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (u) => {
    let cookie = '';
    const call = async (method, path, body) => {
      const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* */ }
      return { status: res.status, data, text };
    };
    await call('POST', '/api/auth/login', { username: u, password: 'contrasena-larga-1' });
    return call;
  };
  const root = await login('root');
  const bea = await login('bea');
  assert.equal((await bea('GET', '/api/vault/connect')).status, 403);
  assert.equal((await bea('POST', '/api/vault/connect', { provider: 'microsoft' })).status, 403);
  const providers = await root('GET', '/api/vault/connect');
  assert.equal(providers.status, 200);
  assert.equal(providers.data.providers[0].id, 'microsoft');
  assert.ok(!providers.text.includes(BOOT_CLIENT), 'la pantalla no necesita el id de la aplicación de preparación');
  const v = await root('POST', '/api/vault/connect', { provider: 'microsoft', presets: ['directory'] });
  assert.equal(v.status, 200);
  assert.equal(v.data.code.user_code, 'BOOT-1234');
  assert.ok(!v.text.includes(BOOT_DEVICE));
  assert.equal((await bea('POST', `/api/vault/connect/${v.data.id}/poll`)).status, 403);
  const p = await root('POST', `/api/vault/connect/${v.data.id}/poll`);
  assert.equal(p.status, 200);
  assert.equal(p.data.status, 'waiting');
  assert.equal((await root('POST', '/api/vault/connect', { provider: 'microsoft', presets: ['x'] })).status, 400);
  assert.equal((await root('DELETE', `/api/vault/connect/${v.data.id}`)).status, 200);
  assert.equal((await root('GET', `/api/vault/connect/${v.data.id}`)).status, 404);
});

test('inquilino que no devuelve la lista de permisos de Graph: se pide con $filter y, si tampoco llega, se da por nombre', async () => {
  // 1) Llega con $filter sin $select: mismos ids que por la clave alternativa.
  const a = setup();
  a.ms.mode.graphScopes = 'filter';
  const { after: midA } = await bootstrap(a);
  assert.equal(midA.step, 'connect', midA.error?.message);
  const want = connectScopes(connectProvider('microsoft'), ['directory', 'mail'], false);
  const createdA = a.ms.calls.find((c) => c.method === 'POST' && c.url === `${GRAPH}/applications`).body;
  assert.deepEqual(createdA.requiredResourceAccess[0].resourceAccess, want.map((s) => ({ id: `id-${s}`, type: 'Scope' })));

  // 2) No llega nunca: no se corta el alta; la aplicación va sin ids y el consentimiento lleva todos los permisos por nombre.
  const b = setup();
  b.ms.mode.graphScopes = 'none';
  const { after: midB } = await bootstrap(b);
  assert.equal(midB.step, 'connect', midB.error?.message);
  assert.ok(!/no ofrece/.test(JSON.stringify(midB)), 'ya no dice que Graph no ofrece User.Read');
  const createdB = b.ms.calls.find((c) => c.method === 'POST' && c.url === `${GRAPH}/applications`).body;
  assert.deepEqual(createdB.requiredResourceAccess, [{ resourceAppId: GRAPH_APP_ID, resourceAccess: [] }]);
  assert.equal(b.ms.st.grants[0].scope, want.join(' '));
});

test('la Graph de verdad devuelve más de medio megabyte de permisos: se lee entera y la aplicación sale con sus ids', async () => {
  const ctx = setup();
  ctx.ms.mode.graphScopes = 'huge';
  const { after } = await bootstrap(ctx);
  assert.equal(after.step, 'connect', after.error?.message);
  const want = connectScopes(connectProvider('microsoft'), ['directory', 'mail'], false);
  const created = ctx.ms.calls.find((c) => c.method === 'POST' && c.url === `${GRAPH}/applications`).body;
  assert.deepEqual(created.requiredResourceAccess[0].resourceAccess, want.map((s) => ({ id: `id-${s}`, type: 'Scope' })));
});
