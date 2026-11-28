import { randomUUID } from 'node:crypto';
import { prompt } from './seed.js';

export class AgentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const DEPARTMENTS = ['direccion', 'infraestructura', 'seguridad_soporte', 'expertos'];

/** True si poner a `managerId` como responsable de `id` crearia un ciclo en el organigrama. */
export function wouldCycle(db, id, managerId) {
  const seen = new Set();
  for (let cur = managerId; cur; ) {
    if (cur === id || seen.has(cur)) return true;
    seen.add(cur);
    cur = db.prepare('SELECT manager_id FROM agents WHERE id = ?').get(cur)?.manager_id ?? null;
  }
  return false;
}

const text = (v, f, max) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new AgentError(`${f} es obligatorio (max ${max} caracteres)`);
  return v.trim();
};

/** Valida alta/edicion de un agente base (no experto). Devuelve los campos a guardar. */
export function validateAgent(db, body, current = null) {
  const out = {};
  if (!current || 'name' in body) out.name = text(body.name, 'name', 100);
  if (!current || 'title' in body) out.title = text(body.title, 'title', 150);
  if (!current || 'department' in body) {
    if (!DEPARTMENTS.includes(body.department)) throw new AgentError('department no valido');
    out.department = body.department;
  }
  if (!current || 'manager_id' in body) {
    const m = body.manager_id ?? null;
    if (current && current.manager_id === null) {
      if (m !== null) throw new AgentError('El responsable raiz del organigrama no puede tener jefe');
    } else {
      if (!m) throw new AgentError('manager_id es obligatorio');
      if (!db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(m)) throw new AgentError('manager_id no existe');
      if (current && wouldCycle(db, current.id, m)) throw new AgentError('Ese responsable crearia un ciclo en el organigrama');
      out.manager_id = m;
    }
  }
  if ('system_prompt' in body) out.system_prompt = text(body.system_prompt, 'system_prompt', 20000);
  else if (!current) out.system_prompt = prompt(text(body.role, 'role', 2000));
  return out;
}

export function createAgent(db, f) {
  const id = `ag-${randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO agents (id, name, title, department, manager_id, system_prompt, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, f.name, f.title, f.department, f.manager_id, f.system_prompt, Date.now());
  return id;
}
