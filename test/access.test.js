import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
let db, server, base, admin, ana, ben, carla;
let A, B, shared, pa, pb;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member'], ['carla', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, runtime: mockRuntime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await login('root'); ana = await login('ana'); ben = await login('ben'); carla = await login('carla');
  // Dos clientes independientes: ana solo en A, ben solo en B, carla sin ningun proyecto.
  A = (await admin.call('POST', '/api/projects', { name: 'Cliente A' })).data;
  B = (await admin.call('POST', '/api/projects', { name: 'Cliente B' })).data;
  for (const p of [A, B]) await admin.call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await admin.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }] });
  await admin.call('PUT', `/api/projects/${B.id}/members`, { members: [{ username: 'ben', role: 'manager' }] });
  shared = (await admin.call('POST', '/api/connectors', { name: 'Wiki compartida', type: 'wiki', scope: 'shared' })).data;
  pa = (await admin.call('POST', '/api/connectors', { name: 'Secreto de A', type: 'm365', scope: 'project', project_id: A.id, config: { tenant: 'a' } })).data;
  pb = (await admin.call('POST', '/api/connectors', { name: 'Secreto de B', type: 'm365', scope: 'project', project_id: B.id, config: { tenant: 'b' } })).data;
  await seedData();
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

// Datos de cada cliente creados por el administrador
let ta, tb, ma, mb, ia, ib, fa, fb;
async function seedData() {
  ta = (await admin.call('POST', '/api/tickets', { title: 'Ticket de A', assignee_id: 'docs', project_id: A.id, priority: 'low' })).data;
  tb = (await admin.call('POST', '/api/tickets', { title: 'Ticket de B', assignee_id: 'docs', project_id: B.id, priority: 'low' })).data;
  ma = (await admin.call('POST', '/api/memory', { scope: 'project', project_id: A.id, title: 'Memoria privada de A', body: 'secreto de A' })).data;
  mb = (await admin.call('POST', '/api/memory', { scope: 'project', project_id: B.id, title: 'Memoria privada de B', body: 'secreto de B' })).data;
  ia = (await admin.call('POST', '/api/improvements', { connector_id: pa.id, project_id: A.id, title: 'Mejora de A' })).data;
  ib = (await admin.call('POST', '/api/improvements', { connector_id: pb.id, project_id: B.id, title: 'Mejora de B' })).data;
  const now = Date.now();
  db.prepare("INSERT INTO audit_findings (id, project_id, area, kind, title, severity, evidence, author, created_at, updated_at) VALUES ('fa', ?, 'infra', 'finding', 'Hallazgo de A', 'high', 'x', 'aud-infra', ?, ?), ('fb', ?, 'infra', 'finding', 'Hallazgo de B', 'high', 'x', 'aud-infra', ?, ?)").run(A.id, now, now, B.id, now, now);
  db.prepare("INSERT INTO audit_inventory (id, project_id, category, name, author, created_at, updated_at) VALUES ('inva', ?, 'servidor', 'SRV-A', 'x', ?, ?), ('invb', ?, 'servidor', 'SRV-B', 'x', ?, ?)").run(A.id, now, now, B.id, now, now);
  fa = 'fa'; fb = 'fb';
  await admin.call('POST', '/api/memory', { scope: 'global', title: 'Politica global', body: 'para todos' });
}

const names = (r) => r.data.map((x) => x.title ?? x.name ?? x.username);

test('un miembro solo ve sus proyectos; sin asignaciones no ve ninguno; el admin los ve todos', async () => {
  assert.deepEqual((await ana.call('GET', '/api/projects')).data.map((p) => p.id), [A.id]);
  assert.deepEqual((await ben.call('GET', '/api/projects')).data.map((p) => p.id), [B.id]);
  assert.deepEqual((await carla.call('GET', '/api/projects')).data, []);
  assert.ok((await admin.call('GET', '/api/projects')).data.length >= 3);
  assert.equal((await ana.call('GET', '/api/projects')).data[0].my_role, 'member');
  assert.equal((await ben.call('GET', '/api/projects')).data[0].my_role, 'manager');
  assert.deepEqual((await ana.call('GET', '/api/auth/me')).data.projects, [{ id: A.id, role: 'member' }]);
  assert.equal((await ana.call('GET', `/api/projects/${B.id}`)).status, 404, 'no revela que existe');
  assert.equal((await ana.call('GET', `/api/projects/${A.id}`)).status, 200);
});

