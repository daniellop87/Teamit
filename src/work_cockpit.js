import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { getPrompt } from './prompts.js';
import { rollupParents } from './rollup.js';
import { WorkError, workOfTicket } from './work.js';
import { workConnectorsView } from './work_connectors.js';
import { workLinks } from './work_links.js';
import { evidenceOf, ticketVerified } from './work_evidence.js';
import { connectorNeeds } from './work_needs.js';

/**
 * El panel de control del proyecto de trabajo (lo que ve la persona al abrirlo): resumen, panel de hallazgos y decisiones,
 * tablero y conectores. Todo se calcula de lo que ya hay (workDetail + work_notes), sin pedir nada al modelo.
 *
 * Qué depende de la persona (en este orden): decisiones por tomar, preguntas, información que no han encontrado, planes por
 * aprobar y tareas en revisión. Lo que la persona contesta o decide se guarda como nota («aporte» o «decision»), se deja como
 * comentario en la tarea del agente que lo esperaba y se vuelve a encolar (rollup y cola de siempre).
 */

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const parse = (t, fallback) => { try { return JSON.parse(t); } catch { return fallback; } };
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const DAY = 86_400_000;

/* ---------------------------------------------------------------- tablero */

export const BOARD_COLUMNS = [
  { id: 'pendiente', label: 'Pendiente' }, { id: 'en_curso', label: 'En curso' }, { id: 'esperando', label: 'Esperando' },
  { id: 'revision', label: 'En revisión' }, { id: 'hecha', label: 'Hecha' },
];

/** En qué columna del tablero está una tarea (de workDetail.tasks) y por qué espera. */
export function boardColumn(t, { approvals = new Set(), questions = new Set() } = {}) {
  if (t.status === 'done') return { column: 'hecha', why: '' };
  if (t.status === 'review') return { column: 'revision', why: '' };
  if (t.status === 'blocked') return { column: 'esperando', why: 'Bloqueada' };
  if (approvals.has(t.id)) return { column: 'esperando', why: 'Espera que apruebes su plan' };
  if (questions.has(t.id)) return { column: 'esperando', why: 'Espera tu respuesta' };
  if (t.waits_on?.length) return { column: 'esperando', why: 'Espera la respuesta de otro agente' };
  if (t.running || t.queued || t.status === 'in_progress') return { column: 'en_curso', why: '' };
  return { column: 'pendiente', why: '' };
}

const STATUS_OF_COLUMN = { pendiente: 'todo', en_curso: 'in_progress', esperando: 'blocked', revision: 'review', hecha: 'done' };

/* ---------------------------------------------------------------- resumen */

const DEP_LABEL = { paso: ['paso tuyo del flujo', 'pasos tuyos del flujo'], conector: ['conector por arreglar', 'conectores por arreglar'], comprobar: ['tarea sin evidencia', 'tareas sin evidencia'], plan_gestion: ['plan en Gestión por confirmar', 'planes en Gestión por confirmar'], mejora: ['dato que falta en la CMDB', 'datos que faltan en la CMDB'], decision: ['decisión', 'decisiones'], pregunta: ['pregunta', 'preguntas'], faltante: ['dato que no encuentran', 'datos que no encuentran'], aprobacion: ['plan por aprobar', 'planes por aprobar'], revision: ['tarea por revisar', 'tareas por revisar'] };

/**
 * La frase de estado de un vistazo (función pura, probada). Prioridad: terminado; te espera (algo depende de ti); bloqueado; sin arrancar;
 * en marcha. `depends`: [{ type }], `blocked`: [{ title, agent }].
 */
