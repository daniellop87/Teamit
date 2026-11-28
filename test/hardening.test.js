import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { assertSafeUrl, canSendSecret, isBlockedHost, isLoopback } from '../src/netsafe.js';
import { deliverImprovement } from '../src/improvements.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
let db, server, base;
const fetchCalls = [];

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'otro', password: PASS, role: 'member' });
  server = createApp({ db, runtime: async () => 'ok', streamPingMs: 40, fetch: async (url, init) => { fetchCalls.push({ url, init }); return { ok: true, status: 200 }; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });

async function login(username) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  await call('POST', '/api/auth/login', { username, password: PASS });
  return { call, cookie: () => cookie };
}

test('el flujo en vivo se corta cuando la sesion deja de ser valida (cierre de sesion o usuario desactivado)', async () => {
  const admin = await login('root');
  const user = await login('otro');
  const open = async (c) => {
    const res = await fetch(base + '/api/stream', { headers: { cookie: c.cookie() } });
    const reader = res.body.getReader();
    const ended = (async () => { for (;;) { const { done } = await reader.read().catch(() => ({ done: true })); if (done) return true; } })();
    return { ended, cancel: () => reader.cancel() };
  };
  const s1 = await open(user);
  await user.call('POST', '/api/auth/logout');
  assert.equal(await Promise.race([s1.ended, new Promise((r) => setTimeout(() => r('abierto'), 1500))]), true, 'tras cerrar sesion el flujo se corta');
  const again = await login('otro');
  const s2 = await open(again);
  const me = (await again.call('GET', '/api/auth/me')).data.user;
  await admin.call('PATCH', `/api/users/${me.id}`, { disabled: true });
  assert.equal(await Promise.race([s2.ended, new Promise((r) => setTimeout(() => r('abierto'), 1500))]), true, 'un usuario desactivado deja de recibir avisos');
  // el admin sigue conectado
  const s3 = await open(admin);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await Promise.race([s3.ended, new Promise((r) => setTimeout(() => r('abierto'), 100))]), 'abierto');
  await s3.cancel();
});

test('destinos de webhook: se bloquean los metadatos de nube y link-local aunque se disfracen de numero', () => {
  for (const bad of ['http://169.254.169.254/latest/meta-data', 'http://metadata.google.internal/x', 'http://2852039166/', 'http://0xA9FEA9FE/', 'http://[fe80::1]/', 'http://[fd00:ec2::254]/']) {
    assert.throws(() => assertSafeUrl(bad), /no esta permitido/, bad);
  }
  assert.throws(() => assertSafeUrl('ftp://x.example.com'), /http o https/);
  assert.throws(() => assertSafeUrl('no es url'), /no es una URL valida/);
  assert.equal(assertSafeUrl('https://hooks.example.com/a').hostname, 'hooks.example.com');
  assert.equal(isBlockedHost('10.0.0.5'), false, 'las redes privadas son legitimas (herramientas internas)');
  assert.equal(isLoopback('localhost'), true);
  assert.equal(canSendSecret(new URL('https://x.example.com')), true);
  assert.equal(canSendSecret(new URL('http://127.0.0.1:9000')), true);
  assert.equal(canSendSecret(new URL('http://herramienta.interna/hook')), false);
});

test('un conector no puede apuntar su webhook a los metadatos de la nube', async () => {
  const admin = await login('root');
  const r = await admin.call('POST', '/api/connectors', { name: 'Malo', type: 'x', scope: 'shared', config: { improvements_webhook: 'http://169.254.169.254/latest' } });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /no esta permitido/);
});

test('la entrega al webhook no sigue redirecciones y no envia la credencial por http', async () => {
  process.env.TOKEN_DE_PRUEBA = 'secreto-123';
  const mkConn = (id, url) => db.prepare("INSERT INTO connectors (id, name, type, scope, config, secret_env, enabled, created_at) VALUES (?, ?, 't', 'shared', ?, 'TOKEN_DE_PRUEBA', 1, 1)").run(id, id, JSON.stringify({ improvements_webhook: url }));
  const mkImp = (cid) => { const id = `imp-${cid}`; db.prepare("INSERT INTO improvement_requests (id, connector_id, author, title, created_at, updated_at) VALUES (?, ?, 'humano', 't', 1, 1)").run(id, cid); return id; };
  mkConn('c-https', 'https://hooks.example.com/a');
  mkConn('c-http', 'http://herramienta.interna/hook');
  mkConn('c-local', 'http://127.0.0.1:9/hook');
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
  assert.equal(await deliverImprovement(db, mkImp('c-https'), { fetchImpl }), true);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.authorization, 'Bearer secreto-123');
  assert.equal(await deliverImprovement(db, mkImp('c-http'), { fetchImpl }), false, 'http a un host remoto con credencial: se rechaza');
  assert.match(db.prepare("SELECT delivery_error FROM improvement_requests WHERE id = 'imp-c-http'").get().delivery_error, /no se envia la credencial por http/);
  assert.equal(calls.length, 1, 'no se llego a enviar nada');
  assert.equal(await deliverImprovement(db, mkImp('c-local'), { fetchImpl }), true, 'loopback permitido para pruebas locales');
  delete process.env.TOKEN_DE_PRUEBA;
});
