import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { availableConnectors, connectorEnv } from './connectors.js';
import { expertPrompt, webTools } from './experts.js';
import { createImprovementsFromPlan, deliverImprovement } from './improvements.js';
import { assertCanRun, auditDigest, ingestAuditBlocks, isAuditKind, isAuditTicket, saveReport } from './audit.js';
import { logEvent } from './events.js';
import { createMemory, maintainMemory, memoryLines, retrieve, touch } from './memory.js';
import { resolveConsulta, sendMessages, takeNotices, ticketDepth } from './messaging.js';
import {
  parseBlock, parseDelegation, parseImprovements, parseMemories, parseMessages, parseSkillsUsed, parseSubagents,
} from './protocol.js';
import { route } from './router.js';
import { learnSkills, matchSkills, skillsLine } from './skills.js';
import { createSubagents, expireIdleSubagents } from './subagents.js';

export { parseDelegation };

const execFileAsync = promisify(execFile);

/** Runtime de pruebas: no llama a ningun modelo ni gasta tokens. */
export async function mockRuntime(_prompt, agent, _ctx) {
  return `[mock] ${agent.name} ha revisado el ticket. Configura TEAMIT_RUNTIME=claude para usar agentes reales.`;
}

/**
 * Runtime real: Claude Code en modo no interactivo.
 * Por defecto va en modo "plan" (solo lee y propone, no modifica nada).
 * Se puede cambiar con TEAMIT_PERMISSION_MODE, bajo tu responsabilidad.
 * Devuelve { text, input_tokens, output_tokens, cost_usd } para poder controlar el gasto.
 */
export async function claudeRuntime(prompt, agent, ctx = {}) {
  // Las auditorias fuerzan siempre el modo de solo lectura (ctx.permissionMode), sea cual sea el ajuste global.
  const mode = ctx.permissionMode ?? process.env.TEAMIT_PERMISSION_MODE ?? 'plan';
  const { stdout } = await execFileAsync(
    process.env.TEAMIT_CLAUDE_BIN ?? 'claude',
    [
      '-p', prompt, '--append-system-prompt', agent.system_prompt, '--permission-mode', mode,
      '--output-format', 'json',
      ...(ctx.model ? ['--model', ctx.model] : []),
      ...(ctx.effort && ctx.passEffort ? ['--effort', ctx.effort] : []),
      ...(ctx.maxBudgetUsd ? ['--max-budget-usd', String(Number(ctx.maxBudgetUsd).toFixed(4))] : []),
      // Expertos: solo pueden leer la web en los dominios de sus fuentes oficiales (y buscar si esta activado).
      ...(ctx.tools?.length ? ['--allowedTools', ctx.tools.join(',')] : []),
    ],
    {
      timeout: 10 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024,
      cwd: projectWorkdir(ctx.project),
      // Solo los secretos de los conectores de ESTE proyecto llegan al agente.
      env: { ...process.env, ...(ctx.env ?? {}) },
    },
  );
  return parseClaudeOutput(stdout);
}

/** Interpreta la salida JSON de `claude -p --output-format json`; si no es JSON, la trata como texto. */
export function parseClaudeOutput(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { text: stdout.trim() };
  }
  if (data.is_error) throw new Error(String(data.result ?? data.subtype ?? 'error del agente').slice(0, 500));
  const u = data.usage ?? {};
  return {
    text: String(data.result ?? '').trim(),
    input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    output_tokens: u.output_tokens ?? 0,
    cost_usd: Number(data.total_cost_usd ?? 0),
  };
}

/** Carpeta de trabajo de un proyecto: subcarpeta de TEAMIT_WORKDIR; nunca fuera de ella. */
export function projectWorkdir(project, base = process.env.TEAMIT_WORKDIR ?? process.cwd()) {
  if (!project?.workdir) return base;
  const dir = resolve(base, project.workdir);
  if (dir !== resolve(base) && !dir.startsWith(resolve(base) + sep)) {
    throw new Error('workdir del proyecto fuera de TEAMIT_WORKDIR');
  }
  return dir;
}

export function getRuntime(name = process.env.TEAMIT_RUNTIME ?? 'mock') {
  if (name === 'claude') return claudeRuntime;
  if (name === 'mock') return mockRuntime;
  throw new Error(`Runtime desconocido: ${name} (usa "mock" o "claude")`);
}

export class RunError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const MAX_SUBTICKETS = 10;
const MAX_DEPTH = 2;
const MAX_HISTORY = 10; // comentarios que se envian al modelo (ahorra tokens)
const BLOCK_RE = /```(?:delegar|mejora|memoria|mensaje|subagente|habilidades|hallazgo|inventario)[ \t]*\r?\n[\s\S]*?```/gi;

