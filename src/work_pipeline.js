// «Proyectos que entregan»: el flujo de entrega de un estudio o diseño. Un proyecto así no termina con análisis sueltos: termina
// con el diseño escrito en el Diseñador de Migración (el hub) y con un plan de tareas en Gestión que confirma la persona. El
// código impone las etapas, cada una con la evidencia que la cierra:
//
//   1 Alcance                  el IT Manager decide qué miniaplicaciones del hub aplican (bloque ```alcance).
//   2 Cliente en el hub        encontrarlo o crearlo (crear_cliente / vincular_cliente / info_cliente).
//   3 Proyecto de diseño       uno por miniaplicación (<miniapp>_crear_proyecto o reutilizar el que hay).
//   4 Rellenar                 el especialista escribe las secciones con <miniapp>_set_* y datos reales (CMDB, BookStack…).
//   5 Revisión                 el Arquitecto lee <miniapp>_huecos y <miniapp>_resumen_diseno.
//   6 Plan en Gestión          UNA propuesta (proyecto, fases y tareas) que la persona confirma con un clic.
//   7 Hecho                    diseños con evidencia en el hub y el plan creado en Gestión (o esperando su clic).
//
// Las etapas 1 a 6 son pasos del flujo del proyecto (work_flow_steps con «stage»): la pestaña Flujo las enseña y la persona
// puede ajustarlas. Al terminar una tarea, la etapa siguiente se encola sola; la que se cerró sin su evidencia se relanza (dos
// veces como mucho) y luego espera a la persona. Nada de esto escribe en Gestión: el plan solo se crea con el clic.
import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { getPrompt } from './prompts.js';
import { CHANNEL_INFO, HUB_CHANNELS, isDesignRequest } from './design_hub.js';
import { WorkError, addWorkNote, flowOf, setDeliveryHook, workDetail, workOfTicket } from './work.js';
import { readySteps, setAfterStepHook } from './work_flow.js';
import { pipelineFacts } from './work_evidence.js';
import { assertGestionConfirmed, findPlaceholders, isGestionConnector, isPersonUser } from './gestion_guard.js';
import { assertCallable, checkArgs, createMcpPool, listMcp, toolsOf } from './mcp/registry.js';
import { availableConnectors } from './connectors.js';
import { startTickets } from './dispatch.js';

export const STAGES = [
  { n: 1, id: 'alcance', label: 'Alcance' },
  { n: 2, id: 'cliente', label: 'Cliente en el hub' },
  { n: 3, id: 'proyecto', label: 'Proyecto de diseño' },
  { n: 4, id: 'rellenar', label: 'Rellenar con datos reales' },
  { n: 5, id: 'revision', label: 'Revisión' },
  { n: 6, id: 'plan', label: 'Plan en Gestión' },
  { n: 7, id: 'hecho', label: 'Hecho' },
];
export const MAX_APPS = 8;
/** Veces que una etapa que se cerró sin su evidencia se relanza sola antes de esperar a la persona. */
export const MAX_TRIES = 2;
export const DELIVERY_TEMPLATE = 'entrega';

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const parse = (s, fb) => { try { return JSON.parse(s) ?? fb; } catch { return fb; } };
const appLabel = (a) => CHANNEL_INFO[a]?.label ?? a;
const comment = (db, ticketId, author, body, at = Date.now()) => db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, author, body, at);

/* ---------------------------------------------------------------- miniaplicaciones y responsables */

const APP_RULES = [
  ['intune', /entra|intune|autopilot|dispositiv|equipos|portatil|puestos|co-?gesti|hybrid join/],
  ['tenants', /entra|tenant|identidad|microsoft 365|m365|azure ad|\baad\b/],
  ['grupos', /entra|grupos?|identidad|directorio activo|\bad\b/],
  ['infra', /controlador(es)? de dominio|\bdcs?\b|fsmo|servidor(es)?|cpd|vmware|proxmox|hyper-?v|virtualiz/],
  ['correo', /correo|exchange|buzon|gmail|google workspace/],
  ['redes', /\bred(es)?\b|vlan|wifi|firewall|sede|switch/],
  ['ficheros', /fichero|file ?server|carpetas compartidas|sharepoint|onedrive|dfs/],
  ['cloud', /azure|aws|\bnube\b|cloud|landing zone/],
  ['backup', /backup|copias?|\bdr\b|recuperacion/],
];
/** Las miniaplicaciones que encajan con un objetivo (sin modelo: por palabras). El IT Manager las confirma en la etapa 1. */
export function guessApps(text) {
  const t = fold(text);
  const out = APP_RULES.filter(([, re]) => re.test(t)).map(([a]) => a);
  return (out.length ? out : ['infra']).slice(0, MAX_APPS);
}
export const cleanApps = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => fold(x).replace(/[^a-z]/g, '')).filter((x) => HUB_CHANNELS.includes(x)))].slice(0, MAX_APPS);

const SPECIALIST = {
  intune: [/intune/, /m365|microsoft 365|entra/], tenants: [/entra|m365|microsoft 365/], grupos: [/entra|m365|microsoft 365/],
  correo: [/correo|m365|microsoft 365/], infra: [/sistemas|sysadmin/], ficheros: [/sistemas|sysadmin/], redes: [/redes/],
  cloud: [/cloud|arquitect/], backup: [/backup|copias/], mapas: [/arquitect/],
};
const live = (db) => db.prepare("SELECT id, name, title FROM agents WHERE retired_at IS NULL AND kind != 'sub' ORDER BY created_at").all();
/** El especialista de una miniaplicación: por nombre y puesto (p. ej. «Especialista Intune»); si no, el IT Manager. */
export function specialistFor(db, app) {
  const agents = live(db);
  for (const re of SPECIALIST[app] ?? []) {
    const a = agents.find((x) => re.test(fold(`${x.name} ${x.title}`)) && !/^aud-/.test(x.id));
    if (a) return a.id;
  }
  return agents.find((a) => a.id === 'it-manager')?.id ?? agents[0]?.id ?? '';
}
const reviewer = (db) => (live(db).find((a) => a.id === 'arquitecto' || /arquitect/.test(fold(a.title)))?.id ?? 'it-manager');
const lead = (db) => (live(db).some((a) => a.id === 'it-manager') ? 'it-manager' : live(db)[0]?.id ?? '');

