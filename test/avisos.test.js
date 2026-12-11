// Avisos que se entienden y se pueden dar a una persona: la frase «por qué te aviso» (con y sin los campos nuevos), lo que
// se le pide a la revisión, «Asignar a una persona» (incidencia en Gestión asignada solo tras el «sí», o solo un recordatorio),
// el aviso queda atendido con su enlace, los permisos y el registro de lo que se eligió. Los conectores van simulados.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { setMcpEnabled, setWebLinks, syncNative } from '../src/mcp/registry.js';
import { createPerson } from '../src/people.js';
import { WHY_RULE, buildWatchPrompt, parseItems } from '../src/watch.js';
import { whyFields, whyLine } from '../src/watch_why.js';
import { buildInbox } from '../src/inbox.js';
import { makeAccess } from '../src/access.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
const NOW = new Date(2026, 11, 11, 10, 0).getTime(); // 11/12/2026
const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
let db, server, base, root, ana, marta, sinGestion;
const calls = [];
let gestionFails = false;
const caller = async (c) => {
  calls.push({ connector: c.connector.name, tool: c.tool, args: c.args });
  if (c.tool === 'crear_ticket') return gestionFails ? { ok: false, output: 'Error: cliente no válido' } : { ok: true, output: JSON.stringify({ id: 18700, ok: true }), args: c.args };
  return { ok: false, output: 'sin simular' };
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  syncNative(db, { servers: [
    { name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools: ['crear_ticket', 'empezar_aqui', 'editar_ticket'] },
    { name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_create_ticket'] },
  ] });
  for (const c of db.prepare('SELECT id, name FROM connectors').all()) {
    setMcpEnabled(db, c.id, true);
    if (/Gesti/.test(c.name)) setWebLinks(db, c.id, { incidencia: 'https://gestion.example.test/tickets/{id}' });
  }
  marta = createPerson(db, { name: 'Marta Gil', gestion_id: '42', skills: ['Web avanzado'], clients: ['IMB Grup'], availability: { days: [1, 2, 3, 4, 5, 6, 7] } });
  sinGestion = createPerson(db, { name: 'Pablo Sanz', skills: ['Redes'], availability: { days: [1, 2, 3, 4, 5, 6, 7] } });
  server = createApp({ db, runtime: mockRuntime, timeCaller: caller });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root');
  ana = await login('ana');
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wr', 'Correo de clientes', 'Revisa el correo de clientes', 30, 1, 'root', 1, 1)").run();
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wa', 'Mi correo', 'Revisa mi correo', 30, 1, 'ana', 1, 1)").run();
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
  return { call };
}

let seq = 0;
const IMB = {
  who: 'Marco Robles · IMB Grup', ask: 'Responder la oferta de mantenimiento web', action: 'Preparar presupuesto', source: 'outlook',
  tldr: 'Cliente ofrece mantenimiento web desde hace una semana y nadie le ha contestado',
  reason: 'Sin respuesta del equipo desde hace 8 días', client: 'IMB Grup', since: '2026-12-03',
  evidence: { kind: 'correo', from: 'Marco Robles', at: '2026-12-03', excerpt: 'Hola, ¿podéis pasarnos el presupuesto del plan de mantenimiento web antes de año nuevo?', link: 'https://outlook.office.com/mail/id/AAMk1' },
};
function addItem({ watch = 'wr', brief = IMB, title = 'IMB Grup: Plan mantenimiento web + presupuesto para el año que viene antes de año nuevo', tickets = [] } = {}) {
  const id = `av-${++seq}`;
  db.prepare("INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, research, proposal, tickets, brief, created_at) VALUES (?, ?, ?, 'normal', ?, ?, '', ?, ?, ?, ?)")
    .run(id, watch, `k${seq}`, title, 'Marco Robles (IMB Grup) pide el plan de mantenimiento web y un presupuesto. Nadie ha respondido.', '¿Contactamos antes de año nuevo con una propuesta cerrada?', JSON.stringify(tickets), JSON.stringify(brief), Date.now() - 8 * 3_600_000);
  return id;
}
const row = (id) => db.prepare('SELECT * FROM watch_items WHERE id = ?').get(id);
const choices = (id) => db.prepare("SELECT detail FROM events WHERE type = 'watch_item_choice' AND entity_id = ?").all(id).map((e) => JSON.parse(e.detail));

// ------------------------------------------------------------------ por qué te aviso

test('«por qué te aviso» con los campos nuevos: vigilancia, qué vio, de quién, de qué día y por qué', () => {
  const text = whyLine({ watch_name: 'Correo de clientes', brief: IMB, created_at: NOW - 8 * 3_600_000 }, NOW).text;
  assert.equal(text, 'La vigilancia «Correo de clientes» vio un correo de Marco Robles (IMB Grup) del 03/12: sin respuesta del equipo desde hace 8 días.');
  assert.equal(whyLine({ watch_name: 'Correo de clientes', brief: IMB }, NOW).structured, true);
  // Una incidencia con su número y sin «desde hace» en el motivo: se añade desde cuándo está pendiente.
  const t2 = whyLine({ watch_name: 'Mis tickets', brief: { source: 'gestion', reason: 'Parada y con el SLA a punto de vencer', evidence: { kind: 'incidencia', ref: '18615', from: 'Andrés Fierro', at: '2026-12-01' } } }, NOW).text;
  assert.equal(t2, 'La vigilancia «Mis tickets» vio la incidencia #18615 de Andrés Fierro del 01/12: parada y con el SLA a punto de vencer (pendiente desde hace 10 días).');
  const t3 = whyLine({ watch_name: 'Teams', brief: { source: 'teams', reason: 'Te mencionan y piden una decisión', evidence: { from: 'Inés', at: '2026-12-10' } } }, NOW).text;
  assert.match(t3, /vio un mensaje de Teams de Inés del 10\/12: te mencionan/);
});

test('«por qué te aviso» en los avisos antiguos: se apaña con lo que hay (quién, de dónde, qué te piden, cuándo)', () => {
  const old = whyLine({ watch_name: 'Mi correo', brief: { who: 'Marco Robles · IMB Grup', ask: 'Responder la oferta', source: 'outlook' }, created_at: NOW - 3_600_000 }, NOW);
  assert.equal(old.structured, false);
  assert.equal(old.text, 'La vigilancia «Mi correo» vio un correo de Marco Robles (IMB Grup): responder la oferta.');
  const bare = whyLine({ watch_name: 'Mis tickets', brief: {}, summary: 'El servidor de ficheros va lento. Lo dicen tres usuarios.', created_at: NOW - 2 * 3_600_000 }, NOW);
  assert.equal(bare.text, 'La vigilancia «Mis tickets» lo detectó hace 2 h: el servidor de ficheros va lento.');
  assert.equal(whyLine({}, NOW).text, 'Una vigilancia lo detectó en su última revisión.');
});

test('la revisión pide el motivo y la prueba (reason, evidence, client, since) y se guardan validados', () => {
  db.prepare("INSERT OR IGNORE INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wp', 'P', 'Revisa algo importante', 30, 1, 'root', 1, 1)").run();
  const prompt = buildWatchPrompt({ db, watch: db.prepare("SELECT * FROM watches WHERE id = 'wp'").get() });
  assert.ok(prompt.includes(WHY_RULE));
  for (const k of ['"reason"', '"evidence"', 'excerpt', 'webLink', 'webUrl', '"client"', '"since"']) assert.ok(prompt.includes(k), `falta ${k}`);
  const [it] = parseItems(db, block('avisos', [{ title: 'IMB', ...IMB, evidence: { ...IMB.evidence, kind: 'Correo', ref: '#AAMk1', link: 'javascript:alert(1)' }, since: 'ayer' }]));
  assert.equal(it.brief.reason, IMB.reason);
  assert.equal(it.brief.client, 'IMB Grup');
  assert.equal(it.brief.since, undefined, 'una fecha que no es AAAA-MM-DD no se guarda');
  assert.deepEqual(it.brief.evidence, { kind: 'correo', from: 'Marco Robles', at: '2026-12-03', excerpt: IMB.evidence.excerpt, ref: 'AAMk1' }, 'un enlace que no es https se quita');
  assert.deepEqual(whyFields({ evidence: { kind: 'otra cosa', excerpt: 'x'.repeat(900), at: '2099-01-01' } }).evidence, { excerpt: 'x'.repeat(600) });
  assert.deepEqual(whyFields(null), {});
});

test('el aviso trae su «por qué» en la lista, en el detalle y en la bandeja (la tarjeta flotante usa la bandeja)', async () => {
  const id = addItem();
  const list = await root.call('GET', '/api/watch');
  const it = list.data.items.find((x) => x.id === id);
  assert.match(it.why, /^La vigilancia «Correo de clientes» vio un correo de Marco Robles \(IMB Grup\) del 03\/12/);
  const one = await root.call('GET', `/api/watch/items/${id}`);
  assert.equal(one.status, 200);
  assert.equal(one.data.why, it.why);
  assert.ok('run_at' in one.data && Array.isArray(one.data.run_sources));
  const user = db.prepare("SELECT * FROM users WHERE username = 'root'").get();
  const box = buildInbox(db, user, makeAccess(db, user));
  const card = box.items.find((x) => x.id === id);
  assert.equal(card.why, it.why);
  // Sin acciones de la IA, las de reserva: abrir el original, asignar, posponer, atendido y descartar.
  assert.deepEqual(card.actions.map((a) => [a.id, a.label]), [
    ['open', 'Abrir el correo'], ['assign', 'Asignar a una persona'], ['snooze', 'Posponer 1 h'], ['accept', 'Marcar como atendido'], ['dismiss', 'Descartar'],
  ]);
  assert.equal(card.actions[1].path, `#/bandeja/aviso/${id}/asignar`);
  // Con tareas para un solo agente, el botón dice a cuál.
  const agent = db.prepare("SELECT id, name FROM agents WHERE id != 'it-manager' AND kind != 'sub' AND retired_at IS NULL LIMIT 1").get();
  const withTask = addItem({ tickets: [{ title: 'Preparar presupuesto', description: 'd', assignee_id: agent.id, priority: 'medium' }] });
  const card2 = buildInbox(db, user, makeAccess(db, user)).items.find((x) => x.id === withTask);
  assert.equal(card2.actions[0].label, `Encargar a un agente: ${agent.name}`);
  // Un aviso de otra persona no se ve.
  assert.equal((await ana.call('GET', `/api/watch/items/${id}`)).status, 404);
});

// ------------------------------------------------------------------ asignar a una persona

test('sugerencias para un aviso: la misma puntuación que Personas, con su motivo y sin llamar a nada', async () => {
  const id = addItem();
  const before = calls.length;
  const r = await root.call('GET', `/api/watch/items/${id}/assign`);
  assert.equal(r.status, 200);
  assert.equal(calls.length, before, 'sugerir no llama a Gestión');
  assert.equal(r.data.candidates[0].name, 'Marta Gil');
  assert.ok(r.data.candidates[0].reasons.includes('Conoce bien a IMB Grup'));
  assert.equal(r.data.candidates[0].reason, r.data.candidates[0].reasons[0]);
  assert.equal(r.data.candidates[0].can_incident, true);
  assert.equal(r.data.candidates.find((c) => c.name === 'Pablo Sanz').can_incident, false);
  assert.deepEqual(r.data.incident, { allowed: true, available: true, missing: '' });
  assert.equal(r.data.prefill.organization, 'IMB Grup');
  assert.ok(r.data.prefill.description.includes('Por qué: La vigilancia «Correo de clientes»'));
  assert.ok(r.data.prefill.description.includes('«Hola, ¿podéis pasarnos el presupuesto'), 'la descripción lleva la prueba');
  assert.ok(r.data.prefill.description.includes('Original: https://outlook.office.com/mail/id/AAMk1'));
  assert.equal((await ana.call('GET', `/api/watch/items/${id}/assign`)).status, 404, 'de otra persona: como si no existiera');
});

const FIELDS = { subject: 'IMB Grup: plan de mantenimiento web', organization: 'IMB Grup', group: 'Nivel 1', category_main: 'Web', action_type: 'Remoto', description: 'Desde el aviso' };

test('incidencia asignada: sin el «sí» solo enseña el resumen; con el «sí» la crea con Gestión, asignada, y el aviso queda atendido', async () => {
  const id = addItem();
  calls.length = 0;
  const pre = await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: marta, mode: 'incident', fields: FIELDS });
  assert.equal(pre.status, 200);
  assert.equal(pre.data.status, 'preview');
  assert.equal(pre.data.summary.assignee, 'Marta Gil');
  assert.equal(pre.data.summary.gestion_id, '42');
  assert.equal(pre.data.summary.tool, 'crear_ticket');
  assert.equal(calls.length, 0, 'sin el «sí» no se llama a nada');
  assert.equal(row(id).status, 'new');

  const ok = await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: marta, mode: 'incident', fields: FIELDS, confirm: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.status, 'created');
  assert.equal(ok.data.ticket_ref, '18700');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, 'crear_ticket');
  assert.match(calls[0].connector, /Gesti/, 'solo con el conector de Gestión');
  assert.equal(calls[0].args.assignee_id, '42');
  assert.equal(calls[0].args.organization, 'IMB Grup');
  const done = row(id);
  assert.equal(done.status, 'accepted');
  assert.deepEqual(JSON.parse(done.result), { handled: 'person', mode: 'incident', person_id: marta, person_name: 'Marta Gil', ticket_ref: '18700', link: 'https://gestion.example.test/tickets/18700', note: '' });
  assert.deepEqual(choices(id), [{ choice: 'person', watch_id: 'wr', severity: 'normal', mode: 'incident', person_id: marta, ticket: '18700' }]);
  // Ya decidido: no se repite.
  const again = await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: marta, mode: 'incident', fields: FIELDS, confirm: true });
  assert.equal(again.status, 409);
  assert.equal(calls.length, 1);
});

