import { randomUUID } from 'node:crypto';

const listeners = new Set();
/** Suscripcion a los eventos que se registran (notificaciones...). Devuelve la funcion para darse de baja. */
export function onEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Registro de auditoria. `dedupeMs` evita repetir el mismo evento sobre la misma entidad
 * (util para avisos que un latido repetiria en cada vuelta).
 */
export function logEvent(db, { actor = 'system', type, entity_type = null, entity_id = null, project_id = null, detail = {}, dedupeMs = 0 }) {
  if (dedupeMs) {
    const recent = db
      .prepare('SELECT 1 AS x FROM events WHERE type = ? AND entity_id IS ? AND actor = ? AND at > ?')
      .get(type, entity_id, actor, Date.now() - dedupeMs);
    if (recent) return null;
  }
  const id = randomUUID();
  db.prepare(
    'INSERT INTO events (id, at, actor, type, entity_type, entity_id, project_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, Date.now(), actor, type, entity_type, entity_id, project_id, JSON.stringify(detail).slice(0, 4000));
  const event = { id, at: Date.now(), actor, type, entity_type, entity_id, project_id, detail };
  for (const fn of listeners) {
    try { fn(event); } catch { /* un suscriptor nunca debe romper el registro */ }
  }
  return id;
}

export const publicEvent = (e) => ({ ...e, detail: JSON.parse(e.detail) });
