import { mkdirSync } from 'node:fs';
import { abortError, projectWorkdir } from './runner.js';
import { budgetStatus, fixedModelOf } from './router.js';
import { callOptions, getSettings, restrictMcp } from './agent_settings.js';
import { AuthPausedError, aiPaused } from './claude_auth.js';

/** Carpeta (vacía) desde la que trabajan los agentes que solo conversan o evalúan: no ven el repositorio ni los datos del servidor. */
export const AGENT_SANDBOX_DIR = '.teamit-review';

/**
 * Llama a un agente que solo piensa y responde (sin herramientas, siempre en modo de solo lectura),
 * respetando el presupuesto del agente, del proyecto y el global.
 * Acepta runtimes que devuelven texto o { text, input_tokens, output_tokens, cost_usd }.
 * `record` recibe el gasto de la llamada para que quien la hace lo guarde donde corresponda.
 * `onStream` recibe la respuesta a trozos según se escribe (ver claudeStreamReader) y `signal` la para.
 * `settings`: los ajustes de «Cerebro» que valen para esta llamada (por defecto, los del agente; null = ninguno). Quien
 * llama con un `model` concreto manda sobre el modelo de los ajustes; el tope de los ajustes solo puede bajar `maxUsd`.
 * `interactive`: lo pide una persona ahora (el chat). Solo eso se intenta mientras la sesión de Claude esté caducada.
 */
export async function callAgent({ db, runtime, agent, projectId = null, text, runId, maxUsd = 1, model = null, record = null, env = process.env, mcp = null, onStream = null, signal = null, settings, interactive = false }) {
  if (signal?.aborted) throw abortError(signal);
  // Sesión de Claude caducada: lo que no pide una persona en ese momento (vigilancias, composiciones, resúmenes…) no arranca.
  if (!interactive && aiPaused()) throw new AuthPausedError();
  const budget = budgetStatus(db, agent, projectId, env);
  if (budget.limited && budget.remaining <= 0) throw new Error(`Presupuesto agotado (${budget.scope})`);
  mkdirSync(projectWorkdir({ workdir: AGENT_SANDBOX_DIR }), { recursive: true });
  const startedAt = Date.now();
  const s = settings === undefined ? (agent?.id ? getSettings(db, agent.id) : null) : settings;
  const opt = callOptions(s, { model: fixedModelOf(agent, env)?.model || null, maxUsd, env });
  const chosen = model || opt.model || null;
  maxUsd = opt.maxUsd;
  mcp = restrictMcp(mcp, s);
  const out = await runtime(text, agent, {
    permissionMode: 'plan',
    tools: [],
    project: { workdir: AGENT_SANDBOX_DIR },
    runId,
    maxBudgetUsd: budget.limited ? Math.min(maxUsd, budget.remaining) : maxUsd,
    // El modelo que se haya fijado en el agente también vale cuando conversa o evalúa (no solo en los tickets).
    // El del agente o, si no tiene, el modelo por defecto de la instalación (quien llama puede imponer otro, p. ej. el del chat).
    ...(chosen ? { model: chosen } : {}),
    // Esfuerzo fijado en «Cerebro» (solo donde el runtime lo admite: sonnet y opus).
    ...(opt.effort && !/haiku/i.test(String(chosen ?? '')) ? { effort: opt.effort, passEffort: true } : {}),
    // Solo piensa y responde: ninguna herramienta de ficheros ni de sistema (cargarlas gasta decenas de miles de tokens por
    // llamada). Con conectores, además, las herramientas de los conectores permitidas.
    builtinTools: 'none',
    ...(mcp ? { mcp } : {}),
    ...(onStream ? { onStream } : {}),
    ...(signal ? { signal } : {}),
    ...(interactive ? { interactive: true } : {}),
  });
  const result = typeof out === 'string' ? { text: out } : (out ?? {});
  record?.({
    input_tokens: Math.round(Number(result.input_tokens ?? 0)),
    output_tokens: Math.round(Number(result.output_tokens ?? 0)),
    cost_usd: Number(result.cost_usd ?? 0),
    started_at: startedAt,
    tool_calls: Array.isArray(result.tool_calls) ? result.tool_calls : [],
    // Lo que ocupó el contexto en la última petición al modelo (si el runtime lo dice): para el medidor del chat.
    context: result.context && typeof result.context === 'object' ? result.context : null,
  });
  return String(result.text ?? '');
}
