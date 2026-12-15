import { randomUUID } from 'node:crypto';
import { getPrompt } from './prompts.js';
import { logEvent } from './events.js';
import { addWorkNote, workOfTicket } from './work.js';
import { recordToolRequests } from './hub_requests.js';

const MAX_PER_RUN = 5;
const MAX_ROUNDS = 3; // consultas por ticket: evita conversaciones infinitas entre agentes
const MAX_QUESTIONS = 3; // preguntas a la persona por ticket: que no se convierta en un interrogatorio
/**
 * Guardas de las consultas entre agentes (un encargo real acabó con sysadmin y soporte-n2 preguntándose lo mismo una y
 * otra vez). Se cuentan desde la tarea raíz (la que no tiene padre):
 *  - CONSULT_MAX_DEPTH: una consulta solo se abre desde una tarea a menos de 3 niveles de la raíz;
 *  - CONSULT_MAX_PER_ROOT: como mucho 5 consultas nuevas en todo el árbol de una tarea raíz;
 *  - nunca a un agente que ya está en la cadena (de la tarea a su raíz): la respuesta vuelve sola a quien preguntó;
 *  - una consulta parecida (misma pareja, pregunta parecida) abierta o de las últimas CONSULT_REUSE_MS reutiliza esa.
 */
export const CONSULT_MAX_DEPTH = 3;
export const CONSULT_MAX_PER_ROOT = 5;
export const CONSULT_REUSE_MS = 24 * 3_600_000;

/** ¿Es esta tarea una consulta de otro agente? (de ahí no sale otra: profundidad máxima de consultas, 1). */
export function isConsultTicket(db, ticket) {
  if (!ticket) return false;
  if (ticket.parent_id && /^Consulta de /.test(ticket.title ?? '')) return true;
  return !!db.prepare("SELECT 1 AS x FROM messages WHERE consulta_ticket_id = ? AND kind = 'consulta'").get(ticket.id);
}

// Una respuesta que en realidad dice «no puedo»: el dato no está a mano y «hace falta una persona» que lo mire o lo ejecute.
const CANT = /\b(no puedo|no es posible (consultar|acceder|comprobar)|no tengo acceso|sin acceso a|hace falta (una )?persona|necesita(mos)? (a )?(una )?persona|que (alguien|una persona)( con acceso)? (lo )?(ejecute|lance|revise|compruebe|consulte|mire)|ejecut(e|ar) .{0,40}\b(netdom|powershell|cmd|get-ad|dcdiag)\b)/i;
export const saysCannot = (text) => CANT.test(String(text ?? '').slice(0, 8000));

/**
 * Un dato que el equipo no tiene a mano: en vez de otra consulta (o de pedir a una persona que ejecute nada), una petición de
 * mejora a la CMDB / BookStack («falta en la herramienta»). La tarea sigue con el resto. Devuelve el id de la petición o null.
 */
export function dataGapRequest(db, { ticket, agent, question, why }) {
  const workId = workOfTicket(db, ticket.id);
  const client = workId ? db.prepare('SELECT client FROM work_projects WHERE id = ?').get(workId)?.client ?? '' : '';
  try {
    const [r] = recordToolRequests(db, [{
      hub: 'infra', channel: 'cmdb', kind: 'campo', missing: clip(question, 300), why: clip(why, 600), suggestion: {}, example: '',
      blocking: true, subject: clip(client, 120), tried: [`consulta entre agentes (${agent?.name ?? agent?.id ?? 'agente'})`],
    }], { agent_id: agent?.id ?? null, ticket_id: ticket.id, project_id: ticket.project_id ?? null });
    if (workId) addWorkNote(db, { workId, ticketId: ticket.id, agentId: agent?.id ?? null, kind: 'coordinacion', level: 'bajo', title: 'Dato que falta: petición de mejora', body: `«${clip(question, 300)}» se pide a la CMDB / BookStack en vez de otra consulta.`, key: `gap:${r?.id}:${ticket.id}` });
    return r?.id ?? null;
  } catch { return null; }
}

/** Como aparece la persona en "esperando a ...": las preguntas para ella no tienen agente destinatario. */
export const HUMAN = 'persona';

export function ticketDepth(db, ticket) {
  let depth = 0;
  for (let t = ticket; t?.parent_id; depth++) t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.parent_id);
  return depth;
}

/** La cadena de una tarea hasta su raíz: [ticket, padre, ..., raíz]. */
export function ticketChain(db, ticket) {
  const out = [ticket];
  for (let t = ticket, i = 0; t?.parent_id && i < 20; i += 1) {
    t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.parent_id);
    if (!t) break;
    out.push(t);
  }
  return out;
}

