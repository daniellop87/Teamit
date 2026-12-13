// Habilidades de «Cerebro»: documentos con nombre (título, cuándo usarla y el cuerpo en Markdown) que se asignan a los
// agentes. Como las Agent Skills de Claude, se cargan BAJO DEMANDA: en las instrucciones del agente solo va un índice
// («Habilidades disponibles»: una línea por habilidad con su nombre y cuándo usarla) y el agente lee el cuerpo entero con
// la herramienta leer_habilidad (src/mcp/skills_server.js) cuando le hace falta. Cada lectura queda apuntada (skill_reads).
//
// Cada asignación lleva un modo: «demanda» (lo normal) o «siempre» (va completa en las instrucciones). Donde el agente no
// puede usar herramientas (contenedor, modo acción, runtime de pruebas), solo llegan las «siempre», completas, como antes.
// Como mucho SKILL_MAX_PER_AGENT por agente y SKILL_MAX_BODY caracteres cada una. Cada cambio guarda una versión
// (prompt_id «skill.<id>», el texto es el JSON de los tres campos).
import { randomUUID } from 'node:crypto';
import { PromptError, getPrompt } from './prompts.js';
import { activeVersionId, auditCerebro, draftOf, recordVersion, versionById, versionsOf } from './prompt_store.js';
import { hubConnected } from './design_hub.js';
import { connectedSources } from './infra_sources.js';

export const SKILL_MAX_BODY = 20_000;
export const SKILL_MAX_PER_AGENT = 30;
export const SKILL_INDEX_LINE = 200;
export const SKILL_MODES = ['demanda', 'siempre'];
/** Nombre con el que el agente ve la herramienta (servidor MCP propio de Teamit, ver src/mcp/skills_server.js). */
export const SKILL_TOOL = 'mcp__teamit_habilidades__leer_habilidad';
export const SKILL_MAX_TITLE = 120;
export const SKILL_MAX_WHEN = 600;
/** La habilidad del hub de diseño (src/hub_skill.js): solo llega a los agentes con el hub conectado. */
export const HUB_SKILL_ID = 'hab-hub-diseno';

/** ¿Se quita la habilidad del hub? Sí cuando el hub de diseño no está conectado (no sirve de nada sin él). */
function hubSkillHidden(db) {
  try { return !hubConnected(db); } catch { return true; }
}
/** La habilidad de observar la infraestructura (src/infra_skill.js): solo llega con alguna fuente de infraestructura conectada. */
export const INFRA_SKILL_ID = 'hab-infra-cliente';
function infraSkillHidden(db) {
  try { return connectedSources(db).length === 0; } catch { return true; }
}
/** Las habilidades que le llegan al modelo: todas, menos la del hub o la de infraestructura si no están conectados. */
const reaching = (db, list) => {
  let out = list;
  if (out.some((s) => s.id === HUB_SKILL_ID) && hubSkillHidden(db)) out = out.filter((s) => s.id !== HUB_SKILL_ID);
  if (out.some((s) => s.id === INFRA_SKILL_ID) && infraSkillHidden(db)) out = out.filter((s) => s.id !== INFRA_SKILL_ID);
  return out;
};

const vid = (id) => `skill.${id}`;
const clean = (v) => String(v ?? '').replace(/\r/g, '').trim();

export function validateSkill(input, current = null) {
  const title = 'title' in (input ?? {}) || !current ? clean(input?.title) : current.title;
  const when = 'when_to_use' in (input ?? {}) || !current ? clean(input?.when_to_use) : current.when_to_use;
  const body = 'body' in (input ?? {}) || !current ? clean(input?.body) : current.body;
  if (!title) throw new PromptError('Ponle un título a la habilidad');
  if (title.length > SKILL_MAX_TITLE) throw new PromptError(`El título supera ${SKILL_MAX_TITLE} caracteres`);
  if (when.length > SKILL_MAX_WHEN) throw new PromptError(`«Cuándo usarla» supera ${SKILL_MAX_WHEN} caracteres`);
  if (!body) throw new PromptError('La habilidad no tiene contenido');
  if (body.length > SKILL_MAX_BODY) throw new PromptError(`El contenido supera ${SKILL_MAX_BODY.toLocaleString('es-ES')} caracteres (el máximo de una habilidad)`);
  return { title, when_to_use: when, body };
}

const agentsOf = (db, skillId) => db.prepare('SELECT a.id, a.name, s.mode FROM agent_skill_docs s JOIN agents a ON a.id = s.agent_id WHERE s.skill_id = ? ORDER BY a.name').all(skillId);

