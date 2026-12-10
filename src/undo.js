import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';

/**
 * Deshacer. Lo que una persona decide (descartar o posponer un aviso, encargarlo, mover una tarea, responder a un agente,
 * rechazar un plan, descartar un cambio o una propuesta) se puede deshacer durante unos minutos, mientras nada haya
 * avanzado a partir de esa decisión. Lo que ya tocó un sistema real (aprobar un plan que se ejecutó, aplicar un cambio)
 * no se puede deshacer desde aquí, y se dice.
 */

export const UNDO_WINDOW_MS = 15 * 60_000;

export class UndoError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

const LABELS = {
  watch_dismiss: 'Descartaste un aviso', watch_snooze: 'Pospusiste un aviso', watch_accept: 'Encargaste un aviso al equipo',
  change_dismiss: 'Descartaste un cambio propuesto', change_redirect: 'Pediste otra cosa en lugar de un cambio', chat_dismiss: 'Descartaste una propuesta del IT Manager',
  ticket_status: 'Moviste una tarea', answer: 'Respondiste a un agente', approval_reject: 'Rechazaste un plan',
};

/** Apunta una decisión que se puede deshacer. `title` es de qué trata (el aviso, la tarea...). */
export function recordUndo(db, { user, kind, entityId, title = '', data = {}, projectId = null, now = Date.now() }) {
  const id = randomUUID();
  const label = `${LABELS[kind] ?? 'Cambio'}${title ? `: «${String(title).slice(0, 120)}»` : ''}`;
  db.prepare('INSERT INTO undo_log (id, username, kind, entity_id, label, data, project_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, user.username, kind, entityId, label, JSON.stringify(data), projectId, now);
  return id;
}

/** Lo que esta persona todavía puede deshacer, lo más reciente primero. */
export function listUndo(db, user, { now = Date.now(), limit = 20 } = {}) {
  return db.prepare('SELECT id, kind, entity_id, label, created_at, undone_at FROM undo_log WHERE username = ? AND created_at > ? ORDER BY created_at DESC LIMIT ?')
    .all(user.username, now - UNDO_WINDOW_MS, Math.min(Math.max(Number(limit) || 20, 1), 100))
    .map((u) => ({ ...u, can_undo: !u.undone_at, expires_at: u.created_at + UNDO_WINDOW_MS }));
}

const one = (db, sql, ...args) => db.prepare(sql).get(...args);
const changed = (r) => Number(r.changes) === 1;

/** Cada decisión sabe volver atrás, y comprueba antes que nada ha avanzado desde entonces. */
const REVERT = {
  watch_dismiss(db, u) {
    const r = db.prepare("UPDATE watch_items SET status = 'new', decided_at = NULL, decided_by = NULL WHERE id = ? AND status = 'dismissed'").run(u.entity_id);
    if (!changed(r)) throw new UndoError('Este aviso ya no está descartado');
  },
  watch_snooze(db, u, d) {
    const r = db.prepare("UPDATE watch_items SET snoozed_until = ?, reminded_at = ?, snooze_count = MAX(snooze_count - 1, 0) WHERE id = ? AND status = 'new'")
      .run(d.snoozed_until ?? null, d.reminded_at ?? null, u.entity_id);
    if (!changed(r)) throw new UndoError('Este aviso ya está decidido');
  },
  watch_accept(db, u, d, { worker }) {
    const ids = d.ticket_ids ?? [];
    // Solo si el equipo aún no ha empezado: nada ejecutado ni en marcha.
    for (const tid of ids) {
      if (one(db, "SELECT 1 AS x FROM runs WHERE ticket_id = ?", tid) || one(db, "SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status = 'running'", tid)) {
        throw new UndoError('El equipo ya ha empezado a trabajar en esto: ya no se puede deshacer. Cancela las tareas desde el tablero.');
      }
    }
    for (const tid of ids) {
      if (worker) worker.cancel(tid, `undo:${u.username}`);
      db.prepare("DELETE FROM jobs WHERE ticket_id = ? AND status IN ('queued', 'cancelled')").run(tid);
      db.prepare('DELETE FROM tickets WHERE id = ?').run(tid);
    }
    const r = db.prepare("UPDATE watch_items SET status = 'new', decided_at = NULL, decided_by = NULL, result = '{}' WHERE id = ? AND status = 'accepted'").run(u.entity_id);
    if (!changed(r)) throw new UndoError('Este aviso ya no está encargado');
  },
  change_dismiss(db, u) {
    const r = db.prepare("UPDATE connector_actions SET status = 'proposed', decided_at = NULL, decided_by = NULL WHERE id = ? AND status = 'dismissed'").run(u.entity_id);
    if (!changed(r)) throw new UndoError('Este cambio ya no está descartado');
  },
  // «Pedir otra cosa»: solo mientras el agente no se haya puesto con tu indicación (después ya la ha leído).
  change_redirect(db, u, d) {
    if (one(db, "SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status = 'running'", d.ticket_id)
      || one(db, 'SELECT 1 AS x FROM runs WHERE ticket_id = ? AND started_at >= ?', d.ticket_id, d.at ?? u.created_at)) {
      throw new UndoError('El agente ya está trabajando con tu indicación: ya no se puede deshacer');
    }
    const r = db.prepare("UPDATE connector_actions SET status = 'proposed', note = '', decided_at = NULL, decided_by = NULL WHERE id = ? AND status = 'redirected'").run(u.entity_id);
    if (!changed(r)) throw new UndoError('Este cambio ya no está pendiente de tu indicación');
    if (d.job_id) {
      if (d.job_new) db.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'").run(Date.now(), d.job_id);
      else db.prepare("UPDATE jobs SET redirect_from = NULL WHERE id = ? AND status = 'queued'").run(d.job_id);
    }
    if (d.comment_id) db.prepare('DELETE FROM ticket_comments WHERE id = ?').run(d.comment_id);
  },
  chat_dismiss(db, u) {
    const r = db.prepare("UPDATE chat_actions SET status = 'proposed', decided_at = NULL, decided_by = NULL WHERE id = ? AND status = 'dismissed'").run(u.entity_id);
    if (!changed(r)) throw new UndoError('Esta propuesta ya no está descartada');
  },
  ticket_status(db, u, d, { worker }) {
    const t = one(db, 'SELECT status FROM tickets WHERE id = ?', u.entity_id);
    if (!t) throw new UndoError('La tarea ya no existe', 404);
    if (t.status !== d.to) throw new UndoError('La tarea ha cambiado desde entonces');
    if (one(db, "SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status = 'running'", u.entity_id)) throw new UndoError('Un agente está trabajando en esta tarea ahora mismo');
    if (worker) worker.cancel(u.entity_id, `undo:${u.username}`);
    db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(d.from, Date.now(), u.entity_id);
  },
  answer(db, u, d, { worker }) {
    const m = one(db, "SELECT * FROM messages WHERE id = ? AND kind = 'pregunta'", u.entity_id);
    if (!m || m.status !== 'answered') throw new UndoError('Esta respuesta ya no se puede retirar');
    if (one(db, 'SELECT 1 AS x FROM runs WHERE ticket_id = ? AND started_at >= ?', m.ticket_id, m.answered_at)
      || one(db, "SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status = 'running'", m.ticket_id)) {
      throw new UndoError('El agente ya ha leído tu respuesta y ha seguido trabajando');
    }
    if (worker) worker.cancel(m.ticket_id, `undo:${u.username}`);
    db.prepare("UPDATE messages SET status = 'pending', answer = NULL, answered_at = NULL WHERE id = ?").run(m.id);
    if (d.comment_id) db.prepare('DELETE FROM ticket_comments WHERE id = ?').run(d.comment_id);
    if (d.resumed) db.prepare("UPDATE tickets SET status = 'in_progress', updated_at = ? WHERE id = ? AND status = 'todo'").run(Date.now(), m.ticket_id);
  },
  approval_reject(db, u, d) {
    const r = db.prepare("UPDATE approvals SET status = 'pending', decided_by = NULL, decided_at = NULL, note = NULL WHERE id = ? AND status = 'rejected'").run(u.entity_id);
    if (!changed(r)) throw new UndoError('Este plan ya no está rechazado');
    if (d.ticket_id) {
      db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ? AND status = ?').run(d.ticket_status ?? 'review', Date.now(), d.ticket_id, 'todo');
      if (d.comment_id) db.prepare('DELETE FROM ticket_comments WHERE id = ?').run(d.comment_id);
    }
  },
};

/** Deshace una decisión de esta persona. */
export function undo(db, id, user, { worker = null, now = Date.now() } = {}) {
  const u = one(db, 'SELECT * FROM undo_log WHERE id = ?', id);
  if (!u || u.username !== user.username) throw new UndoError('No encontrado', 404);
  if (u.undone_at) throw new UndoError('Ya está deshecho');
  if (u.created_at + UNDO_WINDOW_MS < now) throw new UndoError('Ha pasado demasiado tiempo para deshacerlo');
  const fn = REVERT[u.kind];
  if (!fn) throw new UndoError('Esto no se puede deshacer');
  db.exec('BEGIN');
  try {
    fn(db, u, JSON.parse(u.data || '{}'), { worker });
    db.prepare('UPDATE undo_log SET undone_at = ? WHERE id = ?').run(now, id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  logEvent(db, { actor: `user:${user.username}`, type: 'undone', entity_type: u.kind, entity_id: u.entity_id, project_id: u.project_id, detail: { label: u.label } });
  return { ...u, undone_at: now };
}

/** /api/undo: lo que puedes deshacer, y deshacerlo. */
export async function undoApi({ db, req, res, user, parts, h, worker }) {
  const [resource, id, sub] = parts;
  if (resource !== 'undo') return false;
  try {
    if (!id && req.method === 'GET') { h.send(res, 200, listUndo(db, user)); return true; }
    if (id && !sub && req.method === 'POST') { h.send(res, 200, undo(db, id, user, { worker })); return true; }
  } catch (err) {
    if (err instanceof UndoError) throw new h.HttpError(err.status, err.message);
    throw err;
  }
  return false;
}
