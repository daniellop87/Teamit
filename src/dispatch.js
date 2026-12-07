import { runnable } from './runner.js';

/**
 * Pone a trabajar al equipo en unos tickets recién creados (los que tienen agente asignado y pueden ejecutarse),
 * sin esperar al latido automático. Devuelve cuántos han empezado y por qué no los demás.
 */
export function startTickets(db, worker, ids) {
  const out = { started: 0, waiting: [] };
  if (!worker) return out;
  for (const id of ids) {
    const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
    if (!t || !t.assignee_id || t.status !== 'todo') continue;
    const r = runnable(db, t);
    if (!r.ok) { out.waiting.push({ id, reason: String(r.reason).slice(0, 300) }); continue; }
    try {
      worker.enqueue(id, 'system');
      out.started += 1;
    } catch (err) {
      out.waiting.push({ id, reason: String(err.message).slice(0, 300) });
    }
  }
  return out;
}
