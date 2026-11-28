import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { escalateOverdue, slaHours, watchdogOnce } from '../src/runner.js';
import { createApp } from '../src/server.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
let db, server, base;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  server = createApp({ insecureNoAuth: true, db, runtime: async () => 'ok' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });

async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}
const H = 3_600_000;

test('SLA por prioridad desde TEAMIT_SLA_HOURS; sin configurar no hay fecha limite por defecto', async () => {
  assert.equal(slaHours('urgent', {}), null);
  assert.equal(slaHours('urgent', { TEAMIT_SLA_HOURS: 'urgent:4, high:24,medium:72,low:168' }), 4);
  assert.equal(slaHours('low', { TEAMIT_SLA_HOURS: 'urgent:4,high:24' }), null);
  assert.equal(slaHours('high', { TEAMIT_SLA_HOURS: 'high:abc' }), null);
  const none = (await call('POST', '/api/tickets', { title: 'Sin SLA', priority: 'urgent' })).data;
  assert.equal(none.due_at, null);
  process.env.TEAMIT_SLA_HOURS = 'urgent:4,high:24';
  try {
    const t0 = Date.now();
    const urgent = (await call('POST', '/api/tickets', { title: 'Con SLA', priority: 'urgent' })).data;
    assert.ok(Math.abs(urgent.due_at - (t0 + 4 * H)) < 5000);
    assert.equal((await call('POST', '/api/tickets', { title: 'Sin SLA para media', priority: 'medium' })).data.due_at, null);
    // una fecha explicita manda sobre el SLA
    const explicit = Date.now() + 2 * H;
    assert.equal((await call('POST', '/api/tickets', { title: 'Explicita', priority: 'urgent', due_at: explicit })).data.due_at, explicit);
  } finally { delete process.env.TEAMIT_SLA_HOURS; }
});

test('la fecha limite acepta milisegundos o fecha ISO, y rechaza lo invalido o ya pasado al crear', async () => {
  const iso = new Date(Date.now() + 5 * H).toISOString();
  assert.equal((await call('POST', '/api/tickets', { title: 'ISO', due_at: iso })).data.due_at, Date.parse(iso));
  assert.equal((await call('POST', '/api/tickets', { title: 'Mala', due_at: 'manana' })).status, 400);
  assert.equal((await call('POST', '/api/tickets', { title: 'Pasada', due_at: Date.now() - H })).status, 400);
  assert.equal((await call('POST', '/api/tickets', { title: 'Lejana', due_at: Date.now() + 50 * 365 * 86_400_000 })).status, 400);
  const t = (await call('POST', '/api/tickets', { title: 'Editable' })).data;
  assert.equal((await call('PATCH', `/api/tickets/${t.id}`, { due_at: iso })).data.due_at, Date.parse(iso));
  assert.equal((await call('PATCH', `/api/tickets/${t.id}`, { due_at: null })).data.due_at, null);
  assert.equal((await call('PATCH', `/api/tickets/${t.id}`, { due_at: 'nunca' })).status, 400);
});

test('el vigilante marca el SLA vencido una sola vez (comentario, evento y aviso) y vuelve a vigilar si se amplia', async () => {
  const t = (await call('POST', '/api/tickets', { title: 'Se vence', assignee_id: 'docs', priority: 'low', due_at: Date.now() + 1000 })).data;
  const done = (await call('POST', '/api/tickets', { title: 'Ya cerrado', priority: 'low', due_at: Date.now() + 1000 })).data;
  await call('PATCH', `/api/tickets/${done.id}`, { status: 'done' });
  const later = Date.now() + 5000;
  assert.equal(watchdogOnce(db, Date.now()).overdue, 0, 'aun no ha vencido');
  const r = watchdogOnce(db, later);
  assert.equal(r.overdue, 1, 'el cerrado no cuenta');
  const d = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(d.sla_breached_at, later);
  assert.match(d.comments.at(-1).body, /SLA vencido/);
  assert.equal(d.comments.at(-1).author, 'sistema');
  const ev = (await call('GET', '/api/events?type=sla_breached')).data;
  assert.equal(ev.filter((e) => e.entity_id === t.id).length, 1);
  assert.equal(watchdogOnce(db, later + 1000).overdue, 0, 'una sola vez');
  // al ampliar la fecha vuelve a vigilarse
  await call('PATCH', `/api/tickets/${t.id}`, { due_at: Date.now() + 10 * H });
  assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.sla_breached_at, null);
  escalateOverdue(db, Date.now() + 11 * H);
  assert.ok((await call('GET', `/api/tickets/${t.id}`)).data.sla_breached_at, 'vence otra vez con la fecha nueva');
});

test('el vigilante tambien recupera ejecuciones huerfanas y las estadisticas cuentan vencidos y proximos', async () => {
  const t = (await call('POST', '/api/tickets', { title: 'Huerfano', assignee_id: 'redes', priority: 'low' })).data;
  db.prepare("UPDATE tickets SET status = 'in_progress' WHERE id = ?").run(t.id);
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at) VALUES ('orf-sla', ?, 'redes', 'running', ?)").run(t.id, Date.now());
  assert.equal(watchdogOnce(db).recovered, 1);
  assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.status, 'blocked');
  const a = (await call('POST', '/api/tickets', { title: 'Vence pronto', due_at: Date.now() + 2 * H })).data;
  db.prepare("INSERT INTO tickets (id, title, status, priority, project_id, due_at, created_at, updated_at) VALUES ('vencido-x', 'Vencido', 'todo', 'low', 'general', ?, 1, 1)").run(Date.now() - H);
  const st = (await call('GET', '/api/stats?project_id=general')).data;
  assert.ok(st.sla.overdue >= 1);
  assert.ok(st.sla.due_soon >= 1);
  assert.ok(a.id);
});