/** Los agentes que ya están en la cadena de una tarea (asignados de la tarea a su raíz y quienes preguntaron). */
export function chainAgents(db, ticket) {
  const ids = new Set();
  for (const t of ticketChain(db, ticket)) {
    if (t.assignee_id) ids.add(t.assignee_id);
    const asked = db.prepare("SELECT from_agent FROM messages WHERE consulta_ticket_id = ? AND kind = 'consulta'").all(t.id);
    for (const m of asked) if (m.from_agent) ids.add(m.from_agent);
  }
  return ids;
}

/** Cuántas consultas (con ticket propio) se han abierto en el árbol de una tarea raíz. */
export function consultasUnder(db, rootId) {
  return Number(db.prepare(`WITH RECURSIVE sub(id) AS (SELECT ? UNION SELECT t.id FROM tickets t JOIN sub ON t.parent_id = sub.id)
    SELECT COUNT(*) AS n FROM messages WHERE kind = 'consulta' AND consulta_ticket_id IN (SELECT id FROM sub)`).get(rootId).n);
}

const STOP = new Set(('para pero como este esta estos estas antes despues desde donde cuando sobre entre hasta segun tiene tienen '
  + 'puedes puede necesito necesita quiero confirma confirmes confirmar dime pasame algun alguna algo todo toda todos todas cual cuales '
  + 'that this with from have what your there their about which would could should').split(/\s+/));
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const words = (s) => new Set(fold(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w)));

/**
 * ¿Dos preguntas son «la misma»? Palabras con contenido en común: coeficiente de solapamiento (lo común entre la más corta)
 * de 0,6 o más, o Jaccard de 0,45 o más. Así «confirma en Entra el modo de Entra Connect y las políticas de CA/MFA» y
 * «necesito que confirmes desde el tenant el modo de sincronización Entra Connect y las políticas de acceso condicional/MFA»
 * cuentan como la misma pregunta.
 */
export function similarQuestion(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  let common = 0;
  for (const w of A) if (B.has(w)) common += 1;
  const overlap = common / Math.min(A.size, B.size);
  const jaccard = common / (A.size + B.size - common);
  return (Math.min(A.size, B.size) >= 3 && overlap >= 0.6) || jaccard >= 0.45;
}

/** Una consulta parecida de la misma pareja, abierta o respondida hace poco. */
function findDuplicate(db, { from, to, body, projectId, now }) {
  const rows = db.prepare(`SELECT m.* FROM messages m JOIN tickets t ON t.id = m.consulta_ticket_id
      WHERE m.kind = 'consulta' AND m.from_agent = ? AND m.to_agent = ? AND t.project_id IS ?
        AND (m.status = 'pending' OR (m.status = 'answered' AND m.answered_at > ?))
      ORDER BY m.created_at DESC LIMIT 20`).all(from, to, projectId ?? null, now - CONSULT_REUSE_MS);
  return rows.find((m) => similarQuestion(m.body, body)) ?? null;
}

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const nameOf = (db, id) => db.prepare('SELECT name FROM agents WHERE id = ?').get(id)?.name ?? id;
const comment = (db, ticketId, author, body, at) => db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, author, body, at);

/** Quién coordina el encargo de una tarea: el responsable del proyecto de trabajo o, si no hay, el IT Manager. */
function coordinatorOf(db, workId) {
  const lead = workId ? db.prepare('SELECT lead_agent_id FROM work_projects WHERE id = ?').get(workId)?.lead_agent_id : null;
  const id = lead || 'it-manager';
  return db.prepare('SELECT id FROM agents WHERE id = ? AND retired_at IS NULL').get(id)?.id ?? null;
}

/**
 * Una guarda ha frenado una consulta: nota en el ticket de quien preguntaba, nota en la actividad del proyecto de trabajo
 * y, una sola vez por tarea raíz, un aviso al coordinador (le llega en su próxima ejecución: no interrumpe a la persona ni
 * va a la Bandeja). Devuelve { reason, escalated }.
 */