export function summaryState({ state = 'planning', progress = 0, depends = [], blocked = [], missing = [] } = {}) {
  if (state === 'done') return { key: 'done', tone: 'ok', headline: 'Terminado · 100 %', reason: 'Todas las tareas están cerradas con evidencia de lo hecho.' };
  if (state === 'incomplete' && !depends.some((d) => d.type !== 'comprobar')) {
    return { key: 'incomplete', tone: 'warn', headline: `Falta comprobar · ${progress} %`, reason: missing.length ? `Las tareas están cerradas, pero falta ${missing.join(' y ')}.` : 'Hay tareas cerradas sin evidencia de lo hecho.' };
  }
  if (depends.length) {
    const by = {};
    for (const d of depends) { const t = d.type === 'pregunta_agente' ? 'pregunta' : d.type; by[t] = (by[t] ?? 0) + 1; }
    const parts = Object.entries(by).map(([t, n]) => `${n} ${(DEP_LABEL[t] ?? [t, t])[n === 1 ? 0 : 1]}`);
    return { key: 'waiting', tone: 'warn', headline: 'Te espera', reason: `${depends.length === 1 ? 'Hay 1 cosa que depende de ti' : `Hay ${depends.length} cosas que dependen de ti`}: ${parts.join(', ')}.` };
  }
  if (blocked.length) {
    const b = blocked[0];
    return { key: 'blocked', tone: 'bad', headline: `Bloqueado por «${clip(b.title, 70)}»`, reason: `${b.agent ? `${b.agent} no puede seguir` : 'No puede seguir'}${b.why ? `: ${b.why.toLowerCase()}` : ''}.${blocked.length > 1 ? ` Hay ${blocked.length - 1} más.` : ''}` };
  }
  if (state === 'planning') return { key: 'planning', tone: '', headline: 'Sin arrancar', reason: 'Nadie ha empezado todavía.' };
  return { key: 'running', tone: 'blue', headline: `En marcha · ${progress} %`, reason: 'No hay nada que dependa de ti ahora mismo.' };
}

const rankOf = (n, now) => (n.importance ?? 0) + Math.max(0, 20 - Math.floor((now - n.created_at) / DAY) * 2);
const levelOf = (imp) => (imp >= 70 ? 'alta' : imp >= 45 ? 'media' : 'baja');

