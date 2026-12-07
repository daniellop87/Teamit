// Estos tests no tratan de la auditoria: la puerta de auditoria se prueba en audit.test.js.
process.env.TEAMIT_REQUIRE_AUDIT = '0';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam, DEFAULT_TEAM } from '../src/seed.js';
import { mockRuntime, parseDelegation, projectWorkdir } from '../src/runner.js';
import { createApp } from '../src/server.js';

let db, server, base;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  server = createApp({ insecureNoAuth: true, db, runtime: mockRuntime });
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
    insecureNoAuth: true, db,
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
  const app = createApp({ insecureNoAuth: true, db, runtime: async () => text });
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
  const app = createApp({ insecureNoAuth: true, db, runtime: async () => text });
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
  const app = createApp({ insecureNoAuth: true, db, runtime: async (prompt, _agent, ctx) => ((seen = { prompt, ctx }), 'ok') });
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
  const app = createApp({ insecureNoAuth: true, db, runtime: async () => text });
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
  assert.equal(projectWorkdir({ workdir: 'a/b' }, '/base'), resolve('/base', 'a', 'b'));
  assert.throws(() => projectWorkdir({ workdir: '../x' }, '/base'));
});

async function appWith(runtime, fetchImpl) {
  const app = createApp({ insecureNoAuth: true, db, runtime, fetch: fetchImpl });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${app.address().port}`;
  const run = async (id) => (await fetch(`${url}/api/tickets/${id}/run`, { method: 'POST' })).json();
  return { app, run };
}

test('alta de expertos: fuentes https, prompt con reglas y departamento expertos', async () => {
  const r = await call('POST', '/api/experts', {
    name: 'Experto PostgreSQL', technology: 'PostgreSQL',
    sources: [{ name: 'Docs', url: 'https://www.postgresql.org/docs/' }, 'https://wiki.postgresql.org/'],
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.department, 'expertos');
  assert.equal(r.data.kind, 'expert');
  assert.equal(r.data.manager_id, 'it-manager');
  assert.equal(r.data.sources.length, 2);
  assert.match(r.data.system_prompt, /documentaci[oó]n oficial/);
  assert.match(r.data.system_prompt, /postgresql\.org/);
  assert.equal((await call('POST', '/api/experts', { name: 'x', technology: 'y', sources: ['http://inseguro.com'] })).status, 400);
  assert.equal((await call('POST', '/api/experts', { name: 'x', technology: 'y', sources: ['no-url'] })).status, 400);
  assert.equal((await call('POST', '/api/experts', { name: 'x' })).status, 400);
  const upd = await call('PATCH', `/api/experts/${r.data.id}`, { web_search: true });
  assert.equal(upd.data.web_search, true);
  assert.equal((await call('GET', '/api/experts')).data.some((e) => e.id === r.data.id), true);
  assert.equal((await call('PATCH', '/api/experts/sysadmin', { web_search: true })).status, 404); // no es experto
});

test('el experto recibe fuentes, fecha y solo permisos web de sus dominios oficiales', async () => {
  const e = (await call('POST', '/api/experts', { name: 'Experto Figma', technology: 'Figma', sources: ['https://help.figma.com/'], web_search: true })).data;
  let seen;
  const { app, run } = await appWith(async (prompt, agent, ctx) => ((seen = { prompt, agent, ctx }), 'ok'));
  const t = await call('POST', '/api/tickets', { title: 'Revisar tokens', assignee_id: e.id });
  await run(t.data.id);
  app.close();
  assert.match(seen.prompt, new RegExp(new Date().toISOString().slice(0, 10)));
  assert.match(seen.prompt, /help\.figma\.com/);
  assert.deepEqual(seen.ctx.tools, ['WebFetch(domain:help.figma.com)', 'WebSearch']);
  // un agente normal no recibe herramientas web
  let core;
  const second = await appWith(async (_p, _a, ctx) => ((core = ctx), 'ok'));
  const t2 = await call('POST', '/api/tickets', { title: 'x', assignee_id: 'sysadmin' });
  await second.run(t2.data.id);
  second.app.close();
  assert.deepEqual(core.tools, []);
});

test('canal de mejoras: el experto propone, solo sobre conectores de su proyecto, sin duplicados y con entrega por webhook', async () => {
  const pa = (await call('POST', '/api/projects', { name: 'Diseno A' })).data;
  const pb = (await call('POST', '/api/projects', { name: 'Diseno B' })).data;
  process.env.DISENO_TOKEN = 'tok-123';
  const tool = (await call('POST', '/api/connectors', {
    name: 'Herramienta Diseno', type: 'design', scope: 'project', project_id: pa.id,
    secret_env: 'DISENO_TOKEN', config: { improvements_webhook: 'https://diseno.example.com/hooks/mejoras' },
  })).data;
  const other = (await call('POST', '/api/connectors', { name: 'Herramienta B', type: 'design', scope: 'project', project_id: pb.id })).data;
  const e = (await call('POST', '/api/experts', { name: 'Experto UX', technology: 'Accesibilidad web', sources: ['https://www.w3.org/WAI/'] })).data;
  const plan = [
    { connector: 'Herramienta Diseno', title: 'Exportar tokens de color', description: 'd', rationale: 'WCAG 2.2', sources: ['https://www.w3.org/TR/WCAG22/', 'http://mal.example.com'], priority: 'high' },
    { connector: 'Herramienta Diseno', title: '  exportar TOKENS de color ' }, // duplicado
    { connector: other.id, title: 'No visible en este proyecto' },
    { connector: 'inexistente', title: 'Nada' },
  ];
  const text = 'Informe.\n```mejora\n' + JSON.stringify(plan) + '\n```';
  const calls = [];
  const fakeFetch = async (url, init) => (calls.push({ url, init }), { ok: true, status: 200 });
  const { app, run } = await appWith(async () => text, fakeFetch);
  const t = await call('POST', '/api/tickets', { title: 'Auditar la herramienta', assignee_id: e.id, project_id: pa.id });
  const res = await run(t.data.id);
  app.close();
  assert.equal(res.improvements.length, 1);
  const list = (await call('GET', `/api/connectors/${tool.id}/improvements`)).data;
  assert.equal(list.length, 1);
  assert.equal(list[0].author, e.id);
  assert.equal(list[0].priority, 'high');
  assert.deepEqual(list[0].sources, ['https://www.w3.org/TR/WCAG22/']);
  assert.equal(list[0].ticket_id, t.data.id);
  assert.ok(list[0].delivered_at);
  assert.equal((await call('GET', `/api/connectors/${other.id}/improvements`)).data.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://diseno.example.com/hooks/mejoras');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok-123');
  assert.equal(JSON.parse(calls[0].init.body).request.title, 'Exportar tokens de color');
  // las personas tambien pueden solicitar y cambiar el estado
  const done = await call('PATCH', `/api/improvements/${list[0].id}`, { status: 'done' });
  assert.equal(done.data.status, 'done');
  assert.equal((await call('PATCH', `/api/improvements/${list[0].id}`, { status: 'raro' })).status, 400);
  assert.equal((await call('GET', `/api/improvements?status=open&connector_id=${tool.id}`)).data.length, 0);
});

test('fallo del webhook: la solicitud se guarda y registra el error; se puede reintentar', async () => {
  const c = (await call('POST', '/api/connectors', { name: 'Tool Hook', type: 'design', scope: 'shared', config: { improvements_webhook: 'https://x.example.com/h' } })).data;
  assert.equal((await call('POST', '/api/connectors', { name: 'm', type: 'd', config: { improvements_webhook: 'ftp://x' } })).status, 400);
  const bad = createApp({ insecureNoAuth: true, db, runtime: mockRuntime, fetch: async () => ({ ok: false, status: 500 }) });
  await new Promise((r) => bad.listen(0, '127.0.0.1', r));
  const u = `http://127.0.0.1:${bad.address().port}`;
  const r = await (await fetch(`${u}/api/improvements`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connector_id: c.id, title: 'Atajos de teclado' }) })).json();
  assert.equal(r.delivered_at, null);
  assert.equal(r.delivery_error, 'HTTP 500');
  assert.equal(r.author, 'humano');
  const dup = await fetch(`${u}/api/improvements`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connector_id: c.id, title: 'atajos de teclado' }) });
  assert.equal(dup.status, 409);
  bad.close();
  const good = createApp({ insecureNoAuth: true, db, runtime: mockRuntime, fetch: async () => ({ ok: true, status: 200 }) });
  await new Promise((x) => good.listen(0, '127.0.0.1', x));
  const retry = await (await fetch(`http://127.0.0.1:${good.address().port}/api/improvements/${r.id}/deliver`, { method: 'POST' })).json();
  good.close();
  assert.equal(retry.delivered, true);
  assert.ok(retry.request.delivered_at);
});