function guardFired(db, { ticket, agent, to, body, reason, code, root, now }) {
  comment(db, ticket.id, agent.id, getPrompt(db, 'agentes.consulta.frenada', { destino: to.name, motivo: reason }), now);
  const workId = workOfTicket(db, ticket.id);
  addWorkNote(db, {
    workId, ticketId: ticket.id, agentId: agent.id, kind: 'coordinacion', level: 'bajo',
    title: `Consulta frenada: ${agent.name} → ${to.name}`,
    body: `${reason}. Pregunta: «${clip(body, 300)}»`,
    key: `guard:${root.id}:${code}:${agent.id}:${to.id}:${clip(fold(body), 80)}`,
    at: now,
  });
  let escalated = false;
  const already = db.prepare("SELECT 1 AS x FROM events WHERE type = 'consulta_escalated' AND entity_id = ?").get(root.id);
  const coord = coordinatorOf(db, workId);
  if (!already) {
    if (coord && coord !== agent.id) {
      db.prepare("INSERT INTO messages (id, ticket_id, from_agent, to_agent, kind, body, status, created_at) VALUES (?, ?, ?, ?, 'aviso', ?, 'pending', ?)").run(
        randomUUID(), ticket.id, agent.id, coord,
        getPrompt(db, 'agentes.consulta.escalado', { agente: agent.name, destino: to.name, motivo: reason, ticket: clip(root.title, 120), pregunta: clip(body, 400) }).slice(0, 4000),
        now,
      );
      escalated = true;
    }
    logEvent(db, { actor: `agent:${agent.id}`, type: 'consulta_escalated', entity_type: 'ticket', entity_id: root.id, project_id: ticket.project_id, detail: { to: coord, from: agent.id, target: to.id, code } });
  }
  logEvent(db, { actor: `agent:${agent.id}`, type: 'consulta_guard', entity_type: 'ticket', entity_id: ticket.id, project_id: ticket.project_id, detail: { code, to: to.id, root: root.id } });
  return { code, escalated };
}

// Lo que solo puede decidir o dar la persona: una decisión, una aprobación, una preferencia, un dato del cliente o de su agenda.
const PERSON_ONLY = /\b(decid|decisi|apruebas|aprobar|autoriz|prefier|elige|eliges|escoge|presupuesto|precio|coste|contrat|fecha que|cuando te va|te viene bien|quieres que|confirmas que|de acuerdo con|visto bueno|cliente (quiere|prefiere|ha dicho)|hablar con el cliente|llamar al cliente|credencial|contrasena|password)/;

/**
 * «Primero el equipo»: en un proyecto de trabajo, una pregunta a la persona que pide un DATO (no una decisión suya) va antes
 * al compañero mejor situado para contestarla (por sus habilidades; si no, el coordinador), como consulta. Solo si el equipo
 * ya lo intentó (hay una consulta parecida en esta tarea o su cadena) llega a la persona. Devuelve el id del compañero o null.
 */
export function teamFirstTarget(db, { ticket, agent, body }) {
  const workId = workOfTicket(db, ticket.id);
  if (!workId || PERSON_ONLY.test(fold(body))) return null;
  const chain = ticketChain(db, ticket).map((t) => t.id);
  const tried = db.prepare(`SELECT body FROM messages WHERE kind = 'consulta' AND ticket_id IN (${chain.map(() => '?').join(',')})`).all(...chain);
  if (tried.some((m) => similarQuestion(m.body, body))) return null;
  const want = words(body);
  let best = null;
  for (const a of db.prepare("SELECT id FROM agents WHERE retired_at IS NULL AND kind != 'sub' AND id != ?").all(agent.id)) {
    let n = 0;
    try { for (const r of db.prepare('SELECT skill FROM agent_skills WHERE agent_id = ? AND level >= 0.3').all(a.id)) for (const w of words(r.skill)) if (want.has(w)) n += 1; } catch { /* sin habilidades */ }
    if (n > 0 && (!best || n > best.n)) best = { id: a.id, n };
  }
  const target = best?.id ?? coordinatorOf(db, workId);
  return target && target !== agent.id && !chain.some((id) => db.prepare('SELECT assignee_id FROM tickets WHERE id = ?').get(id)?.assignee_id === target && id !== ticket.id) ? target : null;
}

/**
 * Procesa los mensajes que un agente quiere enviar a otros.
 * - consulta: crea un ticket para el destinatario (hereda proyecto) y, si `wait`, el ticket origen espera la respuesta.
 *   Antes pasan las guardas: cadena (sin bucles), profundidad, cupo por tarea raíz y repetidas (se reutiliza la que hay).
 * - aviso: queda en la bandeja del destinatario y se le entrega en su proxima ejecucion.
 * Devuelve [{ id, to, kind, wait, ticket_id?, reused?, guard? }]. Las frenadas vuelven con kind 'consulta_frenada'.
 */