test('tickets: no se ven, no se tocan, no se ejecutan ni se crean en proyectos ajenos', async () => {
  assert.deepEqual(names(await ana.call('GET', '/api/tickets')), ['Ticket de A']);
  assert.deepEqual(names(await ben.call('GET', '/api/tickets')), ['Ticket de B']);
  assert.deepEqual((await carla.call('GET', '/api/tickets')).data, []);
  assert.equal((await ana.call('GET', `/api/tickets?project_id=${B.id}`)).status, 404);
  for (const [m, path, body] of [
    ['GET', `/api/tickets/${tb.id}`], ['PATCH', `/api/tickets/${tb.id}`, { title: 'hackeado' }], ['POST', `/api/tickets/${tb.id}/comments`, { body: 'x' }],
    ['POST', `/api/tickets/${tb.id}/run`], ['POST', `/api/tickets/${tb.id}/run?async=1`], ['POST', `/api/tickets/${tb.id}/cancel`], ['POST', `/api/tickets/${tb.id}/verdict`, { good: true }],
  ]) assert.equal((await ana.call(m, path, body)).status, 404, `${m} ${path}`);
  assert.equal((await admin.call('GET', `/api/tickets/${tb.id}`)).data.title, 'Ticket de B', 'intacto');
  assert.equal((await ana.call('POST', '/api/tickets', { title: 'Intruso', project_id: B.id })).status, 404);
  assert.equal((await carla.call('POST', '/api/tickets', { title: 'Sin proyecto' })).status, 404, 'por defecto iria a "general", donde no tiene acceso');
  // en el suyo si puede
  const mine = await ana.call('POST', '/api/tickets', { title: 'Mio', project_id: A.id, assignee_id: 'docs', priority: 'low' });
  assert.equal(mine.status, 201);
  assert.equal((await ana.call('POST', `/api/tickets/${mine.data.id}/run`)).status, 200);
  // y no puede mover su ticket a otro proyecto
  assert.equal((await ana.call('PATCH', `/api/tickets/${mine.data.id}`, { project_id: B.id })).status, 404);
});

test('memoria: cada cliente ve la suya y la global, nunca la ajena; lo global solo lo cambia el admin', async () => {
  assert.deepEqual(names(await ana.call('GET', `/api/memory?project_id=${A.id}`)).sort(), ['Memoria privada de A', 'Politica global']);
  assert.deepEqual(names(await ana.call('GET', '/api/memory')).sort(), ['Memoria privada de A', 'Politica global'], 'sin filtro: solo lo accesible');
  assert.equal((await ana.call('GET', `/api/memory?project_id=${B.id}`)).status, 404);
  assert.deepEqual(names(await carla.call('GET', '/api/memory')), ['Politica global']);
  assert.equal((await ana.call('GET', '/api/memory?q=secreto')).data.some((m) => m.title.includes('de B')), false);
  assert.equal((await ana.call('GET', `/api/memory/${mb.id}`)).status, 404);
  assert.equal((await ana.call('PATCH', `/api/memory/${mb.id}`, { pinned: true })).status, 404);
  assert.equal((await ana.call('DELETE', `/api/memory/${mb.id}`)).status, 404);
  assert.equal((await ana.call('POST', '/api/memory', { scope: 'project', project_id: B.id, title: 'x' })).status, 404);
  assert.equal((await ana.call('POST', '/api/memory/edges', { from_id: ma.id, to_id: mb.id })).status, 404, 'no se enlaza con memoria ajena');
  const glob = (await admin.call('GET', '/api/memory')).data.find((m) => m.title === 'Politica global');
  assert.equal((await ana.call('GET', `/api/memory/${glob.id}`)).status, 200);
  assert.equal((await ana.call('PATCH', `/api/memory/${glob.id}`, { pinned: true })).status, 403);
  assert.equal((await ana.call('PATCH', `/api/memory/${ma.id}`, { pinned: true })).status, 200, 'la de su proyecto si');
});

