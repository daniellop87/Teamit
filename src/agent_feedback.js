import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { feedbackMemories } from './memory.js';
import { getPrompt } from './prompts.js';
import { localDay } from './team_digest.js';
import { listRoutes, routeLines } from './rutas.js';

/**
 * Reconocer y ajustar a un agente, como a un compañero:
 *   - «Dar las gracias / buen trabajo» (gracias), con una nota opcional de lo que gustó;
 *   - «Esto me gusta, sigue así» (sigue_asi);
 *   - «Ajustar» (ajuste): qué hacer distinto a partir de ahora (la nota es obligatoria).
 * Se da sobre una tarea, un hallazgo, un entregable o la tarjeta del agente. Queda guardado (agent_feedback) y se aprende:
 *   - lo positivo pasa a «lo que hace bien / lo que le gusta a <persona>» y lo ajustado a sus preferencias, y las dos cosas
 *     entran en sus próximas ejecuciones por el bloque editable «agentes.reconocimientos» de Cerebro (feedbackPromptLines);
 *   - un «gracias» sobre una tarea refuerza los recuerdos que usó en esa ejecución (memory.feedbackMemories), como una
 *     valoración buena;
 *   - en el diario de aprendizaje de la persona queda una nota («Has reconocido a…»), sin avisos.
 * El agente lo agradece en una línea en la actividad del proyecto: nada va a la Bandeja («solo lo mío interrumpe»).
 * Lo dan quien pidió el encargo o un administrador; lo cambian o lo borran su autor o un administrador.
 */

export class FeedbackError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const KINDS = ['gracias', 'sigue_asi', 'ajuste'];
const TARGETS = ['agent', 'ticket', 'note', 'deliverable'];
export const MAX_NOTE = 400;
const MAX_IN_PROMPT = 12;