/** Todo lo que el proyecto necesita de la persona, numerado. Cada elemento lleva las acciones que admite en línea. */
function dependsOnYou({ detail, open, reviewTasks, pendingQuestions, needs = [] }) {
  const out = [];
  const add = (x) => out.push({ n: out.length + 1, ...x });
  // Lo primero: los conectores que faltan (sin ellos el equipo trabaja a ciegas).
  for (const n of needs) add({ type: 'conector', id: n.id, title: n.title, detail: n.detail, connector: n.connector, fix: n.fix, label: n.label, link: n.link ?? '', blocking: n.blocking, tools: n.tools ?? [], actions: ['arreglar'] });
  for (const n of open.filter((x) => x.kind === 'por_decidir').sort((a, b) => b.importance - a.importance)) {
    const meta = parse(n.meta, {});
    add({ type: 'decision', id: n.id, title: n.title, agent_id: n.agent_id, agent: nameOf(detail, n.agent_id), ticket_id: n.ticket_id, options: meta.options ?? [], recommendation: meta.recommendation ?? '', why: meta.why ?? '', actions: ['decidir'] });
  }
  for (const q of pendingQuestions) add({ type: 'pregunta_agente', id: q.id, title: q.title, agent_id: q.agent_id, agent: q.agent, ticket_id: q.ticket_id, actions: ['responder'] });
  for (const n of open.filter((x) => x.kind === 'pregunta').sort((a, b) => b.importance - a.importance)) {
    add({ type: 'pregunta', id: n.id, title: n.title || n.body, detail: n.title ? n.body : '', agent_id: n.agent_id, agent: nameOf(detail, n.agent_id), ticket_id: n.ticket_id, actions: ['aportar', 'no_se', 'derivar'] });
  }
  for (const n of open.filter((x) => x.kind === 'faltante').sort((a, b) => b.importance - a.importance)) {
    add({ type: 'faltante', id: n.id, title: n.title, detail: n.body, agent_id: n.agent_id, agent: nameOf(detail, n.agent_id), ticket_id: n.ticket_id, actions: ['aportar', 'no_se', 'derivar'] });
  }
  for (const a of detail.waiting.filter((x) => x.kind === 'aprobacion')) add({ type: 'aprobacion', id: a.id, title: a.title, agent: a.agent, ticket_id: a.ticket_id, link: a.link, perm: a.perm ?? null, actions: ['abrir'] });
  for (const a of detail.waiting.filter((x) => x.kind === 'cambio')) add({ type: 'cambio', id: a.id, title: a.title, agent_id: a.agent_id, agent: a.agent, ticket_id: a.ticket_id, link: a.link, repeats: a.repeats, perm: a.perm ?? null, actions: ['permiso'] });
  for (const t of reviewTasks) add({ type: 'revision', id: t.id, title: t.title, agent_id: t.assignee_id, agent: t.assignee, ticket_id: t.id, result: t.result, verified_ok: hasEvidence(t), actions: ['aceptar', 'devolver'] });
  // Los pasos del flujo que son de la persona (su revisión), cuando lo anterior ya está entregado.
  const flow = detail.flow?.steps ?? [];
  const delivered = (id) => { const s = flow.find((x) => x.id === id); if (!s || s.verified) return true; const t = s.ticket_id && detail.tasks.find((x) => x.id === s.ticket_id); return !!t && ['review', 'done'].includes(t.status); };
  for (const s of flow.filter((x) => x.owner === 'persona' && !x.verified && (x.depends_on ?? []).every(delivered))) add({ type: 'paso', id: s.id, title: `Paso ${s.n} · ${s.name}`, actions: ['confirmar'] });
  // Flujo de entrega: el plan en Gestión espera el clic de la persona (se confirma en Flujo) y los datos que faltan, pedidos
  // como mejora, bloquean al equipo hasta que alguien los añada a la CMDB o a BookStack.
  const dv = detail.delivery ?? null;
  if (dv?.plan?.status === 'propuesto') add({ type: 'plan_gestion', id: dv.plan.id, title: 'Plan en Gestión: espera tu confirmación', detail: `${dv.plan.changes.length} cambios (proyecto, fases y tareas). Hasta que lo confirmes no se escribe nada en Gestión.`, actions: ['ver_flujo'] });
  for (const g of (dv?.gaps ?? []).filter((x) => x.blocking && x.status === 'nueva')) add({ type: 'mejora', id: g.id, title: g.missing, detail: 'Pedido como mejora de la CMDB o BookStack: el equipo sigue con el resto mientras tanto.', actions: ['ver_flujo'] });
  // Cerradas sin evidencia: relanzarlas (vuelven al agente) o darlas por buenas diciendo por qué. Con flujo de entrega, las de
  // antes de ponerlo en marcha son historia (sus hallazgos ya entraron en la etapa 1): no se piden comprobar.
  const since = dv?.since ?? 0;
  for (const t of detail.tasks.filter((x) => x.status === 'done' && x.verified === false && x.kind !== 'consulta' && !(since && (x.created_at ?? 0) < since))) add({ type: 'comprobar', id: t.id, title: t.title, agent_id: t.assignee_id, agent: t.assignee, ticket_id: t.id, actions: ['relanzar', 'dar_por_buena'] });
  return out;
}
const hasEvidence = (t) => !!t.evidence && (t.evidence.reads + t.evidence.writes) > 0;
const nameOf = (detail, id) => detail.team.find((m) => m.id === id)?.name ?? (id ? id : '');

