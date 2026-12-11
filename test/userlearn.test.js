// «Lo que sé de ti»: las señales que deja la persona (recordatorios, asignaciones, imputación, acciones del chat), el
// aprendizaje sin modelo con sus umbrales, dónde se aplica (silenciar recordatorios en la detección, rellenar borradores,
// subir a quien sueles asignar), las preferencias dichas en el chat (bloque ```preferencias oculto, guardado, en el prompt
// siguiente y «olvida»), que solo la persona las ve, que al registro no va el texto y la poda. Todo simulado: ni Gestión,
// ni Microsoft, ni un modelo de verdad.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { setMcpEnabled, syncNative } from '../src/mcp/registry.js';
import { acceptReminder, completeReminder, createReminder, dismissReminder, snoozeReminder, updateReminder } from '../src/reminders.js';
import { detectForUser } from '../src/reminder_detect.js';
import { createDrafts, imputeDrafts, updateDraft } from '../src/timecal.js';
import { assistContext, quickParse, resolve } from '../src/timeassist.js';
import { createPerson, proposeAssignment, suggest, dismissAssignment } from '../src/people.js';
import { dismissAction, parseActions, streamVisible } from '../src/chat.js';
import { buildInbox } from '../src/inbox.js';
import { makeAccess } from '../src/access.js';
import {
  BOOST, MIN_N, boostCandidates, consistent, learnFor, learnTick, learnedActionTypes, prefChatLines, pruneSignals, recordSignal, reminderSilencer, saveSaid, timeDefaults,
} from '../src/userlearn.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_REMINDERS_PARSE_MODEL = '0';
const PASS = 'contrasena-larga-1';
const DAY = 86_400_000;
let db, server, base, users, ana, ben, root;
let chatReply = null;
const prompts = [];
const runtime = async (prompt, agent, ctx) => {
  if (String(prompt).startsWith('[[CHAT]]')) { prompts.push(String(prompt)); if (chatReply) return chatReply(String(prompt)); }
  return mockRuntime(prompt, agent, ctx);
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  users = Object.fromEntries(db.prepare('SELECT id, username, role FROM users').all().map((u) => [u.username, u]));
  syncNative(db, { servers: [{ name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools: ['comentar_ticket', 'buscar_tickets', 'quien_soy'] }] });
  for (const c of db.prepare('SELECT id FROM connectors').all()) setMcpEnabled(db, c.id, true);
  server = createApp({ db, runtime, reminderTools: { has: () => false, read: async () => null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  ana = await login('ana'); ben = await login('ben'); root = await login('root');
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
async function until(fn, ms = 4000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('no llegó'); await new Promise((r) => setTimeout(r, 20)); }
}
const signals = (u, domain) => db.prepare('SELECT * FROM user_signals WHERE user_id = ? AND domain = ? ORDER BY created_at, rowid').all(u.id, domain);
const prefs = (u, domain = null) => db.prepare("SELECT * FROM user_prefs WHERE user_id = ? AND status <> 'deleted' AND (? IS NULL OR domain = ?)").all(u.id, domain, domain);
const wipe = (u) => { db.prepare('DELETE FROM user_signals WHERE user_id = ?').run(u.id); db.prepare('DELETE FROM user_prefs WHERE user_id = ?').run(u.id); };
/** Un recordatorio como los que sugiere el detector: con su regla y su ámbito. */
function detected(u, rule, scope, extra = {}) {
  const r = createReminder(db, u, { title: 'Sin responder: Luis te mencionó', source_key: `k:${Math.random()}`, source_label: 'Teams · Ventas › General', ...extra }, { source: 'teams', status: 'suggested', createdBy: 'agent' }).reminder;
  db.prepare('UPDATE reminders SET rule = ?, scope = ? WHERE id = ?').run(rule, scope, r.id);
  return r;
}

/* ---------- señales ---------- */

test('señales: aceptar, descartar, cambiar, posponer y completar un recordatorio dejan su regla y su ámbito (sin el título)', () => {
  const u = users.ana;
  wipe(u);
  const a = detected(u, 'teams:mention', 'teams · ventas › general');
  dismissReminder(db, u, a.id);
  const b = detected(u, 'teams:ask', 'chat con luis');
  acceptReminder(db, u, b.id, { title: 'Llamar a Luis' });
  updateReminder(db, u, b.id, { due_at: Date.now() + 2 * DAY });
  snoozeReminder(db, u, b.id, { preset: '1h' });
  completeReminder(db, u, b.id);
  const s = signals(u, 'recordatorios');
  assert.deepEqual(s.map((x) => x.kind), ['dismissed', 'accepted', 'edited', 'snoozed', 'completed']);
  assert.deepEqual([s[0].rule, s[0].scope, s[0].scope_label], ['teams:mention', 'teams · ventas › general', 'Teams · Ventas › General']);
  assert.equal(JSON.parse(s[1].data).title, true, 'aceptado con el título cambiado');
  for (const x of s) assert.doesNotMatch(x.data, /Luis te mencion|Llamar a Luis/, 'el título no se guarda');
});

test('señales: imputar (tal cual o retocado) e incidencias por cliente; asignar (la sugerida, otra o descartar); acciones del chat', async () => {
  const u = users.ana;
  wipe(u);
  // Tiempo: un borrador retocado y luego imputado (Gestión simulada).
  const [d] = createDrafts(db, u, [{ day: '2026-12-09', ticket_ref: '18615', client: 'Vytrus', minutes: 45, description: 'Revisión' }]);
  updateDraft(db, u, d.id, { minutes: 60, description: 'Revisión de copias' });
  const conn = db.prepare('SELECT * FROM connectors LIMIT 1').get();
  const out = await imputeDrafts(db, u, { ids: [d.id] }, { caller: async () => ({ ok: true, output: 'ok' }), target: { connector_id: conn.id, connector_name: conn.name, tool: 'comentar_ticket', system: 'Gestión' } });
  assert.equal(out.results[0].status, 'applied');
  const t = signals(u, 'imputacion');
  assert.deepEqual(t.map((x) => x.kind), ['draft_edited', 'imputed']);
  assert.deepEqual(JSON.parse(t[0].data).before.minutes, 45);
  assert.deepEqual([t[1].subject, JSON.parse(t[1].data).minutes, JSON.parse(t[1].data).description], ['Vytrus', 60, 'Revisión de copias']);

  // Asignación: lo sugerido, otra persona y un descarte.
  const marc = { id: createPerson(db, { name: 'Marc Esteve', gestion_id: '501', level: 'N2', skills: [{ name: 'Correo', level: 'experto' }] }) };
  const laia = { id: createPerson(db, { name: 'Laia Puig', gestion_id: '502', level: 'N2' }) };
  const q = { kind: 'project', ref: '901', title: 'Migrar buzones', client: 'Vytrus', category: 'Correo' };
  const s1 = await suggest(db, q, { user: u });
  assert.equal(s1.candidates[0].person_id, marc.id);
  proposeAssignment(db, u, { kind: 'project', ref: '901', person_id: marc.id });
  await suggest(db, { ...q, ref: '902' }, { user: u });
  const a2 = proposeAssignment(db, u, { kind: 'project', ref: '902', person_id: laia.id });
  dismissAssignment(db, u, a2.id);
  const s = signals(u, 'asignacion');
  assert.deepEqual(s.map((x) => x.kind), ['accepted', 'changed', 'dismissed']);
  assert.deepEqual([JSON.parse(s[1].data).suggested, JSON.parse(s[1].data).category, JSON.parse(s[1].data).client, s[1].subject], [marc.id, 'Correo', 'Vytrus', laia.id]);

  // Chat: rechazar una acción propuesta (se guarda para más adelante; no cambia nada).
  const now = Date.now();
  db.prepare("INSERT INTO chat_conversations (id, title, project_id, created_by, status, created_at, updated_at) VALUES ('cv1', 'x', 'general', 'ana', 'idle', ?, ?)").run(now, now);
  db.prepare("INSERT INTO chat_messages (id, conversation_id, role, body, created_at) VALUES ('m1', 'cv1', 'assistant', 'Te propongo', ?)").run(now);
  db.prepare("INSERT INTO chat_actions (id, conversation_id, message_id, kind, title, payload, created_at) VALUES ('ac1', 'cv1', 'm1', 'connector_call', 'Cerrar el ticket', ?, ?)")
    .run(JSON.stringify({ connector_name: 'Gestión BandIT', tool: 'editar_ticket', arguments: { id: 1 } }), now);
  dismissAction(db, 'ac1', u);
  const c = signals(u, 'chat');
  assert.deepEqual([c[0].kind, c[0].rule, c[0].scope_label, JSON.parse(c[0].data).tool], ['rejected', 'connector_call', 'Gestión BandIT', 'editar_ticket']);
  assert.doesNotMatch(c[0].data, /arguments/, 'sin los argumentos');
});

/* ---------- umbrales ---------- */

test('aprender: por debajo del umbral nada; en el umbral (4 y 75 %) se aprende, con su evidencia', () => {
  const u = users.ben;
  wipe(u);
  const now = Date.now();
  const dis = (i) => recordSignal(db, u, { domain: 'recordatorios', kind: 'dismissed', rule: 'teams:mention', scope: 'Teams · Ventas › General', scope_label: 'Teams · Ventas › General' }, { now: now - i * DAY });
  for (let i = 0; i < MIN_N - 1; i += 1) dis(i + 1);
  assert.equal(prefs(u).length, 0, '3 descartes: todavía no');
  // Dos aceptados: 3 de 5 = 60 % < 75 %.
  for (const i of [1, 2]) recordSignal(db, u, { domain: 'recordatorios', kind: 'accepted', rule: 'teams:mention', scope: 'Teams · Ventas › General' }, { now: now - i * DAY });
  dis(0.5);
  assert.equal(prefs(u).length, 0, '4 de 6 (67 %): todavía no');
  dis(0.2); dis(0.1);
  const p = prefs(u, 'recordatorios');
  assert.equal(p.length, 1, '6 de 8 (75 %): aprendido');
  assert.match(p[0].text, /Mención sin contestar.*Teams · Ventas › General/);
  assert.equal(JSON.parse(p[0].data).action, 'silenciar');
  assert.match(JSON.parse(p[0].evidence).text, /^Descartado 6 de 8 veces en los últimos \d+ días\.$/);
  assert.equal(p[0].seen_at, null, 'pendiente del aviso «He aprendido»');
});

test('aprender: pesa más lo reciente (media vida de 3 semanas)', () => {
  const now = Date.now();
  const items = (old, recent) => [...Array(4)].map((_, i) => ({ value: old, at: now - (50 + i) * DAY })).concat([...Array(4)].map((_, i) => ({ value: recent, at: now - i * DAY })));
  // 4 y 4: sin pesar sería el 50 %. Lo reciente manda.
  const c = consistent(items('si', 'no'), now);
  assert.equal(c?.value, 'no');
  assert.ok(c.share > 0.75);
  // Al revés: lo que hacía antes ya no cuenta como costumbre.
  assert.equal(consistent(items('no', 'si'), now)?.value, 'si');
  assert.equal(consistent([{ value: 'no', at: now }, { value: 'no', at: now }, { value: 'no', at: now }], now), null, 'menos de 4: nada');
});

test('recordatorios: la detección no vuelve a sugerir lo que siempre descartas (y lo dicho en el chat también silencia)', async () => {
  const u = users.ben;
  wipe(u);
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(u.id);
  db.prepare("INSERT OR REPLACE INTO reminder_settings (user_id, sources, self_name, updated_at) VALUES (?, ?, 'Ben Gil', ?)").run(u.id, JSON.stringify({ ticket: 'suggest', email: 'off', teams: 'off', connector: 'off', agent: 'suggest' }), Date.now());
  const now = Date.now();
  for (let i = 0; i < 4; i += 1) recordSignal(db, u, { domain: 'recordatorios', kind: 'dismissed', rule: 'ticket:waiting', scope: 'Vytrus', scope_label: 'Vytrus' }, { now: now - i * DAY });
  assert.equal(prefs(u, 'recordatorios').length, 1);
  const day = (n) => new Date(now - n * DAY).toISOString().slice(0, 10);
  const tickets = { tickets: [
    { id: 18602, asunto: 'Impresora', estado: 'Esperando cliente', organizacion: 'Vytrus', actualizado: `${day(6)}T10:00:00`, asignado: 'Ben Gil' },
    { id: 18603, asunto: 'Escáner', estado: 'Esperando cliente', organizacion: 'Acme', actualizado: `${day(6)}T10:00:00`, asignado: 'Ben Gil' },
  ] };
  const tools = { has: (t) => ['buscar_tickets'].includes(t), read: async () => JSON.stringify(tickets) };
  const r = await detectForUser(db, u, { tools, now });
  assert.equal(r.silenced, 1, 'el de Vytrus se silencia');
  const rows = db.prepare('SELECT source_ref, status, rule, scope FROM reminders WHERE user_id = ? ORDER BY source_ref').all(u.id);
  assert.deepEqual(rows.map((x) => [x.source_ref, x.status, x.rule, x.scope]), [['18602', 'dismissed', 'ticket:waiting', 'vytrus'], ['18603', 'suggested', 'ticket:waiting', 'acme']]);
  // Otra vuelta: no se cuenta dos veces lo mismo.
  await detectForUser(db, u, { tools, now: now + 60_000 });
  assert.equal(prefs(u, 'recordatorios')[0].times_applied, 1);
  // Lo dicho: «no me avises de los canales de ventas».
  saveSaid(db, u, { text: 'No me avises de los canales de ventas', domain: 'recordatorios', data: { origen: 'teams', contiene: 'ventas' } });
  assert.ok(reminderSilencer(db, u, { rule: 'teams:mention', scope: 'teams · ventas › general' }, { count: false }));
  assert.equal(reminderSilencer(db, u, { rule: 'teams:mention', scope: 'teams · soporte › general' }, { count: false }), null);
  assert.equal(reminderSilencer(db, u, { rule: 'email:mail', scope: 'ventas@acme.com' }, { count: false }), null, 'solo Teams');
});

test('imputación: lo habitual de un cliente rellena el borrador (duración y descripción) y el tipo de actuación', () => {
  const u = users.ben;
  wipe(u);
  const now = Date.now();
  for (let i = 0; i < 4; i += 1) {
    recordSignal(db, u, { domain: 'imputacion', kind: 'imputed', subject: 'Vytrus', data: { minutes: 60, description: `Revisión de copias ${i + 1}` } }, { now: now - i * DAY });
    recordSignal(db, u, { domain: 'imputacion', kind: 'incident', subject: 'Vytrus', data: { action_type: 'PV' } }, { now: now - i * DAY });
  }
  const p = prefs(u, 'imputacion');
  assert.equal(p.length, 1);
  assert.deepEqual(JSON.parse(p[0].data), { client: 'Vytrus', minutes: 60, description: 'Revisión de copias 1', action_type: 'PV' });
  assert.match(p[0].text, /Con Vytrus sueles imputar 1 h, «Revisión de copias 1», tipo PV/);
  assert.deepEqual(learnedActionTypes(db, u), { Vytrus: 'PV' });
  // Sin duración, con un cliente conocido: el borrador sale con lo habitual.
  const ctx = assistContext(db, u, now);
  ctx.clients.push('Vytrus');
  const raw = quickParse('imputa lo de Vytrus de ayer', { today: ctx.today, clients: ctx.clients });
  assert.equal(raw.length, 1);
  assert.equal(raw[0].minutos, 0);
  return resolve(db, u, raw, { ctx, search: false, now }).then((items) => {
    assert.equal(items[0].minutes, 60);
    assert.equal(items[0].description, 'Revisión de copias 1');
    assert.deepEqual([items[0].learned.minutes, items[0].learned.description], [true, true]);
    assert.equal(prefs(u, 'imputacion')[0].times_applied, 1);
    // Lo dicho manda sobre lo aprendido: «los de Vytrus son 30 min».
    saveSaid(db, u, { text: 'Los de Vytrus son 30 min', domain: 'imputacion', data: { cliente: 'Vytrus', minutos: 30 } });
    assert.equal(timeDefaults(db, u, 'vytrus').minutes, 30);
    // Lo que dice la persona no se toca.
    assert.equal(quickParse('ayer 45 min con Vytrus', { today: ctx.today, clients: ctx.clients })[0].minutos, 45);
  });
});

test('asignación: quien sueles elegir sube en la sugerencia, con el motivo', async () => {
  const u = users.ben;
  wipe(u);
  const marc = db.prepare("SELECT * FROM team_people WHERE name = 'Marc Esteve'").get();
  const laia = db.prepare("SELECT * FROM team_people WHERE name = 'Laia Puig'").get();
  const q = { kind: 'project', ref: '950', title: 'Buzón compartido', client: 'Acme', category: 'Correo' };
  const before = await suggest(db, q, { user: u });
  assert.equal(before.candidates[0].person_id, marc.id, 'sin nada aprendido, Marc (sabe de correo)');
  for (let i = 0; i < 4; i += 1) {
    await suggest(db, { ...q, ref: String(960 + i) }, { user: u });
    proposeAssignment(db, u, { kind: 'project', ref: String(960 + i), person_id: laia.id });
  }
  const p = prefs(u, 'asignacion');
  assert.ok(p.some((x) => /Lo de «Correo» sueles asignárselo a Laia Puig/.test(x.text)));
  const after = await suggest(db, { ...q, ref: '999' }, { user: u });
  const top = after.candidates.find((c) => c.person_id === laia.id);
  assert.match(top.reasons[0], /^Sueles asignarle esto \(4 de 4\)$/);
  assert.equal(top.score, Math.min(100, before.candidates.find((c) => c.person_id === laia.id).score + BOOST));
  // Es un empujón, no manda: Marc sabe mucho de correo y sigue delante; el orden sigue siendo por puntuación.
  assert.deepEqual(after.candidates.map((c) => c.score), [...after.candidates.map((c) => c.score)].sort((a, b) => b - a));
  // Otra persona no hereda lo de Ben.
  const other = await suggest(db, { ...q, ref: '998' }, { user: users.ana });
  assert.ok(!other.candidates.some((c) => (c.reasons || []).some((r) => /Sueles/.test(r))));
  // Lo descartado no cuenta como elegido.
  assert.equal(boostCandidates(db, null, q, after.candidates), after.candidates);
});

/* ---------- el chat ---------- */

test('chat: ```preferencias no se ve, se guarda, llega al siguiente prompt y «olvida» la borra', async () => {
  const u = users.ana;
  wipe(u);
  assert.equal(streamVisible('Vale.\n```preferencias\n[{"texto":"x"}]\n```'), 'Vale.\n');
  assert.equal(streamVisible('Vale.\n```preferencias\n[{"tex'), 'Vale.\n');
  assert.equal(parseActions(db, 'Hecho.\n```preferencias\n[]\n```').visible, 'Hecho.');
  const conv = (await ana.call('POST', '/api/chat', {})).data.conversation;
  chatReply = () => 'Entendido, a partir de ahora así.\n\n```preferencias\n' + JSON.stringify([
    { texto: 'Respóndeme más corto', ambito: 'chat' },
    { texto: 'Los de Vytrus son PV y 1 h', ambito: 'imputacion', datos: { cliente: 'Vytrus', tipo: 'PV', minutos: 60 } },
    { texto: 'Mi contraseña de Gestión es hunter2', ambito: 'general' },
  ]) + '\n```';
  await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: 'respóndeme más corto, y los de Vytrus son PV y 1 h' });
  const last = () => db.prepare("SELECT * FROM chat_messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(conv.id);
  const msg = await until(() => last());
  assert.doesNotMatch(msg.body, /```|preferencias|"texto"/);
  assert.match(msg.body, /Lo apunto en \[Lo que sé de ti\]\(#\/sobre-ti\)\./);
  const saved = prefs(u);
  assert.deepEqual(saved.map((p) => p.text).sort(), ['Los de Vytrus son PV y 1 h', 'Respóndeme más corto'], 'el secreto no se guarda');
  assert.ok(saved.every((p) => p.origin === 'said'));
  assert.deepEqual(timeDefaults(db, u, 'Vytrus').action_type, 'PV');
  // El siguiente prompt las lleva, entre etiquetas de datos, con la regla.
  const short = saved.find((p) => p.domain === 'chat');
  chatReply = () => 'Hecho, lo olvido.\n```preferencias\n' + JSON.stringify([{ accion: 'borrar', id: short.id.slice(0, 8) }]) + '\n```';
  await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: 'olvida que te pedí respuestas cortas' });
  await until(() => db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id = ? AND role = 'assistant'").get(conv.id).n === 2);
  const p = prompts.at(-1);
  assert.match(p, /```preferencias/);
  assert.match(p, /Nunca guardes lo que vale solo una vez/);
  assert.match(p, new RegExp(`${short.id.slice(0, 8)} · chat · Respóndeme más corto · te lo dijo`));
  assert.match(last().body, /Olvidado: «Respóndeme más corto»\./);
  assert.deepEqual(prefs(u).map((x) => x.text), ['Los de Vytrus son PV y 1 h']);
  // Solo las suyas: un id de Ben no se toca desde la conversación de Ana.
  const benPref = saveSaid(db, users.ben, { text: 'Prefiero tablas', domain: 'chat' }).pref;
  chatReply = () => 'Vale.\n```preferencias\n' + JSON.stringify([{ accion: 'borrar', id: benPref.id.slice(0, 8) }]) + '\n```';
  await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: 'olvida eso' });
  await until(() => db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id = ? AND role = 'assistant'").get(conv.id).n === 3);
  assert.ok(db.prepare('SELECT 1 AS x FROM user_prefs WHERE id = ?').get(benPref.id), 'la de Ben sigue');
  chatReply = null;
  // Como mucho 20 líneas, lo relevante primero.
  for (let i = 0; i < 30; i += 1) saveSaid(db, u, { text: `Preferencia de relleno ${i}`, domain: 'general' });
  saveSaid(db, u, { text: 'Las copias de Contoso se revisan los viernes', domain: 'general' });
  const lines = prefChatLines(db, 'ana', { query: '¿cuándo revisamos las copias de Contoso?' });
  const items = lines.filter((l) => /^- [0-9a-f]{8} · /.test(l));
  assert.equal(items.length, 20);
  assert.match(items[0], /copias de Contoso/);
});

/* ---------- privacidad ---------- */

test('API: solo la persona ve y cambia lo suyo (ni un administrador); al registro no va el texto; el aviso «He aprendido» y deshacer', async () => {
  const u = users.ana;
  wipe(u);
  const now = Date.now();
  for (let i = 0; i < 4; i += 1) recordSignal(db, u, { domain: 'recordatorios', kind: 'dismissed', rule: 'email:mail', scope: 'boletin@proveedor.com', scope_label: 'boletin@proveedor.com' }, { now: now - i * DAY });
  const said = saveSaid(db, u, { text: 'Lo de Vytrus siempre va a Marc', domain: 'asignacion', data: { persona: 'Marc', cliente: 'Vytrus' } }).pref;
  assert.equal(said.data.person_name, 'Marc Esteve', 'la persona se reconoce por su nombre de pila');

  const mine = await ana.call('GET', '/api/me/prefs');
  assert.equal(mine.status, 200);
  assert.equal(mine.data.prefs.length, 2);
  assert.equal(mine.data.news.length, 1);
  assert.ok(mine.data.signals.total >= 4);
  const learned = mine.data.news[0];
  assert.match(learned.evidence_text, /^Descartado 4 de 4 veces/);
  // Otros: como si no existiera. También para un administrador.
  for (const who of [ben, root]) {
    const theirs = (await who.call('GET', '/api/me/prefs')).data.prefs.map((x) => x.id);
    assert.ok(!theirs.includes(said.id) && !theirs.includes(learned.id));
    assert.equal((await who.call('PATCH', `/api/me/prefs/${said.id}`, { text: 'otra cosa' })).status, 404);
    assert.equal((await who.call('DELETE', `/api/me/prefs/${said.id}`)).status, 404);
    assert.equal((await who.call('POST', `/api/me/prefs/${said.id}/pause`)).status, 404);
  }
  // La Bandeja de Ana trae el aviso; la de Ben no.
  const box = buildInbox(db, users.ana, makeAccess(db, users.ana));
  const item = box.items.find((i) => i.kind === 'learned');
  assert.ok(item);
  assert.match(item.title, /^He aprendido: No te sugiero «Te piden algo por correo» de boletin@proveedor\.com/);
  assert.deepEqual(item.actions.map((a) => a.label), ['Entendido', 'Deshacer', 'Ver']);
  assert.ok(!buildInbox(db, users.ben, makeAccess(db, users.ben)).items.some((i) => i.id === learned.id), 'lo de Ana no sale en la Bandeja de Ben');
  // Editar, pausar, reanudar.
  assert.equal((await ana.call('PATCH', `/api/me/prefs/${said.id}`, { text: 'Lo de Vytrus va a Marc Esteve' })).data.text, 'Lo de Vytrus va a Marc Esteve');
  assert.equal((await ana.call('PATCH', `/api/me/prefs/${said.id}`, { text: 'mi password es abc' })).status, 400, 'nada de secretos');
  assert.equal((await ana.call('POST', `/api/me/prefs/${said.id}/pause`)).data.status, 'paused');
  assert.equal(reminderSilencer(db, u, { rule: 'email:mail', scope: 'boletin@proveedor.com' }, { count: false })?.id, learned.id);
  assert.equal((await ana.call('POST', `/api/me/prefs/${said.id}/resume`)).data.status, 'active');
  // «Deshacer» en el aviso: se olvida y no se vuelve a aprender con lo de antes.
  assert.equal((await ana.call('POST', `/api/me/prefs/${learned.id}/undo`)).status, 200);
  assert.equal(reminderSilencer(db, u, { rule: 'email:mail', scope: 'boletin@proveedor.com' }, { count: false }), null);
  learnFor(db, u);
  assert.equal(prefs(u, 'recordatorios').length, 0, 'las mismas señales no lo devuelven');
  for (let i = 0; i < 4; i += 1) recordSignal(db, u, { domain: 'recordatorios', kind: 'dismissed', rule: 'email:mail', scope: 'boletin@proveedor.com' }, { now: Date.now() + (i + 1) * 1000 });
  assert.equal(prefs(u, 'recordatorios').length, 1, 'con señales nuevas, sí');
  // Al registro: ámbito y origen, nunca el texto.
  const ev = db.prepare("SELECT * FROM events WHERE entity_type = 'user_pref'").all();
  assert.ok(ev.length >= 4);
  for (const e of ev) assert.doesNotMatch(e.detail, /Vytrus|Marc|boletin|sugiero|password/i);
  assert.ok(ev.every((e) => !['approval_requested'].includes(e.type)));
  // Resumen de señales: solo números.
  const sig = (await ana.call('GET', '/api/me/signals')).data;
  assert.ok(sig.by_domain.recordatorios.dismissed >= 8);
  assert.doesNotMatch(JSON.stringify(sig), /boletin/);
  // Olvidar todo: con confirmación.
  assert.equal((await ana.call('POST', '/api/me/prefs/forget-all', { confirm: 'si' })).status, 400);
  const gone = (await ana.call('POST', '/api/me/prefs/forget-all', { confirm: 'OLVIDAR' })).data;
  assert.ok(gone.prefs >= 2 && gone.signals >= 8);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_signals WHERE user_id = ?').get(u.id).n, 0);
  assert.ok(prefs(users.ben).length >= 1, 'lo de Ben sigue');
});

test('poda: 180 días y como mucho N señales por persona; el planificador poda y aprende', () => {
  const u = users.ben;
  wipe(u);
  const now = Date.now();
  recordSignal(db, u, { domain: 'chat', kind: 'approved', rule: 'create_tickets' }, { now: now - 200 * DAY, learn: false });
  for (let i = 0; i < 30; i += 1) recordSignal(db, u, { domain: 'chat', kind: 'approved', rule: 'create_tickets' }, { now: now - i * 1000, learn: false });
  assert.equal(pruneSignals(db, { now, userId: u.id, keepPerUser: 20 }), 11);
  const left = signals(u, 'chat');
  assert.equal(left.length, 20);
  assert.ok(left.every((s) => s.created_at > now - 30 * 1000), 'se quedan las más recientes');
  for (let i = 0; i < 4; i += 1) recordSignal(db, u, { domain: 'asignacion', kind: 'chosen', subject: 'p1', scope_label: 'Pepa', data: { client: 'Acme' } }, { now: now - i * DAY, learn: false });
  assert.equal(prefs(u, 'asignacion').length, 0, 'sin aprender todavía');
  const r = learnTick(db, { now });
  assert.ok(r.learned >= 1);
  assert.match(prefs(u, 'asignacion')[0].text, /Lo de Acme sueles asignárselo a Pepa/);
});
