import { randomUUID } from 'node:crypto';
import { prompt } from './seed.js';

export class AgentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Ajustes de modelo, esfuerzo y presupuesto de un agente (todos opcionales en PATCH). */
export function validateTuning(body) {
  const out = {};
  if ('model_mode' in body) {
    if (!['auto', 'fixed'].includes(body.model_mode)) throw new AgentError('model_mode debe ser "auto" o "fixed"');
    out.model_mode = body.model_mode;
  }
  if ('model' in body) {
    if (body.model !== null && !/^[A-Za-z0-9._:-]{1,64}$/.test(body.model ?? '')) throw new AgentError('model no valido');
    out.model = body.model;
  }
  if ('effort' in body) {
    if (body.effort !== null && !EFFORTS.includes(body.effort)) throw new AgentError(`effort debe ser uno de: ${EFFORTS.join(', ')}`);
    out.effort = body.effort;
  }
  if ('budget_usd_month' in body) {
    const b = body.budget_usd_month;
    if (b !== null && (!Number.isFinite(b) || b < 0 || b > 1_000_000)) throw new AgentError('budget_usd_month debe ser un número >= 0 o null');
    out.budget_usd_month = b;
  }
  if (out.model_mode === 'fixed' && !out.model && 'model' in body === false) {
    // el modelo fijo se valida junto con el actual en la ruta
  }
  return out;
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
    if (!DEPARTMENTS.includes(body.department)) throw new AgentError('department no válido');
    out.department = body.department;
  }
  if (!current || 'manager_id' in body) {
    const m = body.manager_id ?? null;
    if (current && current.manager_id === null) {
      if (m !== null) throw new AgentError('El responsable raíz del organigrama no puede tener jefe');
    } else {
      if (!m) throw new AgentError('manager_id es obligatorio');
      if (!db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(m)) throw new AgentError('manager_id no existe');
      if (current && wouldCycle(db, current.id, m)) throw new AgentError('Ese responsable crearia un ciclo en el organigrama');
      out.manager_id = m;
    }
  }
  Object.assign(out, validateTuning(body));
  if ('system_prompt' in body) out.system_prompt = text(body.system_prompt, 'system_prompt', 20000);
  else if (!current) out.system_prompt = prompt(text(body.role, 'role', 2000));
  return out;
}

export function createAgent(db, f) {
  const id = `ag-${randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO agents (id, name, title, department, manager_id, system_prompt, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, f.name, f.title, f.department, f.manager_id ?? null, f.system_prompt, Date.now());
  for (const k of ['model_mode', 'model', 'effort', 'budget_usd_month']) {
    if (k in f) db.prepare(`UPDATE agents SET ${k} = ? WHERE id = ?`).run(f[k], id);
  }
  return id;
}
