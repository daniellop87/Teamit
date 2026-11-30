import { cancelLive } from './approvals.js';
import { onAuditTicketDone } from './audit.js';
import { logEvent } from './events.js';
import { feedbackMemories } from './memory.js';
import { recordSkillOutcome } from './skills.js';
import { retireIfFinished } from './subagents.js';

/**
 * Veredicto humano sobre el trabajo de un ticket. Es la senal con la que el sistema aprende:
 *  - good (el ticket se cierra tras revision): se refuerzan los recuerdos usados y las habilidades ejercitadas,
 *    y el enrutador anota que ese nivel de modelo acierta en ese tipo de tarea.
 *  - bad (una persona lo devuelve a "Por hacer"/"Bloqueado" desde revision): se debilitan.
 * Solo cuenta la ultima ejecucion correcta sin veredicto. Devuelve true si se aplico.
 */
export function applyVerdict(db, ticketId, good, actor = 'system') {
  const run = db
    .prepare("SELECT * FROM runs WHERE ticket_id = ? AND status = 'succeeded' AND outcome IS NULL ORDER BY started_at DESC LIMIT 1")
    .get(ticketId);
  if (!run) return false;
  db.prepare('UPDATE runs SET outcome = ? WHERE id = ?').run(good ? 'good' : 'bad', run.id);
  feedbackMemories(db, run.id, good);
  recordSkillOutcome(db, run.agent_id, JSON.parse(run.skills), good);
  const ticket = db.prepare('SELECT project_id FROM tickets WHERE id = ?').get(ticketId);
  logEvent(db, { actor, type: good ? 'verdict_good' : 'verdict_bad', entity_type: 'run', entity_id: run.id, project_id: ticket?.project_id ?? null, detail: { agent: run.agent_id, model: run.model } });
  return true;
}

/** Reacciona a un cambio de estado hecho por una persona: veredicto y retirada de subagentes que terminaron. */
export function onTicketStatusChange(db, ticket, oldStatus, newStatus, actor) {
  if (oldStatus === newStatus) return;
  if (newStatus === 'done' || (oldStatus === 'review' && newStatus !== 'review')) cancelLive(db, ticket.id, `Ticket pasado a ${newStatus} por una persona`, actor);
  if (newStatus === 'done') {
    applyVerdict(db, ticket.id, true, actor);
    onAuditTicketDone(db, ticket, actor);
    if (ticket.assignee_id && retireIfFinished(db, ticket.assignee_id)) {
      logEvent(db, { actor: 'system', type: 'subagent_retired', entity_type: 'agent', entity_id: ticket.assignee_id, project_id: ticket.project_id });
    }
  } else if (oldStatus === 'review' && (newStatus === 'todo' || newStatus === 'blocked' || newStatus === 'backlog')) {
    applyVerdict(db, ticket.id, false, actor);
  }
}