const clip = (s, n) => {
  const t = String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

const canGiveIn = (user, work) => user.role === 'admin' || (!!work && work.created_by === user.username);

/** ¿Puede esta persona reconocer o ajustar a agentes en este proyecto de trabajo (o fuera de uno)? */
export function canGiveFeedback(db, user, workId = null) {
  if (user.role === 'admin') return true;
  if (!workId) return false;
  return canGiveIn(user, db.prepare('SELECT created_by FROM work_projects WHERE id = ?').get(workId));
}

/** Qué se reconoce: el título que se enseña y la ejecución a la que se refiere (si la hay). */
function resolveTarget(db, { agentId, targetKind, targetId, targetTitle, workId }) {
  if (targetKind === 'ticket') {
    const t = db.prepare('SELECT id, title, work_id FROM tickets WHERE id = ?').get(targetId);
    if (!t) throw new FeedbackError('Esa tarea ya no existe', 404);
    const run = db.prepare("SELECT id FROM runs WHERE ticket_id = ? AND agent_id = ? AND status = 'succeeded' ORDER BY finished_at DESC LIMIT 1").get(t.id, agentId);
    return { title: t.title, runId: run?.id ?? null, workId: workId ?? t.work_id ?? null };
  }
  if (targetKind === 'note') {
    const n = db.prepare('SELECT * FROM work_notes WHERE id = ?').get(targetId);
    if (!n) throw new FeedbackError('Ese hallazgo ya no existe', 404);
    return { title: n.title || n.body, runId: n.run_id, workId: workId ?? n.work_id };
  }
  if (targetKind === 'deliverable') {
    const runId = /^doc:(.+)$/.exec(String(targetId))?.[1] ?? null;
    return { title: targetTitle, runId: runId && db.prepare('SELECT 1 AS x FROM runs WHERE id = ? AND agent_id = ?').get(runId, agentId) ? runId : null, workId };
  }
  return { title: '', runId: null, workId };
}

/** La línea con la que el agente lo agradece en la actividad del proyecto (sin modelo: corta y sin ruido). */
export function ackText(kind, username, note) {
  const n = clip(note, 160).replace(/[.\s]+$/, ''); // sin punto final: lo pone la frase
  if (kind === 'ajuste') return `Entendido, ${username}. A partir de ahora: ${n}.`;
  if (kind === 'sigue_asi') return `Gracias, ${username}. Seguiré así${n ? `: ${n}` : ''}.`;
  return `Gracias, ${username}.${n ? ` Me quedo con esto: «${n}».` : ''} Lo seguiré haciendo así.`;
}

/** Da un reconocimiento o un ajuste. Devuelve la fila guardada. */
export function giveFeedback(db, user, input = {}, { now = Date.now() } = {}) {
  const kind = input.kind;
  if (!KINDS.includes(kind)) throw new FeedbackError('Elige «gracias», «sigue así» o «ajustar»');
  const agent = db.prepare('SELECT id, name FROM agents WHERE id = ?').get(input.agent_id);
  if (!agent) throw new FeedbackError('Agente no encontrado', 404);
  const targetKind = TARGETS.includes(input.target_kind) ? input.target_kind : 'agent';
  const note = clip(input.note, MAX_NOTE);
  if (kind === 'ajuste' && !note) throw new FeedbackError('Escribe qué quieres que haga distinto');
  const workId = input.work_id ?? null;
  const work = workId ? db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId) : null;
  if (workId && !work) throw new FeedbackError('Proyecto no encontrado', 404);
  if (!canGiveIn(user, work)) throw new FeedbackError('Solo quien pidió el encargo o un administrador reconocen o ajustan a los agentes', 403);
  const target = resolveTarget(db, { agentId: agent.id, targetKind, targetId: String(input.target_id ?? ''), targetTitle: clip(input.target_title, 160), workId });
  if (target.workId && work && target.workId !== work.id) throw new FeedbackError('Eso no es de este proyecto', 409);
  const id = randomUUID();
  db.prepare(`INSERT INTO agent_feedback (id, agent_id, user_id, username, kind, note, target_kind, target_id, target_title, work_id, run_id, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`).run(id, agent.id, user.id ?? null, user.username, kind, note, targetKind, String(input.target_id ?? ''),
    clip(target.title, 160), target.workId ?? null, target.runId, now, now);

  // Aprender: los recuerdos que usó en esa ejecución salen reforzados (como una valoración buena).
  if (target.runId && kind !== 'ajuste') { try { feedbackMemories(db, target.runId, true); } catch { /* es un extra */ } }
  // Diario de aprendizaje de la persona: una nota tranquila, sin avisos.
  if (user.id) {
    try {
      const text = kind === 'ajuste' ? `Has pedido a ${agent.name}: ${note}` : `Has reconocido a ${agent.name}${note ? `: ${note}` : target.title ? ` por «${clip(target.title, 80)}»` : ''}`;
      db.prepare(`INSERT INTO learning_items (id, user_id, run_id, day, type, scope, origin, key, text, evidence, confidence, target_kind, target_id, status, data, created_at, updated_at)
        VALUES (?, ?, NULL, ?, 'nota', 'personal', 'determinista', ?, ?, '', 0.8, '', '', 'active', ?, ?, ?)`).run(randomUUID(), user.id, localDay(now), `feedback:${id}`, clip(text, 300), JSON.stringify({ feedback_id: id, agent_id: agent.id }), now, now);
    } catch { /* el diario es un extra */ }
  }
  // El agente lo agradece en la actividad del proyecto (una línea; nada en la Bandeja).
  if (target.workId) {
    db.prepare(`INSERT INTO work_notes (id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at)
      VALUES (?, ?, ?, ?, ?, 'acuse', '', ?, '', ?, ?)`).run(randomUUID(), target.workId, targetKind === 'ticket' ? String(input.target_id) : null, target.runId, agent.id, ackText(kind, user.username, note), `acuse:${id}`, now + 1);
    db.prepare('UPDATE work_projects SET updated_at = ? WHERE id = ?').run(now, target.workId);
  }
  logEvent(db, { actor: `user:${user.username}`, type: 'agent_feedback', entity_type: 'agent', entity_id: agent.id, project_id: work?.project_id ?? null, detail: { kind, target: targetKind, chars: note.length } });
  return publicFeedback(db.prepare('SELECT * FROM agent_feedback WHERE id = ?').get(id));
}

export const publicFeedback = (f) => ({
  id: f.id, agent_id: f.agent_id, username: f.username, kind: f.kind, note: f.note, target_kind: f.target_kind, target_id: f.target_id,
  target_title: f.target_title, work_id: f.work_id, created_at: f.created_at, updated_at: f.updated_at,
});

/** Lo aprendido de un agente, para su ficha: reconocimientos, lo que gusta y ajustes, con quién y cuándo. */
export function agentFeedback(db, agentId, user = null) {
  const rows = db.prepare("SELECT f.*, w.name AS work_name FROM agent_feedback f LEFT JOIN work_projects w ON w.id = f.work_id WHERE f.agent_id = ? AND f.status = 'active' ORDER BY f.created_at DESC LIMIT 200").all(agentId);
  const out = (f) => ({ ...publicFeedback(f), work_name: f.work_name ?? '', can_edit: !!user && (user.role === 'admin' || user.username === f.username) });
  return {
    reconocimientos: rows.filter((f) => f.kind === 'gracias').map(out),
    gusta: rows.filter((f) => f.kind === 'sigue_asi').map(out),
    ajustes: rows.filter((f) => f.kind === 'ajuste').map(out),
    // «Cómo conseguir los datos»: las rutas de «Indicar cómo hacerlo» que valen para él (las suyas y las de todos).
    rutas: (() => { try { return listRoutes(db, user, { agentId }); } catch { return []; } })(),
    can_give: !!user && user.role === 'admin',
  };
}

