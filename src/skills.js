import { norm } from './protocol.js';

const MAX_PER_AGENT = 50;
const LEARN_RATE = 0.2;

export const normSkill = (s) => norm(s).replace(/[^a-z0-9 ._+#/-]/g, '').slice(0, 40).trim();

export function listSkills(db, agentId) {
  return db.prepare('SELECT * FROM agent_skills WHERE agent_id = ? ORDER BY level DESC, skill').all(agentId);
}

/** Sustituye las habilidades declaradas de un agente (las aprendidas se conservan). */
export function setDeclaredSkills(db, agentId, list) {
  const now = Date.now();
  const wanted = new Map();
  for (const item of list.slice(0, MAX_PER_AGENT)) {
    const skill = normSkill(typeof item === 'string' ? item : item?.skill);
    if (!skill) continue;
    const level = typeof item === 'object' && Number.isFinite(item.level) ? Math.min(1, Math.max(0, item.level)) : 0.5;
    wanted.set(skill, level);
  }
  const existing = db.prepare('SELECT skill, source FROM agent_skills WHERE agent_id = ?').all(agentId);
  for (const row of existing) {
    if (row.source === 'declared' && !wanted.has(row.skill)) {
      db.prepare('DELETE FROM agent_skills WHERE agent_id = ? AND skill = ?').run(agentId, row.skill);
    }
  }
  for (const [skill, level] of wanted) {
    db.prepare(
      `INSERT INTO agent_skills (agent_id, skill, level, source, updated_at) VALUES (?, ?, ?, 'declared', ?)
       ON CONFLICT (agent_id, skill) DO UPDATE SET source = 'declared', level = excluded.level, updated_at = excluded.updated_at`,
    ).run(agentId, skill, level, now);
  }
}

/** Anade habilidades que el agente dice haber usado y que aun no tenia (nivel inicial neutro, origen "aprendida"). */
export function learnSkills(db, agentId, skills) {
  const have = new Set(listSkills(db, agentId).map((s) => s.skill));
  let room = MAX_PER_AGENT - have.size;
  const added = [];
  for (const raw of skills.slice(0, 10)) {
    const skill = normSkill(raw);
    if (!skill || have.has(skill) || room <= 0) continue;
    db.prepare("INSERT INTO agent_skills (agent_id, skill, level, source, updated_at) VALUES (?, ?, 0.5, 'learned', ?)").run(agentId, skill, Date.now());
    have.add(skill);
    room -= 1;
    added.push(skill);
  }
  return added;
}

/** Habilidades del agente que aparecen en un texto (para saber cuales se ejercitan en una tarea). */
export function matchSkills(db, agentId, text) {
  const t = norm(text);
  return listSkills(db, agentId).filter((s) => t.includes(s.skill));
}

/** Refuerza o debilita habilidades segun el veredicto humano (media movil). */
export function recordSkillOutcome(db, agentId, skills, good) {
  for (const raw of skills) {
    const row = db.prepare('SELECT * FROM agent_skills WHERE agent_id = ? AND skill = ?').get(agentId, raw);
    if (!row) continue;
    const level = Math.round((row.level + LEARN_RATE * ((good ? 1 : 0) - row.level)) * 100) / 100;
    db.prepare(
      `UPDATE agent_skills SET level = ?, uses = uses + 1, successes = successes + ?, failures = failures + ?, updated_at = ?
       WHERE agent_id = ? AND skill = ?`,
    ).run(level, good ? 1 : 0, good ? 0 : 1, Date.now(), agentId, raw);
  }
}

/** Texto para el prompt: habilidades con su nivel. */
export function skillsLine(db, agentId) {
  const s = listSkills(db, agentId).slice(0, 8);
  return s.length ? s.map((x) => `${x.skill} ${x.level.toFixed(1)}`).join(', ') : '';
}
