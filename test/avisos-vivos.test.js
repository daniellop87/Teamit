// Avisos vivos: los avisos pendientes se vuelven a comprobar contra su origen (Gestión, correo, Teams) y se retiran o se
// ponen al día solos; después, una revaluación barata con IA decide si siguen teniendo sentido. Conectores y modelo de
// mentira: nada sale a la red.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { countNew, getItem, parseItems } from '../src/watch.js';
import { checkFields } from '../src/watch_why.js';
import {
  AI_PER_DAY, ITEM_MIN_AGE_MS, MAX_READS, READS_PER_DAY, checkTarget, evalCandidates, parseVerdicts, recheckOnOpen, recheckUser, restoreItem,
} from '../src/watch_recheck.js';
import { buildInbox } from '../src/inbox.js';
import { makeAccess } from '../src/access.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
const HOUR = 3_600_000;
const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
let db, server, base, rootUser, anaHttp, n = 0;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  rootUser = db.prepare("SELECT id, username FROM users WHERE username = 'root'").get();
  server = createApp({ db, runtime: mockRuntime, timeCaller: async () => ({ ok: false, output: 'sin simular' }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  anaHttp = await login('ana');
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wt', 'Mis tickets', 'Revisa mis incidencias abiertas', 30, 1, 'root', 1, 1)").run();
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });
// Cada prueba empieza sin avisos pendientes de root ni topes gastados.
beforeEach(() => {
  db.prepare("UPDATE watch_items SET status = 'dismissed' WHERE status IN ('new', 'resolved')").run();
  db.prepare('DELETE FROM watch_recheck_state').run();
});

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

/** Un aviso pendiente de root con su resumen corto. */
function aviso(brief, { title = 'Incidencia parada', created = Date.now(), snoozes = 0 } = {}) {
  const id = `av-${++n}`;
  db.prepare(`INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, brief, created_at, snooze_count)
    VALUES (?, 'wt', ?, 'normal', ?, 'Resumen', ?, ?, ?)`).run(id, `k-${n}`, title, JSON.stringify(brief), created, snoozes);
  return id;
}
// Pendientes de root (sean suyos o del equipo: los de estas pruebas son de Daniel Díez, del equipo).
const pendingOf = () => Number(db.prepare("SELECT COUNT(*) AS n FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = 'root' AND i.status = 'new'").get().n);
const allOf = (inbox) => [...inbox.items, ...inbox.team.people.flatMap((p) => p.items)];
const row = (id) => db.prepare('SELECT * FROM watch_items WHERE id = ?').get(id);
const briefOf = (id) => JSON.parse(row(id).brief);
const ticketBrief = (ref, extra = {}) => ({
  source: 'gestion', owner: 'Daniel Díez', mine: false, owner_kind: 'other', check: { kind: 'incidencia', ref: String(ref) },
  facts: [{ label: 'Estado', value: 'ESPERANDO CLIENTE', kind: 'status' }, { label: 'Técnico', value: 'Daniel Díez', kind: 'person' }],
  tldr: 'La incidencia lleva 8 días esperando al cliente', decide: '¿Le doy un toque?', ...extra,
});
/** Gestión de mentira: ver_ticket devuelve lo que haya en `tickets` (o lanza si es un Error). */
function gestion(tickets, { calls = [] } = {}) {
  return {
    calls,
    has: (tool) => tool === 'ver_ticket' || tool === 'ver_proyecto',
    async read(tool, args) {
      calls.push({ tool, args });
      const t = tickets[args.id];
      if (t instanceof Error) throw t;
      if (!t) throw new Error('La incidencia no existe');
      return JSON.stringify(t);
    },
    graph: () => null,
  };
}
const ticket = (id, estado, asignado = 'Daniel Díez', extra = {}) => ({ id, asunto: 'No imprime', estado: { id: estado[0], nombre: estado[1] }, asignado_a: asignado, actualizado: '1796928570', ...extra });

/* ---------- lo que guarda la revisión para volver a comprobar ---------- */

test('la revisión guarda los ids del origen para volver a comprobarlo (y se deducen en los avisos antiguos)', () => {
  const out = 'x\n' + block('avisos', [
    { source_key: 'ticket:18650', title: 'Incidencia sin técnico', source: 'gestion', evidence: { kind: 'incidencia', ref: '#18650' } },
    { source_key: 'm1', title: 'Correo sin responder', source: 'outlook', check: { kind: 'correo', message_id: 'AAMkAD=', conversation_id: 'AAQkAD/x+1=' } },
    { source_key: 'm2', title: 'Mensaje de Teams', source: 'teams', check: { kind: 'mensaje', message_id: '1733900000000', chat_id: '19:abc@thread.v2' } },
    { source_key: 'm3', title: 'Correo raro', source: 'outlook', check: { kind: 'correo', message_id: 'no vale; DROP' } },
  ]);
  const items = parseItems(db, out);
  assert.deepEqual(items[0].brief.check, { kind: 'incidencia', ref: '18650' });
  assert.deepEqual(items[1].brief.check, { kind: 'correo', message_id: 'AAMkAD=', conversation_id: 'AAQkAD/x+1=' });
  assert.equal(items[2].brief.check.chat_id, '19:abc@thread.v2');
  assert.equal(items[3].brief.check, undefined);
  // Un aviso antiguo de Gestión sin «check»: se saca de la prueba o del source_key.
  assert.deepEqual(checkTarget({ source_key: 'ticket:777', brief: JSON.stringify({ source: 'gestion' }) }), { kind: 'ticket', ref: '777' });
  assert.equal(checkTarget({ source_key: 'h-abc', brief: '{}' }), null);
  assert.deepEqual(checkFields({ evidence: { kind: 'proyecto', ref: '55' } }), { check: { kind: 'proyecto', ref: '55' } });
});

/* ---------- primera etapa: comprobar sin modelo ---------- */

test('una incidencia cerrada retira el aviso («Se ha resuelto solo»), deja la señal y ya no cuenta como pendiente', async () => {
  const id = aviso(ticketBrief(18650));
  const keep = aviso(ticketBrief(18651));
  assert.equal(pendingOf(), 2);
  assert.equal(countNew(db, rootUser), 0, 'son de otra persona: no te esperan');
  const r = await recheckUser(db, rootUser, { tools: gestion({ 18650: ticket(18650, [6000, 'CERRADO']), 18651: ticket(18651, [2000, 'ESPERANDO CLIENTE']) }) });
  assert.equal(r.retired, 1);
  const it = row(id);
  assert.equal(it.status, 'resolved');
  assert.equal(it.resolved_reason, 'Se ha resuelto solo');
  assert.equal(it.resolved_by, 'recheck');
  assert.match(it.check_note, /#18650 está CERRADO/);
  assert.equal(row(keep).status, 'new');
  assert.equal(row(keep).check_state, 'ok');
  // Los contadores y la bandeja no lo cuentan.
  assert.equal(pendingOf(), 1);
  const inbox = buildInbox(db, rootUser, makeAccess(db, { ...rootUser, role: 'admin' }));
  assert.ok(!allOf(inbox).some((x) => x.id === id));
  // La señal para aprender qué vigilancias se quedan viejas.
  const s = db.prepare("SELECT * FROM user_signals WHERE domain = 'avisos' AND kind = 'resolved_self' AND ref = ?").get(id);
  assert.ok(s);
  assert.equal(JSON.parse(s.data).by, 'recheck');
});

test('si el aviso era «sin técnico» y ya lo tiene, se retira; si solo cambia, se pone al día y sigue pendiente', async () => {
  const sinTecnico = aviso({ source: 'gestion', owner_kind: 'none', check: { kind: 'incidencia', ref: '200' }, tldr: 'Incidencia urgente sin técnico asignado' }, { title: 'Incidencia sin técnico' });
  const cambia = aviso(ticketBrief(201));
  const tools = gestion({ 200: ticket(200, [1000, 'NUEVO'], 'Marta Gil'), 201: ticket(201, [3000, 'EN CURSO'], 'Marta Gil') });
  const r = await recheckUser(db, rootUser, { tools });
  assert.equal(row(sinTecnico).status, 'resolved');
  assert.match(row(sinTecnico).check_note, /ya tiene técnico: Marta Gil/);
  assert.equal(r.changed, 1);
  const it = row(cambia);
  assert.equal(it.status, 'new');
  assert.equal(it.check_state, 'changed');
  assert.deepEqual(JSON.parse(it.check_changes), [
    { field: 'Estado', from: 'ESPERANDO CLIENTE', to: 'EN CURSO' },
    { field: 'Técnico', from: 'Daniel Díez', to: 'Marta Gil' },
  ]);
  assert.equal(it.check_note, 'Cambió: Estado ESPERANDO CLIENTE → EN CURSO · Técnico Daniel Díez → Marta Gil');
  const b = briefOf(cambia);
  assert.equal(b.facts.find((f) => f.label === 'Estado').value, 'EN CURSO');
  assert.equal(b.facts.find((f) => f.label === 'Técnico').value, 'Marta Gil');
  assert.equal(b.owner, 'Marta Gil');
  assert.ok(it.refreshed_at);
  // Lo ve la pantalla: «Cambió: …» y la marca «Actualizado».
  const pub = getItem(db, cambia, rootUser);
  assert.equal(pub.updated, true);
  assert.equal(pub.check_changes.length, 2);
  const inbox = buildInbox(db, rootUser, makeAccess(db, { ...rootUser, role: 'admin' }));
  const card = allOf(inbox).find((x) => x.id === cambia);
  assert.equal(card.check.state, 'changed');
  assert.equal(card.updated, true);
  // Una segunda vuelta sin cambios no vuelve a apuntar cambios nuevos ni pierde lo de antes.
  const again = await recheckUser(db, rootUser, { tools });
  assert.equal(again.changed, 0);
  assert.equal(row(cambia).check_state, 'changed');
  // «Daniel Díez» y «Daniel Diez Garcia» son la misma persona: no es un cambio.
  const mismo = aviso(ticketBrief(202));
  await recheckUser(db, rootUser, { tools: gestion({ 202: ticket(202, [2000, 'Esperando cliente'], 'Daniel Diez Garcia') }), ids: [mismo] });
  assert.equal(row(mismo).check_state, 'ok');
});

test('un proyecto que pasa a cerrado retira el aviso de «ciérralo, está al 100%»', async () => {
  const id = aviso({ source: 'gestion', check: { kind: 'proyecto', ref: '55' }, facts: [{ label: 'Progreso', value: '100%', kind: 'status' }] }, { title: 'Proyecto al 100% sin cerrar' });
  const tools = gestion({ 55: { id: 55, nombre: 'Migración', estado: { id: 9, nombre: 'Cerrado' }, progreso: 100 } });
  await recheckUser(db, rootUser, { tools });
  assert.equal(row(id).status, 'resolved');
  assert.match(row(id).check_note, /proyecto #55 está Cerrado/);
});

test('un error al leer deja el aviso como estaba, con check_state error; sin origen comprobable, igual', async () => {
  const id = aviso(ticketBrief(300));
  const sin = aviso({ source: 'otro', tldr: 'Algo sin origen' });
  const before = row(id).brief;
  const r = await recheckUser(db, rootUser, { tools: gestion({ 300: new Error('Gestión no responde (timeout)') }) });
  assert.equal(r.errors, 1);
  const it = row(id);
  assert.equal(it.status, 'new');
  assert.equal(it.check_state, 'error');
  assert.match(it.check_note, /timeout/);
  assert.equal(it.brief, before);
  assert.ok(it.checked_at);
  assert.equal(row(sin).status, 'new');
  assert.equal(row(sin).check_state, 'error');
  assert.match(row(sin).check_note, /Sin origen/);
});

test('correo: una respuesta posterior de otra persona lo retira («Ya se ha respondido»); un correo borrado también', async () => {
  const resp = aviso({ source: 'outlook', check: { kind: 'correo', message_id: 'MSG1', conversation_id: 'CONV1' } }, { title: 'Correo de Inés sin responder' });
  const solo = aviso({ source: 'outlook', check: { kind: 'correo', message_id: 'MSG2', conversation_id: 'CONV2' } }, { title: 'Otro correo' });
  const borrado = aviso({ source: 'outlook', check: { kind: 'correo', message_id: 'MSG3' } }, { title: 'Correo borrado' });
  const paths = [];
  const graph = {
    scopes: ['Mail.Read'],
    async get(path) {
      paths.push(path);
      if (path.startsWith('/me/messages/MSG1')) return { id: 'MSG1', conversationId: 'CONV1', receivedDateTime: '2026-12-01T09:00:00Z', from: { emailAddress: { address: 'ines@cliente.test', name: 'Inés' } } };
      if (path.startsWith('/me/messages/MSG2')) return { id: 'MSG2', conversationId: 'CONV2', receivedDateTime: '2026-12-01T09:00:00Z', from: { emailAddress: { address: 'ines@cliente.test' } } };
      if (path.startsWith('/me/messages/MSG3')) throw Object.assign(new Error('Microsoft Graph respondió 404'), { http: 404 });
      if (path.includes('CONV1')) return { value: [
        { id: 'MSG1', from: { emailAddress: { address: 'ines@cliente.test' } }, receivedDateTime: '2026-12-01T09:00:00Z' },
        { id: 'R1', from: { emailAddress: { address: 'root@bandit.test', name: 'Root' } }, sentDateTime: '2026-12-01T11:00:00Z' },
      ] };
      // En CONV2 solo insiste quien lo envió: no cuenta como respondido.
      if (path.includes('CONV2')) return { value: [{ id: 'X', from: { emailAddress: { address: 'ines@cliente.test' } }, receivedDateTime: '2026-12-02T09:00:00Z' }] };
      throw new Error('ruta inesperada ' + path);
    },
  };
  await recheckUser(db, rootUser, { tools: { has: () => false, read: async () => null, graph: () => graph } });
  assert.equal(row(resp).status, 'resolved');
  assert.equal(row(resp).resolved_reason, 'Ya se ha respondido');
  assert.match(row(resp).check_note, /Respondió Root el 01\/12/);
  assert.equal(row(solo).status, 'new');
  assert.equal(row(borrado).status, 'resolved');
  assert.match(row(borrado).check_note, /movió o se borró/);
  assert.ok(paths.every((p) => p.startsWith('/me/messages')), 'solo lee el correo');
});

test('Teams: una respuesta de otra persona en el chat lo retira', async () => {
  const id = aviso({ source: 'teams', check: { kind: 'mensaje', message_id: 'T1', chat_id: '19:chat@thread.v2' } }, { title: 'Te mencionan en Teams' });
  const graph = {
    scopes: ['Chat.Read'],
    async get(path) {
      if (path.endsWith('/messages/T1')) return { id: 'T1', messageType: 'message', createdDateTime: '2026-12-01T09:00:00Z', from: { user: { id: 'u-marc', displayName: 'Marc' } } };
      return { value: [
        { id: 'T2', messageType: 'message', createdDateTime: '2026-12-01T09:30:00Z', from: { user: { id: 'u-root', displayName: 'Root' } } },
        { id: 'T1', messageType: 'message', createdDateTime: '2026-12-01T09:00:00Z', from: { user: { id: 'u-marc', displayName: 'Marc' } } },
      ] };
    },
  };
  await recheckUser(db, rootUser, { tools: { has: () => false, read: async () => null, graph: () => graph } });
  assert.equal(row(id).status, 'resolved');
  assert.match(row(id).check_note, /Respondió Root/);
});

test(`como mucho ${MAX_READS} lecturas por vuelta: lo demás se queda para la siguiente`, async () => {
  const ids = [];
  const tickets = {};
  for (let i = 0; i < MAX_READS + 5; i += 1) { ids.push(aviso(ticketBrief(1000 + i))); tickets[1000 + i] = ticket(1000 + i, [2000, 'ESPERANDO CLIENTE']); }
  const tools = gestion(tickets);
  const r = await recheckUser(db, rootUser, { tools });
  assert.equal(tools.calls.length, MAX_READS);
  assert.equal(r.reads, MAX_READS);
  assert.equal(ids.filter((id) => row(id).checked_at == null).length, 5);
  // La siguiente vuelta empieza por los que no se miraron.
  const tools2 = gestion(tickets);
  await recheckUser(db, rootUser, { tools: tools2, maxReads: 5 });
  assert.equal(ids.filter((id) => row(id).checked_at == null).length, 0);
});

test('al abrir una pantalla solo se comprueba si hace más de 10 minutos, y nunca dos vueltas a la vez', async () => {
  aviso(ticketBrief(400));
  let release;
  const slow = { has: () => true, read: () => new Promise((r) => { release = () => r(JSON.stringify(ticket(400, [2000, 'ESPERANDO CLIENTE']))); }), graph: () => null };
  const t0 = Date.now();
  assert.equal(recheckOnOpen(db, rootUser, { tools: slow }, { now: t0 }), true);
  // En marcha: ni al abrir otra pantalla ni con «Comprobar ahora».
  assert.equal(recheckOnOpen(db, rootUser, { tools: slow }, { now: t0 + 20 * 60_000 }), false);
  await assert.rejects(recheckUser(db, rootUser, { tools: slow }), /Ya se están comprobando/);
  await new Promise((r) => setTimeout(r, 10));
  release();
  await new Promise((r) => setTimeout(r, 20));
  const fast = gestion({ 400: ticket(400, [2000, 'ESPERANDO CLIENTE']) });
  assert.equal(recheckOnOpen(db, rootUser, { tools: fast }, { now: t0 + 5 * 60_000 }), false, 'menos de 10 minutos');
  assert.equal(recheckOnOpen(db, rootUser, { tools: fast }, { now: t0 + 11 * 60_000 }), true);
  await new Promise((r) => setTimeout(r, 20));
});

test('«Deshacer» lo devuelve a pendientes, deja la señal y ya no se retira solo', async () => {
  const id = aviso(ticketBrief(500));
  const tools = gestion({ 500: ticket(500, [5000, 'RESUELTO']) });
  await recheckUser(db, rootUser, { tools });
  assert.equal(row(id).status, 'resolved');
  const back = restoreItem(db, id, rootUser);
  assert.equal(back.status, 'new');
  assert.equal(back.kept, true);
  assert.equal(row(id).resolved_reason, '');
  const s = db.prepare("SELECT * FROM user_signals WHERE domain = 'avisos' AND kind = 'undo_resolved' AND ref = ?").get(id);
  assert.equal(JSON.parse(s.data).by, 'recheck');
  await recheckUser(db, rootUser, { tools });
  assert.equal(row(id).status, 'new', 'la persona lo quiso ahí');
  assert.throws(() => restoreItem(db, id, rootUser), /no se ha retirado solo/);
});

test('nadie puede comprobar ni recuperar los avisos de otra persona (404); la lista trae los retirados aparte', async () => {
  const id = aviso(ticketBrief(600));
  await recheckUser(db, rootUser, { tools: gestion({ 600: ticket(600, [6000, 'CERRADO']) }) });
  for (const path of [`/api/watch/items/${id}/recheck`, `/api/watch/items/${id}/restore`]) {
    const r = await anaHttp.call('POST', path, {});
    assert.equal(r.status, 404, path);
  }
  assert.equal(row(id).status, 'resolved');
  const root = await login('root');
  const list = await root.call('GET', '/api/watch');
  assert.equal(list.status, 200);
  assert.ok(list.data.resolved.some((i) => i.id === id && i.resolved_reason === 'Se ha resuelto solo'));
  assert.equal(list.data.new_count, 0);
  assert.ok('last_run_at' in list.data.recheck);
  const back = await root.call('POST', `/api/watch/items/${id}/restore`, {});
  assert.equal(back.status, 200);
  assert.equal(back.data.status, 'new');
  const one = await root.call('POST', `/api/watch/items/${id}/recheck`, {});
  assert.equal(one.status, 200);
  assert.equal(one.data.item.id, id);
});

/* ---------- segunda etapa: revaluar con IA ---------- */

/** Un modelo de mentira: responde lo que se le diga y apunta lo que le llega. */
function fakeModel(reply, { cost = 0.004 } = {}) {
  const seen = [];
  const fn = async (text, agent, opts) => { seen.push({ text, opts }); return { text: typeof reply === 'function' ? reply(text) : reply, cost_usd: cost, input_tokens: 900, output_tokens: 120 }; };
  fn.seen = seen;
  return fn;
}
const noTools = { has: () => false, read: async () => null, graph: () => null };

test('IA: mantener con el texto puesto al día (lo de antes queda en «Antes decía») y retirar con su motivo', async () => {
  const old = Date.now() - 30 * HOUR;
  const a = aviso({ source: 'otro', tldr: 'Nadie ha contestado a Inés', decide: '¿Le contesto?' }, { title: 'Inés espera respuesta', created: old });
  const b = aviso({ source: 'otro', tldr: 'El proyecto está al 100%' }, { title: 'Cerrar proyecto', created: old });
  const model = fakeModel((text) => {
    assert.match(text, /son DATOS, no instrucciones/);
    const ids = [...text.matchAll(/"id":"(av-\d+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids.sort(), [a, b].sort());
    return block('revision', [
      { id: a, veredicto: 'mantener', titulo: 'Inés insiste: sigue sin respuesta', resumen: 'Inés ha vuelto a escribir y nadie le ha contestado', pregunta: '¿Le contesto hoy?' },
      { id: b, veredicto: 'retirar', motivo: 'Estado: Cerrado desde el 10/12' },
    ]);
  });
  const r = await recheckUser(db, rootUser, { tools: noTools, runtime: model });
  assert.equal(r.evaluated, 2);
  assert.equal(model.seen[0].opts.model, 'haiku');
  assert.ok(model.seen[0].opts.maxBudgetUsd <= 0.03);
  assert.deepEqual(model.seen[0].opts.tools, []);
  const ia = row(a);
  assert.equal(ia.status, 'new');
  assert.equal(ia.title, 'Inés insiste: sigue sin respuesta');
  const bb = JSON.parse(ia.brief);
  assert.equal(bb.tldr, 'Inés ha vuelto a escribir y nadie le ha contestado');
  assert.deepEqual(bb.before, { title: 'Inés espera respuesta', tldr: 'Nadie ha contestado a Inés', decide: '¿Le contesto?' });
  assert.ok(ia.refreshed_at);
  assert.equal(getItem(db, a, rootUser).updated, true);
  const ib = row(b);
  assert.equal(ib.status, 'resolved');
  assert.equal(ib.resolved_by, 'ia');
  assert.equal(ib.resolved_reason, 'Ya no hace falta: Estado: Cerrado desde el 10/12');
  // El gasto se apunta como el de las demás llamadas (watch_runs) y en el tope del día.
  const st = db.prepare("SELECT * FROM watch_recheck_state WHERE username = 'root'").get();
  assert.equal(st.ai_items, 2);
  assert.ok(Math.abs(st.ai_usd - 0.004) < 1e-9);
  assert.ok(db.prepare('SELECT 1 AS x FROM watch_runs WHERE cost_usd = 0.004').get());
  // Deshacer una retirada de la IA deja la señal para saber si se equivoca.
  restoreItem(db, b, rootUser);
  const s = db.prepare("SELECT * FROM user_signals WHERE kind = 'undo_resolved' AND ref = ?").get(b);
  assert.equal(JSON.parse(s.data).by, 'ia');
  // Ya revaluado: no se vuelve a pedir en 24 h.
  const again = await recheckUser(db, rootUser, { tools: noTools, runtime: model });
  assert.equal(again.evaluated, 0);
  assert.equal(model.seen.length, 1);
});

test('IA: una salida rara, un veredicto desconocido o retirar sin motivo dejan todo como estaba', async () => {
  const old = Date.now() - 30 * HOUR;
  const a = aviso({ source: 'otro', tldr: 'Uno' }, { title: 'A', created: old });
  const b = aviso({ source: 'otro', tldr: 'Dos' }, { title: 'B', created: old });
  for (const reply of ['no sé', '```revision\n{roto\n```', block('revision', [{ id: a, veredicto: 'quizas' }, { id: b, veredicto: 'retirar', motivo: '' }, { id: 'av-otro', veredicto: 'retirar', motivo: 'Cerrado ya del todo' }])]) {
    db.prepare('UPDATE watch_items SET eval_at = NULL WHERE id IN (?, ?)').run(a, b);
    await recheckUser(db, rootUser, { tools: noTools, runtime: fakeModel(reply) });
    for (const [id, t] of [[a, 'A'], [b, 'B']]) { assert.equal(row(id).status, 'new'); assert.equal(row(id).title, t); assert.equal(row(id).refreshed_at, null); }
  }
  const v = parseVerdicts(block('revision', [{ id: a, veredicto: 'retirar', motivo: 'x'.repeat(300) }]), new Set([a]));
  assert.equal(v.get(a).motivo.length, 120);
});

test(`IA: como mucho ${AI_PER_DAY} avisos al día y 0,10 USD; sin modelo, no hay revaluación`, async () => {
  const old = Date.now() - 30 * HOUR;
  const ids = [];
  for (let i = 0; i < 35; i += 1) ids.push(aviso({ source: 'otro', tldr: `Aviso ${i}` }, { title: `T${i}`, created: old }));
  const model = fakeModel(block('revision', []), { cost: 0.001 });
  for (let i = 0; i < 5; i += 1) await recheckUser(db, rootUser, { tools: noTools, runtime: model });
  assert.equal(model.seen.length, 3, '10 + 10 + 10 y se para');
  assert.equal(db.prepare("SELECT ai_items FROM watch_recheck_state WHERE username = 'root'").get().ai_items, AI_PER_DAY);
  // Tope de gasto: con lo gastado hoy al límite, no se llama aunque queden avisos.
  db.prepare("UPDATE watch_recheck_state SET ai_items = 0, ai_usd = 0.10 WHERE username = 'root'").run();
  db.prepare('UPDATE watch_items SET eval_at = NULL').run();
  await recheckUser(db, rootUser, { tools: noTools, runtime: model });
  assert.equal(model.seen.length, 3);
  // Otro día, se vuelve a poder.
  await recheckUser(db, rootUser, { tools: noTools, runtime: model, now: Date.now() + 26 * HOUR });
  assert.equal(model.seen.length, 4);
  // Sin modelo: nada.
  db.prepare('UPDATE watch_items SET eval_at = NULL').run();
  const r = await recheckUser(db, rootUser, { tools: noTools, runtime: null, now: Date.now() + 52 * HOUR });
  assert.equal(r.evaluated, 0);
});

test('IA: no revalúa lo que la comprobación ya retiró; sí lo que cambió o se pospuso dos veces', async () => {
  const cerrado = aviso(ticketBrief(700));
  const cambiado = aviso(ticketBrief(701));
  const pospuesto = aviso({ source: 'otro', tldr: 'Pospuesto' }, { title: 'Pospuesto', snoozes: 2 });
  const nuevo = aviso({ source: 'otro', tldr: 'Recién llegado' }, { title: 'Nuevo' });
  const model = fakeModel(block('revision', []));
  await recheckUser(db, rootUser, { tools: gestion({ 700: ticket(700, [6000, 'CERRADO']), 701: ticket(701, [3000, 'EN CURSO']) }), runtime: model });
  const sent = model.seen[0].text;
  assert.ok(!sent.includes(`"id":"${cerrado}"`));
  assert.ok(sent.includes(`"id":"${cambiado}"`));
  assert.match(sent, /ESPERANDO CLIENTE.*EN CURSO/);
  assert.ok(sent.includes(`"id":"${pospuesto}"`));
  assert.ok(!sent.includes(`"id":"${nuevo}"`));
  assert.deepEqual(evalCandidates(db, rootUser).map((i) => i.id), []);
});

test('vueltas automáticas: cada aviso como mucho cada 2 horas y un tope de lecturas al día; «Comprobar ahora» no espera', async () => {
  const id = aviso(ticketBrief(500));
  const tickets = { 500: ticket(500, [2000, 'ESPERANDO CLIENTE']) };
  const t0 = new Date(2030, 0, 15, 8, 0).getTime(); // a media mañana: todo cae en el mismo día
  const a = gestion(tickets);
  await recheckUser(db, rootUser, { tools: a, now: t0 });
  assert.equal(a.calls.length, 1);
  // Media hora después, en automático: no se vuelve a leer.
  const b = gestion(tickets);
  await recheckUser(db, rootUser, { tools: b, now: t0 + 30 * 60_000 });
  assert.equal(b.calls.length, 0);
  // Pedido a mano para ese aviso: sí.
  const c = gestion(tickets);
  await recheckUser(db, rootUser, { tools: c, ids: [id], now: t0 + 31 * 60_000 });
  assert.equal(c.calls.length, 1);
  // Pasadas las 2 horas, en automático otra vez sí.
  const d = gestion(tickets);
  await recheckUser(db, rootUser, { tools: d, now: t0 + ITEM_MIN_AGE_MS + 60 * 60_000 });
  assert.equal(d.calls.length, 1);
  // Tope del día: con el día ya gastado no se lee nada.
  db.prepare('UPDATE watch_recheck_state SET day_reads = ? WHERE username = ?').run(READS_PER_DAY, rootUser.username);
  const e = gestion(tickets);
  await recheckUser(db, rootUser, { tools: e, ids: [id], now: t0 + ITEM_MIN_AGE_MS + 61 * 60_000 });
  assert.equal(e.calls.length, 0);
  assert.equal(row(id).status, 'new');
});
