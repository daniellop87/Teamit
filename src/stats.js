import { monthStart } from './router.js';

/** Resumen de control: gasto, modelos usados, calidad percibida, memoria, subagentes y consultas pendientes. */
export function stats(db, { projectId = null, env = process.env, now = Date.now(), restricted = false } = {}) {
  const since = monthStart(now);
  const where = projectId ? 'AND t.project_id = ?' : '';
  const args = projectId ? [since, projectId] : [since];
  const runs = db
    .prepare(
      `SELECT r.*, t.project_id AS project_id FROM runs r JOIN tickets t ON t.id = r.ticket_id
       WHERE r.started_at >= ? ${where}`,
    )
    .all(...args);
  const sum = (rows, f) => rows.reduce((a, r) => a + Number(r[f] ?? 0), 0);
  const group = (key) => {
    const m = new Map();
    for (const r of runs) {
      const k = r[key] ?? '-';
      m.set(k, [...(m.get(k) ?? []), r]);
    }
    return m;
  };
  const rated = runs.filter((r) => r.outcome);
  const by_model = [...group('model')].map(([model, rs]) => ({
    model, runs: rs.length, cost_usd: sum(rs, 'cost_usd'), tokens: sum(rs, 'input_tokens') + sum(rs, 'output_tokens'),
    good: rs.filter((r) => r.outcome === 'good').length, bad: rs.filter((r) => r.outcome === 'bad').length,
  })).sort((a, b) => b.runs - a.runs);
  const agentRows = db.prepare('SELECT id, name, kind, budget_usd_month FROM agents').all();
  const by_agent = [...group('agent_id')].map(([id, rs]) => {
    const a = agentRows.find((x) => x.id === id);
    return { agent_id: id, name: a?.name ?? id, runs: rs.length, cost_usd: sum(rs, 'cost_usd'), budget_usd_month: a?.budget_usd_month ?? null };
  }).sort((a, b) => b.cost_usd - a.cost_usd || b.runs - a.runs).slice(0, 15);
  const projects = db.prepare('SELECT id, name, budget_usd_month FROM projects').all();
  const by_project = [...group('project_id')].map(([id, rs]) => {
    const p = projects.find((x) => x.id === id);
    return { project_id: id, name: p?.name ?? id, runs: rs.length, cost_usd: sum(rs, 'cost_usd'), budget_usd_month: p?.budget_usd_month ?? null };
  }).sort((a, b) => b.cost_usd - a.cost_usd);
  const count = (sql, ...a) => Number(db.prepare(sql).get(...a).n);
  const mem = (status) => count('SELECT COUNT(*) AS n FROM memory_nodes WHERE status = ? AND (? IS NULL OR scope = \'global\' OR project_id = ?)', status, projectId, projectId);
  return {
    month_start: since,
    runs: runs.length,
    failed: runs.filter((r) => r.status === 'failed').length,
    cost_usd: sum(runs, 'cost_usd'),
    input_tokens: sum(runs, 'input_tokens'),
    output_tokens: sum(runs, 'output_tokens'),
    avg_cost_per_run: runs.length ? sum(runs, 'cost_usd') / runs.length : 0,
    quality: { rated: rated.length, good: rated.filter((r) => r.outcome === 'good').length, bad: rated.filter((r) => r.outcome === 'bad').length },
    by_model, by_agent, by_project,
    global_budget_usd_month: !restricted && env.TEAMIT_BUDGET_USD_MONTH ? Number(env.TEAMIT_BUDGET_USD_MONTH) : null,
    memory: { active: mem('active'), archived: mem('archived'), edges: count('SELECT COUNT(*) AS n FROM memory_edges') },
    subagents: restricted ? null : { active: count("SELECT COUNT(*) AS n FROM agents WHERE kind = 'sub' AND retired_at IS NULL"), retired: count("SELECT COUNT(*) AS n FROM agents WHERE kind = 'sub' AND retired_at IS NOT NULL") },
    audits: {
      pending: count("SELECT COUNT(*) AS n FROM projects WHERE audit_status = 'pending' AND (? IS NULL OR id = ?)", projectId, projectId),
      in_progress: count("SELECT COUNT(*) AS n FROM projects WHERE audit_status = 'in_progress' AND (? IS NULL OR id = ?)", projectId, projectId),
      open_critical: count("SELECT COUNT(*) AS n FROM audit_findings WHERE kind = 'finding' AND severity IN ('critical', 'high') AND status IN ('open', 'accepted') AND (? IS NULL OR project_id = ?)", projectId, projectId),
    },
    jobs: {
      queued: count("SELECT COUNT(*) AS n FROM jobs j JOIN tickets t ON t.id = j.ticket_id WHERE j.status = 'queued' AND (? IS NULL OR t.project_id = ?)", projectId, projectId),
      running: count("SELECT COUNT(*) AS n FROM jobs j JOIN tickets t ON t.id = j.ticket_id WHERE j.status = 'running' AND (? IS NULL OR t.project_id = ?)", projectId, projectId),
    },
    approvals: {
      pending: count("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND (? IS NULL OR project_id = ?)", projectId, projectId),
      approved_waiting: count("SELECT COUNT(*) AS n FROM approvals WHERE status = 'approved' AND (? IS NULL OR project_id = ?)", projectId, projectId),
    },
    sla: {
      overdue: count("SELECT COUNT(*) AS n FROM tickets WHERE status != 'done' AND due_at IS NOT NULL AND due_at < ? AND (? IS NULL OR project_id = ?)", now, projectId, projectId),
      due_soon: count("SELECT COUNT(*) AS n FROM tickets WHERE status != 'done' AND due_at IS NOT NULL AND due_at BETWEEN ? AND ? AND (? IS NULL OR project_id = ?)", now, now + 86_400_000, projectId, projectId),
    },
    pending_consultas: count("SELECT COUNT(*) AS n FROM messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.kind = 'consulta' AND m.status = 'pending' AND (? IS NULL OR t.project_id = ?)", projectId, projectId),
  };
}
