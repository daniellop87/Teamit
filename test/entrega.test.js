// «Proyectos que entregan»: Gestión nunca se escribe sola, marcadores <...> rechazados, vigilancias apagadas al actualizar, el
// flujo de entrega por etapas (alcance, cliente y proyecto en el hub, set_*, huecos, plan en Gestión como UNA propuesta que
// confirma una persona) con la etapa siguiente encolada sola, los datos que faltan como mejora (no consultas en bucle) y
// «hecho» solo con evidencia. Runtime de mentira, hub de mentira y Gestión de mentira (test/helpers/fake-gestion.mjs): nunca
// se llama a un modelo, a Gestión, a Microsoft ni al hub de verdad.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createAgent } from '../src/agents.js';
import { allowHubReads } from '../src/design_hub.js';
import { createWork, workDetail, listWork } from '../src/work.js';
import { runTicket } from '../src/runner.js';
import { discoverTools, registerMcp, setMcpEnabled, setToolPolicy, toolsOf } from '../src/mcp/registry.js';
import { nativeMcp } from '../src/mcp/native.js';
import { classifyTool, createRule, decide, toolForClassify } from '../src/permissions.js';
import { applyAction, recordProposals } from '../src/connector_actions.js';
import { AUTONOMY_ACCESS, AUTONOMY_USER } from '../src/autonomy.js';
import { findPlaceholders } from '../src/gestion_guard.js';
import { workCockpit } from '../src/work_cockpit.js';
import { recordToolRequests } from '../src/hub_requests.js';
import { pauseWatchesOnce, watchPauseState, WATCH_PAUSE_KEY } from '../src/watch_pause.js';
import {
  applyGestionPlan, guessApps, pipelineView, proposeGestionPlan, relaunchUndeliveredOnce, startDelivery, validatePlan,
} from '../src/work_pipeline.js';
import { addNative, CMDB_TOOLS, HUB_TOOLS } from './helpers/native-connectors.mjs';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const HUB = 'Diseñador de Migración IT — toda la aplicación';
const FAKE_GESTION = join(import.meta.dirname, 'helpers', 'fake-gestion.mjs');
const PERSON = { id: 'u-ana', username: 'ana', role: 'admin' };
const ALL = { admin: true, ids: null, can: () => true, role: () => 'manager', isManager: () => true, sql: () => ({ clause: '1 = 1', args: [] }) };
let tmp;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'teamit-entrega-')); });
after(() => rmSync(tmp, { recursive: true, force: true }));

const block = (name, v) => '```' + name + '\n' + JSON.stringify(v) + '\n```';
const rt = (connector_name, tool, write = false) => ({ connector_name, tool, status: 'ok', write, arguments: '{}', preview: '{}' });

/** Instancia de pruebas: CMDB y hub nativos de mentira, Gestión de mentira por stdio y un especialista de Intune. */
async function setup() {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at, audit_status) VALUES ('clientes', 'Clientes', ?, 'waived')").run(Date.now());
  addNative(db, 'Bandit CMDB', CMDB_TOOLS);
  addNative(db, HUB, [...HUB_TOOLS, { name: 'intune_crear_cliente', policy: 'approve', read_only: 0 }]);
  allowHubReads(db);
  const log = join(tmp, `gestion-${randomUUID()}.log`);
  const g = registerMcp(db, { name: 'Gestión BandIT', spec: { command: process.execPath, args: [FAKE_GESTION], env: { FAKE_GESTION_LOG: log } } });
  await discoverTools(db, null, g.id);
  setMcpEnabled(db, g.id, true);
  const intune = createAgent(db, { name: 'Especialista Intune', title: 'Especialista en Intune y Entra ID', department: 'expertos', system_prompt: 'x' });
  const w = createWork(db, { projectId: 'clientes', name: 'Agora · Estudio migración identidades a Entra ID', client: 'Agora', goal: 'Estudio y diseño de la migración de los equipos a Entra ID; ahora tienen directorio activo', createdBy: 'ana' });
  return { db, w, gestion: db.prepare('SELECT * FROM connectors WHERE id = ?').get(g.id), log, intune };
}
const gestionCalls = (log) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/* ---------------------------------------------------------------- A. seguridad */

