// Rutas recordadas («Indicar cómo hacerlo»): lo que la persona deja dicho para que un agente (o todos) consiga ciertos datos
// por la herramienta buena en vez de pedir acceso. Una ruta es: para qué (un tema, p. ej. «Microsoft 365 / Entra ID / Intune»,
// o solo lo que se pidió esa vez), cómo (la indicación de la persona y, si eligió, las herramientas) y si, cuando a esa
// herramienta le falte el dato, el agente lo pide para añadirlo («falta en la herramienta») en vez de volver a pedir acceso.
//
// Un solo mecanismo: la tabla access_routes. Entra en el prompt junto a los ajustes de agent_feedback (feedbackPromptLines,
// bloque editable «agentes.rutas»), se ve y se edita en la ficha del agente («Lo que ha aprendido de vosotros») y en
// «Permisos recordados», y la hace cumplir tools_first.checkAccessAsk: una petición de acceso del mismo tipo hecha antes de
// usar la herramienta indicada vuelve al agente con la ruta y no llega a la persona.
import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { getPrompt } from './prompts.js';
import { TOPICS, bareTool, routeTopic } from './infra_sources.js';

export class RouteError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const MAX_INSTRUCTION = 600;
const MAX_TOOLS = 8;
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const clip = (s, n) => {
  const t = String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const parse = (t, fb) => { try { return JSON.parse(t); } catch { return fb; } };

/** El tema de un texto (el primero que encaja de infra_sources.TOPICS), o null. */
export function topicOf(text) {
  const r = routeTopic(text);
  return r.length ? { id: r[0].topic, label: r[0].label } : null;
}
export const topicLabel = (id) => TOPICS.find((t) => t.id === id)?.label ?? '';

/** Lo que se pidió, como clave para «solo esta petición» (sin acentos, sin espacios dobles). */
export const matchKeyOf = (wanted) => clip(fold(wanted), 120);

/** Las herramientas elegidas, limpias: [{ source, connector_id, connector, tool }]. */
export function cleanTools(list) {
  const out = [];
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || typeof t !== 'object') continue;
    const tool = clip(bareTool(t.tool ?? ''), 80);
    const connector = clip(t.connector ?? '', 80);
    const source = clip(t.source ?? '', 20);
    if (!connector && !source) continue;
    if (tool && !/^[A-Za-z0-9_.-]+$/.test(tool)) continue;
    if (out.some((x) => x.connector_id === (t.connector_id ?? null) && x.tool === tool && x.source === source)) continue;
    out.push({ source, connector_id: t.connector_id ? String(t.connector_id) : null, connector, tool });
    if (out.length >= MAX_TOOLS) break;
  }
  return out;
}

const toolsText = (tools) => {
  const named = tools.filter((t) => t.tool).map((t) => t.tool);
  return named.length ? ` (${named.join(' / ')})` : '';
};

/** La frase de una ruta, tal como la lee el agente y la persona (bloque editable «rutas.regla»). */
export function routeSentence(db, r) {
  const tools = Array.isArray(r.tools) ? r.tools : parse(r.tools, []);
  const para = r.topic ? `datos de ${r.topic_label || topicLabel(r.topic)}` : `«${r.match_key}»`;
  const pedido = r.topic ? 'acceso ni credenciales para esto' : 'otra vez ese acceso';
  return getPrompt(db, 'rutas.regla', { para, indicacion: clip(r.instruction, MAX_INSTRUCTION).replace(/[.\s]+$/, ''), herramientas: toolsText(tools), pedido });
}

export function publicRoute(db, r, user = null) {
  const agent = r.agent_id ? db.prepare('SELECT id, name FROM agents WHERE id = ?').get(r.agent_id) ?? { id: r.agent_id, name: r.agent_id } : null;
  return {
    id: r.id, agent_id: r.agent_id, agent, all_agents: !r.agent_id, topic: r.topic, topic_label: r.topic ? r.topic_label || topicLabel(r.topic) : '',
    match_key: r.match_key, instruction: r.instruction, tools: parse(r.tools, []), ask_missing: !!r.ask_missing, note: r.note,
    sentence: routeSentence(db, r), created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at,
    uses: r.uses, last_used_at: r.last_used_at, revoked_at: r.revoked_at, state: r.revoked_at ? 'revoked' : 'active',
    can_edit: !!user && (user.role === 'admin' || user.username === r.created_by), source_ref: r.source_ref,
  };
}

