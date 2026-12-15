// Evidencia de lo hecho en un proyecto de trabajo: qué consultaron y qué escribieron de verdad los agentes (las llamadas a
// herramientas que salieron bien, guardadas en runs.tool_calls, y los cambios aprobados y aplicados en connector_actions).
// Una tarea no está hecha porque alguien la mueva a «Hecha»: lo está cuando hay evidencia de que se hizo. En un estudio o
// diseño con el hub de diseño, el proyecto no está terminado sin un diseño escrito en el hub y sus huecos revisados.
// Todo se calcula de lo que ya hay: no llama a ningún modelo ni conector.
import { isDesignRequest } from './design_hub.js';
import { bareTool as bare } from './infra_sources.js';

const parse = (t, fb) => { try { return JSON.parse(t) ?? fb; } catch { return fb; } };
const HUB_CHANNEL = /^(intune|tenants|grupos|correo|ficheros|infra|cloud|backup|redes|mapas)_/;
const HUB_WRITE = /^(intune|tenants|grupos|correo|ficheros|infra|cloud|backup|redes|mapas)_(crear_proyecto|crear_cliente|nueva_version|set_[a-z_]+|importar_[a-z_]+|aplicar_[a-z_]+|asignar_cliente|enlace_info_cliente|generar_[a-z_]+|proponer_[a-z_]+)$|^vincular_cliente$/;
const HUB_GAPS = /^(intune|tenants|grupos|correo|ficheros|infra|cloud|backup|redes|mapas)_huecos$/;
const isHubName = (name) => /dise[ñn]ador|design|hub/i.test(String(name ?? ''));
const ID_KEYS = ['proyecto_id', 'project_id', 'id_proyecto', 'proyecto', 'id'];
const VERSION_KEYS = ['version', 'version_id', 'versión'];
const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null && o[k] !== '') return String(o[k]); return ''; };

// Flujo de entrega (src/work_pipeline.js): lo que cuenta como evidencia de cada etapa.
const HUB_CLIENT = /(^|_)(crear_cliente|asignar_cliente|info_cliente|enlace_info_cliente|set_info_cliente)$|^vincular_cliente$/;
/** Secciones distintas (set_*) que tiene que escribir el especialista para dar por rellenado el diseño de una miniapp. */
export const SET_MIN = 2;

/** Lo que el flujo de entrega sabe de un proyecto (alcance, cliente y proyectos del hub, plan en Gestión), o null. */
export function pipelineFacts(db, workId) {
  try {
    const p = db.prepare('SELECT * FROM work_pipelines WHERE work_id = ?').get(workId);
    if (!p) return null;
    const plan = db.prepare("SELECT status FROM work_gestion_plans WHERE work_id = ? AND status != 'descartado' ORDER BY created_at DESC LIMIT 1").get(workId);
    return { apps: parse(p.apps, []), scope_at: p.scope_at, hub_client: p.hub_client, hub_projects: parse(p.hub_projects, {}), plan: plan?.status ?? null, status: p.status };
  } catch { return null; }
}

/** Las llamadas que salieron bien de una ejecución, normalizadas. */
export function callsOfRun(run) {
  return (parse(run.tool_calls, []) || []).filter((c) => c && c.tool && (c.status === 'ok' || c.status == null)).map((c) => {
    const tool = bare(c.tool);
    const connector = c.connector_name ?? c.connector ?? '';
    const args = typeof c.arguments === 'string' ? parse(c.arguments, {}) : (c.arguments ?? {});
    const result = typeof c.preview === 'string' ? parse(c.preview, {}) : (c.preview ?? {});
    const hub = isHubName(connector) || HUB_CHANNEL.test(tool);
    return { ticket_id: run.ticket_id, run_id: run.id, agent_id: run.agent_id, at: run.finished_at ?? run.started_at ?? 0, connector, tool, write: !!c.write, hub, args, result };
  });
}

/**
 * La evidencia de un conjunto de tareas (con sus ejecuciones, como las da stateInputs en work.js) y de los cambios aplicados.
 * { calls, byTicket: Map(ticket_id → { reads, writes, tools:Set }), design: { written: [{tool, id, version, ticket_id}], gaps: bool, ids: [] } }
 */
