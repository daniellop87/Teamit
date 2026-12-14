// Lo que falló en el proyecto de Agora (estudio de migración de equipos a Entra ID) y cómo se evita: el hub de diseño se
// cortaba al importarlo y dejaba de reconocerse, sus escrituras no se podían recordar, los agentes pedían acceso en vez de
// usar la CMDB, el progreso contaba estados de tickets y no entregables. Todo con conectores y runtime de mentira.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { McpClient } from '../src/mcp/client.js';
import { findDesignHub, isHubDesignWrite, isHubReadTool, looksLikeDesignHub, allowHubReads } from '../src/design_hub.js';
import { classifyTool, createRule, toolForClassify } from '../src/permissions.js';
import { addNative, CMDB_TOOLS, HUB_TOOLS } from './helpers/native-connectors.mjs';
import { randomUUID } from 'node:crypto';
import { createWork, recomputeWorkProgress, workDetail, workState } from '../src/work.js';
import { acceptTask, moveTask, workCockpit } from '../src/work_cockpit.js';
import { blindNeeds, connectorNeeds, fixNeed } from '../src/work_needs.js';
import { runTicket } from '../src/runner.js';
import { INFRA_AGENTS, infraLines, routeTopic } from '../src/infra_sources.js';
import { MAX_BOUNCES, isAccessAsk, shouldBounce } from '../src/tools_first.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
export function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  return db;
}

/* ---------------------------------------------------------------- catálogo del hub entero */

test('el catálogo de un conector no se corta en 200 herramientas (el hub tiene más de 400)', async () => {
  const c = new McpClient({ command: 'no-se-arranca' });
  const all = Array.from({ length: 450 }, (_, i) => ({ name: `t${i}` }));
  c.request = async (method, params) => {
    assert.equal(method, 'tools/list');
    const from = params.cursor ? Number(params.cursor) : 0;
    return { tools: all.slice(from, from + 100), nextCursor: from + 100 < all.length ? String(from + 100) : undefined };
  };
  const tools = await c.listTools();
  assert.equal(tools.length, 450);
});

test('el hub se reconoce aunque falte estado_canales; los análisis «Solo lectura» son consultas', () => {
  assert.equal(looksLikeDesignHub(['listar_clientes', 'intune_listar_proyectos', 'correo_resumen_diseno', 'infra_huecos', 'intune_set_plan']), true);
  assert.equal(looksLikeDesignHub(['intune_listar_proyectos', 'correo_resumen_diseno']), false, 'dos canales sin estado_canales no bastan');
  const db = freshDb();
  const hub = addNative(db, 'Diseñador de Migración IT — toda la aplicación', HUB_TOOLS);
  const found = findDesignHub(db);
  assert.equal(found?.id, hub.id);
  assert.equal(found.usable, true);
  assert.ok(isHubReadTool('intune_analizar_migracion_entra', '[Diseño de Intune] Solo lectura. Análisis'));
  assert.ok(!isHubReadTool('intune_analizar_migracion_entra', 'Escribe el análisis'));
  assert.deepEqual(found.reads_pending.sort(), ['intune_analizar_migracion_entra', 'intune_enums', 'intune_huecos', 'intune_info_cliente', 'intune_resumen_diseno']);
  const r = allowHubReads(db, { actor: 'user:root' });
  assert.equal(r.changed.length, 5);
  assert.equal(db.prepare("SELECT policy FROM mcp_tools WHERE connector_id = ? AND name = 'intune_set_plan'").get(hub.id).policy, 'approve', 'las escrituras siguen con aprobación');
});

/* ---------------------------------------------------------------- escrituras del hub: no críticas, se pueden recordar */

test('las escrituras de diseño del hub no son críticas y se pueden recordar «siempre»; borrar sí es crítico', () => {
  const db = freshDb();
  const hub = addNative(db, 'Diseñador de Migración IT', HUB_TOOLS);
  for (const name of ['intune_importar_inventario_ad', 'intune_set_migracion_entra', 'intune_crear_proyecto', 'vincular_cliente']) {
    assert.ok(isHubDesignWrite(name), name);
    assert.deepEqual(classifyTool(toolForClassify(db, hub.id, name)), [], `${name} no es crítica`);
  }
  assert.ok(classifyTool(toolForClassify(db, hub.id, 'intune_eliminar_items')).includes('destructive'));
  // Fuera del hub, «importar» sigue siendo un cambio masivo.
  const other = addNative(db, 'Otro', [{ name: 'intune_importar_inventario_ad', policy: 'approve', read_only: 0 }]);
  assert.ok(classifyTool(toolForClassify(db, other.id, 'intune_importar_inventario_ad')).includes('mass'));
  const rule = createRule(db, { effect: 'allow', kind: 'tool', connector_id: hub.id, tool: 'intune_importar_inventario_ad', expiry: 'forever' }, { actor: 'user:root', access: { admin: true } });
  assert.ok(rule.id);
  assert.throws(() => createRule(db, { effect: 'allow', kind: 'tool', connector_id: hub.id, tool: 'intune_eliminar_items', expiry: 'forever' }, { actor: 'user:root', access: { admin: true } }), /no se puede recordar/);
});

