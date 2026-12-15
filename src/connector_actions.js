import { recordUndo } from './undo.js';
import { getPrompt } from './prompts.js';
import { randomUUID } from 'node:crypto';
import { RunError } from './errors.js';
import { availableConnectors } from './connectors.js';
import { logEvent } from './events.js';
import { parseBlock } from './protocol.js';
import { assertCallable, checkArgs, createMcpPool, mcpCatalog } from './mcp/registry.js';
import { BROWSER_ID, applyBrowserAction, browserCatalog } from './browser/index.js';
import { describeChange } from './change_glance.js';
import { describeChangeRow } from './permission_requests.js';
import { assertGestionConfirmed, findPlaceholders } from './gestion_guard.js';

/**
 * Cambios en sistemas externos que propone un agente mientras trabaja en un ticket (bloque ```cambios).
 * No los ejecuta el agente: quedan pendientes y, si una persona responsable los aprueba, los ejecuta Teamit con los
 * argumentos exactos que se propusieron. Es lo que se usa cuando el interruptor de escritura está apagado.
 */

export class ActionError extends RunError {}

export const MAX_PROPOSALS_PER_RUN = 5;
// Lo que devolvió el sistema al hacer un cambio, en la conversación de la tarea: así el agente sigue con ese resultado.
export const RESULT_NOTE_MAX = 1500;
const resultNote = (out) => {
  const t = String(out ?? '').replace(/\s+/g, ' ').trim();
  return t ? ` Resultado: ${t.slice(0, RESULT_NOTE_MAX)}${t.length > RESULT_NOTE_MAX ? '…' : ''}` : '';
};
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Herramientas que un agente puede PROPONER (política «pedir aprobación») en un proyecto. */
export function proposableCatalog(db, projectId) {
  return [
    ...mcpCatalog(db, projectId)
      .map((c) => ({ ...c, tools: c.tools.filter((t) => t.policy === 'approve') }))
      .filter((c) => c.tools.length),
    // El navegador: rellenar, pulsar y enviar en una web se propone y lo aprueba una persona (salvo en autonomía total).
    ...browserCatalog(db, projectId),
  ];
}

export function proposalPromptLines(catalog) {
  if (!catalog.length) return [];
  return [
    getPrompt(null, 'tickets.cambios.cabecera'),
    ...catalog.flatMap((c) => [
      `- ${c.slug}: ${c.name}`,
      ...c.tools.map((t) => `    · ${t.name}: ${t.description}${t.schema ? ` (argumentos: ${t.schema}; * = obligatorio)` : ''}`),
    ]),
    getPrompt(null, 'tickets.cambios.formato', { max: MAX_PROPOSALS_PER_RUN }),
  ];
}

/** Le dice al agente (en su tarea) que un cambio no se ha propuesto porque lleva marcadores sin resolver. */
function rejectedPlaceholders(db, ticket, agent, conn, tool, holes, now) {
  try {
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticket.id, 'Teamit',
      getPrompt(db, 'tickets.cambios.marcadores', { cambio: `${conn.name} › ${tool}`, marcadores: holes.join(', ') }), now);
    logEvent(db, { actor: `agent:${agent.id}`, type: 'change_placeholder_rejected', entity_type: 'ticket', entity_id: ticket.id, project_id: ticket.project_id ?? null, detail: { connector: conn.id, tool, holes } });
  } catch { /* el aviso es un extra */ }
}

