// Flujo de trabajo de un proyecto: los pasos que marca la persona (y mejora el equipo), con quién hace cada uno, con qué
// fuentes, qué entrega y cómo se comprueba que está hecho. El trabajo sigue el flujo: al relanzar, el IT Manager crea una
// tarea por paso listo (sus dependencias hechas), con sus fuentes y lo que se espera; al terminar un paso se crean las de
// los siguientes. Un paso está hecho cuando la evidencia de las ejecuciones cumple su criterio (work_evidence.js), y el
// progreso del proyecto son sus pasos verificados.
//
// Las plantillas son datos (flow_templates.json). Las mejoras que propone el equipo llegan en un bloque ```flujo y la
// persona las ve como diferencias y las acepta o rechaza; nadie cambia el flujo por su cuenta.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { logEvent } from './events.js';
import { getPrompt } from './prompts.js';
import { WorkError, addWorkNote, flowOf, workDetail, workOfTicket } from './work.js';
import { blindNeeds } from './work_needs.js';

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const MAX_STEPS = 30;

/* ---------------------------------------------------------------- plantillas */

let templates = null;
export function flowTemplates() {
  if (!templates) templates = JSON.parse(readFileSync(new URL('./flow_templates.json', import.meta.url), 'utf8'));
  return templates;
}
export const templateById = (id) => flowTemplates().find((t) => t.id === id) ?? null;
/** La plantilla que mejor encaja con un texto (el objetivo del proyecto), o null. */
export function bestTemplate(text) {
  const t = fold(text);
  return flowTemplates().find((x) => x.match && new RegExp(x.match).test(t)) ?? null;
}

/* ---------------------------------------------------------------- responsables */

const agentExists = (db, id) => !!db.prepare('SELECT 1 AS x FROM agents WHERE id = ? AND retired_at IS NULL').get(id);
/** El primero de la lista que existe en el equipo («persona» siempre vale). */
function resolveOwner(db, owner) {
  const list = Array.isArray(owner) ? owner : [owner];
  for (const o of list) if (o === 'persona' || (o && agentExists(db, o))) return o;
  return agentExists(db, 'it-manager') ? 'it-manager' : '';
}
export const ownerName = (db, owner) => (owner === 'persona' ? 'Tú' : db.prepare('SELECT name FROM agents WHERE id = ?').get(owner)?.name ?? owner ?? '');

/* ---------------------------------------------------------------- lectura */

/** El flujo con cada paso, su estado (de su tarea y de la evidencia), sus comprobaciones y las propuestas pendientes. */
export function flowView(db, workId, { detail = null } = {}) {
  const d = detail ?? workDetail(db, workId);
  const flow = flowOf(db, workId);
  const proposals = flow ? db.prepare("SELECT * FROM work_flow_proposals WHERE flow_id = ? AND status = 'pending' ORDER BY created_at").all(flow.id) : [];
  const checks = new Map((d.evidence?.steps ?? []).map((s) => [s.id, s]));
  const tasks = new Map(d.tasks.map((t) => [t.id, t]));
  const steps = (flow?.steps ?? []).map((s, i) => {
    const c = checks.get(s.id) ?? { verified: false, checks: [] };
    const t = s.ticket_id ? tasks.get(s.ticket_id) : null;
    const status = c.verified ? 'hecho' : !t ? (s.owner === 'persona' && readyStep(flow.steps, s, checks, tasks) ? 'revision' : 'pendiente')
      : t.status === 'done' ? 'revision' : t.status === 'review' ? 'revision' : t.status === 'blocked' ? 'bloqueado' : t.running || t.queued || t.status === 'in_progress' ? 'en_curso' : 'pendiente';
    return {
      id: s.id, n: i + 1, name: s.name, goal: s.goal, owner: s.owner, owner_name: ownerName(db, s.owner), sources: s.sources, output: s.output,
      criteria: s.criteria, depends_on: s.depends_on, status, verified: c.verified, checks: c.checks, confirmed: !!s.confirmed,
      ticket: t ? { id: t.id, title: t.title, status: t.status, assignee: t.assignee, running: !!t.running } : null,
      ready: readyStep(flow.steps, s, checks, tasks),
    };
  });
  return {
    flow: flow ? { id: flow.id, name: flow.name, template_id: flow.template_id, confirmed_at: flow.confirmed_at, launched_at: flow.launched_at, updated_at: flow.updated_at, updated_by: flow.updated_by } : null,
    steps, progress: steps.length ? Math.round((steps.filter((s) => s.verified).length / steps.length) * 100) : null,
    proposals: proposals.map((p) => proposalView(db, flow, p)),
    templates: flowTemplates().map((t) => ({ id: t.id, name: t.name, description: t.description, steps: t.steps.length })),
    suggested: bestTemplate(`${d.name} ${d.goal}`)?.id ?? null,
    blind: (() => { try { return blindNeeds(db, { name: d.name, goal: d.goal, project_id: d.project?.id }).map((n) => n.title); } catch { return []; } })(),
  };
}

