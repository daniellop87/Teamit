import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createApp } from '../src/server.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const PASS = 'contrasena-larga-1';
const CLIENT_SECRET = 'secreto-del-cliente-oauth-777';
const PEM = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
let db, vault, server, base, root, member, P;
const tokenCalls = [];
let tokenMode = 'ok';
const calls = [];
let script = async () => 'ok';

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  const fetch = async (url, init) => {
    const body = Object.fromEntries(new URLSearchParams(String(init.body)));
    tokenCalls.push({ url, body });
    if (tokenMode === 'fail') return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'invalid_client' }) };
    if (body.grant_type === 'authorization_code') return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'access-delegado-0001-xyz', expires_in: 3600, refresh_token: 'refresh-delegado-0001-xyz' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: `access-token-${tokenCalls.length}-zzz`, expires_in: 3600 }) };
  };
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {}, fetch, publicUrl: 'https://teamit.example.com' });
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'bea', password: PASS, role: 'member' });
  server = createApp({ db, vault, runtime: async (prompt, agent, ctx) => { calls.push({ prompt, ctx }); return script(prompt, agent, ctx); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); member = await login('bea');
  P = (await root.call('POST', '/api/projects', { name: 'Accesos' })).data;
  await root.call('POST', `/api/projects/${P.id}/audit/waive`, { reason: 'Proyecto de pruebas sin auditoria' });
  await root.call('PUT', `/api/projects/${P.id}/members`, { members: [{ username: 'bea' }] });
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });

async function login(u) {
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* HTML */ }
    return { status: res.status, data, text, headers: res.headers };
  };
  await call('POST', '/api/auth/login', { username: u, password: PASS });
  return { call };
}
const dumpMain = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all())).join('\n');

test('crear y probar credenciales SSH, HTTP y web por la API: parametros visibles, secretos nunca, errores claros', async () => {
  const ssh = await root.call('POST', '/api/vault/secrets', { name: 'ssh-sede', type: 'ssh', scope: 'project', project_id: P.id, fields: { private_key: PEM }, params: { host: 'srv.example.com', username: 'deploy', port: '2222' } });
  assert.equal(ssh.status, 201);
  assert.equal(ssh.data.params.host, 'srv.example.com');
  assert.ok(ssh.data.env.some((e) => e.env === 'SSH_SEDE_SSH_ARGS' && e.kind === 'calculada'));
  assert.ok(ssh.data.env.some((e) => e.env === 'SSH_SEDE_PRIVATE_KEY' && e.as === 'file'));
  assert.ok(!ssh.text.includes(PEM.split('\n')[1]), 'la clave no sale en la respuesta');
  const t = await root.call('POST', `/api/vault/secrets/${ssh.data.id}/test`);
  assert.equal(t.status, 200);
  assert.equal(t.data.ok, true);
  assert.match(t.data.fingerprint, /^SHA256:/);
  assert.match(t.data.warning, /known_hosts/);
  assert.ok((await root.call('GET', `/api/vault/audit?secret_id=${ssh.data.id}&action=test`)).data.length === 1);
  // validaciones
  const bad = (b) => root.call('POST', '/api/vault/secrets', { scope: 'global', ...b });
  assert.equal((await bad({ name: 'ssh-mal', type: 'ssh', fields: { private_key: PEM }, params: { host: 'a.example.com; id', username: 'u' } })).status, 400);
  assert.equal((await bad({ name: 'basic-mal', type: 'http_basic', fields: { password: 'clave-larga-1234' }, params: { username: 'u', url: 'http://169.254.169.254/' } })).status, 400);
  assert.equal((await bad({ name: 'web-mal', type: 'web_login', fields: { password: 'clave-larga-1234' }, params: { username: 'u' } })).status, 400);
  assert.equal((await bad({ name: 'oauth-mal', type: 'oauth_client', fields: { client_id: 'id-de-cliente-1', client_secret: CLIENT_SECRET }, params: { token_url: 'http://remoto.example.com/token' } })).status, 400);
  const web = await bad({ name: 'intranet', type: 'web_login', fields: { password: 'clave-larga-1234' }, params: { login_url: 'https://intranet.example.com/login', username: 'tecnico' } });
  assert.equal(web.status, 201);
  assert.equal(web.data.params.username_field, 'username', 'valores por defecto');
  // los miembros no pueden probar ni iniciar autorizaciones
  assert.equal((await member.call('POST', `/api/vault/secrets/${ssh.data.id}/test`)).status, 403);
  assert.equal((await member.call('POST', `/api/vault/secrets/${ssh.data.id}/oauth/start`)).status, 403);
  assert.equal((await root.call('POST', `/api/vault/secrets/${ssh.data.id}/oauth/start`)).status, 409, 'esa credencial no usa OAuth con consentimiento');
  // actualizar parametros regenera variables
  const up = await root.call('PATCH', `/api/vault/secrets/${ssh.data.id}`, { params: { known_hosts: 'srv.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' } });
  assert.ok(up.data.env.some((e) => e.env === 'SSH_SEDE_KNOWN_HOSTS'));
  assert.equal((await root.call('PATCH', `/api/vault/secrets/${ssh.data.id}`, { type: 'token' })).status, 400);
});