/** Todo el panel de control de un proyecto de trabajo a partir de su detalle. */
export function workCockpit(db, detail, { now = Date.now() } = {}) {
  const notes = db.prepare("SELECT * FROM work_notes WHERE work_id = ? AND kind IN ('hallazgo', 'riesgo', 'decision', 'pregunta', 'faltante', 'por_decidir', 'aporte') ORDER BY created_at DESC LIMIT 400").all(detail.id);
  const open = notes.filter((n) => n.status === 'open');
  const liked = new Map(detail.insights.map((i) => [i.id, i.liked]));
  const approvals = new Set(detail.waiting.filter((x) => x.kind === 'aprobacion').map((x) => x.ticket_id));
  const questionTickets = new Set(detail.waiting.filter((x) => x.kind === 'pregunta').map((x) => x.ticket_id));
  const pendingQuestions = detail.waiting.filter((x) => x.kind === 'pregunta').map((x) => ({ id: x.id, title: x.title, agent: x.agent, ticket_id: x.ticket_id, agent_id: detail.tasks.find((t) => t.id === x.ticket_id)?.assignee_id ?? null }));
  const reviewTasks = detail.tasks.filter((t) => t.status === 'review' && t.kind !== 'consulta');
  let needs = [];
  try { needs = connectorNeeds(db, { name: detail.name, goal: detail.goal, project_id: detail.project?.id }); } catch { needs = []; }
  const depends = dependsOnYou({ detail, open, reviewTasks, pendingQuestions, needs });

  // Tablero
  const cards = detail.tasks.map((t) => {
    const { column, why } = boardColumn(t, { approvals, questions: questionTickets });
    const deps = t.depends_on.map((id) => detail.tasks.find((x) => x.id === id)).filter(Boolean);
    const agent = detail.team.find((m) => m.id === t.assignee_id);
    return {
      id: t.id, title: t.title, column, status: t.status, why, blocked: t.status === 'blocked', running: !!t.running, kind: t.kind,
      assignee_id: t.assignee_id, assignee: t.assignee, area: agent?.title || '', parent_id: t.parent_id,
      depends_on: deps.map((d) => ({ id: d.id, title: clip(d.title, 70), status: d.status })), created_at: t.created_at, updated_at: t.updated_at,
      age_since: t.status === 'done' ? (t.ended_at ?? t.updated_at) : (t.updated_at ?? t.created_at), result: clip(t.result, 200),
      can_accept: t.status === 'review', liked: t.liked, verified: t.verified, evidence: t.evidence,
    };
  });
  const columns = BOARD_COLUMNS.map((c) => ({ ...c, count: cards.filter((x) => x.column === c.id).length }));
  const blocked = cards.filter((c) => c.column === 'esperando').map((c) => ({ id: c.id, title: c.title, agent: c.assignee, why: c.why }));

  // Estado por agente
  const byAgent = detail.team.filter((m) => m.tasks.some((t) => t.kind !== 'consulta')).map((m) => {
    const own = m.tasks.filter((t) => t.kind !== 'consulta');
    const verifiedOf = (t) => detail.tasks.find((x) => x.id === t.id)?.verified !== false;
    const done = own.filter((t) => t.status === 'done').length, review = own.filter((t) => t.status === 'review').length;
    const solid = own.filter((t) => t.status === 'done' && verifiedOf(t)).length;
    return { id: m.id, name: m.name, total: own.length, done, review, ratio: own.length ? Math.round(((solid + (done - solid) * 0.6 + review * 0.6) / own.length) * 100) : 0, now: m.now ?? null };
  });

  // Lo importante
  const important = notes.filter((n) => ['hallazgo', 'riesgo', 'decision'].includes(n.kind)).sort((a, b) => rankOf(b, now) - rankOf(a, now)).slice(0, 6)
    .map((n) => ({ id: n.id, kind: n.kind, title: n.title, body: n.body, level: n.level, importance: n.importance, importance_label: levelOf(n.importance), agent_id: n.agent_id, agent: nameOf(detail, n.agent_id) || (n.kind === 'decision' ? 'Tú' : ''), ticket_id: n.ticket_id, at: n.created_at }));

  const state = summaryState({ state: detail.state, progress: detail.progress, depends, blocked, missing: detail.evidence?.deliverable?.missing ?? [] });
  const connectors = workConnectorsView(db, detail.id);
  const links = workLinks(db, detail.id);

  // Panel
  const item = (n) => {
    const meta = parse(n.meta, {});
    const task = n.ticket_id ? detail.tasks.find((t) => t.id === n.ticket_id) : null;
    return { id: n.id, kind: n.kind, title: n.title, body: n.body, level: n.level, importance: n.importance, importance_label: levelOf(n.importance), agent_id: n.agent_id, agent: nameOf(detail, n.agent_id), ticket_id: n.ticket_id, task: task ? clip(task.title, 90) : '', at: n.created_at, liked: liked.get(n.id) ?? false, asked: meta.asked ?? [], options: meta.options ?? [], recommendation: meta.recommendation ?? '', why: meta.why ?? '', decided_by: meta.decided_by ?? '' };
  };
  const resolved = notes.filter((n) => n.status === 'resolved' && ['pregunta', 'faltante', 'por_decidir'].includes(n.kind)).sort((a, b) => (b.resolved_at ?? 0) - (a.resolved_at ?? 0)).slice(0, 40).map((n) => {
    const r = parse(n.resolution, {});
    return { ...item(n), resolved_by: n.resolved_by, resolved_at: n.resolved_at, resolution: r, summary: n.kind === 'por_decidir' ? r.choice : r.mode === 'no_se' ? 'No lo tiene' : r.text };
  });
  const panel = {
    hallazgos: notes.filter((n) => ['hallazgo', 'riesgo'].includes(n.kind)).sort((a, b) => rankOf(b, now) - rankOf(a, now)).slice(0, 40).map(item),
    necesitan: depends.filter((d) => ['pregunta', 'faltante', 'pregunta_agente'].includes(d.type)),
    decisiones: depends.filter((d) => d.type === 'decision'),
    resueltas: resolved,
    decididas: notes.filter((n) => n.kind === 'decision' && n.agent_id == null).slice(0, 20).map(item),
  };

  return {
    summary: {
      ...state, progress: detail.progress, counts: Object.fromEntries(columns.map((c) => [c.id, c.count])), total: cards.length,
      depends, blocked, by_agent: byAgent, important, last: detail.feed.slice(0, 5), blind: needs.some((n) => n.blocking),
      evidence: detail.evidence ?? null, steps: detail.steps ?? null,
      connectors: { narrowed: connectors.narrowed, used: connectors.items.filter((c) => c.selected && c.usable).map((c) => ({ id: c.id, name: c.name, state: c.state })), total: connectors.items.length },
      links: links.slice(0, 6),
    },
    panel, board: { columns, cards }, links,
  };
}

