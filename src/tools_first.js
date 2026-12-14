// «Primero las herramientas»: la información se saca con los conectores (CMDB, también para Microsoft 365; hub de diseño;
// Gestión; Zabbix; NinjaOne…), no pidiéndosela a la persona. Aquí vive la regla (prompt editable «herramientas.primero») y lo
// que la hace cumplir: si un agente pide acceso o credenciales (```acceso, o una pregunta a la persona que pide acceso) y hay
// herramientas de consulta conectadas que podían darle el dato y no ha usado en esta tarea, la petición NO llega a la persona:
// vuelve al agente con «usa primero X, Y» y queda en la actividad del proyecto. Como mucho MAX_BOUNCES veces por tarea (después
// pasa, con lo que haya probado), para que nunca se quede en un bucle.
import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { getPrompt } from './prompts.js';
import { findDesignHub } from './design_hub.js';
import { bareTool, findInfraSources, routeTopic } from './infra_sources.js';
import { toolsOf } from './mcp/registry.js';
import { looksLikeAudit } from './mcp/audit_tools.js';
import { addWorkNote, workOfTicket } from './work.js';
import { matchRoute, noteRouteUse, routeSentence, routeUsed } from './rutas.js';

export const MAX_BOUNCES = 2;
/** Como mucho tantas devoluciones por una ruta recordada en una misma tarea (después pasa: nunca un bucle). */
export const MAX_REROUTES = 3;
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const parse = (t, fb) => { try { return JSON.parse(t); } catch { return fb; } };
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** La regla para el prompt, solo si el agente tiene conectores con los que conseguir información. */
export function toolsFirstLines(db, mcp) {
  if (!mcp?.servers?.length) return [];
  // Con el panel de auditorías M365 entre sus conectores: el estado del tenant se mira ahí, nunca se pide acceso a Graph.
  const audit = mcp.servers.some((s) => looksLikeAudit((s.tools ?? []).map((t) => t.name)));
  return ['', getPrompt(db, 'herramientas.primero'), ...(audit ? [getPrompt(db, 'herramientas.auditoria_m365')] : []), ''];
}

// Pedir acceso: credenciales, una sesión en un portal o un servidor, o que alguien ejecute algo por el agente.
const ACCESS_RE = /\b(acceso|accesos|credencial(es)?|contrasena|password|usuario y clave|permisos? de (lectura|administrador)|admin cent(er|re)|portal de (entra|azure|microsoft)|entra admin|rdp|escritorio remoto|sesion en|inicia(r)? sesion|que (alguien|una persona)[^.]{0,40}(ejecute|lance|revise|mire|confirme)|ejecut(a|e|es)[^.]{0,40}(en|desde) (el|la|los) (servidor|dc|controlador|tenant)|exporta(r|me)?[^.]{0,30}(del|desde el) tenant)\b/;
/** ¿Este texto pide acceso, credenciales o que alguien entre a un sistema por el agente? */
export const isAccessAsk = (text) => ACCESS_RE.test(fold(text));

/**
 * Las herramientas de consulta conectadas que sirven para un texto (por tema: Microsoft 365 → CMDB y su API, después el hub;
 * AD → servidores y roles de la CMDB…). [{ source, connector_id, connector, tool, why }], en orden de preferencia.
 */
export function relevantReads(db, text, { projectId = null } = {}) {
  const routes = routeTopic(text);
  if (!routes.length) return [];
  let infra = {};
  let hub = null;
  try { infra = findInfraSources(db, { projectId }); } catch { infra = {}; }
  try { hub = findDesignHub(db, { projectId }); } catch { hub = null; }
  const out = [];
  const seen = new Set();
  for (const r of routes) {
    for (const step of r.steps) {
      const src = step.source === 'hub' ? hub : infra[step.source];
      if (!src?.usable) continue;
      const have = new Map(toolsOf(db, src.id).filter((t) => t.policy !== 'off').map((t) => [bareTool(t.name), t]));
      for (const [i, name] of step.tools.entries()) {
        const t = have.get(name);
        if (!t || seen.has(`${src.id}:${name}`)) continue;
        seen.add(`${src.id}:${name}`);
        out.push({ source: step.source, connector_id: src.id, connector: src.name, tool: name, must: i < 2, direct: t.policy === 'allow', why: step.why });
      }
    }
  }
  return out;
}

/** Las herramientas que ha usado esta tarea (en esta ejecución y en las anteriores), por nombre sin prefijo. */
export function usedInTask(db, ticketId, current = []) {
  const used = new Set(current.map((c) => bareTool(c.tool)));
  for (const r of db.prepare('SELECT tool_calls FROM runs WHERE ticket_id = ?').all(ticketId)) for (const c of parse(r.tool_calls, [])) used.add(bareTool(c.tool));
  try {
    for (const a of db.prepare("SELECT tool FROM connector_actions WHERE source_type = 'ticket' AND source_id = ? AND status = 'applied'").all(ticketId)) used.add(bareTool(a.tool));
  } catch { /* sin acciones */ }
  return used;
}

/**
 * ¿Se devuelve esta petición de acceso? Función pura sobre lo que hay: `reads` (relevantReads) y `used` (usedInTask).
 * Las dos primeras herramientas de cada sitio de cada tema son las imprescindibles («must»: para Microsoft 365, cloud_services
 * y cmdb_api_endpoints de la CMDB; después intune_listar_proyectos e intune_leer_proyecto del hub). Se devuelve si queda
 * alguna imprescindible sin usar; se sugieren las de ese sitio, en orden. Devuelve { bounce, suggest: [{ connector, tool }] }.
 */
