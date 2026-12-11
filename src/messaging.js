import { randomUUID } from 'node:crypto';
import { getPrompt } from './prompts.js';

const MAX_PER_RUN = 5;
const MAX_ROUNDS = 3; // consultas por ticket: evita conversaciones infinitas entre agentes
const MAX_DEPTH = 4; // profundidad maxima de la cadena de tickets
const MAX_QUESTIONS = 3; // preguntas a la persona por ticket: que no se convierta en un interrogatorio

/** Como aparece la persona en "esperando a ...": las preguntas para ella no tienen agente destinatario. */
export const HUMAN = 'persona';

export function ticketDepth(db, ticket) {
  let depth = 0;
  for (let t = ticket; t.parent_id; depth++) t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.parent_id);
  return depth;
}

/**
 * Procesa los mensajes que un agente quiere enviar a otros.
 * - consulta: crea un ticket para el destinatario (hereda proyecto) y, si `wait`, el ticket origen espera la respuesta.
 * - aviso: queda en la bandeja del destinatario y se le entrega en su proxima ejecucion.
 * Devuelve [{ id, to, kind, wait, ticket_id? }].
 */
export function sendMessages(db, { ticket, agent, plan }) {
  const out = [];
  let rounds = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND kind = 'consulta'").get(ticket.id).n);
  let asked = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND kind = 'pregunta'").get(ticket.id).n);
  const now = Date.now();
  for (const item of plan.slice(0, MAX_PER_RUN)) {
    const body = typeof item?.body === 'string' ? item.body.trim().slice(0, 4000) : '';
    // Pregunta a la persona: un dato o una decisión que solo ella puede dar. El ticket espera su respuesta.
    if (item?.to === HUMAN || item?.to === 'humano') {
      if (!body || asked >= MAX_QUESTIONS) continue;
      asked += 1;
      const options = Array.isArray(item.options)
        ? [...new Set(item.options.filter((o) => typeof o === 'string' && o.trim()).map((o) => o.trim().slice(0, 80)))].slice(0, 4)
        : [];
      const id = randomUUID();
      const wait = item.wait !== false;
      db.prepare(
        `INSERT INTO messages (id, ticket_id, from_agent, to_agent, kind, body, wait, status, created_at, options)
         VALUES (?, ?, ?, NULL, 'pregunta', ?, ?, 'pending', ?, ?)`,
      ).run(id, ticket.id, agent.id, body, wait ? 1 : 0, now, options.length ? JSON.stringify(options) : null);
      out.push({ id, to: HUMAN, kind: 'pregunta', wait });
      continue;
    }
    const to = db.prepare('SELECT * FROM agents WHERE id = ? AND retired_at IS NULL').get(item?.to);
    if (!to || to.id === agent.id || !body) continue;
    const id = randomUUID();
    if (item.kind === 'aviso') {
      db.prepare(
        "INSERT INTO messages (id, ticket_id, from_agent, to_agent, kind, body, status, created_at) VALUES (?, ?, ?, ?, 'aviso', ?, 'pending', ?)",
      ).run(id, ticket.id, agent.id, to.id, body, now);
      out.push({ id, to: to.id, kind: 'aviso', wait: false });
      continue;
    }
    if (rounds >= MAX_ROUNDS || ticketDepth(db, ticket) >= MAX_DEPTH) continue;
    rounds += 1;
    const wait = item.wait !== false;
    const cid = randomUUID();
    db.prepare(
      `INSERT INTO tickets (id, title, description, status, priority, assignee_id, parent_id, project_id, created_at, updated_at)
       VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?)`,
    ).run(
      cid,
      `Consulta de ${agent.name}: ${body.replace(/\s+/g, ' ').slice(0, 80)}`.slice(0, 200),
      `${body}\n\n${getPrompt(db, 'agentes.consulta', { ticket: ticket.title, agente: agent.name })}`,
      ticket.priority, to.id, ticket.id, ticket.project_id, now, now,
    );
    db.prepare(
      `INSERT INTO messages (id, ticket_id, consulta_ticket_id, from_agent, to_agent, kind, body, wait, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'consulta', ?, ?, 'pending', ?)`,
    ).run(id, ticket.id, cid, agent.id, to.id, body, wait ? 1 : 0, now);
    out.push({ id, to: to.id, kind: 'consulta', wait, ticket_id: cid });
  }
  return out;
}

