// «Que el equipo me quite trabajo»: la Bandeja sin repetidos ni avisos de otras personas, lo de un proyecto junto, las
// preguntas que un compañero sabe contestar a ese compañero y nada aprobado por la limpieza. Sin modelo ni conectores.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createWork } from '../src/work.js';
import { correctOwner, findSameOpen, sameSubject, selfNames } from '../src/avisos_same.js';
import { cleanupInbox, cleanupOnUpgrade } from '../src/inbox_cleanup.js';
import { buildInbox, groupByWork } from '../src/inbox.js';
import { makeAccess } from '../src/access.js';
import { knownSelves } from '../src/watch.js';
import { sendMessages, teamFirstTarget } from '../src/messaging.js';
import { autoApproves } from '../src/autonomy.js';

let db, user, work;
const now = Date.now();
let seq = 0;

function aviso({ watch = 'wp', title, client = '', owner = null, mine = undefined, severity = 'normal', keep = false }) {
  const id = randomUUID();
  const brief = { client, ...(owner ? { owner } : {}), ...(mine === undefined ? {} : { mine, owner_kind: mine ? 'user' : 'other' }) };
  seq += 1;
  db.prepare(`INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, brief, created_at, check_snapshot)
    VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`).run(id, watch, `k${seq}`, severity, title, JSON.stringify(brief), now - seq * 1000, keep ? '{"keep":true}' : '{}');
  return id;
}
const item = (id) => db.prepare('SELECT * FROM watch_items WHERE id = ?').get(id);

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'dani', 'x', 'admin', 1)").run();
  user = db.prepare("SELECT id, username, role FROM users WHERE id = 'u1'").get();
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wp', 'Proyectos y tareas', 'x', 30, 1, 'dani', 1, 1)").run();
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wm', 'Mis tickets', 'x', 30, 1, 'dani', 1, 1)").run();
  work = createWork(db, { projectId: 'general', name: 'Agora', client: 'Agora', createdBy: 'dani' });
});

test('quién es la persona: su ficha de Personas manda; si no, el responsable que más se repite en sus «Mis …»', () => {
  for (let i = 0; i < 4; i++) aviso({ watch: 'wm', title: `Ticket ${i}`, owner: 'Daniel López', mine: true });
  aviso({ watch: 'wp', title: 'Otro', owner: 'Victor Alonso', mine: true });
  assert.deepEqual(selfNames(db, user), ['Daniel López']);
  // Los avisos «suyos» que el modelo marcó mal ya no enseñan a Teamit que la persona es Víctor.
  assert.deepEqual(knownSelves(db, 'dani'), ['Daniel López']);
  db.prepare("INSERT INTO team_people (id, name, user_id, gestion_name, created_at, updated_at) VALUES ('p1', 'Dani', 'u1', 'Daniel López', 1, 1)").run();
  assert.deepEqual(selfNames(db, user).sort(), ['Dani', 'Daniel López']);
});

test('«tuyo» solo si el responsable es la persona: el de un compañero pasa al equipo', () => {
  const selves = ['Daniel López'];
  assert.equal(correctOwner({ owner: 'Victor Alonso', mine: true, owner_kind: 'user' }, selves).owner_kind, 'other');
  assert.equal(correctOwner({ owner: 'Daniel Lopez', mine: true, owner_kind: 'user' }, selves).mine, true);
  assert.equal(correctOwner({ owner: 'Victor Alonso y Daniel López', mine: true }, selves).mine, true);
  // Sin saber quién es la persona, no se toca.
  assert.equal(correctOwner({ owner: 'Victor Alonso', mine: true }, []).mine, true);
});

test('lo mismo: mismo asunto y de quién o de qué habla; no basta con compartir palabras genéricas', () => {
  const s = (a, b) => sameSubject({ title: a }, { title: b });
  assert.ok(s('Bautermic: 5 servidores caídos, sin asignar, 10d', '13 servidores BAUTERMIC caídos desde hace 8 días'));
  assert.ok(s('Proyecto AGORA: 21 tareas paradas desde julio', 'AGORA: plan de red parado 5.5 meses (desde junio)'));
  assert.ok(!s('Garriga OiS: 72 tareas sin clasificar', 'Daniel Díez: 38 tareas IN PROGRESS sin clasificar'));
  assert.ok(!s('Vytrus: agregar atributos M365', 'CODECOL M365: 89% avance'));
  assert.ok(!sameSubject({ title: 'Servidores caídos', client: 'Bautermic' }, { title: 'Servidores caídos', client: 'Aspasios' }));
});