test('la API genérica de la CMDB: leer (GET) no es crítico; escribir sí', () => {
  const db = freshDb();
  const cmdb = addNative(db, 'Bandit CMDB', CMDB_TOOLS);
  const t = toolForClassify(db, cmdb.id, 'cmdb_api_request');
  assert.deepEqual(classifyTool(t, { method: 'GET', path: '/api/v1/customers/x/m365/licenses' }), []);
  assert.deepEqual(classifyTool(t, { path: '/api/v1/customers/x/intune/devices' }), []);
  assert.deepEqual(classifyTool(t, { method: 'POST', path: '/api/v1/cis' }), ['machine']);
});

/* ---------------------------------------------------------------- Microsoft 365: primero la CMDB */

export function seedAgora(db, { cmdb = true, hub = true } = {}) {
  const now = Date.now();
  db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at, audit_status) VALUES ('clientes', 'Clientes', ?, 'waived')").run(now);
  const c = cmdb ? addNative(db, 'Bandit CMDB', CMDB_TOOLS) : null;
  const h = hub ? addNative(db, 'Diseñador de Migración IT — toda la aplicación', HUB_TOOLS) : null;
  const w = createWork(db, { projectId: 'clientes', name: 'Agora · Estudio migración a Entra ID', client: 'Agora', goal: 'Estudio y diseño de la migración de los equipos a Entra ID (hoy tienen Directorio Activo)', createdBy: 'ana' });
  return { w, cmdb: c, hub: h };
}
export function addTicket(db, workId, { title, assignee = 'm365', status = 'todo', description = '' }) {
  const id = randomUUID();
  const now = Date.now();
  db.prepare('INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, work_id, created_at, updated_at) VALUES (?, ?, ?, ?, \'medium\', ?, \'clientes\', ?, ?, ?)').run(id, title, description, status, assignee, workId, now, now);
  return id;
}
const fakeVault = () => {
  const v = { asked: 0 };
  Object.assign(v, { forRun: async () => ({ used: [], errors: [], withheld: [], env: {}, dir: null, cleanup() {}, redact: (t) => t }), list: () => [], createRequest: () => { v.asked += 1; return `req-${v.asked}`; } });
  return v;
};
const call = (connector_name, tool, extra = {}) => ({ connector_name, tool, status: 'ok', write: false, arguments: '{}', preview: '{}', ...extra });

test('M365, Entra, Intune, tenant, licencias y dispositivos: primero la CMDB (también su API), después el hub', () => {
  const r = routeTopic('Estado de las licencias M365 y los dispositivos en Intune del tenant de Agora');
  assert.equal(r[0].topic, 'm365');
  assert.equal(r[0].steps[0].source, 'cmdb');
  assert.ok(r[0].steps[0].tools.includes('cloud_services') && r[0].steps[0].tools.includes('cmdb_api_endpoints'));
  assert.equal(r[0].steps[1].source, 'hub');
  assert.ok(routeTopic('acceso microsoft-365-bandit').some((x) => x.topic === 'm365'));
  assert.equal(routeTopic('controlador de dominio y FSMO')[0].topic, 'ad');
  const db = freshDb();
  seedAgora(db);
  const lines = infraLines(db, { kind: 'ticket', agentId: 'm365', text: 'Evaluar Entra ID y licencias de Agora' }).join('\n');
  assert.match(lines, /la CMDB TAMBIÉN tiene estos datos/);
  assert.match(lines, /cmdb_api_endpoints/);
  assert.ok(INFRA_AGENTS.includes('seguridad'), 'seguridad también observa la infraestructura');
  assert.equal(infraLines(db, { kind: 'ticket', agentId: 'soporte-n1', text: 'Reiniciar la impresora' }).join('\n').includes('TAMBIÉN'), false);
});

/* ---------------------------------------------------------------- pedir acceso: primero las herramientas */