/** Avisos pendientes para un agente; se marcan como entregados. */
export function takeNotices(db, agentId) {
  const rows = db.prepare("SELECT * FROM messages WHERE to_agent = ? AND kind = 'aviso' AND status = 'pending' ORDER BY created_at LIMIT 10").all(agentId);
  for (const r of rows) db.prepare("UPDATE messages SET status = 'delivered', answered_at = ? WHERE id = ?").run(Date.now(), r.id);
  return rows;
}

/**
 * Tras ejecutar un ticket que era una consulta: devuelve la respuesta al ticket origen.
 * Cuando ya no quedan respuestas por esperar, el ticket origen vuelve a "Por hacer" para continuar
 * (o pasa a "Bloqueado" si alguna consulta fallo). Devuelve { parentId, resumed } o null.
 */
export function resolveConsulta(db, consultaTicketId, ok, output) {
  const msg = db.prepare("SELECT * FROM messages WHERE consulta_ticket_id = ? AND status = 'pending'").get(consultaTicketId);
  if (!msg) return null;
  const now = Date.now();
  db.prepare('UPDATE messages SET status = ?, answer = ?, answered_at = ? WHERE id = ?').run(ok ? 'answered' : 'failed', String(output ?? '').slice(0, 20000), now, msg.id);
  if (ok) db.prepare("UPDATE tickets SET status = 'done', updated_at = ? WHERE id = ?").run(now, consultaTicketId);
  const text = ok
    ? `Respuesta a la consulta de ${msg.from_agent}:\n${String(output ?? '').slice(0, 6000)}`
    : `La consulta a ${msg.to_agent} fallo: ${String(output ?? '').slice(0, 500)}`;
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), msg.ticket_id, msg.to_agent, text, now);
  let resumed = false;
  if (msg.wait) {
    const pending = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND wait = 1 AND status = 'pending'").get(msg.ticket_id).n);
    const failed = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND wait = 1 AND status = 'failed'").get(msg.ticket_id).n);
    const parent = db.prepare('SELECT * FROM tickets WHERE id = ?').get(msg.ticket_id);
    if (pending === 0 && parent.status === 'in_progress') {
      db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(failed ? 'blocked' : 'todo', now, parent.id);
      resumed = !failed;
    }
  }
  return { parentId: msg.ticket_id, message: msg, resumed };
}

/** Mensajes pendientes de respuesta de un ticket (para mostrar "esperando a ..."). */
export function waitingOn(db, ticketId) {
  return db.prepare("SELECT to_agent FROM messages WHERE ticket_id = ? AND wait = 1 AND status = 'pending'").all(ticketId).map((r) => r.to_agent ?? HUMAN);
}

/**
 * La persona responde a la pregunta de un agente. La respuesta queda como comentario del ticket (así el agente la lee al
 * continuar) y, si ya no espera nada más, el ticket vuelve a "Por hacer". Devuelve { question, ticketId, resumed }.
 */
export function answerQuestion(db, id, { answer, by }) {
  const q = db.prepare("SELECT * FROM messages WHERE id = ? AND kind = 'pregunta'").get(id);
  if (!q) return { status: 404, error: 'Pregunta no encontrada' };
  if (q.status !== 'pending') return { status: 409, error: 'Esta pregunta ya tiene respuesta' };
  const text = String(answer ?? '').trim().slice(0, 4000);
  if (!text) return { status: 400, error: 'Escribe una respuesta' };
  const now = Date.now();
  db.prepare("UPDATE messages SET status = 'answered', answer = ?, answered_at = ? WHERE id = ?").run(text, now, id);
  const commentId = randomUUID();
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(
    commentId, q.ticket_id, 'humano', `${by} responde a tu pregunta «${q.body.replace(/\s+/g, ' ').slice(0, 300)}»:\n${text}`, now,
  );
  let resumed = false;
  const pending = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND wait = 1 AND status = 'pending'").get(q.ticket_id).n);
  const ticket = db.prepare('SELECT status FROM tickets WHERE id = ?').get(q.ticket_id);
  if (q.wait && pending === 0 && ticket?.status === 'in_progress') {
    db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ?").run(now, q.ticket_id);
    resumed = true;
  }
  return { question: { ...q, status: 'answered', answer: text, answered_at: now }, ticketId: q.ticket_id, resumed, commentId };
}