/** Lee el bloque ```cambios de la respuesta de un agente y guarda las propuestas válidas. Devuelve sus ids. */
export function recordProposals(db, { output, ticket, agent, projectId }) {
  const catalog = proposableCatalog(db, projectId);
  if (!catalog.length) return [];
  const ids = [];
  const now = Date.now();
  for (const raw of parseBlock(output, 'cambios').slice(0, MAX_PROPOSALS_PER_RUN * 3)) {
    if (ids.length >= MAX_PROPOSALS_PER_RUN) break;
    if (!raw || typeof raw !== 'object') continue;
    const conn = catalog.find((c) => c.slug === raw.connector || c.id === raw.connector || c.name === raw.connector);
    const tool = conn?.tools.find((t) => t.name === raw.tool);
    const args = raw.arguments && typeof raw.arguments === 'object' && !Array.isArray(raw.arguments) ? raw.arguments : {};
    if (!conn || !tool || checkArgs(tool.raw_schema, args)) continue;
    // Un marcador sin resolver («<tecnico_id Victor Alonso>») no llega a ser propuesta: el agente resuelve el id antes.
    const holes = findPlaceholders(args);
    if (holes.length) {
      rejectedPlaceholders(db, ticket, agent, conn, tool.name, holes, now);
      continue;
    }
    // Lo mismo ya hecho en esta tarea (mismo conector, herramienta y argumentos, en las últimas 24 h) no se vuelve a hacer:
    // al seguir con los resultados, un agente que repite el paso crearía el elemento dos veces.
    const done = db.prepare("SELECT id FROM connector_actions WHERE status = 'applied' AND source_type = 'ticket' AND source_id = ? AND connector_id = ? AND tool = ? AND arguments = ? AND decided_at >= ?")
      .get(ticket.id, conn.id, tool.name, JSON.stringify(args), now - 86_400_000);
    if (done) continue;
    // La misma propuesta ya pendiente (mismo agente, conector, herramienta y argumentos) no abre otra tarjeta: se cuenta.
    const twin = db.prepare("SELECT id FROM connector_actions WHERE status = 'proposed' AND agent_id IS ? AND connector_id = ? AND tool = ? AND arguments = ? AND project_id IS ?")
      .get(agent.id, conn.id, tool.name, JSON.stringify(args), ticket.project_id ?? null);
    if (twin) {
      db.prepare('UPDATE connector_actions SET repeats = repeats + 1 WHERE id = ?').run(twin.id);
      ids.push(twin.id);
      continue;
    }
    const id = randomUUID();
    db.prepare(
      `INSERT INTO connector_actions (id, source_type, source_id, project_id, agent_id, connector_id, connector_name, tool, arguments, title, reason, for_whom, created_at)
       VALUES (?, 'ticket', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, ticket.id, ticket.project_id ?? null, agent.id, conn.id, conn.name, tool.name, JSON.stringify(args), clean(raw.title, 200) || `${conn.name}: ${tool.name}`, clean(raw.reason, 1000), clean(raw.para ?? raw.for, 60), now);
    ids.push(id);
  }
  return ids;
}

export const publicAction = (a) => ({ ...a, arguments: JSON.parse(a.arguments), result: JSON.parse(a.result) });

/** Propuestas visibles para quien pregunta (las de proyectos a los que tiene acceso; las sin proyecto, solo administradores). */
export function listActions(db, access, { status = null, sourceId = null } = {}) {
  const rows = db.prepare(
    `SELECT a.*, t.title AS ticket_title FROM connector_actions a LEFT JOIN tickets t ON a.source_type = 'ticket' AND t.id = a.source_id
     WHERE (? IS NULL OR a.status = ?) AND (? IS NULL OR a.source_id = ?) ORDER BY a.created_at DESC LIMIT 200`,
  ).all(status, status, sourceId, sourceId);
  const cache = new Map();
  return rows.filter((a) => (a.project_id ? access.can(a.project_id) : access.admin)).map((a) => {
    const p = publicAction(a);
    return { ...p, ...describeChange(db, p, cache), ...(a.status === 'proposed' ? { perm: describeChangeRow(db, p, access, cache) } : {}) };
  });
}

function visible(db, id, access) {
  const a = db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(id);
  if (!a || !(a.project_id ? access.can(a.project_id) : access.admin)) throw new ActionError('Cambio no encontrado', 404);
  return a;
}

/** Ejecuta un cambio propuesto, con los argumentos exactos que se propusieron. Solo un administrador o el responsable del proyecto. */
export async function applyAction(db, vault, id, user, access) {
  const a = visible(db, id, access);
  const projectId = a.project_id ?? 'general';
  if (!(access.admin || access.isManager(projectId))) throw new ActionError('Para ejecutar cambios en un sistema externo hay que ser administrador o responsable del proyecto', 403);
  if (a.status !== 'proposed') throw new ActionError('Este cambio ya se hizo, se está haciendo o se descartó', 409);
  if (a.connector_id === BROWSER_ID) return applyBrowser(db, vault, a, user);
  const conn = db.prepare('SELECT * FROM connectors WHERE id = ?').get(a.connector_id);
  if (!conn || !availableConnectors(db, projectId).some((c) => c.id === conn.id)) throw new ActionError('El conector ya no está disponible en este proyecto', 409);
  const args = JSON.parse(a.arguments);
  // Barreras duras: en Gestión solo escribe una persona con su clic; y nada sale con un marcador sin resolver.
  try { assertGestionConfirmed(conn, a.tool, user); } catch (err) { throw new ActionError(err.message, err.status); }
  const holes = findPlaceholders(args);
  if (holes.length) throw new ActionError(`Los argumentos llevan marcadores sin resolver (${holes.join(', ')}): descártalo o pide al agente que resuelva los ids`, 422);
  try {
    const tool = assertCallable(db, conn, a.tool, 'approved');
    const bad = checkArgs(tool.input_schema, args);
    if (bad) throw new ActionError(`Los argumentos ya no son válidos: ${bad}`, 409);
  } catch (err) {
    throw new ActionError(err.message, err.status ?? 409);
  }
  // Se reserva antes de ejecutar: si dos personas pulsan a la vez, solo una lo hace.
  const claim = db.prepare("UPDATE connector_actions SET status = 'running', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'proposed'").run(Date.now(), user.username, id);
  if (Number(claim.changes) !== 1) throw new ActionError('Este cambio ya se está haciendo o ya se hizo', 409);
  const pool = createMcpPool({ db, vault, projectId, mode: 'act' });
  const t0 = Date.now();
  let status = 'applied', result = {}, error = '';
  try {
    const r = await pool.call(conn, a.tool, args);
    result = { output: r.text, truncated: r.truncated };
    if (r.isError) { status = 'failed'; error = r.text.slice(0, 300); }
  } catch (err) {
    status = 'failed';
    error = String(err.message).slice(0, 300);
  } finally {
    await pool.closeAll();
  }
  const now = Date.now();
  db.prepare('UPDATE connector_actions SET status = ?, result = ?, error = ?, decided_at = ? WHERE id = ?').run(status, JSON.stringify(result), error, now, id);
  if (a.source_type === 'ticket' && db.prepare('SELECT 1 AS x FROM tickets WHERE id = ?').get(a.source_id)) {
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(
      randomUUID(), a.source_id, user.username,
      status === 'applied' ? `Cambio aprobado y hecho: ${a.title} (${a.connector_name} › ${a.tool}).${resultNote(result.output)}` : `Cambio aprobado pero NO se pudo hacer: ${a.title} (${a.connector_name} › ${a.tool}). ${error}`, now,
    );
  }
  logEvent(db, { actor: `user:${user.username}`, type: 'mcp_action_applied', entity_type: 'connector', entity_id: conn.id, project_id: a.project_id, detail: { tool: a.tool, status, ms: Date.now() - t0, source: a.source_type, arguments: Object.keys(args) } });
  return publicAction(db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(id));
}

/** Una acción del navegador aprobada: la hace Teamit con los pasos exactos, en una sesión nueva del perfil del agente. */
async function applyBrowser(db, vault, a, user) {
  const claim = db.prepare("UPDATE connector_actions SET status = 'running', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'proposed'").run(Date.now(), user.username, a.id);
  if (Number(claim.changes) !== 1) throw new ActionError('Este cambio ya se está haciendo o ya se hizo', 409);
  const t0 = Date.now();
  let r;
  try {
    r = await applyBrowserAction(db, vault, a);
  } catch (err) {
    // No llegó a empezar (navegador apagado, argumentos no válidos...): vuelve a quedar propuesto.
    db.prepare("UPDATE connector_actions SET status = 'proposed', decided_at = NULL, decided_by = NULL WHERE id = ?").run(a.id);
    throw new ActionError(String(err.message).slice(0, 300), 409);
  }
  const now = Date.now();
  db.prepare('UPDATE connector_actions SET status = ?, result = ?, error = ?, decided_at = ? WHERE id = ?')
    .run(r.status, JSON.stringify({ output: r.output.slice(0, 4000), browser: r.summary }), r.error, now, a.id);
  if (a.source_type === 'ticket' && db.prepare('SELECT 1 AS x FROM tickets WHERE id = ?').get(a.source_id)) {
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(
      randomUUID(), a.source_id, user.username,
      r.status === 'applied' ? `Acción en la web aprobada y hecha: ${a.title}. Los pasos y las capturas quedan en Actividad.` : `Acción en la web aprobada pero NO se pudo terminar: ${a.title}. ${r.error}`, now,
    );
  }
  logEvent(db, { actor: `user:${user.username}`, type: 'browser_action_applied', entity_type: 'connector', entity_id: BROWSER_ID, project_id: a.project_id, detail: { action: a.id, title: a.title, status: r.status, ms: now - t0, steps: r.summary?.steps ?? 0 } });
  return publicAction(db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(a.id));
}

export function dismissAction(db, id, user, access) {
  const a = visible(db, id, access);
  const done = db.prepare("UPDATE connector_actions SET status = 'dismissed', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'proposed'").run(Date.now(), user.username, id);
  if (Number(done.changes) !== 1) throw new ActionError('Este cambio ya se hizo o se descartó', 409);
  recordUndo(db, { user, kind: 'change_dismiss', entityId: id, title: a.title, projectId: a.project_id });
  logEvent(db, { actor: `user:${user.username}`, type: 'mcp_action_dismissed', entity_type: 'connector', entity_id: a.connector_id, project_id: a.project_id, detail: { tool: a.tool } });
  return publicAction(db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(id));
}

export const MAX_REDIRECT = 2000;

/** Lo que una persona escribe en «Pedir otra cosa»: obligatorio y con tope. */
export function redirectText(raw) {
  const text = typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim() : '';
  if (!text) throw new ActionError('Escribe qué quieres que haga en su lugar', 400);
  if (text.length > MAX_REDIRECT) throw new ActionError(`Como mucho ${MAX_REDIRECT} caracteres`, 400);
  return text;
}

/**
 * «Pedir otra cosa»: el cambio no se hace; se cierra como «Cambiado por ti» con lo que pide la persona, y vuelve al agente
 * que lo propuso. Su tarea se pone otra vez en la cola con esa indicación y el cambio propuesto delante (jobs.redirect_from):
 * esa ejecución solo lee y propone (runner.js), así que lo nuevo vuelve a Aprobaciones como siempre, o el agente responde.
 * Solo quien puede aprobar el cambio puede pedir otra cosa.
 */
export function redirectAction(db, id, user, access, rawText, { worker = null } = {}) {
  const a = visible(db, id, access);
  const projectId = a.project_id ?? 'general';
  if (!(access.admin || access.isManager(projectId))) throw new ActionError('Solo un administrador o el responsable del proyecto puede decidir sobre este cambio', 403);
  const text = redirectText(rawText);
  if (a.status !== 'proposed') throw new ActionError('Este cambio ya se hizo, se está haciendo o se descartó', 409);
  const ticket = a.source_type === 'ticket' ? db.prepare('SELECT id, title, status, assignee_id FROM tickets WHERE id = ?').get(a.source_id) : null;
  if (!ticket) throw new ActionError('Este cambio no viene de una tarea: no hay a quién pasarle la indicación. Descártalo y encárgalo de nuevo.', 409);
  if (ticket.status === 'done') throw new ActionError('La tarea de este cambio ya está cerrada: reábrela para que el agente lo vuelva a estudiar', 409);
  if (!ticket.assignee_id) throw new ActionError('La tarea de este cambio no tiene agente asignado', 409);
  const now = Date.now();
  const commentId = randomUUID();
  db.exec('BEGIN');
  try {
    const claim = db.prepare("UPDATE connector_actions SET status = 'redirected', note = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'proposed'").run(text, now, user.username, id);
    if (Number(claim.changes) !== 1) throw new ActionError('Este cambio ya se hizo, se está haciendo o se descartó', 409);
    // Queda en la conversación de la tarea, para el agente y para quien la lea después.
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(
      commentId, ticket.id, 'humano', `${user.username} no quiere el cambio propuesto «${a.title}» (${a.connector_name} › ${a.tool}) y pide otra cosa: ${text}`, now,
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  let job = null;
  let jobNew = false;
  if (worker) {
    try {
      const q = worker.enqueue(ticket.id, `user:${user.username}`, { redirectFrom: id });
      job = q.job;
      jobNew = !q.existing;
    } catch (err) {
      // Si no se puede poner en la cola, no queda una decisión a medias: el cambio vuelve a estar pendiente.
      db.prepare("UPDATE connector_actions SET status = 'proposed', note = '', decided_at = NULL, decided_by = NULL WHERE id = ? AND status = 'redirected'").run(id);
      db.prepare('DELETE FROM ticket_comments WHERE id = ?').run(commentId);
      throw new ActionError(`No se pudo pasar al agente: ${err.message}`, 409);
    }
  }
  recordUndo(db, { user, kind: 'change_redirect', entityId: id, title: a.title, data: { ticket_id: ticket.id, comment_id: commentId, job_id: job?.id ?? null, job_new: jobNew, at: now }, projectId: a.project_id });
  logEvent(db, {
    actor: `user:${user.username}`, type: 'approval_redirected', entity_type: 'connector', entity_id: a.connector_id, project_id: a.project_id,
    detail: { source: 'change', action: id, tool: a.tool, ticket: ticket.id, chars: text.length, queued: !!job },
  });
  return { ...publicAction(db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(id)), follow_up: { ticket_id: ticket.id, agent_id: ticket.assignee_id, queued: !!job } };
}

/** Al arrancar: lo que quedó «haciéndose» por un apagado se marca como fallido (no se sabe si llegó a hacerse). */
export function recoverOrphanActions(db) {
  db.prepare("UPDATE connector_actions SET status = 'failed', error = 'El servidor se reinició mientras se hacía: comprueba en el sistema si llegó a aplicarse.' WHERE status = 'running'").run();
}
