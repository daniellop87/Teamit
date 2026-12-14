import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { RunError, abortAll, cancelRun, runTicket } from './runner.js';

const PRIORITY = { urgent: 0, high: 1, medium: 2, low: 3 };

/**
 * Cola de ejecuciones en segundo plano.
 *  - Persistente: los trabajos viven en la tabla `jobs`; al arrancar se retoman los pendientes.
 *  - Concurrencia limitada (TEAMIT_CONCURRENCY, 3 por defecto) y como mucho un ticket por agente a la vez.
 *  - Orden: primero la prioridad del ticket (urgente antes que baja), luego el orden de llegada.
 *  - Un trabajo que falla antes de ejecutar (puerta de auditoria, presupuesto, agente retirado...) queda como
 *    'failed' con el motivo y el ticket no se toca.
 * No usa temporizadores propios: trabaja cuando llega un trabajo o termina otro. Si hay trabajos pendientes
 * pero ninguno puede empezar (el agente esta ocupado por otra via), vuelve a mirar en 2 segundos.
 */
export function createWorker(db, runtime, { concurrency = Number(process.env.TEAMIT_CONCURRENCY ?? 3), fetch: fetchImpl, bus, vault = null, vms = null } = {}) {
  const running = new Map(); // jobId -> { promise, ticketId }
  const cancelling = new Set(); // ticketId con cancelacion pedida
  let stopped = false;
  let retry = null;

  const emit = (type, job) => bus?.emit('event', { type, job_id: job?.id, ticket_id: job?.ticket_id });
  const getJob = (id) => db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);

  // redirectFrom: el cambio propuesto que una persona ha cambiado por otra cosa («Pedir otra cosa»). Esa ejecución lleva su
  // indicación y solo puede proponer. Si ya hay una en cola, la indicación va en ella; si hay una en marcha, va en la siguiente.
  function enqueue(ticketId, by = 'system', { redirectFrom = null } = {}) {
    const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
    if (!ticket) throw new RunError('Ticket no encontrado', 404);
    if (!ticket.assignee_id) throw new RunError('El ticket no tiene agente asignado', 409);
    if (ticket.status === 'done') throw new RunError('El ticket ya esta cerrado', 409);
    const queued = db.prepare("SELECT * FROM jobs WHERE ticket_id = ? AND status = 'queued'").get(ticketId);
    if (queued && redirectFrom) {
      db.prepare('UPDATE jobs SET redirect_from = ? WHERE id = ?').run(redirectFrom, queued.id);
      return { job: getJob(queued.id), existing: true };
    }
    const existing = queued ?? db.prepare("SELECT * FROM jobs WHERE ticket_id = ? AND status = 'running'").get(ticketId);
    if (existing && !redirectFrom) return { job: existing, existing: true };
    const id = randomUUID();
    db.prepare('INSERT INTO jobs (id, ticket_id, status, priority, enqueued_by, enqueued_at, redirect_from) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id, ticketId, 'queued', PRIORITY[ticket.priority] ?? 2, by, Date.now(), redirectFrom,
    );
    const job = getJob(id);
    emit('job_queued', job);
    queueMicrotask(pump);
    return { job, existing: false };
  }

  function pump() {
    if (stopped) return;
    if (retry) { clearTimeout(retry); retry = null; }
    while (running.size < concurrency) {
      const busy = new Set([...running.values()].map((r) => r.agent));
      const next = db
        .prepare(
          `SELECT j.*, t.assignee_id AS agent FROM jobs j JOIN tickets t ON t.id = j.ticket_id
           WHERE j.status = 'queued' ORDER BY j.priority, j.enqueued_at`,
        )
        .all()
        .find((j) => !busy.has(j.agent) && !db.prepare("SELECT 1 AS x FROM runs WHERE agent_id = ? AND status = 'running'").get(j.agent));
      if (!next) break;
      start(next);
    }
    const waiting = Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'").get().n);
    if (waiting && running.size < concurrency) {
      retry = setTimeout(pump, 2000);
      retry.unref();
    }
  }

  function start(job) {
    db.prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), job.id);
    emit('job_started', job);
    const promise = (async () => {
      let status = 'done';
      let error = null;
      let runId = null;
      let followUp = false;
      let more = false; // hizo cambios con conectores: sigue con sus resultados
      let resumed = []; // tickets que esperaban la respuesta de este (una consulta) y ya pueden continuar
      try {
        const redirectFrom = getJob(job.id)?.redirect_from ?? null; // se lee al empezar: puede haberse añadido o quitado en la cola
        const r = await runTicket(db, runtime, job.ticket_id, { fetch: fetchImpl, vault, vms, redirectFrom });
        runId = r.runId;
        if (r.auto_approved) followUp = true;
        if (r.continue_with_results) more = true;
        resumed = Array.isArray(r.resumed) ? r.resumed : [];
      } catch (err) {
        status = 'failed';
        error = err.message;
        logEvent(db, { actor: 'system', type: 'job_failed', entity_type: 'ticket', entity_id: job.ticket_id, detail: { error: String(error).slice(0, 300) }, dedupeMs: 60_000 });
      }
      if (cancelling.delete(job.ticket_id)) status = 'cancelled';
      db.prepare('UPDATE jobs SET status = ?, finished_at = ?, run_id = ?, error = ? WHERE id = ?').run(status, Date.now(), runId, error, job.id);
      running.delete(job.id);
      emit(`job_${status}`, job);
      // Plan aprobado solo por la autonomía del proyecto: ahora actúa.
      if (followUp && status === 'done') { try { enqueue(job.ticket_id, 'autonomia'); } catch { /* queda en «Por hacer» */ } }
      // Cambios hechos (por una regla, la autonomía o un plan aprobado): el agente sigue con lo que devolvieron.
      if (more && status === 'done') { try { enqueue(job.ticket_id, 'resultados'); } catch { /* queda en «Por hacer» */ } }
      // Quien preguntó ya tiene su respuesta: sigue enseguida, sin esperar al latido.
      for (const id of resumed) { try { enqueue(id, 'consulta'); } catch { /* queda en «Por hacer» */ } }
      pump();
    })();
    running.set(job.id, { promise, ticketId: job.ticket_id, agent: job.agent });
  }

  /** Cancela un ticket: si su trabajo esta en cola se descarta; si esta ejecutandose se aborta el agente. */
  function cancel(ticketId, by = 'system') {
    let did = false;
    const queued = db.prepare("SELECT * FROM jobs WHERE ticket_id = ? AND status = 'queued'").all(ticketId);
    for (const j of queued) {
      db.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(Date.now(), j.id);
      emit('job_cancelled', j);
      did = true;
    }
    if (cancelRun(ticketId, `cancelada por ${by}`)) {
      cancelling.add(ticketId);
      did = true;
    }
    if (did) logEvent(db, { actor: by, type: 'run_cancelled', entity_type: 'ticket', entity_id: ticketId });
    return did;
  }

  /** Apagado ordenado: no empieza nada nuevo, aborta lo que esta en marcha y espera (hasta `waitMs`) a que se registre. */
  async function shutdown(waitMs = 5000) {
    stopped = true;
    if (retry) clearTimeout(retry);
    abortAll('apagado del servidor');
    await Promise.race([Promise.allSettled([...running.values()].map((r) => r.promise)), new Promise((r) => setTimeout(r, waitMs).unref())]);
  }

  /** Cuenta de la cola para el panel. */
  const status = () => ({
    concurrency,
    queued: Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'").get().n),
    running: Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'").get().n),
  });

  // Retoma lo que quedo en cola antes de un reinicio.
  queueMicrotask(pump);
  return { enqueue, cancel, pump, shutdown, status, getJob };
}
