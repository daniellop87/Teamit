// Estos tests no tratan de la auditoria: la puerta de auditoria se prueba en audit.test.js.
process.env.TEAMIT_REQUIRE_AUDIT = '0';
import { test, before, after } from 'node:test';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser, ensureBootstrapAdmin, hashPassword, verifyPassword, parseCookies } from '../src/auth.js';

const PASS = 'contrasena-larga-1';
let db, server, base;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  await createUser(db, { username: 'ana', password: PASS, role: 'admin' });
  const bea = await createUser(db, { username: 'bea', password: PASS, role: 'member' });
  // un miembro solo ve los proyectos a los que se le asigna
  db.prepare("INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('general', ?, 'member', 0)").run(bea);
  server = createApp({ db, runtime: mockRuntime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

/** Cliente con su propia cookie. */
function client() {
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json(), headers: res.headers };
  };
  return { call, login: (u, p = PASS) => call('POST', '/api/auth/login', { username: u, password: p }) };
}

test('sin sesion la API responde 401, pero el panel (login) se sirve', async () => {
  const c = client();
  for (const path of ['/api/agents', '/api/tickets', '/api/connectors', '/api/projects', '/api/users', '/api/auth/me']) {
    assert.equal((await c.call('GET', path)).status, 401, path);
  }
  assert.equal((await c.call('POST', '/api/tickets', { title: 'x' })).status, 401);
  assert.equal((await fetch(base + '/')).status, 200);
});

test('contrasenas: scrypt con sal, verificacion correcta y distinta en cada hash', async () => {
  const a = await hashPassword('una-contrasena-larga');
  const b = await hashPassword('una-contrasena-larga');
  assert.match(a, /^scrypt\$/);
  assert.notEqual(a, b);
  assert.equal(await verifyPassword('una-contrasena-larga', a), true);
  assert.equal(await verifyPassword('otra-contrasena-larga', a), false);
  const stored = db.prepare("SELECT password_hash FROM users WHERE username = 'ana'").get().password_hash;
  assert.ok(!stored.includes(PASS));
});

test('login correcto: cookie HttpOnly + SameSite=Strict y sesion funcional', async () => {
  const c = client();
  const r = await c.login('ANA'); // el usuario no distingue mayusculas
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal(r.data.user.password_hash, undefined);
  assert.equal((await c.call('GET', '/api/agents')).status, 200);
  assert.equal((await c.call('GET', '/api/auth/me')).data.user.username, 'ana');
  // el token no se guarda en claro
  const token = parseCookies(cookie.split(';')[0]).teamit_session;
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?').get(token).n, 0);
});

test('login incorrecto: mismo error si el usuario no existe o la clave falla', async () => {
  const c = client();
  const a = await c.login('ana', 'mala-contrasena-x');
  const b = await c.login('fantasma', 'mala-contrasena-x');
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.equal(a.data.error, b.data.error);
});

test('bloqueo tras demasiados intentos fallidos', async () => {
  const c = client();
  for (let i = 0; i < 5; i++) assert.equal((await c.login('bloqueado', 'mala-contrasena-x')).status, 401);
  assert.equal((await c.login('bloqueado', 'mala-contrasena-x')).status, 429);
});

test('logout invalida la sesion', async () => {
  const c = client();
  await c.login('ana');
  const stale = (await c.call('GET', '/api/auth/me')) && null;
  const out = await c.call('POST', '/api/auth/logout');
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await c.call('GET', '/api/agents')).status, 401);
  assert.equal(stale, null);
});

test('un token antiguo no sirve tras logout', async () => {
  const c = client();
  const r = await c.login('ana');
  const token = r.headers.get('set-cookie').split(';')[0];
  await c.call('POST', '/api/auth/logout');
  const res = await fetch(base + '/api/agents', { headers: { cookie: token } });
  assert.equal(res.status, 401);
});