export function shouldBounce({ reads = [], used = new Set(), bounces = 0 } = {}) {
  if (bounces >= MAX_BOUNCES || !reads.length) return { bounce: false, suggest: [] };
  const bySource = [];
  for (const r of reads) {
    let g = bySource.find((x) => x.source === r.source);
    if (!g) bySource.push((g = { source: r.source, items: [] }));
    g.items.push(r);
  }
  for (const g of bySource) {
    if (!g.items.some((r) => r.must !== false && !used.has(r.tool))) continue;
    const unused = g.items.filter((r) => !used.has(r.tool)).sort((a, b) => Number(b.must !== false) - Number(a.must !== false));
    return { bounce: true, suggest: unused.slice(0, 4) };
  }
  return { bounce: false, suggest: [] };
}

const bouncesOf = (db, ticketId) => Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'access_bounced' AND entity_id = ?").get(ticketId).n);

/**
 * Antes de pasar a la persona una petición de acceso de un agente: ¿hay que devolvérsela? Si sí, deja la nota en el ticket
 * (el agente la lee al volver), el registro y la actividad del proyecto. Devuelve { bounced, suggest, text }.
 */
export function checkAccessAsk(db, { ticket, agent, text, wanted = '', toolCalls = [], projectId = null, now = Date.now() }) {
  const used = usedInTask(db, ticket.id, toolCalls);
  // Lo primero: ¿la persona ya dijo cómo conseguir esto («Indicar cómo hacerlo»)? Entonces vuelve con su ruta.
  const rerouted = checkRoute(db, { ticket, agent, text, wanted, used, projectId, now });
  if (rerouted) return rerouted;
  const reads = relevantReads(db, text, { projectId });
  const verdict = shouldBounce({ reads, used, bounces: bouncesOf(db, ticket.id) });
  if (!verdict.bounce) return { bounced: false, suggest: [] };
  const list = verdict.suggest.map((s) => `${s.connector} › ${s.tool}`).join(', ');
  const body = getPrompt(db, 'acceso.rebotado', { herramientas: list, pedido: `«${clip(text, 160)}»` });
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticket.id, 'Teamit', body, now);
  logEvent(db, { actor: 'system', type: 'access_bounced', entity_type: 'ticket', entity_id: ticket.id, project_id: projectId, detail: { agent: agent.id, asked: clip(text, 200), suggest: verdict.suggest.map((s) => `${s.connector} › ${s.tool}`) } });
  try {
    addWorkNote(db, {
      workId: workOfTicket(db, ticket.id), ticketId: ticket.id, agentId: agent.id, kind: 'coordinacion', level: 'bajo',
      title: `Petición de acceso devuelta a ${agent.name}`,
      body: `Pedía ${clip(text, 160)}. Antes tiene que usar: ${list}.`,
      key: `acceso:${ticket.id}:${clip(fold(text), 80)}:${now}`, at: now, meta: { type: 'acceso_rebotado', suggest: verdict.suggest.map((s) => ({ connector: s.connector, tool: s.tool })) },
    });
  } catch { /* la nota es un extra */ }
  return { bounced: true, suggest: verdict.suggest, text: body };
}

const reroutesOf = (db, ticketId) => Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'access_rerouted' AND entity_id = ?").get(ticketId).n);

/**
 * Una petición de acceso para algo que ya tiene ruta recordada: si no ha usado la herramienta indicada, vuelve con la ruta
 * («acceso.ruta_recordada»); si ya la usó y la ruta pide avisar cuando falte algo, vuelve diciendo que lo pida para
 * añadirlo («acceso.ruta_falta»). En los dos casos no llega a la persona y queda en la actividad del proyecto.
 * Como mucho MAX_REROUTES veces por tarea. Devuelve el resultado de checkAccessAsk o null si no hay ruta que aplicar.
 */
function checkRoute(db, { ticket, agent, text, wanted, used, projectId, now }) {
  let route = null;
  try { route = matchRoute(db, { agentId: agent.id, text, wanted }); } catch { route = null; }
  if (!route || reroutesOf(db, ticket.id) >= MAX_REROUTES) return null;
  const done = routeUsed(db, route, used);
  if (done && !route.ask_missing) return null;
  const regla = routeSentence(db, route);
  const pedido = `«${clip(wanted || text, 160)}»`;
  const body = getPrompt(db, done ? 'acceso.ruta_falta' : 'acceso.ruta_recordada', { regla, pedido });
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticket.id, 'Teamit', body, now);
  noteRouteUse(db, route, now);
  logEvent(db, { actor: 'system', type: 'access_rerouted', entity_type: 'ticket', entity_id: ticket.id, project_id: projectId, detail: { agent: agent.id, route: route.id, asked: clip(wanted || text, 200), used_route: done } });
  try {
    addWorkNote(db, {
      workId: workOfTicket(db, ticket.id), ticketId: ticket.id, agentId: agent.id, kind: 'coordinacion', level: 'bajo',
      title: `Petición de acceso devuelta a ${agent.name} con la ruta indicada`,
      body: `Pedía ${clip(wanted || text, 160)}. ${regla}`,
      key: `ruta:${ticket.id}:${route.id}:${now}`, at: now, meta: { type: 'acceso_ruta', route: route.id },
    });
  } catch { /* la nota es un extra */ }
  return { bounced: true, rerouted: true, route: route.id, suggest: [], text: body };
}
