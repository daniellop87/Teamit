import { randomUUID } from 'node:crypto';
import { prompt } from './seed.js';
import { setDeclaredSkills } from './skills.js';
import { ticketDepth } from './messaging.js';

const MAX_PER_RUN = 2;
const MAX_TASK_DEPTH = 3;

/**
 * Un agente puede crear subagentes temporales para tareas concretas. Limites: los subagentes no crean
 * subagentes, hay un maximo por creador y otro global, y heredan siempre el preambulo de seguridad
 * (supervision humana, sin acciones irreversibles), el mismo modo de permisos y los mismos conectores
 * del proyecto. No reciben herramientas web propias.
 */
export function createSubagents(db, { ticket, agent, plan, env = process.env }) {
  if (agent.kind === 'sub') return [];
  const perAgent = Number(env.TEAMIT_MAX_SUBAGENTS ?? 3);
  const total = Number(env.TEAMIT_MAX_SUBAGENTS_TOTAL ?? 15);
  const priorities = ['low', 'medium', 'high', 'urgent'];
  const created = [];
  for (const item of plan.slice(0, MAX_PER_RUN)) {
    const active = (where, ...args) => Number(db.prepare(`SELECT COUNT(*) AS n FROM agents WHERE kind = 'sub' AND retired_at IS NULL ${where}`).get(...args).n);
    if (active('AND created_by = ?', agent.id) >= perAgent || active('') >= total) break;
    const name = typeof item?.name === 'string' ? item.name.trim().slice(0, 80) : '';
    const role = typeof item?.role === 'string' ? item.role.trim().slice(0, 2000) : '';
    if (!name || !role) continue;
    const id = `sub-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    db.prepare(
      `INSERT INTO agents (id, name, title, department, manager_id, system_prompt, created_at, kind, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'sub', ?)`,
    ).run(
      id,
      name,
      typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 150) : `Subagente de ${agent.name}`,
      agent.department,
      agent.id,
      `${prompt(role)}\nEres un subagente temporal creado por ${agent.name} para una tarea concreta: centrate en ella y devuelve un resultado claro.`,
      now,
      agent.id,
    );
    if (Array.isArray(item.skills)) setDeclaredSkills(db, id, item.skills);
    let taskId = null;
    const task = item.task;
    if (task && typeof task.title === 'string' && task.title.trim() && ticketDepth(db, ticket) < MAX_TASK_DEPTH) {
      taskId = randomUUID();
      db.prepare(
        `INSERT INTO tickets (id, title, description, status, priority, assignee_id, parent_id, project_id, created_at, updated_at)
         VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?)`,
      ).run(
        taskId,
        task.title.trim().slice(0, 200),
        typeof task.description === 'string' ? task.description.slice(0, 20000) : '',
        priorities.includes(task.priority) ? task.priority : ticket.priority,
        id, ticket.id, ticket.project_id, now, now,
      );
    }
    created.push({ agent_id: id, ticket_id: taskId });
  }
  return created;
}

export function retireAgent(db, id) {
  db.prepare("UPDATE agents SET retired_at = ? WHERE id = ? AND kind = 'sub' AND retired_at IS NULL").run(Date.now(), id);
}

/** Retira un subagente cuando todos sus tickets estan hechos (y tuvo al menos uno). */
export function retireIfFinished(db, agentId) {
  const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);
  if (!a || a.kind !== 'sub' || a.retired_at) return false;
  const { total, open } = db
    .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status != 'done' THEN 1 ELSE 0 END) AS open FROM tickets WHERE assignee_id = ?")
    .get(agentId);
  if (Number(total) > 0 && Number(open ?? 0) === 0) {
    retireAgent(db, agentId);
    return true;
  }
  return false;
}

/** Retira subagentes sin actividad en `idleDays` dias. Devuelve los ids retirados. */
export function expireIdleSubagents(db, now = Date.now(), idleDays = 7) {
  const cutoff = now - idleDays * 86_400_000;
  const idle = db
    .prepare(
      `SELECT a.id FROM agents a WHERE a.kind = 'sub' AND a.retired_at IS NULL AND a.created_at < ?
       AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.assignee_id = a.id AND t.updated_at >= ?)`,
    )
    .all(cutoff, cutoff);
  for (const { id } of idle) retireAgent(db, id);
  return idle.map((r) => r.id);
}