function editable(db, user, id) {
  const f = db.prepare("SELECT * FROM agent_feedback WHERE id = ? AND status = 'active'").get(id);
  if (!f) throw new FeedbackError('No encontrado', 404);
  if (!(user.role === 'admin' || user.username === f.username)) throw new FeedbackError('Solo lo cambia quien lo dijo o un administrador', 403);
  return f;
}

/** Cambia la nota (o el tipo) de un reconocimiento o ajuste. */
export function updateFeedback(db, user, id, input = {}, { now = Date.now() } = {}) {
  const f = editable(db, user, id);
  const kind = input.kind !== undefined ? input.kind : f.kind;
  if (!KINDS.includes(kind)) throw new FeedbackError('Tipo no válido');
  const note = input.note !== undefined ? clip(input.note, MAX_NOTE) : f.note;
  if (kind === 'ajuste' && !note) throw new FeedbackError('Escribe qué quieres que haga distinto');
  db.prepare('UPDATE agent_feedback SET kind = ?, note = ?, updated_at = ? WHERE id = ?').run(kind, note, now, id);
  logEvent(db, { actor: `user:${user.username}`, type: 'agent_feedback_changed', entity_type: 'agent', entity_id: f.agent_id, detail: { kind } });
  return publicFeedback(db.prepare('SELECT * FROM agent_feedback WHERE id = ?').get(id));
}

/** Lo olvida: deja de entrar en sus ejecuciones (se marca como borrado, no se pierde el registro). */
export function deleteFeedback(db, user, id, { now = Date.now() } = {}) {
  const f = editable(db, user, id);
  db.prepare("UPDATE agent_feedback SET status = 'deleted', updated_at = ? WHERE id = ?").run(now, id);
  logEvent(db, { actor: `user:${user.username}`, type: 'agent_feedback_deleted', entity_type: 'agent', entity_id: f.agent_id, detail: { kind: f.kind } });
  return { ok: true };
}

/**
 * Las líneas que recibe el agente en cada ejecución (vacío si nadie le ha dicho nada). El texto es el bloque
 * «agentes.reconocimientos» de Cerebro, editable: {{persona}} quién lo dijo, {{gusta}} lo que valoran, {{ajustes}} lo que
 * le piden cambiar. Lo más reciente primero, como mucho 12 de cada.
 */
export function feedbackPromptLines(db, agentId) {
  // Las rutas que la persona dejó dichas con «Indicar cómo hacerlo» (suyas o de todos los agentes) van en el mismo sitio.
  let routes = [];
  try { routes = routeLines(db, agentId); } catch { routes = []; }
  let rows = [];
  try {
    rows = db.prepare("SELECT kind, note, target_title, username FROM agent_feedback WHERE agent_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 200").all(agentId);
  } catch { return routes; }
  if (!rows.length) return routes;
  const users = [...new Set(rows.map((r) => r.username).filter(Boolean))];
  const who = (r) => (users.length > 1 ? ` (${r.username})` : '');
  const good = rows.filter((r) => r.kind !== 'ajuste').filter((r) => r.note || r.target_title).slice(0, MAX_IN_PROMPT)
    .map((r) => `- ${r.note ? r.note : `Le gustó tu trabajo en «${clip(r.target_title, 100)}»`}${r.kind === 'sigue_asi' ? ' (sigue así)' : ''}${who(r)}`);
  const thanks = rows.filter((r) => r.kind === 'gracias').length;
  if (thanks && !good.length) good.push(`- Te ha dado las gracias ${thanks === 1 ? 'una vez' : `${thanks} veces`} por tu trabajo.`);
  const adj = rows.filter((r) => r.kind === 'ajuste').slice(0, MAX_IN_PROMPT).map((r) => `- ${r.note}${who(r)}`);
  const persona = users.length === 1 ? users[0] : users.length ? users.join(', ') : 'tu responsable';
  return [...getPrompt(db, 'agentes.reconocimientos', { persona, gusta: good.join('\n') || '- (nada todavía)', ajustes: adj.join('\n') || '- (ninguno)' }).split('\n'), '', ...routes];
}