/**
 * ¿Están hechas (o al menos entregadas) las dependencias de un paso? En el flujo de entrega (pasos con etapa), solo cuenta lo
 * verificado con evidencia: una etapa no empieza porque la anterior se cerrara sin escribir lo que pedía.
 */
function readyStep(all, step, checks, tasks) {
  return (step.depends_on ?? []).every((id) => {
    if (checks.get(id)?.verified) return true;
    if (step.stage != null) return false;
    const dep = all.find((x) => x.id === id);
    if (!dep) return true;
    const t = dep.ticket_id ? tasks.get(dep.ticket_id) : null;
    return !!t && (t.status === 'done' || t.status === 'review');
  });
}

/* ---------------------------------------------------------------- escribir */

function ensureFlow(db, workId, { by = '', templateId = null, name = '', now = Date.now() } = {}) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  if (!w) throw new WorkError('Proyecto no encontrado', 404);
  const f = db.prepare('SELECT * FROM work_flows WHERE work_id = ?').get(workId);
  if (f) return f;
  const id = randomUUID();
  db.prepare('INSERT INTO work_flows (id, work_id, template_id, name, created_by, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, workId, templateId, clip(name, 140), by, now, now, by);
  return db.prepare('SELECT * FROM work_flows WHERE id = ?').get(id);
}
const touch = (db, flowId, by, now = Date.now()) => db.prepare('UPDATE work_flows SET updated_at = ?, updated_by = ? WHERE id = ?').run(now, by, flowId);
const stepsOf = (db, flowId) => db.prepare('SELECT * FROM work_flow_steps WHERE flow_id = ? ORDER BY position, created_at').all(flowId);
const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[,\n]/)).map((x) => clip(x, 120)).filter(Boolean).slice(0, 20);

function cleanStep(s) {
  const name = clip(s?.name ?? s?.nombre, 140);
  if (!name) throw new WorkError('Cada paso necesita un nombre', 400);
  return {
    name, goal: clip(s.goal ?? s.objetivo, 600), owner: clip(s.owner ?? s.responsable, 60), sources: list(s.sources ?? s.fuentes),
    output: clip(s.output ?? s.entregable, 400), criteria: list(s.criteria ?? s.criterio),
  };
}