test('incidencia asignada: si Gestión falla, el aviso vuelve a pendiente; sin técnico enlazado o sin campos, no se llama', async () => {
  const id = addItem();
  calls.length = 0;
  gestionFails = true;
  const r = await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: marta, mode: 'incident', fields: FIELDS, confirm: true });
  gestionFails = false;
  assert.equal(r.data.status, 'failed');
  assert.match(r.data.error, /cliente no válido/);
  assert.equal(row(id).status, 'new');
  assert.equal(row(id).result, '{}');
  const noLink = await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: sinGestion, mode: 'incident', fields: FIELDS, confirm: true });
  assert.equal(noLink.status, 409);
  assert.match(noLink.data.error, /no está enlazada/);
  const lack = await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: marta, mode: 'incident', fields: { subject: 'x' }, confirm: true });
  assert.equal(lack.status, 400);
  assert.match(lack.data.error, /Falta: Cliente, Nivel, Categoría, Tipo de actuación/);
  assert.equal((await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: 'nadie', mode: 'remind' })).status, 404);
  assert.equal((await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: marta, mode: 'mensaje' })).status, 400);
  assert.equal(calls.length, 1, 'solo el intento que falló en Gestión');
});

test('«Solo avisarle»: un recordatorio para quien decide, con persona y cliente; no se escribe a nadie', async () => {
  const id = addItem();
  calls.length = 0;
  const due = NOW + 86_400_000;
  const r = await root.call('POST', `/api/watch/items/${id}/assign`, { person_id: marta, mode: 'remind', due_at: due });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'reminded');
  assert.equal(calls.length, 0, 'no llama a ningún sistema');
  const rem = db.prepare('SELECT * FROM reminders WHERE id = ?').get(r.data.reminder.id);
  assert.equal(rem.person, 'Marta Gil');
  assert.equal(rem.person_id, marta);
  assert.equal(rem.client, 'IMB Grup');
  assert.equal(rem.due_at, due);
  assert.equal(rem.source_link, `#/bandeja/aviso/${id}`);
  assert.match(rem.title, /^Hablar con Marta Gil: IMB Grup/);
  assert.ok(rem.note.includes('Por qué: La vigilancia'));
  assert.equal(rem.user_id, db.prepare("SELECT id FROM users WHERE username = 'root'").get().id, 'es de quien decide');
  const res = JSON.parse(row(id).result);
  assert.deepEqual(res, { handled: 'person', mode: 'remind', person_id: marta, person_name: 'Marta Gil', reminder_id: rem.id, link: `#/recordatorios/${rem.id}` });
  assert.equal(row(id).status, 'accepted');
  assert.equal(r.data.item.result.person_name, 'Marta Gil');
  assert.deepEqual(choices(id).map((c) => [c.choice, c.mode]), [['person', 'remind']]);
});

