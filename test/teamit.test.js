import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam, DEFAULT_TEAM } from '../src/seed.js';
import { mockRuntime, parseDelegation } from '../src/runner.js';
import { createApp } from '../src/server.js';

let db, server, base;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  server = createApp({ db, runtime: mockRuntime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test('migrar dos veces no falla y el equipo se crea una sola vez', () => {
  migrate(db);
  assert.equal(seedDefaultTeam(db), 0);
  const { data } = { data: db.prepare('SELECT COUNT(*) AS n FROM agents').get() };
  assert.equal(Number(data.n), DEFAULT_TEAM.length);
});

test('todos los responsables existen y hay un unico jefe raiz', () => {
  const agents = db.prepare('SELECT id, manager_id FROM agents').all();
  const ids = new Set(agents.map((a) => a.id));
  assert.ok(agents.every((a) => a.manager_id === null || ids.has(a.manager_id)));
  assert.equal(agents.filter((a) => a.manager_id === null).length, 1);
});

test('crear ticket sin agente va a backlog; con agente va a todo', async () => {
  const a = await call('POST', '/api/tickets', { title: 'Revisar backups' });
  assert.equal(a.status, 201);
  assert.equal(a.data.status, 'backlog');
  const b = await call('POST', '/api/tickets', { title: 'VPN caida', assignee_id: 'redes', priority: 'urgent' });
  assert.equal(b.data.status, 'todo');
});

test('validaciones: titulo vacio, prioridad y agente inexistentes', async () => {
  assert.equal((await call('POST', '/api/tickets', { title: '  ' })).status, 400);
  assert.equal((await call('POST', '/api/tickets', { title: 'x', priority: 'ya' })).status, 400);
  assert.equal((await call('POST', '/api/tickets', { title: 'x', assignee_id: 'nadie' })).status, 400);
});

test('ejecutar un ticket deja comentario del agente y pasa a revision', async () => {
  const t = await call('POST', '/api/tickets', { title: 'Parche de seguridad', assignee_id: 'sysadmin' });
  const run = await call('POST', `/api/tickets/${t.data.id}/run`);
  assert.equal(run.status, 200);
  assert.equal(run.data.status, 'succeeded');
  assert.equal(run.data.ticket.status, 'review');
  assert.equal(run.data.ticket.comments.at(-1).author, 'sysadmin');
  assert.equal(run.data.ticket.runs.length, 1);
});

test('no se puede ejecutar un ticket sin agente', async () => {
  const t = await call('POST', '/api/tickets', { title: 'Sin dueno' });
  assert.equal((await call('POST', `/api/tickets/${t.data.id}/run`)).status, 409);
});

test('un fallo del agente deja el ticket bloqueado', async () => {
  const failing = createApp({
    db,
    runtime: async () => {
      throw new Error('boom');
    },
  });
  await new Promise((r) => failing.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${failing.address().port}`;
  const t = await call('POST', '/api/tickets', { title: 'Fallara', assignee_id: 'seguridad' });
  const res = await fetch(`${url}/api/tickets/${t.data.id}/run`, { method: 'POST' });
  const data = await res.json();
  failing.close();
  assert.equal(data.status, 'failed');
  assert.equal(data.ticket.status, 'blocked');
});

test('PATCH cambia estado y rechaza valores invalidos', async () => {
  const t = await call('POST', '/api/tickets', { title: 'Cerrar' });
  const ok = await call('PATCH', `/api/tickets/${t.data.id}`, { status: 'done' });
  assert.equal(ok.data.status, 'done');
  assert.equal((await call('PATCH', `/api/tickets/${t.data.id}`, { status: 'raro' })).status, 400);
});

test('el panel se sirve y no se sale del directorio publico', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Teamit/);
  const escape = await fetch(base + '/..%2fpackage.json');
  assert.notEqual(escape.status, 200);
});

test('el IT Manager delega en sus reportes y se crean subtickets', async () => {
  const plan = [
    { assignee_id: 'redes', title: 'Revisar VPN', priority: 'high' },
    { assignee_id: 'soporte-n1', title: 'No es reporte directo' },
    { assignee_id: 'sysadmin', title: '  ' },
  ];
  const text = 'Plan.\n```delegar\n' + JSON.stringify(plan) + '\n```';
  const app = createApp({ db, runtime: async () => text });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${app.address().port}`;
  const t = await call('POST', '/api/tickets', { title: 'Migracion', assignee_id: 'it-manager' });
  const res = await (await fetch(`${url}/api/tickets/${t.data.id}/run`, { method: 'POST' })).json();
  app.close();
  assert.equal(res.subtickets.length, 1);
  assert.equal(res.ticket.subtickets[0].assignee_id, 'redes');
  assert.equal(res.ticket.subtickets[0].priority, 'high');
  assert.equal(res.ticket.subtickets[0].status, 'todo');
  const child = await call('GET', `/api/tickets/${res.ticket.subtickets[0].id}`);
  assert.equal(child.data.parent_id, t.data.id);
});

test('parseDelegation ignora bloques ausentes o JSON roto', () => {
  assert.deepEqual(parseDelegation('sin bloque'), []);
  assert.deepEqual(parseDelegation('```delegar\nno json\n```'), []);
});

test('un agente sin equipo no delega aunque lo intente', async () => {
  const text = '```delegar\n[{"assignee_id":"redes","title":"x"}]\n```';
  const app = createApp({ db, runtime: async () => text });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${app.address().port}`;
  const t = await call('POST', '/api/tickets', { title: 'N1', assignee_id: 'soporte-n1' });
  const res = await (await fetch(`${url}/api/tickets/${t.data.id}/run`, { method: 'POST' })).json();
  app.close();
  assert.equal(res.subtickets.length, 0);
});