function insertStep(db, flowId, step, { position, dependsOn = [], now = Date.now() }) {
  const id = randomUUID();
  db.prepare(`INSERT INTO work_flow_steps (id, flow_id, position, name, goal, owner, sources, output, criteria, depends_on, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, flowId, position, step.name, step.goal, step.owner, JSON.stringify(step.sources), step.output, JSON.stringify(step.criteria), JSON.stringify(dependsOn), now, now);
  return id;
}
const renumber = (db, flowId) => stepsOf(db, flowId).forEach((s, i) => db.prepare('UPDATE work_flow_steps SET position = ? WHERE id = ?').run(i + 1, s.id));
const hasLaunched = (db, flowId) => stepsOf(db, flowId).some((s) => s.ticket_id);

/** Aplica una plantilla: sus pasos, con el responsable que exista en el equipo. Sustituye los pasos si aún no hay ninguno lanzado. */
export function applyTemplate(db, workId, templateId, { by = '', now = Date.now() } = {}) {
  const tpl = templateById(templateId);
  if (!tpl) throw new WorkError('Plantilla no encontrada', 404);
  const f = ensureFlow(db, workId, { by, templateId, name: tpl.name, now });
  if (hasLaunched(db, f.id)) throw new WorkError('El flujo ya tiene pasos en marcha: edítalo paso a paso', 409);
  db.prepare('DELETE FROM work_flow_steps WHERE flow_id = ?').run(f.id);
  const ids = [];
  tpl.steps.forEach((s, i) => {
    const step = { ...cleanStep(s), owner: resolveOwner(db, s.owner) };
    ids.push(insertStep(db, f.id, step, { position: i + 1, dependsOn: (s.depends_on ?? []).map((n) => ids[n - 1]).filter(Boolean), now }));
  });
  db.prepare('UPDATE work_flows SET template_id = ?, name = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(tpl.id, tpl.name, now, by, f.id);
  logEvent(db, { actor: by ? `user:${by}` : 'system', type: 'work_flow_template', entity_type: 'work', entity_id: workId, detail: { template: tpl.id, steps: ids.length } });
  return flowView(db, workId);
}

/**
 * Del texto a pasos (función pura): «1. Inventario: sacar los equipos de la CMDB» o «- Diseño — en el hub». Cada línea
 * numerada o con guion es un paso; lo que va tras «:» o «—» es su objetivo; una línea suelta debajo amplía el objetivo.
 * Cada paso depende del anterior.
 */
export function parseStepsText(text) {
  const out = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(?:(?:paso\s*)?\d{1,2}\s*[.)\-:]|[-*•])\s*(.+)$/i.exec(line);
    if (m) {
      const body = m[1].trim();
      const sep = /\s*(?::|—|–|\s-\s)\s*/.exec(body);
      const name = sep ? body.slice(0, sep.index) : body;
      const goal = sep ? body.slice(sep.index + sep[0].length) : '';
      out.push({ name: clip(name, 140), goal: clip(goal, 600) });
    } else if (out.length) {
      out.at(-1).goal = clip(`${out.at(-1).goal} ${line}`, 600);
    } else {
      out.push({ name: clip(line, 140), goal: '' });
    }
  }
  return out.filter((s) => s.name).slice(0, MAX_STEPS);
}

/** Pasos desde un texto: se añaden al final (o sustituyen el flujo si no hay nada lanzado y `replace`). */
export function stepsFromText(db, workId, text, { by = '', replace = false, now = Date.now() } = {}) {
  const parsed = parseStepsText(text);
  if (!parsed.length) throw new WorkError('No he encontrado pasos: escribe uno por línea («1. …», «2. …»)', 400);
  const f = ensureFlow(db, workId, { by, now });
  if (replace) {
    if (hasLaunched(db, f.id)) throw new WorkError('El flujo ya tiene pasos en marcha: añade los pasos al final', 409);
    db.prepare('DELETE FROM work_flow_steps WHERE flow_id = ?').run(f.id);
  }
  let prev = stepsOf(db, f.id).at(-1)?.id ?? null;
  let pos = stepsOf(db, f.id).length;
  for (const s of parsed) {
    if (pos >= MAX_STEPS) break;
    pos += 1;
    prev = insertStep(db, f.id, { ...cleanStep(s), owner: guessOwner(db, `${s.name} ${s.goal}`) }, { position: pos, dependsOn: prev ? [prev] : [], now });
  }
  touch(db, f.id, by, now);
  return flowView(db, workId);
}

/** Quién encaja por el texto de un paso (sin modelo: por palabras), o el IT Manager. */
function guessOwner(db, text) {
  const t = fold(text);
  const rules = [[/revis(a|ion) (del|de la) (usuario|persona|cliente)|aprob|validar con/, 'persona'], [/m365|microsoft 365|entra|licenc|tenant|intune/, 'm365'], [/riesgo|seguridad|mfa|acceso condicional/, 'seguridad'], [/dise|arquitect|analisis|plan/, 'arquitecto'], [/red(es)?\b|vlan|wifi|firewall/, 'redes'], [/servidor|directorio activo|\bad\b|dominio|inventario|equipos/, 'sysadmin']];
  for (const [re, who] of rules) if (re.test(t) && (who === 'persona' || agentExists(db, who))) return who;
  return resolveOwner(db, ['it-manager']);
}

export function addStep(db, workId, body, { by = '', now = Date.now() } = {}) {
  const f = ensureFlow(db, workId, { by, now });
  const steps = stepsOf(db, f.id);
  if (steps.length >= MAX_STEPS) throw new WorkError(`Como mucho ${MAX_STEPS} pasos`, 400);
  const step = cleanStep(body);
  if (!step.owner) step.owner = guessOwner(db, `${step.name} ${step.goal}`);
  const after = body.after ? steps.findIndex((s) => s.id === body.after) : steps.length - 1;
  const dependsOn = Array.isArray(body.depends_on) ? body.depends_on.filter((id) => steps.some((s) => s.id === id)) : (steps[after] ? [steps[after].id] : []);
  const id = insertStep(db, f.id, step, { position: (after < 0 ? 0 : after + 1) + 0.5, dependsOn, now });
  renumber(db, f.id);
  touch(db, f.id, by, now);
  return { id, ...flowView(db, workId) };
}

const stepOf = (db, workId, stepId) => {
  const s = db.prepare('SELECT s.* FROM work_flow_steps s JOIN work_flows f ON f.id = s.flow_id WHERE s.id = ? AND f.work_id = ?').get(stepId, workId);
  if (!s) throw new WorkError('Paso no encontrado', 404);
  return s;
};

export function updateStep(db, workId, stepId, body, { by = '', now = Date.now() } = {}) {
  const s = stepOf(db, workId, stepId);
  const steps = stepsOf(db, s.flow_id);
  const set = {};
  if (body.name !== undefined) { set.name = clip(body.name, 140); if (!set.name) throw new WorkError('El paso necesita un nombre', 400); }
  if (body.goal !== undefined) set.goal = clip(body.goal, 600);
  if (body.owner !== undefined) { const o = clip(body.owner, 60); if (o && o !== 'persona' && !agentExists(db, o)) throw new WorkError('Ese agente no está en el equipo', 400); set.owner = o; }
  if (body.output !== undefined) set.output = clip(body.output, 400);
  if (body.sources !== undefined) set.sources = JSON.stringify(list(body.sources));
  if (body.criteria !== undefined) set.criteria = JSON.stringify(list(body.criteria));
  if (body.depends_on !== undefined) {
    const deps = (Array.isArray(body.depends_on) ? body.depends_on : []).filter((id) => id !== stepId && steps.some((x) => x.id === id));
    if (wouldCycle(steps, stepId, deps)) throw new WorkError('Esa dependencia haría un círculo', 400);
    set.depends_on = JSON.stringify(deps);
  }
  const keys = Object.keys(set);
  if (keys.length) db.prepare(`UPDATE work_flow_steps SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => set[k]), now, stepId);
  touch(db, s.flow_id, by, now);
  return flowView(db, workId);
}

