// «Indicar cómo hacerlo»: cuando un agente pide algo por el camino equivocado (acceso OAuth a Microsoft 365 cuando esos datos
// están en la CMDB, un plan, un cambio, una máquina, una pregunta…), la persona le dice cómo hacerlo en vez de conceder o
// rechazar. La petición se cierra como redirigida (no se concede nada, no se crea ninguna credencial), la tarea del agente
// vuelve a la cola con la indicación como comentario y la actividad del proyecto lo cuenta. Si se recuerda, queda una ruta
// (rutas.js) que entra en el prompt y que devuelve sola las peticiones parecidas.
//
// También sirve para «No se puede, alternativa…» de una petición «falta en la herramienta» (kind 'gap'): se descarta y las
// tareas que esperaban vuelven a la cola con la alternativa.
//
// API (owner o administrador: quien pidió el proyecto de trabajo, el responsable del proyecto o un administrador; las
// credenciales, solo administradores):
//   GET    /api/indicar/:kind/:id               lo que se pide y las fuentes para elegir («Usa la CMDB»…)
//   POST   /api/indicar/:kind/:id               { instruction, tools?, remember?, agent_scope: agent|all, kind_scope: topic|once, ask_missing? }
//   GET    /api/rutas[?agent_id=&state=]         las rutas recordadas
//   PATCH  /api/rutas/:id                        { instruction?, tools?, ask_missing?, agent? }
//   DELETE /api/rutas/:id                        retirarla
//   POST   /api/tool-requests/:id/added          «Ya está añadido»: las tareas que esperaban vuelven a la cola
import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { getPrompt } from './prompts.js';
import { addWorkNote } from './work.js';
import { INFRA_SOURCES, findInfraSources, routeTopic } from './infra_sources.js';
import { findDesignHub } from './design_hub.js';
import { listMcp, toolsOf } from './mcp/registry.js';
import { reject as rejectApproval } from './approvals.js';
import { redirectAction as redirectChange } from './connector_actions.js';
import { redirectAction as redirectChat } from './chat.js';
import { RouteError, createRoute, listRoutes, publicRoute, revokeRoute, topicOf, updateRoute, MAX_INSTRUCTION } from './rutas.js';
import { getToolRequest, markGapAdded, publicRequest, requeueWaiting } from './hub_requests.js';

export const KINDS = ['secret', 'plan', 'change', 'vm', 'chat', 'question', 'gap'];
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const agentOf = (db, id) => (id ? db.prepare('SELECT id, name, title FROM agents WHERE id = ?').get(id) ?? { id, name: id, title: '' } : null);
const workOfTicket = (db, id) => (id ? db.prepare('SELECT work_id FROM tickets WHERE id = ?').get(id)?.work_id ?? null : null);

/* ---------------------------------------------------------------- de qué fuentes se puede elegir */

const GESTION_RE = /gesti[oó]n/i;
const PICKS = { cmdb: 'Usa la CMDB', auditoria: 'Usa la auditoría M365', hub: 'Usa la herramienta de diseño', gestion: 'Usa Gestión' };

/**
 * Las fuentes conectadas para las elecciones rápidas: CMDB y demás fuentes de infraestructura (infra_sources), el hub de
 * diseño (design_hub) y Gestión. Cada una con sus consultas clave; para el tema de la petición, las que tocan primero.
 */
