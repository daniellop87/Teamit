/**
 * Enrutado de modelo y esfuerzo + presupuestos.
 *
 * Objetivo: usar el modelo mas barato que resuelva bien cada tarea, y subir solo cuando hace falta.
 * La decision es explicable (`reason`), se guarda en cada ejecucion y aprende de los veredictos
 * humanos (runs.outcome): si un nivel mas barato acierta de forma sostenida en tareas de la misma
 * complejidad se usa, y si el nivel actual falla de forma sostenida se escala.
 */

import { billingMode, planLeft } from './billing.js';

export const TIERS = ['haiku', 'sonnet', 'opus'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Solo los modelos que admiten --effort reciben la opcion.
const EFFORT_TIERS = new Set(['sonnet', 'opus']);
const MIN_SAMPLES = 5;

const strip = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const HARD_WORDS = ['arquitectura', 'migracion', 'incidente', 'caida', 'brecha', 'ransomware', 'causa raiz', 'root cause', 'recuperacion', 'produccion', 'vulnerabilidad', 'seguridad', 'diseno', 'auditoria'];

/** Modelo real que se pasa al CLI para un nivel (configurable con TEAMIT_MODEL_<NIVEL>). */
export function modelFor(tier, env = process.env) {
  return env[`TEAMIT_MODEL_${tier.toUpperCase()}`] ?? tier;
}

/** Modelo por defecto de la instalación para los agentes sin modelo propio (null = automático). */
export function defaultModel(env = process.env) {
  const m = String(env.TEAMIT_DEFAULT_MODEL ?? '').trim();
  return m && m !== 'auto' ? m : null;
}

/** Modelo que usa un agente cuando no se decide por la tarea: el suyo, o el de la instalación. null = automático. */
export function fixedModelOf(agent, env = process.env) {
  const own = agent?.model_mode === 'fixed' && agent.model ? agent.model : null;
  const m = own ?? defaultModel(env);
  return m ? { model: TIERS.includes(m) ? modelFor(m, env) : m, label: m, own: !!own } : null;
}

/** Puntuacion de complejidad explicable de un trabajo. */
export function complexity({ ticket, agent, hasReports = false, commentCount = 0, failures = 0, bounced = 0, skillLevel = null, isAudit = false }) {
  let score = 0;
  const why = [];
  const add = (n, text) => { score += n; why.push(`${n > 0 ? '+' : ''}${n} ${text}`); };
  if (ticket.priority === 'urgent') add(2, 'urgente');
  else if (ticket.priority === 'high') add(1, 'prioridad alta');
  else if (ticket.priority === 'low') add(-1, 'prioridad baja');
  const text = strip(`${ticket.title} ${ticket.description}`);
  if (text.length > 1500) add(1, 'descripcion extensa');
  else if (text.length < 200) add(-1, 'tarea corta');
  const hard = HARD_WORDS.filter((w) => text.includes(w)).length;
  if (hard >= 3) add(2, 'tema critico/complejo');
  else if (hard >= 1) add(1, 'tema sensible');
  if (isAudit) add(1, 'auditoria (rigor y evidencias)');
  if (agent.kind === 'expert') add(1, 'experto (verifica fuentes)');
  if (hasReports) add(1, 'planifica y reparte');
  if (commentCount > 6) add(1, 'hilo largo');
  if (failures) add(Math.min(failures, 2) * 2, `${failures} fallo(s) previos`);
  if (bounced) add(1, 'devuelto por una persona antes');
  if (skillLevel !== null && skillLevel < 0.4) add(1, 'habilidad baja en el tema');
  if (skillLevel !== null && skillLevel > 0.8) add(-1, 'habilidad alta en el tema');
  if (ticket.parent_id && /^consulta/i.test(ticket.title)) add(-1, 'consulta puntual');
  return { score, why };
}

const tierOf = (score) => (score <= -1 ? 0 : score >= 4 ? 2 : 1);
const effortOf = (score) => (score <= 0 ? 'low' : score <= 2 ? 'medium' : 'high');
const band = (score) => (score <= -1 ? 'a' : score >= 4 ? 'c' : 'b');

/** Resultados humanos recientes del agente por nivel, dentro de la misma franja de complejidad. */
export function tierStats(db, agentId, score) {
  const rows = db
    .prepare(
      `SELECT model, complexity, outcome FROM runs
       WHERE agent_id = ? AND outcome IS NOT NULL AND complexity IS NOT NULL
       ORDER BY started_at DESC LIMIT 60`,
    )
    .all(agentId)
    .filter((r) => band(r.complexity) === band(score));
  const out = {};
  for (const t of TIERS) {
    const mine = rows.filter((r) => r.model === t);
    out[t] = { n: mine.length, good: mine.filter((r) => r.outcome === 'good').length };
  }
  return out;
}

/** Primer dia del mes en curso (UTC), en ms. */
export function monthStart(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** Gasto del mes: de un agente (incluye a sus subagentes), de un proyecto, o total. */
export function monthSpend(db, { agentId = null, projectId = null } = {}, now = Date.now()) {
  const since = monthStart(now);
  // Las evaluaciones de disenos (review_costs) gastan igual que los tickets: cuentan para el mismo presupuesto.
  if (agentId) {
    return Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs
           WHERE started_at >= ? AND (agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE created_by = ?))`,
        )
        .get(since, agentId, agentId).c,
    ) + Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(cost_usd), 0) AS c FROM review_costs
           WHERE started_at >= ? AND (agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE created_by = ?))`,
        )
        .get(since, agentId, agentId).c,
    ) + Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(cost_usd), 0) AS c FROM chat_costs
           WHERE started_at >= ? AND (agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE created_by = ?))`,
        )
        .get(since, agentId, agentId).c,
    ) + Number(db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM watch_runs WHERE started_at >= ? AND agent_id = ?').get(since, agentId).c)
      + learningSpend(db, since, agentId);
  }
  if (projectId) {
    return Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(r.cost_usd), 0) AS c FROM runs r JOIN tickets t ON t.id = r.ticket_id
           WHERE r.started_at >= ? AND t.project_id = ?`,
        )
        .get(since, projectId).c,
    ) + Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(c.cost_usd), 0) AS c FROM review_costs c JOIN design_reviews d ON d.id = c.review_id
           WHERE c.started_at >= ? AND d.project_id = ?`,
        )
        .get(since, projectId).c,
    ) + Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(c.cost_usd), 0) AS c FROM chat_costs c JOIN chat_conversations v ON v.id = c.conversation_id
           WHERE c.started_at >= ? AND v.project_id = ?`,
        )
        .get(since, projectId).c,
    ) + Number(db.prepare('SELECT COALESCE(SUM(r.cost_usd), 0) AS c FROM watch_runs r JOIN watches w ON w.id = r.watch_id WHERE r.started_at >= ? AND w.project_id = ?').get(since, projectId).c);
  }
  return Number(db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE started_at >= ?').get(since).c)
    + Number(db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM review_costs WHERE started_at >= ?').get(since).c)
    + Number(db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM chat_costs WHERE started_at >= ?').get(since).c)
    + Number(db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM watch_runs WHERE started_at >= ?').get(since).c)
    + learningSpend(db, since);
}

/** Lo que gastan los ciclos de aprendizaje (diario y semanal, src/aprendizaje.js): cuenta como las demás llamadas del IT Manager. */
function learningSpend(db, since, agentId = null) {
  let total = 0;
  try {
    total += Number(db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM learning_runs WHERE started_at >= ? AND (? IS NULL OR agent_id = ?)').get(since, agentId, agentId).c);
  } catch { /* sin la tabla */ }
  // «Te esperan en Gestión» (src/pendientes.js): las lecturas y las propuestas de cada elemento.
  try {
    total += Number(db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM gestion_pend_runs WHERE started_at >= ? AND (? IS NULL OR agent_id = ?)').get(since, agentId, agentId).c);
  } catch { /* sin la tabla */ }
  return total;
}

/**
 * Presupuesto restante: el mas ajustado entre agente (y su creador, si es subagente), proyecto y global.
 * Devuelve { limited, remaining, ratio, scope }. Sin ningun limite configurado: limited = false.
 */
export function budgetStatus(db, agent, projectId, env = process.env, now = Date.now()) {
  // Con una suscripción de Claude no se gasta dinero por llamada: los presupuestos en dólares no aplican (manda el uso del plan).
  if (billingMode(env) === 'subscription') return { limited: false, remaining: Infinity, ratio: 1, scope: null };
  const scopes = [];
  const push = (scope, limit, spent) => {
    if (limit === null || limit === undefined) return;
    scopes.push({ scope, limit: Number(limit), remaining: Number(limit) - spent, ratio: Number(limit) > 0 ? (Number(limit) - spent) / Number(limit) : 0 });
  };
  push(`agente ${agent.name}`, agent.budget_usd_month, monthSpend(db, { agentId: agent.id }, now));
  if (agent.created_by) {
    const parent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agent.created_by);
    if (parent) push(`agente ${parent.name}`, parent.budget_usd_month, monthSpend(db, { agentId: parent.id }, now));
  }
  const project = projectId ? db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) : null;
  if (project) push(`proyecto ${project.name}`, project.budget_usd_month, monthSpend(db, { projectId: project.id }, now));
  if (env.TEAMIT_BUDGET_USD_MONTH) push('global', Number(env.TEAMIT_BUDGET_USD_MONTH), monthSpend(db, {}, now));
  if (!scopes.length) return { limited: false, remaining: Infinity, ratio: 1, scope: null };
  const tight = scopes.reduce((a, b) => (b.remaining < a.remaining ? b : a));
  return { limited: true, remaining: tight.remaining, ratio: Math.max(tight.ratio, 0), scope: tight.scope };
}

/**
 * Elige modelo y esfuerzo para una ejecucion.
 * Devuelve { tier, model, effort, passEffort, complexity, reason, maxBudgetUsd } o lanza si no hay presupuesto.
 */
export function route(db, { agent, ticket, projectId, hasReports = false, commentCount = 0, skillLevel = null, isAudit = false, env = process.env }) {
  const failures = Number(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND status = 'failed'").get(ticket.id).n);
  const bounced = Number(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND outcome = 'bad'").get(ticket.id).n);
  const cx = complexity({ ticket, agent, hasReports, commentCount, failures, bounced, skillLevel, isAudit });
  const budget = budgetStatus(db, agent, projectId, env);
  const reasons = [`complejidad ${cx.score} (${cx.why.join(', ') || 'base'})`];

  let tierIdx;
  let effort;
  const fixed = fixedModelOf(agent, env);
  if (fixed) {
    reasons.push(fixed.own ? `modelo fijado en el agente: ${fixed.label}` : `modelo por defecto de Teamit: ${fixed.label}`);
    tierIdx = null;
    effort = agent.effort ?? effortOf(cx.score);
  } else {
    tierIdx = tierOf(cx.score);
    effort = agent.effort ?? effortOf(cx.score);
    const stats = tierStats(db, agent.id, cx.score);
    const lower = TIERS[tierIdx - 1];
    if (tierIdx > 0 && stats[lower].n >= MIN_SAMPLES && stats[lower].good / stats[lower].n >= 0.85) {
      tierIdx -= 1;
      reasons.push(`aprendido: ${lower} acierta ${stats[lower].good}/${stats[lower].n} en tareas parecidas`);
    } else {
      const cur = TIERS[tierIdx];
      if (tierIdx < TIERS.length - 1 && stats[cur].n >= MIN_SAMPLES && stats[cur].good / stats[cur].n < 0.5) {
        tierIdx += 1;
        reasons.push(`aprendido: ${cur} solo acierta ${stats[cur].good}/${stats[cur].n}, se escala`);
      }
    }
  }

  if (budget.limited) {
    if (budget.remaining <= 0.0001) {
      const err = new Error(`Presupuesto mensual agotado (${budget.scope})`);
      err.budget = budget;
      throw err;
    }
    if (tierIdx !== null) {
      if (budget.ratio < 0.05 && tierIdx > 0) { tierIdx = 0; effort = 'low'; reasons.push(`presupuesto casi agotado (${budget.scope}): nivel minimo`); }
      else if (budget.ratio < 0.2 && tierIdx > 1) { tierIdx = 1; if (EFFORTS.indexOf(effort) > 1) effort = 'medium'; reasons.push(`presupuesto bajo (${budget.scope}): limitado a sonnet`); }
    }
  }
  // Con suscripción, lo que escasea es el uso del plan: cuando queda poco, el reparto automático ahorra (un modelo fijado se respeta).
  const left = billingMode(env) === 'subscription' ? planLeft() : null;
  if (left && tierIdx !== null) {
    if (left.ratio < 0.05 && tierIdx > 0) { tierIdx = 0; effort = 'low'; reasons.push(`plan de Claude casi agotado (${left.window}): nivel minimo`); }
    else if (left.ratio < 0.2 && tierIdx > 1) { tierIdx = 1; if (EFFORTS.indexOf(effort) > 1) effort = 'medium'; reasons.push(`queda poco uso del plan de Claude (${left.window}): limitado a sonnet`); }
  }
  const tier = tierIdx === null ? fixed.label : TIERS[tierIdx];
  const runCap = Number(env.TEAMIT_RUN_MAX_USD ?? 1);
  return {
    tier,
    model: tierIdx === null ? fixed.model : modelFor(tier, env),
    effort,
    passEffort: tierIdx === null ? true : EFFORT_TIERS.has(tier),
    complexity: cx.score,
    reason: reasons.join('; '),
    maxBudgetUsd: budget.limited ? Math.min(runCap, budget.remaining) : runCap,
  };
}
