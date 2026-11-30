import { randomUUID } from 'node:crypto';
import { PREAMBLE } from './seed.js';
import { validateTuning, wouldCycle } from './agents.js';

export class ExpertError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const publicAgent = (a) => ({ ...a, sources: JSON.parse(a.sources ?? '[]'), web_search: !!a.web_search });

/** Prompt de sistema de un experto: obliga a contrastar con fuentes oficiales y a seguir buenas practicas. */
export function expertPrompt(agent) {
  const sources = JSON.parse(agent.sources ?? '[]');
  return [
    PREAMBLE,
    '',
    `Tu rol: experto en ${agent.technology}.`,
    'Reglas de trabajo:',
    '1. No te fies de tu memoria: antes de recomendar, consulta la documentacion oficial (fuentes indicadas) y comprueba version vigente, funciones obsoletas y avisos de seguridad.',
    '2. Sigue las buenas practicas oficiales del fabricante o proyecto y las de seguridad aplicables. Si dos fuentes se contradicen, prevalece la oficial mas reciente.',
    '3. Cita en tu respuesta cada fuente consultada con su URL y la version o fecha de la pagina. Marca como "no verificado" todo lo que no hayas podido contrastar.',
    '4. Si no puedes acceder a las fuentes, dilo claramente en lugar de responder de memoria como si estuviera verificado.',
    sources.length ? `Fuentes oficiales: ${sources.map((x) => `${x.name} (${x.url})`).join('; ')}.` : '',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

/** Permisos de herramientas web para Claude Code: solo los dominios de las fuentes (y buscador si esta activado). */
export function webTools(agent) {
  if (agent.kind !== 'expert') return [];
  const tools = JSON.parse(agent.sources ?? '[]').map((s) => `WebFetch(domain:${new URL(s.url).hostname})`);
  if (agent.web_search) tools.push('WebSearch');
  return tools;
}

function normalizeSources(list) {
  if (!Array.isArray(list) || list.length > 20) throw new ExpertError('sources debe ser una lista de máximo 20 fuentes');
  return list.map((item) => {
    const raw = typeof item === 'string' ? { url: item } : item;
    let url;
    try {
      url = new URL(raw?.url);
    } catch {
      throw new ExpertError(`Fuente con URL no valida: ${raw?.url}`);
    }
    if (url.protocol !== 'https:') throw new ExpertError(`Las fuentes deben ser https: ${raw.url}`);
    return { name: String(raw.name ?? url.hostname).slice(0, 100), url: url.href };
  });
}

const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Valida el alta/edicion de un experto. Devuelve los campos a guardar. */
export function validateExpert(db, body, current = null) {
  const out = {};
  const text = (v, f, max) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max) throw new ExpertError(`${f} es obligatorio (max ${max} caracteres)`);
    return v.trim();
  };
  if (!current || 'name' in body) out.name = text(body.name, 'name', 100);
  if (!current || 'technology' in body) out.technology = text(body.technology, 'technology', 100);
  if ('title' in body || !current) out.title = body.title ? text(body.title, 'title', 150) : `Experto en ${out.technology ?? current.technology}`;
  if (!current || 'sources' in body) out.sources = JSON.stringify(normalizeSources(body.sources ?? []));
  if ('web_search' in body) out.web_search = body.web_search ? 1 : 0;
  if ('manager_id' in body || !current) {
    const m = body.manager_id ?? 'it-manager';
    if (!db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(m)) throw new ExpertError('manager_id no existe');
    if (current && wouldCycle(db, current.id, m)) throw new ExpertError('Ese responsable crearia un ciclo en el organigrama');
    out.manager_id = m;
  }
  Object.assign(out, validateTuning(body));
  return out;
}

export function createExpert(db, f) {
  let id = `exp-${slug(f.name) || 'experto'}`;
  if (db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(id)) id += `-${randomUUID().slice(0, 6)}`;
  const agent = { ...f, id, kind: 'expert' };
  db.prepare(
    `INSERT INTO agents (id, name, title, department, manager_id, system_prompt, created_at, kind, technology, sources, web_search)
     VALUES (?, ?, ?, 'expertos', ?, ?, ?, 'expert', ?, ?, ?)`,
  ).run(id, f.name, f.title, f.manager_id, expertPrompt(agent), Date.now(), f.technology, f.sources, f.web_search ?? 0);
  for (const k of ['model_mode', 'model', 'effort', 'budget_usd_month']) {
    if (k in f) db.prepare(`UPDATE agents SET ${k} = ? WHERE id = ?`).run(f[k], id);
  }
  return id;
}