/** Etiquetas de los canales del hub para los enlaces (se rellenan al importar design_hub para no crear un ciclo). */

/* ---------------------------------------------------------------- lo que sabe cada agente: contexto de sus tareas */

/**
 * Líneas para el prompt de una tarea de un proyecto de trabajo: el formato del bloque ```proyecto y lo que la persona ha
 * aportado y decidido (como dato cierto). Fuera de un proyecto de trabajo, nada.
 */
export function workPromptLines(db, ticketId) {
  let workId = null;
  try { workId = workOfTicket(db, ticketId); } catch { return []; }
  if (!workId) return [];
  const lines = ['', getPrompt(db, 'proyecto.formato')];
  const notes = db.prepare("SELECT * FROM work_notes WHERE work_id = ? AND ((kind IN ('aporte', 'decision') AND agent_id IS NULL) OR (kind IN ('pregunta', 'faltante') AND status = 'resolved' AND resolution LIKE '%no_se%')) ORDER BY created_at DESC LIMIT 14").all(workId).reverse();
  if (notes.length) {
    lines.push('', getPrompt(db, 'proyecto.contexto'));
    for (const n of notes) {
      if (n.kind === 'aporte') lines.push(`- Aporte sobre «${clip(n.title, 100)}»: ${clip(n.body, 500)}`);
      else if (n.kind === 'decision') lines.push(`- ${clip(n.title, 140)}: ${clip(n.body, 300)}`);
      else lines.push(`- No tiene la información sobre «${clip(n.title, 100)}»: continúa sin ella y di qué supuesto usas.`);
    }
  }
  lines.push('');
  return lines;
}

/* ---------------------------------------------------------------- acciones de la persona */

const T = (db, id) => db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);

/**
 * Le llega a un agente lo que la persona ha dicho: un comentario en su tarea (así lo lee al continuar) y, si hace falta, la
 * tarea vuelve a «Por hacer» y se encola. Una tarea cerrada solo recibe el comentario. Devuelve los ids a los que llegó.
 */
