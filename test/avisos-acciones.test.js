// Avisos dinámicos: el IT Manager elige los botones y las preguntas de cada aviso de un catálogo cerrado; el servidor lo
// valida, pone unos de reserva si no hay, y hace cada acción. Lo que escribe en Gestión (dar el toque, comentar, pedir el
// cierre) solo va por el conector de Gestión y solo después del «sí». Los conectores van simulados.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { setMcpEnabled, setWebLinks, syncNative } from '../src/mcp/registry.js';
import { buildWatchPrompt, parseItems } from '../src/watch.js';
import { ACTION_RULES, MAX_ACTIONS, MAX_QUESTIONS, actionFields, fallbackActions, resolveActions, toqueText, withMention } from '../src/watch_catalog.js';
import { buildInbox } from '../src/inbox.js';
import { makeAccess } from '../src/access.js';
import { createPerson } from '../src/people.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
let db, server, base, root, ana;
const calls = [];
let fails = false;
const caller = async (c) => {
  calls.push({ connector: c.connector.name, tool: c.tool, args: c.args });
  if (fails) return { ok: false, output: 'Error: la incidencia no existe' };
  return { ok: true, output: JSON.stringify({ ok: true }), args: c.args };
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  syncNative(db, { servers: [
    { name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools: ['comentar_ticket', 'solicitar_cierre', 'mover_estado', 'crear_ticket'] },
    { name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_update_ticket', 'ninja_add_time_entry'] },
  ] });
  for (const c of db.prepare('SELECT id, name FROM connectors').all()) {
    setMcpEnabled(db, c.id, true);
    if (/Gesti/.test(c.name)) setWebLinks(db, c.id, { incidencia: 'https://gestion.example.test/tickets/{id}' });
  }
  // root está en Personas enlazado con su técnico de Gestión: así se sabe que «Daniel Díez» no es él.
  const me = db.prepare("SELECT id FROM users WHERE username = 'root'").get();
  createPerson(db, { name: 'Daniel López', gestion_id: '7', gestion_name: 'Daniel López', user_id: me.id });
  server = createApp({ db, runtime: mockRuntime, timeCaller: caller });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root');
  ana = await login('ana');
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wp', 'Proyectos y tareas', 'Revisa los proyectos abiertos', 30, 1, 'root', 1, 1)").run();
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

const SIMBA = {
  who: 'Daniel Díez · Simba Pets', source: 'gestion', owner: 'Daniel Díez', mine: false, owner_kind: 'other', client: 'Simba Pets',
  tldr: 'Proyecto de Simba Pets terminado al 100% pero nadie lo ha cerrado', decide: '¿Lo cierro ya?',
  reason: 'cerrar formalmente el proyecto', evidence: { kind: 'incidencia', ref: '18650', from: 'Daniel Díez' },
  facts: [{ label: 'Progreso', value: '100%', kind: 'status' }, { label: 'Estado', value: 'ESPERANDO CLIENTE', kind: 'status' }],
};
const AI = {
  acciones: [
    { type: 'toque', params: { text: 'Hola Daniel, ¿en qué estado está Simba Pets? ¿Se puede cerrar?' }, porque: 'La incidencia es de Daniel' },
    { type: 'estado', params: { target: 'cierre', text: 'Proyecto terminado al 100%.' } },
    { type: 'recordatorio', params: { when: 'el lunes a las 9' } },
  ],
  preguntas: [{ text: '¿Lo cierro ya?', answers: [
    { label: 'Sí, pide el cierre', action: { type: 'estado', params: { target: 'cierre' } } },
    { label: 'Pregunta antes a Daniel', action: { type: 'toque', params: {} } },
    { label: 'Más tarde', action: { type: 'posponer', params: { hours: 4 } } },
  ] }],
};
let seq = 0;
function addItem({ brief = { ...SIMBA, ...AI }, watch = 'wp', title = 'Simba Pets: proyecto 100% hecho pero sigue abierto', tickets = [] } = {}) {
  const id = `sp-${++seq}`;
  db.prepare("INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, research, proposal, tickets, brief, created_at) VALUES (?, ?, ?, 'normal', ?, 'Proyecto de Simba Pets terminado al 100% pero nadie lo ha cerrado.', '', 'Pedir a Daniel que lo cierre.', ?, ?, ?)")
    .run(id, watch, `k${seq}`, title, JSON.stringify(tickets), JSON.stringify(brief), Date.now() - 3_600_000);
  return id;
}
const row = (id) => db.prepare('SELECT * FROM watch_items WHERE id = ?').get(id);
const signals = (ref) => db.prepare("SELECT * FROM user_signals WHERE domain = 'avisos' AND ref = ?").all(ref);
const ctxOf = (selves = []) => ({ selves, tools: { comentar_ticket: { ok: true }, solicitar_cierre: { ok: true }, mover_estado: { ok: true } }, agentName: (x) => x, now: Date.now() });

// ------------------------------------------------------------------ el catálogo

test('el validador del catálogo: tipos desconocidos fuera, textos recortados, como mucho 4 acciones y 2 preguntas', () => {
  const raw = {
    acciones: [
      { tipo: 'borrar_incidencia' }, { tipo: 'toque', params: { texto: 'x'.repeat(2000) }, porque: 'p'.repeat(300) },
      'asignar', { tipo: 'estado', params: { destino: 'inventado' } }, { tipo: 'estado', params: { destino: '2000' } },
      { tipo: 'estado', params: { destino: '2000', nombre: 'En curso' } }, { tipo: 'recordatorio', params: { cuando: 'cuando puedas' } },
      { tipo: 'posponer', params: { horas: 'mil' } }, { tipo: 'toque' }, { tipo: 'descartar' }, { tipo: 'abrir' }, { tipo: 'atendido' },
    ],
    preguntas: [
      { texto: '¿Una?', respuestas: [{ texto: 'Sí', tipo: 'atendido' }, { texto: 'No', tipo: 'nada' }] },
      { texto: 'q'.repeat(200), respuestas: [{ texto: 'A', tipo: 'toque' }, { texto: 'B', tipo: 'posponer', params: { horas: 2 } }, { texto: 'C', tipo: 'descartar' }, { texto: 'D', tipo: 'atendido' }] },
      { texto: '¿Dos?', respuestas: [{ texto: 'A', tipo: 'abrir' }, { texto: 'B', tipo: 'asignar' }] },
      { texto: '¿Tres?', respuestas: [{ texto: 'A', tipo: 'abrir' }, { texto: 'B', tipo: 'asignar' }] },
    ],
  };
  const f = actionFields(raw);
  assert.equal(f.acciones.length, MAX_ACTIONS);
  assert.deepEqual(f.acciones.map((a) => a.type), ['toque', 'asignar', 'estado', 'abrir'], 'fuera lo desconocido, los estados sin id y nombre, lo repetido y «Descartar» (siempre está)');
  assert.equal(f.acciones[0].params.text.length, 600);
  assert.equal(f.acciones[0].porque.length, 120);
  assert.deepEqual(f.acciones[2].params, { target: '2000', label: 'En curso' });
  assert.equal(f.preguntas.length, MAX_QUESTIONS);
  assert.equal(f.preguntas[0].text.length, 80, 'la de una sola respuesta válida no cuenta; el texto se recorta');
  assert.equal(f.preguntas[0].answers.length, 3, 'como mucho 3 respuestas');
  assert.deepEqual(f.preguntas[0].answers.map((r) => r.action.type), ['toque', 'posponer', 'descartar']);
  assert.equal(f.preguntas[1].text, '¿Dos?');
  assert.deepEqual(actionFields({ acciones: 'toque', preguntas: {} }), {});
  assert.deepEqual(actionFields(null), {});
  // Y la revisión lo guarda con el aviso.
  const [it] = parseItems(db, block('avisos', [{ title: 'Simba', ...SIMBA, ...raw }]));
  assert.equal(it.brief.acciones.length, 4);
  assert.equal(it.brief.preguntas.length, 2);
});

test('el prompt de la revisión lleva el catálogo y las reglas', () => {
  const prompt = buildWatchPrompt({ db, watch: db.prepare("SELECT * FROM watches WHERE id = 'wp'").get() });
  for (const l of ACTION_RULES) assert.ok(prompt.includes(l), `falta: ${l.slice(0, 60)}`);
  for (const k of ['"acciones"', '"preguntas"', 'toque|comentar|estado|asignar|agente|recordatorio|preguntar|abrir|posponer|atendido', 'solicitar_cierre', 'listar_estados']) assert.ok(prompt.includes(k), `falta ${k}`);
  assert.match(prompt, /asignada a otra persona \("mine": false\), prefiere toque o comentar/);
  assert.match(prompt, /Si es suya \("mine": true\), prefiere estado o atendido/);
  assert.match(prompt, /No inventes personas ni estados/);
});

test('reserva: si es de otra persona y hay incidencia, primero «Dar el toque»; luego abrir, asignar, posponer, atendido y descartar', () => {
  const item = { id: 'x', brief: { ...SIMBA, link: 'https://gestion.example.test/tickets/18650' }, tickets: [] };
  assert.equal(fallbackActions(item, ctxOf())[0].type, 'toque');
  const r = resolveActions(item, ctxOf());
  assert.equal(r.origen, 'reglas');
  assert.deepEqual(r.acciones.map((a) => a.label), ['Dar el toque a Daniel Díez', 'Abrir la incidencia', 'Asignar a una persona', 'Posponer 1 h', 'Marcar como atendido', 'Descartar']);
  // Sin saber de quién es pero con su nombre en Personas: «Daniel Díez» no es él → también el toque.
  const { mine: _m, owner_kind: _k, ...unknown } = SIMBA;
  assert.equal(resolveActions({ id: 'y', brief: unknown, tickets: [] }, ctxOf(['Daniel López'])).acciones[0].type, 'toque');
  // Suya: nada de toque.
  assert.ok(!resolveActions({ id: 'z', brief: { ...SIMBA, mine: true, owner_kind: 'user' }, tickets: [] }, ctxOf()).acciones.some((a) => a.type === 'toque'));
  // Sin número de incidencia no hay a quién escribir: nada de toque, comentar ni estado, aunque los pida la IA.
  const noRef = resolveActions({ id: 'w', brief: { ...SIMBA, evidence: {}, acciones: [{ type: 'toque', params: {} }, { type: 'estado', params: { target: 'cierre' } }] }, tickets: [] }, ctxOf());
  assert.equal(noRef.origen, 'reglas');
  assert.ok(!noRef.acciones.some((a) => a.risk === 'gestion'));
  // Mover de estado lo que es de otra persona, no (sí pedir el cierre).
  const st = resolveActions({ id: 'v', brief: { ...SIMBA, acciones: [{ type: 'estado', params: { target: '2000', label: 'En curso' } }, { type: 'estado', params: { target: 'cierre' } }] }, tickets: [] }, ctxOf());
  assert.deepEqual(st.acciones.map((a) => a.label), ['Pedir el cierre', 'Marcar como atendido', 'Descartar']);
  // El toque siempre menciona al responsable.
  assert.equal(toqueText('Daniel Díez'), '@Daniel Díez Hola Daniel, ¿en qué estado está? ¿Se puede cerrar?');
  assert.equal(withMention('¿Cómo va?', 'Daniel Díez'), '@Daniel Díez ¿Cómo va?');
  assert.equal(withMention('@daniel díez ¿cómo va?', 'Daniel Díez'), '@daniel díez ¿cómo va?');
});

test('la tarjeta (bandeja y API) trae los botones de la IA, su pregunta con respuestas y siempre atendido y descartar', async () => {
  const id = addItem();
  const user = db.prepare("SELECT * FROM users WHERE username = 'root'").get();
  // De Daniel Díez: va en «Del equipo», con los mismos botones (el toque y asignar siguen funcionando).
  const box = buildInbox(db, user, makeAccess(db, user));
  assert.equal(box.items.some((x) => x.id === id), false);
  const card = box.team.people.flatMap((p) => p.items).find((x) => x.id === id);
  assert.equal(card.scope, 'team');
  assert.equal(card.actions_from, 'ia');
  assert.deepEqual(card.actions.map((a) => [a.id, a.label]), [
    ['toque', 'Dar el toque a Daniel Díez'], ['estado', 'Pedir el cierre'], ['remind', 'Recuérdamelo el lunes a las 9'], ['accept', 'Marcar como atendido'], ['dismiss', 'Descartar'],
  ]);
  assert.equal(card.actions[0].primary, true);
  assert.equal(card.actions[0].confirm, true);
  assert.equal(card.actions[0].path, `/api/watch/items/${id}/act`);
  assert.equal(card.actions[2].confirm, undefined, 'un recordatorio no escribe fuera: sin confirmación');
  assert.equal(card.questions[0].text, '¿Lo cierro ya?');
  assert.deepEqual(card.questions[0].answers.map((r) => [r.label, r.action.label]), [['Sí, pide el cierre', 'Pedir el cierre'], ['Pregunta antes a Daniel', 'Dar el toque a Daniel Díez'], ['Más tarde', 'Posponer 4 h']]);
  const one = await root.call('GET', `/api/watch/items/${id}`);
  assert.deepEqual(one.data.acciones.map((a) => a.key), ['a0', 'a1', 'a2', 'atendido', 'descartar']);
});

// ------------------------------------------------------------------ hacer cada acción

test('dar el toque: sin el «sí» solo el resumen; con el «sí», UNA llamada a comentar_ticket de Gestión que menciona al responsable, y el aviso queda atendido', async () => {
  const id = addItem();
  calls.length = 0;
  const pre = await root.call('POST', `/api/watch/items/${id}/act`, { key: 'a0' });
  assert.equal(pre.status, 200);
  assert.equal(pre.data.status, 'preview');
  assert.equal(pre.data.tool, 'comentar_ticket');
  assert.equal(pre.data.connector, 'Gestión BandIT');
  assert.equal(pre.data.available, true);
  assert.equal(pre.data.target.ref, '18650');
  assert.equal(pre.data.target.link, 'https://gestion.example.test/tickets/18650');
  assert.equal(pre.data.text, '@Daniel Díez Hola Daniel, ¿en qué estado está Simba Pets? ¿Se puede cerrar?');
  assert.equal(calls.length, 0, 'sin el «sí» no se llama a nada');
  assert.equal(row(id).status, 'new');
  // La persona retoca el texto (y quita la mención): se le vuelve a poner.
  const ok = await root.call('POST', `/api/watch/items/${id}/act`, { key: 'a0', confirm: true, text: 'Hola Daniel, ¿cómo va el cierre de Simba Pets?' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, 'done');
  assert.equal(ok.data.done, 'Toque enviado a Daniel Díez');
  assert.equal(calls.length, 1, 'una sola llamada');
  assert.deepEqual(calls[0], { connector: 'Gestión BandIT', tool: 'comentar_ticket', args: { id: 18650, comentario: '@Daniel Díez Hola Daniel, ¿cómo va el cierre de Simba Pets?', publico: false } });
  const r = row(id);
  assert.equal(r.status, 'accepted');
  const res = JSON.parse(r.result);
  assert.deepEqual([res.handled, res.type, res.tool, res.ticket_ref, res.link, res.person], ['gestion', 'toque', 'comentar_ticket', '18650', 'https://gestion.example.test/tickets/18650', 'Daniel Díez']);
  // Dos veces no: ya está decidido.
  assert.equal((await root.call('POST', `/api/watch/items/${id}/act`, { key: 'a0', confirm: true })).status, 409);
  assert.equal(calls.length, 1);
});

test('pedir el cierre usa solicitar_cierre con el motivo; comentar usa comentar_ticket; si Gestión falla, el aviso vuelve a pendiente', async () => {
  const id = addItem();
  calls.length = 0;
  const pre = await root.call('POST', `/api/watch/items/${id}/act`, { key: 'a1' });
  assert.deepEqual([pre.data.tool, pre.data.text], ['solicitar_cierre', 'Proyecto terminado al 100%.']);
  fails = true;
  const bad = await root.call('POST', `/api/watch/items/${id}/act`, { key: 'a1', confirm: true });
  fails = false;
  assert.equal(bad.data.status, 'failed');
  assert.match(bad.data.error, /no existe/);
  assert.equal(row(id).status, 'new', 'vuelve a pendiente');
  const ok = await root.call('POST', `/api/watch/items/${id}/act`, { key: 'a1', confirm: true });
  assert.equal(ok.data.done, 'Cierre pedido en la incidencia #18650');
  assert.deepEqual(calls.at(-1), { connector: 'Gestión BandIT', tool: 'solicitar_cierre', args: { id: 18650, motivo: 'Proyecto terminado al 100%.' } });
  // Comentar (y nunca con NinjaOne, aunque tenga herramientas de escribir).
  const id2 = addItem({ brief: { ...SIMBA, acciones: [{ type: 'comentar', params: { text: 'Revisado con el cliente.' } }] } });
  calls.length = 0;
  assert.equal((await root.call('POST', `/api/watch/items/${id2}/act`, { key: 'a0', confirm: true, text: '   ' })).status, 400, 'un comentario vacío no se envía');
  const c = await root.call('POST', `/api/watch/items/${id2}/act`, { key: 'a0', confirm: true });
  assert.equal(c.data.status, 'done');
  assert.deepEqual(calls, [{ connector: 'Gestión BandIT', tool: 'comentar_ticket', args: { id: 18650, comentario: 'Revisado con el cliente.', publico: false } }]);
  // Pasar a un estado (si es suya): mover_estado con el id del estado y el comentario.
  const id3 = addItem({ brief: { ...SIMBA, mine: true, owner_kind: 'user', acciones: [{ type: 'estado', params: { target: '2000', label: 'En curso', text: 'Me pongo con ello.' } }] } });
  calls.length = 0;
  const m = await root.call('POST', `/api/watch/items/${id3}/act`, { key: 'a0', confirm: true });
  assert.equal(m.data.done, 'Incidencia #18650 pasada a En curso');
  assert.deepEqual(calls, [{ connector: 'Gestión BandIT', tool: 'mover_estado', args: { id: 18650, estado: '2000', comentario: 'Me pongo con ello.' } }]);
});

test('una respuesta de la pregunta hace su acción (con su confirmación si escribe en Gestión)', async () => {
  const id = addItem();
  calls.length = 0;
  const pre = await root.call('POST', `/api/watch/items/${id}/act`, { key: 'q0a1' });
  assert.equal(pre.data.status, 'preview');
  assert.equal(pre.data.tool, 'comentar_ticket');
  assert.equal(pre.data.text, '@Daniel Díez Hola Daniel, ¿en qué estado está? ¿Se puede cerrar?', 'sin texto de la IA, el de por defecto');
  assert.equal(calls.length, 0);
  // «Más tarde» → posponer 4 h, sin confirmación.
  const later = await root.call('POST', `/api/watch/items/${id}/act`, { key: 'q0a2' });
  assert.equal(later.data.status, 'done');
  assert.ok(row(id).snoozed_until > Date.now() + 3.9 * 3_600_000);
  assert.equal(row(id).status, 'new');
  const s = signals(id).map((x) => [x.kind, JSON.parse(x.data).via]);
  assert.deepEqual(s, [['snooze', 'pregunta']]);
  assert.equal((await root.call('POST', `/api/watch/items/${id}/act`, { key: 'q9a9' })).status, 400, 'una clave que no está: nada');
});

test('recordármelo, atendido y descartar; y cada elección queda como señal con el tipo de aviso y el cliente', async () => {
  const id = addItem();
  const r = await root.call('POST', `/api/watch/items/${id}/act`, { key: 'a2' });
  assert.equal(r.data.status, 'done');
  assert.match(r.data.done, /^Te lo recuerdo el lunes a las 9/);
  assert.equal(r.data.reminder.client, 'Simba Pets');
  assert.equal(r.data.reminder.person, 'Daniel Díez');
  assert.equal(JSON.parse(row(id).result).handled, 'reminder');
  const [sig] = signals(id);
  assert.deepEqual([sig.kind, sig.rule, sig.subject, sig.scope], ['recordatorio', 'incidencia', 'Simba Pets', 'simba pets']);
  assert.equal(JSON.parse(sig.data).ai, true);

  const id2 = addItem();
  assert.equal((await root.call('POST', `/api/watch/items/${id2}/act`, { key: 'atendido' })).data.done, 'Marcado como atendido');
  assert.equal(row(id2).status, 'accepted');
  assert.deepEqual(signals(id2).map((x) => x.kind), ['atendido']);
  const id3 = addItem();
  assert.equal((await root.call('POST', `/api/watch/items/${id3}/act`, { key: 'descartar' })).data.done, 'Descartado');
  assert.equal(row(id3).status, 'dismissed');
  assert.deepEqual(signals(id3).map((x) => x.kind), ['dismiss']);
  // Abrir lo hace la pantalla: aquí solo se apunta (y el aviso sigue pendiente).
  const id4 = addItem({ brief: { ...SIMBA, link: 'https://gestion.example.test/tickets/18650' } });
  const open = await root.call('POST', `/api/watch/items/${id4}/act`, { key: 'f1' });
  assert.equal(open.data.status, 'noted');
  assert.equal(row(id4).status, 'new');
  assert.deepEqual(signals(id4).map((x) => [x.kind, JSON.parse(x.data).ai]), [['abrir', false]]);
});

test('un aviso de otra persona: 404 al verlo y al actuar, sin llamar a nada', async () => {
  const id = addItem();
  calls.length = 0;
  assert.equal((await ana.call('GET', `/api/watch/items/${id}`)).status, 404);
  assert.equal((await ana.call('POST', `/api/watch/items/${id}/act`, { key: 'a0' })).status, 404);
  assert.equal((await ana.call('POST', `/api/watch/items/${id}/act`, { key: 'a0', confirm: true })).status, 404);
  assert.equal(calls.length, 0);
  assert.equal(row(id).status, 'new');
});
