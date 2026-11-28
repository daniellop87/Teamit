import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

const execFileAsync = promisify(execFile);

/** Runtime de pruebas: no llama a ningun modelo ni gasta tokens. */
export async function mockRuntime(prompt, agent) {
  const dim = prompt.match(/\[\[DIMENSION:(\w+)\]\]/);
  if (dim) {
    const out = {
      score: 85,
      summary: `[mock] ${agent.name} ha revisado la dimension ${dim[1]}.`,
      findings: [
        {
          severity: 'low',
          title: `Revision simulada (${dim[1]})`,
          detail: 'Respuesta de ejemplo del runtime mock; no es una evaluacion real.',
          recommendation: 'Configura TEAMIT_RUNTIME=claude para obtener una evaluacion real.',
        },
      ],
    };
    if (dim[1] === 'cost') {
      out.cost = {
        monthly_low: 100,
        monthly_high: 300,
        currency: 'EUR',
        confidence: 'low',
        assumptions: ['Estimacion simulada'],
        drivers: ['Computo'],
        savings: [],
      };
    }
    return JSON.stringify(out);
  }
  if (prompt.startsWith('[[SUMMARY]]')) return '[mock] Resumen ejecutivo simulado de la evaluacion.';
  return `[mock] ${agent.name} ha revisado el ticket. Configura TEAMIT_RUNTIME=claude para usar agentes reales.`;
}

/**
 * Runtime real: Claude Code en modo no interactivo.
 * Por defecto va en modo "plan" (solo lee y propone, no modifica nada).
 * Se puede cambiar con TEAMIT_PERMISSION_MODE, bajo tu responsabilidad.
 */
export async function claudeRuntime(prompt, agent) {
  const mode = process.env.TEAMIT_PERMISSION_MODE ?? 'plan';
  const { stdout } = await execFileAsync(
    process.env.TEAMIT_CLAUDE_BIN ?? 'claude',
    ['-p', prompt, '--append-system-prompt', agent.system_prompt, '--permission-mode', mode],
    { timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024, cwd: process.env.TEAMIT_WORKDIR ?? process.cwd() },
  );
  return stdout.trim();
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

function buildPrompt(ticket, comments) {
  const history = comments.length
    ? comments.map((c) => `- ${c.author}: ${c.body}`).join('\n')
    : '(sin comentarios)';
  return [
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
  ].join('\n');
}

/**
 * Ejecuta un ticket con su agente asignado.
 * Deja el resultado como comentario y el ticket en "review" (revision humana),
 * o en "blocked" si el agente falla.
 */
export async function runTicket(db, runtime, ticketId) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) throw new RunError('Ticket no encontrado', 404);
  if (!ticket.assignee_id) throw new RunError('El ticket no tiene agente asignado', 409);
  if (ticket.status === 'done') throw new RunError('El ticket ya esta cerrado', 409);

  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(ticket.assignee_id);
  const busy = db
    .prepare("SELECT 1 AS x FROM runs WHERE agent_id = ? AND status = 'running'")
    .get(agent.id);
  if (busy) throw new RunError(`${agent.name} ya esta ejecutando otro ticket`, 409);

  const comments = db
    .prepare('SELECT author, body FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at')
    .all(ticketId);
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
    output = await runtime(buildPrompt(ticket, comments), agent);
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
  return { runId, status: ok ? 'succeeded' : 'failed', output };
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