export function deliverToTickets(db, worker, { workId, ticketIds, text, by, requeue = true, now = Date.now() }) {
  const delivered = [];
  for (const id of [...new Set(ticketIds.filter(Boolean))]) {
    const t = T(db, id);
    if (!t || workOfTicket(db, id) !== workId) continue;
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), id, 'humano', clip(`${by}: ${text}`, 4000), now);
    delivered.push(id);
    if (!requeue || t.status === 'done' || !t.assignee_id) continue;
    if (['review', 'blocked', 'backlog'].includes(t.status)) {
      db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ?").run(now, id);
      rollupParents(db, id, { now });
    }
    try { worker?.enqueue(id, `user:${by}`); } catch { /* ya en cola o sin agente: el comentario ya está */ }
  }
  return delivered;
}

const openNote = (db, workId, noteId, kinds) => {
  const n = db.prepare('SELECT * FROM work_notes WHERE id = ? AND work_id = ?').get(noteId, workId);
  if (!n || !kinds.includes(n.kind)) throw new WorkError('Elemento no encontrado', 404);
  if (n.status !== 'open') throw new WorkError('Esto ya está contestado', 409);
  return n;
};

const insertNote = (db, { workId, kind, title, body, key, importance, meta, ticketId = null, agentId = null, now }) => {
  const id = randomUUID();
  db.prepare(`INSERT INTO work_notes (id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at, importance, meta, status)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, '', ?, ?, ?, ?, 'resolved')`).run(id, workId, ticketId, agentId, kind, clip(title, 160), String(body).slice(0, 4000), key, now, importance, JSON.stringify(meta));
  return id;
};

/** Contesta «lo que no han encontrado» o una pregunta: aportando información, diciendo que no la tiene o preguntándosela a otro agente. */
export function answerItem(db, worker, work, noteId, { mode = 'aporte', text = '', to = null } = {}, { user, now = Date.now() }) {
  const n = openNote(db, work.id, noteId, ['pregunta', 'faltante']);
  const by = user.username;
  if (mode === 'derivar') {
    const a = db.prepare('SELECT id, name FROM agents WHERE id = ? AND retired_at IS NULL').get(String(to ?? ''));
    if (!a) throw new WorkError('Agente no encontrado', 404);
    const meta = parse(n.meta, {});
    meta.asked = [...new Set([...(meta.asked ?? []), a.id])];
    db.prepare('UPDATE work_notes SET meta = ? WHERE id = ?').run(JSON.stringify(meta), n.id);
    return { mode, agent: a, note: n };
  }
  let resolution, delivery;
  if (mode === 'no_se') {
    resolution = { mode: 'no_se' };
    delivery = `no tengo la información sobre «${clip(n.title, 120)}». Sigue sin ella: di qué supuesto usas o cómo se podría conseguir.`;
  } else {
    const t = String(text ?? '').trim().slice(0, 4000);
    if (!t) throw new WorkError('Escribe la información o adjunta un texto', 400);
    resolution = { mode: 'aporte', text: t };
    delivery = `aporto información sobre «${clip(n.title, 120)}»:\n${t}`;
    insertNote(db, { workId: work.id, kind: 'aporte', title: n.title, body: t, key: `aporte:${n.id}:${now}`, importance: 65, meta: { for: n.id, by }, ticketId: n.ticket_id, now });
  }
  db.prepare("UPDATE work_notes SET status = 'resolved', resolved_by = ?, resolved_at = ?, resolution = ? WHERE id = ?").run(by, now, JSON.stringify(resolution), n.id);
  db.prepare('UPDATE work_projects SET updated_at = ? WHERE id = ?').run(now, work.id);
  const delivered = deliverToTickets(db, worker, { workId: work.id, ticketIds: [n.ticket_id], text: delivery, by, now });
  logEvent(db, { actor: `user:${by}`, type: 'work_item_answered', entity_type: 'work', entity_id: work.id, project_id: work.project_id, detail: { note: n.id, mode } });
  return { mode, delivered, note: db.prepare('SELECT * FROM work_notes WHERE id = ?').get(n.id) };
}

