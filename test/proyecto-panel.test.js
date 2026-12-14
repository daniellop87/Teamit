// Panel del proyecto de trabajo: resumen, hallazgos y decisiones, tablero, conectores por proyecto, conversación y enlaces.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { runTicket } from '../src/runner.js';
import { createWork, extractNotes, importanceOf, ingestRun, workDetail } from '../src/work.js';
import { summaryState, boardColumn, workCockpit, workPromptLines } from '../src/work_cockpit.js';
import { restrictMcpToWork, restrictProposableToWork, setWorkConnectors, workConnectorsView, workConnectorIds } from '../src/work_connectors.js';
import { chatTeam, parseMentions, routeMessage, MAX_RESPONDERS, MAX_REPLIES, settled } from '../src/work_chat.js';
import { linksFromRuns, linksText, syncLinks, workLinks } from '../src/work_links.js';
import { AuthExpiredError, resetRuntimeAuth } from '../src/claude_auth.js';
import { applyDefaults, setMcpEnabled, setWebLinks, syncNative, toolsOf } from '../src/mcp/registry.js';
import { nativeMcp } from '../src/mcp/native.js';
import { saveSettings } from '../src/agent_settings.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const PROYECTO = '```proyecto\n' + JSON.stringify({
  hallazgos: [{ titulo: 'Controlador de dominio 2012 R2 fuera de soporte', texto: 'SRVDCAG01 sigue con Windows Server 2012 R2', importancia: 'alta' }, { titulo: 'Nombres de OU incoherentes', texto: 'Mezcla de mayúsculas', importancia: 'baja' }],
  faltan: [{ que: 'Inventario de impresoras de la sede', buscado_en: 'CMDB y BookStack', pedir_a: 'Soporte de la sede' }],
  decisiones: [{ pregunta: '¿Entra Connect Sync o Cloud Sync?', contexto: 'Hay un solo bosque', opciones: [{ etiqueta: 'Entra Connect Sync', pros: 'Maduro', contras: 'Hay que mantener un servidor' }, { etiqueta: 'Cloud Sync', pros: 'Ligero', contras: 'Menos funciones' }], recomendacion: 'Entra Connect Sync', importancia: 'alta' }],
}) + '\n```';
const REPORT = `## Inventario AD de AGORA\n\n${'Texto del informe con datos. '.repeat(30)}\n\n${PROYECTO}`;