export function listSkillDocs(db) {
  return db.prepare('SELECT * FROM skill_docs ORDER BY title COLLATE NOCASE').all().map((s) => ({
    id: s.id, title: s.title, when_to_use: s.when_to_use, chars: s.body.length, created_by: s.created_by, created_at: s.created_at, updated_at: s.updated_at,
    agents: agentsOf(db, s.id),
  }));
}

export function getSkillDoc(db, id) {
  const s = db.prepare('SELECT * FROM skill_docs WHERE id = ?').get(String(id ?? ''));
  if (!s) throw new PromptError('Esa habilidad no existe', 404);
  return s;
}

export function skillDetail(db, id) {
  const s = getSkillDoc(db, id);
  const history = versionsOf(db, vid(id)).map((v) => { let doc = {}; try { doc = JSON.parse(v.text); } catch { /* versión ilegible */ } return { ...v, doc }; });
  let reads = 0;
  try { reads = Number(db.prepare('SELECT COUNT(*) AS n FROM skill_reads WHERE skill_id = ? AND found = 1').get(s.id).n); } catch { /* sin migrar */ }
  return { ...s, agents: agentsOf(db, id), history, draft: draftOf(db, vid(id)), active_version: activeVersionId(db, vid(id)), reads };
}

export function createSkillDoc(db, input, who) {
  const f = validateSkill(input);
  const id = `hab-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  db.prepare('INSERT INTO skill_docs (id, title, when_to_use, body, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, f.title, f.when_to_use, f.body, who.author, now, now);
  recordVersion(db, vid(id), JSON.stringify(f), { note: input?.note || 'Creada', author: who.author });
  auditCerebro(db, who, 'cerebro_skill_created', 'skill', id, { title: f.title.slice(0, 120) });
  return skillDetail(db, id);
}

export function updateSkillDoc(db, id, input, who) {
  const cur = getSkillDoc(db, id);
  const f = validateSkill(input, cur);
  db.prepare('UPDATE skill_docs SET title = ?, when_to_use = ?, body = ?, updated_at = ? WHERE id = ?').run(f.title, f.when_to_use, f.body, Date.now(), id);
  const v = recordVersion(db, vid(id), JSON.stringify(f), { note: input?.note ?? '', author: who.author });
  auditCerebro(db, who, 'cerebro_skill_saved', 'skill', id, { version: v, note: String(input?.note ?? '').slice(0, 300) });
  return skillDetail(db, id);
}

export function restoreSkillDoc(db, id, versionId, who) {
  getSkillDoc(db, id);
  const v = versionById(db, vid(id), versionId);
  let doc;
  try { doc = JSON.parse(v.text); } catch { throw new PromptError('Esa versión no se puede leer', 409); }
  return updateSkillDoc(db, id, { ...doc, note: `Restaurada la versión del ${new Date(v.created_at).toLocaleString('es-ES')} (${v.author})` }, who);
}

export function attachSkill(db, agentId, skillId, who, { mode = 'demanda' } = {}) {
  const agent = db.prepare('SELECT id, name FROM agents WHERE id = ?').get(String(agentId ?? ''));
  if (!agent) throw new PromptError('Ese agente no existe', 404);
  const s = getSkillDoc(db, skillId);
  if (!SKILL_MODES.includes(mode)) throw new PromptError('El modo es «demanda» o «siempre»');
  if (db.prepare('SELECT 1 AS x FROM agent_skill_docs WHERE agent_id = ? AND skill_id = ?').get(agent.id, s.id)) return attachedSkills(db, agent.id);
  const n = Number(db.prepare('SELECT COUNT(*) AS n FROM agent_skill_docs WHERE agent_id = ?').get(agent.id).n);
  if (n >= SKILL_MAX_PER_AGENT) throw new PromptError(`${agent.name} ya tiene ${SKILL_MAX_PER_AGENT} habilidades: quita una antes de añadir otra`, 409);
  db.prepare('INSERT INTO agent_skill_docs (agent_id, skill_id, attached_by, attached_at, mode) VALUES (?, ?, ?, ?, ?)').run(agent.id, s.id, who.author, Date.now(), mode);
  auditCerebro(db, who, 'cerebro_skill_attached', 'agent', agent.id, { skill: s.id, title: s.title.slice(0, 120), mode });
  return attachedSkills(db, agent.id);
}

/** «Bajo demanda» o «siempre» en una asignación. */
export function setSkillMode(db, agentId, skillId, mode, who) {
  if (!SKILL_MODES.includes(mode)) throw new PromptError('El modo es «demanda» o «siempre»');
  const cur = db.prepare('SELECT mode FROM agent_skill_docs WHERE agent_id = ? AND skill_id = ?').get(String(agentId ?? ''), String(skillId ?? ''));
  if (!cur) throw new PromptError('Ese agente no tiene esa habilidad', 404);
  if (cur.mode !== mode) {
    db.prepare('UPDATE agent_skill_docs SET mode = ? WHERE agent_id = ? AND skill_id = ?').run(mode, agentId, skillId);
    auditCerebro(db, who, 'cerebro_skill_mode', 'agent', agentId, { skill: skillId, from: cur.mode, to: mode });
  }
  return attachedSkills(db, agentId);
}

export function detachSkill(db, agentId, skillId, who) {
  const r = db.prepare('DELETE FROM agent_skill_docs WHERE agent_id = ? AND skill_id = ?').run(String(agentId ?? ''), String(skillId ?? ''));
  if (!Number(r.changes)) throw new PromptError('Ese agente no tiene esa habilidad', 404);
  auditCerebro(db, who, 'cerebro_skill_detached', 'agent', agentId, { skill: skillId });
  return attachedSkills(db, agentId);
}

/** Las habilidades de un agente, en el orden en que se le asignaron (como mucho SKILL_MAX_PER_AGENT), con su modo. */
export function attachedSkills(db, agentId) {
  try {
    return db.prepare(
      `SELECT d.id, d.title, d.when_to_use, d.body, s.attached_at, s.attached_by, s.mode FROM agent_skill_docs s JOIN skill_docs d ON d.id = s.skill_id
       WHERE s.agent_id = ? ORDER BY s.attached_at, d.title LIMIT ?`,
    ).all(String(agentId ?? ''), SKILL_MAX_PER_AGENT);
  } catch { return []; } // base sin migrar
}

/** La versión activa de una habilidad (para apuntar qué versión leyó o recibió el agente). */
export function skillVersionId(db, skillId) {
  try { return db.prepare('SELECT id FROM prompt_versions WHERE prompt_id = ? AND active = 1 ORDER BY created_at DESC LIMIT 1').get(vid(skillId))?.id ?? null; } catch { return null; }
}

const oneLine = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
/** La línea del índice: «- Nombre: cuándo usarla», como mucho SKILL_INDEX_LINE caracteres. */
export function skillIndexLine(s) {
  const line = `- ${oneLine(s.title)}${s.when_to_use ? `: ${oneLine(s.when_to_use)}` : ''}`;
  return line.length > SKILL_INDEX_LINE ? `${line.slice(0, SKILL_INDEX_LINE - 1)}…` : line;
}

/**
 * El texto que se añade a las instrucciones del agente ('' si no le llega ninguna).
 *  - tools = true (puede usar leer_habilidad): las «siempre» completas y el índice de las «bajo demanda».
 *  - tools = false: solo las «siempre», completas (lo de antes, pero solo para esas).
 * `swap` sustituye una habilidad por otro texto (el «Ensayo» de un borrador: { id, title, when_to_use, body }); con
 * `force`, esa habilidad va completa aunque sea «bajo demanda» (en un ensayo no hay herramientas).
 */
export function skillDocsContext(db, agentId, { tools = false, swap = null, force = false } = {}) {
  const list = reaching(db, attachedSkills(db, agentId)).map((s) => (swap && s.id === swap.id ? { ...s, ...swap, mode: force ? 'siempre' : s.mode } : s));
  const full = list.filter((s) => s.mode === 'siempre');
  const index = tools ? list.filter((s) => s.mode !== 'siempre') : [];
  if (!full.length && !index.length) return '';
  return [
    ...(full.length ? ['', '', getPrompt(db, 'habilidades.siempre'),
      ...full.flatMap((s) => ['', `## ${s.title}`, ...(s.when_to_use ? [`Cuándo usarla: ${s.when_to_use}`] : []), '', s.body.slice(0, SKILL_MAX_BODY)])] : []),
    ...(index.length ? ['', '', getPrompt(db, 'habilidades.indice', { herramienta: SKILL_TOOL }), ...index.map(skillIndexLine)] : []),
  ].join('\n');
}

/** El agente con sus habilidades al final de las instrucciones. Sin ninguna que le llegue, el mismo objeto (nada cambia). */
export function withSkillDocs(db, agent, opts = {}) {
  if (!db || !agent?.id) return agent;
  const extra = skillDocsContext(db, agent.id, opts);
  return extra ? { ...agent, system_prompt: `${agent.system_prompt ?? ''}${extra}` } : agent;
}

/** ¿Tiene alguna habilidad «bajo demanda»? (Entonces, si se puede, se le da leer_habilidad.) */
export const hasOnDemand = (db, agentId) => reaching(db, attachedSkills(db, agentId)).some((s) => s.mode !== 'siempre');