/** Toma una decisión: una de las opciones de los agentes o la que escribe la persona, con una nota opcional. */
export function decideItem(db, worker, work, noteId, { option = null, custom = '', note = '' } = {}, { user, now = Date.now() }) {
  const n = openNote(db, work.id, noteId, ['por_decidir']);
  const meta = parse(n.meta, {});
  const opt = Number.isInteger(option) ? meta.options?.[option] : null;
  const choice = opt ? opt.label : clip(custom, 300);
  if (!choice) throw new WorkError('Elige una opción o escribe otra', 400);
  const by = user.username;
  const resolution = { choice, custom: !opt, option: opt ? option : null, note: clip(note, 600) };
  db.prepare("UPDATE work_notes SET status = 'resolved', resolved_by = ?, resolved_at = ?, resolution = ? WHERE id = ?").run(by, now, JSON.stringify(resolution), n.id);
  insertNote(db, { workId: work.id, kind: 'decision', title: `Decidido: ${n.title}`, body: `${choice}${resolution.note ? ` — ${resolution.note}` : ''}`, key: `decided:${n.id}`, importance: 75, meta: { for: n.id, decided_by: by }, ticketId: n.ticket_id, now });
  db.prepare('UPDATE work_projects SET updated_at = ? WHERE id = ?').run(now, work.id);
  const text = `he decidido sobre «${clip(n.title, 140)}»: ${choice}${resolution.note ? ` (${resolution.note})` : ''}. Úsalo como contexto desde ahora.`;
  const involved = deliverToTickets(db, worker, { workId: work.id, ticketIds: [n.ticket_id], text, by, now });
  // El resto del equipo con tareas abiertas lo recibe como comentario, sin volver a ejecutarse.
  const others = db.prepare("SELECT id FROM tickets WHERE work_id = ? AND status NOT IN ('done') AND assignee_id IS NOT NULL AND id != ?").all(work.id, n.ticket_id ?? '').map((r) => r.id);
  deliverToTickets(db, worker, { workId: work.id, ticketIds: others, text, by, requeue: false, now });
  logEvent(db, { actor: `user:${by}`, type: 'work_decision_taken', entity_type: 'work', entity_id: work.id, project_id: work.project_id, detail: { note: n.id, choice } });
  return { choice, delivered: involved, resolution };
}

/** Una pregunta que un agente hizo a la persona por el canal de siempre (messages): la respuesta también queda como aporte. */
export function recordQuestionAnswer(db, worker, work, { question, answer, by, now = Date.now() }) {
  insertNote(db, { workId: work.id, kind: 'aporte', title: clip(question.body, 160), body: answer, key: `aporte:q:${question.id}`, importance: 65, meta: { for: question.id, by, question: true }, ticketId: question.ticket_id, now });
  db.prepare('UPDATE work_projects SET updated_at = ? WHERE id = ?').run(now, work.id);
}