test('shouldBounce: con herramientas del primer sitio sin usar, se devuelve; agotadas, mira el siguiente; con el tope, pasa', () => {
  const reads = [{ source: 'cmdb', tool: 'cloud_services' }, { source: 'cmdb', tool: 'cmdb_api_endpoints' }, { source: 'hub', tool: 'intune_listar_proyectos' }];
  assert.deepEqual(shouldBounce({ reads, used: new Set(['cloud_services']) }).suggest.map((x) => x.tool), ['cmdb_api_endpoints']);
  assert.deepEqual(shouldBounce({ reads, used: new Set(['cloud_services', 'cmdb_api_endpoints']) }).suggest.map((x) => x.tool), ['intune_listar_proyectos']);
  assert.equal(shouldBounce({ reads, used: new Set(['cloud_services', 'cmdb_api_endpoints', 'intune_listar_proyectos']) }).bounce, false);
  assert.equal(shouldBounce({ reads, used: new Set(), bounces: MAX_BOUNCES }).bounce, false, 'nunca un bucle');
  assert.equal(shouldBounce({ reads: [], used: new Set() }).bounce, false, 'sin herramientas que sirvan, la petición pasa');
  assert.ok(isAccessAsk('Necesito acceso de lectura al tenant (Entra admin center)'));
  assert.ok(isAccessAsk('Que alguien con acceso a SRVDCAG01 ejecute netdom query fsmo'));
  assert.ok(!isAccessAsk('¿Confirmas el alcance de la primera oleada?'));
});

test('un agente que pide acceso sin usar la CMDB: la petición vuelve al agente, no llega a la persona y queda en la actividad', async () => {
  const db = freshDb();
  const { w } = seedAgora(db);
  const tid = addTicket(db, w.id, { title: 'Evaluar estado Entra ID y licencias M365 de AGORA', assignee: 'm365' });
  const vault = fakeVault();
  const prompts = [];
  const runtime = async (prompt) => {
    prompts.push(prompt);
    return {
      text: 'No hay datos M365 en la CMDB (cloud_services vacío).\n```acceso\n[{"secret":"microsoft-365-bandit","reason":"leer licencias y dispositivos del tenant de Agora"}]\n```\n```mensaje\n[{"to":"persona","body":"Necesito acceso de lectura al Entra admin center de Agora"}]\n```',
      tool_calls: [call('Bandit CMDB', 'list_customers'), call('Bandit CMDB', 'cloud_services')],
    };
  };
  runtime.nativeMcp = () => true;
  const r = await runTicket(db, runtime, tid, { vault });
  assert.equal(vault.asked, 0, 'no se crea la petición de credencial');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND kind = 'pregunta'").get(tid).n, 0, 'ni la pregunta a la persona');
  assert.equal(r.bounced, 2);
  assert.ok(r.resumed.includes(tid), 'vuelve a la cola');
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(tid).status, 'todo');
  const note = db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'Teamit' ORDER BY created_at DESC").get(tid).body;
  assert.match(note, /Usa primero: Bandit CMDB › cmdb_api_endpoints/);
  const feed = db.prepare("SELECT title, meta FROM work_notes WHERE work_id = ? AND kind = 'coordinacion'").all(w.id);
  assert.ok(feed.some((n) => /Petición de acceso devuelta/.test(n.title)));
  // La regla está en el prompt, y también el entregable de diseño y dónde están los datos de M365.
  assert.match(prompts[0], /REGLA: la información se consigue con las herramientas conectadas/);
  assert.match(prompts[0], /ENTREGABLE: en un estudio o diseño, el resultado es el DISEÑO EN EL HUB/);
  assert.match(prompts[0], /la CMDB TAMBIÉN tiene estos datos/);
});

test('pedir acceso después de usar las herramientas que tocaban sí llega a la persona', async () => {
  const db = freshDb();
  const { w } = seedAgora(db, { hub: false });
  const tid = addTicket(db, w.id, { title: 'Confirmar FSMO en el controlador de dominio de AGORA', assignee: 'sysadmin' });
  const vault = fakeVault();
  const runtime = async () => ({
    text: 'La CMDB no tiene los roles FSMO.\n```acceso\n[{"secret":"rdp-agora-dc","reason":"probé servers, server_roles, search_cis, get_ci, ci_dependencies y documentation: no dicen qué DC tiene los FSMO"}]\n```',
    tool_calls: ['servers', 'server_roles', 'search_cis', 'get_ci', 'ci_dependencies', 'documentation'].map((t) => call('Bandit CMDB', t)),
  });
  runtime.nativeMcp = () => true;
  const r = await runTicket(db, runtime, tid, { vault });
  assert.equal(r.bounced, 0);
  assert.equal(vault.asked, 1);
});