function wouldCycle(steps, stepId, deps) {
  const depsOf = new Map(steps.map((s) => [s.id, JSON.parse(s.depends_on || '[]')]));
  depsOf.set(stepId, deps);
  const seen = new Set();
  const stack = [...deps];
  while (stack.length) {
    const id = stack.pop();
    if (id === stepId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(depsOf.get(id) ?? []));
  }
  return false;
}

export function deleteStep(db, workId, stepId, { by = '', now = Date.now() } = {}) {
  const s = stepOf(db, workId, stepId);
  if (s.ticket_id) throw new WorkError('Ese paso ya tiene su tarea: no se quita', 409);
  const mine = JSON.parse(s.depends_on || '[]');
  db.prepare('DELETE FROM work_flow_steps WHERE id = ?').run(stepId);
  // Quien dependía de él pasa a depender de lo que él dependía.
  for (const o of stepsOf(db, s.flow_id)) {
    const deps = JSON.parse(o.depends_on || '[]');
    if (deps.includes(stepId)) db.prepare('UPDATE work_flow_steps SET depends_on = ? WHERE id = ?').run(JSON.stringify([...new Set([...deps.filter((x) => x !== stepId), ...mine])]), o.id);
  }
  renumber(db, s.flow_id);
  touch(db, s.flow_id, by, now);
  return flowView(db, workId);
}

export function reorderSteps(db, workId, ids, { by = '', now = Date.now() } = {}) {
  const f = db.prepare('SELECT * FROM work_flows WHERE work_id = ?').get(workId);
  if (!f) throw new WorkError('Este proyecto aún no tiene flujo', 404);
  const steps = stepsOf(db, f.id);
  const order = (Array.isArray(ids) ? ids : []).filter((id) => steps.some((s) => s.id === id));
  const rest = steps.filter((s) => !order.includes(s.id)).map((s) => s.id);
  [...order, ...rest].forEach((id, i) => db.prepare('UPDATE work_flow_steps SET position = ? WHERE id = ?').run(i + 1, id));
  touch(db, f.id, by, now);
  return flowView(db, workId);
}