test('al llegar: un aviso igual a uno abierto (de cualquier vigilancia) se encuentra para refrescarlo', () => {
  aviso({ watch: 'wp', title: 'Bautermic: 5 servidores caídos, sin asignar', client: 'Bautermic' });
  assert.ok(findSameOpen(db, 'dani', { title: '11 servidores caídos sin asignar en BAUTERMIC', client: 'Bautermic' }));
  assert.equal(findSameOpen(db, 'dani', { title: 'CROXY: respuesta pendiente de deadlines', client: 'CROXY' }), null);
  // Dos parecidos de la misma revisión son dos avisos (uno por persona…): no se juntan entre sí.
  db.prepare("INSERT INTO watch_runs (id, watch_id, agent_id, status, started_at) VALUES ('r1', 'wp', 'it-manager', 'ok', 1)").run();
  db.prepare("UPDATE watch_items SET run_id = 'r1'").run();
  assert.equal(findSameOpen(db, 'dani', { title: '11 servidores caídos sin asignar en BAUTERMIC', client: 'Bautermic' }, { exceptRun: 'r1' }), null);
});

test('Revisar y limpiar: junta repetidos, pasa al equipo lo de otros, respeta lo recuperado y se puede ver antes', () => {
  for (let i = 0; i < 3; i++) aviso({ watch: 'wm', title: `Incidencia ${i} de correo`, owner: 'Daniel López', mine: true });
  const main = aviso({ title: 'Bautermic: 5 servidores caídos, sin asignar', client: 'Bautermic', severity: 'urgent' });
  const dup1 = aviso({ title: '11 servidores caídos sin asignar en BAUTERMIC', client: 'Bautermic' });
  const kept = aviso({ title: '13 servidores BAUTERMIC caídos desde hace 8 días', client: 'Bautermic', keep: true });
  const victor = aviso({ watch: 'wm', title: 'CROXY: 3 tareas sin estimar', client: 'CROXY', owner: 'Victor Alonso', mine: true });
  const mineReal = aviso({ watch: 'wm', title: 'Reclamación SLA Microsoft', client: 'BandIT', owner: 'Daniel López', mine: true, severity: 'urgent' });

  const dry = cleanupInbox(db, user, { dry: true });
  assert.ok(dry.closed.some((c) => c.id === dup1));
  assert.equal(item(dup1).status, 'new', 'en seco no cambia nada');

  const r = cleanupInbox(db, user);
  assert.equal(item(dup1).status, 'resolved');
  assert.match(item(dup1).resolved_reason, /Repetido/);
  assert.equal(item(main).status, 'new', 'se queda el más grave');
  assert.equal(item(kept).status, 'new', 'lo que la persona recuperó no se vuelve a retirar');
  assert.equal(item(victor).scope, 'team');
  assert.ok(r.rescoped.some((x) => x.id === victor));
  assert.equal(item(mineReal).status, 'new');
  assert.equal(r.remaining[0].severity, 'urgent', 'lo que queda, lo más importante primero');
  assert.ok(!r.remaining.some((x) => x.id === victor));
});

test('Revisar y limpiar nunca aprueba: un plan pendiente de una tarea abierta sigue pendiente; el de una tarea cerrada se cancela', () => {
  const mk = (status) => {
    const t = randomUUID();
    db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'T', '', ?, 'high', 'sysadmin', 'general', 1, 1)").run(t, status);
    const a = randomUUID();
    db.prepare("INSERT INTO approvals (id, ticket_id, project_id, agent_id, plan_run_id, plan_text, plan_hash, ticket_hash, status, created_at, expires_at) VALUES (?, ?, 'general', 'sysadmin', ?, 'p', 'h', 'h', 'pending', 1, ?)").run(a, t, randomUUID(), now + 3_600_000);
    return a;
  };
  const open = mk('in_progress');
  const closed = mk('done');
  cleanupInbox(db, user);
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(open).status, 'pending');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(closed).status, 'cancelled');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'approved'").get().n, 0);
});