test('la habilidad de infraestructura ya sembrada recibe una vez la sección de Microsoft 365 y seguridad la tiene', async () => {
  const { ensureInfraSkill } = await import('../src/infra_skill.js');
  const db = freshDb();
  db.prepare("DELETE FROM app_settings WHERE key IN ('infra_skill_seeded', 'infra_skill_m365_v1')").run();
  db.prepare("DELETE FROM agent_skill_docs WHERE skill_id = 'hab-infra-cliente'").run();
  db.prepare("DELETE FROM skill_docs WHERE id = 'hab-infra-cliente'").run();
  ensureInfraSkill(db);
  // Una instalación anterior: la habilidad sin la sección y sin seguridad.
  const old = db.prepare("SELECT body FROM skill_docs WHERE id = 'hab-infra-cliente'").get().body.replace(/## Microsoft 365, Entra ID e Intune en la CMDB[\s\S]*?(?=## Con el hub)/, '');
  db.prepare("UPDATE skill_docs SET body = ? WHERE id = 'hab-infra-cliente'").run(old);
  db.prepare("DELETE FROM agent_skill_docs WHERE agent_id = 'seguridad'").run();
  db.prepare("DELETE FROM app_settings WHERE key = 'infra_skill_m365_v1'").run();
  assert.deepEqual(ensureInfraSkill(db), ['seguridad']);
  const body = db.prepare("SELECT body FROM skill_docs WHERE id = 'hab-infra-cliente'").get().body;
  assert.equal(body.match(/Microsoft 365, Entra ID e Intune en la CMDB/g).length, 1);
  assert.deepEqual(ensureInfraSkill(db), [], 'idempotente');
});

/* ---------------------------------------------------------------- hecho con evidencia; el progreso de verdad */

export function runWith(db, ticketId, agentId, tools) {
  const now = Date.now();
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at, finished_at, output, tool_calls) VALUES (?, ?, ?, 'succeeded', ?, ?, 'ok', ?)").run(randomUUID(), ticketId, agentId, now - 1000, now, JSON.stringify(tools));
}
const ok = (connector, tool, extra = {}) => ({ connector, tool, status: 'ok', ...extra });
/** Como Agora: seis tareas «hechas», solo lecturas de la CMDB y del hub, ningún diseño escrito. */
function agoraDone(db) {
  const s = seedAgora(db);
  const ids = ['Inventario AD', 'Estado Entra ID', 'Riesgos', 'Diseñar flujo', 'Inventario Intune', 'Reverificar'].map((title) => addTicket(db, s.w.id, { title, status: 'done', assignee: 'sysadmin' }));
  allowHubReads(db);
  for (const id of ids.slice(0, 5)) runWith(db, id, 'sysadmin', [ok('Bandit CMDB', 'customer_overview'), ok('Diseñador de Migración IT — toda la aplicación', 'intune_listar_proyectos')]);
  return { ...s, ids };
}

test('todo «hecho» sin diseño en el hub ni evidencia no es 100 %: falta comprobar y se dice qué', () => {
  const db = freshDb();
  const { w, ids } = agoraDone(db);
  const d = workDetail(db, w.id);
  assert.equal(d.state, 'incomplete');
  assert.ok(d.progress < 100);
  assert.equal(d.evidence.deliverable.missing.length, 2);
  assert.deepEqual(d.evidence.unverified.map((t) => t.id), [ids[5]], 'la que no usó ninguna herramienta');
  const c = workCockpit(db, d);
  assert.equal(c.summary.key, 'incomplete');
  assert.match(c.summary.headline, /^Falta comprobar · \d+ %$/);
  assert.ok(c.summary.depends.some((x) => x.type === 'comprobar' && x.id === ids[5]));
  // Con el diseño escrito en el hub y sus huecos revisados, y la última con evidencia: terminado.
  runWith(db, ids[3], 'sysadmin', [ok('Diseñador de Migración IT — toda la aplicación', 'intune_set_migracion_entra', { arguments: JSON.stringify({ proyecto_id: 'p-42' }), preview: JSON.stringify({ version: 3 }) }), ok('Diseñador de Migración IT — toda la aplicación', 'intune_huecos')]);
  runWith(db, ids[5], 'sysadmin', [ok('Bandit CMDB', 'search_cis')]);
  const d2 = workDetail(db, w.id);
  assert.equal(d2.state, 'done');
  assert.equal(d2.progress, 100);
  assert.deepEqual(d2.evidence.design.ids, ['p-42']);
  assert.equal(d2.evidence.design.written[0].version, '3');
});