test('conectores: los compartidos son para todos; los de proyecto, solo para ese proyecto (y su configuracion no se filtra)', async () => {
  assert.deepEqual(names(await ana.call('GET', '/api/connectors')).sort(), ['Secreto de A', 'Wiki compartida']);
  assert.deepEqual(names(await ben.call('GET', '/api/connectors')).sort(), ['Secreto de B', 'Wiki compartida']);
  assert.deepEqual(names(await carla.call('GET', '/api/connectors')), ['Wiki compartida']);
  assert.equal((await ana.call('GET', `/api/connectors/${pb.id}`)).status, 404);
  assert.equal((await ana.call('GET', `/api/connectors/${pb.id}/improvements`)).status, 404);
  assert.equal((await ana.call('GET', `/api/connectors/${shared.id}`)).status, 200);
  assert.equal((await ana.call('GET', `/api/projects/${B.id}/connectors`)).status, 404);
  assert.equal((await ana.call('GET', `/api/connectors?project_id=${B.id}`)).status, 404);
});

test('mejoras de herramientas, auditoria, hallazgos e inventario: aislados por proyecto', async () => {
  assert.deepEqual(names(await ana.call('GET', '/api/improvements')), ['Mejora de A']);
  assert.equal((await ana.call('GET', `/api/improvements/${ib.id}`)).status, 404);
  assert.equal((await ana.call('PATCH', `/api/improvements/${ib.id}`, { status: 'done' })).status, 404);
  assert.equal((await ana.call('POST', '/api/improvements', { connector_id: pb.id, project_id: B.id, title: 'x' })).status, 404);
  assert.equal((await ana.call('POST', '/api/improvements', { connector_id: shared.id, title: 'sin proyecto' })).status, 404, 'un miembro siempre indica su proyecto');
  assert.deepEqual(names(await ana.call('GET', '/api/findings')), ['Hallazgo de A']);
  assert.equal((await ana.call('GET', `/api/findings?project_id=${B.id}`)).status, 404);
  assert.equal((await ana.call('GET', `/api/findings/${fb}`)).status, 404);
  assert.equal((await ana.call('PATCH', `/api/findings/${fb}`, { status: 'fixed' })).status, 404);
  assert.equal((await ana.call('POST', `/api/findings/${fb}/ticket`)).status, 404);
  assert.equal((await ana.call('POST', `/api/findings/${fa}/ticket`)).status, 201);
  assert.deepEqual((await ana.call('GET', '/api/inventory')).data.map((i) => i.name), ['SRV-A']);
  assert.equal((await ana.call('GET', `/api/inventory?project_id=${B.id}`)).status, 404);
  assert.equal((await ana.call('GET', `/api/projects/${B.id}/audit`)).status, 404);
  assert.equal((await ana.call('POST', `/api/projects/${A.id}/audit/start`)).status, 403, 'iniciar una auditoria es cosa del admin');
});

test('grafo, estadisticas y cola: exigen proyecto accesible y no mezclan datos', async () => {
  assert.equal((await ana.call('GET', '/api/graph')).status, 400);
  assert.equal((await ana.call('GET', '/api/stats')).status, 400);
  assert.equal((await ana.call('GET', `/api/graph?project_id=${B.id}`)).status, 404);
  assert.equal((await ana.call('GET', `/api/stats?project_id=${B.id}`)).status, 404);
  const g = (await ana.call('GET', `/api/graph?project_id=${A.id}`)).data;
  assert.ok(g.nodes.some((n) => n.label === 'Memoria privada de A'));
  assert.ok(!g.nodes.some((n) => /de B/.test(n.label)), 'sin nodos del otro cliente');
  const st = (await ana.call('GET', `/api/stats?project_id=${A.id}`)).data;
  assert.equal(st.subagents, null, 'datos globales ocultos');
  assert.equal(st.global_budget_usd_month, null);
  assert.ok((await admin.call('GET', '/api/stats')).data.subagents);
  // cola: cada uno ve solo sus trabajos
  await admin.call('POST', `/api/tickets/${tb.id}/run?async=1`);
  await ben.call('POST', `/api/tickets/${tb.id}/run?async=1`);
  const jobsA = (await ana.call('GET', '/api/jobs')).data;
  assert.ok(jobsA.every((j) => db.prepare('SELECT project_id FROM tickets WHERE id = ?').get(j.ticket_id).project_id === A.id));
  const jobB = (await admin.call('GET', `/api/jobs?ticket_id=${tb.id}`)).data[0];
  assert.equal((await ana.call('GET', `/api/jobs/${jobB.id}`)).status, 404);
  assert.equal((await ben.call('GET', `/api/jobs/${jobB.id}`)).status, 200);
});

