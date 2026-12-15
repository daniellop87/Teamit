import { createHash, randomUUID } from 'node:crypto';
import { extractPanel, stripPanel } from './panel.js';
import { logEvent } from './events.js';
import { syncLinks } from './work_links.js';
import { describeChangeRow, describePlanRow } from './permission_requests.js';
import { deliverableOf, evidenceOf, pipelineFacts, stepCheck, ticketVerified } from './work_evidence.js';

/**
 * Proyectos de trabajo: el encargo entero que sale cuando el IT Manager monta un equipo en el chat y reparte tareas.
 *
 * Un proyecto de Teamit (tabla projects) es el espacio de trabajo: autonomía, auditoría, miembros, red. Crear uno por
 * encargo pararía a los agentes (cada proyecto nuevo nace pendiente de auditoría) y obligaría a cambiar de proyecto para
 * verlo. Por eso el encargo es un «proyecto de trabajo» (work_projects) DENTRO del proyecto de la conversación, y todo lo que
 * produce cuelga de él: las tareas de primer nivel llevan tickets.work_id y lo demás (consultas entre agentes, delegaciones,
 * subagentes) lo hereda al terminar cada ejecución. De ahí salen, sin pedir nada al modelo:
 *   - el estado del encargo (workState): planificando, en marcha, bloqueado, te espera, en revisión, terminado;
 *   - el equipo (quién está, qué papel tiene, qué hace ahora), las tareas con dependencias, los entregables;
 *   - reflexiones y hallazgos: lo que cada agente ESCRIBE como resultado (su resumen, hallazgos, decisiones, riesgos, preguntas
 *     abiertas), sacado de sus bloques ```panel y ```memoria. Nunca el razonamiento interno del modelo.
 */

export class WorkError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const STATES = {
  planning: 'Planificando',
  in_progress: 'En marcha',
  blocked: 'Bloqueado',
  waiting: 'Te espera',
  review: 'En revisión',
  incomplete: 'Falta comprobar',
  done: 'Terminado',
};

