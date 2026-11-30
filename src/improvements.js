import { randomUUID } from 'node:crypto';

import { assertSafeUrl, canSendSecret } from './netsafe.js';

const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
export const IMPROVEMENT_STATUSES = ['open', 'accepted', 'rejected', 'done'];
const MAX_PER_RUN = 5;

export const publicImprovement = (r) => ({ ...r, sources: JSON.parse(r.sources) });

/** Extrae solicitudes de mejora de la salida de un agente: bloque ```mejora con array JSON. */
export function parseImprovements(output) {
  const m = /```mejora\s*\n([\s\S]*?)```/i.exec(output ?? '');
  if (!m) return [];
  try {
    const list = JSON.parse(m[1]);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Crea una solicitud de mejora. Evita duplicados (mismo conector y titulo todavia abiertos).
 * Devuelve el id o null si se descarta.
 */
export function createImprovement(db, f) {
  const title = typeof f.title === 'string' ? f.title.trim().slice(0, 200) : '';
  if (!title) return null;
  const dup = db
    .prepare("SELECT id, title FROM improvement_requests WHERE connector_id = ? AND status IN ('open', 'accepted')")
    .all(f.connector_id)
    .some((r) => norm(r.title) === norm(title));
  if (dup) return null;
  const sources = (Array.isArray(f.sources) ? f.sources : [])
    .filter((u) => typeof u === 'string' && /^https:\/\//.test(u))
    .slice(0, 10);
  const now = Date.now();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO improvement_requests
     (id, connector_id, project_id, ticket_id, author, title, description, rationale, sources, priority, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
  ).run(
    id,
    f.connector_id,
    f.project_id ?? null,
    f.ticket_id ?? null,
    f.author,
    title,
    typeof f.description === 'string' ? f.description.slice(0, 5000) : '',
    typeof f.rationale === 'string' ? f.rationale.slice(0, 5000) : '',
    JSON.stringify(sources),
    PRIORITIES.includes(f.priority) ? f.priority : 'medium',
    now,
    now,
  );
  return id;
}

/**
 * Crea las mejoras que propone un experto. Solo sobre conectores visibles en el proyecto del ticket
 * (se identifican por id o por nombre). Devuelve los ids creados.
 */
export function createImprovementsFromPlan(db, { ticket, agent, connectors, plan }) {
  const created = [];
  for (const item of plan.slice(0, MAX_PER_RUN)) {
    const key = String(item?.connector ?? '').toLowerCase();
    const connector = connectors.find((c) => c.id === item?.connector || c.name.toLowerCase() === key);
    if (!connector) continue;
    const id = createImprovement(db, {
      ...item,
      connector_id: connector.id,
      project_id: ticket.project_id,
      ticket_id: ticket.id,
      author: agent.id,
    });
    if (id) created.push(id);
  }
  return created;
}

/**
 * Entrega la solicitud al webhook del conector (config.improvements_webhook), si lo tiene.
 * Si el conector tiene secret_env, se envia como Bearer. Registra el resultado en la propia solicitud.
 */
export async function deliverImprovement(db, id, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const row = db.prepare('SELECT * FROM improvement_requests WHERE id = ?').get(id);
  const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(row.connector_id);
  const url = JSON.parse(connector.config).improvements_webhook;
  if (!url) return false;
  let error = null;
  try {
    const target = assertSafeUrl(url);
    const headers = { 'content-type': 'application/json' };
    if (connector.secret_env && env[connector.secret_env]) {
      if (!canSendSecret(target)) throw new Error('no se envia la credencial por http: usa https');
      headers.authorization = `Bearer ${env[connector.secret_env]}`;
    }
    const res = await fetchImpl(url, {
      redirect: 'error', // un webhook no puede redirigir el envio a otro destino
      method: 'POST',
      headers,
      body: JSON.stringify({ event: 'improvement_request', tool: connector.name, request: publicImprovement(row) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (err) {
    error = err.message;
  }
  db.prepare('UPDATE improvement_requests SET delivered_at = ?, delivery_error = ? WHERE id = ?').run(
    error ? null : Date.now(),
    error,
    id,
  );
  return !error;
}