let db, base, server, root, ana, ben, carla, A;
const spy = { delay: 150, chat: (agentId, prompt) => `Respuesta de ${agentId}.`, prompts: [], tickets: [] };
const runtime = async (prompt, agent) => {
  if (String(prompt).startsWith('[[PROYECTO]]')) {
    spy.prompts.push({ agent: agent.id, prompt });
    const r = spy.chat(agent.id, prompt);
    if (r instanceof Error) throw r;
    return r;
  }
  spy.tickets.push(agent.id);
  await new Promise((r) => setTimeout(r, spy.delay));
  return 'Hecho.';
};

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
const until = async (fn, ms = 6000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

let seq = 0;
function ticket(workId, { title, status = 'todo', assignee = 'sysadmin', parent = null, description = '' }) {
  const id = `t-${++seq}-${randomUUID().slice(0, 6)}`;
  const now = Date.now() + seq;
  db.prepare('INSERT INTO tickets (id, title, description, status, priority, assignee_id, parent_id, project_id, work_id, created_at, updated_at) VALUES (?, ?, ?, ?, \'medium\', ?, ?, ?, ?, ?, ?)')
    .run(id, title, description, status, assignee, parent, A.id, workId, now, now);
  return id;
}
function succeeded(ticketId, agentId, { output = 'ok', tools = [] } = {}) {
  const id = randomUUID();
  const now = Date.now();
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at, finished_at, output, tool_calls) VALUES (?, ?, ?, 'succeeded', ?, ?, ?, ?)").run(id, ticketId, agentId, now - 1000, now, output, JSON.stringify(tools));
  return id;
}
/** Un proyecto de trabajo de la usuaria «ana» con tareas en varios estados y lo que dice el bloque proyecto. */
function seedWork(name = 'Agora · Estudio migración identidades') {
  const w = createWork(db, { projectId: A.id, name, client: 'Agora', goal: 'Estudio y diseño de la migración de identidades', createdBy: 'ana' });
  const t1 = ticket(w.id, { title: 'Recopilar inventario AD actual de AGORA', status: 'review', assignee: 'sysadmin' });
  const t2 = ticket(w.id, { title: 'Evaluar estado de Entra ID y requisitos MFA', status: 'todo', assignee: 'm365' });
  const t3 = ticket(w.id, { title: 'Análisis de riesgos de identidad', status: 'done', assignee: 'seguridad' });
  const run = succeeded(t1, 'sysadmin', { output: REPORT, tools: [{ connector: 'Bandit CMDB', tool: 'search_cis', status: 'ok' }] });
  succeeded(t3, 'seguridad', { tools: [{ connector: 'Bandit CMDB', tool: 'servers', status: 'ok' }] });
  ingestRun(db, { workId: w.id, ticketId: t1, runId: run, agentId: 'sysadmin', output: REPORT });
  return { w, t1, t2, t3, run };
}
const lastHuman = (id) => db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'humano' ORDER BY created_at DESC").get(id);
const notesOf = (workId, kind) => db.prepare('SELECT * FROM work_notes WHERE work_id = ? AND kind = ? ORDER BY created_at').all(workId, kind);

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member'], ['carla', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, runtime, settings: { runtime: 'mock' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); ana = await login('ana'); ben = await login('ben'); carla = await login('carla');
  A = (await root.call('POST', '/api/projects', { name: 'Clientes' })).data;
  await root.call('POST', `/api/projects/${A.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }, { username: 'ben', role: 'member' }] });
});
after(async () => { await settled(); server.worker?.shutdown(100); server.closeAllConnections(); server.close(); });

/* ---------- resumen ---------- */

test('estado en una línea: terminado, te espera, bloqueado, sin arrancar y en marcha (en ese orden de prioridad)', () => {
  assert.deepEqual(summaryState({ state: 'done', progress: 100 }).headline, 'Terminado · 100 %');
  const waiting = summaryState({ state: 'in_progress', progress: 77, depends: [{ type: 'decision' }, { type: 'decision' }, { type: 'pregunta_agente' }], blocked: [{ title: 'X', agent: 'Ana' }] });
  assert.equal(waiting.key, 'waiting');
  assert.equal(waiting.headline, 'Te espera');
  assert.match(waiting.reason, /3 cosas que dependen de ti: 2 decisiones, 1 pregunta/);
  const blocked = summaryState({ state: 'blocked', progress: 40, blocked: [{ title: 'Inventario AD', agent: 'Sysadmin', why: 'Espera la respuesta de otro agente' }] });
  assert.equal(blocked.key, 'blocked');
  assert.match(blocked.headline, /^Bloqueado por «Inventario AD»/);
  assert.equal(summaryState({ state: 'planning' }).headline, 'Sin arrancar');
  const run = summaryState({ state: 'in_progress', progress: 77 });
  assert.equal(run.headline, 'En marcha · 77 %');
  assert.match(run.reason, /no hay nada que dependa de ti/i);
});

test('importancia: la etiqueta del agente manda sobre la heurística; riesgo alto y palabras graves suben', () => {
  assert.ok(importanceOf({ kind: 'hallazgo', tag: 'alta' }) >= 85);
  assert.ok(importanceOf({ kind: 'hallazgo', tag: 'baja', level: 'alto' }) <= 35);
  assert.ok(importanceOf({ kind: 'riesgo', level: 'alto', title: 'Servidor fuera de soporte' }) > importanceOf({ kind: 'riesgo', level: 'bajo', title: 'Nombres' }));
  const notes = extractNotes(REPORT);
  const faltante = notes.find((n) => n.kind === 'faltante');
  assert.equal(faltante.title, 'Inventario de impresoras de la sede');
  assert.match(faltante.body, /Buscado en: CMDB/);
  const dec = notes.find((n) => n.kind === 'por_decidir');
  assert.equal(dec.meta.options.length, 2);
  assert.equal(dec.meta.recommendation, 'Entra Connect Sync');
  assert.ok(notes.find((n) => n.kind === 'hallazgo' && /2012/.test(n.title)).importance >= 85);
  // No se rompe lo de antes: un resumen sale del primer párrafo.
  assert.ok(notes.some((n) => n.kind === 'resumen'));
});

test('el resumen junta lo que depende de ti, numerado, en orden: decisiones, preguntas, datos, planes y revisiones', () => {
  const { w } = seedWork();
  const d = workDetail(db, w.id);
  const c = workCockpit(db, d);
  // Lo primero, los conectores que le faltan a un estudio de diseño (sin hub ni CMDB iría a ciegas).
  assert.deepEqual(c.summary.depends.map((x) => x.type), ['conector', 'conector', 'decision', 'faltante', 'revision']);
  assert.deepEqual(c.summary.depends.map((x) => x.n), [1, 2, 3, 4, 5]);
  assert.ok(c.summary.blind);
  const deps = c.summary.depends.filter((x) => x.type !== 'conector');
  assert.equal(c.summary.key, 'waiting');
  assert.equal(deps[0].options.length, 2);
  assert.equal(deps[0].recommendation, 'Entra Connect Sync');
  assert.equal(deps[2].actions.join(), 'aceptar,devolver');
  assert.equal(c.summary.counts.revision, 1);
  assert.equal(c.summary.counts.hecha, 1);
  assert.equal(c.summary.important[0].importance_label, 'alta', 'lo más importante primero');
  assert.ok(c.summary.by_agent.some((a) => a.id === 'seguridad' && a.ratio === 100));
});

test('sin nada pendiente: «no depende de ti» (en marcha) y bloqueado cuando una tarea lo está', () => {
  const w = createWork(db, { projectId: A.id, name: 'Limpio', createdBy: 'ana' });
  const t = ticket(w.id, { title: 'Algo en curso', status: 'in_progress' });
  const c = workCockpit(db, workDetail(db, w.id));
  assert.equal(c.summary.depends.length, 0);
  assert.equal(c.summary.key, 'running');
  assert.match(c.summary.headline, /^En marcha · \d+ %$/);
  db.prepare("UPDATE tickets SET status = 'blocked' WHERE id = ?").run(t);
  const b = workCockpit(db, workDetail(db, w.id));
  assert.equal(b.summary.key, 'blocked');
  assert.match(b.summary.headline, /Bloqueado por «Algo en curso»/);
});

/* ---------- lo que no han encontrado ---------- */

test('información que falta: la respuesta se guarda como aporte, llega al agente (comentario) y se le vuelve a encolar', async () => {
  const { w, t1 } = seedWork();
  const gap = notesOf(w.id, 'faltante')[0];
  const r = await ana.call('POST', `/api/work/${w.id}/items/${gap.id}/answer`, { mode: 'aporte', text: 'Hay 4 impresoras: dos en planta 1 y dos en planta 2.' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.delivered, [t1]);
  const aporte = notesOf(w.id, 'aporte')[0];
  assert.match(aporte.body, /4 impresoras/);
  assert.equal(aporte.agent_id, null);
  const after = db.prepare('SELECT * FROM work_notes WHERE id = ?').get(gap.id);
  assert.equal(after.status, 'resolved');
  assert.equal(after.resolved_by, 'ana');
  assert.equal(JSON.parse(after.resolution).mode, 'aporte');
  const comment = db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'humano' ORDER BY created_at DESC").get(t1).body;
  assert.match(comment, /ana: aporto información sobre «Inventario de impresoras de la sede»/);
  assert.match(comment, /4 impresoras/);
  assert.ok(db.prepare('SELECT 1 AS x FROM jobs WHERE ticket_id = ?').get(t1), 'el agente está de nuevo en la cola');
  assert.notEqual(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t1).status, 'review', 'ya no espera revisión: vuelve a trabajar');
  // Ya no depende de ti y sale en «Resueltas»; el prompt de sus tareas lo lleva como contexto.
  const c = (await ana.call('GET', `/api/work/${w.id}`)).data;
  assert.ok(!c.summary.depends.some((x) => x.id === gap.id));
  assert.equal(c.panel.resueltas.find((x) => x.id === gap.id).summary.slice(0, 7), 'Hay 4 i');
  assert.ok(workPromptLines(db, t1).join('\n').includes('Aporte sobre «Inventario de impresoras de la sede»'));
  assert.ok(feed(c).some((x) => x.kind), 'sigue habiendo actividad');
  // No se contesta dos veces.
  assert.equal((await ana.call('POST', `/api/work/${w.id}/items/${gap.id}/answer`, { mode: 'aporte', text: 'otra vez' })).status, 409);
  await until(() => !db.prepare("SELECT 1 AS x FROM jobs WHERE status IN ('queued', 'running')").get());
});
const feed = (c) => c.feed ?? [];

test('«No lo tengo / no lo sé» y «Pregúntaselo a X»', async () => {
  const { w, t1 } = seedWork('Agora · segunda vuelta');
  const gap = notesOf(w.id, 'faltante')[0];
  const no = await ana.call('POST', `/api/work/${w.id}/items/${gap.id}/answer`, { mode: 'no_se' });
  assert.equal(no.status, 200);
  assert.equal(JSON.parse(db.prepare('SELECT resolution FROM work_notes WHERE id = ?').get(gap.id).resolution).mode, 'no_se');
  assert.match(db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'humano' ORDER BY created_at DESC").get(t1).body, /no tengo la información/);
  assert.match(workPromptLines(db, t1).join('\n'), /No tiene la información sobre «Inventario de impresoras/);
  // Derivar: sigue abierta, queda anotado a quién y el agente recibe la pregunta en la conversación.
  const w2 = seedWork('Agora · tercera').w;
  const gap2 = notesOf(w2.id, 'faltante')[0];
  spy.chat = (id) => `Respuesta de ${id}: no lo sé, esto lo tendría Soporte.`;
  const d = await ana.call('POST', `/api/work/${w2.id}/items/${gap2.id}/answer`, { mode: 'derivar', to: 'm365' });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  assert.equal(db.prepare('SELECT status FROM work_notes WHERE id = ?').get(gap2.id).status, 'open');
  assert.deepEqual(JSON.parse(db.prepare('SELECT meta FROM work_notes WHERE id = ?').get(gap2.id).meta).asked, ['m365']);
  await settled(w2.id);
  const msgs = (await ana.call('GET', `/api/work/${w2.id}/chat`)).data.messages;
  assert.ok(msgs.some((m) => m.author_kind === 'agent' && m.author === 'm365' && m.body.startsWith('Respuesta de m365')));
});

/* ---------- decisiones ---------- */

test('decidir: opción o texto propio, con nota; se guarda como decisión, llega a los agentes y se usa de contexto', async () => {
  const { w, t1, t2 } = seedWork('Agora · decisiones');
  const dec = notesOf(w.id, 'por_decidir')[0];
  assert.equal((await ana.call('POST', `/api/work/${w.id}/items/${dec.id}/decide`, {})).status, 400, 'sin opción ni texto');
  const r = await ana.call('POST', `/api/work/${w.id}/items/${dec.id}/decide`, { option: 0, note: 'Tenemos un servidor libre' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.choice, 'Entra Connect Sync');
  const row = db.prepare('SELECT * FROM work_notes WHERE id = ?').get(dec.id);
  assert.equal(row.status, 'resolved');
  assert.equal(row.resolved_by, 'ana');
  const made = notesOf(w.id, 'decision').find((n) => n.agent_id == null);
  assert.equal(made.title, 'Decidido: ¿Entra Connect Sync o Cloud Sync?');
  assert.match(made.body, /Entra Connect Sync — Tenemos un servidor libre/);
  assert.equal(JSON.parse(made.meta).decided_by, 'ana');
  assert.match(lastHuman(t1).body, /he decidido sobre «¿Entra Connect Sync o Cloud Sync\?»: Entra Connect Sync/);
  assert.match(lastHuman(t2).body, /he decidido/, 'el resto del equipo también lo recibe');
  assert.ok(!db.prepare('SELECT 1 AS x FROM jobs WHERE ticket_id = ?').get(t2), 'pero solo se vuelve a ejecutar quien lo propuso');
  assert.match(workPromptLines(db, t2).join('\n'), /Decidido: ¿Entra Connect Sync o Cloud Sync\?: Entra Connect Sync/);
  const c = (await ana.call('GET', `/api/work/${w.id}`)).data;
  assert.equal(c.panel.resueltas.find((x) => x.id === dec.id).summary, 'Entra Connect Sync');
  assert.equal(c.panel.decididas[0].title, 'Decidido: ¿Entra Connect Sync o Cloud Sync?');
  // Una decisión con texto propio.
  const w2 = seedWork('Agora · decisiones 2').w;
  const dec2 = notesOf(w2.id, 'por_decidir')[0];
  const r2 = await ana.call('POST', `/api/work/${w2.id}/items/${dec2.id}/decide`, { custom: 'Ninguna: mantenemos el AD local un año más' });
  assert.equal(r2.data.choice, 'Ninguna: mantenemos el AD local un año más');
  assert.equal(JSON.parse(db.prepare('SELECT resolution FROM work_notes WHERE id = ?').get(dec2.id).resolution).custom, true);
  await until(() => !db.prepare("SELECT 1 AS x FROM jobs WHERE status IN ('queued', 'running')").get());
});

test('las decisiones sin tomar entran en la Bandeja de quien pidió el proyecto; hallazgos y datos que faltan, no', async () => {
  const { w } = seedWork('Agora · bandeja');
  const mine = (await ana.call('GET', '/api/inbox')).data.items.filter((i) => i.key.startsWith('workdecision:'));
  assert.equal(mine.filter((i) => i.link === `#/proyecto/${w.id}`).length, 1, 'una decisión abierta de este proyecto');
  assert.equal(mine.find((i) => i.link === `#/proyecto/${w.id}`).title, '¿Entra Connect Sync o Cloud Sync?');
  assert.ok(!(await ana.call('GET', '/api/inbox')).data.items.some((i) => /impresoras/.test(i.title)), 'lo que falta no interrumpe');
  const others = (await ben.call('GET', '/api/inbox')).data.items.filter((i) => i.key.startsWith('workdecision:'));
  assert.equal(others.length, 0, 'solo lo mío interrumpe: quien no lo pidió no lo recibe');
});