export function sourcesFor(db, { projectId = null, text = '' } = {}) {
  const out = [];
  let infra = {};
  try { infra = findInfraSources(db, { projectId }); } catch { infra = {}; }
  const topics = routeTopic(text);
  const suggested = (source) => topics.flatMap((t) => t.steps.filter((s) => s.source === source).flatMap((s) => s.tools));
  for (const [id, s] of Object.entries(infra)) {
    if (!s?.usable) continue;
    const first = suggested(id).filter((t) => s.reads.includes(t) || toolsOf(db, s.id).some((x) => x.name.endsWith(t)));
    out.push({ id, label: s.short, name: s.name, connector_id: s.id, pick: PICKS[id] ?? `Usa ${s.short}`, tools: [...new Set([...first, ...s.reads])].slice(0, 14), suggested: first.slice(0, 3) });
  }
  let hub = null;
  try { hub = findDesignHub(db, { projectId }); } catch { hub = null; }
  if (hub?.usable) {
    const names = toolsOf(db, hub.id).map((t) => t.name).filter((n) => /_(listar_proyectos|leer_proyecto|huecos|resumen_diseno|info_cliente)$/.test(n) || n === 'listar_clientes');
    const first = suggested('hub').filter((t) => names.includes(t));
    out.push({ id: 'hub', label: 'Herramienta de diseño', name: hub.name, connector_id: hub.id, pick: PICKS.hub, tools: [...new Set([...first, ...names])].slice(0, 14), suggested: first.slice(0, 3) });
  }
  try {
    const g = listMcp(db).find((c) => c.enabled && GESTION_RE.test(c.name) && (!projectId || c.scope !== 'project' || c.project_id === projectId));
    if (g) out.push({ id: 'gestion', label: 'Gestión', name: g.name, connector_id: g.id, pick: PICKS.gestion, tools: toolsOf(db, g.id).filter((t) => t.policy !== 'off' && /^(ver|listar|buscar)_/.test(t.name)).map((t) => t.name).slice(0, 14), suggested: [] });
  } catch { /* sin Gestión */ }
  return out;
}

/** Sin herramientas elegidas: las fuentes que nombra la indicación («usa la CMDB» → la CMDB, cualquiera de sus herramientas). */
export function toolsFromText(sources, instruction) {
  const t = fold(instruction);
  const out = [];
  for (const s of sources) {
    const words = s.id === 'hub' ? ['diseno', 'hub', 'disenador'] : s.id === 'gestion' ? ['gestion'] : s.id === 'auditoria' ? ['auditoria m365', 'auditoria', 'auditorias'] : [fold(s.label), fold(INFRA_SOURCES[s.id]?.label ?? s.label)];
    if (words.some((w) => w && new RegExp(`\\b${w.replace(/[^a-z0-9 ]/g, '')}\\b`).test(t))) {
      const named = s.tools.filter((x) => t.includes(fold(x)));
      if (named.length) for (const n of named) out.push({ source: s.id, connector_id: s.connector_id, connector: s.name, tool: n });
      else out.push({ source: s.id, connector_id: s.connector_id, connector: s.name, tool: '' });
    }
  }
  return out;
}

/* ---------------------------------------------------------------- lo que se pide, por tipo */

export class IndicarError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const refuse = (m, s = 403) => { throw new IndicarError(m, s); };

/** ¿Puede contestar esta persona? Administrador, responsable del proyecto o quien pidió el proyecto de trabajo. */
function canAnswer(db, user, access, { projectId, ticketId }) {
  if (access?.admin) return true;
  if (projectId && access?.isManager?.(projectId)) return true;
  const wid = workOfTicket(db, ticketId);
  return !!wid && db.prepare('SELECT created_by FROM work_projects WHERE id = ?').get(wid)?.created_by === user.username;
}

/**
 * Carga la petición: { kind, id, agentId, projectId, ticketId, wanted, text, title, open }. `deps`: { vault, vms }.
 * Comprueba que quien pregunta puede contestarla.
 */