/** Quita los bloques del protocolo del texto que se guarda como comentario. */
export const stripBlocks = (text) => String(text ?? '').replace(BLOCK_RE, '').trim();

/**
 * Crea subtickets a partir del plan de un agente. Solo se acepta delegar en reportes directos del
 * agente (no retirados), con titulo valido, hasta MAX_SUBTICKETS y MAX_DEPTH niveles. Devuelve los ids creados.
 */
export function createSubtickets(db, ticket, agent, plan) {
  if (ticketDepth(db, ticket) >= MAX_DEPTH) return [];
  const reports = new Set(
    db.prepare('SELECT id FROM agents WHERE manager_id = ? AND retired_at IS NULL').all(agent.id).map((r) => r.id),
  );
  const priorities = ['low', 'medium', 'high', 'urgent'];
  const insert = db.prepare(
    `INSERT INTO tickets (id, title, description, status, priority, assignee_id, parent_id, project_id, created_at, updated_at)
     VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?)`,
  );
  const created = [];
  const now = Date.now();
  for (const item of plan.slice(0, MAX_SUBTICKETS)) {
    if (!item || !reports.has(item.assignee_id)) continue;
    if (typeof item.title !== 'string' || !item.title.trim()) continue;
    const id = randomUUID();
    insert.run(
      id,
      item.title.trim().slice(0, 200),
      typeof item.description === 'string' ? item.description.slice(0, 20000) : '',
      priorities.includes(item.priority) ? item.priority : ticket.priority,
      item.assignee_id,
      ticket.id,
      ticket.project_id,
      now,
      now,
    );
    created.push(id);
  }
  return created;
}

function buildPrompt({ ticket, comments, reports, project, connectors, agent, memories, notices, peers, canSpawn, auditLines = [] }) {
  const history = comments.length
    ? comments.map((c) => `- ${c.author}: ${String(c.body).slice(0, 2000)}`).join('\n')
    : '(sin comentarios)';
  const connectorLines = connectors.length
    ? connectors.map(
        (c) =>
          `- ${c.name} (${c.type}, ${c.scope === 'shared' ? 'compartido' : 'del proyecto'})` +
          (Object.keys(c.config).length ? ` config: ${JSON.stringify(c.config)}` : '') +
          (c.secret_env ? ` credencial en la variable de entorno ${c.secret_env}` : ''),
      )
    : ['(ninguno)'];
  const sources = JSON.parse(agent.sources ?? '[]');
  const expertLines =
    agent.kind === 'expert'
      ? [
          `Fecha actual: ${new Date().toISOString().slice(0, 10)}. Contrasta con la documentacion oficial actual antes de responder.`,
          sources.length
            ? 'Fuentes oficiales a consultar: ' + sources.map((x) => `${x.name} (${x.url})`).join('; ') + '.'
            : 'No tienes fuentes oficiales configuradas: indica que tus respuestas no estan verificadas.',
          ...(connectors.length
            ? [
                'Si al trabajar detectas mejoras que aportarian valor a alguna de las herramientas conectadas, anade al final un bloque ```mejora',
                'con un array JSON de {"connector" (nombre o id), "title", "description", "rationale" (por que, buena practica), "sources" (URLs https), "priority"}.',
                'Solo para estos conectores: ' + connectors.map((c) => c.name).join(', ') + '. Propon solo mejoras concretas y justificadas.',
              ]
            : []),
          '',
        ]
      : [];
  const protocol = [
    'Protocolo opcional: al final de tu respuesta puedes anadir bloques ```nombre con un array JSON:',
    '- memoria: [{"kind":"leccion|hecho|procedimiento|decision","title","body","tags":[...]}] solo para lo que merezca recordarse (soluciones verificadas, decisiones, trampas). Nunca guardes secretos ni datos personales.',
    '- habilidades: ["tema", ...] los temas que has ejercitado.',
    peers.length
      ? `- mensaje: [{"to":"id","body","kind":"consulta|aviso","wait":true}] para preguntar o avisar a otro agente (consulta = te responde y continuas). Agentes: ${peers.map((p) => `${p.id} (${p.title})`).join('; ')}.`
      : '',
    canSpawn
      ? '- subagente: [{"name","role","skills":[...],"task":{"title","description","priority"}}] crea un subagente temporal para una tarea concreta (max. 2 por respuesta; si un agente existente ya sirve, delega en el).'
      : '',
    '',
  ].filter((l) => l !== '');
  return [
    ...expertLines,
    ...(project ? [`Proyecto: ${project.name}`, project.description, ''] : []),
    'Conectores disponibles en este proyecto (usa solo estos):',
    ...connectorLines,
    '',
    ...memoryLines(memories),
    ...auditLines,
    ...(notices.length
      ? ['Avisos de otros agentes:', ...notices.map((n) => `- de ${n.from_agent}: ${n.body.slice(0, 1000)}`), '']
      : []),
    `Ticket: ${ticket.title}`,
    `Prioridad: ${ticket.priority}`,
    '',
    'Descripcion:',
    ticket.description || '(sin descripcion)',
    '',
    'Comentarios hasta ahora:',
    history,
    '',
    'Trabaja este ticket desde tu rol. Entrega: diagnostico o plan, pasos concretos, riesgos y que debe aprobar una persona.',
    ...(reports.length
      ? [
          '',
          'Tienes un equipo a tu cargo. Si conviene repartir trabajo, anade al final un bloque ```delegar con un array JSON',
          'de objetos {"assignee_id","title","description","priority"} (priority: low, medium, high o urgent).',
          'Solo puedes delegar en estas personas (entre parentesis su cargo y habilidades con nivel 0-1): ' +
            reports.map((r) => `${r.id} (${r.title}${r.skills ? '; ' + r.skills : ''})`).join('; ') + '.',
        ]
      : []),
    '',
    ...protocol,
  ].join('\n');
}