test('una pregunta del proyecto que el equipo ya contestó en una consulta terminada se cierra', () => {
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, work_id, created_at, updated_at) VALUES ('c1', ?, 'netdom query fsmo SRVDCAG01 roles FSMO', 'done', 'medium', 'sysadmin', 'general', ?, 1, 1)")
    .run('Consulta de Analista: quién ejecuta netdom query fsmo en SRVDCAG01', work.id);
  const n = randomUUID();
  db.prepare("INSERT INTO work_notes (id, work_id, kind, title, body, status, created_at, importance, key) VALUES (?, ?, 'pregunta', '¿Quién ejecuta netdom query fsmo en SRVDCAG01?', 'Para confirmar los roles FSMO', 'open', 1, 60, 'q1')").run(n, work.id);
  cleanupInbox(db, user);
  assert.equal(db.prepare('SELECT status FROM work_notes WHERE id = ?').get(n).status, 'resolved');
});

test('al actualizar se pasa una sola vez', () => {
  aviso({ title: 'Bautermic: 5 servidores caídos', client: 'Bautermic' });
  aviso({ title: '11 servidores caídos en BAUTERMIC', client: 'Bautermic' });
  assert.deepEqual(cleanupOnUpgrade(db).dani, { closed: 1, rescoped: 0 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_items WHERE status = 'resolved'").get().n, 1);
  assert.equal(cleanupOnUpgrade(db), null);
});

test('lo de un proyecto, junto: «Agora necesita 2 cosas de ti»', () => {
  const items = [
    { key: 'workdecision:a', kind: 'question', id: 'a', title: '¿Migramos el DC este mes?', work_id: work.id, created_at: 1, who: { name: 'IT Manager' }, project_id: 'general' },
    { key: 'question:b', kind: 'question', id: 'b', title: '¿Ventana de mantenimiento?', work_id: work.id, created_at: 2, who: { name: 'Sysadmin' }, project_id: 'general' },
    { key: 'question:c', kind: 'question', id: 'c', title: 'Suelta', work_id: null, created_at: 3 },
  ];
  groupByWork(db, items);
  assert.equal(items.length, 2);
  const g = items.find((x) => x.work_id === work.id);
  assert.equal(g.title, 'Agora necesita 2 cosas de ti');
  assert.equal(g.grouped.length, 2);
  assert.equal(g.actions[0].path, `#/proyecto/${work.id}`);
  // Y en la Bandeja real: dos decisiones del mismo proyecto son un solo elemento.
  for (const t of ['¿Migramos el DC este mes?', '¿Apagamos el servidor viejo?']) {
    db.prepare("INSERT INTO work_notes (id, work_id, kind, title, body, status, created_at, importance, key) VALUES (?, ?, 'por_decidir', ?, '', 'open', 1, 70, ?)").run(randomUUID(), work.id, t, t);
  }
  const box = buildInbox(db, user, makeAccess(db, user));
  assert.equal(box.items.filter((x) => x.work_id === work.id).length, 1);
});

test('primero el equipo: un dato que un compañero puede dar va a ese compañero; una decisión sí llega a la persona', () => {
  const t = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, work_id, created_at, updated_at) VALUES (?, 'Inventario AD', '', 'in_progress', 'medium', 'soporte-n2', 'general', ?, 1, 1)").run(t, work.id);
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(t);
  const agent = db.prepare("SELECT * FROM agents WHERE id = 'soporte-n2'").get();
  assert.ok(teamFirstTarget(db, { ticket, agent, body: '¿Qué controladores de dominio hay en AGORA y qué roles FSMO tienen?' }));
  assert.equal(teamFirstTarget(db, { ticket, agent, body: '¿Apruebas que apaguemos el DC antiguo el viernes?' }), null);
  const out = sendMessages(db, { ticket, agent, plan: [{ to: 'persona', body: '¿Qué controladores de dominio hay en AGORA y qué roles FSMO tienen?' }] });
  assert.equal(out[0].kind, 'consulta');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind = 'pregunta'").get().n, 0);
  // La misma pregunta, cuando el equipo ya lo intentó: ahora sí, a la persona.
  assert.equal(teamFirstTarget(db, { ticket, agent, body: '¿Qué controladores de dominio hay en AGORA y qué roles FSMO tienen?' }), null);
});

test('autonomía «autónomo»: aprueba sola; «consultar» no', () => {
  assert.equal(autoApproves('autonomo', { priority: 'urgent' }), true);
  assert.equal(autoApproves('consultar', { priority: 'low' }), false);
});