test('permisos: solo quien lo pidió o un administrador actúa; un miembro lee; quien no ve el proyecto, ni lo encuentra', async () => {
  const { w, t1 } = seedWork('Agora · permisos');
  const dec = notesOf(w.id, 'por_decidir')[0];
  assert.equal((await ben.call('GET', `/api/work/${w.id}`)).status, 200);
  assert.equal((await ben.call('POST', `/api/work/${w.id}/items/${dec.id}/decide`, { option: 0 })).status, 403);
  assert.equal((await ben.call('POST', `/api/work/${w.id}/tasks/${t1}/accept`, {})).status, 403);
  assert.equal((await ben.call('PUT', `/api/work/${w.id}/connectors`, { connectors: [] })).status, 403);
  assert.equal((await ben.call('POST', `/api/work/${w.id}/chat`, { body: 'hola' })).status, 403);
  assert.equal((await carla.call('GET', `/api/work/${w.id}`)).status, 404);
  assert.equal((await carla.call('GET', `/api/work/${w.id}/chat`)).status, 404);
  assert.equal((await carla.call('POST', `/api/work/${w.id}/chat`, { body: 'hola' })).status, 404);
  assert.equal((await root.call('POST', `/api/work/${w.id}/items/${dec.id}/decide`, { option: 1 })).status, 200, 'un administrador sí');
  await until(() => !db.prepare("SELECT 1 AS x FROM jobs WHERE status IN ('queued', 'running')").get());
});