const normUsage = (res, prompt) => {
  const r = typeof res === 'string' ? { text: res } : res;
  return {
    text: String(r.text ?? ''),
    input: r.input_tokens ?? Math.ceil(prompt.length / 4),
    output: r.output_tokens ?? Math.ceil(String(r.text ?? '').length / 4),
    cost: Number(r.cost_usd ?? 0),
  };
};

/**
 * Ejecuta un ticket con su agente asignado.
 * Elige modelo y esfuerzo, inyecta memoria relevante, y al terminar procesa el protocolo (delegar, mensajes,
 * subagentes, memoria, habilidades, mejoras). Deja el resultado como comentario y el ticket en "review"
 * (revision humana), "in_progress" si espera respuestas de otros agentes, o "blocked" si el agente falla.
 */
export async function runTicket(db, runtime, ticketId, opts = {}) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) throw new RunError('Ticket no encontrado', 404);
  if (!ticket.assignee_id) throw new RunError('El ticket no tiene agente asignado', 409);
  if (ticket.status === 'done') throw new RunError('El ticket ya esta cerrado', 409);
  assertCanRun(db, ticket); // proyecto sin auditoria inicial -> no se trabaja
  const audit = isAuditTicket(db, ticket);

  let agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(ticket.assignee_id);
  if (agent.retired_at) throw new RunError(`${agent.name} esta retirado: reasigna el ticket`, 409);
  // El prompt del experto se regenera en cada ejecucion para reflejar sus fuentes actuales.
  if (agent.kind === 'expert') agent = { ...agent, system_prompt: expertPrompt(agent) };
  const busy = db.prepare("SELECT 1 AS x FROM runs WHERE agent_id = ? AND status = 'running'").get(agent.id);
  if (busy) throw new RunError(`${agent.name} ya esta ejecutando otro ticket`, 409);

  const comments = db
    .prepare('SELECT author, body FROM (SELECT author, body, created_at FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at')
    .all(ticketId, MAX_HISTORY);
  const commentCount = Number(db.prepare('SELECT COUNT(*) AS n FROM ticket_comments WHERE ticket_id = ?').get(ticketId).n);
  const reports = db
    .prepare('SELECT id, title FROM agents WHERE manager_id = ? AND retired_at IS NULL')
    .all(agent.id)
    .map((r) => ({ ...r, skills: skillsLine(db, r.id) }));
  const project = ticket.project_id ? db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id) : null;
  const projectId = ticket.project_id ?? 'general';
  const connectors = availableConnectors(db, projectId);
  const peers = db.prepare('SELECT id, title FROM agents WHERE retired_at IS NULL AND id != ? ORDER BY created_at LIMIT 30').all(agent.id);
  const canSpawn = agent.kind !== 'sub' && (reports.length > 0 || agent.kind === 'expert');

  const query = `${ticket.title} ${ticket.description} ${comments.map((c) => c.body).join(' ').slice(0, 2000)}`;
  const memories = retrieve(db, { projectId, query });
  const skillsHit = matchSkills(db, agent.id, query);
  const skillLevel = skillsHit.length ? skillsHit.reduce((a, s) => a + s.level, 0) / skillsHit.length : null;

  let plan;
  try {
    plan = route(db, { agent, ticket, projectId, hasReports: reports.length > 0, commentCount, skillLevel, isAudit: audit });
  } catch (err) {
    if (!err.budget) throw err;
    logEvent(db, { actor: 'system', type: 'budget_blocked', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { agent: agent.id, reason: err.message }, dedupeMs: 3_600_000 });
    throw new RunError(err.message, 402);
  }

  const notices = takeNotices(db, agent.id);
  const prompt = buildPrompt({ ticket, comments, reports, project, connectors, agent, memories, notices, peers, canSpawn, auditLines: auditDigest(db, ticket) });
  const runId = randomUUID();
  db.prepare(
    `INSERT INTO runs (id, ticket_id, agent_id, status, started_at, model, effort, complexity, route_reason, skills)
     VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
  ).run(runId, ticketId, agent.id, Date.now(), plan.tier, plan.passEffort ? plan.effort : null, plan.complexity, plan.reason, JSON.stringify(skillsHit.map((s) => s.skill)));
  touch(db, runId, memories);
  db.prepare("UPDATE tickets SET status = 'in_progress', updated_at = ? WHERE id = ?").run(Date.now(), ticketId);

  let output;
  let usage = { input: 0, output: 0, cost: 0 };
  let ok = true;
  try {
    const res = await runtime(prompt, agent, {
      project,
      connectors,
      env: connectorEnv(connectors),
      tools: webTools(agent),
      model: plan.model,
      effort: plan.effort,
      passEffort: plan.passEffort,
      maxBudgetUsd: plan.maxBudgetUsd,
      permissionMode: audit ? 'plan' : undefined,
    });
    usage = normUsage(res, prompt);
    output = usage.text;
  } catch (err) {
    ok = false;
    output = `Error del agente: ${err.message}`;
  }

  // Protocolo: lo que el agente pide que ocurra a partir de su respuesta.
  const actor = `agent:${agent.id}`;
  const made = { subtickets: [], improvements: [], memories: [], messages: [], subagents: [], skills: [], findings: [], inventory: [] };
  if (ok) {
    made.subtickets = createSubtickets(db, ticket, agent, parseDelegation(output));
    for (const id of made.subtickets) logEvent(db, { actor, type: 'delegated', entity_type: 'ticket', entity_id: id, project_id: projectId, detail: { from: ticketId } });

    if (agent.kind === 'expert') {
      made.improvements = createImprovementsFromPlan(db, { ticket, agent, connectors, plan: parseImprovements(output) });
      for (const id of made.improvements) logEvent(db, { actor, type: 'improvement_requested', entity_type: 'improvement', entity_id: id, project_id: projectId });
    }
    for (const m of parseMemories(output).slice(0, 5)) {
      // Los agentes solo escriben en la memoria de su proyecto: pasar algo a global lo decide una persona.
      const r = createMemory(db, { ...m, scope: 'project', project_id: projectId, author: agent.id, confidence: 0.5 });
      if (r) {
        made.memories.push(r.id);
        logEvent(db, { actor, type: r.merged ? 'memory_reinforced' : 'memory_created', entity_type: 'memory', entity_id: r.id, project_id: projectId });
      }
    }
    if (isAuditKind(ticket.kind)) {
      const got = ingestAuditBlocks(db, { ticket, agent, output });
      made.findings = got.findings;
      made.inventory = got.inventory;
      for (const id of got.findings) logEvent(db, { actor, type: 'finding_created', entity_type: 'finding', entity_id: id, project_id: projectId });
      saveReport(db, ticket, stripBlocks(output));
    }
    made.skills = learnSkills(db, agent.id, parseSkillsUsed(output));
    const used = parseSkillsUsed(output);
    if (used.length) {
      const merged = new Set([...skillsHit.map((s) => s.skill), ...used.map((u) => u.toLowerCase())]);
      db.prepare('UPDATE runs SET skills = ? WHERE id = ?').run(JSON.stringify([...merged]), runId);
    }
    made.messages = sendMessages(db, { ticket, agent, plan: parseMessages(output) });
    for (const m of made.messages) logEvent(db, { actor, type: m.kind === 'consulta' ? 'consulta_sent' : 'aviso_sent', entity_type: 'message', entity_id: m.id, project_id: projectId, detail: { to: m.to } });
    if (canSpawn) {
      made.subagents = createSubagents(db, { ticket, agent, plan: parseSubagents(output) });
      for (const s of made.subagents) logEvent(db, { actor, type: 'subagent_created', entity_type: 'agent', entity_id: s.agent_id, project_id: projectId, detail: { ticket: s.ticket_id } });
    }
  }

  const now = Date.now();
  db.prepare('UPDATE runs SET status = ?, output = ?, finished_at = ?, input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?').run(
    ok ? 'succeeded' : 'failed', output, now, usage.input, usage.output, usage.cost, runId,
  );
  const comment = ok ? stripBlocks(output) || '(sin salida)' : output;
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, agent.id, comment, now);
  const notes = [];
  if (made.subtickets.length) notes.push(`Delegados ${made.subtickets.length} subtickets.`);
  if (made.improvements.length) notes.push(`Registradas ${made.improvements.length} solicitudes de mejora para las herramientas.`);
  if (made.messages.length) notes.push(`Mensajes enviados: ${made.messages.map((m) => `${m.kind} a ${m.to}`).join(', ')}.`);
  if (made.subagents.length) notes.push(`Subagentes creados: ${made.subagents.map((s) => s.agent_id).join(', ')}.`);
  if (made.memories.length) notes.push(`Memoria actualizada (${made.memories.length}).`);
  if (made.findings.length || made.inventory.length) notes.push(`Auditoria: ${made.findings.length} hallazgos/lagunas y ${made.inventory.length} elementos de inventario registrados.`);
  if (notes.length) {
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, agent.id, notes.join(' '), now);
  }
  const waiting = made.messages.some((m) => m.kind === 'consulta' && m.wait);
  db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(ok ? (waiting ? 'in_progress' : 'review') : 'blocked', now, ticketId);
  logEvent(db, {
    actor, type: ok ? 'run_succeeded' : 'run_failed', entity_type: 'ticket', entity_id: ticketId, project_id: projectId,
    detail: { run: runId, model: plan.tier, effort: plan.effort, cost_usd: usage.cost },
  });

  // Si este ticket era una consulta de otro agente, su respuesta vuelve al ticket origen.
  const resolved = resolveConsulta(db, ticketId, ok, output);
  if (resolved) logEvent(db, { actor, type: ok ? 'consulta_answered' : 'consulta_failed', entity_type: 'ticket', entity_id: resolved.parentId, project_id: projectId });

  if (made.improvements.length) {
    await Promise.allSettled(made.improvements.map((id) => deliverImprovement(db, id, { fetchImpl: opts.fetch })));
  }
  return {
    runId,
    status: ok ? 'succeeded' : 'failed',
    output,
    subtickets: made.subtickets,
    improvements: made.improvements,
    memories: made.memories,
    messages: made.messages,
    subagents: made.subagents,
    findings: made.findings,
    inventory: made.inventory,
    route: { model: plan.tier, effort: plan.effort, complexity: plan.complexity, reason: plan.reason },
    usage: { input_tokens: usage.input, output_tokens: usage.output, cost_usd: usage.cost },
  };
}

/** Mantenimiento sin modelo: decaimiento de memoria y retirada de subagentes inactivos. */
export function runMaintenance(db, now = Date.now()) {
  const memory = maintainMemory(db, now);
  const retired = expireIdleSubagents(db, now);
  if (memory.decayed || retired.length) {
    logEvent(db, { actor: 'system', type: 'maintenance', detail: { ...memory, retired_subagents: retired.length } });
  }
  return { ...memory, retired_subagents: retired.length };
}

/**
 * Latido: cada intervalo toma los tickets en "todo" con agente asignado y los ejecuta
 * (como mucho uno por agente y vuelta). Cada 6 horas hace el mantenimiento. Se activa con TEAMIT_AUTORUN=1.
 */
export function startHeartbeat(db, runtime, intervalMs = 30_000) {
  let lastMaintenance = 0;
  const tick = async () => {
    if (Date.now() - lastMaintenance > 6 * 3_600_000) {
      lastMaintenance = Date.now();
      try { runMaintenance(db); } catch { /* el mantenimiento nunca debe parar el latido */ }
    }
    const rows = db
      .prepare(
        `SELECT t.id, t.assignee_id FROM tickets t
         WHERE t.status = 'todo' AND t.assignee_id IS NOT NULL
         ORDER BY t.created_at`,
      )
      .all();
    const seen = new Set();
    const batch = rows.filter((r) => !seen.has(r.assignee_id) && seen.add(r.assignee_id));
    await Promise.all(batch.map((r) => runTicket(db, runtime, r.id).catch(() => {})));
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export { parseBlock };
