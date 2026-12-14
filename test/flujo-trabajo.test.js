// Flujo de trabajo de un proyecto: plantillas como datos, editar pasos, del texto a pasos, mejoras propuestas por el
// equipo, tareas creadas por el flujo en orden de dependencias y progreso = pasos verificados. Runtime y conectores de mentira.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { allowHubReads } from '../src/design_hub.js';
import { createWork, workDetail } from '../src/work.js';
import { runTicket } from '../src/runner.js';
import {
  addStep, applyChanges, applyTemplate, bestTemplate, confirmStep, decideProposal, deleteStep, draftFlow, flowTemplates, flowView,
  ingestFlowBlocks, launchFlow, parseStepsText, proposalDiff, reorderSteps, stepsFromText, updateStep,
} from '../src/work_flow.js';
import { addNative, CMDB_TOOLS, HUB_TOOLS } from './helpers/native-connectors.mjs';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const HUB = 'Diseñador de Migración IT — toda la aplicación';
function setup({ hub = true } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at, audit_status) VALUES ('clientes', 'Clientes', ?, 'waived')").run(Date.now());
  addNative(db, 'Bandit CMDB', CMDB_TOOLS);
  if (hub) { addNative(db, HUB, HUB_TOOLS); allowHubReads(db); }
  const w = createWork(db, { projectId: 'clientes', name: 'Agora · Estudio migración a Entra ID', client: 'Agora', goal: 'Estudio y diseño de la migración de los equipos a Entra ID e Intune', createdBy: 'ana' });
  return { db, w };
}
const worker = () => { const q = []; return { q, enqueue: (id) => { q.push(id); return { existing: false }; } }; };
const ok = (connector, tool, extra = {}) => ({ connector, tool, status: 'ok', ...extra });
/** Como las devuelve el runtime (connector_name y preview). */
const rt = (connector_name, tool) => ({ connector_name, tool, status: 'ok', write: false, arguments: '{}', preview: '{}' });
function runWith(db, ticketId, agentId, tools) {
  const now = Date.now();
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at, finished_at, output, tool_calls) VALUES (?, ?, ?, 'succeeded', ?, ?, 'ok', ?)").run(randomUUID(), ticketId, agentId, now - 1000, now, JSON.stringify(tools));
}

test('plantillas como datos: Entra ID (Intune) con sus 8 pasos, responsables del equipo y dependencias', () => {
  assert.ok(flowTemplates().length >= 1);
  assert.equal(bestTemplate('Estudio y diseño de migración de equipos a Entra ID').id, 'entra-intune-equipos');
  assert.equal(bestTemplate('Cambiar el tóner'), null);
  const { db, w } = setup();
  const v = applyTemplate(db, w.id, 'entra-intune-equipos', { by: 'ana' });
  assert.deepEqual(v.steps.map((s) => s.name), ['Identificar el cliente', 'Inventario de equipos', 'Estado de Microsoft 365, Entra ID e Intune', 'Directorio Activo actual', 'Análisis de migración', 'Diseño', 'Huecos, riesgos y plan', 'Revisión del usuario']);
  assert.equal(v.steps[0].owner, 'it-manager');
  assert.equal(v.steps[2].owner, 'm365');
  assert.equal(v.steps[4].owner, 'it-manager', 'sin arquitecto en el equipo, el siguiente de la lista');
  assert.equal(v.steps[6].owner, 'seguridad');
  assert.equal(v.steps[7].owner, 'persona');
  assert.deepEqual(v.steps[4].depends_on, [v.steps[1].id, v.steps[2].id, v.steps[3].id]);
  assert.ok(v.steps[2].sources.includes('cmdb:cmdb_api_endpoints'));
  assert.equal(v.progress, 0);
});

test('del texto a pasos: «1. …», guiones, objetivo tras «:» y una línea que amplía', () => {
  const p = parseStepsText('1. Inventario de equipos: sacar puestos y portátiles de la CMDB\n   con su sistema operativo\n2) Estado M365 — licencias y tenant\n- Revisión del usuario');
  assert.deepEqual(p.map((s) => s.name), ['Inventario de equipos', 'Estado M365', 'Revisión del usuario']);
  assert.match(p[0].goal, /CMDB con su sistema operativo/);
  assert.equal(p[1].goal, 'licencias y tenant');
  const { db, w } = setup();
  const v = stepsFromText(db, w.id, '1. Inventario de equipos: de la CMDB\n2. Estado M365: licencias\n3. Revisión del usuario', { by: 'ana' });
  assert.deepEqual(v.steps.map((s) => s.owner), ['sysadmin', 'm365', 'persona']);
  assert.deepEqual(v.steps[1].depends_on, [v.steps[0].id], 'cada paso depende del anterior');
  assert.throws(() => stepsFromText(db, w.id, '   '), /No he encontrado pasos/);
});