test('Gestión: ninguna escritura sin una persona (reglas «siempre», autonomía, plan aprobado, reglas del manager, agentes)', async () => {
  const { db, gestion, log } = await setup();
  // Al listar, las escrituras de Gestión quedan en «aprobar»; nunca «permitir».
  const tools = new Map(toolsOf(db, gestion.id).map((t) => [t.name, t]));
  assert.equal(tools.get('crear_tarea').policy, 'approve');
  assert.equal(tools.get('listar_organizaciones').policy, 'allow');
  assert.throws(() => setToolPolicy(db, gestion.id, 'crear_tarea', 'allow'), /Gestión|persona/i);
  // Una regla «permitir siempre» no se puede crear… y aunque estuviera en la base, decide «preguntar».
  assert.throws(() => createRule(db, { kind: 'tool', effect: 'allow', connector_id: gestion.id, tool: 'crear_tarea' }, { actor: 'ana', access: ALL }), (e) => e.status === 409);
  assert.throws(() => createRule(db, { kind: 'tool', effect: 'allow', connector_id: gestion.id }, { actor: 'ana', access: ALL }), (e) => e.status === 409);
  db.prepare("INSERT INTO permission_rules (id, kind, effect, connector_id, tool, created_by, created_at, updated_at) VALUES (?, 'tool', 'allow', ?, 'crear_tarea', 'regla-vieja', ?, ?)").run(randomUUID(), gestion.id, Date.now(), Date.now());
  const critical = classifyTool(toolForClassify(db, gestion.id, 'crear_tarea'));
  assert.ok(critical.includes('gestion'));
  assert.equal(decide(db, { kind: 'tool', agentId: 'it-manager', projectId: 'clientes', connectorId: gestion.id, tool: 'crear_tarea', critical }).decision, 'ask');
  // Un cambio propuesto: ni la autonomía, ni un plan aprobado, ni una regla ni un agente lo aplican; una persona, sí.
  const action = (tool, args) => {
    const id = randomUUID();
    db.prepare(`INSERT INTO connector_actions (id, source_type, source_id, project_id, agent_id, connector_id, connector_name, tool, arguments, title, status, created_at)
      VALUES (?, 'ticket', ?, 'clientes', 'it-manager', ?, ?, ?, ?, 'Cambio', 'proposed', ?)`).run(id, randomUUID(), gestion.id, gestion.name, tool, JSON.stringify(args), Date.now());
    return id;
  };
  for (const who of [AUTONOMY_USER, { id: 'plan-1', username: 'ana (plan aprobado)', role: 'admin' }, { id: 'regla-1', username: 'regla', role: 'admin' }, { id: 'agent:it-manager', username: 'it-manager', role: 'admin' }]) {
    const id = action('editar_ticket', { ticket_id: 5, status: 'cerrado' });
    await assert.rejects(applyAction(db, null, id, who, AUTONOMY_ACCESS), (e) => e.status === 403, who.username);
  }
  assert.equal(gestionCalls(log).length, 0, 'nada llegó a Gestión');
  const ok = action('editar_ticket', { ticket_id: 5, status: 'cerrado' });
  const r = await applyAction(db, null, ok, PERSON, ALL);
  assert.equal(r.status, 'applied');
  assert.deepEqual(gestionCalls(log).map((c) => c.tool), ['editar_ticket']);
  // Un agente nunca recibe las escrituras de Gestión, ni con el interruptor de escritura ni en una etapa del flujo de entrega.
  addNative(db, 'Gestión nativa', [{ name: 'crear_tarea', policy: 'allow', read_only: 0 }, 'listar_proyectos']);
  const mcp = await nativeMcp({ db, projectId: 'clientes', runId: 'r', write: true, delivery: true });
  assert.ok(mcp.allowedTools.some((t) => t.endsWith('listar_proyectos')));
  assert.ok(!mcp.allowedTools.some((t) => t.endsWith('crear_tarea')), 'crear_tarea nunca llega al agente');
  assert.ok(mcp.allowedTools.some((t) => t.endsWith('intune_set_plan')), 'en el flujo de entrega, los set_* del hub sí');
  assert.ok(!mcp.allowedTools.some((t) => t.endsWith('intune_eliminar_items')), 'borrar en el hub, nunca');
  mcp.cleanup();
});