/** Acepta una tarea en revisión (pasa a Hecha) o mueve cualquier tarea a otra columna. Los padres se ponen al día (rollup). */
export function moveTask(db, worker, work, ticketId, column, { user, comment = '', force = false, reason = '', now = Date.now() }) {
  const t = T(db, ticketId);
  if (!t || workOfTicket(db, ticketId) !== work.id) throw new WorkError('Tarea no encontrada', 404);
  const to = STATUS_OF_COLUMN[column];
  if (!to) throw new WorkError('Columna desconocida', 400);
  if (to === 'done' && Number(db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE parent_id = ? AND status NOT IN ('done')").get(t.id).n) > 0) throw new WorkError('Tiene tareas hijas sin cerrar', 409);
  // Ya cerrada sin evidencia («Falta comprobar»): darla por buena con su porqué también pasa por aquí.
  if (to === 'done' && (t.status !== 'done' || force)) requireEvidence(db, work, t, { force, reason, user, now });
  const from = t.status;
  if (to !== from) db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(to, now, t.id);
  const by = user.username;
  if (comment) db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, 'humano', clip(`${by}: ${comment}`, 4000), now);
  rollupParents(db, t.id, { now });
  if (to === 'in_progress' && from !== 'in_progress' && t.assignee_id) { try { worker?.enqueue(t.id, `user:${by}`); } catch { /* ya en cola */ } }
  logEvent(db, { actor: `user:${by}`, type: 'work_task_moved', entity_type: 'ticket', entity_id: t.id, project_id: work.project_id, detail: { from, to } });
  return T(db, t.id);
}

/**
 * Una tarea pasa a «Hecha» solo con evidencia de lo hecho (alguna herramienta usada con éxito, suya o de sus subtareas, o un
 * cambio aplicado). Sin ella, la persona puede darla por buena igualmente (force) diciendo por qué: queda anotado en la
 * tarea y en la actividad del proyecto.
 */
export function requireEvidence(db, work, t, { force = false, reason = '', user, now = Date.now() }) {
  const tickets = db.prepare('SELECT id, title, status, parent_id, evidence_override FROM tickets WHERE work_id = ? OR id = ?').all(work.id, t.id);
  const runs = db.prepare(`SELECT id, ticket_id, agent_id, status, started_at, finished_at, tool_calls FROM runs WHERE ticket_id IN (${tickets.map(() => '?').join(',')})`).all(...tickets.map((x) => x.id));
  const shaped = tickets.map((x) => ({ ...x, runs: runs.filter((r) => r.ticket_id === x.id), status: x.id === t.id ? 'done' : x.status }));
  const me = shaped.find((x) => x.id === t.id) ?? { ...t, status: 'done', runs: [] };
  if (/^Consulta de /.test(t.title ?? '') && t.parent_id) return;
  if (ticketVerified(me, shaped, evidenceOf(db, shaped))) return;
  const why = String(reason ?? '').trim();
  if (!force) throw new WorkError('No hay evidencia de lo hecho: ninguna herramienta usada ni cambio aplicado. Relánzala o dala por buena diciendo por qué.', 409);
  if (!why) throw new WorkError('Di por qué la das por buena sin evidencia', 400);
  const by = user?.username ?? '';
  db.prepare('UPDATE tickets SET evidence_override = ? WHERE id = ?').run(JSON.stringify({ by, reason: clip(why, 300), at: now }), t.id);
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, 'humano', clip(`${by}: la doy por hecha sin evidencia: ${why}`, 4000), now);
  logEvent(db, { actor: `user:${by}`, type: 'work_task_forced_done', entity_type: 'ticket', entity_id: t.id, project_id: work.project_id, detail: { reason: clip(why, 300) } });
}

/** Acepta el resultado de una tarea en revisión. */
export function acceptTask(db, worker, work, ticketId, ctx) {
  const t = T(db, ticketId);
  if (!t || workOfTicket(db, ticketId) !== work.id) throw new WorkError('Tarea no encontrada', 404);
  if (t.status !== 'review') throw new WorkError('Solo se acepta una tarea que está en revisión', 409);
  return moveTask(db, worker, work, ticketId, 'hecha', ctx);
}

/** Devuelve una tarea en revisión al agente con un comentario: vuelve a «En marcha» y se encola. */
export function returnTask(db, worker, work, ticketId, { comment }, { user, now = Date.now() }) {
  const t = T(db, ticketId);
  if (!t || workOfTicket(db, ticketId) !== work.id) throw new WorkError('Tarea no encontrada', 404);
  if (t.status !== 'review') throw new WorkError('Solo se devuelve una tarea que está en revisión', 409);
  const text = String(comment ?? '').trim();
  if (!text) throw new WorkError('Cuéntale qué hay que cambiar', 400);
  return moveTask(db, worker, work, ticketId, 'en_curso', { user, now, comment: `devuelvo tu resultado para que lo cambies: ${text}` });
}

/** ¿Puede esta persona actuar sobre el proyecto de trabajo? Quien lo pidió o un administrador. */
export const canAct = (user, work) => !!user && (user.role === 'admin' || user.username === work.created_by);