test('permisos: solo el dueño del aviso; la incidencia asignada a otra persona solo la crea un administrador', async () => {
  const mine = addItem({ watch: 'wa' });
  calls.length = 0;
  const inc = await ana.call('POST', `/api/watch/items/${mine}/assign`, { person_id: marta, mode: 'incident', fields: FIELDS, confirm: true });
  assert.equal(inc.status, 403);
  assert.equal(calls.length, 0);
  const opts = await ana.call('GET', `/api/watch/items/${mine}/assign`);
  assert.equal(opts.data.incident.allowed, false);
  const rem = await ana.call('POST', `/api/watch/items/${mine}/assign`, { person_id: marta, mode: 'remind' });
  assert.equal(rem.status, 200);
  assert.equal(db.prepare('SELECT user_id FROM reminders WHERE id = ?').get(rem.data.reminder.id).user_id, db.prepare("SELECT id FROM users WHERE username = 'ana'").get().id);
  // Lo de root no lo toca ana, ni root lo de ana.
  const rootItem = addItem();
  assert.equal((await ana.call('POST', `/api/watch/items/${rootItem}/assign`, { person_id: marta, mode: 'remind' })).status, 404);
  assert.equal((await root.call('POST', `/api/watch/items/${mine}/assign`, { person_id: marta, mode: 'remind' })).status, 404);
  assert.equal(row(rootItem).status, 'new');
});

test('se registra lo que se elige con cada aviso: agente, posponer y descartar', async () => {
  const a = addItem();
  const s = addItem();
  const d = addItem();
  assert.equal((await root.call('POST', `/api/watch/items/${a}/accept`)).status, 200);
  assert.equal((await root.call('POST', `/api/watch/items/${s}/snooze`, { until: Date.now() + 3 * 3_600_000 })).status, 200);
  assert.equal((await root.call('POST', `/api/watch/items/${d}/dismiss`)).status, 200);
  assert.deepEqual(choices(a).map((c) => c.choice), ['agent']);
  assert.equal(choices(s)[0].choice, 'snooze');
  assert.equal(choices(s)[0].hours, 3);
  assert.deepEqual(choices(d).map((c) => c.choice), ['dismiss']);
});
