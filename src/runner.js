import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { availableConnectors, connectorEnv } from './connectors.js';
import { expertPrompt, webTools } from './experts.js';
import { createImprovementsFromPlan, deliverImprovement, parseImprovements } from './improvements.js';

const execFileAsync = promisify(execFile);

/** Runtime de pruebas: no llama a ningun modelo ni gasta tokens. */
export async function mockRuntime(_prompt, agent, _ctx) {
  return `[mock] ${agent.name} ha revisado el ticket. Configura TEAMIT_RUNTIME=claude para usar agentes reales.`;
}

/**
 * Runtime real: Claude Code en modo no interactivo.
 * Por defecto va en modo "plan" (solo lee y propone, no modifica nada).
 * Se puede cambiar con TEAMIT_PERMISSION_MODE, bajo tu responsabilidad.
 */
export async function claudeRuntime(prompt, agent, ctx = {}) {
  const mode = process.env.TEAMIT_PERMISSION_MODE ?? 'plan';
  const { stdout } = await execFileAsync(
    process.env.TEAMIT_CLAUDE_BIN ?? 'claude',
    [
      '-p', prompt, '--append-system-prompt', agent.system_prompt, '--permission-mode', mode,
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
  return stdout.trim();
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

/**
 * Extrae el plan de delegacion de la salida de un agente: un bloque ```delegar con un array JSON
 * de {assignee_id, title, description, priority}. Devuelve [] si no hay bloque o no es valido.
 */
export function parseDelegation(output) {
  const m = /```delegar\s*\n([\s\S]*?)```/i.exec(output ?? '');
  if (!m) return [];
  try {
    const list = JSON.parse(m[1]);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function ticketDepth(db, ticket) {
  let depth = 0;
  for (let t = ticket; t.parent_id; depth++) {
    t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.parent_id);
  }
  return depth;
}

/**
 * Crea subtickets a partir del plan de un agente. Solo se acepta delegar en reportes directos del
 * agente, con titulo valido, hasta MAX_SUBTICKETS y MAX_DEPTH niveles. Devuelve los ids creados.
 */
export function createSubtickets(db, ticket, agent, plan) {
  if (ticketDepth(db, ticket) >= MAX_DEPTH) return [];
  const reports = new Set(
    db.prepare('SELECT id FROM agents WHERE manager_id = ?').all(agent.id).map((r) => r.id),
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

function buildPrompt(ticket, comments, reports = [], project = null, connectors = [], agent = {}) {
  const history = comments.length
    ? comments.map((c) => `- ${c.author}: ${c.body}`).join('\n')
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
  return [
    ...expertLines,
    ...(project ? [`Proyecto: ${project.name}`, project.description, ''] : []),
    'Conectores disponibles en este proyecto (usa solo estos):',
    ...connectorLines,
    '',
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
          'Solo puedes delegar en estas personas: ' + reports.map((r) => `${r.id} (${r.title})`).join('; ') + '.',
        ]
      : []),
  ].join('\n');
}

/**
 * Ejecuta un ticket con su agente asignado.
 * Deja el resultado como comentario y el ticket en "review" (revision humana),
 * o en "blocked" si el agente falla.
 */
export async function runTicket(db, runtime, ticketId, opts = {}) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) throw new RunError('Ticket no encontrado', 404);
  if (!ticket.assignee_id) throw new RunError('El ticket no tiene agente asignado', 409);
  if (ticket.status === 'done') throw new RunError('El ticket ya esta cerrado', 409);

  let agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(ticket.assignee_id);
  // El prompt del experto se regenera en cada ejecucion para reflejar sus fuentes actuales.
  if (agent.kind === 'expert') agent = { ...agent, system_prompt: expertPrompt(agent) };
  const busy = db
    .prepare("SELECT 1 AS x FROM runs WHERE agent_id = ? AND status = 'running'")
    .get(agent.id);
  if (busy) throw new RunError(`${agent.name} ya esta ejecutando otro ticket`, 409);

  const comments = db
    .prepare('SELECT author, body FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at')
    .all(ticketId);
  const reports = db.prepare('SELECT id, title FROM agents WHERE manager_id = ?').all(agent.id);
  const project = ticket.project_id
    ? db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id)
    : null;
  const connectors = availableConnectors(db, ticket.project_id ?? 'general');
  const runId = randomUUID();
  db.prepare(
    "INSERT INTO runs (id, ticket_id, agent_id, status, started_at) VALUES (?, ?, ?, 'running', ?)",
  ).run(runId, ticketId, agent.id, Date.now());
  db.prepare("UPDATE tickets SET status = 'in_progress', updated_at = ? WHERE id = ?").run(
    Date.now(),
    ticketId,
  );

  let output;
  let ok = true;
  try {
    output = await runtime(buildPrompt(ticket, comments, reports, project, connectors, agent), agent, {
      project,
      tools: webTools(agent),
      connectors,
      env: connectorEnv(connectors),
    });
  } catch (err) {
    ok = false;
    output = `Error del agente: ${err.message}`;
  }

  const now = Date.now();
  db.prepare('UPDATE runs SET status = ?, output = ?, finished_at = ? WHERE id = ?').run(
    ok ? 'succeeded' : 'failed',
    output,
    now,
    runId,
  );
  db.prepare(
    'INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(randomUUID(), ticketId, agent.id, output || '(sin salida)', now);
  db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(
    ok ? 'review' : 'blocked',
    now,
    ticketId,
  );
  const subtickets = ok ? createSubtickets(db, ticket, agent, parseDelegation(output)) : [];
  if (subtickets.length) {
    db.prepare(
      'INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(randomUUID(), ticketId, agent.id, `Delegados ${subtickets.length} subtickets.`, Date.now());
  }
  let improvements = [];
  if (ok && agent.kind === 'expert') {
    improvements = createImprovementsFromPlan(db, { ticket, agent, connectors, plan: parseImprovements(output) });
    if (improvements.length) {
      db.prepare(
        'INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(randomUUID(), ticketId, agent.id, `Registradas ${improvements.length} solicitudes de mejora para las herramientas.`, Date.now());
      await Promise.allSettled(improvements.map((id) => deliverImprovement(db, id, { fetchImpl: opts.fetch })));
    }
  }
  return { runId, status: ok ? 'succeeded' : 'failed', output, subtickets, improvements };
}

/**
 * Latido: cada intervalo toma los tickets en "todo" con agente asignado y los ejecuta
 * (como mucho uno por agente y vuelta). Se activa con TEAMIT_AUTORUN=1.
 */
export function startHeartbeat(db, runtime, intervalMs = 30_000) {
  const tick = async () => {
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