/** La persona da por bueno un paso (su revisión, o un paso hecho a mano): queda como evidencia «persona». */
export function confirmStep(db, workId, stepId, { by = '', note = '', now = Date.now() } = {}) {
  const s = stepOf(db, workId, stepId);
  const ev = JSON.parse(s.evidence || '[]').filter((e) => e?.kind !== 'persona');
  ev.push({ kind: 'persona', by, note: clip(note, 300), at: now });
  db.prepare('UPDATE work_flow_steps SET evidence = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(ev), now, stepId);
  addWorkNote(db, { workId, kind: 'coordinacion', title: `Paso «${clip(s.name, 80)}» dado por bueno`, body: `${by}${note ? `: ${clip(note, 200)}` : ''}`, key: `flow:confirm:${stepId}:${now}`, at: now });
  return flowView(db, workId);
}

/* ---------------------------------------------------------------- propuestas del equipo */

const OPS = new Set(['anadir', 'añadir', 'partir', 'responsable', 'fuente', 'quitar', 'renombrar', 'criterio']);

/** Aplica unas operaciones a una lista de pasos (función pura: para enseñar la diferencia y para aceptarla). */
export function applyChanges(steps, changes) {
  // Los números de paso son siempre los del flujo actual (los que ve quien propone), aunque otra operación inserte o quite.
  const orig = steps.map((s) => ({ ...s, sources: [...(s.sources ?? [])], criteria: [...(s.criteria ?? [])] }));
  let out = [...orig];
  const at = (n) => (out.includes(orig[Number(n) - 1]) ? orig[Number(n) - 1] : undefined);
  const indexOf = (n) => out.indexOf(orig[Number(n) - 1]);
  for (const c of Array.isArray(changes) ? changes : []) {
    const op = fold(c?.op).replace('ñ', 'n');
    if (op === 'anadir' && c.paso?.nombre) {
      const after = Number(c.despues_de ?? orig.length) || 0;
      const i = after <= 0 ? 0 : indexOf(after) >= 0 ? indexOf(after) + 1 : out.length;
      out.splice(i, 0, { id: null, name: clip(c.paso.nombre, 140), goal: clip(c.paso.objetivo, 600), owner: clip(c.paso.responsable, 60), sources: list(c.paso.fuentes), output: clip(c.paso.entregable, 400), criteria: list(c.paso.criterio), _new: true });
    } else if (op === 'partir' && at(c.paso) && Array.isArray(c.en) && c.en.length > 1) {
      const base = at(c.paso);
      const parts = c.en.slice(0, 4).map((p, k) => ({ ...base, id: k === 0 ? base.id : null, name: clip(p.nombre ?? p.name, 140) || base.name, goal: clip(p.objetivo ?? base.goal, 600), _new: k > 0 }));
      out.splice(indexOf(c.paso), 1, ...parts);
    } else if (op === 'responsable' && at(c.paso) && c.responsable) {
      at(c.paso).owner = clip(c.responsable, 60);
    } else if (op === 'fuente' && at(c.paso) && c.fuente) {
      if (!at(c.paso).sources.includes(c.fuente)) at(c.paso).sources.push(clip(c.fuente, 120));
    } else if (op === 'criterio' && at(c.paso) && c.criterio) {
      if (!at(c.paso).criteria.includes(c.criterio)) at(c.paso).criteria.push(clip(c.criterio, 120));
    } else if (op === 'renombrar' && at(c.paso) && c.nombre) {
      at(c.paso).name = clip(c.nombre, 140);
    } else if (op === 'quitar' && at(c.paso) && !at(c.paso).ticket_id) {
      const gone = at(c.paso);
      out = out.filter((x) => x !== gone);
    }
  }
  return out;
}

/** La diferencia de una propuesta, en frases: [{ kind: 'add'|'del'|'change', text }]. */
export function proposalDiff(steps, changes) {
  const out = [];
  for (const c of Array.isArray(changes) ? changes : []) {
    const op = fold(c?.op).replace('ñ', 'n');
    const s = steps[Number(c?.paso) - 1];
    if (op === 'anadir' && c.paso?.nombre) out.push({ kind: 'add', text: `Añadir «${clip(c.paso.nombre, 90)}» después del paso ${Number(c.despues_de) || 0}${c.paso.responsable ? ` (${c.paso.responsable})` : ''}` });
    else if (op === 'partir' && s) out.push({ kind: 'change', text: `Partir «${clip(s.name, 70)}» en ${(c.en ?? []).map((p) => `«${clip(p.nombre ?? p.name, 50)}»`).join(' y ')}` });
    else if (op === 'responsable' && s) out.push({ kind: 'change', text: `«${clip(s.name, 70)}»: responsable ${s.owner || 'nadie'} → ${c.responsable}` });
    else if (op === 'fuente' && s) out.push({ kind: 'add', text: `«${clip(s.name, 70)}»: añadir la fuente ${c.fuente}` });
    else if (op === 'criterio' && s) out.push({ kind: 'add', text: `«${clip(s.name, 70)}»: criterio de hecho ${c.criterio}` });
    else if (op === 'renombrar' && s) out.push({ kind: 'change', text: `«${clip(s.name, 70)}» → «${clip(c.nombre, 70)}»` });
    else if (op === 'quitar' && s) out.push({ kind: 'del', text: `Quitar «${clip(s.name, 90)}»` });
  }
  return out;
}

function proposalView(db, flow, p) {
  const changes = JSON.parse(p.changes || '[]');
  return { id: p.id, agent_id: p.agent_id, agent: p.agent_id ? ownerName(db, p.agent_id) : '', ticket_id: p.ticket_id, summary: p.summary, at: p.created_at, diff: proposalDiff(flow?.steps ?? [], changes) };
}

/** Lo que propone un agente en un bloque ```flujo, como propuesta pendiente (la persona decide). Devuelve su id o null. */
export function ingestFlowProposal(db, { workId, agentId = null, ticketId = null, block, now = Date.now() }) {
  const f = db.prepare('SELECT * FROM work_flows WHERE work_id = ?').get(workId);
  if (!f || !block || typeof block !== 'object') return null;
  const changes = (Array.isArray(block.cambios) ? block.cambios : []).filter((c) => OPS.has(fold(c?.op))).slice(0, 12);
  if (!changes.length) return null;
  const key = hash(JSON.stringify(changes));
  const r = db.prepare('INSERT OR IGNORE INTO work_flow_proposals (id, flow_id, agent_id, ticket_id, summary, changes, key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), f.id, agentId, ticketId, clip(block.resumen, 300), JSON.stringify(changes), key, now);
  if (!r.changes) return null;
  const p = db.prepare('SELECT id FROM work_flow_proposals WHERE flow_id = ? AND key = ?').get(f.id, key);
  addWorkNote(db, { workId, ticketId, agentId, kind: 'coordinacion', title: 'Mejora propuesta al flujo', body: clip(block.resumen || `${changes.length} cambios`, 300), key: `flow:proposal:${p.id}`, at: now, meta: { type: 'flujo_propuesta', proposal: p.id } });
  return p.id;
}

/** Los bloques ```flujo de una ejecución (lo llama el runner después de cada tarea de un proyecto con flujo). */
export function ingestFlowBlocks(db, { ticketId, agentId, output }) {
  let workId = null;
  try { workId = workOfTicket(db, ticketId); } catch { return []; }
  if (!workId) return [];
  const list = [];
  for (const m of String(output ?? '').matchAll(/```flujo[ \t]*\r?\n([\s\S]*?)```/gi)) {
    try { const v = JSON.parse(m[1]); list.push(...(Array.isArray(v) ? v : [v])); } catch { /* bloque mal formado: se ignora */ }
  }
  return list.slice(0, 2).map((b) => ingestFlowProposal(db, { workId, agentId, ticketId, block: b })).filter(Boolean);
}

export function decideProposal(db, workId, proposalId, accept, { by = '', now = Date.now() } = {}) {
  const f = db.prepare('SELECT * FROM work_flows WHERE work_id = ?').get(workId);
  const p = f && db.prepare("SELECT * FROM work_flow_proposals WHERE id = ? AND flow_id = ? AND status = 'pending'").get(proposalId, f.id);
  if (!p) throw new WorkError('Propuesta no encontrada', 404);
  if (accept) {
    const current = stepsOf(db, f.id).map((s) => ({ ...s, sources: JSON.parse(s.sources || '[]'), criteria: JSON.parse(s.criteria || '[]'), depends_on: JSON.parse(s.depends_on || '[]') }));
    const next = applyChanges(current, JSON.parse(p.changes || '[]'));
    const keep = new Set(next.map((s) => s.id).filter(Boolean));
    for (const s of current) if (!keep.has(s.id) && !s.ticket_id) db.prepare('DELETE FROM work_flow_steps WHERE id = ?').run(s.id);
    let prev = null;
    next.forEach((s, i) => {
      const owner = s.owner === 'persona' || agentExists(db, s.owner) ? s.owner : guessOwner(db, `${s.name} ${s.goal}`);
      if (s.id) {
        const deps = (s.depends_on ?? []).filter((d) => keep.has(d));
        db.prepare('UPDATE work_flow_steps SET position = ?, name = ?, goal = ?, owner = ?, sources = ?, criteria = ?, depends_on = ?, updated_at = ? WHERE id = ?')
          .run(i + 1, s.name, s.goal ?? '', owner, JSON.stringify(s.sources), JSON.stringify(s.criteria), JSON.stringify(deps.length || !prev ? deps : [prev]), now, s.id);
        prev = s.id;
      } else {
        prev = insertStep(db, f.id, { name: s.name, goal: s.goal ?? '', owner, sources: s.sources ?? [], output: s.output ?? '', criteria: s.criteria ?? [] }, { position: i + 1, dependsOn: prev ? [prev] : [], now });
      }
    });
  }
  db.prepare('UPDATE work_flow_proposals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(accept ? 'accepted' : 'rejected', by, now, p.id);
  touch(db, f.id, by, now);
  logEvent(db, { actor: `user:${by}`, type: accept ? 'work_flow_proposal_accepted' : 'work_flow_proposal_rejected', entity_type: 'work', entity_id: workId, detail: { proposal: p.id } });
  return flowView(db, workId);
}

/* ---------------------------------------------------------------- el trabajo sigue el flujo */

/** Lo que va en la tarea de un paso: objetivo, fuentes, entregable y cómo se comprueba. */
function stepDescription(db, step, all) {
  const deps = (step.depends_on ?? []).map((id) => all.find((s) => s.id === id)).filter(Boolean);
  return [
    `Paso ${step.position} del flujo de trabajo: ${step.name}.`,
    step.goal ? `Objetivo: ${step.goal}` : '',
    step.sources?.length ? `Fuentes (úsalas primero, en este orden): ${step.sources.join(', ')}.` : '',
    step.output ? `Entregable: ${step.output}` : '',
    step.criteria?.length ? `Se da por hecho cuando: ${step.criteria.map(criterionText).join('; ')}.` : '',
    deps.length ? `Parte de lo que entregaron: ${deps.map((d) => `«${d.name}»`).join(', ')}.` : '',
  ].filter(Boolean).join('\n');
}
export function criterionText(c) {
  if (c === 'persona') return 'la persona lo da por bueno';
  if (c === 'tarea') return 'la tarea está hecha con evidencia';
  if (c === 'diseno_hub') return 'hay un diseño escrito en el hub de diseño';
  if (c === 'huecos') return 'se han revisado los huecos del diseño';
  if (c === 'alcance') return 'el IT Manager ha decidido qué miniaplicaciones del hub aplican';
  if (c === 'hub_cliente') return 'el cliente está en el hub (encontrado o creado, enlazado con Gestión)';
  if (String(c).startsWith('hub_proyecto:')) return `hay un proyecto de ${String(c).slice(13)} en el hub para el cliente`;
  if (String(c).startsWith('hub_set:')) return `se han escrito las secciones del diseño de ${String(c).slice(8)} en el hub`;
  if (c === 'plan_gestion') return 'el plan en Gestión está propuesto para que lo confirme la persona';
  return `se ha usado ${c.replace(':', ' › ')}`;
}

/**
 * Crea la tarea de cada paso listo (sus dependencias entregadas) que aún no la tenga, y relanza la de un paso cerrado sin
 * cumplir su criterio. Solo con el flujo lanzado. Devuelve los ids de tarea a encolar.
 */
export function readySteps(db, workId, { now = Date.now(), by = 'it-manager', relaunch = false } = {}) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  const f = db.prepare('SELECT * FROM work_flows WHERE work_id = ?').get(workId);
  if (!w || !f || !f.launched_at) return [];
  const view = flowView(db, workId);
  const all = flowOf(db, workId).steps;
  const out = [];
  for (const v of view.steps) {
    if (v.verified || !v.ready || v.owner === 'persona') continue;
    const step = all.find((s) => s.id === v.id);
    const owner = agentExists(db, step.owner) ? step.owner : resolveOwner(db, ['it-manager']);
    if (!owner) continue;
    if (!step.ticket_id) {
      const id = randomUUID();
      db.prepare(`INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at, origin, work_id)
        VALUES (?, ?, ?, 'todo', 'medium', ?, ?, ?, ?, 'flujo', ?)`).run(id, clip(`Paso ${step.position} · ${step.name}`, 200), stepDescription(db, step, all), owner, w.project_id, now, now, workId);
      db.prepare('UPDATE work_flow_steps SET ticket_id = ?, updated_at = ? WHERE id = ?').run(id, now, step.id);
      logEvent(db, { actor: by, type: 'work_flow_step_ticket', entity_type: 'ticket', entity_id: id, project_id: w.project_id, detail: { step: step.id, work: workId } });
      out.push(id);
    } else if (relaunch && v.ticket && v.ticket.status === 'done') {
      const missing = v.checks.filter((c) => !c.ok).map((c) => c.why).join('; ');
      db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ?").run(now, step.ticket_id);
      db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), step.ticket_id, 'Teamit', `Se relanza según el flujo: el paso no cumple su criterio de hecho (${missing || 'sin evidencia'}).`, now);
      out.push(step.ticket_id);
    }
  }
  return out;
}