test('agentes base: alta con rol, edicion de prompt y organigrama sin ciclos', async () => {
  const a = await call('POST', '/api/agents', { name: 'DBA', title: 'Administrador de bases de datos', department: 'infraestructura', manager_id: 'sysadmin', role: 'Administras bases de datos.' });
  assert.equal(a.status, 201);
  assert.match(a.data.system_prompt, /supervisi[oó]n humana/); // hereda el preambulo de seguridad
  assert.match(a.data.system_prompt, /Administras bases de datos/);
  assert.equal(a.data.kind, 'core');
  const b = await call('POST', '/api/agents', { name: 'DBA Jr', title: 'Junior', department: 'infraestructura', manager_id: a.data.id, role: 'Ayudas.' });
  // ciclo: el DBA no puede colgar de su propio subordinado
  assert.equal((await call('PATCH', `/api/agents/${a.data.id}`, { manager_id: b.data.id })).status, 400);
  assert.equal((await call('PATCH', `/api/agents/${a.data.id}`, { manager_id: a.data.id })).status, 400);
  const upd = await call('PATCH', `/api/agents/${a.data.id}`, { title: 'DBA senior', system_prompt: 'Nuevo prompt.' });
  assert.equal(upd.data.title, 'DBA senior');
  assert.equal(upd.data.system_prompt, 'Nuevo prompt.');
  assert.equal((await call('POST', '/api/agents', { name: 'x', title: 'x', department: 'inventado', manager_id: 'sysadmin', role: 'r' })).status, 400);
  assert.equal((await call('POST', '/api/agents', { name: 'x', title: 'x', department: 'direccion', manager_id: 'nadie', role: 'r' })).status, 400);
  // con equipo a cargo no se borra; sin nada si
  assert.equal((await call('DELETE', `/api/agents/${a.data.id}`)).status, 409);
  assert.equal((await call('DELETE', `/api/agents/${b.data.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/agents/${a.data.id}`)).status, 200);
});