export function sendMessages(db, { ticket, agent, plan }) {
  const out = [];
  let rounds = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND kind = 'consulta'").get(ticket.id).n);
  let asked = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND kind = 'pregunta'").get(ticket.id).n);
  const now = Date.now();
  const chain = ticketChain(db, ticket);
  const root = chain.at(-1);
  const depth = chain.length - 1;
  let inChain = null;
  for (let item of plan.slice(0, MAX_PER_RUN)) {
    const body = typeof item?.body === 'string' ? item.body.trim().slice(0, 4000) : '';
    // Primero el equipo: un dato que un compañero puede dar no llega a la persona (ver teamFirstTarget).
    if ((item?.to === HUMAN || item?.to === 'humano') && body) {
      const target = teamFirstTarget(db, { ticket, agent, body });
      if (target) {
        logEvent(db, { actor: `agent:${agent.id}`, type: 'pregunta_al_equipo', entity_type: 'ticket', entity_id: ticket.id, project_id: ticket.project_id, detail: { to: target } });
        item = { ...item, to: target, kind: 'consulta', wait: item.wait !== false };
      }
    }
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
    if (rounds >= MAX_ROUNDS) continue; // ya preguntó bastante en este ticket
    const wait = item.wait !== false;
    // Repetida: la misma pareja ya tiene una consulta parecida abierta o respondida hace poco. Se reutiliza.
    const dup = findDuplicate(db, { from: agent.id, to: to.id, body, projectId: ticket.project_id, now });
    if (dup && dup.ticket_id !== ticket.id || dup && dup.status === 'answered') {
      rounds += 1;
      const answered = dup.status === 'answered';
      const waitHere = !answered && wait;
      db.prepare(
        `INSERT INTO messages (id, ticket_id, consulta_ticket_id, from_agent, to_agent, kind, body, answer, wait, status, created_at, answered_at)
         VALUES (?, ?, ?, ?, ?, 'consulta', ?, ?, ?, ?, ?, ?)`,
      ).run(id, ticket.id, dup.consulta_ticket_id, agent.id, to.id, body, answered ? dup.answer : null, waitHere ? 1 : 0, answered ? 'answered' : 'pending', now, answered ? now : null);
      if (answered) comment(db, ticket.id, to.id, getPrompt(db, 'agentes.consulta.reutilizada', { destino: to.name, respuesta: String(dup.answer ?? '').slice(0, 6000) }), now);
      addWorkNote(db, {
        workId: workOfTicket(db, ticket.id), ticketId: ticket.id, agentId: agent.id, kind: 'coordinacion',
        title: `Consulta repetida: ${agent.name} → ${to.name}`,
        body: `${answered ? 'Se reutiliza la respuesta que ya dio' : 'Se espera a la consulta que ya está abierta con'} ${to.name}. Pregunta: «${clip(body, 300)}»`,
        key: `dup:${dup.id}:${ticket.id}`, at: now,
      });
      logEvent(db, { actor: `agent:${agent.id}`, type: 'consulta_reused', entity_type: 'message', entity_id: id, project_id: ticket.project_id, detail: { to: to.id, of: dup.id, answered } });
      out.push({ id, to: to.id, kind: 'consulta', wait: waitHere, ticket_id: dup.consulta_ticket_id, reused: dup.id });
      continue;
    }
    if (dup) continue; // la misma pregunta otra vez desde el mismo ticket mientras sigue abierta: nada nuevo que hacer
    inChain ??= chainAgents(db, ticket);
    let guard = null;
    if (inChain.has(to.id)) guard = { code: 'cadena', reason: `${to.name} ya está en esta cadena de consultas y la respuesta vuelve sola a quien preguntó` };
    else if (depth >= CONSULT_MAX_DEPTH) guard = { code: 'profundidad', reason: `la cadena ya tiene ${depth} niveles desde la tarea «${clip(root.title, 80)}» (máximo ${CONSULT_MAX_DEPTH})` };
    else if (consultasUnder(db, root.id) >= CONSULT_MAX_PER_ROOT) guard = { code: 'cupo', reason: `la tarea «${clip(root.title, 80)}» ya ha abierto ${CONSULT_MAX_PER_ROOT} consultas entre agentes` };
    if (guard) {
      const g = guardFired(db, { ticket, agent, to, body, reason: guard.reason, code: guard.code, root, now });
      out.push({ id: null, to: to.id, kind: 'consulta_frenada', wait: false, guard: guard.code, escalated: g.escalated });
      continue;
    }
    // Una consulta no abre otra (profundidad 1): lo que no sabe quien responde es un dato que falta, no otra pregunta.
    if (isConsultTicket(db, ticket)) {
      dataGapRequest(db, { ticket, agent, question: body, why: `${agent.name} lo necesitaba para responder una consulta y no estaba en la CMDB ni en BookStack.` });
      comment(db, ticket.id, 'Teamit', getPrompt(db, 'entrega.consulta_sin_dato', { pregunta: clip(body, 200) }), now);
      logEvent(db, { actor: `agent:${agent.id}`, type: 'consulta_guard', entity_type: 'ticket', entity_id: ticket.id, project_id: ticket.project_id, detail: { code: 'consulta_de_consulta', to: to.id, root: root.id } });
      out.push({ id: null, to: to.id, kind: 'consulta_frenada', wait: false, guard: 'consulta_de_consulta', escalated: false });
      continue;
    }
    rounds += 1;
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

/** Líneas del prompt para una tarea dentro de una cadena: a quién no debe consultar (vacío si no hay cadena). */
export function chainPromptLines(db, ticket, agentId) {
  if (!ticket?.parent_id) return [];
  const ids = [...chainAgents(db, ticket)].filter((id) => id !== agentId);
  if (!ids.length) return [];
  return [getPrompt(db, 'agentes.consulta.cadena', { agentes: ids.map((id) => `${id} (${nameOf(db, id)})`).join(', ') })];
}

/** Avisos pendientes para un agente; se marcan como entregados. */
export function takeNotices(db, agentId) {
  const rows = db.prepare("SELECT * FROM messages WHERE to_agent = ? AND kind = 'aviso' AND status = 'pending' ORDER BY created_at LIMIT 10").all(agentId);
  for (const r of rows) db.prepare("UPDATE messages SET status = 'delivered', answered_at = ? WHERE id = ?").run(Date.now(), r.id);
  return rows;
}

/**
 * Tras ejecutar un ticket que era una consulta: devuelve la respuesta al ticket origen (y a los que se sumaron a la misma
 * consulta por ser repetida). Cuando a un origen ya no le quedan respuestas por esperar, vuelve a "Por hacer" para
 * continuar (o pasa a "Bloqueado" si alguna consulta fallo). Devuelve { parentId, message, resumed, resumedIds } o null
 * (parentId, message y resumed son los del primero que preguntó).
 */
export function resolveConsulta(db, consultaTicketId, ok, output) {
  const msgs = db.prepare("SELECT * FROM messages WHERE consulta_ticket_id = ? AND status = 'pending' ORDER BY created_at").all(consultaTicketId);
  if (!msgs.length) return null;
  const now = Date.now();
  if (ok) db.prepare("UPDATE tickets SET status = 'done', updated_at = ? WHERE id = ?").run(now, consultaTicketId);
  const resumedIds = [];
  for (const msg of msgs) {
    db.prepare('UPDATE messages SET status = ?, answer = ?, answered_at = ? WHERE id = ?').run(ok ? 'answered' : 'failed', String(output ?? '').slice(0, 20000), now, msg.id);
    const text = ok
      ? `Respuesta a la consulta de ${msg.from_agent}:\n${String(output ?? '').slice(0, 6000)}`
      : `La consulta a ${msg.to_agent} fallo: ${String(output ?? '').slice(0, 500)}`;
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), msg.ticket_id, msg.to_agent, text, now);
    // «No puedo, hace falta una persona»: no se vuelve a preguntar a nadie. Es un dato que falta en la CMDB o en BookStack.
    if (ok && saysCannot(output)) {
      const asker = db.prepare('SELECT * FROM tickets WHERE id = ?').get(msg.ticket_id);
      const from = db.prepare('SELECT id, name FROM agents WHERE id = ?').get(msg.from_agent);
      if (asker) {
        dataGapRequest(db, { ticket: asker, agent: from, question: msg.body, why: `La consulta a ${msg.to_agent} terminó en «no puedo»: el dato debería estar en la CMDB o en BookStack.` });
        db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), msg.ticket_id, 'Teamit', getPrompt(db, 'entrega.consulta_sin_dato', { pregunta: clip(msg.body, 200) }), now + 1);
      }
    }
    if (!msg.wait) continue;
    const pending = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND wait = 1 AND status = 'pending'").get(msg.ticket_id).n);
    const failed = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE ticket_id = ? AND wait = 1 AND status = 'failed'").get(msg.ticket_id).n);
    const parent = db.prepare('SELECT * FROM tickets WHERE id = ?').get(msg.ticket_id);
    if (pending === 0 && parent?.status === 'in_progress') {
      db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(failed ? 'blocked' : 'todo', now, parent.id);
      if (!failed && !resumedIds.includes(parent.id)) resumedIds.push(parent.id);
    }
  }
  const first = msgs[0];
  return { parentId: first.ticket_id, message: first, resumed: resumedIds.includes(first.ticket_id), resumedIds };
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