/**
 * «Relanzar según el flujo»: confirma el flujo, crea las tareas de los pasos listos (en orden de dependencias) y relanza
 * los cerrados sin evidencia. No arranca si iría a ciegas (falta el hub o la CMDB que el encargo necesita).
 */
export function launchFlow(db, worker, workId, { by = '', now = Date.now() } = {}) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  const f = db.prepare('SELECT * FROM work_flows WHERE work_id = ?').get(workId);
  if (!w || !f || !stepsOf(db, f.id).length) throw new WorkError('Antes, marca el flujo: aplica una plantilla o escribe los pasos', 409);
  const blind = blindNeeds(db, w);
  if (blind.length) throw new WorkError(`Iría a ciegas: ${blind.map((n) => n.title).join('; ')}. Arréglalo en Resumen › «Qué depende de ti».`, 409);
  db.prepare('UPDATE work_flows SET launched_at = COALESCE(launched_at, ?), confirmed_at = COALESCE(confirmed_at, ?), updated_at = ?, updated_by = ? WHERE id = ?').run(now, now, now, by, f.id);
  const ids = readySteps(db, workId, { now, relaunch: true });
  const started = [];
  for (const id of ids) { try { worker?.enqueue(id, `user:${by}`); started.push(id); } catch { /* queda en «Por hacer» */ } }
  addWorkNote(db, { workId, kind: 'coordinacion', title: 'Relanzado según el flujo', body: `${by}: ${ids.length ? `${ids.length === 1 ? 'una tarea' : `${ids.length} tareas`} en marcha (los pasos listos)` : 'no hay pasos listos ahora mismo'}.`, key: `flow:launch:${now}`, at: now });
  logEvent(db, { actor: `user:${by}`, type: 'work_flow_launched', entity_type: 'work', entity_id: workId, project_id: w.project_id, detail: { tickets: ids } });
  return { tickets: ids, started: started.length, ...flowView(db, workId) };
}