/**
 * Guarda una ruta. `scope`: { agent: 'this'|'all', kind: 'topic'|'once' }. Si se pide «este tipo de petición» y el texto
 * no encaja en ningún tema, se recuerda solo para lo que se pidió (no se inventa un tema).
 */
export function createRoute(db, { agentId = null, scope = {}, text = '', wanted = '', instruction, tools = [], askMissing = true, by, source = null, note = '' }, { now = Date.now() } = {}) {
  const ins = clip(instruction, MAX_INSTRUCTION);
  if (ins.length < 3) throw new RouteError('Escribe cómo debe hacerlo');
  const all = scope.agent === 'all';
  if (!all && !agentId) throw new RouteError('¿Para qué agente es?');
  const topic = scope.kind === 'once' ? null : topicOf(`${wanted} ${text}`);
  const key = matchKeyOf(wanted || text);
  if (!topic && !key) throw new RouteError('No sé a qué peticiones aplicarla: indica qué se pedía');
  const id = randomUUID();
  db.prepare(`INSERT INTO access_routes (id, agent_id, topic, topic_label, match_key, instruction, tools, ask_missing, note, created_by, created_at, updated_at, source_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, all ? null : agentId, topic?.id ?? null, topic?.label ?? '', topic ? '' : key, ins,
    JSON.stringify(cleanTools(tools)), askMissing ? 1 : 0, clip(note, 300), by, now, now, source);
  logEvent(db, { actor: `user:${by}`, type: 'access_route_created', entity_type: 'access_route', entity_id: id, detail: { agent: all ? '*' : agentId, topic: topic?.id ?? null, tools: cleanTools(tools).map((t) => t.tool || t.connector) } });
  return db.prepare('SELECT * FROM access_routes WHERE id = ?').get(id);
}

export function getRoute(db, id) {
  const r = db.prepare('SELECT * FROM access_routes WHERE id = ?').get(String(id ?? ''));
  if (!r) throw new RouteError('Esa ruta no existe', 404);
  return r;
}

const canEdit = (user, r) => user?.role === 'admin' || user?.username === r.created_by;

/** Cambia la indicación, las herramientas, «si falta, pídemelo» o el ámbito (todos los agentes ↔ uno). */
export function updateRoute(db, user, id, input = {}, { now = Date.now() } = {}) {
  const r = getRoute(db, id);
  if (!canEdit(user, r)) throw new RouteError('Solo la cambia quien la dejó dicha o un administrador', 403);
  if (r.revoked_at) throw new RouteError('Esa ruta ya está retirada', 409);
  const ins = input.instruction !== undefined ? clip(input.instruction, MAX_INSTRUCTION) : r.instruction;
  if (ins.length < 3) throw new RouteError('Escribe cómo debe hacerlo');
  const tools = input.tools !== undefined ? JSON.stringify(cleanTools(input.tools)) : r.tools;
  const ask = input.ask_missing !== undefined ? (input.ask_missing ? 1 : 0) : r.ask_missing;
  let agentId = r.agent_id;
  if (input.agent === 'all') {
    if (user.role !== 'admin') throw new RouteError('Ampliar a todos los agentes lo hace un administrador', 403);
    agentId = null;
  } else if (input.agent_id) agentId = String(input.agent_id);
  db.prepare('UPDATE access_routes SET instruction = ?, tools = ?, ask_missing = ?, agent_id = ?, updated_at = ? WHERE id = ?').run(ins, tools, ask, agentId, now, r.id);
  logEvent(db, { actor: `user:${user.username}`, type: 'access_route_changed', entity_type: 'access_route', entity_id: r.id });
  return getRoute(db, r.id);
}

/** La retira: deja de entrar en los prompts y de devolver peticiones. Queda en el historial. */
export function revokeRoute(db, user, id, { now = Date.now() } = {}) {
  const r = getRoute(db, id);
  if (!canEdit(user, r)) throw new RouteError('Solo la retira quien la dejó dicha o un administrador', 403);
  if (!r.revoked_at) db.prepare('UPDATE access_routes SET revoked_at = ?, revoked_by = ?, updated_at = ? WHERE id = ?').run(now, user.username, now, r.id);
  logEvent(db, { actor: `user:${user.username}`, type: 'access_route_revoked', entity_type: 'access_route', entity_id: r.id });
  return getRoute(db, r.id);
}

/** Las rutas vigentes que valen para un agente (las suyas y las de todos), las más nuevas primero. */
export function routesFor(db, agentId) {
  try {
    return db.prepare('SELECT * FROM access_routes WHERE revoked_at IS NULL AND (agent_id IS NULL OR agent_id = ?) ORDER BY created_at DESC LIMIT 30').all(agentId ?? '');
  } catch { return []; }
}

/** Todas (para «Permisos recordados»): vigentes primero. */
export function listRoutes(db, user, { agentId = null, state = 'active' } = {}) {
  const rows = agentId ? routesFor(db, agentId) : db.prepare(`SELECT * FROM access_routes ${state === 'all' ? '' : state === 'revoked' ? 'WHERE revoked_at IS NOT NULL' : 'WHERE revoked_at IS NULL'} ORDER BY created_at DESC LIMIT 300`).all();
  return rows.map((r) => publicRoute(db, r, user));
}

/** Las líneas del prompt (vacío si no hay rutas): bloque «agentes.rutas», y «rutas.si_falta» si alguna lo pide. */
export function routeLines(db, agentId) {
  const rows = routesFor(db, agentId);
  if (!rows.length) return [];
  const list = rows.map((r) => `- ${routeSentence(db, r)}${r.agent_id ? '' : ' (para todos los agentes)'}`).join('\n');
  const siFalta = rows.some((r) => r.ask_missing) ? `\n${getPrompt(db, 'rutas.si_falta')}` : '';
  return [...getPrompt(db, 'agentes.rutas', { rutas: list, si_falta: siFalta }).split('\n'), ''];
}

/**
 * La ruta que vale para una petición de acceso de un agente: primero las de «solo esta petición» que coinciden con lo que
 * pide, después las del tema del texto; las del propio agente antes que las de todos. null si no hay.
 */
export function matchRoute(db, { agentId, text = '', wanted = '' }) {
  const rows = routesFor(db, agentId);
  if (!rows.length) return null;
  const t = fold(`${wanted} ${text}`);
  const key = matchKeyOf(wanted);
  const topics = new Set(routeTopic(`${wanted} ${text}`).map((x) => x.topic));
  const score = (r) => (r.agent_id ? 1 : 0);
  const once = rows.filter((r) => !r.topic && r.match_key && (r.match_key === key || t.includes(r.match_key))).sort((a, b) => score(b) - score(a));
  if (once.length) return once[0];
  const byTopic = rows.filter((r) => r.topic && topics.has(r.topic)).sort((a, b) => score(b) - score(a));
  return byTopic[0] ?? null;
}

/** ¿Ha usado esta tarea alguna de las herramientas de la ruta? (sin herramientas concretas: cualquiera de su conector). */
export function routeUsed(db, route, used) {
  const tools = parse(route.tools, []);
  if (!tools.length) return false;
  for (const t of tools) {
    if (t.tool && used.has(t.tool)) return true;
    if (!t.tool && t.connector_id) {
      try {
        if (db.prepare('SELECT name FROM mcp_tools WHERE connector_id = ?').all(t.connector_id).some((x) => used.has(bareTool(x.name)))) return true;
      } catch { /* sin herramientas */ }
    }
  }
  return false;
}

export function noteRouteUse(db, route, now = Date.now()) {
  db.prepare('UPDATE access_routes SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(now, route.id);
}
