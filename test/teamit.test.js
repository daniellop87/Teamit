import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam, DEFAULT_TEAM } from '../src/seed.js';
import { mockRuntime, parseDelegation, projectWorkdir } from '../src/runner.js';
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

test('proyectos independientes: cada uno ve los conectores compartidos y solo los suyos', async () => {
  const a = (await call('POST', '/api/projects', { name: 'Proyecto A' })).data;
  const b = (await call('POST', '/api/projects', { name: 'Proyecto B' })).data;
  const shared = await call('POST', '/api/connectors', { name: 'BookStack', type: 'bookstack', scope: 'shared', config: { url: 'https://wiki.example.com' } });
  const onlyA = await call('POST', '/api/connectors', { name: 'M365 A', type: 'm365', scope: 'project', project_id: a.id, secret_env: 'M365_A_TOKEN' });
  assert.equal(shared.status, 201);
  assert.equal(onlyA.status, 201);
  const namesOf = async (p) => (await call('GET', `/api/projects/${p.id}/connectors`)).data.map((c) => c.name).sort();
  assert.deepEqual(await namesOf(a), ['BookStack', 'M365 A']);
  assert.deepEqual(await namesOf(b), ['BookStack']);
  // Se puede cambiar el alcance de un conector: de proyecto a compartido y viceversa.
  const widened = await call('PATCH', `/api/connectors/${onlyA.data.id}`, { scope: 'shared' });
  assert.equal(widened.data.project_id, null);
  assert.deepEqual(await namesOf(b), ['BookStack', 'M365 A']);
  const narrowed = await call('PATCH', `/api/connectors/${onlyA.data.id}`, { scope: 'project', project_id: b.id });
  assert.equal(narrowed.data.project_id, b.id);
  assert.deepEqual(await namesOf(a), ['BookStack']);
  // Desactivar un conector lo quita de los proyectos.
  await call('PATCH', `/api/connectors/${shared.data.id}`, { enabled: false });
  assert.deepEqual(await namesOf(a), []);
});

test('validaciones de conectores: alcance, proyecto y secreto', async () => {
  assert.equal((await call('POST', '/api/connectors', { name: 'x', type: 'y', scope: 'project' })).status, 400);
  assert.equal((await call('POST', '/api/connectors', { name: 'x', type: 'y', scope: 'project', project_id: 'nope' })).status, 400);
  assert.equal((await call('POST', '/api/connectors', { name: 'x', type: 'y', scope: 'otro' })).status, 400);
  // secret_env es el nombre de una variable, nunca el valor del secreto
  assert.equal((await call('POST', '/api/connectors', { name: 'x', type: 'y', secret_env: 'sk-abc123 secreto' })).status, 400);
});

test('el agente solo recibe los conectores y secretos de su proyecto', async () => {
  process.env.SECRETO_P1 = 'valor-p1';
  process.env.SECRETO_P2 = 'valor-p2';
  const p1 = (await call('POST', '/api/projects', { name: 'P1' })).data;
  const p2 = (await call('POST', '/api/projects', { name: 'P2' })).data;
  await call('POST', '/api/connectors', { name: 'Con P1', type: 't', scope: 'project', project_id: p1.id, secret_env: 'SECRETO_P1' });
  await call('POST', '/api/connectors', { name: 'Con P2', type: 't', scope: 'project', project_id: p2.id, secret_env: 'SECRETO_P2' });
  let seen;
  const app = createApp({ db, runtime: async (prompt, _agent, ctx) => ((seen = { prompt, ctx }), 'ok') });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const t = await call('POST', '/api/tickets', { title: 'En P1', assignee_id: 'sysadmin', project_id: p1.id });
  await fetch(`http://127.0.0.1:${app.address().port}/api/tickets/${t.data.id}/run`, { method: 'POST' });
  app.close();
  assert.match(seen.prompt, /Con P1/);
  assert.doesNotMatch(seen.prompt, /Con P2/);
  assert.doesNotMatch(seen.prompt, /valor-p1/); // el prompt nombra la variable, no el valor
  assert.deepEqual(seen.ctx.env, { SECRETO_P1: 'valor-p1' });
  assert.equal(seen.ctx.project.id, p1.id);
});

test('tickets filtrables por proyecto y los subtickets heredan el proyecto', async () => {
  const p = (await call('POST', '/api/projects', { name: 'P3' })).data;
  const text = '```delegar\n[{"assignee_id":"redes","title":"sub"}]\n```';
  const app = createApp({ db, runtime: async () => text });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const t = await call('POST', '/api/tickets', { title: 'Padre', assignee_id: 'it-manager', project_id: p.id });
  const res = await (await fetch(`http://127.0.0.1:${app.address().port}/api/tickets/${t.data.id}/run`, { method: 'POST' })).json();
  app.close();
  const list = (await call('GET', `/api/tickets?project_id=${p.id}`)).data;
  assert.equal(list.length, 2);
  assert.ok(list.every((x) => x.project_id === p.id));
  assert.equal(res.subtickets.length, 1);
  assert.equal((await call('POST', '/api/tickets', { title: 'x', project_id: 'nope' })).status, 400);
});

test('workdir de proyecto: relativo y nunca fuera de la base', async () => {
  assert.equal((await call('POST', '/api/projects', { name: 'W', workdir: '../fuera' })).status, 400);
  assert.equal((await call('POST', '/api/projects', { name: 'W', workdir: '/etc' })).status, 400);
  assert.equal((await call('POST', '/api/projects', { name: 'W', workdir: 'cliente-a/web' })).status, 201);
  assert.equal(projectWorkdir({ workdir: 'a/b' }, '/base'), '/base/a/b');
  assert.throws(() => projectWorkdir({ workdir: '../x' }, '/base'));
});