/* ---------- tablero ---------- */

test('tablero: columnas por estado real (esperando incluye bloqueada, plan por aprobar y consulta)', () => {
  const t = (o) => ({ id: 'x', status: 'todo', waits_on: [], ...o });
  assert.equal(boardColumn(t({})).column, 'pendiente');
  assert.equal(boardColumn(t({ status: 'in_progress' })).column, 'en_curso');
  assert.equal(boardColumn(t({ running: true })).column, 'en_curso');
  assert.equal(boardColumn(t({ status: 'blocked' })).column, 'esperando');
  assert.equal(boardColumn(t({ waits_on: ['y'] })).column, 'esperando');
  assert.equal(boardColumn(t({}), { approvals: new Set(['x']) }).why, 'Espera que apruebes su plan');
  assert.equal(boardColumn(t({ status: 'review' })).column, 'revision');
  assert.equal(boardColumn(t({ status: 'done' })).column, 'hecha');
});

test('tablero: aceptar (revisión a hecha), devolver con comentario (vuelve al agente) y mover; los padres se ponen al día', async () => {
  const { w, t1, t2 } = seedWork('Agora · tablero');
  const c0 = (await ana.call('GET', `/api/work/${w.id}`)).data;
  assert.deepEqual(c0.board.columns.map((c) => c.id), ['pendiente', 'en_curso', 'esperando', 'revision', 'hecha']);
  const card = c0.board.cards.find((x) => x.id === t1);
  assert.equal(card.column, 'revision');
  assert.equal(card.assignee_id, 'sysadmin');
  assert.ok(card.can_accept);
  // Devolver exige comentario.
  assert.equal((await ana.call('POST', `/api/work/${w.id}/tasks/${t1}/return`, {})).status, 400);
  const back = await ana.call('POST', `/api/work/${w.id}/tasks/${t1}/return`, { comment: 'Añade las impresoras' });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.match(lastHuman(t1).body, /ana: devuelvo tu resultado para que lo cambies: Añade las impresoras/);
  assert.ok(db.prepare('SELECT 1 AS x FROM jobs WHERE ticket_id = ?').get(t1));
  await until(() => !db.prepare("SELECT 1 AS x FROM jobs WHERE status IN ('queued', 'running')").get());
  // Solo se acepta lo que está en revisión.
  db.prepare("UPDATE tickets SET status = 'review' WHERE id = ?").run(t1);
  assert.equal((await ana.call('POST', `/api/work/${w.id}/tasks/${t2}/accept`, {})).status, 409);
  const ok = await ana.call('POST', `/api/work/${w.id}/tasks/${t1}/accept`, {});
  assert.equal(ok.status, 200);
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t1).status, 'done');
  // Mover entre columnas.
  assert.equal((await ana.call('POST', `/api/work/${w.id}/tasks/${t2}/move`, { column: 'esperando' })).status, 200);
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t2).status, 'blocked');
  assert.equal((await ana.call('POST', `/api/work/${w.id}/tasks/${t2}/move`, { column: 'nada' })).status, 400);
  const c1 = (await ana.call('GET', `/api/work/${w.id}`)).data;
  assert.equal(c1.board.cards.find((x) => x.id === t2).column, 'esperando');
  assert.equal(c1.summary.blocked.length, 1);
});

test('tablero: coherencia padre e hija con rollup; no se cierra una tarea con hijas abiertas', async () => {
  const w = createWork(db, { projectId: A.id, name: 'Agora · rollup', createdBy: 'ana' });
  const parent = ticket(w.id, { title: 'Padre', status: 'review', assignee: 'sysadmin' });
  const kid = ticket(w.id, { title: 'Hija delegada', status: 'review', assignee: 'soporte-n2', parent });
  succeeded(parent, 'sysadmin');
  succeeded(kid, 'soporte-n2');
  assert.equal((await ana.call('POST', `/api/work/${w.id}/tasks/${parent}/move`, { column: 'hecha' })).status, 409, 'tiene una hija sin cerrar');
  // La hija vuelve a trabajo: el padre pasa a «En marcha» (rollup).
  await ana.call('POST', `/api/work/${w.id}/tasks/${kid}/return`, { comment: 'Falta un dato' });
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(parent).status, 'in_progress');
  await until(() => !db.prepare("SELECT 1 AS x FROM jobs WHERE status IN ('queued', 'running')").get());
  // Al aceptar la hija, el padre vuelve a revisión.
  db.prepare("UPDATE tickets SET status = 'review' WHERE id = ?").run(kid);
  await ana.call('POST', `/api/work/${w.id}/tasks/${kid}/accept`, {});
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(parent).status, 'review');
});

/* ---------- conectores ---------- */