test('OAuth con consentimiento por la API: el proveedor vuelve al navegador SIN sesion; el estado secreto es lo unico que lo protege', async () => {
  const c = await root.call('POST', '/api/vault/secrets', { name: 'graph-delegado', type: 'oauth_client', scope: 'project', project_id: P.id, fields: { client_id: 'id-de-cliente-1234', client_secret: CLIENT_SECRET }, params: { grant: 'authorization_code', token_url: 'https://login.example.com/token', auth_url: 'https://login.example.com/authorize', scopes: 'User.Read offline_access' } });
  assert.equal(c.status, 201);
  assert.equal(c.data.authorization, 'pending');
  const start = await root.call('POST', `/api/vault/secrets/${c.data.id}/oauth/start`);
  assert.equal(start.status, 200);
  assert.ok(!start.text.includes(CLIENT_SECRET));
  const state = new URL(start.data.url).searchParams.get('state');
  const noCookie = (path) => fetch(base + path); // el navegador llega desde el proveedor: sin cookie de sesion
  // estado inventado, o con intento de inyeccion: error y nada reflejado
  const evil = '<script>alert(1)</script>';
  const r0 = await noCookie(`/api/vault/oauth/callback?state=${encodeURIComponent(evil)}&code=abcd1234`);
  const body0 = await r0.text();
  assert.equal(r0.status, 400);
  assert.ok(!body0.includes('<script>alert') && !body0.includes(evil), 'no se refleja lo que llega en la direccion');
  assert.match(r0.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r0.headers.get('cache-control'), 'no-store');
  assert.equal((await noCookie('/api/vault/oauth/callback')).status, 400);
  // vuelta correcta
  const ok = await noCookie(`/api/vault/oauth/callback?state=${state}&code=codigo-de-un-solo-uso`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /La credencial &quot;graph-delegado&quot; ya esta autorizada/);
  assert.equal(tokenCalls.at(-1).body.grant_type, 'authorization_code');
  assert.equal((await root.call('GET', `/api/vault/secrets/${c.data.id}`)).data.authorization, 'authorized');
  assert.equal((await noCookie(`/api/vault/oauth/callback?state=${state}&code=codigo-de-un-solo-uso`)).status, 400, 'el estado es de un solo uso');
  assert.ok((await root.call('GET', '/api/events?type=oauth_authorized')).data.length >= 1);
  assert.equal((await noCookie('/api/vault/secrets')).status, 401, 'el resto de la API del vault sigue exigiendo sesion');
  assert.equal((await noCookie('/api/vault/status')).status, 401);
});