test('roles: el miembro trabaja con tickets pero no cambia la configuracion', async () => {
  const m = client();
  await m.login('bea');
  assert.equal((await m.call('GET', '/api/connectors')).status, 200);
  const t = await m.call('POST', '/api/tickets', { title: 'Desde miembro', assignee_id: 'sysadmin' });
  assert.equal(t.status, 201);
  assert.equal((await m.call('POST', `/api/tickets/${t.data.id}/run`)).status, 200);
  assert.equal((await m.call('POST', `/api/tickets/${t.data.id}/comments`, { body: 'ok' })).status, 201);
  for (const [method, path, body] of [
    ['POST', '/api/projects', { name: 'P' }],
    ['POST', '/api/connectors', { name: 'c', type: 't' }],
    ['POST', '/api/experts', { name: 'e', technology: 't', sources: [] }],
    ['GET', '/api/users'],
    ['POST', '/api/users', { username: 'zzz', password: PASS }],
    ['POST', '/api/improvements/x/deliver'],
  ]) {
    assert.equal((await m.call(method, path, body)).status, 403, `${method} ${path}`);
  }
  const a = client();
  await a.login('ana');
  assert.equal((await a.call('POST', '/api/projects', { name: 'Admin' })).status, 201);
});

test('gestion de usuarios: alta, rol, desactivar y no quedarse sin administradores', async () => {
  const a = client();
  await a.login('ana');
  const created = await a.call('POST', '/api/users', { username: 'carlos', password: PASS, role: 'member' });
  assert.equal(created.status, 201);
  assert.equal((await a.call('POST', '/api/users', { username: 'carlos', password: PASS })).status, 409);
  assert.equal((await a.call('POST', '/api/users', { username: 'dani', password: 'corta' })).status, 400);
  const carlos = client();
  await carlos.login('carlos');
  assert.equal((await carlos.call('GET', '/api/agents')).status, 200);
  // desactivarlo cierra su sesion y le impide entrar
  await a.call('PATCH', `/api/users/${created.data.id}`, { disabled: true });
  assert.equal((await carlos.call('GET', '/api/agents')).status, 401);
  assert.equal((await client().login('carlos')).status, 401);
  // el unico administrador no puede degradarse, desactivarse ni borrarse
  const me = (await a.call('GET', '/api/auth/me')).data.user;
  assert.equal((await a.call('PATCH', `/api/users/${me.id}`, { role: 'member' })).status, 409);
  assert.equal((await a.call('PATCH', `/api/users/${me.id}`, { disabled: true })).status, 409);
  assert.equal((await a.call('DELETE', `/api/users/${me.id}`)).status, 409);
  assert.equal((await a.call('DELETE', `/api/users/${created.data.id}`)).status, 200);
});

test('cambio de contrasena: exige la actual y cierra las otras sesiones', async () => {
  const one = client();
  const two = client();
  await one.login('bea');
  await two.login('bea');
  assert.equal((await one.call('POST', '/api/auth/password', { current: 'incorrecta-larga-1', new: 'nueva-contrasena-1' })).status, 403);
  assert.equal((await one.call('POST', '/api/auth/password', { current: PASS, new: 'corta' })).status, 400);
  assert.equal((await one.call('POST', '/api/auth/password', { current: PASS, new: 'nueva-contrasena-1' })).status, 200);
  assert.equal((await one.call('GET', '/api/agents')).status, 200);
  assert.equal((await two.call('GET', '/api/agents')).status, 401);
  assert.equal((await client().login('bea', PASS)).status, 401);
  assert.equal((await client().login('bea', 'nueva-contrasena-1')).status, 200);
});

test('CSRF: se rechaza un Origin ajeno en peticiones que cambian datos', async () => {
  const c = client();
  await c.login('ana');
  const bad = await c.call('POST', '/api/tickets', { title: 'x' }, { origin: 'https://evil.example.com' });
  assert.equal(bad.status, 403);
  const nulo = await c.call('POST', '/api/tickets', { title: 'x' }, { origin: 'null' });
  assert.equal(nulo.status, 403);
  const same = await c.call('POST', '/api/tickets', { title: 'x' }, { origin: base });
  assert.equal(same.status, 201);
});

test('cabeceras de seguridad en API y panel', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  // Tras actualizar Teamit, la ventana abierta tiene que coger la pantalla nueva y no la guardada.
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const api = await fetch(base + '/api/auth/me');
  assert.equal(api.headers.get('cache-control'), 'no-store');
});