function nativeHub() {
  syncNative(db, { servers: [
    { name: 'claude_ai_CMDB', title: 'Bandit CMDB', status: 'connected', tools: ['list_customers', 'search_cis', 'get_ci', 'customer_overview', 'create_ci'] },
    { name: 'claude_ai_Disenador', title: 'Diseñador de Migración IT', status: 'connected', tools: ['estado_canales', 'redes_listar_proyectos', 'correo_listar_proyectos', 'redes_leer_proyecto', 'redes_resumen_diseno', 'correo_resumen_diseno', 'redes_nueva_version', 'redes_huecos', 'redes_crear_proyecto', 'redes_enlace_info_cliente'] },
    { name: 'claude_ai_Krisp', title: 'Krisp', status: 'connected', tools: ['search_meetings'] },
  ] });
  const ids = {};
  for (const n of ['Bandit CMDB', 'Diseñador de Migración IT', 'Krisp']) { ids[n] = db.prepare('SELECT id FROM connectors WHERE name = ?').get(n).id; setMcpEnabled(db, ids[n], true); }
  return ids;
}

test('conectores: lista con estado y modo, recomendados por tipo de proyecto, y matriz por agente; solo estrecha', async () => {
  const ids = nativeHub();
  const { w } = seedWork('Agora · conectores');
  // Un agente con la ficha limitada a la CMDB.
  saveSettings(db, 'sysadmin', { tools: toolsOf(db, ids['Bandit CMDB']).map((t) => `${ids['Bandit CMDB']}:${t.name}`) }, 'root');
  const v = (await ana.call('GET', `/api/work/${w.id}/connectors`)).data;
  assert.equal(v.narrowed, false);
  const cmdb = v.items.find((c) => c.name === 'Bandit CMDB');
  assert.equal(cmdb.state, 'connected');
  assert.equal(cmdb.mode, 'write', 'tiene un cambio (con aprobación)');
  assert.equal(cmdb.recommended, true, 'una fuente de infraestructura, en un proyecto de migración');
  assert.equal(v.items.find((c) => c.name === 'Diseñador de Migración IT').recommended, true);
  assert.equal(v.items.find((c) => c.name === 'Krisp').mode, 'read');
  assert.equal(v.items.find((c) => c.name === 'Krisp').recommended, false);
  const row = (agent) => v.matrix.find((m) => m.agent_id === agent).cells;
  assert.equal(row('sysadmin')[ids['Krisp']], 'agent', 'su ficha no se lo permite');
  assert.equal(row('sysadmin')[ids['Bandit CMDB']], 'ok');
  assert.equal(row('m365')[ids['Krisp']], 'ok');
  // El proyecto elige solo la CMDB: Krisp pasa a «bloqueado por el proyecto» para quien sí lo tenía.
  const put = await ana.call('PUT', `/api/work/${w.id}/connectors`, { connectors: [ids['Bandit CMDB']] });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.narrowed, true);
  const row2 = (agent) => put.data.matrix.find((m) => m.agent_id === agent).cells;
  assert.equal(row2('m365')[ids['Krisp']], 'project');
  assert.equal(row2('sysadmin')[ids['Krisp']], 'agent', 'la ficha del agente sigue mandando: la selección no da lo que no tenía');
  assert.equal(row2('m365')[ids['Bandit CMDB']], 'ok');
  // Un conector que el proyecto no ve no se puede elegir; null quita la selección.
  assert.equal((await ana.call('PUT', `/api/work/${w.id}/connectors`, { connectors: ['no-existe'] })).status, 400);
  assert.equal((await ana.call('PUT', `/api/work/${w.id}/connectors`, { connectors: null })).data.narrowed, false);
  saveSettings(db, 'sysadmin', { tools: null }, 'root');
});

test('conectores: el runner solo da lo que el agente y el proyecto permiten (intersección, nunca más)', async () => {
  const ids = nativeHub();
  const { w, t2 } = seedWork('Agora · enforcement');
  const mcpAll = await nativeMcp({ db, projectId: A.id, agentId: 'm365', write: false });
  assert.ok(mcpAll.allowedTools.some((x) => /Krisp|Disenador|CMDB/.test(x)));
  const names = (m) => m.allowedTools.map((x) => x.split('__')[1]).sort();
  const base = names(mcpAll);
  assert.ok(base.includes('claude_ai_Krisp') && base.includes('claude_ai_CMDB'));
  // Sin selección: el mismo objeto.
  assert.equal(restrictMcpToWork(db, mcpAll, w.id), mcpAll);
  setWorkConnectors(db, w.id, [ids['Bandit CMDB']]);
  assert.deepEqual(workConnectorIds(db, w.id), [ids['Bandit CMDB']]);
  const narrowed = restrictMcpToWork(db, mcpAll, w.id);
  assert.deepEqual([...new Set(names(narrowed))], ['claude_ai_CMDB']);
  assert.ok(![...narrowed.index.keys()].some((k) => /Krisp|Disenador/.test(k)));
  // Nunca ensancha: una ficha que ya había quitado la CMDB sigue sin ella aunque el proyecto la elija.
  const sin = restrictMcpToWork(db, { ...mcpAll, allowedTools: mcpAll.allowedTools.filter((x) => !/CMDB/.test(x)), index: new Map([...mcpAll.index].filter(([k]) => !/CMDB/.test(k))) }, w.id);
  assert.deepEqual(sin.allowedTools.filter((x) => /CMDB/.test(x)), []);
  // Lo que solo se puede proponer también se acota.
  const prop = [{ id: ids['Bandit CMDB'], tools: [{ name: 'create_ci' }] }, { id: ids['Krisp'], tools: [{ name: 'x' }] }];
  assert.deepEqual(restrictProposableToWork(db, prop, w.id).map((c) => c.id), [ids['Bandit CMDB']]);
  // Y el runner lo aplica de verdad: lo que recibe el runtime en esta tarea.
  const seen = [];
  const rt = async (prompt, agent, ctx) => { seen.push({ prompt, tools: ctx.mcp?.allowedTools ?? null }); return 'Hecho.'; };
  rt.nativeMcp = () => true;
  await runTicket(db, rt, t2);
  assert.ok(seen.length === 1 && seen[0].tools, 'el runtime recibió conectores');
  assert.ok(seen[0].tools.every((x) => !/Krisp|Disenador/.test(x)), 'solo la CMDB');
  assert.ok(seen[0].tools.some((x) => /CMDB/.test(x)));
  assert.match(seen[0].prompt, /```proyecto/, 'y el formato para proponer decisiones y lo que falta');
  // En otro proyecto de trabajo sin selección, las tres.
  const other = seedWork('Agora · sin selección');
  const seen2 = [];
  const rt2 = async (prompt, agent, ctx) => { seen2.push(ctx.mcp?.allowedTools ?? []); return 'Hecho.'; };
  rt2.nativeMcp = () => true;
  await runTicket(db, rt2, other.t2);
  assert.ok(seen2[0].some((x) => /Krisp/.test(x)) && seen2[0].some((x) => /CMDB/.test(x)));
  // Una tarea fuera de cualquier proyecto de trabajo no cambia.
  const loose = `loose-${randomUUID().slice(0, 6)}`;
  db.prepare("INSERT INTO tickets (id, title, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'Suelta', 'todo', 'medium', 'm365', ?, 1, 1)").run(loose, A.id);
  const seen3 = [];
  const rt3 = async (prompt, agent, ctx) => { seen3.push({ tools: ctx.mcp?.allowedTools ?? [], prompt }); return 'Hecho.'; };
  rt3.nativeMcp = () => true;
  await runTicket(db, rt3, loose);
  assert.ok(seen3[0].tools.some((x) => /Krisp/.test(x)));
  assert.doesNotMatch(seen3[0].prompt, /```proyecto/);
  void applyDefaults;
});