const clip = (s, n) => {
  const t = String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const parseJson = (t, fallback) => { try { return JSON.parse(t); } catch { return fallback; } };

/* ---------------------------------------------------------------- nombre y cliente */

// Siglas que no son un cliente aunque vayan en mayúsculas en todas las tareas.
const ACRONYMS = new Set(('AD ID IT TI MFA M365 O365 CMDB DC DCS FSMO VPN ERP CRM GPO GPOS OU OUS DNS DHCP SSO API SQL VM VMS PC PCS RRHH SLA '
  + 'CA IP LAN WAN WIFI NAS SAN UPS HR MDM EDR XDR SOC UTM IIS SMB TLS SSL PKI RDS AVD KPI PDC RID DR BCP POC RGPD GDPR ENS ISO NIST '
  + 'CIS USB OS SO TPM PIM PAM IAM SCCM MECM WSUS SPF DKIM DMARC MX DFS NTFS ACL ACLS HA QA UAT PRO PRE DEV AWS GCP SAP BI ETL CSV '
  + 'PDF URL HTTP HTTPS SSH RDP NTP LDAP LDAPS SAML OIDC PRT AAD ENTRA AZURE INTUNE TEAMS EXCHANGE SHAREPOINT ONEDRIVE WINDOWS LINUX').split(/\s+/));

const titleCase = (w) => (w.length >= 5 ? w[0] + w.slice(1).toLowerCase() : w);

/**
 * El cliente de un encargo cuando el IT Manager no lo dice: la palabra en mayúsculas (no una sigla técnica) que se repite
 * en la mayoría de las tareas. «AGORA» en cinco de cinco tareas → «Agora». Devuelve '' si no está claro.
 */
export function detectClient(texts) {
  const list = texts.map((t) => String(t ?? '')).filter(Boolean);
  if (!list.length) return '';
  const counts = new Map();
  for (const t of list) {
    const seen = new Set();
    for (const m of t.matchAll(/(?<![\p{L}\d])[A-ZÁÉÍÓÚÑÇ][A-ZÁÉÍÓÚÑÇ0-9&]{2,}(?![\p{L}\d])/gu)) {
      const w = m[0];
      if (ACRONYMS.has(w) || /\d/.test(w)) continue;
      if (!seen.has(w)) { seen.add(w); counts.set(w, (counts.get(w) ?? 0) + 1); }
    }
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!best || best[1] < Math.max(2, Math.ceil(list.length / 2))) return '';
  return titleCase(best[0]);
}

/** «Agora · Estudio migración identidades a Entra ID»: el título del plan sin el cliente, con el cliente delante. */
export function workName({ title = '', client = '' } = {}) {
  let goal = clip(title, 120);
  if (client) {
    const re = new RegExp(`(?<![\\p{L}\\d])${client.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\d])`, 'giu');
    goal = goal.replace(re, ' ').replace(/\s+/g, ' ').replace(/\s+([,.;:])/g, '$1').replace(/^[\s\-–·:|,]+|[\s\-–·:|,]+$/g, '').replace(/\s(de|en|para|a)$/i, '');
  }
  goal = goal ? goal[0].toUpperCase() + goal.slice(1) : 'Encargo al equipo';
  return clip(client ? `${client} · ${goal}` : goal, 140);
}

/** Lo que pidió la persona: el último mensaje suyo con contenido (no un «adelante») antes de la propuesta. */
function requestOf(db, conversationId, beforeMessageId) {
  const at = beforeMessageId ? db.prepare('SELECT created_at FROM chat_messages WHERE id = ?').get(beforeMessageId)?.created_at : null;
  const rows = db.prepare("SELECT body FROM chat_messages WHERE conversation_id = ? AND role = 'user' AND created_at <= ? ORDER BY created_at DESC LIMIT 12")
    .all(conversationId, at ?? Number.MAX_SAFE_INTEGER);
  const good = rows.find((r) => String(r.body).trim().split(/\s+/).length >= 6) ?? rows.at(-1);
  return clip(good?.body ?? '', 600);
}

/* ---------------------------------------------------------------- alta y vínculo */

/** Crea un proyecto de trabajo. Devuelve su fila. */
export function createWork(db, { projectId, name, client = '', goal = '', origin = 'chat', conversationId = null, actionId = null, leadAgentId = 'it-manager', createdBy = '', now = Date.now() }) {
  const id = randomUUID();
  const lead = leadAgentId && db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(leadAgentId) ? leadAgentId : null;
  db.prepare(`INSERT INTO work_projects (id, project_id, name, client, goal, origin, conversation_id, action_id, lead_agent_id, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, projectId, clip(name, 140) || 'Encargo al equipo', clip(client, 80), clip(goal, 600), origin, conversationId, actionId, lead, createdBy, now, now);
  return db.prepare('SELECT * FROM work_projects WHERE id = ?').get(id);
}

/**
 * Al aprobar un plan del chat (create_tickets): ¿de qué proyecto de trabajo cuelgan sus tareas? El que ya tenga la
 * conversación, o uno nuevo si el plan es trabajo de equipo (dos o más tareas, o un «proyecto» explícito del IT Manager).
 * Una tarea suelta en una conversación sin encargo no crea nada. Devuelve la fila o null.
 */
export function workForChatPlan(db, { conv, action, payload, user, now = Date.now() }) {
  const existing = db.prepare('SELECT * FROM work_projects WHERE conversation_id = ? AND project_id = ? AND archived_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .get(conv.id, conv.project_id ?? 'general');
  if (existing) return existing;
  const tickets = payload.tickets ?? [];
  const explicit = payload.proyecto && typeof payload.proyecto === 'object' ? payload.proyecto : null;
  if (tickets.length < 2 && !explicit) return null;
  const titles = [action?.title ?? '', ...tickets.map((t) => `${t.title ?? ''}`)];
  const client = clip(explicit?.cliente ?? '', 80) || detectClient(titles);
  const name = explicit?.nombre ? clip(client && !fold(explicit.nombre).includes(fold(client)) ? `${client} · ${explicit.nombre}` : explicit.nombre, 140) : workName({ title: action?.title ?? '', client });
  const goal = clip(explicit?.objetivo ?? '', 600) || requestOf(db, conv.id, action?.message_id);
  const w = createWork(db, { projectId: conv.project_id ?? 'general', name, client, goal, origin: 'chat', conversationId: conv.id, actionId: action?.id ?? null, createdBy: user?.username ?? conv.created_by ?? '', now });
  logEvent(db, { actor: `user:${user?.username ?? conv.created_by ?? 'system'}`, type: 'work_created', entity_type: 'work', entity_id: w.id, project_id: w.project_id, detail: { name: w.name, origin: 'chat' } });
  return w;
}
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Las consultas, delegaciones y subagentes que cuelgan de sus tareas pasan a ser del proyecto. Devuelve cuántas. */
export function adoptChildren(db, workId) {
  const r = db.prepare(`WITH RECURSIVE sub(id) AS (
      SELECT id FROM tickets WHERE work_id = ?
      UNION SELECT t.id FROM tickets t JOIN sub ON t.parent_id = sub.id
    ) UPDATE tickets SET work_id = ? WHERE work_id IS NULL AND id IN (SELECT id FROM sub)`).run(workId, workId);
  return Number(r.changes);
}

/** El proyecto de trabajo de un ticket (suyo o de alguno de sus padres). */
/** El objetivo del proyecto de trabajo de un ticket (vacío fuera de uno). */
export function workGoalOf(db, ticketId) {
  try { const id = workOfTicket(db, ticketId); return id ? String(db.prepare('SELECT goal FROM work_projects WHERE id = ?').get(id)?.goal ?? '') : ''; } catch { return ''; }
}

export function workOfTicket(db, ticketId) {
  let t = db.prepare('SELECT id, parent_id, work_id FROM tickets WHERE id = ?').get(ticketId);
  for (let i = 0; t && i < 10; i += 1) {
    if (t.work_id) return t.work_id;
    if (!t.parent_id) return null;
    t = db.prepare('SELECT id, parent_id, work_id FROM tickets WHERE id = ?').get(t.parent_id);
  }
  return null;
}

/* ---------------------------------------------------------------- reflexiones y hallazgos */

const MEMORY_KIND = { hecho: 'hallazgo', decision: 'decision', leccion: 'aprendizaje', procedimiento: 'aprendizaje' };
const RISK = ['alto', 'medio', 'bajo'];

/**
 * Lo que un agente cuenta en su resultado, en notas cortas: el resumen y el estado de su panel, sus riesgos, lo que queda
 * pendiente (checklist sin hacer), las decisiones que pide y lo que guarda en memoria (hechos, decisiones, lecciones).
 * Sin panel ni memoria, el primer párrafo del texto como resumen. Nada del razonamiento interno: solo el texto entregado.
 */
/** Cuánto importa una nota (0-100): por su tipo, su nivel, palabras que delatan gravedad y la etiqueta del propio agente. */
export function importanceOf({ kind, level = '', title = '', body = '', tag = '' } = {}) {
  const base = { por_decidir: 70, faltante: 60, riesgo: 50, decision: 55, pregunta: 55, hallazgo: 45, pendiente: 30, resumen: 20, aprendizaje: 15 }[kind] ?? 10;
  let v = base + (level === 'alto' ? 30 : level === 'medio' ? 15 : 0);
  if (/cr[ií]tic|bloque|sin soporte|fuera de soporte|caduc|vulnerab|incompatib|p[eé]rdida de datos|contradic|no coincid|sin backup|expuest/i.test(`${title} ${body}`)) v += 12;
  const t = fold(tag);
  if (t === 'alta' || t === 'alto' || t === '3' || t === '5') v = Math.max(v, 85);
  else if (t === 'media' || t === 'medio' || t === '2' || t === '3') v = Math.max(v, 60);
  else if (t === 'baja' || t === 'bajo' || t === '1') v = Math.min(v, 35);
  return Math.max(0, Math.min(100, Math.round(v)));
}

/**
 * El bloque ```proyecto con el que un agente propone lo que la persona tiene que ver: hallazgos con su importancia, lo que no ha
 * encontrado y las decisiones con sus opciones. Formato en el bloque «proyecto.formato» de Cerebro.
 */
export function extractProposals(output) {
  const m = /```proyecto[ \t]*\r?\n([\s\S]*?)```/i.exec(String(output ?? ''));
  if (!m) return [];
  const j = parseJson(m[1], null);
  if (!j || typeof j !== 'object') return [];
  const out = [];
  for (const x of (Array.isArray(j.hallazgos) ? j.hallazgos : []).slice(0, 8)) {
    if (x?.titulo || x?.texto) out.push({ kind: 'hallazgo', title: x.titulo, body: x.texto, tag: x.importancia, level: x.importancia === 'alta' ? 'alto' : '' });
  }
  for (const x of (Array.isArray(j.faltan) ? j.faltan : []).slice(0, 8)) {
    if (!x?.que) continue;
    out.push({ kind: 'faltante', title: x.que, body: [x.buscado_en ? `Buscado en: ${x.buscado_en}.` : '', x.pedir_a ? `Pedirlo a: ${x.pedir_a}.` : ''].filter(Boolean).join(' '), tag: x.importancia });
  }
  for (const x of (Array.isArray(j.decisiones) ? j.decisiones : []).slice(0, 6)) {
    const options = (Array.isArray(x?.opciones) ? x.opciones : []).slice(0, 6).map((o) => (typeof o === 'string' ? { label: clip(o, 120) } : { label: clip(o?.etiqueta, 120), pros: clip(o?.pros, 240), cons: clip(o?.contras, 240) })).filter((o) => o.label);
    if (!x?.pregunta || options.length < 1) continue;
    out.push({ kind: 'por_decidir', title: x.pregunta, body: x.contexto, tag: x.importancia, meta: { options, recommendation: clip(x.recomendacion, 120), why: clip(x.motivo_recomendacion ?? x.por_que, 300) } });
  }
  return out;
}

export function extractNotes(output) {
  const text = String(output ?? '');
  const notes = [];
  const add = (n) => {
    const title = clip(n.title, 160), body = clip(n.body, 600);
    if (!title && !body) return;
    const level = RISK.includes(n.level) ? n.level : '';
    notes.push({ kind: n.kind, title, body, level, meta: n.meta ?? {}, importance: importanceOf({ kind: n.kind, level, title, body, tag: n.tag }) });
  };
  for (const p of extractProposals(text)) add(p);
  let panel = null;
  try { panel = extractPanel(text).panel; } catch { panel = null; }
  for (const c of panel?.componentes ?? []) {
    if (c.tipo === 'resumen') add({ kind: 'resumen', body: c.texto });
    else if (c.tipo === 'estado') add({ kind: 'hallazgo', title: c.titulo, body: c.motivo, level: c.nivel === 'mal' ? 'alto' : c.nivel === 'aviso' ? 'medio' : '' });
    else if (c.tipo === 'nota') add({ kind: 'hallazgo', body: c.texto, level: c.tono === 'mal' ? 'alto' : c.tono === 'aviso' ? 'medio' : '' });
    else if (c.tipo === 'riesgos') for (const it of (c.items ?? []).slice(0, 8)) add({ kind: 'riesgo', title: it.texto, level: it.nivel });
    else if (c.tipo === 'checklist' || c.tipo === 'pasos') {
      const open = (c.items ?? []).filter((it) => !it.hecho).map((it) => it.texto).filter(Boolean);
      if (open.length) add({ kind: 'pendiente', title: c.titulo || 'Lo que falta', body: open.slice(0, 8).map((x) => `· ${x}`).join(' ') });
    } else if (c.tipo === 'decision') add({ kind: 'pregunta', title: c.pregunta, body: (c.opciones ?? []).map((o) => o.etiqueta).filter(Boolean).join(' / ') });
  }
  const mem = /```memoria[ \t]*\r?\n([\s\S]*?)```/i.exec(text);
  if (mem) {
    const items = parseJson(mem[1], []);
    for (const it of Array.isArray(items) ? items.slice(0, 8) : []) {
      const kind = MEMORY_KIND[it?.kind];
      if (kind) add({ kind, title: it.title, body: it.body });
    }
  }
  if (!notes.some((n) => n.kind === 'resumen')) {
    const plain = stripPanel(text).replace(/```[\s\S]*?```/g, '').split(/\r?\n\s*\r?\n/)
      .map((p) => p.replace(/^#+\s.*$/gm, '').replace(/[*_`>|]/g, '').trim()).find((p) => p.length > 30);
    if (plain) notes.unshift({ kind: 'resumen', title: '', body: clip(plain, 320), level: '', meta: {}, importance: 20 });
  }
  return notes;
}

/** Guarda las notas de una ejecución (una vez: se reconocen por su huella). Devuelve cuántas nuevas. */
export function ingestRun(db, { workId, ticketId, runId, agentId, output, at = Date.now() }) {
  const ins = db.prepare(`INSERT OR IGNORE INTO work_notes (id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at, importance, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let n = 0;
  extractNotes(output).forEach((x, i) => {
    n += Number(ins.run(randomUUID(), workId, ticketId, runId, agentId, x.kind, x.title, x.body, x.level, `${runId}:${hash(`${x.kind}|${x.title}|${x.body}`)}`, at + i, x.importance ?? 0, JSON.stringify(x.meta ?? {})).changes);
  });
  return n;
}

/**
 * Una nota suelta en el proyecto de trabajo (p. ej. «coordinacion»: una consulta frenada o reutilizada). Sin proyecto de
 * trabajo no hace nada. Se reconoce por su clave: la misma no se apunta dos veces. Devuelve true si es nueva.
 */
export function addWorkNote(db, { workId, ticketId = null, runId = null, agentId = null, kind, title = '', body = '', level = '', key, at = Date.now(), importance = null, meta = null, status = 'open' }) {
  if (!workId) return false;
  try {
    const r = db.prepare(`INSERT OR IGNORE INTO work_notes (id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at, importance, meta, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), workId, ticketId, runId, agentId, kind, clip(title, 160), clip(body, 600), RISK.includes(level) ? level : '', String(key ?? hash(`${kind}|${title}|${body}`)).slice(0, 300), at, importance ?? importanceOf({ kind, level, title, body }), JSON.stringify(meta ?? {}), status);
    if (r.changes) db.prepare('UPDATE work_projects SET updated_at = ? WHERE id = ?').run(at, workId);
    return Number(r.changes) > 0;
  } catch {
    return false; // una nota nunca rompe lo que la provoca
  }
}

/**
 * Después de cada ejecución de un ticket (runner.js): si es de un proyecto de trabajo, lo que creó cuelga de él y lo que
 * cuenta pasa a «Reflexiones y hallazgos». Nunca rompe la ejecución.
 */
export function afterRun(db, { ticketId, runId, agentId, output, ok }) {
  try {
    const workId = workOfTicket(db, ticketId);
    if (!workId) return null;
    db.prepare('UPDATE tickets SET work_id = ? WHERE id = ? AND work_id IS NULL').run(workId, ticketId);
    adoptChildren(db, workId);
    if (ok) ingestRun(db, { workId, ticketId, runId, agentId, output });
    try { syncLinks(db, workId); } catch { /* los enlaces nunca rompen una ejecución */ }
    db.prepare('UPDATE work_projects SET updated_at = ? WHERE id = ?').run(Date.now(), workId);
    return workId;
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------- estado */

/**
 * El estado del encargo, de lo que hay (función pura, probada):
 *   done        todas las tareas terminadas;
 *   waiting     hay algo que solo puede decidir la persona (un plan por aprobar o una pregunta suya);
 *   blocked     alguna tarea bloqueada;
 *   in_progress algún agente trabajando o en cola, o ya hay trabajo hecho y queda más;
 *   review      todo lo que queda está terminado por los agentes y espera tu revisión;
 *   planning    nada ha empezado todavía.
 * tickets: [{ status, running, queued, ran }]. Progreso: terminado 1, en revisión 0,85, en marcha o ya trabajado 0,5.
 */
export function workState({ tickets = [], approvals = 0, questions = 0, verified = null, deliverable = null, steps = null } = {}) {
  const total = tickets.length;
  const counts = { total, done: 0, verified: 0, unverified: 0, review: 0, in_progress: 0, blocked: 0, todo: 0, running: 0 };
  let score = 0;
  for (const t of tickets) {
    if (t.status === 'done') {
      counts.done += 1;
      // Hecha sin evidencia (nadie usó una herramienta ni aplicó un cambio): cuenta como revisada, no como hecha.
      if (verified && !verified.has(t.id)) { counts.unverified += 1; score += 0.6; } else { counts.verified += 1; score += 1; }
      continue;
    }
    // En revisión no es hecha: espera a que una persona la acepte.
    if (t.status === 'review') { counts.review += 1; score += 0.6; continue; }
    if (t.status === 'blocked') { counts.blocked += 1; score += t.ran ? 0.3 : 0; continue; }
    if (t.running) counts.running += 1;
    if (t.status === 'in_progress' || t.running || t.queued) { counts.in_progress += 1; score += 0.5; continue; }
    counts.todo += 1;
    score += t.ran ? 0.5 : 0;
  }
  // Con flujo de trabajo, el progreso son los pasos verificados contra la evidencia.
  const flow = Array.isArray(steps) && steps.length ? { total: steps.length, verified: steps.filter((x) => x.verified).length } : null;
  const progress = flow ? Math.round((flow.verified / flow.total) * 100) : total ? Math.round((score / total) * 100) : 0;
  const ran = tickets.some((t) => t.ran || t.running);
  const complete = counts.done === total && !counts.unverified && deliverable?.ok !== false && (!flow || flow.verified === flow.total);
  let state;
  if (!total && !(flow && flow.verified)) state = 'planning';
  else if (complete && total) state = 'done';
  else if (counts.done === total && total && !approvals && !questions) state = 'incomplete';
  else if (approvals > 0 || questions > 0) state = 'waiting';
  else if (counts.blocked) state = 'blocked';
  else if (counts.in_progress) state = 'in_progress';
  else if (counts.review && counts.review + counts.done === total) state = 'review';
  else if (counts.done || ran) state = 'in_progress';
  else state = 'planning';
  return { state, label: STATES[state], progress: state === 'done' ? 100 : Math.min(progress, 95), counts, ...(flow ? { steps: flow } : {}), deliverable: deliverable ?? null };
}

/* ---------------------------------------------------------------- lectura */

const agentNames = (db) => new Map(db.prepare('SELECT id, name, title FROM agents').all().map((a) => [a.id, a]));

function ticketsOf(db, workId) {
  adoptChildren(db, workId);
  return db.prepare('SELECT id, title, description, status, priority, assignee_id, parent_id, created_at, updated_at, evidence_override FROM tickets WHERE work_id = ? ORDER BY created_at, rowid').all(workId);
}

function inList(ids) {
  return { marks: ids.map(() => '?').join(', ') || "''", ids };
}

/** Lo necesario para el estado y la lista: tareas con «trabajando», «en cola» y «ya trabajada». */
function stateInputs(db, tickets) {
  const { marks, ids } = inList(tickets.map((t) => t.id));
  const runs = ids.length ? db.prepare(`SELECT id, ticket_id, agent_id, status, started_at, finished_at, output, tool_calls FROM runs WHERE ticket_id IN (${marks}) ORDER BY started_at`).all(...ids) : [];
  const jobs = ids.length ? db.prepare(`SELECT ticket_id, status FROM jobs WHERE ticket_id IN (${marks}) AND status IN ('queued', 'running')`).all(...ids) : [];
  const approvals = ids.length ? db.prepare(`SELECT * FROM approvals WHERE ticket_id IN (${marks}) AND status = 'pending'`).all(...ids) : [];
  const questions = ids.length ? db.prepare(`SELECT * FROM messages WHERE ticket_id IN (${marks}) AND kind = 'pregunta' AND status = 'pending'`).all(...ids) : [];
  const consultas = ids.length ? db.prepare(`SELECT * FROM messages WHERE ticket_id IN (${marks}) AND kind IN ('consulta', 'aviso') ORDER BY created_at`).all(...ids) : [];
  const byTicket = new Map();
  for (const r of runs) { if (!byTicket.has(r.ticket_id)) byTicket.set(r.ticket_id, []); byTicket.get(r.ticket_id).push(r); }
  const queued = new Set(jobs.filter((j) => j.status === 'queued').map((j) => j.ticket_id));
  const consultaIds = new Set(consultas.filter((m) => m.consulta_ticket_id).map((m) => m.consulta_ticket_id));
  const shaped = tickets.map((t) => {
    const rs = byTicket.get(t.id) ?? [];
    return { ...t, runs: rs, running: rs.some((r) => r.status === 'running'), queued: queued.has(t.id), ran: rs.some((r) => r.status === 'succeeded' || r.status === 'failed'), kind: consultaIds.has(t.id) || (t.parent_id && /^Consulta de /.test(t.title)) ? 'consulta' : undefined };
  });
  return { tickets: shaped, runs, approvals, questions, consultas };
}

const RECOMPUTE_KEY = 'work_progress_evidence_v1';

/**
 * Una vez por instalación (app_settings «work_progress_evidence_v1»): el progreso de los proyectos de trabajo pasa a contar
 * con la evidencia. Los que tenían todas las tareas cerradas pero sin evidencia o sin entregable (Agora: 100 % sin diseño en
 * el hub) dejan una nota en su actividad con el progreso de verdad y lo que falta. No relanza nada ni cambia ninguna tarea.
 * Devuelve [{ id, name, progress, missing }].
 */
export function recomputeWorkProgress(db, { now = Date.now(), actor = 'system:arranque' } = {}) {
  try {
    if (db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(RECOMPUTE_KEY)) return [];
  } catch { return []; }
  const changed = [];
  for (const w of db.prepare('SELECT * FROM work_projects WHERE archived_at IS NULL').all()) {
    try {
      const s = stateInputs(db, ticketsOf(db, w.id));
      if (!s.tickets.length || s.tickets.some((t) => t.status !== 'done')) continue;
      const pi = progressInputs(db, w, s);
      const st = workState({ tickets: s.tickets, verified: pi.verified, deliverable: pi.deliverable, steps: pi.steps });
      if (st.state === 'done') continue;
      const unverified = s.tickets.filter((t) => !pi.verified.has(t.id)).length;
      const missing = [...pi.deliverable.missing, ...(unverified ? [`evidencia de ${unverified === 1 ? 'una tarea cerrada' : `${unverified} tareas cerradas`}`] : [])];
      addWorkNote(db, {
        workId: w.id, kind: 'coordinacion', level: 'bajo', key: `recompute:${RECOMPUTE_KEY}`, at: now,
        title: 'Progreso recalculado con la evidencia',
        body: `Antes 100 %, ahora ${st.progress} %. Falta: ${missing.join('; ')}. No se ha relanzado nada: decide tú cuándo seguir.`,
        meta: { type: 'progreso_recalculado', before: 100, after: st.progress, missing },
      });
      changed.push({ id: w.id, name: w.name, progress: st.progress, missing });
    } catch { /* un proyecto raro no frena el resto */ }
  }
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING').run(RECOMPUTE_KEY, String(changed.length), now, actor);
  if (changed.length) logEvent(db, { actor, type: 'work_progress_recomputed', entity_type: 'work', entity_id: null, detail: { works: changed.map((c) => ({ id: c.id, progress: c.progress })) } });
  return changed;
}

/** Qué herramientas usó una tarea (para enseñarlo junto a ella). */
function evidenceSummary(ev, ticketId) {
  const e = ev.byTicket.get(ticketId);
  return e ? { reads: e.reads, writes: e.writes, tools: [...e.tools].slice(0, 12) } : { reads: 0, writes: 0, tools: [] };
}

/** El flujo de trabajo de un proyecto con sus pasos (o null). */
export function flowOf(db, workId) {
  try {
    const f = db.prepare('SELECT * FROM work_flows WHERE work_id = ?').get(workId);
    if (!f) return null;
    const steps = db.prepare('SELECT * FROM work_flow_steps WHERE flow_id = ? ORDER BY position, created_at').all(f.id).map((x) => ({
      ...x, sources: parseJson(x.sources, []), criteria: parseJson(x.criteria, []), depends_on: parseJson(x.depends_on, []), evidence: parseJson(x.evidence, []), confirmed: parseJson(x.evidence, []).some?.((e) => e?.kind === 'persona'),
    }));
    return { ...f, steps };
  } catch { return null; }
}

/**
 * Lo que decide si el proyecto está hecho: la evidencia, qué tareas hechas lo están de verdad, el entregable y los pasos del
 * flujo comprobados. Lo usan la lista, el detalle y el recálculo de arranque.
 */
export function progressInputs(db, w, s) {
  const ev = evidenceOf(db, s.tickets);
  ev.pipeline = pipelineFacts(db, w.id);
  const verified = new Set(s.tickets.filter((t) => ticketVerified(t, s.tickets, ev)).map((t) => t.id));
  const deliverable = deliverableOf(w, ev);
  const flow = flowOf(db, w.id);
  const byId = new Map(s.tickets.map((t) => [t.id, t]));
  const steps = flow ? flow.steps.map((st) => {
    const ticket = st.ticket_id ? byId.get(st.ticket_id) : null;
    const chk = stepCheck(st, { ev, ticket, tickets: s.tickets });
    return { id: st.id, verified: chk.verified, checks: chk.checks };
  }) : null;
  return { ev, verified, deliverable, flow, steps };
}

const lastActivity = (w, tickets, runs, notes = []) => Math.max(w.updated_at ?? 0, w.created_at ?? 0, ...tickets.map((t) => t.updated_at ?? 0), ...runs.map((r) => r.finished_at ?? r.started_at ?? 0), ...notes.map((n) => n.created_at ?? 0));

/** Proyectos de trabajo visibles, del proyecto indicado (o de todos los que puede ver), con estado y progreso. */
// El flujo de entrega (work_pipeline.js) se engancha aquí sin importarlo (evita un ciclo): (db, workId, detail) => { state, label, progress, view } | null.
let deliveryHook = null;
export const setDeliveryHook = (fn) => { deliveryHook = fn; };
function withDelivery(db, workId, st, detail) {
  if (!deliveryHook) return { st, view: null };
  try {
    const r = deliveryHook(db, workId, detail);
    if (!r) return { st, view: null };
    return { st: { ...st, state: r.state, label: r.label, progress: r.progress }, view: r.view };
  } catch { return { st, view: null }; }
}

export function listWork(db, access, { projectId = null, archived = false } = {}) {
  const f = access.sql('w.project_id');
  const rows = db.prepare(`SELECT w.* FROM work_projects w WHERE ${f.clause} ${projectId ? 'AND w.project_id = ?' : ''} AND w.archived_at IS ${archived ? 'NOT ' : ''}NULL ORDER BY w.updated_at DESC LIMIT 100`)
    .all(...f.args, ...(projectId ? [projectId] : []));
  const names = agentNames(db);
  return rows.map((w) => {
    const base = ticketsOf(db, w.id);
    const s = stateInputs(db, base);
    const pi = progressInputs(db, w, s);
    const base0 = workState({ tickets: s.tickets, approvals: s.approvals.length, questions: s.questions.length, verified: pi.verified, deliverable: pi.deliverable, steps: pi.steps });
    const { st, view } = withDelivery(db, w.id, base0, { evidence: { steps: pi.steps }, tasks: s.tickets });
    const team = [...new Set(s.tickets.map((t) => t.assignee_id).filter(Boolean))];
    return {
      id: w.id, project_id: w.project_id, name: w.name, client: w.client, goal: w.goal, origin: w.origin, created_by: w.created_by, created_at: w.created_at,
      ...st, last_activity: lastActivity(w, base, s.runs),
      team: team.map((id) => ({ id, name: names.get(id)?.name ?? id })),
      waiting_you: s.approvals.length + s.questions.length + (view?.plan?.status === 'propuesto' ? 1 : 0),
      ...(view ? { delivery: { stage: view.stage, total: view.total, label: view.label, status: view.status } } : {}),
    };
  });
}

/** Lo que no sale en «Reflexiones y hallazgos»: tiene su sitio (panel, enlaces, actividad). */
export const HIDDEN_KINDS = new Set(['acuse', 'coordinacion', 'enlace', 'aporte', 'faltante', 'por_decidir']);
const DESIGN_TOOL = /(^|_)(crear_proyecto|nueva_version|set_[a-z_]+|aplicar_[a-z_]+|importar_[a-z_]+|generar_[a-z_]+)$/;
const isHubConnector = (name) => /dise[ñn]ador|design|hub/i.test(String(name ?? ''));
const docTitle = (output) => {
  const m = /^#{1,3}\s+(.+)$/m.exec(stripPanel(String(output ?? '')));
  return m ? clip(m[1].replace(/[*_`]/g, ''), 120) : '';
};

/** Detalle completo: cabecera con estado, equipo, tareas, reflexiones y hallazgos, entregables, actividad. */
export function workDetail(db, workId, { user = null, access = null } = {}) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  if (!w || (access && !access.can(w.project_id))) throw new WorkError('Proyecto no encontrado', 404);
  const names = agentNames(db);
  const nameOf = (id) => names.get(id)?.name ?? id ?? '';
  const base = ticketsOf(db, workId);
  const s = stateInputs(db, base);
  const pi = progressInputs(db, w, s);
  const st0 = workState({ tickets: s.tickets, approvals: s.approvals.length, questions: s.questions.length, verified: pi.verified, deliverable: pi.deliverable, steps: pi.steps });
  // Con flujo de entrega, el estado y el progreso son los de sus etapas (con su evidencia y el plan en Gestión).
  const { st, view: delivery } = withDelivery(db, workId, st0, { evidence: { steps: pi.steps }, tasks: s.tickets });
  const notes = db.prepare('SELECT * FROM work_notes WHERE work_id = ? ORDER BY created_at DESC LIMIT 300').all(workId);
  const byId = new Map(s.tickets.map((t) => [t.id, t]));
  const consultaOf = new Map(s.consultas.filter((m) => m.consulta_ticket_id).map((m) => [m.consulta_ticket_id, m]));
  const feedback = db.prepare("SELECT * FROM agent_feedback WHERE work_id = ? AND status = 'active' ORDER BY created_at DESC").all(workId);

  const resumenOf = new Map();
  for (const n of [...notes].reverse()) if (n.kind === 'resumen' && n.ticket_id) resumenOf.set(n.ticket_id, n.body);
  const tasks = s.tickets.map((t) => {
    const done = t.runs.filter((r) => r.finished_at);
    const last = done.at(-1);
    const c = consultaOf.get(t.id);
    const isConsulta = !!c || (!!t.parent_id && /^Consulta de /.test(t.title));
    const waitsOn = s.consultas.filter((m) => m.ticket_id === t.id && m.kind === 'consulta' && m.status === 'pending' && m.consulta_ticket_id).map((m) => m.consulta_ticket_id);
    return {
      id: t.id, title: t.title, status: t.status, priority: t.priority, assignee_id: t.assignee_id, assignee: nameOf(t.assignee_id),
      parent_id: t.parent_id, kind: !t.parent_id ? 'tarea' : isConsulta ? 'consulta' : 'delegada',
      asked_by: c ? nameOf(c.from_agent) : isConsulta ? nameOf(byId.get(t.parent_id)?.assignee_id) : '',
      depends_on: [...new Set([...(t.parent_id && !isConsulta ? [t.parent_id] : []), ...waitsOn])].filter((x) => byId.has(x)),
      waits_on: waitsOn.filter((x) => byId.has(x)),
      running: t.running, queued: t.queued,
      started_at: t.runs[0]?.started_at ?? null,
      ended_at: t.status === 'done' ? (last?.finished_at ?? t.updated_at) : null,
      updated_at: t.updated_at, created_at: t.created_at,
      last_run: last ? { id: last.id, status: last.status, at: last.finished_at } : null,
      result: resumenOf.get(t.id) ?? (last?.status === 'failed' ? clip(last.output, 240) : ''),
      liked: feedback.some((f) => f.target_kind === 'ticket' && f.target_id === t.id && f.kind !== 'ajuste'),
      verified: pi.verified.has(t.id), evidence: evidenceSummary(pi.ev, t.id),
    };
  });

  // Equipo: quien coordina (el IT Manager), cada agente con tareas y la persona que lo pidió.
  const members = new Map();
  const member = (id) => {
    if (!members.has(id)) members.set(id, { id, name: nameOf(id), title: names.get(id)?.title ?? '', tasks: [], consultas: 0, now: null, queued: false, liked: 0, adjusted: 0 });
    return members.get(id);
  };
  if (w.lead_agent_id) member(w.lead_agent_id).lead = true;
  for (const t of tasks) {
    if (!t.assignee_id) continue;
    const m = member(t.assignee_id);
    m.tasks.push({ id: t.id, title: t.title, status: t.status, kind: t.kind });
    if (t.kind === 'consulta') m.consultas += 1;
    if (t.running) m.now = t.title;
    if (t.queued) m.queued = true;
  }
  for (const f of db.prepare("SELECT agent_id, kind, COUNT(*) AS n FROM agent_feedback WHERE status = 'active' GROUP BY agent_id, kind").all()) {
    if (!members.has(f.agent_id)) continue;
    if (f.kind === 'ajuste') members.get(f.agent_id).adjusted += Number(f.n); else members.get(f.agent_id).liked += Number(f.n);
  }
  const team = [...members.values()].map((m) => {
    const own = m.tasks.filter((t) => t.kind !== 'consulta');
    const role = m.lead ? 'Coordina el equipo y reparte el trabajo'
      : own.length ? clip(own[0].title, 90) + (own.length > 1 ? ` (+${own.length - 1})` : '')
        : m.consultas ? `Responde consultas del equipo (${m.consultas})` : '';
    const open = m.tasks.filter((t) => t.status !== 'done');
    const doing = m.now ? `Trabajando en «${clip(m.now, 70)}»` : m.queued ? 'En cola' : open.some((t) => t.status === 'blocked') ? 'Bloqueado' : open.some((t) => t.status === 'review') ? 'Esperando tu revisión' : open.length ? 'Con tareas pendientes' : m.tasks.length ? 'Ha terminado su parte' : m.lead ? 'Pendiente de lo que entregue el equipo' : '';
    return { ...m, role, doing, open: open.length, done: m.tasks.length - open.length, kind: 'agent' };
  }).sort((a, b) => (b.lead ? 1 : 0) - (a.lead ? 1 : 0) || Number(!!b.now) - Number(!!a.now) || b.tasks.length - a.tasks.length);
  const people = w.created_by ? [{ id: `user:${w.created_by}`, name: w.created_by, kind: 'person', role: 'Pidió el encargo y decide' }] : [];

  // Entregables: los documentos que escriben (su resultado), los diseños del hub y los cambios hechos en sistemas.
  const deliverables = [];
  const seen = new Set();
  for (const t of s.tickets) {
    const ok = t.runs.filter((r) => r.status === 'succeeded');
    const last = ok.at(-1);
    if (last && String(last.output ?? '').length > 500 && !consultaOf.has(t.id) && !/^Consulta de /.test(t.title)) {
      const heading = docTitle(last.output);
      // Un título genérico («Diagnóstico») no dice nada en la lista: entonces manda el de la tarea.
      const title = heading && heading.length >= 28 ? heading : t.title;
      if (heading || !t.parent_id) deliverables.push({ id: `doc:${last.id}`, kind: 'documento', title, sub: title === heading ? t.title : heading, ticket_id: t.id, run_id: last.id, agent_id: t.assignee_id, agent: nameOf(t.assignee_id), at: last.finished_at });
    }
    for (const r of t.runs) {
      for (const c of parseJson(r.tool_calls, []) ?? []) {
        if (c.status !== 'ok') continue;
        const hub = isHubConnector(c.connector);
        if (!(c.write || (hub && DESIGN_TOOL.test(c.tool ?? '')))) continue;
        const key = `${c.connector}|${c.tool}|${c.arguments}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const args = parseJson(c.arguments, {});
        const label = args?.nombre ?? args?.name ?? args?.titulo ?? args?.cliente ?? args?.proyecto ?? args?.project_id ?? args?.id ?? '';
        deliverables.push({ id: `tool:${hash(key)}`, kind: hub ? 'diseno' : 'cambio', title: `${c.connector} › ${c.tool}${label ? ` (${clip(label, 60)})` : ''}`, ticket_id: t.id, run_id: r.id, agent_id: r.agent_id, agent: nameOf(r.agent_id), at: r.finished_at ?? r.started_at, link: hub ? '#/disenos' : '' });
      }
    }
  }
  deliverables.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  for (const d of deliverables) d.liked = feedback.some((f) => f.target_kind === 'deliverable' && f.target_id === d.id && f.kind !== 'ajuste');

  // Lo que te espera: planes por aprobar y preguntas de los agentes.
  // Los cambios que los agentes proponen en sistemas externos y esperan a una persona, con las tres respuestas.
  const tIds = s.tickets.map((t) => t.id);
  const changes = tIds.length ? db.prepare(`SELECT * FROM connector_actions WHERE source_type = 'ticket' AND status = 'proposed' AND source_id IN (${tIds.map(() => '?').join(',')}) ORDER BY created_at`).all(...tIds) : [];
  const viewer = access ?? (user ? { admin: user.role === 'admin' } : null);
  const permOf = (fn) => { try { return fn(); } catch { return null; } };
  const waiting = [
    ...changes.map((c) => ({ kind: 'cambio', id: c.id, ticket_id: c.source_id, agent: nameOf(c.agent_id), agent_id: c.agent_id, title: clip(c.title, 140), at: c.created_at, link: '#/aprobaciones', repeats: c.repeats ?? 0, perm: permOf(() => describeChangeRow(db, c, viewer)) })),
    ...s.approvals.map((a) => ({ kind: 'aprobacion', id: a.id, perm: permOf(() => describePlanRow(db, a, byId.get(a.ticket_id), viewer)), ticket_id: a.ticket_id, agent: nameOf(a.agent_id), title: `Aprobar el plan de «${clip(byId.get(a.ticket_id)?.title, 80)}»`, at: a.created_at, link: '#/aprobaciones' })),
    ...s.questions.map((q) => ({ kind: 'pregunta', id: q.id, ticket_id: q.ticket_id, agent: nameOf(q.from_agent), title: clip(q.body, 200), at: q.created_at, link: `#/tablero/${q.ticket_id}` })),
  ];

  const insights = notes.filter((n) => !HIDDEN_KINDS.has(n.kind)).map((n) => ({
    id: n.id, kind: n.kind, title: n.title, body: n.body, level: n.level, agent_id: n.agent_id, agent: nameOf(n.agent_id), ticket_id: n.ticket_id,
    task: n.ticket_id ? clip(byId.get(n.ticket_id)?.title, 90) : '', at: n.created_at,
    liked: feedback.some((f) => f.target_kind === 'note' && f.target_id === n.id && f.kind !== 'ajuste'),
  }));

  const next = nextStep(st.state, { tasks, waiting, team, deliverable: pi.deliverable });
  const startedAt = Math.min(w.created_at, ...s.runs.map((r) => r.started_at ?? Infinity));
  const project = db.prepare('SELECT id, name FROM projects WHERE id = ?').get(w.project_id);
  return {
    id: w.id, name: w.name, client: w.client, goal: w.goal, origin: w.origin, created_by: w.created_by, conversation_id: w.conversation_id,
    project: project ?? { id: w.project_id, name: w.project_id }, archived_at: w.archived_at,
    ...st, delivery, evidence: { deliverable: pi.deliverable, design: pi.ev.design, steps: pi.steps, unverified: tasks.filter((t) => t.status === 'done' && !t.verified).map((t) => ({ id: t.id, title: t.title })) },
    flow: pi.flow ? { id: pi.flow.id, name: pi.flow.name, launched_at: pi.flow.launched_at, steps: pi.flow.steps.map((x, i) => ({ id: x.id, n: i + 1, name: x.name, owner: x.owner, ticket_id: x.ticket_id, depends_on: x.depends_on, verified: !!pi.steps?.[i]?.verified })) } : null,
    started_at: startedAt, created_at: w.created_at, last_activity: lastActivity(w, base, s.runs, notes), next_step: delivery ? delivery.label : next,
    waiting, team, people, tasks, insights, deliverables, feed: feedOf(db, w, { tasks, s, notes, feedback, nameOf }),
    can_feedback: !!user && (user.role === 'admin' || user.username === w.created_by),
    can_edit: !!user && (user.role === 'admin' || user.username === w.created_by),
  };
}

function nextStep(state, { tasks, waiting, team, deliverable = null }) {
  const open = tasks.filter((t) => t.status !== 'done');
  if (state === 'incomplete') {
    if (deliverable?.missing?.length) return `Falta ${deliverable.missing.join(' y ')}.`;
    const n = tasks.filter((t) => t.status === 'done' && !t.verified).length;
    return `${n === 1 ? 'Una tarea se cerró' : `${n} tareas se cerraron`} sin evidencia de lo hecho: relánzalas o dalas por buenas diciendo por qué.`;
  }
  if (state === 'done') return 'Revisar los entregables y dar el encargo por cerrado.';
  if (state === 'waiting') {
    const a = waiting.filter((x) => x.kind === 'aprobacion').length, q = waiting.length - a;
    return [a ? `aprobar ${a === 1 ? 'un plan' : `${a} planes`}` : '', q ? `responder ${q === 1 ? 'una pregunta' : `${q} preguntas`}` : ''].filter(Boolean).join(' y ').replace(/^./, (c) => c.toUpperCase()) + ' para que el equipo siga.';
  }
  if (state === 'blocked') {
    const b = open.find((t) => t.status === 'blocked');
    return `Desbloquear «${clip(b?.title, 80)}»${b?.assignee ? ` (${b.assignee})` : ''}.`;
  }
  if (state === 'review') return `Revisar ${open.length === 1 ? 'el resultado de una tarea' : `los resultados de ${open.length} tareas`}.`;
  if (state === 'in_progress') {
    const r = tasks.find((t) => t.running);
    if (r) return `${r.assignee} trabaja en «${clip(r.title, 80)}».`;
    const q = tasks.find((t) => t.queued);
    if (q) return `${q.assignee} empieza «${clip(q.title, 80)}» en cuanto quede libre.`;
    const p = open.find((t) => t.status === 'todo' || t.status === 'in_progress');
    return p ? `Seguir con «${clip(p.title, 80)}»${p.assignee ? ` (${p.assignee})` : ''}.` : 'El equipo sigue trabajando.';
  }
  return team.length ? 'Arrancar las tareas del equipo.' : 'Repartir el trabajo.';
}

/** Actividad: lo que ha pasado, de lo más nuevo a lo más antiguo (encargos, consultas, ejecuciones, reconocimientos, acuses). */
function feedOf(db, w, { tasks, s, notes, feedback, nameOf }) {
  const items = [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  items.push({ at: w.created_at, kind: 'inicio', who: w.created_by || nameOf(w.lead_agent_id), text: `Encargo creado: ${w.name}` });
  for (const t of tasks) {
    if (t.kind === 'tarea') items.push({ at: t.created_at, kind: 'tarea', who: nameOf(w.lead_agent_id) || 'IT Manager', agent_id: w.lead_agent_id, text: `encargó «${clip(t.title, 90)}» a ${t.assignee || 'nadie todavía'}`, ticket_id: t.id });
    else if (t.kind === 'delegada') items.push({ at: t.created_at, kind: 'tarea', who: nameOf(byId.get(t.parent_id)?.assignee_id), agent_id: byId.get(t.parent_id)?.assignee_id, text: `delegó «${clip(t.title, 90)}» en ${t.assignee}`, ticket_id: t.id });
  }
  for (const m of s.consultas) {
    if (m.kind === 'consulta') items.push({ at: m.created_at, kind: 'consulta', who: nameOf(m.from_agent), agent_id: m.from_agent, text: `preguntó a ${nameOf(m.to_agent)}: ${clip(m.body, 140)}`, ticket_id: m.ticket_id });
    if (m.kind === 'consulta' && m.answered_at && m.status === 'answered') items.push({ at: m.answered_at, kind: 'respuesta', who: nameOf(m.to_agent), agent_id: m.to_agent, text: `respondió a ${nameOf(m.from_agent)}`, ticket_id: m.ticket_id });
    if (m.kind === 'aviso') items.push({ at: m.created_at, kind: 'aviso', who: nameOf(m.from_agent), agent_id: m.from_agent, text: `avisó a ${nameOf(m.to_agent)}: ${clip(m.body, 140)}`, ticket_id: m.ticket_id });
  }
  for (const r of s.runs) {
    const t = byId.get(r.ticket_id);
    items.push({ at: r.started_at, kind: 'empieza', who: nameOf(r.agent_id), agent_id: r.agent_id, text: `empezó «${clip(t?.title, 90)}»`, ticket_id: r.ticket_id });
    if (r.finished_at) items.push({ at: r.finished_at, kind: r.status === 'succeeded' ? 'termina' : 'falla', who: nameOf(r.agent_id), agent_id: r.agent_id, text: `${r.status === 'succeeded' ? 'terminó' : 'no pudo terminar'} «${clip(t?.title, 90)}»`, ticket_id: r.ticket_id });
  }
  for (const a of s.approvals) items.push({ at: a.created_at, kind: 'espera', who: nameOf(a.agent_id), agent_id: a.agent_id, text: 'propone un plan: espera tu aprobación', ticket_id: a.ticket_id });
  for (const q of s.questions) items.push({ at: q.created_at, kind: 'espera', who: nameOf(q.from_agent), agent_id: q.from_agent, text: `te pregunta: ${clip(q.body, 140)}`, ticket_id: q.ticket_id });
  for (const f of feedback) items.push({ at: f.created_at, kind: 'reconocimiento', who: f.username, text: `${f.kind === 'ajuste' ? 'pidió un ajuste a' : f.kind === 'sigue_asi' ? 'marcó «sigue así» a' : 'dio las gracias a'} ${nameOf(f.agent_id)}${f.target_title ? ` por «${clip(f.target_title, 70)}»` : ''}` });
  for (const n of notes.filter((x) => x.kind === 'acuse')) items.push({ at: n.created_at, kind: 'acuse', who: nameOf(n.agent_id), agent_id: n.agent_id, text: n.body });
  // Coordinación: consultas entre agentes frenadas por una guarda o reutilizadas (src/messaging.js).
  for (const n of notes.filter((x) => x.kind === 'coordinacion')) items.push({ at: n.created_at, kind: 'coordinacion', who: 'Teamit', agent_id: null, text: `${n.title}: ${n.body}`, ticket_id: n.ticket_id });
  return items.filter((x) => x.at).sort((a, b) => b.at - a.at).slice(0, 80);
}

/** El documento que entregó un agente (su resultado, sin los bloques del protocolo). */
export function workDocument(db, workId, runId, access = null) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  if (!w || (access && !access.can(w.project_id))) throw new WorkError('Proyecto no encontrado', 404);
  const r = db.prepare('SELECT r.id, r.agent_id, r.output, r.finished_at, t.title FROM runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.id = ? AND t.work_id = ?').get(runId, workId);
  if (!r) throw new WorkError('Documento no encontrado', 404);
  const body = stripPanel(String(r.output ?? '')).replace(/```(?:delegar|mejora_herramienta|mejora|memoria|mensaje|subagente|habilidades|hallazgo|inventario|acceso|cambios|recordatorios|acciones|proyecto|flujo)[ \t]*\r?\n[\s\S]*?```/gi, '').trim();
  const title = docTitle(r.output) || r.title;
  // El título ya va en la cabecera de la ventana: fuera el encabezado que lo repite al principio del documento.
  const top = body.match(/^#{1,3}[ \t]+(.+)\r?\n+/);
  const clean = top && top[1].trim() === title ? body.slice(top[0].length).trim() : body;
  return { run_id: r.id, agent_id: r.agent_id, title, task: r.title, at: r.finished_at, body: clean };
}

/** Cambia nombre, cliente u objetivo, o lo archiva. Quien lo pidió o un administrador. */
export function updateWork(db, workId, body, { user, access }) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  if (!w || !access.can(w.project_id)) throw new WorkError('Proyecto no encontrado', 404);
  if (!(user.role === 'admin' || user.username === w.created_by)) throw new WorkError('Solo quien pidió el encargo o un administrador lo cambian', 403);
  const name = body.name !== undefined ? clip(body.name, 140) : w.name;
  if (!name) throw new WorkError('El proyecto necesita un nombre');
  const client = body.client !== undefined ? clip(body.client, 80) : w.client;
  const goal = body.goal !== undefined ? clip(body.goal, 600) : w.goal;
  const archived = body.archived === undefined ? w.archived_at : body.archived ? (w.archived_at ?? Date.now()) : null;
  db.prepare('UPDATE work_projects SET name = ?, client = ?, goal = ?, archived_at = ?, updated_at = ? WHERE id = ?').run(name, client, goal, archived, Date.now(), workId);
  return db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
}

/* ---------------------------------------------------------------- relleno de lo que ya existía */

const BACKFILL_KEY = 'work_backfill_v1';

/**
 * Una vez por instalación (app_settings «work_backfill_v1»): los planes del chat ya aprobados que eran trabajo de equipo
 * (dos o más tareas, o tareas con consultas o delegaciones) pasan a tener su proyecto de trabajo, con sus notas sacadas de
 * lo que ya entregaron los agentes. Así, tras actualizar, se ve también el encargo que ya está en marcha. Devuelve cuántos.
 */
export function backfillWork(db, { force = false, now = Date.now() } = {}) {
  if (!force && db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(BACKFILL_KEY)) return 0;
  let made = 0;
  const actions = db.prepare("SELECT a.*, c.project_id, c.created_by FROM chat_actions a JOIN chat_conversations c ON c.id = a.conversation_id WHERE a.kind = 'create_tickets' AND a.status = 'applied' ORDER BY a.created_at").all();
  db.exec('BEGIN');
  try {
    for (const a of actions) {
      const result = parseJson(a.result, {});
      const ids = (result.ticket_ids ?? []).filter((id) => db.prepare('SELECT 1 AS x FROM tickets WHERE id = ?').get(id));
      if (!ids.length || result.work_id) continue;
      const { marks } = inList(ids);
      if (db.prepare(`SELECT 1 AS x FROM tickets WHERE id IN (${marks}) AND work_id IS NOT NULL`).get(...ids)) continue;
      const children = Number(db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE parent_id IN (${marks})`).get(...ids).n);
      const existing = db.prepare('SELECT * FROM work_projects WHERE conversation_id = ? AND archived_at IS NULL ORDER BY created_at DESC LIMIT 1').get(a.conversation_id);
      if (!existing && ids.length < 2 && !children) continue;
      const payload = parseJson(a.payload, {});
      const tickets = db.prepare(`SELECT title FROM tickets WHERE id IN (${marks})`).all(...ids);
      let w = existing;
      if (!w) {
        const client = detectClient([a.title, ...tickets.map((t) => t.title)]);
        w = createWork(db, {
          projectId: result.project_id ?? a.project_id ?? 'general', name: payload.proyecto?.nombre ?? workName({ title: a.title, client }), client,
          goal: requestOf(db, a.conversation_id, a.message_id), origin: 'backfill', conversationId: a.conversation_id, actionId: a.id,
          createdBy: a.decided_by ?? a.created_by ?? '', now: a.decided_at ?? a.created_at ?? now,
        });
        made += 1;
      }
      db.prepare(`UPDATE tickets SET work_id = ? WHERE id IN (${marks})`).run(w.id, ...ids);
      adoptChildren(db, w.id);
      db.prepare('UPDATE chat_actions SET result = ? WHERE id = ?').run(JSON.stringify({ ...result, work_id: w.id }), a.id);
      for (const r of db.prepare("SELECT r.id, r.ticket_id, r.agent_id, r.output, r.finished_at FROM runs r JOIN tickets t ON t.id = r.ticket_id WHERE t.work_id = ? AND r.status = 'succeeded'").all(w.id)) {
        ingestRun(db, { workId: w.id, ticketId: r.ticket_id, runId: r.id, agentId: r.agent_id, output: r.output, at: r.finished_at ?? now });
      }
      const last = db.prepare('SELECT MAX(updated_at) AS m FROM tickets WHERE work_id = ?').get(w.id).m;
      if (last) db.prepare('UPDATE work_projects SET updated_at = MAX(updated_at, ?) WHERE id = ?').run(last, w.id);
    }
    db.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'system') ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(BACKFILL_KEY, JSON.stringify({ made, at: now }), now);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  if (made) logEvent(db, { actor: 'system', type: 'work_backfill', detail: { made } });
  return made;
}