test('arranque: crea el primer admin una sola vez y respeta las variables de entorno', async () => {
  const d = openDb(':memory:');
  migrate(d);
  const logs = [];
  assert.equal(await ensureBootstrapAdmin(d, {}, (m) => logs.push(m)), 'admin');
  assert.match(logs[0], /Contrase[nñ]a/);
  assert.equal(await ensureBootstrapAdmin(d, {}, () => {}), null);
  const e = openDb(':memory:');
  migrate(e);
  await ensureBootstrapAdmin(e, { TEAMIT_ADMIN_USER: 'jefe', TEAMIT_ADMIN_PASSWORD: 'clave-de-entorno-1' }, (m) => logs.push(m));
  assert.ok(!logs[1].includes('clave-de-entorno-1'));
  assert.equal(e.prepare("SELECT role FROM users WHERE username = 'jefe'").get().role, 'admin');
  const f = openDb(':memory:');
  migrate(f);
  await assert.rejects(ensureBootstrapAdmin(f, { TEAMIT_ADMIN_PASSWORD: 'corta' }, () => {}));
});

test('agentes y ajustes: solo el administrador configura', async () => {
  const m = client();
  await m.login('bea', 'nueva-contrasena-1');
  assert.equal((await m.call('POST', '/api/agents', { name: 'x', title: 'x', department: 'direccion', manager_id: 'it-manager', role: 'r' })).status, 403);
  assert.equal((await m.call('PATCH', '/api/agents/sysadmin', { title: 'x' })).status, 403);
  assert.equal((await m.call('DELETE', '/api/agents/sysadmin')).status, 403);
  assert.equal((await m.call('GET', '/api/settings')).status, 403);
  assert.equal((await m.call('GET', '/api/agents')).status, 200);
  const a = client();
  await a.login('ana');
  assert.equal((await a.call('GET', '/api/settings')).status, 200);
});

test('auditoria: solo el administrador inicia, exime o cancela; los miembros consultan y gestionan hallazgos', async () => {
  const a = client();
  await a.login('ana');
  const p = (await a.call('POST', '/api/projects', { name: 'Permisos auditoria' })).data;
  const m = client();
  await m.login('bea', 'nueva-contrasena-1');
  for (const sub of ['start', 'waive', 'cancel']) {
    assert.equal((await m.call('POST', `/api/projects/${p.id}/audit/${sub}`, { reason: 'un motivo largo' })).status, 403, sub);
  }
  assert.equal((await m.call('PATCH', `/api/projects/${p.id}`, { origin_notes: 'x' })).status, 403);
  assert.equal((await m.call('GET', `/api/projects/${p.id}/audit`)).status, 404, 'sin acceso al proyecto');
  await a.call('PUT', `/api/projects/${p.id}/members`, { members: [{ username: 'bea' }] });
  assert.equal((await m.call('GET', `/api/projects/${p.id}/audit`)).status, 200);
  assert.equal((await m.call('GET', `/api/findings?project_id=${p.id}`)).status, 200);
  assert.equal((await a.call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Entorno de pruebas aislado' })).status, 200);
  const events = (await a.call('GET', '/api/events?type=audit_waived')).data;
  assert.match(events[0].actor, /^user:ana$/);
});

test('fiabilidad: salud abierta; flujo en vivo, trabajos y copia de seguridad exigen sesion; la copia solo para admin y sin sesiones', async () => {
  const anon = client();
  assert.equal((await anon.call('GET', '/api/health')).data.ok, true);
  for (const path of ['/api/stream', '/api/jobs', '/api/backup']) assert.equal((await anon.call('GET', path)).status, 401, path);
  const m = client();
  await m.login('bea', 'nueva-contrasena-1');
  assert.equal((await m.call('GET', '/api/jobs')).status, 200);
  assert.equal((await m.call('GET', '/api/backup')).status, 403);
  const t = (await m.call('POST', '/api/tickets', { title: 'Cola de miembro', assignee_id: 'docs', priority: 'low' })).data;
  const q = await m.call('POST', `/api/tickets/${t.id}/run?async=1`);
  assert.equal(q.status, 202);
  assert.match(q.data.job.enqueued_by, /^user:bea$/);
  assert.equal((await m.call('POST', `/api/tickets/${t.id}/cancel`)).status, 200);
  // el admin descarga la copia y no lleva ninguna sesion
  const a = client();
  await a.login('ana');
  const cookie = (await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ana', password: PASS }) })).headers.get('set-cookie').split(';')[0];
  const res = await fetch(base + '/api/backup', { headers: { cookie } });
  assert.equal(res.status, 200);
  const file = join(tmpdir(), `auth-backup-${Date.now()}.db`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const copy = new DatabaseSync(file, { readOnly: true });
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  assert.ok(copy.prepare('SELECT COUNT(*) AS n FROM users').get().n >= 2);
  copy.close();
});