/* ---------- enlaces ---------- */

test('enlaces: proyectos de la herramienta de migración, CMDB, Docs y Gestión; solo con dirección real, nunca inventada', async () => {
  const ids = nativeHub();
  const hubName = 'Diseñador de Migración IT';
  const w = createWork(db, { projectId: A.id, name: 'Agora · enlaces', createdBy: 'ana' });
  const t = ticket(w.id, { title: 'Diseñar la red de Agora', status: 'review', assignee: 'redes' });
  const call = (connector, tool, args, preview = '{}') => ({ connector, tool, write: false, status: 'ok', arguments: JSON.stringify(args), preview });
  succeeded(t, 'redes', { tools: [
    call(hubName, 'redes_listar_proyectos', {}, '[{"id":"r1","nombre":"Oficina Bilbao"}]'),
    call(hubName, 'redes_crear_proyecto', { nombre: 'Red Agora', cliente: 'Agora' }, '{"id":"red-77","nombre":"Red Agora"}'),
    call(hubName, 'redes_nueva_version', { proyecto: 'red-77' }),
    call(hubName, 'redes_nueva_version', { proyecto: 'red-77' }),
    call(hubName, 'redes_huecos', { proyecto: 'red-77' }, '{"huecos":["Faltan VLAN de invitados","Sin WAN secundaria"]}'),
    call(hubName, 'correo_resumen_diseno', { proyecto: 'c-9' }, '{"nombre":"Correo Agora","cliente":"Agora"}'),
    call(hubName, 'redes_enlace_info_cliente', { proyecto: 'red-77' }, '{"url":"https://hub.example.test/info/abc123"}'),
    call('Bandit CMDB', 'customer_overview', { customer_id: 'cust-1' }, '{"customer": "AGORA", "configuration_items": 404}'),
    call('BookStack (Bandit)', 'bookstack_get_page', { id: 561 }, '{"id":561,"name":"Arquitectura del entorno","url":"https://docs.example.test/books/agora/page/arquitectura"}'),
    call('Gestión BandIT', 'ver_horizonte', { id: 17695 }, '{"asunto":"AGORA | Migració a Entra ID"}'),
  ] });
  syncLinks(db, w.id);
  const links = workLinks(db, w.id, { channelLabel: { redes: 'Redes', correo: 'Correo' } });
  const red = links.find((l) => l.ref === 'red-77');
  assert.equal(red.system, 'hub');
  assert.equal(red.channel_label, 'Redes');
  assert.equal(red.name, 'Red Agora');
  assert.equal(red.client, 'Agora');
  assert.equal(red.versions, 2);
  assert.deepEqual([red.gaps.count, red.gaps.text.includes('VLAN de invitados')], [2, true]);
  assert.equal(red.url, '', 'el hub devuelve ids, no direcciones: no se inventa una');
  assert.match(red.missing, /devuelve ids, no direcciones/);
  assert.deepEqual(red.call, { tool: 'redes_leer_proyecto', arguments: { proyecto: 'red-77' } });
  assert.equal(red.info_cliente_url, 'https://hub.example.test/info/abc123', 'la dirección que sí dio el sistema');
  assert.ok(!links.some((l) => l.ref === 'r1'), 'lo que solo se listó no es del proyecto');
  assert.ok(links.some((l) => l.system === 'hub' && l.channel === 'correo' && l.ref === 'c-9'), 'todos los canales');
  const cmdb = links.find((l) => l.system === 'cmdb');
  assert.equal(cmdb.name, 'AGORA');
  assert.equal(cmdb.url, '');
  assert.equal(links.find((l) => l.system === 'docs').url, 'https://docs.example.test/books/agora/page/arquitectura');
  const gest = links.find((l) => l.system === 'gestion');
  assert.equal(gest.ref, '17695');
  assert.equal(gest.url, '');
  assert.match(gest.missing, /enlace web/);
  // Con una plantilla de enlace web en la integración, el enlace se construye (y solo así).
  setWebLinks(db, ids[hubName], { redes: 'https://migra.example.test/redes/{id}' });
  syncLinks(db, w.id);
  const built = workLinks(db, w.id).find((l) => l.ref === 'red-77');
  assert.equal(built.url, 'https://migra.example.test/redes/red-77');
  assert.equal(built.missing, '');
  assert.equal(workLinks(db, w.id).find((l) => l.ref === 'c-9').url, '', 'otro canal sin plantilla sigue sin dirección');
  // El texto para pegar.
  const text = linksText(workLinks(db, w.id));
  assert.match(text, /Herramienta de migración · Redes · Red Agora: https:\/\/migra\.example\.test\/redes\/red-77/);
  assert.match(text, /sin dirección: redes_leer_proyecto|sin dirección: leer_proyecto|c-9 \(sin dirección: correo_leer_proyecto/);
  // API y detalle.
  const api = (await ana.call('GET', `/api/work/${w.id}/links`)).data;
  assert.equal(api.links.length, links.length);
  assert.equal(api.text, text);
  const d = (await ana.call('GET', `/api/work/${w.id}`)).data;
  assert.ok(d.links.length >= 5 && d.summary.links.length >= 1);
  // Idempotente: otra pasada no duplica.
  syncLinks(db, w.id);
  assert.equal(workLinks(db, w.id).length, links.length);
  // Sin el hub conectado (otro nombre de conector), sus herramientas no cuentan como hub.
  assert.equal(linksFromRuns([{ id: 'r', agent_id: 'x', ticket_id: 't', tool_calls: JSON.stringify([call('Otra cosa', 'redes_nueva_version', { proyecto: 'z' })]), started_at: 1, finished_at: 2 }], new Map()).length, 0);
});

/* ---------- conversación del proyecto ---------- */

function chatWork() {
  const w = createWork(db, { projectId: A.id, name: 'Agora · conversación', client: 'Agora', createdBy: 'ana' });
  ticket(w.id, { title: 'Recopilar inventario de Directorio Activo de AGORA', status: 'review', assignee: 'sysadmin' });
  ticket(w.id, { title: 'Evaluar Entra ID y requisitos de MFA', status: 'in_progress', assignee: 'm365' });
  ticket(w.id, { title: 'Análisis de riesgos de identidad y seguridad', status: 'in_progress', assignee: 'seguridad' });
  ticket(w.id, { title: 'Revisar backups y retención', status: 'todo', assignee: 'backups-monitor' });
  ticket(w.id, { title: 'Inventario de equipos y dispositivos Intune', status: 'todo', assignee: 'soporte-n2' });
  return w;
}
const chat = async (w, body, extra = {}) => { const r = await ana.call('POST', `/api/work/${w.id}/chat`, { body, ...extra }); await settled(w.id); return r; };
const msgs = (w) => db.prepare('SELECT * FROM work_messages WHERE work_id = ? ORDER BY created_at, rowid').all(w.id);

test('conversación: menciones y reparto (sin modelo)', () => {
  const w = chatWork();
  const team = chatTeam(db, w.id);
  assert.ok(team.length >= 5 && team.some((a) => a.lead));
  assert.deepEqual(parseMentions('@m365 mira esto', team).ids, ['m365']);
  assert.deepEqual(parseMentions('hola @equipo', team), { all: true, ids: [] });
  assert.deepEqual(parseMentions('correo a pepe@empresa.com', team), { all: false, ids: [] }, 'un correo no es una mención');
  const r = routeMessage(db, w.id, '¿Qué sabéis del inventario de Directorio Activo?', { team });
  assert.equal(r.responders[0], 'sysadmin', 'quien tiene esa tarea');
  assert.ok(r.responders.length <= MAX_RESPONDERS);
  const none = routeMessage(db, w.id, 'zzzz qqqq', { team });
  assert.deepEqual(none.responders, ['it-manager'], 'si nadie encaja, contesta el coordinador');
});

test('conversación: sin mención contesta el que mejor encaja (como mucho 2) con la fuente; cada uno cita su tarea', async () => {
  const w = chatWork();
  spy.prompts.length = 0;
  spy.chat = (id) => `Esto es lo que sé yo (${id}).\nFUENTE: Recopilar inventario de Directorio Activo de AGORA`;
  const r = await chat(w, '¿Qué habéis encontrado del inventario de Directorio Activo, Entra ID y los riesgos de identidad?');
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.ok(r.data.replies.length >= 1 && r.data.replies.length <= MAX_RESPONDERS);
  const agent = msgs(w).filter((m) => m.author_kind === 'agent');
  assert.equal(agent.length, r.data.replies.length);
  assert.ok(agent.every((m) => m.status === 'ok' && m.reply_to === r.data.message.id));
  const first = agent.find((m) => m.author === 'sysadmin');
  assert.ok(first, 'sysadmin tiene el inventario');
  const cites = JSON.parse(first.cites);
  assert.equal(cites[0].kind, 'task');
  assert.match(cites[0].title, /inventario de Directorio Activo/i);
  assert.ok(!first.body.includes('FUENTE'), 'la fuente va aparte');
  // El agente ve las tareas y hallazgos del proyecto, y el mensaje como dato.
  const p = spy.prompts.find((x) => x.agent === 'sysadmin').prompt;
  assert.match(p, /Proyecto: Agora · conversación/);
  assert.match(p, /Evaluar Entra ID/);
  assert.match(p, /<mensaje>/);
  // Hace lo que se le pide (con sus herramientas o quedándose la tarea) y escribe en un español natural.
  assert.match(p, /HAZLO ahora/);
  assert.match(p, /español natural/);
  assert.doesNotMatch(p, /No uses herramientas/);
});

test('conversación: @agente contesta SOLO ese agente; nadie complementa', async () => {
  const w = chatWork();
  spy.chat = (id) => (id === 'm365' ? 'Tenemos E3 para todos.\nFUENTE: Evaluar Entra ID y requisitos de MFA' : id === 'sysadmin' ? 'NADA' : 'Complemento de ' + id);
  const r = await chat(w, '@m365 ¿qué licencias hay para el MFA de Entra ID?');
  assert.equal(r.data.route.responders.join(), 'm365');
  assert.deepEqual(r.data.route.complements, [], 'con @ nadie más complementa');
  const agents = msgs(w).filter((m) => m.author_kind === 'agent');
  assert.equal(agents[0].author, 'm365');
  assert.equal(JSON.parse(agents[0].meta).mode, 'responder');
  assert.ok(agents.length <= MAX_RESPONDERS);
  // Un complemento «NADA» no se publica.
  const w2 = chatWork();
  spy.chat = (id) => (id === 'seguridad' ? 'Riesgo: sin MFA para administradores.' : 'NADA');
  await chat(w2, '@seguridad ¿riesgos de identidad con Entra ID y MFA para los administradores?');
  const a2 = msgs(w2).filter((m) => m.author_kind === 'agent');
  assert.ok(a2.some((m) => m.author === 'seguridad'));
  assert.ok(a2.every((m) => !/^NADA/.test(m.body)));
  // @equipo: todos lo oyen, contestan como mucho MAX_REPLIES.
  const w3 = chatWork();
  spy.chat = (id) => `Hola desde ${id}`;
  const r3 = await chat(w3, '@equipo ¿cómo vais?');
  assert.ok(r3.data.replies.length <= MAX_REPLIES && r3.data.replies.length >= 1);
});

test('conversación: un relevo (@nombre) llama a ese compañero una vez; no hay cadenas, ni consultas, ni tickets sueltos', async () => {
  const w = chatWork();
  const before = db.prepare("SELECT COUNT(*) AS n FROM messages").get().n;
  const tickets = db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n;
  spy.chat = (id) => `@m365 @seguridad @sysadmin confirmad esto, por favor (${id})\n\`\`\`mensaje\n[{"to":"m365","body":"hola","kind":"consulta","wait":true}]\n\`\`\``;
  const r = await chat(w, '@sysadmin ¿qué tal el inventario de Directorio Activo?');
  const agent = msgs(w).filter((m) => m.author_kind === 'agent');
  assert.ok(agent.length <= MAX_REPLIES, 'un relevo como mucho, sin cadenas');
  assert.equal(r.data.route.responders.join(), 'sysadmin');
  assert.ok(agent.every((m) => !m.body.includes('```')), 'los bloques del protocolo se quitan');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, before, 'ninguna consulta entre agentes');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n, tickets, 'ni tickets nuevos');
  // El tope es por mensaje de la persona: como mucho MAX_REPLIES respuestas cada uno.
  await chat(w, '@equipo uno'); await chat(w, '@equipo dos');
  const byThread = {};
  for (const m of msgs(w).filter((x) => x.author_kind === 'agent')) byThread[m.reply_to] = (byThread[m.reply_to] ?? 0) + 1;
  assert.ok(Object.values(byThread).every((n) => n <= MAX_REPLIES));
});