test('flujo en vivo: no avisa de cambios en proyectos ajenos', async () => {
  const ctl = new AbortController();
  const res = await fetch(base + '/api/stream', { headers: { cookie: ana.cookie() }, signal: ctl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const pump = (async () => { for (;;) { const { value, done } = await reader.read().catch(() => ({ done: true })); if (done) return; buf += dec.decode(value); } })();
  await new Promise((r) => setTimeout(r, 100));
  await admin.call('PATCH', `/api/tickets/${tb.id}`, { title: 'Cambio en B' });   // ajeno
  await admin.call('PATCH', `/api/tickets/${ta.id}`, { title: 'Cambio en A' });   // suyo
  await new Promise((r) => setTimeout(r, 300));
  ctl.abort();
  await pump;
  assert.ok(buf.includes(`"id":"${ta.id}"`), 'avisa de lo suyo');
  assert.ok(!buf.includes(`"id":"${tb.id}"`), 'no avisa de lo ajeno');
});

test('asignar usuarios a proyectos: solo el admin; reemplaza la lista; roles validos; se ve en "me"', async () => {
  assert.equal((await ana.call('GET', `/api/projects/${A.id}/members`)).status, 403);
  assert.equal((await ana.call('PUT', `/api/projects/${A.id}/members`, { members: [] })).status, 403);
  assert.equal((await admin.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'fantasma' }] })).status, 400);
  assert.equal((await admin.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'jefe' }] })).status, 400);
  assert.equal((await admin.call('GET', `/api/projects/${A.id}/members`)).data.length, 1, 'un PUT invalido no cambia nada');
  // carla entra en A como responsable y ana sale
  const put = await admin.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'carla', role: 'manager' }] });
  assert.deepEqual(put.data.map((m) => [m.username, m.role]), [['carla', 'manager']]);
  assert.equal((await ana.call('GET', `/api/tickets/${ta.id}`)).status, 404, 'ana pierde el acceso al instante');
  assert.equal((await carla.call('GET', `/api/tickets/${ta.id}`)).status, 200);
  assert.deepEqual((await carla.call('GET', '/api/auth/me')).data.projects, [{ id: A.id, role: 'manager' }]);
  assert.ok((await admin.call('GET', '/api/events?type=project_access_changed')).data.length >= 3);
  // dejarlo como estaba
  await admin.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana' }] });
});

test('al crear un usuario se le pueden dar proyectos; al borrarlo desaparecen sus accesos', async () => {
  const r = await admin.call('POST', '/api/users', { username: 'dani', password: PASS, role: 'member', projects: [A.id, { project_id: B.id, role: 'manager' }, 'no-existe'] });
  assert.equal(r.status, 201);
  const dani = await login('dani');
  assert.deepEqual((await dani.call('GET', '/api/auth/me')).data.projects.map((p) => [p.id, p.role]).sort(), [[A.id, 'member'], [B.id, 'manager']].sort());
  await admin.call('DELETE', `/api/users/${r.data.id}`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_members WHERE user_id = ?').get(r.data.id).n, 0);
});

test('un administrador sigue viendo todo, y los datos globales (agentes, expertos) son de lectura para todos', async () => {
  assert.ok((await admin.call('GET', '/api/tickets')).data.length >= 2);
  assert.ok((await admin.call('GET', '/api/connectors')).data.length >= 3);
  assert.equal((await ana.call('GET', '/api/agents')).status, 200);
  assert.equal((await ana.call('GET', '/api/experts')).status, 200);
  assert.equal((await ana.call('PATCH', '/api/agents/docs', { title: 'x' })).status, 403);
  assert.equal((await ana.call('GET', '/api/events')).status, 403);
  assert.equal((await ana.call('GET', '/api/backup')).status, 403);
});
