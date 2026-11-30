import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const DESIGN = `Aplicacion interna para 200 usuarios con Entra ID (SSO y MFA obligatorio).
Dos nodos web detras de un balanceador en alta disponibilidad, base de datos PostgreSQL con replica.
Todo el trafico va por HTTPS (TLS 1.3) y los datos se cifran en reposo con KMS. Copias de seguridad 3-2-1
con pruebas de restauracion mensuales, RTO 4h y RPO 1h. Monitorizacion con Prometheus y alertas.`;

let db, server, base, root, ana, ben, carla, A, B;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  ensureReviewTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member'], ['carla', 'member']]) {
    await createUser(db, { username: u, password: PASS, role: r });
  }
  server = createApp({ db, runtime: mockRuntime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); ana = await login('ana'); ben = await login('ben'); carla = await login('carla');
  A = (await root.call('POST', '/api/projects', { name: 'Cliente A' })).data;
  B = (await root.call('POST', '/api/projects', { name: 'Cliente B' })).data;
  for (const p of [A, B]) await root.call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }] });
  await root.call('PUT', `/api/projects/${B.id}/members`, { members: [{ username: 'ben', role: 'member' }] });
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });

async function login(username) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, data: type.includes('json') ? await res.json().catch(() => null) : await res.text() };
  };
  await call('POST', '/api/auth/login', { username, password: PASS });
  return { call };
}

async function waitDone(who, id) {
  for (let i = 0; i < 150; i++) {
    const { data } = await who.call('GET', `/api/reviews/${id}`);
    if (data.status !== 'running') return data;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('La evaluacion no termino');
}

const review = async (who, body) => {
  const r = await who.call('POST', '/api/reviews', { title: 'Diseno', content: DESIGN, ...body });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  await waitDone(who, r.data.id);
  return r.data;
};

test('hay que iniciar sesion para evaluar o consultar disenos', async () => {
  const anon = await login('nadie-que-exista');
  assert.equal((await anon.call('GET', '/api/reviews')).status, 401);
  assert.equal((await anon.call('POST', '/api/reviews', { title: 'x', content: DESIGN })).status, 401);
});

test('el autor registrado es quien la lanza, y el administrador ve todas', async () => {
  const mine = await review(ana, { title: 'De Ana', project_id: A.id });
  const got = (await ana.call('GET', `/api/reviews/${mine.id}`)).data;
  assert.equal(got.created_by, 'ana');
  assert.equal(got.project_id, A.id);
  const all = (await root.call('GET', '/api/reviews')).data.map((r) => r.id);
  assert.ok(all.includes(mine.id));
});

test('un miembro no ve evaluaciones de proyectos ajenos ni de otros usuarios (404, no 403)', async () => {
  const ofA = await review(ana, { title: 'Privada de A', project_id: A.id });
  const ofB = await review(ben, { title: 'Privada de B', project_id: B.id });
  const loose = await review(ana, { title: 'Suelta de Ana' });

  assert.equal((await ben.call('GET', `/api/reviews/${ofA.id}`)).status, 404);
  assert.equal((await ben.call('GET', `/api/reviews/${ofA.id}/report.md`)).status, 404);
  assert.equal((await ana.call('GET', `/api/reviews/${ofB.id}`)).status, 404);
  assert.equal((await carla.call('GET', `/api/reviews/${ofA.id}`)).status, 404);
  assert.equal((await ben.call('GET', `/api/reviews/${loose.id}`)).status, 404, 'una evaluacion sin proyecto es solo de su autor y de los admins');

  const titles = (who) => who.call('GET', '/api/reviews').then((r) => r.data.map((x) => x.title));
  const anaList = await titles(ana);
  assert.ok(anaList.includes('Privada de A') && anaList.includes('Suelta de Ana'));
  assert.ok(!anaList.includes('Privada de B'));
  assert.deepEqual((await titles(carla)).filter((t) => /Privada|Suelta/.test(t)), []);
  assert.equal((await root.call('GET', `/api/reviews/${ofB.id}`)).status, 200);
});

test('los miembros de un proyecto comparten las evaluaciones de ese proyecto', async () => {
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }, { username: 'carla', role: 'member' }] });
  const shared = await review(ana, { title: 'Compartida en A', project_id: A.id });
  assert.equal((await carla.call('GET', `/api/reviews/${shared.id}`)).status, 200);
  assert.ok((await carla.call('GET', '/api/reviews')).data.some((r) => r.id === shared.id));
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }] });
  assert.equal((await carla.call('GET', `/api/reviews/${shared.id}`)).status, 404, 'al quitarla del proyecto deja de verla');
});

test('no se puede lanzar una evaluacion sobre un proyecto ajeno o inexistente', async () => {
  assert.equal((await ben.call('POST', '/api/reviews', { title: 'x', content: DESIGN, project_id: A.id })).status, 404);
  assert.equal((await ana.call('POST', '/api/reviews', { title: 'x', content: DESIGN, project_id: 'no-existe' })).status, 404);
  assert.equal((await root.call('POST', '/api/reviews', { title: 'x', content: DESIGN, project_id: 'no-existe' })).status, 404);
});

test('el gasto de una evaluacion de proyecto cuenta en el presupuesto de ese proyecto', async () => {
  const { monthSpend } = await import('../src/router.js');
  const spy = createApp({
    insecureNoAuth: true, db,
    runtime: async (p, a, c) => ({ text: await mockRuntime(p, a, c), cost_usd: 0.1 }),
  });
  await new Promise((r) => spy.listen(0, '127.0.0.1', r));
  const before = monthSpend(db, { projectId: B.id });
  const res = await fetch(`http://127.0.0.1:${spy.address().port}/api/reviews`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Con gasto', content: DESIGN, project_id: B.id }),
  });
  const { id } = await res.json();
  for (let i = 0; i < 150; i++) {
    const r = await (await fetch(`http://127.0.0.1:${spy.address().port}/api/reviews/${id}`)).json();
    if (r.status !== 'running') break;
    await new Promise((r2) => setTimeout(r2, 20));
  }
  spy.worker?.shutdown(100); spy.closeAllConnections(); spy.close();
  assert.ok(Math.abs(monthSpend(db, { projectId: B.id }) - before - 0.6) < 1e-9, 'seis llamadas a 0,10 USD');
});