test('conversación: responde al hilo; un mensaje que aporta lo que faltaba se guarda también como aporte y llega a los agentes', async () => {
  const { w, t1 } = seedWork('Agora · chat aporte');
  spy.chat = (id) => `De acuerdo, ${id}.`;
  const first = await chat(w, '@sysadmin hola');
  const reply = msgs(w).find((m) => m.author_kind === 'agent');
  const second = await chat(w, 'Respondo con más detalle', { reply_to: reply.id });
  assert.equal(second.status, 201);
  assert.equal(msgs(w).find((m) => m.id === second.data.message.id).reply_to, reply.id);
  assert.equal((await chat(w, 'x', { reply_to: 'no-existe' })).status, 404);
  // Aporta lo que faltaba: el inventario de impresoras de la sede (menciona al agente que lo echaba en falta).
  const gap = notesOf(w.id, 'faltante')[0];
  const r = await chat(w, '@sysadmin el inventario de impresoras de la sede son 4 equipos, dos por planta');
  assert.equal(r.data.recorded.kind, 'aporte');
  assert.equal(db.prepare('SELECT status FROM work_notes WHERE id = ?').get(gap.id).status, 'resolved');
  assert.match(notesOf(w.id, 'aporte').at(-1).body, /4 equipos/);
  assert.ok(db.prepare('SELECT 1 AS x FROM jobs WHERE ticket_id = ?').get(t1), 'se vuelve a encolar al agente afectado');
  assert.ok(JSON.parse(msgs(w).find((m) => m.id === r.data.message.id).meta).recorded);
  void first;
  // Elegir una opción en el chat es una decisión.
  const w2 = seedWork('Agora · chat decisión').w;
  const dec = notesOf(w2.id, 'por_decidir')[0];
  const r2 = await chat(w2, 'Decidido: vamos con Cloud Sync para la ¿Entra Connect Sync o Cloud Sync?');
  assert.equal(r2.data.recorded.kind, 'decision');
  assert.equal(r2.data.recorded.choice, 'Cloud Sync');
  assert.equal(db.prepare('SELECT status FROM work_notes WHERE id = ?').get(dec.id).status, 'resolved');
  await until(() => !db.prepare("SELECT 1 AS x FROM jobs WHERE status IN ('queued', 'running')").get());
});