/* ---------------------------------------------------------------- el flujo como pasos */

function insert(db, flowId, { position, stage, app = null, name, goal, owner, sources = [], criteria = [], depends = [], output = '' }, now) {
  const id = randomUUID();
  db.prepare(`INSERT INTO work_flow_steps (id, flow_id, position, name, goal, owner, sources, output, criteria, depends_on, created_at, updated_at, stage, app)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, flowId, position, clip(name, 140), clip(goal, 600), owner, JSON.stringify(sources), clip(output, 400), JSON.stringify(criteria), JSON.stringify(depends), now, now, stage, app);
  return id;
}

/** Los pasos de las etapas 3 a 6 para unas miniaplicaciones (los de antes que ya tienen tarea se quedan). */
function buildAppSteps(db, flowId, apps, { now }) {
  const steps = db.prepare('SELECT * FROM work_flow_steps WHERE flow_id = ? ORDER BY position').all(flowId);
  const s2 = steps.find((s) => s.stage === 2);
  // Lo que aún no ha empezado se rehace; lo empezado de una miniapp que sale del alcance también se queda (es historia).
  db.prepare('DELETE FROM work_flow_steps WHERE flow_id = ? AND stage >= 3 AND ticket_id IS NULL').run(flowId);
  const kept = db.prepare('SELECT * FROM work_flow_steps WHERE flow_id = ? AND stage >= 3').all(flowId);
  let pos = 2;
  const reviews = [];
  for (const app of apps) {
    const label = appLabel(app);
    const owner = specialistFor(db, app);
    const has = (stage) => kept.find((s) => s.stage === stage && s.app === app);
    const s3 = has(3)?.id ?? insert(db, flowId, { position: ++pos, stage: 3, app, name: `Etapa 3 · Proyecto de diseño · ${label}`, goal: `Crear o reutilizar el proyecto de ${label} en el hub, enlazado al cliente.`, owner, sources: [`hub:${app}_listar_proyectos`, `hub:${app}_crear_proyecto`, `hub:${app}_asignar_cliente`], criteria: [`hub_proyecto:${app}`], depends: s2 ? [s2.id] : [], output: `El proyecto de ${label} en el hub, con su id.` }, now);
    const s4 = has(4)?.id ?? insert(db, flowId, { position: ++pos, stage: 4, app, name: `Etapa 4 · Rellenar ${label}`, goal: `Escribir las secciones del diseño de ${label} con datos reales de la CMDB, BookStack y el hub.`, owner, sources: ['cmdb:customer_overview', 'cmdb:search_cis', 'cmdb:servers', 'cmdb:server_roles', 'cmdb:cloud_services', 'bookstack', `hub:${app}_set_*`], criteria: [`hub_set:${app}`], depends: [s3], output: `Las secciones de ${label} escritas en el hub; lo que falta, pedido como mejora.` }, now);
    const s5 = has(5)?.id ?? insert(db, flowId, { position: ++pos, stage: 5, app, name: `Etapa 5 · Revisión ${label}`, goal: `Leer los huecos y el resumen del diseño de ${label}; arreglar, justificar o dejar «pendiente de dato».`, owner: reviewer(db), sources: [`hub:${app}_huecos`, `hub:${app}_resumen_diseno`], criteria: [`hub:${app}_huecos`, `hub:${app}_resumen_diseno`], depends: [s4], output: `Huecos de ${label} revisados y el resumen leído.` }, now);
    reviews.push(s5);
  }
  const plan = kept.find((s) => s.stage === 6);
  if (plan) db.prepare('UPDATE work_flow_steps SET depends_on = ?, position = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(reviews), ++pos, now, plan.id);
  else insert(db, flowId, { position: ++pos, stage: 6, name: 'Etapa 6 · Plan en Gestión', goal: 'Del diseño (fases, olas, tareas) al plan en Gestión: UNA propuesta que confirma la persona.', owner: lead(db), sources: ['gestion:empezar_aqui', 'gestion:listar_organizaciones', 'gestion:listar_asignables'], criteria: ['plan_gestion'], depends: reviews, output: 'El plan (proyecto, fases y tareas) propuesto para confirmar.' }, now);
  // Posiciones seguidas (las que se quedaron, al final de su miniapp).
  const all = db.prepare('SELECT id FROM work_flow_steps WHERE flow_id = ? ORDER BY stage, position, created_at').all(flowId);
  all.forEach((s, i) => db.prepare('UPDATE work_flow_steps SET position = ? WHERE id = ?').run(i + 1, s.id));
}

/** Lo que ya se sabe del proyecto (hallazgos, decisiones y resúmenes de las tareas anteriores), para la etapa 1. */
function priorFindings(db, workId) {
  const notes = db.prepare("SELECT title, body FROM work_notes WHERE work_id = ? AND kind NOT IN ('acuse', 'coordinacion', 'enlace') ORDER BY importance DESC, created_at DESC LIMIT 12").all(workId);
  return notes.map((n) => `- ${clip(n.title || n.body, 160)}`).join('\n');
}

/**
 * Pone un proyecto de trabajo en el flujo de entrega (o lo relanza): las etapas como pasos del flujo, el alcance propuesto
 * por palabras y la etapa 1 en la cola. Las tareas que ya había quedan como historia. Devuelve { tickets, pipeline }.
 */
export function startDelivery(db, worker, workId, { by = 'system', now = Date.now(), relaunch = false } = {}) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  if (!w) throw new WorkError('Proyecto no encontrado', 404);
  const apps = guessApps(`${w.name} ${w.goal}`);
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO work_pipelines (work_id, apps, status, started_by, relaunched_at, created_at, updated_at) VALUES (?, ?, 'en_curso', ?, ?, ?, ?)
      ON CONFLICT (work_id) DO UPDATE SET apps = excluded.apps, scope_at = NULL, scope_by = NULL, status = 'en_curso', relaunched_at = excluded.relaunched_at, updated_at = excluded.updated_at`)
      .run(workId, JSON.stringify(apps), by, relaunch ? now : null, now, now);
    let f = db.prepare('SELECT * FROM work_flows WHERE work_id = ?').get(workId);
    if (!f) {
      const id = randomUUID();
      db.prepare('INSERT INTO work_flows (id, work_id, template_id, name, created_by, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, workId, DELIVERY_TEMPLATE, 'Flujo de entrega', by, now, now, by);
      f = db.prepare('SELECT * FROM work_flows WHERE id = ?').get(id);
    }
    // Los pasos de antes (otro flujo o una entrega anterior) se quitan; sus tareas quedan en el proyecto como historia.
    db.prepare('DELETE FROM work_flow_steps WHERE flow_id = ?').run(f.id);
    db.prepare('UPDATE work_flows SET template_id = ?, name = ?, confirmed_at = ?, launched_at = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(DELIVERY_TEMPLATE, 'Flujo de entrega', now, now, now, by, f.id);
    const findings = priorFindings(db, workId);
    const s1 = insert(db, f.id, { position: 1, stage: 1, name: 'Etapa 1 · Alcance', goal: `Decidir qué miniaplicaciones del hub aplican al objetivo${findings ? ', partiendo de lo que ya se sabe' : ''}.`, owner: lead(db), sources: ['cmdb:customer_overview', 'bookstack', 'hub:estado_canales'], criteria: ['alcance'], output: 'Las miniaplicaciones del hub que entran y por qué (bloque «alcance»).' }, now);
    insert(db, f.id, { position: 2, stage: 2, name: 'Etapa 2 · Cliente en el hub', goal: 'Encontrar o crear el cliente en el hub, enlazado con su organización de Gestión.', owner: lead(db), sources: ['hub:listar_clientes', 'hub:cargar_organizaciones_gestion', 'hub:<miniapp>_crear_cliente', 'hub:vincular_cliente'], criteria: ['hub_cliente'], depends: [s1], output: 'El id del cliente en el hub.' }, now);
    buildAppSteps(db, f.id, apps, { now });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  addWorkNote(db, {
    workId, kind: 'coordinacion', title: relaunch ? 'Relanzado con el flujo de entrega' : 'Flujo de entrega',
    body: `${relaunch ? 'Las tareas anteriores quedan como historia y sus hallazgos entran en la etapa 1. ' : ''}Etapas: alcance, cliente en el hub, proyecto y diseño por miniaplicación (${apps.map(appLabel).join(', ')}), revisión y plan en Gestión (lo confirmas tú).`,
    key: `delivery:${relaunch ? 'relaunch' : 'start'}:${now}`, at: now,
  });
  const ids = readySteps(db, workId, { now });
  // Solo se encola lo que puede arrancar (agente disponible, auditoría inicial…); lo demás espera en «Por hacer» con su motivo.
  const started = startTickets(db, worker, ids);
  logEvent(db, { actor: by, type: relaunch ? 'work_delivery_relaunched' : 'work_delivery_started', entity_type: 'work', entity_id: workId, project_id: w.project_id, detail: { apps, tickets: ids, waiting: started.waiting } });
  return { tickets: ids, started: started.started, waiting: started.waiting, pipeline: pipelineView(db, workId) };
}

/* ---------------------------------------------------------------- lo que dicen los agentes */

/** Un bloque ```nombre con un objeto JSON (o el primero de un array). */
export function parseObjectBlock(output, name) {
  const m = new RegExp('```' + name + '[ \\t]*\\r?\\n([\\s\\S]*?)```', 'i').exec(String(output ?? ''));
  if (!m) return null;
  try { const v = JSON.parse(m[1]); return Array.isArray(v) ? (v[0] && typeof v[0] === 'object' ? v[0] : null) : v && typeof v === 'object' ? v : null; } catch { return null; }
}

const stepOfTicket = (db, ticketId) => db.prepare('SELECT s.*, f.work_id FROM work_flow_steps s JOIN work_flows f ON f.id = s.flow_id WHERE s.ticket_id = ?').get(ticketId) ?? null;
/** ¿Es esta tarea una etapa del flujo de entrega? (sus escrituras de diseño del hub van sin aprobación). */
export const isDeliveryStep = (db, ticketId) => { try { return stepOfTicket(db, ticketId)?.stage != null; } catch { return false; } };
const hasPipeline = (db, workId) => !!(workId && db.prepare('SELECT 1 AS x FROM work_pipelines WHERE work_id = ?').get(workId));

/**
 * Después de cada ejecución de una tarea del flujo de entrega: el alcance (```alcance), lo que se sabe del hub (```entrega) y el
 * plan en Gestión (```plan_gestion). Nunca lanza. Devuelve lo que ha guardado.
 */
export function ingestDeliveryBlocks(db, { ticketId, agentId, output, now = Date.now() }) {
  const out = {};
  try {
    const workId = workOfTicket(db, ticketId);
    if (!hasPipeline(db, workId)) return out;
    const step = stepOfTicket(db, ticketId);
    const p = db.prepare('SELECT * FROM work_pipelines WHERE work_id = ?').get(workId);
    const scope = parseObjectBlock(output, 'alcance');
    if (scope && (step?.stage === 1 || agentId === 'it-manager')) {
      const apps = cleanApps(scope.miniapps ?? scope.apps ?? scope.miniaplicaciones);
      if (apps.length) {
        const why = scope.por_que && typeof scope.por_que === 'object' ? Object.entries(scope.por_que).filter(([k]) => apps.includes(k)).map(([k, v]) => `${appLabel(k)}: ${clip(v, 160)}`).join(' · ') : clip(scope.por_que, 600);
        db.prepare('UPDATE work_pipelines SET apps = ?, scope_at = ?, scope_by = ?, scope_note = ?, updated_at = ? WHERE work_id = ?').run(JSON.stringify(apps), now, agentId, clip(why, 1500), now, workId);
        const f = db.prepare('SELECT id FROM work_flows WHERE work_id = ?').get(workId);
        if (f && JSON.stringify(apps) !== p.apps) buildAppSteps(db, f.id, apps, { now });
        addWorkNote(db, { workId, ticketId, agentId, kind: 'decision', title: `Alcance: ${apps.map(appLabel).join(', ')}`, body: why || 'Decidido por el IT Manager.', key: `delivery:scope:${now}`, at: now });
        out.apps = apps;
      }
    }
    const info = parseObjectBlock(output, 'entrega');
    if (info) {
      const cur = db.prepare('SELECT * FROM work_pipelines WHERE work_id = ?').get(workId);
      const holes = findPlaceholders(info);
      if (!holes.length) {
        const projects = parse(cur.hub_projects, {});
        const gaps = parse(cur.gaps, {});
        const app = cleanApps([info.miniapp])[0] ?? step?.app ?? null;
        const client = clip(info.cliente_hub ?? info.cliente_id ?? '', 120);
        const proj = clip(info.proyecto_hub ?? info.proyecto_id ?? '', 120);
        if (app && proj) projects[app] = proj;
        if (app && Array.isArray(info.huecos_pendientes)) gaps[app] = info.huecos_pendientes.map((x) => clip(x, 200)).filter(Boolean).slice(0, 30);
        db.prepare('UPDATE work_pipelines SET hub_client = CASE WHEN ? != \'\' THEN ? ELSE hub_client END, hub_projects = ?, gaps = ?, updated_at = ? WHERE work_id = ?')
          .run(client, client, JSON.stringify(projects), JSON.stringify(gaps), now, workId);
        out.entrega = { client, app, project: proj };
      }
    }
    const plan = parseObjectBlock(output, 'plan_gestion');
    if (plan) out.plan = proposeGestionPlan(db, { workId, ticketId, agentId, plan, now });
  } catch { /* un bloque raro no rompe la ejecución */ }
  return out;
}

/* ---------------------------------------------------------------- el plan en Gestión: UNA propuesta */

/** El conector de Gestión activo que ve este proyecto, con sus herramientas. */
export function gestionConnector(db, projectId) {
  const avail = new Set(availableConnectors(db, projectId ?? 'general').map((c) => c.id));
  const c = listMcp(db).find((x) => x.enabled && isGestionConnector(x) && avail.has(x.id));
  return c ? { connector: c, tools: toolsOf(db, c.id) } : null;
}

const PLAN_TOOLS = { proyecto: 'crear_proyecto', fase: 'crear_fase', tarea: 'crear_tarea', asignar: 'asignar_tarea_a_fase' };
const MAX_PHASES = 15;
const MAX_TASKS = 80;

/** Valida el plan de un agente. Devuelve { plan: { proyecto, fases: [{ nombre, tareas: [] }] } } o { error }. */
export function validatePlan(plan, tools) {
  if (!plan || typeof plan !== 'object') return { error: 'El plan no es un objeto JSON' };
  const proyecto = plan.proyecto && typeof plan.proyecto === 'object' && !Array.isArray(plan.proyecto) ? plan.proyecto : null;
  if (!proyecto) return { error: 'Falta «proyecto» (los argumentos de crear_proyecto)' };
  const fases = (Array.isArray(plan.fases) ? plan.fases : []).slice(0, MAX_PHASES).map((f) => ({
    nombre: clip(f?.nombre ?? f?.name, 120),
    tareas: (Array.isArray(f?.tareas) ? f.tareas : []).filter((t) => t && typeof t === 'object' && !Array.isArray(t)).map(({ project_id, ...t }) => t),
  })).filter((f) => f.nombre);
  if (!fases.length) return { error: 'Falta al menos una fase con nombre' };
  const total = fases.reduce((n, f) => n + f.tareas.length, 0);
  if (!total) return { error: 'El plan no tiene tareas' };
  if (total > MAX_TASKS) return { error: `Demasiadas tareas (${total}; máximo ${MAX_TASKS})` };
  const holes = findPlaceholders({ proyecto, fases });
  if (holes.length) return { error: `marcadores sin resolver (${holes.join(', ')})`, holes };
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const k of Object.values(PLAN_TOOLS)) if (!byName.has(k)) return { error: `El conector de Gestión no tiene «${k}»` };
  const bad = checkArgs(byName.get(PLAN_TOOLS.proyecto).input_schema, proyecto);
  if (bad) return { error: `crear_proyecto: ${bad}` };
  for (const f of fases) for (const t of f.tareas) {
    const b = checkArgs(byName.get(PLAN_TOOLS.tarea).input_schema, { ...t, project_id: 1 });
    if (b) return { error: `crear_tarea «${clip(t.subject ?? t.nombre ?? '', 60)}»: ${b}` };
  }
  return { plan: { proyecto, fases } };
}

/** Guarda el plan como UNA propuesta (la anterior sin decidir se sustituye). Nada se escribe en Gestión. */
export function proposeGestionPlan(db, { workId, ticketId = null, agentId = null, plan, now = Date.now() }) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  const g = gestionConnector(db, w?.project_id);
  const tell = (body) => { if (ticketId) comment(db, ticketId, 'Teamit', body, now + 1); };
  if (!g) { tell('No hay un conector de Gestión activo en este proyecto: el plan no se ha guardado. Pide que lo activen en Integraciones.'); return { error: 'sin_gestion' }; }
  const v = validatePlan(plan, g.tools);
  if (v.error) {
    tell(v.holes ? getPrompt(db, 'tickets.cambios.marcadores', { cambio: 'plan en Gestión', marcadores: v.holes.join(', ') }) : `El plan en Gestión no se ha guardado: ${v.error}. Corrígelo y vuelve a proponerlo entero.`);
    logEvent(db, { actor: agentId ? `agent:${agentId}` : 'system', type: 'gestion_plan_rejected', entity_type: 'work', entity_id: workId, project_id: w?.project_id ?? null, detail: { error: v.error } });
    return { error: v.error };
  }
  db.prepare("UPDATE work_gestion_plans SET status = 'descartado', decided_at = ?, decided_by = 'sustituido' WHERE work_id = ? AND status = 'propuesto'").run(now, workId);
  const id = randomUUID();
  db.prepare('INSERT INTO work_gestion_plans (id, work_id, ticket_id, agent_id, connector_id, plan, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, workId, ticketId, agentId, g.connector.id, JSON.stringify(v.plan), now);
  const n = v.plan.fases.reduce((k, f) => k + f.tareas.length, 0);
  db.prepare("UPDATE work_pipelines SET status = 'esperando', updated_at = ? WHERE work_id = ?").run(now, workId);
  addWorkNote(db, { workId, ticketId, agentId, kind: 'coordinacion', title: 'Plan en Gestión: espera tu confirmación', body: `1 proyecto, ${v.plan.fases.length} fases y ${n} tareas. Revísalo en el proyecto y confírmalo con un clic: hasta entonces no se escribe nada en Gestión.`, key: `delivery:plan:${id}`, at: now });
  logEvent(db, { actor: agentId ? `agent:${agentId}` : 'system', type: 'gestion_plan_proposed', entity_type: 'work', entity_id: workId, project_id: w.project_id, detail: { plan: id, phases: v.plan.fases.length, tasks: n } });
  return { id, phases: v.plan.fases.length, tasks: n };
}

/** Cada cambio del plan, tal cual se haría (para enseñarlo entero antes del clic). */
export function planChanges(plan) {
  const out = [{ tool: PLAN_TOOLS.proyecto, title: `Crear el proyecto «${clip(plan.proyecto.subject ?? plan.proyecto.nombre ?? '', 120)}»${plan.proyecto.organization ? ` para ${plan.proyecto.organization}` : ''}`, arguments: plan.proyecto }];
  for (const f of plan.fases) {
    out.push({ tool: PLAN_TOOLS.fase, title: `Fase «${f.nombre}»`, arguments: { name: f.nombre } });
    for (const t of f.tareas) out.push({ tool: PLAN_TOOLS.tarea, title: `Tarea «${clip(t.subject ?? t.nombre ?? '', 120)}» en «${f.nombre}»${t.assignee_id ? ` · técnico ${t.assignee_id}` : ''}${t.start_date ? ` · ${t.start_date}` : ''}`, arguments: t });
  }
  return out;
}

const ID_KEYS = ['id', 'project_id', 'task_id', 'section_id', 'ticket_id'];
/** El id que devuelve Gestión al crear algo (en JSON o en el texto). */
export function extractId(text, prefer = []) {
  const s = String(text ?? '');
  try {
    const o = JSON.parse(s);
    const look = (v, d = 0) => {
      if (!v || typeof v !== 'object' || d > 3) return null;
      for (const k of [...prefer, ...ID_KEYS]) if (v[k] != null && /^\d+$/.test(String(v[k]))) return Number(v[k]);
      for (const x of Object.values(v)) { const r = look(x, d + 1); if (r != null) return r; }
      return null;
    };
    const r = look(o);
    if (r != null) return r;
  } catch { /* texto */ }
  const m = /\b(?:id|#)\s*[:=]?\s*(\d{1,12})\b/i.exec(s);
  return m ? Number(m[1]) : null;
}

/**
 * La persona confirma el plan: Teamit lo crea en Gestión con su cuenta, en orden (proyecto, fases, tareas y cada tarea en su
 * fase). Solo una persona (administrador o quien pidió el proyecto). Si algo falla, se para y se dice qué se hizo.
 */
export async function applyGestionPlan(db, vault, workId, planId, user, { now = Date.now() } = {}) {
  if (!isPersonUser(user)) throw new WorkError('En Gestión solo se escribe con la confirmación de una persona', 403);
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  if (!w) throw new WorkError('Proyecto no encontrado', 404);
  const row = db.prepare('SELECT * FROM work_gestion_plans WHERE id = ? AND work_id = ?').get(planId, workId);
  if (!row) throw new WorkError('Plan no encontrado', 404);
  if (row.status !== 'propuesto') throw new WorkError('Este plan ya se confirmó o se descartó', 409);
  const conn = db.prepare('SELECT * FROM connectors WHERE id = ?').get(row.connector_id);
  if (!conn || !isGestionConnector(conn)) throw new WorkError('El conector de Gestión ya no está disponible', 409);
  const plan = parse(row.plan, null);
  const holes = findPlaceholders(plan);
  if (holes.length) throw new WorkError(`El plan lleva marcadores sin resolver (${holes.join(', ')})`, 422);
  for (const t of Object.values(PLAN_TOOLS)) {
    try { assertCallable(db, conn, t, 'approved'); assertGestionConfirmed(conn, t, user); } catch (err) { throw new WorkError(err.message, err.status ?? 409); }
  }
  const claim = db.prepare("UPDATE work_gestion_plans SET status = 'aplicando', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'propuesto'").run(user.username, now, planId);
  if (Number(claim.changes) !== 1) throw new WorkError('Este plan ya se está creando', 409);
  const pool = createMcpPool({ db, vault, projectId: w.project_id, mode: 'act' });
  const results = [];
  let error = '';
  const call = async (tool, args, prefer) => {
    const r = await pool.call(conn, tool, args);
    if (r.isError) throw new Error(`${tool}: ${clip(r.text, 300)}`);
    const id = extractId(r.text, prefer);
    results.push({ tool, ok: true, id, title: clip(args.subject ?? args.name ?? '', 120) });
    logEvent(db, { actor: `user:${user.username}`, type: 'mcp_action_applied', entity_type: 'connector', entity_id: conn.id, project_id: w.project_id, detail: { tool, status: 'applied', source: 'gestion_plan', plan: planId, arguments: Object.keys(args) } });
    return id;
  };
  try {
    const projectId = await call(PLAN_TOOLS.proyecto, plan.proyecto, ['project_id']);
    if (projectId == null) throw new Error('Gestión no devolvió el id del proyecto creado');
    for (const f of plan.fases) {
      const sectionId = await call(PLAN_TOOLS.fase, { project_id: projectId, name: f.nombre }, ['section_id']);
      for (const t of f.tareas) {
        const taskId = await call(PLAN_TOOLS.tarea, { ...t, project_id: projectId }, ['task_id']);
        if (taskId != null && sectionId != null) await call(PLAN_TOOLS.asignar, { task_id: taskId, section_id: sectionId }, []);
      }
    }
  } catch (err) {
    error = clip(err.message, 500);
  } finally {
    await pool.closeAll();
  }
  const status = error ? 'fallido' : 'aplicado';
  db.prepare('UPDATE work_gestion_plans SET status = ?, result = ?, error = ?, decided_at = ? WHERE id = ?').run(status, JSON.stringify(results), error, Date.now(), planId);
  addWorkNote(db, { workId, kind: 'coordinacion', title: error ? 'El plan en Gestión no se pudo terminar' : 'Plan creado en Gestión', body: error ? `${results.length} cambios hechos antes del error: ${error}` : `${user.username} lo confirmó: ${results.length} cambios hechos en Gestión.`, key: `delivery:plan:${planId}:${status}` });
  logEvent(db, { actor: `user:${user.username}`, type: error ? 'gestion_plan_failed' : 'gestion_plan_applied', entity_type: 'work', entity_id: workId, project_id: w.project_id, detail: { plan: planId, done: results.length, error } });
  refreshPipelineStatus(db, workId);
  return { status, results, error, pipeline: pipelineView(db, workId) };
}

export function discardGestionPlan(db, workId, planId, user, { now = Date.now() } = {}) {
  const r = db.prepare("UPDATE work_gestion_plans SET status = 'descartado', decided_by = ?, decided_at = ? WHERE id = ? AND work_id = ? AND status = 'propuesto'").run(user.username, now, planId, workId);
  if (Number(r.changes) !== 1) throw new WorkError('Este plan ya se confirmó o se descartó', 409);
  db.prepare("UPDATE work_pipelines SET status = 'en_curso', updated_at = ? WHERE work_id = ?").run(now, workId);
  logEvent(db, { actor: `user:${user.username}`, type: 'gestion_plan_discarded', entity_type: 'work', entity_id: workId, detail: { plan: planId } });
  return pipelineView(db, workId);
}

/* ---------------------------------------------------------------- avanzar: la etapa siguiente, sola */

/** Los pasos del flujo de entrega con su comprobación (de la misma evidencia que el resto del proyecto). */
function checkedSteps(db, workId) {
  const d = workDetail(db, workId);
  const checks = new Map((d.evidence?.steps ?? []).map((s) => [s.id, s]));
  const tasks = new Map(d.tasks.map((t) => [t.id, t]));
  const flow = flowOf(db, workId);
  return { d, steps: (flow?.steps ?? []).filter((s) => s.stage != null).map((s) => ({ ...s, ...(checks.get(s.id) ?? { verified: false, checks: [] }), task: s.ticket_id ? tasks.get(s.ticket_id) ?? null : null })) };
}

/** El estado del flujo: hecho (todo con evidencia y el plan creado), esperando (el plan espera el clic) o en curso. */
export function refreshPipelineStatus(db, workId, { now = Date.now() } = {}) {
  const f = pipelineFacts(db, workId);
  if (!f) return null;
  const { steps } = checkedSteps(db, workId);
  const allOk = steps.length > 0 && steps.every((s) => s.verified);
  const status = allOk && f.plan === 'aplicado' ? 'hecho' : f.plan === 'propuesto' ? 'esperando' : 'en_curso';
  if (status !== f.status) {
    db.prepare('UPDATE work_pipelines SET status = ?, updated_at = ? WHERE work_id = ?').run(status, now, workId);
    if (status === 'hecho') addWorkNote(db, { workId, kind: 'coordinacion', title: 'Entregado', body: 'Los diseños están escritos en el hub y el plan está creado en Gestión.', key: `delivery:done:${workId}`, at: now });
  }
  return status;
}

/**
 * Después de cada tarea de un proyecto con flujo de entrega: cierra con evidencia lo que la tiene, relanza (con tope) lo que
 * se cerró sin ella y crea las tareas de las etapas que ya están listas. Devuelve los ids de tarea a encolar.
 */
export function advanceDelivery(db, workId, { now = Date.now(), justRan = null } = {}) {
  if (!hasPipeline(db, workId)) return null;
  const out = [];
  const { steps } = checkedSteps(db, workId);
  for (const s of steps) {
    const t = s.task;
    if (!t) continue;
    if (s.verified && t.status !== 'done') {
      db.prepare("UPDATE tickets SET status = 'done', updated_at = ? WHERE id = ? AND status IN ('review', 'todo', 'in_progress')").run(now, t.id);
      comment(db, t.id, 'Teamit', `Etapa cumplida con evidencia: ${s.checks.filter((c) => c.ok).map((c) => c.why).join('; ')}.`, now);
      continue;
    }
    // La que acaba de terminar aún figura «en marcha» (su trabajo se cierra al volver): esa sí se mira.
    if (s.verified || (t.id !== justRan && (t.running || t.queued)) || !['review', 'done'].includes(t.status)) continue;
    const missing = s.checks.filter((c) => !c.ok).map((c) => c.why).join('; ') || 'sin evidencia';
    if ((s.tries ?? 0) < MAX_TRIES) {
      db.prepare('UPDATE work_flow_steps SET tries = tries + 1, updated_at = ? WHERE id = ?').run(now, s.id);
      db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ?").run(now, t.id);
      comment(db, t.id, 'Teamit', `Esta etapa no está hecha: falta ${missing}. Un análisis sin escribir lo que pide la etapa no la cierra. Sigue con las herramientas del hub (o pide como mejora el dato que falte) y termina la etapa.`, now);
      out.push(t.id);
    } else if (t.status !== 'blocked') {
      db.prepare("UPDATE tickets SET status = 'blocked', updated_at = ? WHERE id = ?").run(now, t.id);
      addWorkNote(db, { workId, ticketId: t.id, kind: 'coordinacion', level: 'medio', title: `${s.name}: necesita tu ayuda`, body: `Se ha intentado ${MAX_TRIES + 1} veces y sigue faltando: ${missing}. Mira la conversación de la tarea o relánzala.`, key: `delivery:stuck:${s.id}`, at: now });
    }
  }
  out.push(...readySteps(db, workId, { now }));
  refreshPipelineStatus(db, workId, { now });
  return [...new Set(out)];
}
setAfterStepHook((db, workId, ticketId) => advanceDelivery(db, workId, { justRan: ticketId }));
setDeliveryHook((db, workId, detail) => {
  const view = pipelineView(db, workId, { detail });
  return view ? { ...deliveryState(db, workId, view), view } : null;
});

/* ---------------------------------------------------------------- lo que ve la persona y lo que lee cada agente */

const VERB = { 1: () => 'Decidiendo el alcance', 2: () => 'Cliente en el hub', 3: (l) => `Creando el proyecto de ${l}`, 4: (l) => `Rellenando ${l}`, 5: (l) => `Revisando ${l}`, 6: () => 'Preparando el plan en Gestión' };

/** El flujo de entrega para la pantalla: etapa actual («Etapa 3/7 · Rellenando Intune (Especialista Intune)»), etapas y evidencia. */
export function pipelineView(db, workId, { detail = null } = {}) {
  const p = db.prepare('SELECT * FROM work_pipelines WHERE work_id = ?').get(workId);
  if (!p) return null;
  const { steps } = detail ? { steps: checkedFrom(db, workId, detail) } : checkedSteps(db, workId);
  const name = (id) => (id === 'persona' ? 'Tú' : db.prepare('SELECT name FROM agents WHERE id = ?').get(id)?.name ?? id);
  const planRow = db.prepare("SELECT * FROM work_gestion_plans WHERE work_id = ? AND status != 'descartado' ORDER BY created_at DESC LIMIT 1").get(workId);
  const plan = planRow ? { id: planRow.id, status: planRow.status, created_at: planRow.created_at, decided_by: planRow.decided_by, decided_at: planRow.decided_at, error: planRow.error, results: parse(planRow.result, []), changes: planChanges(parse(planRow.plan, { proyecto: {}, fases: [] })) } : null;
  const stages = STAGES.map((st) => {
    const items = steps.filter((s) => s.stage === st.n).map((s) => ({
      id: s.id, name: s.name, app: s.app, app_label: s.app ? appLabel(s.app) : null, owner: s.owner, owner_name: name(s.owner), verified: !!s.verified,
      checks: s.checks, ticket: s.task ? { id: s.task.id, status: s.task.status, running: !!s.task.running, queued: !!s.task.queued } : null, tries: s.tries ?? 0,
    }));
    let state;
    if (st.n === 7) state = p.status === 'hecho' ? 'hecho' : 'pendiente';
    else if (!items.length) state = 'pendiente';
    else if (items.every((i) => i.verified)) state = st.n === 6 && plan?.status === 'propuesto' ? 'esperando' : 'hecho';
    else if (items.some((i) => i.ticket?.status === 'blocked')) state = 'bloqueada';
    else if (items.some((i) => i.ticket)) state = 'en_curso';
    else state = 'pendiente';
    return { ...st, state, items };
  });
  const firstOpen = stages.find((s) => s.n < 7 && s.state !== 'hecho' && !(s.n === 6 && s.state === 'esperando'));
  let stage, label;
  if (p.status === 'hecho') { stage = 7; label = 'Etapa 7/7 · Hecho: diseño en el hub y plan en Gestión'; }
  else if (!firstOpen && plan?.status === 'propuesto') { stage = 6; label = 'Etapa 6/7 · Esperando tu confirmación del plan en Gestión'; }
  else if (!firstOpen) { stage = 7; label = plan?.status === 'fallido' ? 'Etapa 6/7 · El plan en Gestión no se pudo crear' : 'Etapa 7/7 · Falta crear el plan en Gestión'; }
  else {
    stage = firstOpen.n;
    const cur = firstOpen.items.find((i) => i.ticket?.running) ?? firstOpen.items.find((i) => i.ticket && !i.verified) ?? firstOpen.items.find((i) => !i.verified) ?? firstOpen.items[0];
    const verb = VERB[stage]?.(cur?.app_label ?? '') ?? firstOpen.label;
    label = `Etapa ${stage}/7 · ${verb}${cur?.owner_name ? ` (${cur.owner_name})` : ''}${firstOpen.state === 'bloqueada' ? ' · necesita tu ayuda' : ''}`;
  }
  let gaps = [];
  try {
    // Las de sus tareas y las de las consultas que colgaban de ellas (las consultas no llevan work_id).
    gaps = db.prepare(`SELECT DISTINCT r.id, r.missing, r.status, r.channel, r.blocking FROM tool_requests r JOIN tool_request_sightings s ON s.request_id = r.id
      WHERE s.ticket_id IN (SELECT id FROM tickets WHERE work_id = ? UNION SELECT c.id FROM tickets c JOIN tickets p ON p.id = c.parent_id WHERE p.work_id = ?) ORDER BY r.last_at DESC LIMIT 20`)
      .all(workId, workId);
  } catch { gaps = []; }
  return {
    status: p.status, stage, total: 7, label, apps: parse(p.apps, []).map((a) => ({ id: a, label: appLabel(a) })), scope_decided: !!p.scope_at, scope_note: p.scope_note,
    hub: { client: p.hub_client, projects: parse(p.hub_projects, {}) }, pending_data: parse(p.gaps, {}), gaps, plan, stages, relaunched_at: p.relaunched_at,
    // Desde cuándo cuenta el flujo: lo de antes (tareas de un intento anterior) es historia, no «sin evidencia».
    since: p.relaunched_at ?? p.created_at,
  };
}

/** Los pasos comprobados a partir de un detalle ya calculado (para no recalcularlo). */
function checkedFrom(db, workId, d) {
  const checks = new Map((d.evidence?.steps ?? []).map((s) => [s.id, s]));
  const tasks = new Map(d.tasks.map((t) => [t.id, t]));
  return (flowOf(db, workId)?.steps ?? []).filter((s) => s.stage != null).map((s) => ({ ...s, ...(checks.get(s.id) ?? { verified: false, checks: [] }), task: s.ticket_id ? tasks.get(s.ticket_id) ?? null : null }));
}

/** El estado del proyecto según su flujo de entrega (para la lista y la cabecera). null si no tiene. */
export function deliveryState(db, workId, view = null) {
  const v = view ?? pipelineView(db, workId);
  if (!v) return null;
  const blocked = v.stages.some((s) => s.state === 'bloqueada');
  const state = v.status === 'hecho' ? 'done' : v.status === 'esperando' || v.plan?.status === 'propuesto' ? 'waiting' : blocked ? 'blocked' : 'in_progress';
  const done = v.stages.filter((s) => s.n < 7 && s.state === 'hecho').length + (v.status === 'hecho' ? 1 : 0);
  return { state, label: v.label, progress: v.status === 'hecho' ? 100 : Math.min(95, Math.round((done / 7) * 100)) };
}

/** Para el prompt de una tarea del flujo de entrega: qué se espera de su etapa, con lo que ya se sabe del hub. */
export function deliveryPromptLines(db, ticketId) {
  let workId = null;
  try { workId = workOfTicket(db, ticketId); } catch { return []; }
  if (!hasPipeline(db, workId)) return [];
  const p = db.prepare('SELECT * FROM work_pipelines WHERE work_id = ?').get(workId);
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  const step = stepOfTicket(db, ticketId);
  const apps = parse(p.apps, []);
  const projects = parse(p.hub_projects, {});
  const hub = [p.hub_client ? `cliente ${p.hub_client}` : 'cliente aún sin localizar', ...Object.entries(projects).map(([a, id]) => `${appLabel(a)}: proyecto ${id}`)].join('; ');
  const lines = ['', getPrompt(db, 'entrega.contexto', { etapa: step ? `${step.stage}/7 · ${step.name.replace(/^Etapa \d · /, '')}` : 'no es una etapa del flujo', miniapps: apps.map(appLabel).join(', ') || 'por decidir', hub })];
  const cliente = w.client || w.name;
  if (step?.stage === 1) lines.push(getPrompt(db, 'entrega.alcance', { objetivo: w.goal || w.name, hallazgos: priorFindings(db, workId) || 'ninguno todavía' }));
  if (step?.stage === 2) lines.push(getPrompt(db, 'entrega.cliente', { cliente }));
  if (step?.stage === 3) lines.push(getPrompt(db, 'entrega.proyecto', { miniapp: step.app, cliente: p.hub_client || cliente }));
  if (step?.stage === 4) lines.push(getPrompt(db, 'entrega.rellenar', { miniapp: step.app, proyecto: projects[step.app] || 'el del cliente' }));
  if (step?.stage === 5) lines.push(getPrompt(db, 'entrega.revision', { miniapp: step.app }));
  if (step?.stage === 6) lines.push(getPrompt(db, 'entrega.plan', { cliente }));
  return [...lines, ''];
}

/* ---------------------------------------------------------------- al actualizar: relanzar lo que no entregó */

export const RELAUNCH_KEY = 'delivery_relaunch_v1';

/**
 * Una vez por instalación (app_settings «delivery_relaunch_v1»): los proyectos de estudio o diseño que se dieron por terminados
 * sin diseño en el hub (todas sus tareas cerradas, ningún diseño escrito) vuelven a «en curso» con el flujo de entrega, desde
 * la etapa 1 y con lo que ya encontraron como punto de partida. Se elige por lo que les pasa, no por su nombre.
 */
export function relaunchUndeliveredOnce(db, worker, { now = Date.now(), actor = 'system:actualizacion' } = {}) {
  try { if (db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(RELAUNCH_KEY)) return null; } catch { return null; }
  const done = [];
  for (const w of db.prepare('SELECT * FROM work_projects WHERE archived_at IS NULL').all()) {
    try {
      if (hasPipeline(db, w.id) || !isDesignRequest(`${w.name} ${w.goal}`)) continue;
      const d = workDetail(db, w.id);
      const open = d.tasks.filter((t) => !['done', 'review'].includes(t.status)).length;
      if (!d.tasks.length || open || d.evidence?.design?.written?.length) continue;
      const r = startDelivery(db, worker, w.id, { by: actor, now, relaunch: true });
      done.push({ id: w.id, name: w.name, tickets: r.tickets.length });
    } catch { /* uno raro no frena el resto */ }
  }
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING').run(RELAUNCH_KEY, JSON.stringify(done), now, actor);
  return done;
}
