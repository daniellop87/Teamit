import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { getPrompt } from './prompts.js';

/**
 * Estado de una tarea según lo que de verdad pasa con ella y con lo que cuelga de ella.
 *  - En marcha mientras ella o sus hijas (delegadas) trabajan.
 *  - En revisión cuando su resultado ya está y no queda ninguna hija abierta.
 *  - Lo demás se respeta: cerrada, bloqueada, ejecutándose o en cola, esperando una respuesta, con respuestas nuevas que
 *    todavía no ha leído (vuelve a «Por hacer» para continuar) o con un plan aprobado que va a ejecutar.
 */

const OPEN = ['todo', 'in_progress'];

const lastRun = (db, ticketId) => db.prepare("SELECT * FROM runs WHERE ticket_id = ? AND status != 'running' ORDER BY started_at DESC LIMIT 1").get(ticketId);
const busy = (db, ticketId) => !!db.prepare("SELECT 1 AS x FROM runs WHERE ticket_id = ? AND status = 'running'").get(ticketId)
  || !!db.prepare("SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status IN ('queued', 'running')").get(ticketId);
const waits = (db, ticketId) => Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND wait = 1 AND status = 'pending'").get(ticketId).n) > 0;
/** Respuestas (de agentes o de la persona) que llegaron después de su última ejecución: tiene que continuar con ellas. */
const unread = (db, ticketId, since) => !!db.prepare("SELECT 1 AS x FROM messages WHERE ticket_id = ? AND wait = 1 AND status = 'answered' AND answered_at > ?").get(ticketId, since);
const openChildren = (db, ticketId) => Number(db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE parent_id = ? AND status IN (${OPEN.map(() => '?').join(', ')})`).get(ticketId, ...OPEN).n);
const approvedPlan = (db, ticketId) => !!db.prepare("SELECT 1 AS x FROM approvals WHERE ticket_id = ? AND status = 'approved'").get(ticketId);

/**
 * El estado que le toca a una tarea con resultado, o null si no hay que tocarla. `canAct`: si este equipo puede ejecutar
 * un plan aprobado (sin aislamiento no puede: el plan aprobado no la deja en «Por hacer» para siempre).
 */
export function settledStatus(db, ticket, { canAct = true } = {}) {
  if (!ticket || !['todo', 'in_progress', 'review'].includes(ticket.status)) return null;
  if (busy(db, ticket.id) || waits(db, ticket.id)) return null;
  const run = lastRun(db, ticket.id);
  if (!run || run.status !== 'succeeded') return null;
  if (unread(db, ticket.id, run.finished_at ?? run.started_at)) return null;
  if (ticket.status === 'todo' && canAct && approvedPlan(db, ticket.id)) return null;
  const want = openChildren(db, ticket.id) ? 'in_progress' : 'review';
  return want === ticket.status ? null : want;
}

/** Tras terminar (o cerrar) una tarea: sus padres se ponen al día, hacia arriba. Devuelve los cambios [{ id, from, to }]. */
export function rollupParents(db, ticketId, { canAct = true, now = Date.now() } = {}) {
  const changes = [];
  let t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  for (let i = 0; t?.parent_id && i < 10; i += 1) {
    const p = db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.parent_id);
    if (!p) break;
    const to = settledStatus(db, p, { canAct });
    if (to) {
      db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(to, now, p.id);
      logEvent(db, { actor: 'system', type: 'ticket_rollup', entity_type: 'ticket', entity_id: p.id, project_id: p.project_id, detail: { from: p.status, to, child: t.id } });
      changes.push({ id: p.id, from: p.status, to });
    }
    t = p;
  }
  return changes;
}

const REPAIR_KEY = 'work_stuck_repair_v1';

/**
 * Una vez por instalación (app_settings «work_stuck_repair_v1»): las tareas de los proyectos de trabajo que se quedaron en
 * «Por hacer» tras aprobarse solas (no se podían ejecutar sin aislamiento y el latido las reintentaba sin parar), o cuyo
 * padre no avanzó al terminar sus hijas.
 *  - Con resultado y sin nada nuevo que leer: pasan a «En revisión» (o «En marcha» si les queda alguna hija abierta).
 *    Nunca se vuelven a ejecutar: sería repetir trabajo ya hecho.
 *  - Con respuestas que no llegó a leer, o sin ninguna ejecución buena: siguen en «Por hacer» y se devuelven para encolar.
 * Las más profundas primero, para que sus padres se calculen con ellas ya al día. Devuelve { settled, requeue, skipped }.
 * Idempotente: con la marca puesta no hace nada; sin ella (force), lo ya arreglado no cambia.
 */
export function repairStuckWork(db, { canAct = false, force = false, now = Date.now() } = {}) {
  const out = { settled: [], requeue: [], skipped: false };
  if (!force && db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(REPAIR_KEY)) return { ...out, skipped: true };
  const rows = db.prepare(`WITH RECURSIVE sub(id, depth) AS (
      SELECT id, 0 FROM tickets WHERE work_id IS NOT NULL AND parent_id IS NULL
      UNION SELECT t.id, sub.depth + 1 FROM tickets t JOIN sub ON t.parent_id = sub.id WHERE sub.depth < 10
    ) SELECT t.*, MAX(sub.depth) AS depth FROM tickets t JOIN sub ON sub.id = t.id
      WHERE t.status IN ('todo', 'in_progress') AND t.assignee_id IS NOT NULL
      GROUP BY t.id ORDER BY depth DESC, t.created_at`).all();
  const note = getPrompt(db, 'tickets.accion_sin_aislamiento');
  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(row.id);
      if (busy(db, t.id) || waits(db, t.id)) continue;
      const run = lastRun(db, t.id);
      const done = run?.status === 'succeeded';
      if (!done || unread(db, t.id, run.finished_at ?? run.started_at)) {
        if (t.status === 'todo' && !(done && approvedPlan(db, t.id) && !canAct)) out.requeue.push(t.id);
        else if (t.status === 'todo' && done) {
          // Tiene respuestas nuevas pero su plan aprobado no se puede ejecutar aquí: se queda para revisar, sin reintentos.
          db.prepare("UPDATE tickets SET status = 'review', updated_at = ? WHERE id = ?").run(now, t.id);
          db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, t.assignee_id, note, now);
          out.settled.push({ id: t.id, from: t.status, to: 'review' });
        }
        continue;
      }
      const to = settledStatus(db, t, { canAct });
      if (!to) continue;
      db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(to, now, t.id);
      if (t.status === 'todo' && approvedPlan(db, t.id) && !canAct) {
        db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, t.assignee_id, note, now);
      }
      out.settled.push({ id: t.id, from: t.status, to });
    }
    db.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'system') ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(REPAIR_KEY, JSON.stringify({ settled: out.settled.length, requeue: out.requeue.length, at: now }), now);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  if (out.settled.length || out.requeue.length) logEvent(db, { actor: 'system', type: 'work_stuck_repair', detail: { settled: out.settled.length, requeue: out.requeue.length } });
  return out;
}
