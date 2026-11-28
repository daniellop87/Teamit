import { createHash, randomUUID } from 'node:crypto';
import { logEvent } from './events.js';

export class ApprovalError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

const sha = (t) => createHash('sha256').update(t).digest('hex');
export const ticketHash = (t) => sha(`${t.title}\n${t.description ?? ''}`);
export const approvalTtlMs = (env = process.env) => Number(env.TEAMIT_APPROVAL_TTL_HOURS ?? 24) * 3_600_000;
const ACTION_MODES = ['acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];

/** Modo de permisos con el que se ejecuta lo APROBADO (nunca se usa sin una aprobacion). */
export function actionMode(env = process.env) {
  const m = env.TEAMIT_ACTION_MODE ?? 'acceptEdits';
  return ACTION_MODES.includes(m) ? m : 'acceptEdits';
}

/** Un ticket es candidato a aprobacion si es trabajo normal (no auditoria ni respuesta a una consulta) de un proyecto con acciones permitidas. */
export function needsApproval(db, ticket, project, isAudit) {
  if (!project?.allow_actions || isAudit || ticket.kind !== 'work') return false;
  return !db.prepare('SELECT 1 AS x FROM messages WHERE consulta_ticket_id = ?').get(ticket.id);
}

const live = (db, ticketId) => db.prepare("SELECT * FROM approvals WHERE ticket_id = ? AND status IN ('pending', 'approved') ORDER BY created_at DESC").all(ticketId);

/** Anula las aprobaciones vivas de un ticket (un plan nuevo, un cambio del ticket o su cierre las sustituyen). */
export function cancelLive(db, ticketId, note, actor = 'system') {
  const rows = live(db, ticketId);
  for (const a of rows) {
    db.prepare("UPDATE approvals SET status = 'cancelled', note = COALESCE(note, ?), decided_at = COALESCE(decided_at, ?) WHERE id = ?").run(note, Date.now(), a.id);
    logEvent(db, { actor, type: 'approval_cancelled', entity_type: 'approval', entity_id: a.id, project_id: a.project_id, detail: { note } });
  }
  return rows.length;
}

/** Crea la aprobacion pendiente a partir del plan que acaba de proponer un agente (sustituye a las anteriores). */
export function requestApproval(db, { ticket, runId, plan }) {
  cancelLive(db, ticket.id, 'Sustituida por un plan nuevo');
  const id = randomUUID();
  const text = String(plan || '(el agente no describio las acciones)').slice(0, 20000);
  db.prepare(
    `INSERT INTO approvals (id, ticket_id, project_id, agent_id, plan_run_id, plan_text, plan_hash, ticket_hash, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(id, ticket.id, ticket.project_id, ticket.assignee_id, runId, text, sha(text), ticketHash(ticket), Date.now());
  logEvent(db, { actor: `agent:${ticket.assignee_id}`, type: 'approval_requested', entity_type: 'approval', entity_id: id, project_id: ticket.project_id, detail: { ticket: ticket.id } });
  return id;
}

/**
 * La aprobacion con la que se puede actuar AHORA en este ticket, o null. Debe estar aprobada, no caducada, el ticket
 * no puede haber cambiado desde que se propuso el plan y el plan almacenado debe seguir intacto. Las que ya no valen
 * se marcan como caducadas.
 */
export function findUsableApproval(db, ticket, env = process.env, now = Date.now()) {
  for (const a of live(db, ticket.id).filter((x) => x.status === 'approved')) {
    const tampered = sha(a.plan_text) !== a.plan_hash;
    const changed = a.ticket_hash !== ticketHash(ticket);
    if (a.expires_at < now || changed || tampered) {
      db.prepare("UPDATE approvals SET status = 'expired', note = COALESCE(note, ?) WHERE id = ?").run(
        tampered ? 'El plan almacenado no coincide con el aprobado' : changed ? 'El ticket cambio despues de proponer el plan' : 'Caducada', a.id,
      );
      logEvent(db, { actor: 'system', type: 'approval_expired', entity_type: 'approval', entity_id: a.id, project_id: a.project_id, detail: { changed, tampered } });
      continue;
    }
    return a;
  }
  return null;
}

/** La aprobacion se gasta al empezar a actuar (aunque la ejecucion falle, hace falta un plan nuevo). */
export function consumeApproval(db, approval, runId) {
  db.prepare("UPDATE approvals SET status = 'consumed', consumed_run_id = ?, consumed_at = ? WHERE id = ? AND status = 'approved'").run(runId, Date.now(), approval.id);
  logEvent(db, { actor: 'system', type: 'approval_consumed', entity_type: 'approval', entity_id: approval.id, project_id: approval.project_id, detail: { run: runId } });
}

const get = (db, id) => {
  const a = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
  if (!a) throw new ApprovalError('Aprobacion no encontrada', 404);
  return a;
};

/** Una persona con permiso (admin o responsable del proyecto) aprueba el plan. */
export function approve(db, id, actor, note, env = process.env) {
  const a = get(db, id);
  if (a.status !== 'pending') throw new ApprovalError(`Esta aprobacion ya esta ${a.status}`);
  const project = db.prepare('SELECT allow_actions FROM projects WHERE id = ?').get(a.project_id);
  if (!project?.allow_actions) throw new ApprovalError('El proyecto ya no permite acciones');
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(a.ticket_id);
  if (ticketHash(ticket) !== a.ticket_hash) throw new ApprovalError('El ticket cambio despues de proponer el plan: pide uno nuevo');
  db.prepare("UPDATE approvals SET status = 'approved', decided_by = ?, decided_at = ?, note = ?, expires_at = ? WHERE id = ?").run(
    actor, Date.now(), String(note ?? '').slice(0, 1000), Date.now() + approvalTtlMs(env), id,
  );
  logEvent(db, { actor, type: 'approval_approved', entity_type: 'approval', entity_id: id, project_id: a.project_id, detail: { ticket: a.ticket_id, plan_hash: a.plan_hash.slice(0, 12) } });
  return get(db, id);
}

/** Devuelve la aprobacion a "pendiente" (si no se pudo lanzar la ejecucion tras aprobar). */
export function reopen(db, id) {
  db.prepare("UPDATE approvals SET status = 'pending', decided_by = NULL, decided_at = NULL, expires_at = NULL WHERE id = ? AND status = 'approved'").run(id);
}

export function reject(db, id, actor, reason) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length < 5) throw new ApprovalError('Indica el motivo del rechazo (minimo 5 caracteres)', 400);
  const a = get(db, id);
  if (a.status !== 'pending') throw new ApprovalError(`Esta aprobacion ya esta ${a.status}`);
  db.prepare("UPDATE approvals SET status = 'rejected', decided_by = ?, decided_at = ?, note = ? WHERE id = ?").run(actor, Date.now(), why.slice(0, 1000), id);
  logEvent(db, { actor, type: 'approval_rejected', entity_type: 'approval', entity_id: id, project_id: a.project_id, detail: { ticket: a.ticket_id } });
  return get(db, id);
}

export function revoke(db, id, actor, reason) {
  const a = get(db, id);
  if (a.status !== 'approved') throw new ApprovalError('Solo se puede revocar una aprobacion vigente que aun no se ha usado');
  db.prepare("UPDATE approvals SET status = 'revoked', decided_by = ?, decided_at = ?, note = ? WHERE id = ?").run(actor, Date.now(), String(reason ?? 'Revocada').slice(0, 1000), id);
  logEvent(db, { actor, type: 'approval_revoked', entity_type: 'approval', entity_id: id, project_id: a.project_id });
  return get(db, id);
}

export const getApproval = get;