test('editar el flujo: añadir, cambiar, conectar sin círculos, quitar y reordenar', () => {
  const { db, w } = setup();
  const v = stepsFromText(db, w.id, '1. A\n2. B\n3. C');
  const [a, b, c] = v.steps;
  const added = addStep(db, w.id, { name: 'A2', goal: 'entre A y B', owner: 'redes', after: a.id });
  assert.deepEqual(added.steps.map((s) => s.name), ['A', 'A2', 'B', 'C']);
  assert.throws(() => updateStep(db, w.id, b.id, { owner: 'no-existe' }), /no está en el equipo/);
  assert.throws(() => updateStep(db, w.id, a.id, { depends_on: [c.id] }), /círculo/);
  const u = updateStep(db, w.id, c.id, { depends_on: [a.id, b.id], criteria: ['cmdb:search_cis'], output: 'lista' });
  assert.deepEqual(u.steps.find((s) => s.id === c.id).depends_on, [a.id, b.id]);
  const d = deleteStep(db, w.id, b.id);
  assert.deepEqual(d.steps.find((s) => s.id === c.id).depends_on, [a.id], 'quien dependía de B pasa a depender de lo de B');
  const r = reorderSteps(db, w.id, [c.id, a.id]);
  assert.equal(r.steps[0].id, c.id);
});

test('mejoras propuestas por el equipo: bloque ```flujo, diferencia en frases, aceptar y rechazar', () => {
  const { db, w } = setup();
  const v = applyTemplate(db, w.id, 'entra-intune-equipos');
  const t = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, status, priority, assignee_id, project_id, work_id, created_at, updated_at) VALUES (?, 'Diseñar', 'in_progress', 'medium', 'it-manager', 'clientes', ?, 1, 1)").run(t, w.id);
  const output = 'Propongo:\n```flujo\n{"resumen":"Falta revisar las aplicaciones antes del diseño","cambios":[{"op":"anadir","despues_de":5,"paso":{"nombre":"Aplicaciones de los equipos","objetivo":"Qué apps hay que empaquetar","responsable":"sysadmin","fuentes":["cmdb:applications"]}},{"op":"responsable","paso":7,"responsable":"it-manager"},{"op":"inventada"}]}\n```';
  const ids = ingestFlowBlocks(db, { ticketId: t, agentId: 'it-manager', output });
  assert.equal(ids.length, 1);
  assert.deepEqual(ingestFlowBlocks(db, { ticketId: t, agentId: 'it-manager', output }), [], 'la misma propuesta no se repite');
  const fv = flowView(db, w.id);
  assert.equal(fv.proposals.length, 1);
  assert.deepEqual(fv.proposals[0].diff.map((x) => x.kind), ['add', 'change']);
  assert.match(fv.proposals[0].diff[1].text, /responsable seguridad → it-manager/);
  assert.equal(applyChanges(v.steps, [{ op: 'quitar', paso: 8 }]).length, 7);
  assert.equal(proposalDiff(v.steps, [{ op: 'partir', paso: 6, en: [{ nombre: 'Diseño base' }, { nombre: 'Diseño de apps' }] }])[0].kind, 'change');
  const after = decideProposal(db, w.id, ids[0], true, { by: 'ana' });
  assert.equal(after.steps.length, 9);
  assert.equal(after.steps[5].name, 'Aplicaciones de los equipos');
  assert.equal(after.steps[7].owner, 'it-manager');
  assert.equal(after.proposals.length, 0);
  assert.ok(db.prepare("SELECT 1 AS x FROM work_notes WHERE work_id = ? AND title = 'Mejora propuesta al flujo'").get(w.id), 'queda en la actividad');
  assert.throws(() => decideProposal(db, w.id, ids[0], false, { by: 'ana' }), /no encontrada/);
});