export function loadRequest(db, deps, user, access, kind, id) {
  let r;
  if (kind === 'secret') {
    if (!deps.vault) refuse('El vault de secretos no está activo en este servidor', 409);
    if (!access?.admin) refuse('Solo los administradores deciden sobre las credenciales');
    const q = deps.vault.request(id);
    if (!q) refuse('Petición no encontrada', 404);
    r = { agentId: q.agent_id, projectId: q.project_id, ticketId: q.ticket_id, wanted: q.secret_name ?? q.wanted, text: `${q.wanted} ${q.reason ?? ''}`, title: `acceso a ${q.secret_name ?? q.wanted}`, open: q.status === 'pending' };
  } else if (kind === 'plan') {
    const a = db.prepare('SELECT ap.*, t.title AS ticket_title FROM approvals ap JOIN tickets t ON t.id = ap.ticket_id WHERE ap.id = ?').get(id);
    if (!a) refuse('Aprobación no encontrada', 404);
    r = { agentId: a.agent_id, projectId: a.project_id, ticketId: a.ticket_id, wanted: '', text: `${a.ticket_title} ${a.plan_text ?? ''}`.slice(0, 2000), title: `permiso para actuar en «${a.ticket_title}»`, open: a.status === 'pending' };
  } else if (kind === 'change') {
    const a = db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(id);
    if (!a) refuse('Cambio no encontrado', 404);
    r = { agentId: a.agent_id, projectId: a.project_id, ticketId: a.source_type === 'ticket' ? a.source_id : null, wanted: '', text: `${a.title} ${a.reason ?? ''}`, title: `«${a.title}» (${a.connector_name ?? ''} › ${a.tool})`, open: a.status === 'proposed' };
  } else if (kind === 'vm') {
    const v = db.prepare('SELECT * FROM vms WHERE id = ?').get(id);
    if (!v) refuse('No encontrado', 404);
    r = { agentId: v.agent_id, projectId: v.project_id, ticketId: v.ticket_id, wanted: '', text: `${v.name} ${v.purpose ?? ''}`, title: `la máquina «${v.name}»`, open: v.status === 'pending_approval' };
  } else if (kind === 'chat') {
    const a = db.prepare('SELECT a.*, c.project_id AS conv_project FROM chat_actions a JOIN chat_conversations c ON c.id = a.conversation_id WHERE a.id = ?').get(id);
    if (!a) refuse('Acción no encontrada', 404);
    r = { agentId: 'it-manager', projectId: a.conv_project ?? 'general', ticketId: null, wanted: '', text: a.title, title: `«${a.title}»`, open: a.status === 'proposed' };
  } else if (kind === 'question') {
    const m = db.prepare("SELECT m.*, t.project_id FROM messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.id = ? AND m.kind = 'pregunta'").get(id);
    if (!m) refuse('Pregunta no encontrada', 404);
    r = { agentId: m.from_agent, projectId: m.project_id, ticketId: m.ticket_id, wanted: '', text: m.body, title: `«${clip(m.body, 120)}»`, open: m.status === 'pending' };
  } else if (kind === 'gap') {
    const g = publicRequest(db, getToolRequest(db, id));
    const projects = [...new Set(g.sightings.map((x) => x.project_id).filter(Boolean))];
    if (!(access?.admin || projects.some((p) => access?.isManager?.(p)))) refuse('Solo un administrador o el responsable del proyecto decide sobre esto');
    r = { agentId: g.waiting[0]?.agent_id ?? g.sightings.find((x) => x.agent_id)?.agent_id ?? null, agents: [...new Set(g.waiting.map((x) => x.agent_id).filter(Boolean))], projectId: projects[0] ?? null, ticketId: g.waiting[0]?.ticket_id ?? null, wanted: g.missing, text: `${g.missing} ${g.channel_label} ${g.why}`, title: `lo que le falta a ${g.channel_label}: ${g.missing}`, open: ['nueva', 'aceptada'].includes(g.status) };
  } else refuse(`kind debe ser uno de: ${KINDS.join(', ')}`, 400);
  if (kind !== 'secret' && kind !== 'gap' && !canAnswer(db, user, access, r)) refuse('Solo quien pidió el proyecto, su responsable o un administrador puede decirle cómo hacerlo');
  return { kind, id, ...r };
}

/** Lo que enseña el formulario: quién, qué pide, de qué tipo es y las fuentes para elegir. */
export function requestOptions(db, deps, user, access, kind, id) {
  const r = loadRequest(db, deps, user, access, kind, id);
  const topic = topicOf(`${r.wanted} ${r.text}`);
  return {
    kind, id, open: r.open, agent: agentOf(db, r.agentId), title: r.title, wanted: r.wanted,
    topic: topic ? { id: topic.id, label: topic.label } : null,
    sources: sourcesFor(db, { projectId: r.projectId, text: `${r.wanted} ${r.text}` }),
    can_all: !!access?.admin, max: MAX_INSTRUCTION,
  };
}

/* ---------------------------------------------------------------- redirigir */

/**
 * Cierra la petición como redirigida, devuelve la tarea al agente con la indicación, lo cuenta en la actividad del proyecto
 * y, si se recuerda, guarda la ruta. Devuelve { redirect, route, queued, tickets }.
 */