test('autonomía total del proyecto: un ```cambios a Gestión se queda propuesto (antes se aplicaban solos)', async () => {
  const { db, gestion, log } = await setup();
  db.prepare("UPDATE projects SET autonomy = 'autonomo' WHERE id = 'clientes'").run();
  const id = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'Replanificar backlog', '', 'todo', 'medium', 'sysadmin', 'clientes', ?, ?)").run(id, Date.now(), Date.now());
  const runtime = async () => ({ text: `Hecho.\n${block('cambios', [{ connector: gestion.name, tool: 'editar_ticket', arguments: { ticket_id: 7, status: 'cerrado' }, title: 'Cerrar el 7' }])}`, tool_calls: [] });
  runtime.nativeMcp = () => true;
  runtime.preflight = ({ permissionMode }) => { if (permissionMode && permissionMode !== 'plan') throw new Error('Las acciones aprobadas solo se ejecutan aisladas'); };
  await runTicket(db, runtime, id);
  const acts = db.prepare("SELECT status FROM connector_actions WHERE source_id = ?").all(id);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].status, 'proposed');
  assert.equal(gestionCalls(log).length, 0);
});

test('marcadores sin resolver (<organizacion>, {{id}}): la propuesta no se guarda y aplicarla da 422', async () => {
  assert.deepEqual(findPlaceholders({ organization: '<organizacion>', x: 'ok' }).length, 1);
  assert.equal(findPlaceholders({ project_id: '{{id_proyecto}}' }).length, 1);
  assert.equal(findPlaceholders({ description: 'Texto con <b>negrita</b> y <br>' }).length, 0);
  assert.equal(findPlaceholders({ subject: 'Migrar AD a Entra', project_id: 901 }).length, 0);
  const { db, gestion, log } = await setup();
  const t = { id: randomUUID(), title: 'x', project_id: 'clientes' };
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'x', '', 'todo', 'medium', 'it-manager', 'clientes', ?, ?)").run(t.id, Date.now(), Date.now());
  const out = block('cambios', [{ connector: gestion.name, tool: 'crear_tarea', arguments: { project_id: 1, subject: 'Tarea para <tecnico>' } }]);
  assert.deepEqual(recordProposals(db, { output: out, ticket: t, agent: { id: 'it-manager', name: 'IT Manager' }, projectId: 'clientes' }), []);
  assert.match(db.prepare('SELECT body FROM ticket_comments WHERE ticket_id = ?').all(t.id).map((c) => c.body).join('\n'), /<tecnico>/);
  const id = randomUUID();
  db.prepare(`INSERT INTO connector_actions (id, source_type, source_id, project_id, agent_id, connector_id, connector_name, tool, arguments, title, status, created_at)
    VALUES (?, 'ticket', ?, 'clientes', 'it-manager', ?, ?, 'crear_tarea', ?, 'x', 'proposed', ?)`).run(id, t.id, gestion.id, gestion.name, JSON.stringify({ project_id: 1, subject: '<asunto>' }), Date.now());
  await assert.rejects(applyAction(db, null, id, PERSON, ALL), (e) => e.status === 422);
  assert.equal(gestionCalls(log).length, 0);
});