test('conversación: con la sesión de Claude caducada sale la tarjeta de reconectar, nunca el error en crudo', async () => {
  resetRuntimeAuth({ log: () => {} });
  const w = chatWork();
  spy.chat = () => new AuthExpiredError({ scope: 'runtime', type: 'oauth_expired' });
  const r = await chat(w, '@sysadmin ¿qué tal el inventario de Directorio Activo?');
  assert.equal(r.status, 201);
  const list = (await ana.call('GET', `/api/work/${w.id}/chat`)).data.messages.filter((m) => m.author_kind === 'agent');
  assert.ok(list.length >= 1);
  for (const m of list) {
    assert.equal(m.status, 'error');
    assert.equal(m.meta.kind, 'auth_expired');
    assert.equal(m.meta.scope, 'runtime');
    assert.equal(m.meta.action.id, 'claude-login');
    assert.match(m.body, /sesión de Claude ha caducado/);
  }
  // Y un fallo cualquiera tampoco enseña el error.
  const w2 = chatWork();
  spy.chat = () => new Error('boom: ECONNRESET en 10.0.0.5');
  await chat(w2, '@sysadmin hola inventario');
  const bad = msgs(w2).find((m) => m.author_kind === 'agent');
  assert.equal(bad.status, 'error');
  assert.doesNotMatch(bad.body, /boom|ECONNRESET|10\.0\.0\.5/);
  spy.chat = (id) => `Respuesta de ${id}.`;
  resetRuntimeAuth({ log: () => {} });
});

test('conversación: una pregunta no se guarda como aporte', async () => {
  const { w } = seedWork('Agora · pregunta no es aporte');
  spy.chat = (id) => `Respuesta de ${id}.`;
  const r = await chat(w, '@sysadmin ¿qué has encontrado del inventario de impresoras de la sede?');
  assert.equal(r.data.recorded ?? null, null);
  assert.equal(notesOf(w.id, 'aporte').length, 0);
  assert.equal(db.prepare("SELECT status FROM work_notes WHERE work_id = ? AND kind = 'faltante' ORDER BY created_at LIMIT 1").get(w.id).status, 'open');
});