test('relanzar según el flujo: no a ciegas; tareas por paso listo, en orden de dependencias; progreso = pasos verificados', async () => {
  const blindSetup = setup({ hub: false });
  applyTemplate(blindSetup.db, blindSetup.w.id, 'entra-intune-equipos');
  assert.throws(() => launchFlow(blindSetup.db, worker(), blindSetup.w.id, { by: 'ana' }), /Iría a ciegas/);

  const { db, w } = setup();
  applyTemplate(db, w.id, 'entra-intune-equipos');
  const wk = worker();
  const l = launchFlow(db, wk, w.id, { by: 'ana' });
  assert.equal(l.tickets.length, 1, 'solo el paso 1 está listo');
  assert.deepEqual(wk.q, l.tickets);
  const t1 = db.prepare('SELECT * FROM tickets WHERE id = ?').get(l.tickets[0]);
  assert.equal(t1.title, 'Paso 1 · Identificar el cliente');
  assert.match(t1.description, /Fuentes \(úsalas primero, en este orden\): cmdb:list_customers/);
  assert.match(t1.description, /Se da por hecho cuando: se ha usado cmdb › list_customers/);
  assert.equal(t1.origin, 'flujo');

  // El agente del paso 1 trabaja con la CMDB y el hub, y propone una mejora: la cola recibe los pasos 2, 3 y 4.
  const prompts = [];
  const runtime = async (prompt) => {
    prompts.push(prompt);
    return { text: 'Cliente AGORA identificado.\n```flujo\n{"resumen":"Partir el diseño","cambios":[{"op":"partir","paso":6,"en":[{"nombre":"Diseño base"},{"nombre":"Apps"}]}]}\n```', tool_calls: [rt('Bandit CMDB', 'list_customers'), rt(HUB, 'listar_clientes')] };
  };
  runtime.nativeMcp = () => true;
  const r = await runTicket(db, runtime, t1.id, {});
  assert.match(prompts[0], /El proyecto sigue este FLUJO DE TRABAJO/);
  assert.match(prompts[0], /Tu paso es el 1: «Identificar el cliente»/);
  assert.equal(r.resumed.length, 3, JSON.stringify(r.resumed));
  const titles = r.resumed.map((id) => db.prepare('SELECT title FROM tickets WHERE id = ?').get(id).title).sort();
  assert.deepEqual(titles, ['Paso 2 · Inventario de equipos', 'Paso 3 · Estado de Microsoft 365, Entra ID e Intune', 'Paso 4 · Directorio Activo actual']);
  assert.equal(flowView(db, w.id).proposals.length, 1);

  // El paso 1 queda en revisión con su evidencia: aceptarlo lo verifica; el progreso cuenta pasos verificados.
  db.prepare("UPDATE tickets SET status = 'done' WHERE id = ?").run(t1.id);
  const v = flowView(db, w.id);
  assert.equal(v.steps[0].verified, true);
  assert.equal(v.steps[0].status, 'hecho');
  assert.equal(v.progress, 13);
  const d = workDetail(db, w.id);
  assert.equal(d.progress, 13, 'el progreso del proyecto son los pasos verificados');
  assert.equal(d.flow.steps.length, 8);

  // Un paso cerrado sin cumplir su criterio se relanza; la revisión de la persona se confirma en el flujo.
  const t3 = r.resumed.find((id) => /Paso 3/.test(db.prepare('SELECT title FROM tickets WHERE id = ?').get(id).title));
  runWith(db, t3, 'm365', [ok('Bandit CMDB', 'cloud_services')]);
  db.prepare("UPDATE tickets SET status = 'done' WHERE id = ?").run(t3);
  const v3 = flowView(db, w.id).steps[2];
  assert.equal(v3.verified, false);
  assert.ok(v3.checks.some((c) => !c.ok && /cmdb_api_endpoints/.test(c.why)));
  const again = launchFlow(db, worker(), w.id, { by: 'ana' });
  assert.ok(again.tickets.includes(t3), 'se relanza el paso sin evidencia suficiente');
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t3).status, 'todo');
  const last = flowView(db, w.id).steps[7];
  const c = confirmStep(db, w.id, last.id, { by: 'ana', note: 'Visto' });
  assert.equal(c.steps[7].verified, true);
});

test('al montar un equipo: borrador del flujo desde la plantilla, con las tareas ya repartidas enganchadas', () => {
  const { db, w } = setup();
  const t = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, status, priority, assignee_id, project_id, work_id, created_at, updated_at) VALUES (?, 'Evaluar Entra ID', 'todo', 'medium', 'm365', 'clientes', ?, 1, 1)").run(t, w.id);
  assert.equal(draftFlow(db, w), 'entra-intune-equipos');
  assert.equal(draftFlow(db, w), null, 'una vez');
  const v = flowView(db, w.id);
  assert.equal(v.steps[2].ticket?.id, t);
  assert.equal(v.flow.launched_at, null, 'no se lanza solo');
  assert.ok(db.prepare("SELECT 1 AS x FROM work_notes WHERE work_id = ? AND title = 'Flujo propuesto'").get(w.id));
});