/** Después de cada tarea de un paso: las tareas de los pasos que ya están listos (para encolarlas). */
export function afterStepRun(db, ticketId) {
  try {
    const step = db.prepare('SELECT s.flow_id, f.work_id FROM work_flow_steps s JOIN work_flows f ON f.id = s.flow_id WHERE s.ticket_id = ?').get(ticketId);
    if (!step) return [];
    // Flujo de entrega: la etapa siguiente se encola sola, y la que se cerró sin su evidencia se relanza (con tope).
    if (afterStepHook) return afterStepHook(db, step.work_id, ticketId) ?? readySteps(db, step.work_id);
    return readySteps(db, step.work_id);
  } catch { return []; }
}
// work_pipeline.js se engancha aquí (sin importarlo, para no crear un ciclo): (db, workId, ticketId) => ids | null.
let afterStepHook = null;
export const setAfterStepHook = (fn) => { afterStepHook = fn; };

/* ---------------------------------------------------------------- lo que sabe cada agente */

/** Para el prompt de una tarea de un proyecto con flujo: el flujo, su paso y cómo proponer mejoras. */
export function flowPromptLines(db, ticketId) {
  let workId = null;
  try { workId = workOfTicket(db, ticketId); } catch { return []; }
  const flow = workId ? flowOf(db, workId) : null;
  if (!flow?.steps.length) return [];
  const mine = flow.steps.find((s) => s.ticket_id === ticketId);
  const lines = flow.steps.map((s) => `${s.position}. ${s.name} — ${ownerName(db, s.owner)}${s.sources.length ? ` · fuentes: ${s.sources.join(', ')}` : ''}${s.output ? ` · entrega: ${s.output}` : ''}`);
  const paso = mine ? `Tu paso es el ${mine.position}: «${mine.name}». Se da por hecho cuando ${mine.criteria.length ? mine.criteria.map(criterionText).join('; ') : 'la tarea está hecha con evidencia'}.` : 'Tu tarea no es un paso del flujo: si debería serlo, propónlo.';
  return ['', getPrompt(db, 'flujo.contexto', { flujo: lines.join('\n'), paso }), getPrompt(db, 'flujo.mejoras.formato'), ''];
}