test('en revisión no es hecha', () => {
  const t = (status) => ({ id: randomUUID(), status });
  const a = workState({ tickets: [t('review'), t('review')] });
  assert.equal(a.state, 'review');
  assert.ok(a.progress <= 60);
  const tickets = [t('done'), t('done')];
  const b = workState({ tickets, verified: new Set([tickets[0].id]) });
  assert.equal(b.state, 'incomplete', 'cerrada sin evidencia');
  assert.equal(workState({ tickets, verified: new Set(tickets.map((x) => x.id)) }).state, 'done');
  assert.equal(workState({ tickets, verified: new Set(tickets.map((x) => x.id)), deliverable: { ok: false, missing: ['x'] } }).state, 'incomplete');
});

test('aceptar una tarea sin evidencia: no, salvo que la persona la dé por buena diciendo por qué', () => {
  const db = freshDb();
  const { w } = seedAgora(db);
  const user = { username: 'ana', role: 'admin' };
  const t = addTicket(db, w.id, { title: 'Revisar licencias', status: 'review' });
  assert.throws(() => acceptTask(db, null, w, t, { user }), /No hay evidencia/);
  assert.throws(() => acceptTask(db, null, w, t, { user, force: true }), /Di por qué/);
  acceptTask(db, null, w, t, { user, force: true, reason: 'Lo revisé yo en el portal' });
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t).status, 'done');
  assert.match(db.prepare('SELECT evidence_override FROM tickets WHERE id = ?').get(t).evidence_override, /Lo revisé yo/);
  const t2 = addTicket(db, w.id, { title: 'Inventario', status: 'review' });
  runWith(db, t2, 'sysadmin', [ok('Bandit CMDB', 'search_cis')]);
  acceptTask(db, null, w, t2, { user });
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t2).status, 'done');
  // Ya cerrada sin evidencia («Falta comprobar»): «Darla por buena» desde el resumen la deja comprobada con su porqué.
  const t3 = addTicket(db, w.id, { title: 'Revisar GPO', status: 'done' });
  moveTask(db, null, w, t3, 'hecha', { user, force: true, reason: 'Las GPO las revisé en la reunión' });
  assert.match(db.prepare('SELECT evidence_override FROM tickets WHERE id = ?').get(t3).evidence_override, /reunión/);
});

test('recalcular Agora al arrancar: una vez, nota en la actividad, sin relanzar nada', () => {
  const db = freshDb();
  const { w } = agoraDone(db);
  const r = recomputeWorkProgress(db);
  assert.equal(r.length, 1);
  assert.ok(r[0].progress < 100);
  assert.deepEqual(recomputeWorkProgress(db), [], 'idempotente');
  const notes = db.prepare("SELECT * FROM work_notes WHERE work_id = ? AND title = 'Progreso recalculado con la evidencia'").all(w.id);
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /Antes 100 %, ahora \d+ %/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0, 'no se relanza nada');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE status != 'done'").get().n, 0, 'ninguna tarea cambia');
});

/* ---------------------------------------------------------------- conectores que faltan */

test('estudio de diseño sin hub: aviso que bloquea; con hub, «Dejarlas como consulta» de un clic', () => {
  const db = freshDb();
  const { w } = seedAgora(db, { hub: false });
  const n1 = connectorNeeds(db, w);
  assert.deepEqual(n1.map((n) => [n.fix, n.blocking]), [['import', true]]);
  assert.equal(blindNeeds(db, w).length, 1);
  addNative(db, 'Diseñador de Migración IT — toda la aplicación', HUB_TOOLS);
  const n2 = connectorNeeds(db, w);
  assert.equal(n2[0].fix, 'allow_reads');
  assert.equal(n2[0].blocking, false);
  assert.throws(() => fixNeed(db, w, n2[0].id, { user: { username: 'ana', role: 'member' } }), /administrador/);
  const r = fixNeed(db, w, n2[0].id, { user: { username: 'root', role: 'admin' } });
  assert.ok(r.changed.includes('intune_huecos'));
  assert.equal(connectorNeeds(db, w).length, 0);
  // Hub importado pero apagado: «Activarlo».
  db.prepare("UPDATE connectors SET enabled = 0 WHERE name LIKE 'Diseñador%'").run();
  assert.equal(connectorNeeds(db, w)[0].fix, 'enable');
});
