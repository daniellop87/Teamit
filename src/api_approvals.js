import { recordUndo } from './undo.js';
import { randomUUID } from 'node:crypto';
import { ApprovalError, approve, getApproval, reject, reopen, revoke } from './approvals.js';
import { applyVerdict } from './learning.js';

/** Rutas de aprobaciones. Aprobar, rechazar o revocar exige ser administrador o responsable del proyecto. */
export async function approvalsApi({ db, req, res, url, user, parts, h, access, env }) {
  const [resource, id, sub] = parts;
  if (resource !== 'approvals') return false;
  const actor = `user:${user.username}`;

  if (!id && req.method === 'GET') {
    const where = [];
    const args = [];
    for (const [param, col] of [['status', 'a.status'], ['project_id', 'a.project_id'], ['ticket_id', 'a.ticket_id']]) {
      if (url.searchParams.get(param)) { where.push(`${col} = ?`); args.push(url.searchParams.get(param)); }
    }
    const scope = access.sql('a.project_id');
    const rows = db
      .prepare(
        `SELECT a.id, a.ticket_id, a.project_id, a.agent_id, a.status, a.decided_by, a.decided_at, a.note, a.expires_at, a.created_at,
                substr(a.plan_text, 1, 600) AS plan_preview, t.title AS ticket_title
         FROM approvals a JOIN tickets t ON t.id = a.ticket_id
         WHERE ${scope.clause} ${where.length ? 'AND ' + where.join(' AND ') : ''} ORDER BY a.created_at DESC LIMIT 200`,
      )
      .all(...scope.args, ...args);
    h.send(res, 200, rows);
    return true;
  }
  if (id && !sub && req.method === 'GET') {
    h.send(res, 200, getApproval(db, id));
    return true;
  }
  if (id && req.method === 'POST' && ['approve', 'reject', 'revoke'].includes(sub)) {
    const a = getApproval(db, id);
    if (!access.isManager(a.project_id)) throw new h.HttpError(403, 'Solo los administradores y responsables del proyecto deciden sobre las acciones');
    const body = await h.readJson(req);
    if (sub === 'approve') {
      const done = approve(db, id, actor, body.note, env);
      if (body.run !== false) {
        try {
          h.jobs.enqueue(a.ticket_id, actor);
        } catch (err) {
          reopen(db, id); // si no se puede lanzar la ejecucion, no queda una aprobacion suelta
          throw new ApprovalError(`No se pudo lanzar la ejecución: ${err.message}`);
        }
      }
      applyVerdict(db, a.ticket_id, true, actor); // el plan era bueno: refuerza lo aprendido
      h.send(res, 200, done);
      return true;
    }
    if (sub === 'reject') {
      const done = reject(db, id, actor, body.reason);
      const now = Date.now();
      const tk = db.prepare('SELECT title, status FROM tickets WHERE id = ?').get(a.ticket_id);
      db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ?").run(now, a.ticket_id);
      const commentId = randomUUID();
      db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(commentId, a.ticket_id, 'humano', `Plan rechazado por ${user.username}: ${String(body.reason).trim()}`, now);
      recordUndo(db, { user, kind: 'approval_reject', entityId: id, title: tk?.title, data: { ticket_id: a.ticket_id, ticket_status: tk?.status, comment_id: commentId }, projectId: a.project_id });
      applyVerdict(db, a.ticket_id, false, actor);
      h.send(res, 200, done);
      return true;
    }
    h.send(res, 200, revoke(db, id, actor, body.reason));
    return true;
  }
  return false;
}