export async function redirectRequest(db, deps, user, access, kind, id, body = {}, { now = Date.now() } = {}) {
  const r = loadRequest(db, deps, user, access, kind, id);
  if (!r.open) refuse('Esto ya está decidido', 409);
  const instruction = clip(body.instruction, MAX_INSTRUCTION);
  if (instruction.length < 3) refuse('Escribe cómo debe hacerlo', 400);
  const remember = body.remember !== false;
  const agentScope = body.agent_scope === 'all' ? 'all' : 'agent';
  if (remember && agentScope === 'all' && !access?.admin) refuse('Una ruta para todos los agentes la deja un administrador');
  const sources = sourcesFor(db, { projectId: r.projectId, text: `${r.wanted} ${r.text}` });
  const tools = Array.isArray(body.tools) && body.tools.length ? body.tools : toolsFromText(sources, instruction);
  const askMissing = body.ask_missing !== false;
  const actor = `user:${user.username}`;
  const agent = agentOf(db, r.agentId);
  const toolLine = [...new Set(tools.map((t) => (t.tool ? `${t.connector} › ${t.tool}` : t.connector)).filter(Boolean))].join(', ');
  const fullInstruction = `${instruction}${toolLine ? ` (${toolLine})` : ''}${askMissing ? '. Si a esa herramienta le falta el dato, no pidas acceso: pide que lo añadan (```mejora_herramienta con "bloquea": true).' : ''}`;
  const comment = getPrompt(db, 'indicar.comentario', { persona: user.username, pedido: r.title, indicacion: fullInstruction });
  const note = `Redirigida: ${instruction}`;

  // 1. Cerrar la petición sin conceder nada.
  let tickets = [];
  let queued = false;
  if (kind === 'secret') deps.vault.decideRequest(id, 'reject', { actor, note: note.slice(0, 500) });
  else if (kind === 'plan') rejectApproval(db, id, actor, note);
  else if (kind === 'vm') {
    if (deps.vms) await deps.vms.decide(id, false, actor, { reason: note });
    else db.prepare("UPDATE vms SET status = 'rejected', decided_by = ?, decided_at = ?, last_error = ? WHERE id = ? AND status = 'pending_approval'").run(actor, now, note.slice(0, 200), id);
  } else if (kind === 'question') {
    db.prepare("UPDATE messages SET status = 'answered', answer = ?, answered_at = ? WHERE id = ? AND status = 'pending'").run(`Indicación: ${fullInstruction}`.slice(0, 4000), now, id);
  } else if (kind === 'change') {
    // «Pedir otra cosa» de siempre: cierra el cambio como «redirected», deja el comentario y lo pone en la cola.
    const res = redirectChange(db, id, user, access, comment, { worker: deps.worker });
    queued = !!res.follow_up?.queued;
    tickets = [{ ticket_id: res.follow_up?.ticket_id, agent_id: r.agentId, queued }];
  } else if (kind === 'chat') {
    redirectChat(db, deps.runtime, id, user, access, `${instruction}${toolLine ? ` (${toolLine})` : ''}`, deps.env, deps.vault);
  } else if (kind === 'gap') {
    db.prepare("UPDATE tool_requests SET status = 'descartada', updated_at = ?, updated_by = ? WHERE id = ?").run(now, user.username, id);
    tickets = requeueWaiting(db, id, { body: comment, by: user.username, worker: deps.worker, now });
    queued = tickets.some((t) => t.queued);
  }

  // 2. La tarea vuelve al agente con la indicación (salvo lo que ya lo hace por su cuenta: cambios, chat y huecos).
  if (['secret', 'plan', 'vm', 'question'].includes(kind) && r.ticketId) {
    const t = db.prepare('SELECT id, status, assignee_id FROM tickets WHERE id = ?').get(r.ticketId);
    if (t && t.status !== 'done') {
      db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, 'humano', comment, now);
      db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ?").run(now, t.id);
      if (deps.worker && t.assignee_id) { try { deps.worker.enqueue(t.id, actor); queued = true; } catch { queued = false; } }
      tickets = [{ ticket_id: t.id, agent_id: t.assignee_id, queued }];
    }
  }

  // 3. La ruta recordada (una por agente que esperaba si es un hueco y el ámbito es «este agente»).
  let route = null;
  if (remember) {
    const targets = agentScope === 'all' ? [null] : kind === 'gap' && r.agents?.length ? r.agents : [r.agentId];
    for (const a of targets) {
      const row = createRoute(db, {
        agentId: a, scope: { agent: agentScope, kind: body.kind_scope === 'once' ? 'once' : 'topic' }, text: r.text, wanted: r.wanted,
        instruction, tools, askMissing, by: user.username, source: `${kind}:${id}`,
      }, { now });
      route ??= row;
    }
  }

  // 4. El registro y la actividad del proyecto.
  const rid = randomUUID();
  db.prepare('INSERT INTO request_redirects (id, kind, ref_id, agent_id, ticket_id, project_id, instruction, route_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(rid, kind, String(id), r.agentId, r.ticketId, r.projectId, instruction, route?.id ?? null, user.username, now);
  logEvent(db, { actor, type: 'request_redirected', entity_type: kind, entity_id: String(id), project_id: r.projectId, detail: { agent: r.agentId, ticket: r.ticketId, route: route?.id ?? null, chars: instruction.length } });
  const feedTickets = tickets.length ? tickets : r.ticketId ? [{ ticket_id: r.ticketId, agent_id: r.agentId }] : [];
  for (const t of feedTickets) {
    try {
      const who = agentOf(db, t.agent_id) ?? agent;
      addWorkNote(db, {
        workId: workOfTicket(db, t.ticket_id), ticketId: t.ticket_id, agentId: t.agent_id ?? r.agentId, kind: 'coordinacion', level: 'bajo',
        title: `${user.username} indica a ${who?.name ?? 'el agente'} cómo hacerlo`,
        body: `En vez de ${clip(r.title, 140)}: ${instruction}${route ? ' (recordado para la próxima vez)' : ''}.`,
        key: `indicar:${rid}:${t.ticket_id}`, at: now, meta: { type: 'indicar', kind, route: route?.id ?? null },
      });
    } catch { /* la nota es un extra */ }
  }
  return { redirect: { id: rid, kind, ref_id: String(id), instruction }, route: route ? publicRoute(db, route, user) : null, queued, tickets };
}