test('el responsable raiz esta protegido y los expertos no se editan por /agents', async () => {
  assert.equal((await call('DELETE', '/api/agents/it-manager')).status, 409);
  assert.equal((await call('PATCH', '/api/agents/it-manager', { manager_id: 'sysadmin' })).status, 400);
  const e = (await call('POST', '/api/experts', { name: 'Experto Ciclo', technology: 'X', sources: [] })).data;
  assert.equal((await call('PATCH', `/api/agents/${e.id}`, { title: 'x' })).status, 409);
  assert.equal((await call('PATCH', `/api/experts/${e.id}`, { manager_id: e.id })).status, 400);
  const sub = (await call('POST', '/api/experts', { name: 'Sub', technology: 'Y', sources: [], manager_id: e.id })).data;
  assert.equal((await call('PATCH', `/api/experts/${e.id}`, { manager_id: sub.id })).status, 400);
  assert.equal((await call('DELETE', `/api/experts/${e.id}`)).status, 409); // tiene un subordinado
});

test('un agente con tickets no se puede borrar', async () => {
  const a = (await call('POST', '/api/agents', { name: 'Temporal', title: 't', department: 'direccion', manager_id: 'it-manager', role: 'r' })).data;
  await call('POST', '/api/tickets', { title: 'Del temporal', assignee_id: a.id });
  assert.equal((await call('DELETE', `/api/agents/${a.id}`)).status, 409);
});

test('configuracion editable: proyecto y conector (config, secreto, webhook)', async () => {
  const p = (await call('POST', '/api/projects', { name: 'Editable' })).data;
  const up = await call('PATCH', `/api/projects/${p.id}`, { name: 'Editado', description: 'desc', workdir: 'carpeta/sub' });
  assert.equal(up.data.workdir, 'carpeta/sub');
  assert.equal((await call('PATCH', `/api/projects/${p.id}`, { workdir: null })).data.workdir, null);
  const c = (await call('POST', '/api/connectors', { name: 'Conf', type: 'design', scope: 'shared' })).data;
  const upd = await call('PATCH', `/api/connectors/${c.id}`, { name: 'Conf 2', config: { improvements_webhook: 'https://h.example.com/x', region: 'eu' }, secret_env: 'CONF_TOKEN' });
  assert.equal(upd.data.config.region, 'eu');
  assert.equal(upd.data.secret_env, 'CONF_TOKEN');
  assert.equal((await call('PATCH', `/api/connectors/${c.id}`, { secret_env: null })).data.secret_env, null);
  assert.equal((await call('PATCH', `/api/connectors/${c.id}`, { config: [] })).status, 400);
});