/** Al montar un equipo desde el chat: un borrador del flujo con la plantilla que mejor encaje, para que la persona lo confirme. */
export function draftFlow(db, work, { by = 'it-manager', now = Date.now() } = {}) {
  if (db.prepare('SELECT 1 AS x FROM work_flows WHERE work_id = ?').get(work.id)) return null;
  const tpl = bestTemplate(`${work.name} ${work.goal}`);
  if (!tpl) return null;
  applyTemplate(db, work.id, tpl.id, { by: '', now });
  // Las tareas que ya repartió el IT Manager se enganchan al primer paso de su mismo responsable.
  const used = new Set();
  for (const s of flowOf(db, work.id).steps) {
    if (s.owner === 'persona') continue;
    const t = db.prepare('SELECT id FROM tickets WHERE work_id = ? AND parent_id IS NULL AND assignee_id = ? ORDER BY created_at').all(work.id, s.owner).find((x) => !used.has(x.id));
    if (!t) continue;
    used.add(t.id);
    db.prepare('UPDATE work_flow_steps SET ticket_id = ? WHERE id = ?').run(t.id, s.id);
  }
  addWorkNote(db, { workId: work.id, kind: 'coordinacion', title: 'Flujo propuesto', body: `Propuesto desde la plantilla «${tpl.name}». Revísalo en la pestaña Flujo antes de lanzarlo.`, key: `flow:draft:${work.id}`, at: now });
  return tpl.id;
}