/* ---------------------------------------------------------------- API */

export async function indicarApi({ db, vault = null, vms = null, runtime = null, req, res, user, parts, h, access, worker = null, env = process.env }) {
  const [resource, a, b, c] = parts;
  const wrap = async (fn) => {
    try { return await fn(); } catch (e) {
      if (e instanceof h.HttpError) throw e;
      if (typeof e?.status === 'number' && e.status >= 400 && e.status < 600) throw new h.HttpError(e.status, e.message);
      throw e;
    }
  };
  const deps = { vault, vms, runtime, worker, env };
  if (resource === 'indicar' && a && b && !c) {
    if (req.method === 'GET') { h.send(res, 200, await wrap(() => requestOptions(db, deps, user, access, a, b))); return true; }
    if (req.method === 'POST') {
      const body = (await h.readJson(req)) ?? {};
      h.send(res, 200, await wrap(() => redirectRequest(db, deps, user, access, a, b, body)));
      return true;
    }
  }
  if (resource === 'rutas') {
    if (!a && req.method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams;
      h.send(res, 200, listRoutes(db, user, { agentId: q.get('agent_id'), state: q.get('state') ?? 'active' }));
      return true;
    }
    if (a && !b && req.method === 'PATCH') {
      const body = (await h.readJson(req)) ?? {};
      h.send(res, 200, publicRoute(db, await wrap(() => updateRoute(db, user, a, body)), user));
      return true;
    }
    if (a && !b && req.method === 'DELETE') { h.send(res, 200, publicRoute(db, await wrap(() => revokeRoute(db, user, a)), user)); return true; }
  }
  if (resource === 'tool-requests' && a && b === 'added' && req.method === 'POST') {
    const out = await wrap(() => {
      loadRequest(db, deps, user, access, 'gap', a); // permisos
      return markGapAdded(db, a, user, { worker });
    });
    for (const t of out.requeued) {
      try {
        addWorkNote(db, {
          workId: t.work_id, ticketId: t.ticket_id, agentId: t.agent_id, kind: 'coordinacion', level: 'bajo',
          title: `${user.username}: ya está añadido en ${out.request.channel_label}`,
          body: `${out.request.missing}${out.request.subject ? ` (para ${out.request.subject})` : ''}. La tarea vuelve a la cola.`,
          key: `gap-added:${a}:${t.ticket_id}`, meta: { type: 'falta_anadido', request: a },
        });
      } catch { /* la nota es un extra */ }
    }
    h.send(res, 200, { ...out, done: out.requeued.length ? `Hecho: ${out.requeued.length === 1 ? 'la tarea vuelve' : `${out.requeued.length} tareas vuelven`} a la cola` : 'Marcado como añadido' });
    return true;
  }
  return false;
}

export { RouteError };