test('un agente recibe un token de corta duracion (nunca el secreto del cliente), con instrucciones de uso, y lo que repita se tapa', async () => {
  await root.call('POST', '/api/vault/secrets', { name: 'graph-app', type: 'oauth_client', scope: 'project', project_id: P.id, fields: { client_id: 'id-de-cliente-9999', client_secret: CLIENT_SECRET }, params: { token_url: 'https://login.example.com/token', scopes: 'https://graph.example.com/.default' } });
  const n0 = tokenCalls.length;
  script = async (_p, _a, ctx) => `Consulta hecha con ${ctx.env.GRAPH_APP_ACCESS_TOKEN} y la cabecera ${ctx.env.GRAPH_APP_AUTH_HEADER}. Cliente: ${CLIENT_SECRET}`;
  const mk = async (title) => (await member.call('POST', '/api/tickets', { title, project_id: P.id, assignee_id: 'docs', priority: 'low' })).data;
  const t1 = await mk('Consultar usuarios');
  assert.equal((await member.call('POST', `/api/tickets/${t1.id}/run`)).status, 200);
  const call = calls.at(-1);
  assert.match(call.ctx.env.GRAPH_APP_ACCESS_TOKEN, /^access-token-\d+-zzz$/);
  assert.match(call.ctx.env.GRAPH_APP_AUTH_HEADER, /^Bearer access-token-/);
  assert.ok(!Object.values(call.ctx.env).includes(CLIENT_SECRET), 'el secreto del cliente no llega al agente');
  assert.match(call.prompt, /GRAPH_APP_ACCESS_TOKEN, GRAPH_APP_AUTH_HEADER, GRAPH_APP_TOKEN_EXPIRES_AT: graph-app \(lectura\)\. Uso: curl -H "Authorization: \$GRAPH_APP_AUTH_HEADER"/);
  assert.ok(!call.prompt.includes('access-token-') && !call.prompt.includes(CLIENT_SECRET));
  const detail = (await root.call('GET', `/api/tickets/${t1.id}`)).data;
  assert.ok(!detail.comments.map((c) => c.body).join().match(/access-token-|secreto-del-cliente/));
  assert.ok(!dumpMain().match(/access-token-\d+-zzz|secreto-del-cliente-oauth/), 'ni el token ni el secreto estan en la base principal');
  assert.equal(tokenCalls.length - n0, 1);
  // otra ejecucion del mismo proyecto reutiliza el token
  await member.call('POST', `/api/tickets/${(await mk('Otra consulta')).id}/run`);
  assert.equal(tokenCalls.length - n0, 1, 'sin nueva peticion de token');
});

test('si el proveedor de tokens falla, la ejecucion sigue sin esa credencial y el agente sabe que tiene un problema', async () => {
  const rota = await root.call('POST', '/api/vault/secrets', { name: 'graph-rota', type: 'oauth_client', scope: 'project', project_id: P.id, fields: { client_id: 'id-de-cliente-0000', client_secret: 'otro-secreto-del-cliente-1' }, params: { token_url: 'https://login.example.com/token' } });
  assert.equal(rota.status, 201);
  tokenMode = 'fail';
  try {
    script = async () => 'ok';
    const t = (await member.call('POST', '/api/tickets', { title: 'Con credencial rota', project_id: P.id, assignee_id: 'docs', priority: 'low' })).data;
    assert.equal((await member.call('POST', `/api/tickets/${t.id}/run`)).status, 200, 'la ejecucion no se cae');
    const call = calls.at(-1);
    assert.equal(call.ctx.env.GRAPH_ROTA_ACCESS_TOKEN, undefined);
    assert.match(call.prompt, /Credenciales con problemas .*graph-rota/);
    assert.ok((await root.call('GET', '/api/vault/audit?action=token_error')).data.length >= 1);
  } finally { tokenMode = 'ok'; }
});