test('vigilancias: se apagan todas una vez al actualizar (reversible) y «Qué vigilo» lo dice', () => {
  const db = openDb(':memory:');
  migrate(db);
  const now = Date.now();
  const ins = db.prepare("INSERT INTO watches (id, name, instructions, enabled, created_by, created_at, updated_at, mode) VALUES (?, ?, 'x', ?, 'ana', ?, ?, ?)");
  ins.run('w1', 'Correo', 1, now, now, 'act');
  ins.run('w2', 'Tickets', 1, now, now, null);
  ins.run('w3', 'Ya apagada', 0, now, now, 'off');
  const r = pauseWatchesOnce(db, { now });
  assert.deepEqual(r.paused.sort(), ['w1', 'w2']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watches WHERE enabled = 1').get().n, 0);
  assert.ok(db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(WATCH_PAUSE_KEY));
  assert.equal(pauseWatchesOnce(db), null, 'solo una vez');
  assert.match(watchPauseState(db, { username: 'ana' }).notice, /apagadas mientras ajustamos/);
  // Reversible: se encienden y el aviso desaparece.
  db.prepare("UPDATE watches SET enabled = 1, mode = 'act'").run();
  assert.equal(watchPauseState(db, { username: 'ana' }), null);
});

/* ---------------------------------------------------------------- B. el flujo de entrega */

/** Un runtime que hace, por agente y etapa, lo que diga `plan` (texto y llamadas a herramientas). */
function scripted(db) {
  const calls = [];
  const queue = [];
  const runtime = async (prompt, agent, ctx) => {
    calls.push({ agent: agent.id, mode: ctx?.permissionMode, prompt });
    const next = queue.shift();
    if (!next) return { text: 'Sin guion.', tool_calls: [] };
    return typeof next === 'function' ? next(prompt, agent) : next;
  };
  runtime.nativeMcp = () => true;
  // Como Windows sin aislamiento: el modo plan funciona; «acción», no.
  runtime.preflight = ({ permissionMode }) => { if (permissionMode && permissionMode !== 'plan') throw new Error('Las acciones aprobadas solo se ejecutan aisladas'); };
  return { runtime, calls, queue };
}
const stepTicket = (db, workId, stage, app = null) => db.prepare('SELECT s.ticket_id FROM work_flow_steps s JOIN work_flows f ON f.id = s.flow_id WHERE f.work_id = ? AND s.stage = ? AND (? IS NULL OR s.app = ?)').get(workId, stage, app, app)?.ticket_id ?? null;
const status = (db, id) => db.prepare('SELECT status FROM tickets WHERE id = ?').get(id)?.status;

const PLAN = {
  proyecto: { subject: 'Agora · Migración de equipos a Entra ID', organization: 'Agora', start_date: '2027-01-11', description: 'Del diseño en el hub' },
  fases: [
    { nombre: 'Preparación', tareas: [{ subject: 'Licencias Intune P1', estimated_hours: 2 }, { subject: 'Grupos dinámicos', assignee_id: 7 }] },
    { nombre: 'Piloto', tareas: [{ subject: 'Piloto con 5 equipos' }] },
  ],
};

test('flujo de entrega: etapas en orden, la siguiente se encola sola, hub (cliente, proyecto, set_*, huecos), plan como UNA propuesta y hecho con evidencia', async () => {
  const { db, w, log, intune } = await setup();
  const { runtime, calls, queue } = scripted(db);
  const worker = { q: [], enqueue(id) { this.q.push(id); return { existing: false }; } };
  assert.deepEqual(guessApps(w.goal), ['intune', 'tenants', 'grupos']);

  const s = startDelivery(db, worker, w.id, { by: 'user:ana' });
  const t1 = stepTicket(db, w.id, 1);
  assert.deepEqual(s.tickets, [t1], 'solo la etapa 1 arranca');
  assert.deepEqual(worker.q, [t1]);
  assert.equal(pipelineView(db, w.id).label, 'Etapa 1/7 · Decidiendo el alcance (IT Manager)');
  assert.equal(workDetail(db, w.id).state, 'in_progress');
  assert.ok(!stepTicket(db, w.id, 2), 'la etapa 2 espera');

  // 1 · Alcance: el IT Manager se queda con Intune.
  queue.push({ text: `Alcance decidido.\n${block('alcance', { miniapps: ['intune'], por_que: { intune: 'Equipos a Entra ID join e Intune' }, cliente: 'Agora' })}`, tool_calls: [rt('Bandit CMDB', 'customer_overview')] });
  let r = await runTicket(db, runtime, t1);
  const first = calls.find((c) => c.agent === 'it-manager' && /Etapa 1 · Alcance/.test(c.prompt));
  assert.ok(first, 'la tarea de la etapa 1 llega al IT Manager');
  assert.match(first.prompt, /Etapa de esta tarea: 1\/7/);
  assert.equal(first.mode, 'plan', 'sin aislamiento, en modo plan con los conectores');
  const t2 = stepTicket(db, w.id, 2);
  assert.ok(t2);
  assert.ok(r.resumed.includes(t2), 'la etapa 2 se encola sola');
  assert.equal(status(db, t1), 'done');
  let v = pipelineView(db, w.id);
  assert.deepEqual(v.apps.map((a) => a.id), ['intune']);
  assert.equal(v.stages.find((x) => x.n === 3).items.length, 1, 'solo Intune en las etapas 3 a 5');

  // 2 · Cliente en el hub.
  queue.push({ text: `Cliente creado.\n${block('entrega', { cliente_hub: 'cli-7' })}`, tool_calls: [rt(HUB, 'listar_clientes'), rt(HUB, 'intune_crear_cliente', true)] });
  r = await runTicket(db, runtime, t2);
  const t3 = stepTicket(db, w.id, 3, 'intune');
  assert.ok(r.resumed.includes(t3));
  assert.equal(db.prepare('SELECT assignee_id FROM tickets WHERE id = ?').get(t3).assignee_id, intune, 'el especialista de Intune');
  assert.equal(pipelineView(db, w.id).hub.client, 'cli-7');
  assert.equal(pipelineView(db, w.id).label, 'Etapa 3/7 · Creando el proyecto de Intune (Especialista Intune)');

  // 3 · Proyecto de diseño.
  queue.push({ text: `Proyecto creado.\n${block('entrega', { miniapp: 'intune', proyecto_hub: 'p-1' })}`, tool_calls: [rt(HUB, 'intune_listar_proyectos'), rt(HUB, 'intune_crear_proyecto', true)] });
  r = await runTicket(db, runtime, t3);
  const t4 = stepTicket(db, w.id, 4, 'intune');
  assert.ok(r.resumed.includes(t4));
  assert.match(pipelineView(db, w.id).label, /^Etapa 4\/7 · Rellenando Intune \(Especialista Intune\)$/);

  // 4 · Rellenar: con una sola sección no está hecho; se relanza solo y luego sí.
  queue.push({ text: 'Análisis hecho.', tool_calls: [rt('Bandit CMDB', 'servers'), rt(HUB, 'intune_set_migracion_entra', true)] });
  r = await runTicket(db, runtime, t4);
  assert.ok(r.resumed.includes(t4), 'se relanza la misma etapa');
  assert.equal(status(db, t4), 'todo');
  assert.match(db.prepare('SELECT body FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at DESC').get(t4).body, /no está hecha/);
  assert.ok(!stepTicket(db, w.id, 5, 'intune'), 'la revisión espera a que haya evidencia');
  queue.push({ text: 'Secciones escritas.', tool_calls: [rt(HUB, 'intune_set_equipos_requisitos', true), rt(HUB, 'intune_set_plan', true)] });
  r = await runTicket(db, runtime, t4);
  const t5 = stepTicket(db, w.id, 5, 'intune');
  assert.ok(r.resumed.includes(t5));
  assert.equal(status(db, t4), 'done');

  // 5 · Revisión: huecos y resumen del diseño.
  queue.push({ text: 'Revisado.', tool_calls: [rt(HUB, 'intune_huecos'), rt(HUB, 'intune_resumen_diseno')] });
  r = await runTicket(db, runtime, t5);
  const t6 = stepTicket(db, w.id, 6);
  assert.ok(r.resumed.includes(t6));
  assert.equal(pipelineView(db, w.id).label, 'Etapa 6/7 · Preparando el plan en Gestión (IT Manager)');

  // 6 · Plan en Gestión: con marcadores se rechaza; bien hecho, queda como UNA propuesta y Gestión no se toca.
  queue.push({ text: `Plan.\n${block('plan_gestion', { ...PLAN, proyecto: { ...PLAN.proyecto, organization: '<organizacion>' } })}`, tool_calls: [rt('Gestión BandIT', 'empezar_aqui')] });
  r = await runTicket(db, runtime, t6);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_gestion_plans').get().n, 0);
  assert.ok(r.resumed.includes(t6), 'se relanza para que lo corrija');
  queue.push({ text: `Plan.\n${block('plan_gestion', PLAN)}`, tool_calls: [rt('Gestión BandIT', 'empezar_aqui'), rt('Gestión BandIT', 'listar_organizaciones')] });
  await runTicket(db, runtime, t6);
  v = pipelineView(db, w.id);
  assert.equal(v.plan.status, 'propuesto');
  assert.deepEqual(v.plan.changes.map((c) => c.tool), ['crear_proyecto', 'crear_fase', 'crear_tarea', 'crear_tarea', 'crear_fase', 'crear_tarea']);
  assert.equal(v.label, 'Etapa 6/7 · Esperando tu confirmación del plan en Gestión');
  assert.equal(workDetail(db, w.id).state, 'waiting');
  assert.notEqual(workDetail(db, w.id).progress, 100, 'sin el plan creado no está hecho');
  assert.equal(listWork(db, ALL, {}).find((x) => x.id === w.id).delivery.stage, 6);
  assert.equal(gestionCalls(log).length, 0, 'nada se ha escrito en Gestión');

  // La autonomía no puede confirmarlo; una persona, sí: proyecto, fases, tareas y cada tarea en su fase, en orden.
  await assert.rejects(applyGestionPlan(db, null, w.id, v.plan.id, AUTONOMY_USER), (e) => e.status === 403);
  const done = await applyGestionPlan(db, null, w.id, v.plan.id, PERSON);
  assert.equal(done.status, 'aplicado', done.error);
  const g = gestionCalls(log);
  assert.deepEqual(g.map((c) => c.tool), ['crear_proyecto', 'crear_fase', 'crear_tarea', 'asignar_tarea_a_fase', 'crear_tarea', 'asignar_tarea_a_fase', 'crear_fase', 'crear_tarea', 'asignar_tarea_a_fase']);
  assert.equal(g[1].args.project_id, 901, 'el id que devolvió Gestión, no un marcador');
  assert.deepEqual(g[3].args, { task_id: 903, section_id: 902 });
  const d = workDetail(db, w.id);
  assert.equal(d.state, 'done');
  assert.equal(d.progress, 100);
  assert.equal(pipelineView(db, w.id).label, 'Etapa 7/7 · Hecho: diseño en el hub y plan en Gestión');
  await assert.rejects(applyGestionPlan(db, null, w.id, v.plan.id, PERSON), (e) => e.status === 409, 'no se aplica dos veces');
});

test('hecho exige evidencia: una etapa cerrada sin escribir en el hub se relanza dos veces y luego pide ayuda', async () => {
  const { db, w } = await setup();
  const { runtime, queue } = scripted(db);
  startDelivery(db, null, w.id);
  const t1 = stepTicket(db, w.id, 1);
  for (let i = 0; i < 3; i++) queue.push({ text: 'He analizado el alcance y te lo cuento.', tool_calls: [] });
  let r = await runTicket(db, runtime, t1);
  assert.ok(r.resumed.includes(t1));
  r = await runTicket(db, runtime, t1);
  assert.ok(r.resumed.includes(t1));
  r = await runTicket(db, runtime, t1);
  assert.ok(!r.resumed.includes(t1), 'tras dos reintentos, no más');
  assert.equal(status(db, t1), 'blocked');
  assert.match(pipelineView(db, w.id).label, /necesita tu ayuda/);
  assert.ok(db.prepare("SELECT 1 AS x FROM work_notes WHERE work_id = ? AND title LIKE '%necesita tu ayuda%'").get(w.id));
  assert.notEqual(workDetail(db, w.id).state, 'done');
});

test('plan en Gestión: valida contra el esquema y nunca con marcadores', async () => {
  const { db, gestion } = await setup();
  const tools = toolsOf(db, gestion.id);
  assert.ok(validatePlan(PLAN, tools).plan);
  assert.match(validatePlan({ ...PLAN, proyecto: { subject: 'x' } }, tools).error, /organization|start_date/);
  assert.match(validatePlan({ ...PLAN, fases: [{ nombre: 'F', tareas: [{ subject: 'Asignar a <tecnico>' }] }] }, tools).error, /marcadores/);
  assert.match(validatePlan({ proyecto: PLAN.proyecto, fases: [] }, tools).error, /fase/);
});

test('consultas: profundidad 1; una consulta que acaba en «no puedo» se convierte en petición de mejora, no en otra consulta', async () => {
  const { db, w } = await setup();
  const id = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at, work_id) VALUES (?, 'Inventario AD de Agora', '', 'todo', 'medium', 'sysadmin', 'clientes', ?, ?, ?)").run(id, Date.now(), Date.now(), w.id);
  const ask = (to, body) => `Sigo.\n${block('mensaje', [{ to, body, kind: 'consulta', wait: true }])}`;
  const FSMO = 'Dime qué controlador de dominio tiene los roles FSMO de Agora';
  const runtime = async (_p, agent) => (agent.id === 'sysadmin'
    ? ask('soporte-n2', FSMO)
    : ask('redes', 'Ejecuta tú netdom query fsmo en SRVDCAG01'));
  runtime.nativeMcp = () => false;
  await runTicket(db, runtime, id);
  const [c1] = db.prepare('SELECT * FROM tickets WHERE parent_id = ?').all(id);
  assert.equal(c1.assignee_id, 'soporte-n2');
  const r = await runTicket(db, runtime, c1.id);
  assert.equal(r.messages[0].guard, 'consulta_de_consulta', 'una consulta no abre otra');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE parent_id = ?').get(c1.id).n, 0);
  const reqs = db.prepare("SELECT * FROM tool_requests WHERE channel = 'cmdb'").all();
  assert.equal(reqs.length, 1, 'el dato que falta, como mejora de la CMDB');
  assert.equal(reqs[0].blocking, 1);
  assert.match(reqs[0].missing, /netdom|FSMO/i);

  // Y la respuesta «no puedo, que alguien lo ejecute»: mejora pedida y nota, sin nueva consulta.
  const id2 = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at, work_id) VALUES (?, 'Sedes de Agora', '', 'todo', 'medium', 'm365', 'clientes', ?, ?, ?)").run(id2, Date.now(), Date.now(), w.id);
  const rt2 = async (_p, agent) => (agent.id === 'm365' ? ask('redes', 'Qué VLAN usan los puestos de la sede central de Agora') : 'No puedo comprobarlo: hace falta una persona con acceso que lo mire en el switch.');
  rt2.nativeMcp = () => false;
  await runTicket(db, rt2, id2);
  const [c2] = db.prepare('SELECT * FROM tickets WHERE parent_id = ?').all(id2);
  await runTicket(db, rt2, c2.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_requests WHERE missing LIKE '%VLAN%'").get().n, 1);
  assert.match(db.prepare('SELECT body FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at DESC').get(id2).body, /mejora|falta/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind = 'consulta'").get().n, 2, 'ninguna consulta nueva');
});

test('al actualizar: un estudio dado por terminado sin diseño en el hub vuelve a «en curso» con el flujo de entrega (una vez, por lo que le pasa)', async () => {
  const { db, w } = await setup();
  const other = createWork(db, { projectId: 'clientes', name: 'Cambiar tóner', client: 'Agora', goal: 'Cambiar el tóner de la impresora', createdBy: 'ana' });
  for (const work of [w, other]) {
    db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at, work_id) VALUES (?, 'Análisis', '', 'done', 'medium', 'sysadmin', 'clientes', ?, ?, ?)").run(randomUUID(), Date.now() - 86_400_000, Date.now() - 86_400_000, work.id);
  }
  const worker = { q: [], enqueue(id) { this.q.push(id); return { existing: false }; } };
  const r = relaunchUndeliveredOnce(db, worker);
  assert.deepEqual(r.map((x) => x.id), [w.id], 'solo el estudio de diseño');
  assert.equal(worker.q.length, 1);
  assert.equal(workDetail(db, w.id).state, 'in_progress');
  assert.equal(pipelineView(db, w.id).stage, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE work_id = ? AND status = 'done'").get(w.id).n, 1, 'lo de antes queda como historia');
  assert.equal(relaunchUndeliveredOnce(db, worker), null, 'solo una vez');
});

test('Resumen › «Qué depende de ti» tras relanzar: lo de antes es historia; el plan en Gestión y los datos que faltan, sí', async () => {
  const { db, w } = await setup();
  const old = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at, work_id) VALUES (?, 'Inventario AD (intento anterior)', '', 'done', 'medium', 'sysadmin', 'clientes', ?, ?, ?)").run(old, Date.now() - 86_400_000, Date.now() - 86_400_000, w.id);
  const before = workCockpit(db, workDetail(db, w.id)).summary.depends;
  assert.ok(before.some((x) => x.type === 'comprobar' && x.id === old), 'sin flujo de entrega, sí se pide comprobar');
  relaunchUndeliveredOnce(db, null);
  let deps = workCockpit(db, workDetail(db, w.id)).summary.depends;
  assert.ok(!deps.some((x) => x.type === 'comprobar'), 'la tarea de antes del relanzamiento cuenta como historia');
  // El plan en Gestión por confirmar y un dato que falta (bloqueante) aparecen, con el camino a Flujo.
  const t1 = stepTicket(db, w.id, 1);
  recordToolRequests(db, [{ hub: 'infra', channel: 'cmdb', kind: 'campo', missing: 'TPM y versión de Windows de cada equipo', why: 'Autopilot', suggestion: {}, example: '', blocking: true, subject: 'Agora', tried: [] }], { agent_id: 'it-manager', ticket_id: t1, project_id: 'clientes' });
  assert.ok(proposeGestionPlan(db, { workId: w.id, ticketId: t1, agentId: 'it-manager', plan: PLAN }).id);
  const s = workCockpit(db, workDetail(db, w.id)).summary;
  const plan = s.depends.find((x) => x.type === 'plan_gestion');
  assert.ok(plan, 'el plan está en «Qué depende de ti»');
  assert.deepEqual(plan.actions, ['ver_flujo']);
  assert.match(plan.detail, /6 cambios/);
  const gap = s.depends.find((x) => x.type === 'mejora');
  assert.match(gap.title, /TPM/);
  assert.match(s.reason, /plan en Gestión por confirmar/);
});