export function evidenceOf(db, tickets) {
  const calls = [];
  for (const t of tickets) for (const r of t.runs ?? []) if (r.status === 'succeeded' || r.status === 'running' || r.status == null) calls.push(...callsOfRun(r));
  const ids = tickets.map((t) => t.id);
  let applied = [];
  if (ids.length) {
    try {
      applied = db.prepare(`SELECT a.source_id AS ticket_id, a.tool, a.arguments, a.result, c.name AS connector FROM connector_actions a LEFT JOIN connectors c ON c.id = a.connector_id
        WHERE a.source_type = 'ticket' AND a.status = 'applied' AND a.source_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    } catch { applied = []; }
  }
  for (const a of applied) {
    const tool = bare(a.tool);
    calls.push({ ticket_id: a.ticket_id, run_id: null, agent_id: null, at: 0, connector: a.connector ?? '', tool, write: true, hub: isHubName(a.connector) || HUB_CHANNEL.test(tool), args: parse(a.arguments, {}), result: parse(a.result, {}), applied: true });
  }
  const byTicket = new Map();
  for (const c of calls) {
    if (!byTicket.has(c.ticket_id)) byTicket.set(c.ticket_id, { reads: 0, writes: 0, tools: new Set() });
    const e = byTicket.get(c.ticket_id);
    e.tools.add(c.tool);
    if (c.write || (c.hub && HUB_WRITE.test(c.tool))) e.writes += 1; else e.reads += 1;
  }
  const written = calls.filter((c) => c.hub && HUB_WRITE.test(c.tool)).map((c) => ({ tool: c.tool, id: pick(c.args, ID_KEYS) || pick(c.result, ID_KEYS), version: pick(c.result, VERSION_KEYS) || pick(c.args, VERSION_KEYS), ticket_id: c.ticket_id, at: c.at }));
  const gaps = calls.some((c) => c.hub && HUB_GAPS.test(c.tool));
  return { calls, byTicket, design: { written, gaps, ids: [...new Set(written.map((w) => w.id).filter(Boolean))] } };
}

/** Las tareas descendientes de una (sus subtareas y consultas), para que la evidencia de una delegada cuente en su padre. */
function descendants(tickets, id) {
  const out = [];
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    for (const t of tickets) if (t.parent_id === cur) { out.push(t.id); stack.push(t.id); }
  }
  return out;
}

/**
 * ¿Está verificada esta tarea hecha? Una consulta entre agentes (responde con lo que sabe) lo está si está hecha. Las demás
 * necesitan al menos una herramienta usada con éxito (suya o de sus subtareas), un cambio aplicado, o que una persona la
 * diera por hecha sin evidencia diciendo por qué (evidence_override).
 */
export function ticketVerified(t, tickets, ev) {
  if (t.status !== 'done') return false;
  if (t.kind === 'consulta' || /^Consulta de /.test(t.title ?? '')) return true;
  if (t.evidence_override) return true;
  for (const id of [t.id, ...descendants(tickets, t.id)]) {
    const e = ev.byTicket.get(id);
    if (e && (e.reads + e.writes) > 0) return true;
  }
  return false;
}

/**
 * El entregable del proyecto: en un estudio o diseño, el diseño en el hub (escrito) y sus huecos revisados.
 * { needed, ok, missing: [texto], design: { ids, written, gaps } }
 */
export function deliverableOf(work, ev) {
  const needed = isDesignRequest(`${work?.name ?? ''} ${work?.goal ?? ''}`);
  if (!needed) return { needed: false, ok: true, missing: [], design: ev.design };
  const missing = [];
  if (!ev.design.written.length) missing.push('el diseño en el hub de diseño (crearlo o abrirlo y rellenarlo)');
  if (!ev.design.gaps) missing.push('revisar los huecos del diseño en el hub');
  return { needed, ok: !missing.length, missing, design: ev.design };
}

/**
 * Un criterio de hecho de un paso del flujo, contra la evidencia: «cmdb:search_cis» o «hub:intune_huecos» (esa herramienta
 * se usó con éxito en el proyecto), «diseno_hub» (hay un diseño escrito en el hub), «huecos» (se revisaron sus huecos),
 * «tarea» (la tarea del paso está hecha y verificada) y «persona» (la persona lo dio por bueno en el flujo).
 * Devuelve { ok, why }.
 */
export function criterionMet(c, { ev, step, ticketOk }) {
  const s = String(c ?? '').trim();
  if (!s) return { ok: true, why: '' };
  if (s === 'persona') return { ok: !!step.confirmed, why: step.confirmed ? 'Lo diste por bueno' : 'Falta que lo des por bueno' };
  if (s === 'tarea') return { ok: !!ticketOk, why: ticketOk ? 'Tarea hecha con evidencia' : 'La tarea no está hecha con evidencia' };
  if (s === 'diseno_hub') return { ok: ev.design.written.length > 0, why: ev.design.written.length ? `Diseño en el hub${ev.design.ids[0] ? ` (${ev.design.ids[0]})` : ''}` : 'Falta el diseño en el hub' };
  if (s === 'huecos') return { ok: ev.design.gaps, why: ev.design.gaps ? 'Huecos revisados' : 'Faltan los huecos del diseño' };
  // Flujo de entrega: alcance decidido, cliente en el hub, proyecto por miniapp, secciones escritas y plan en Gestión.
  const p = ev.pipeline ?? null;
  if (s === 'alcance') {
    const ok = !!(p?.scope_at && p.apps?.length);
    return { ok, why: ok ? `Alcance: ${p.apps.join(', ')}` : 'Falta decidir qué miniaplicaciones aplican (bloque «alcance»)' };
  }
  if (s === 'hub_cliente') {
    const hit = ev.calls.find((c) => c.hub && HUB_CLIENT.test(c.tool));
    const ok = !!hit || !!p?.hub_client;
    return { ok, why: hit ? `Cliente en el hub (${hit.tool})` : p?.hub_client ? `Cliente en el hub: ${p.hub_client}` : 'Falta encontrar o crear el cliente en el hub' };
  }
  if (s.startsWith('hub_proyecto:')) {
    const app = s.slice(13);
    const hit = ev.calls.find((c) => [`${app}_crear_proyecto`, `${app}_leer_proyecto`, `${app}_asignar_cliente`].includes(c.tool));
    const ok = !!hit || !!p?.hub_projects?.[app];
    return { ok, why: hit ? `Proyecto de ${app} en el hub (${hit.tool})` : ok ? `Proyecto de ${app}: ${p.hub_projects[app]}` : `Falta el proyecto de ${app} en el hub` };
  }
  if (s.startsWith('hub_set:')) {
    const app = s.slice(8);
    const done = [...new Set(ev.calls.filter((c) => c.tool.startsWith(`${app}_set_`)).map((c) => c.tool))];
    return { ok: done.length >= SET_MIN, why: done.length ? `${done.length} ${done.length === 1 ? 'sección escrita' : 'secciones escritas'} en ${app}: ${done.slice(0, 6).join(', ')}${done.length < SET_MIN ? ` (mínimo ${SET_MIN})` : ''}` : `Falta escribir las secciones de ${app} en el hub` };
  }
  if (s === 'plan_gestion') {
    const st = p?.plan ?? null;
    const ok = ['propuesto', 'aplicando', 'aplicado'].includes(st);
    return { ok, why: st === 'aplicado' ? 'Plan creado en Gestión' : st === 'propuesto' ? 'Plan propuesto: espera tu confirmación' : st === 'fallido' ? 'El plan en Gestión no se pudo crear' : 'Falta el plan en Gestión' };
  }
  const tool = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
  const hit = ev.calls.find((c) => c.tool === tool);
  return { ok: !!hit, why: hit ? `${hit.connector || 'conector'} › ${tool}` : `Falta usar ${tool}` };
}

/**
 * ¿Está verificado un paso del flujo? Cuando su tarea (si tiene) está hecha con evidencia y se cumplen sus criterios.
 * Un paso de la persona (sin tarea) solo con «persona». Devuelve { verified, checks: [{ criterion, ok, why }] }.
 */
export function stepCheck(step, { ev, ticket, tickets }) {
  const ticketOk = ticket ? ticketVerified(ticket, tickets, ev) : false;
  const criteria = (Array.isArray(step.criteria) ? step.criteria : parse(step.criteria, [])) || [];
  const list = criteria.length ? criteria : (ticket ? ['tarea'] : ['persona']);
  const checks = list.map((c) => ({ criterion: c, ...criterionMet(c, { ev, step, ticketOk }) }));
  // Flujo de entrega: la etapa la cierra su propia evidencia (lo escrito en el hub, el alcance, el plan), no el estado de la tarea.
  if (ticket && step.stage == null && !list.includes('tarea')) checks.unshift({ criterion: 'tarea', ok: ticketOk || ticket.status === 'done' && !!step.confirmed, why: ticketOk ? 'Tarea hecha con evidencia' : ticket.status === 'done' ? 'La tarea se cerró sin evidencia' : 'La tarea no está hecha' });
  return { verified: checks.every((c) => c.ok), checks };
}
