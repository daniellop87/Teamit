import { execFile, spawn, spawnSync } from 'node:child_process';
import { getPrompt, promptLines, promptScope } from './prompts.js';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { availableConnectors, connectorEnv } from './connectors.js';
import { expertPrompt, webTools } from './experts.js';
import { createImprovementsFromPlan, deliverImprovement } from './improvements.js';
import { actionMode, consumeApproval, findUsableApproval, needsApproval, requestApproval } from './approvals.js';
import { assertCanRun, auditDigest, ingestAuditBlocks, isAuditKind, isAuditTicket, saveReport } from './audit.js';
import { logEvent } from './events.js';
import { afterRun as workAfterRun, workOfTicket, workGoalOf } from './work.js';
import { restrictMcpToWork, restrictProposableToWork } from './work_connectors.js';
import { workPromptLines } from './work_cockpit.js';
import { feedbackPromptLines } from './agent_feedback.js';
import { aiPaused, classifyAuthError } from './claude_auth.js';
import { noteToolHealth } from './mcp/registry.js';
import { createMemory, maintainMemory, memoryLines, retrieve, touch } from './memory.js';
import { peopleContextLines } from './people.js';
import { agentReminders, ticketOwner } from './reminders.js';
import { learnToolUse, toolMemoryLines, workRules } from './toolmemory.js';
import { panelPromptLines, stripPanel } from './panel.js';
import { pickConnectors, rankConnectors, toolBudget, toolSearchEnv, toolSearchOn } from './toolbudget.js';
import { HUMAN, chainPromptLines, resolveConsulta, sendMessages, takeNotices, ticketDepth } from './messaging.js';
import { checkAccessAsk, isAccessAsk, toolsFirstLines } from './tools_first.js';
import { afterStepRun, flowPromptLines, ingestFlowBlocks } from './work_flow.js';
import { deliveryPromptLines, ingestDeliveryBlocks, isDeliveryStep } from './work_pipeline.js';
import { rollupParents } from './rollup.js';
import {
  parseBlock, parseDelegation, parseImprovements, parseMemories, parseMessages, parseSkillsUsed, parseSubagents,
} from './protocol.js';
import { budgetStatus, route } from './router.js';
import { learnSkills, matchSkills, skillsLine } from './skills.js';
import { createSubagents, expireIdleSubagents } from './subagents.js';
import { brokerEndpoint, createBroker, writeTvmShim } from './vm-broker.js';
import { hypothesisMethod } from './lab.js';
import { hasOnDemand, withSkillDocs } from './skill_docs.js';
import { designHubLines, hubConnected, isDesignRequest } from './design_hub.js';
import { infraLines } from './infra_sources.js';
import { ingestToolRequests } from './hub_requests.js';
import { skillVersionsUsed, skillsForRun, withSkills } from './skill_tool.js';
import { applyToPlan, getSettings, restrictMcp } from './agent_settings.js';
import { captureRun, pruneCaptures, versionTag } from './cerebro_versions.js';
import { agentEnv, egressAllowList, loadSandboxConfig, prependPath, runInSandbox, sandboxPreflight } from './sandbox.js';
import { RunError } from './errors.js';
import { nativeMcp, nativePromptLines } from './mcp/native.js';
import { browserForRun, finishRun as finishBrowser, withBrowser } from './browser/index.js';
import { applyAction as applyChange, proposableCatalog, proposalPromptLines, recordProposals } from './connector_actions.js';
import { AUTONOMY_ACCESS, AUTONOMY_USER, autoApproves, autoAppliesChanges, autonomyOf } from './autonomy.js';
import { approve as approvePlan, reject as rejectPlan } from './approvals.js';
import { decide as decidePermission, noteUse as noteRuleUse } from './permissions.js';
import { DENIED_TEXT, changeRequest, enforceChanges, planRequest, secretRequest, tellDenied } from './permission_requests.js';
import { claudeCommand } from './claudebin.js';
import { mockPendienteReply } from './pendientes_mock.js';
import {
  billingMode, holdMessage, noteApiKeySource, noteLimitReached, noteLoggedOut, noteRateLimit, noteSessionWorks, subscriptionHold,
} from './billing.js';

export { parseDelegation };

const execFileAsync = promisify(execFile);

// Ejecuciones vivas en ESTE proceso: sirven para cancelarlas y para distinguir una ejecucion en curso de una huerfana.
const activeRuns = new Set();
const controllers = new Map(); // runId -> { controller, ticketId }
// Procesos de Claude Code en marcha (tickets, chat, vigilancias, evaluaciones): al apagar no puede quedar ninguno
// trabajando por su cuenta (en Windows, un hijo no muere con su padre) y gastando el uso del plan.
const liveClaude = new Set();
const runTimeoutMs = () => Number(process.env.TEAMIT_RUN_TIMEOUT_MIN ?? 10) * 60_000;

/**
 * Respuesta de demostración del IT Manager (modo mock): enseña el flujo completo del chat sin gastar nada.
 * Según lo que escriba la persona, pregunta, propone un plan de tickets o propone evaluar un diseño.
 */
function mockChatReply(prompt) {
  const last = [...prompt.matchAll(/Persona \(último mensaje, respóndelo\): ([\s\S]*?)\n<\/chat_/g)].pop();
  const text = (last ? last[1] : '').toLowerCase();
  const demo = '**Modo demostración:** esta respuesta es un ejemplo. Para que el IT Manager razone de verdad, arranca Teamit con agentes reales.\n\n';
  const acciones = (list) => '\n\n```acciones\n' + JSON.stringify(list) + '\n```';
  if (/dise[ñn]|arquitectura|evalu/.test(text)) {
    const content = 'Servidor de ficheros para 30 personas. Un servidor Windows Server 2022 con almacenamiento RAID 1, acceso por VPN con MFA y cifrado TLS. Copias de seguridad 3-2-1 con pruebas de restauración mensuales, RTO 4 horas y RPO 1 hora. Monitorización con alertas por correo. Presupuesto aproximado de 150 euros al mes.';
    return demo + '## Borrador de diseño\n\n- **Objetivo:** compartir ficheros de forma segura entre 30 personas.\n- **Componentes:** servidor de ficheros, VPN con MFA, copias 3-2-1.\n- **Riesgos:** punto único de fallo en el servidor.\n\n¿Quieres que los cinco especialistas lo revisen?'
      + acciones([{ type: 'start_review', title: 'Servidor de ficheros', content, budget_monthly: 150 }]);
  }
  if (/proyecto|planific|plan\b|migr|mont|implant|despleg/.test(text)) {
    return demo + '## Plan de trabajo\n\n1. **Análisis:** inventario y requisitos.\n2. **Seguridad:** identidad, cifrado y accesos.\n3. **Continuidad:** copias y plan de recuperación.\n\nTe propongo crear estas tareas para el equipo.'
      + acciones([{ type: 'create_tickets', title: 'Plan de trabajo (demostración)', tickets: [
        { title: 'Inventariar sistemas y requisitos', description: 'Listar servidores, usuarios y aplicaciones actuales.', assignee_id: 'sysadmin', priority: 'medium' },
        { title: 'Revisar identidad y accesos', description: 'MFA, cuentas privilegiadas y permisos.', assignee_id: 'seguridad', priority: 'high' },
        { title: 'Definir copias de seguridad y recuperación', description: 'Regla 3-2-1, RTO y RPO.', assignee_id: 'backups-monitor', priority: 'medium' },
      ] }]);
  }
  return demo + 'Para ayudarte necesito saber:\n\n1. ¿Qué quieres conseguir exactamente?\n2. ¿Cuántas personas lo van a usar?\n3. ¿Tienes un presupuesto o una fecha límite?\n\nPuedes probar a escribir «quiero planificar un proyecto» o «quiero diseñar una solución».';
}

/** Error de una llamada parada a propósito (botón «Parar», apagado…). */
export const abortError = (signal) => Object.assign(new Error(String(signal?.reason ?? 'Parada')), { name: 'AbortError', code: 'ABORT_ERR' });

/**
 * La respuesta de demostración, a trozos (unos 40, con TEAMIT_MOCK_STREAM_MS de pausa entre uno y otro; 20 ms por defecto)
 * y respetando ctx.signal, para que el modo demostración enseñe la respuesta en directo y el botón «Parar».
 */
async function mockStream(text, ctx) {
  const delay = Math.max(0, Number(process.env.TEAMIT_MOCK_STREAM_MS ?? 20));
  const size = Math.max(4, Math.ceil(text.length / 40));
  ctx.onStream({ type: 'reset' });
  for (let i = 0; i < text.length; i += size) {
    if (ctx.signal?.aborted) throw abortError(ctx.signal);
    ctx.onStream({ type: 'text', text: text.slice(i, i + size) });
    if (delay) await new Promise((r) => setTimeout(r, delay));
  }
  if (ctx.signal?.aborted) throw abortError(ctx.signal);
  return text;
}

/**
 * Para un proceso y todo lo que haya arrancado (los conectores de Claude Code son procesos hijos suyos). En Windows un
 * hijo no muere con su padre: hace falta `taskkill /T`. En el resto basta con la señal al proceso.
 */
export function killTree(child, { platform = process.platform } = {}) {
  if (!child?.pid || child.exitCode !== null) return;
  if (platform === 'win32') {
    const direct = () => { if (child.exitCode === null) { try { child.kill(); } catch { /* ya había terminado */ } } };
    try {
      const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      k.on('error', direct);
      // Si taskkill no pudo (o tarda mucho con el equipo cargado), al menos se cierra el proceso principal.
      k.on('close', (code) => { if (code !== 0) direct(); });
      setTimeout(direct, 5000).unref();
    } catch { direct(); }
    return;
  }
  // Fuera de Windows no hay taskkill /T: se buscan los descendientes con ps y se cierran todos (los hijos primero).
  for (const pid of [...descendants(child.pid), child.pid]) { try { process.kill(pid, 'SIGTERM'); } catch { /* ya había terminado */ } }
}

/** Los pids que cuelgan de `root` (hijos, nietos…), según `ps`. Si ps no está, ninguno. */
export function descendants(root, { run = spawnSync } = {}) {
  const r = run('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0 || typeof r.stdout !== 'string') return [];
  const kids = new Map();
  for (const line of r.stdout.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || !Number.isInteger(ppid)) continue;
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const out = [];
  const walk = (p) => { for (const k of kids.get(p) ?? []) { if (!out.includes(k)) { walk(k); out.push(k); } } };
  walk(Number(root));
  return out;
}

/**
 * Lee la salida de `claude -p --output-format stream-json --include-partial-messages` según llega y la reduce a lo que le
 * sirve a quien enseña la respuesta en directo: { type: 'reset' } (empieza otro mensaje del agente: lo anterior no será la
 * respuesta), { type: 'text', text } (un trozo más), { type: 'tool', … } (usa una herramienta de un conector) y
 * { type: 'tool_result', id, is_error }. Devuelve la función que recibe cada trozo de stdout.
 */
export function claudeStreamReader(onStream, mcp = null) {
  let rest = '';
  let current = null; // mensaje del agente que se está escribiendo
  const withDeltas = new Set(); // mensajes que ya llegaron a trozos (su mensaje completo no se repite)
  const emit = (e) => { try { onStream(e); } catch { /* quien escucha nunca rompe la llamada */ } };
  const begin = (id) => { if (id && id === current) return; current = id ?? null; emit({ type: 'reset' }); };
  const line = (raw) => {
    if (!raw.startsWith('{')) return;
    let d;
    try { d = JSON.parse(raw); } catch { return; }
    if (d.type === 'stream_event') {
      const ev = d.event ?? {};
      if (ev.type === 'message_start') begin(ev.message?.id ?? `m${Math.random()}`);
      else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
        if (current) withDeltas.add(current);
        emit({ type: 'text', text: ev.delta.text });
      }
      return;
    }
    const content = Array.isArray(d.message?.content) ? d.message.content : [];
    if (d.type === 'assistant') {
      const id = d.message?.id ?? null;
      const text = content.filter((c) => c?.type === 'text').map((c) => c.text).join('');
      // Sin trozos (Claude Code antiguo o sin --include-partial-messages): el mensaje entero de una vez.
      if (text && !(id && withDeltas.has(id))) { begin(id ?? `m${Math.random()}`); emit({ type: 'text', text }); }
      for (const c of content) {
        if (c?.type !== 'tool_use' || typeof c.name !== 'string') continue;
        const known = mcp?.index?.get(c.name);
        const isMcp = c.name.startsWith('mcp__');
        emit({
          type: 'tool', id: c.id, name: c.name, write: !!known?.write,
          connector_id: known?.connector_id ?? '', connector_name: known?.connector_name ?? (isMcp ? c.name.split('__')[1] ?? '' : c.name),
          tool: known?.tool ?? (isMcp ? c.name.split('__').slice(2).join('__') : c.name), arguments: c.input ?? {},
        });
      }
    } else if (d.type === 'user') {
      for (const c of content) {
        if (c?.type !== 'tool_result') continue;
        const text = Array.isArray(c.content) ? c.content.map((x) => (x?.type === 'text' ? x.text : '')).join('\n') : String(c.content ?? '');
        emit({ type: 'tool_result', id: c.tool_use_id, is_error: !!c.is_error, preview: text.slice(0, 500) });
      }
    }
  };
  return (chunk) => {
    rest += String(chunk);
    const parts = rest.split('\n');
    rest = parts.pop();
    for (const p of parts) line(p.trim());
  };
}

/**
 * Cuánto contexto ocupó la última petición al modelo de una llamada a Claude Code (lo que el modelo tenía delante al
 * responder): entrada + caché de la última respuesta, la ventana del modelo y cuántas herramientas había cargadas.
 * null si la salida no lo dice (otro runtime, salida antigua…).
 */
export function contextUsage(stdout) {
  let last = null, window = 0, model = '', tools = null, mcpTools = null;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.startsWith('{')) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type === 'system' && d.subtype === 'init' && Array.isArray(d.tools)) {
      tools = d.tools.length;
      mcpTools = d.tools.filter((t) => String(t).startsWith('mcp__')).length;
      model = String(d.model ?? model);
    } else if (d.type === 'assistant' && d.message?.usage) last = d.message.usage;
    else if (d.type === 'result') {
      for (const [name, m] of Object.entries(d.modelUsage ?? {})) {
        if (Number(m?.contextWindow) > window) { window = Number(m.contextWindow); model ||= name; }
      }
    }
  }
  if (!last) return null;
  const input = Number(last.input_tokens ?? 0), cacheRead = Number(last.cache_read_input_tokens ?? 0), cacheWrite = Number(last.cache_creation_input_tokens ?? 0);
  return { tokens: input + cacheRead + cacheWrite, input_tokens: input, cache_read: cacheRead, cache_write: cacheWrite, window: window || null, model: model || null, tools, mcp_tools: mcpTools };
}

/** Runtime de pruebas: no llama a ningun modelo ni gasta tokens. */
export async function mockRuntime(prompt, agent, _ctx) {
  // Chat con quien escucha (onStream): la respuesta de demostración llega a trozos, como la de verdad, y se puede parar.
  if (String(prompt).startsWith('[[CHAT]]') && _ctx?.onStream) return mockStream(mockChatReply(String(prompt)), _ctx);
  // Evaluacion de disenos: devuelve el JSON que espera cada dimension (y un resumen de texto para el IT Manager).
  const dim = String(prompt).match(/^\[\[DIMENSION:(\w+)\]\]/);
  if (dim) {
    const out = {
      score: 85,
      summary: `[mock] ${agent.name} ha revisado la dimension ${dim[1]}.`,
      findings: [{
        severity: 'low',
        title: `Revision simulada (${dim[1]})`,
        detail: 'Respuesta de ejemplo del runtime mock; no es una evaluacion real.',
        recommendation: 'Configura TEAMIT_RUNTIME=claude para obtener una evaluacion real.',
      }],
    };
    if (dim[1] === 'cost') {
      out.cost = { monthly_low: 100, monthly_high: 300, currency: 'EUR', confidence: 'low', assumptions: ['Estimacion simulada'], drivers: ['Computo'], savings: [] };
    }
    return JSON.stringify(out);
  }
  if (String(prompt).startsWith('[[SUMMARY]]')) return '[mock] Resumen ejecutivo simulado de la evaluacion.';
  // Juez de un ensayo de «Cerebro»: un veredicto de ejemplo.
  // «Te esperan en Gestión»: la primera opción válida, sin pensar (lo dice).
  if (String(prompt).startsWith('[[PENDIENTE]]')) return mockPendienteReply(String(prompt));
  if (String(prompt).startsWith('[[JUEZ]]')) return '```veredicto\n{"mejor": "igual", "por_que": "[mock] Veredicto de demostración: sin un modelo real no se compara nada."}\n```';
  // Resumen de una conversación del chat (/compact): en demostración, el principio de lo que pidió la persona.
  if (String(prompt).startsWith('[[COMPACT]]')) {
    const asked = [...String(prompt).matchAll(/^Persona: (.{0,140})/gm)].map((m) => `- La persona pidió: ${m[1]}`);
    return ['Resumen (demostración):', ...asked.slice(-12)].join('\n');
  }
  if (String(prompt).startsWith('[[CHAT]]')) return mockChatReply(String(prompt));
  if (String(prompt).startsWith('[[WATCH]]') && /calendario/i.test(String(prompt).split('\n').slice(0, 8).join(' '))) {
    return 'Revisión de ejemplo: 1 reunión.\n\n```avisos\n' + JSON.stringify([{
      source_key: 'demo-reunion-1', severity: 'normal', title: '[Ejemplo] Seguimiento mensual con el cliente', starts_at: new Date(Date.now() + 12 * 60_000).toISOString(),
      who: 'Inés Fernández · DAKS', ask: 'Llevar decidido cuándo se migra la carpeta compartida', action: 'Repasar las 2 incidencias abiertas antes de entrar', source: 'calendario',
      summary: 'Tarjeta de demostración: con agentes reales verías tu próxima reunión, quién asiste y lo que tenéis abierto con ellos.',
      research: 'Con agentes reales, el IT Manager habría mirado el calendario, el correo y los tickets del cliente.',
      proposal: '1. Repasar las incidencias abiertas.\n2. Llevar la fecha de la migración.', tickets: [],
    }]) + '\n```';
  }
  if (String(prompt).startsWith('[[WATCH]]')) {
    return 'Revisión de ejemplo: 1 aviso.\n\n```avisos\n' + JSON.stringify([{
      source_key: 'demo-correo-1', severity: 'normal', title: '[Ejemplo] Una compañera no puede acceder a la carpeta compartida',
      summary: 'Aviso de demostración: con agentes reales, aquí verías un correo o un ticket de verdad, quién lo pide y desde cuándo.',
      research: 'Con agentes reales, el IT Manager habría consultado tus sistemas (correo, tickets, inventario, documentación) y contaría aquí lo que ha comprobado.',
      proposal: '1. Revisar los permisos de la carpeta.\n2. Añadir a la persona al grupo correcto.\n3. Confirmar con ella que ya puede entrar.',
      tickets: [{ title: '[Ejemplo] Revisar permisos de la carpeta compartida', description: 'Comprobar el grupo de acceso y añadir a la usuaria.', assignee_id: 'sysadmin', priority: 'medium' }],
    }]) + '\n```';
  }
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
  const cfg = ctx.sandbox ?? loadSandboxConfig(process.env);
  // Con maquinas virtuales, el agente solo puede usar `tvm` (ademas de leer). En modo plan el modo "plan" de Claude Code no deja ejecutar
  // ni siquiera lo permitido, asi que se usa "default": en `-p` lo que no esta en --allowedTools se deniega, y el contenedor sigue
  // montando el proyecto de solo lectura.
  // Conectores MCP nativos (solo sin contenedor): Claude Code arranca los conectores y el agente usa las herramientas permitidas.
  // Igual que con `tvm`, se usa el modo "default": lo que no está en --allowedTools se deniega.
  const mcp = cfg.mode === 'none' && mode === 'plan' ? (ctx.mcp ?? null) : null;
  // El chat, las vigilancias y las evaluaciones solo piensan y responden: sin herramientas internas de Claude Code. Cargarlas
  // (decenas de miles de tokens en cada llamada) gastaba el uso del plan, o el dinero, en algo que no pueden usar.
  const noBuiltins = ctx.builtinTools === 'none';
  // Las definiciones de las herramientas de los conectores no caben todas en el contexto (un solo conector puede traer
  // cientos). Claude Code las difiere y el modelo carga solo las que busca con su herramienta ToolSearch; pero con
  // `--tools ""` esa herramienta desaparece, Claude Code desactiva la búsqueda («ToolSearchTool is not available») y
  // manda TODAS las definiciones: así fallaba el chat con «Prompt is too long». Sin herramientas internas, se deja ToolSearch.
  const toolSearch = noBuiltins && !!mcp?.allowedTools?.length;
  const restricted = !!ctx.broker || !!mcp || noBuiltins;
  // Los conectores de la cuenta de Claude Code solo se cargan cuando el agente va a usarlos. En modo plan, además, Claude Code
  // no deja usar ninguno que no esté permitido expresamente, así que cargarlos solo ocupaba contexto.
  const strictMcp = mcp ? mcp.strict : (noBuiltins || mode === 'plan');
  // Con suscripción no hay topes en dólares: lo que cuenta es el uso del plan, y eso lo vigila Claude Code.
  const capUsd = ctx.maxBudgetUsd && billingMode() === 'api' ? Number(ctx.maxBudgetUsd) : null;
  const tools = [
    ...(ctx.tools ?? []),
    ...(ctx.broker ? ['Bash(tvm:*)'] : []),
    ...(restricted && mode === 'plan' && !noBuiltins ? ['Read', 'Grep', 'Glob'] : []),
    ...(toolSearch ? ['ToolSearch'] : []),
    ...(mcp?.allowedTools ?? []),
  ];
  const cliMode = restricted && mode === 'plan' ? 'default' : mode;
  const mcpConfig = mcp && mcp.config !== '{"mcpServers":{}}' ? mcp.config : null;
  const flags = [
    '--permission-mode', cliMode,
    // Los agentes no heredan los ganchos personales de Claude Code de quien instaló Teamit (plugins y hooks de su cuenta).
    // Un plugin de estilo «caveman» activado en la cuenta inyectaba en cada llamada «habla como un cavernícola» y los agentes
    // escribían en un español roto y telegráfico («No conector auditorías M365 mío usar»).
    '--settings', AGENT_CLI_SETTINGS,
    // Siempre en modo "stream": además del resultado, Claude Code cuenta ahí el uso del plan y qué herramientas se usaron.
    '--output-format', 'stream-json', '--verbose',
    ...(strictMcp ? ['--strict-mcp-config'] : []),
    ...(noBuiltins ? ['--tools', toolSearch ? 'ToolSearch' : ''] : []),
    ...(ctx.model ? ['--model', ctx.model] : []),
    ...(ctx.effort && ctx.passEffort ? ['--effort', ctx.effort] : []),
    ...(capUsd ? ['--max-budget-usd', capUsd.toFixed(4)] : []),
    // Quien enseña la respuesta en directo (el chat) la recibe a trozos según la escribe el modelo.
    ...(ctx.onStream ? ['--include-partial-messages'] : []),
    // Expertos: solo pueden leer la web en los dominios de sus fuentes oficiales (y buscar si esta activado).
    ...(tools.length ? ['--allowedTools', tools.join(',')] : []),
  ];
  const systemPrompt = String(agent.system_prompt ?? '');
  const workdir = projectWorkdir(ctx.project);
  const timeoutMs = ctx.timeoutMs ?? runTimeoutMs();
  // Plan agotado: no se arranca nada hasta que se renueve (cada intento fallaría igual).
  const hold = subscriptionHold();
  if (hold) throw new RunError(holdMessage(hold), 429);
  if (ctx.signal?.aborted) throw abortError(ctx.signal);
  if (cfg.mode === 'none') {
    // Sin contenedor: el agente corre en el servidor, pero SIN heredar el entorno del servidor (claves, contrasenas, vault...).
    let brokerDir = null;
    let callDir = null;
    let child = null;
    let onAbort = null;
    // Con conectores, Claude Code tiene que esperar a que arranquen antes de dar paso al modelo: por defecto los conecta en
    // segundo plano y, si uno tarda (la CMDB tarda varios segundos), el agente empieza sin sus herramientas y se inventa la respuesta.
    const extra = { ...AGENT_STYLE_ENV, ...(ctx.env ?? {}), ...(mcp?.env ?? {}), ...(mcp ? { MCP_CONNECTION_NONBLOCKING: 'false', ...toolSearchEnv(process.env) } : {}) };
    try {
      if (ctx.broker) {
        brokerDir = mkdtempSync(join(tmpdir(), 'teamit-broker-'));
        chmodSync(brokerDir, 0o700);
        const endpoint = brokerEndpoint(brokerDir);
        await ctx.broker.listen(endpoint);
        Object.assign(extra, { TVM_SOCK: endpoint, TVM_TOKEN: ctx.broker.token });
      }
      const env = agentEnv(process.env, extra, { pass: [...cfg.pass, ...(ctx.broker ? ['TVM_SOCK', 'TVM_TOKEN'] : [])] });
      // Sin contenedor no hay una orden `tvm` instalada: se deja una dentro de la carpeta de esta ejecucion y se pone en la ruta.
      if (ctx.broker) prependPath(env, writeTvmShim(join(brokerDir, 'bin')));
      const bin = claudeCommand();
      // En Windows la línea de órdenes no puede pasar de 32.767 caracteres, y el prompt de un agente (memoria, habilidades,
      // historial del ticket) o la configuración de sus conectores la superan con facilidad. Por eso el prompt va por la
      // entrada estándar y las instrucciones del agente y los conectores, en ficheros de esta llamada que se borran al acabar.
      callDir = mkdtempSync(join(tmpdir(), 'teamit-call-'));
      chmodSync(callDir, 0o700);
      const fileArgs = [];
      if (systemPrompt) {
        writeFileSync(join(callDir, 'instrucciones.txt'), systemPrompt, { mode: 0o600 });
        fileArgs.push('--append-system-prompt-file', join(callDir, 'instrucciones.txt'));
      }
      if (mcpConfig) {
        writeFileSync(join(callDir, 'conectores.json'), mcpConfig, { mode: 0o600 });
        fileArgs.push('--mcp-config', join(callDir, 'conectores.json'));
      }
      const claudeArgs = ['-p', ...fileArgs, ...flags];
      // windowsHide: en Windows no se abre una ventana de consola por cada llamada.
      // La señal de parada no se le pasa a Node: él solo mataría a Claude Code y dejaría vivos sus conectores (en Windows,
      // los hijos no mueren con su padre). Al parar se cierra el árbol entero (killTree).
      const options = { timeout: timeoutMs, maxBuffer: CLAUDE_MAX_BUFFER, cwd: workdir, env, windowsHide: true };
      const failure = (err) => (ctx.signal?.aborted ? abortError(ctx.signal) : claudeFailure(err, { timeoutMs, signal: ctx.signal, mcp, cwd: workdir }));
      let running;
      // Algunos fallos al arrancar el proceso (EINVAL, EPERM... en Windows) no llegan como promesa rechazada: se lanzan aquí.
      try { running = execFileAsync(bin.file, [...bin.args, ...claudeArgs], options); } catch (err) { throw failure(err); }
      child = running.child ?? null;
      if (child) liveClaude.add(child);
      if (child && ctx.onStream) child.stdout?.on('data', claudeStreamReader(ctx.onStream, mcp));
      if (child && ctx.signal) {
        onAbort = () => killTree(child);
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        if (ctx.signal.aborted) onAbort();
      }
      // Si Claude Code termina antes de leerlo todo, escribir en su entrada da EPIPE: ese fallo ya llega por la promesa.
      running.child?.stdin?.on('error', () => {});
      running.child?.stdin?.end(prompt);
      const { stdout } = await running.catch((err) => { throw failure(err); });
      return { ...parseClaudeStream(stdout, mcp), context: contextUsage(stdout), sandbox: 'none' };
    } finally {
      await ctx.broker?.close();
      if (brokerDir) rmSync(brokerDir, { recursive: true, force: true });
      if (callDir) rmSync(callDir, { recursive: true, force: true });
      if (child) liveClaude.delete(child);
      if (onAbort) ctx.signal.removeEventListener('abort', onAbort);
    }
  }
  // Con contenedor: la carpeta del proyecto se monta de solo lectura salvo que haya un plan aprobado; la red sale por el proxy filtrado.
  const writable = mode !== 'plan';
  // En el contenedor (Linux) no hay ese límite: todo va en la línea de órdenes, como siempre.
  const claudeArgs = ['-p', prompt, '--append-system-prompt', systemPrompt, ...flags];
  const r = await runInSandbox(cfg, {
    runId: ctx.runId ?? 'run', claudeArgs, workdir, writable, env: ctx.env ?? {}, secretsDir: ctx.secretsDir,
    egressAllow: ctx.egressAllow ?? [], broker: ctx.broker ?? null, signal: ctx.signal, timeoutMs, maxBuffer: CLAUDE_MAX_BUFFER,
  }).catch((err) => { throw Object.assign(claudeFailure(err, { timeoutMs, signal: ctx.signal }), { sandbox: cfg.mode, egress: err.egress ?? null }); });
  return { ...parseClaudeStream(r.stdout), context: contextUsage(r.stdout), egress: r.egress, sandbox: cfg.mode };
}

/**
 * Comprobacion previa (el orquestador la llama ANTES de gastar una aprobacion): las acciones aprobadas solo corren aisladas.
 */
claudeRuntime.preflight = (ctx) => sandboxPreflight(loadSandboxConfig(process.env), ctx);
/** ¿Puede este runtime entregar los conectores a los agentes? (Con contenedor todavía no: los conectores viven en el servidor.) */
claudeRuntime.nativeMcp = () => loadSandboxConfig(process.env).mode === 'none';

const CLAUDE_MAX_BUFFER = 128 * 1024 * 1024;
/**
 * Ajustes que se le imponen a Claude Code en cada llamada de un agente (van por encima de los de la cuenta): sin los ganchos
 * (hooks) personales ni de plugins. Los agentes escriben con la voz que les da Teamit, no con la de los plugins de la cuenta.
 */
export const AGENT_CLI_SETTINGS = JSON.stringify({ disableAllHooks: true });
/** Por si un plugin de estilo lee su modo del entorno: apagado (los agentes escriben en un español natural y completo). */
export const AGENT_STYLE_ENV = Object.freeze({ CAVEMAN_DEFAULT_MODE: 'off' });
const oneLine = (t, n = 300) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
// «claude» + /login no sirve si hay una sesión caducada guardada (arranca sin ofrecer entrar): «claude auth login» siempre lleva a entrar.
const LOGIN_HINT = 'Claude Code no tiene la sesión iniciada en este equipo o ha caducado: pulsa «Volver a conectar con Claude» en el chat o en Ajustes (o ejecuta «claude auth login» en una terminal) y vuelve a intentarlo';

/**
 * Por qué un resultado de Claude Code es un fallo, dicho para una persona. null si no lo es.
 * `limited` indica que la propia llamada informó de que el plan está agotado.
 */
export function resultProblem(data, { limited = false, now = Date.now() } = {}) {
  if (!data?.is_error) return null;
  const text = oneLine(data.result ?? (Array.isArray(data.errors) ? data.errors.join('; ') : '') ?? '', 400);
  // El aviso de uso del plan manda. Por el texto solo se deduce si ya se sabe que aquí hay una suscripción: con una clave
  // de API, «rate limit» es otra cosa (demasiadas peticiones por minuto) y se cuenta tal cual.
  if (limited || (billingMode() === 'subscription' && /usage limit|hit your .{0,20}limit|session limit|weekly limit|out of extra usage/i.test(text))) {
    if (!subscriptionHold(now)) noteLimitReached(now);
    const hold = subscriptionHold(now);
    return hold ? holdMessage(hold, now) : `has agotado el uso de tu suscripción de Claude (${text})`;
  }
  if (data.subtype === 'error_max_budget_usd' || data.terminal_reason === 'budget_exhausted') {
    return `la llamada superó su tope de gasto (llevaba ${Number(data.total_cost_usd ?? 0).toFixed(2)} USD). Con una suscripción de Claude, elige «Suscripción» en Ajustes y no se aplican topes en dólares; con pago por uso, sube TEAMIT_RUN_MAX_USD (tickets) o TEAMIT_CHAT_CALL_MAX_USD (chat)`;
  }
  if (data.subtype === 'error_max_turns') return 'Claude Code paró por haber dado demasiados pasos sin terminar';
  // La sesión de Claude ha caducado o no hay sesión (ver claude_auth.js). El chat no enseña este texto: enseña la tarjeta.
  if (classifyAuthError(text)?.scope === 'runtime' || /oauth token|unauthorized/i.test(text)) { noteLoggedOut(); return `${LOGIN_HINT} (Claude Code dice: «${oneLine(text, 160)}»)`; }
  return text || oneLine(data.subtype ?? data.terminal_reason ?? 'error del agente');
}

/** Interpreta un resultado de Claude Code (el JSON final); si no es JSON, lo trata como texto. */
export function parseClaudeOutput(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { text: stdout.trim() };
  }
  const problem = resultProblem(data);
  if (problem) throw new Error(problem.slice(0, 500));
  const u = data.usage ?? {};
  return {
    text: String(data.result ?? '').trim(),
    input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    output_tokens: u.output_tokens ?? 0,
    cost_usd: Number(data.total_cost_usd ?? 0),
  };
}

// Respuesta de un conector cuyo sistema no acepta la credencial: 401/403 de la API o de Cloudflare Access, clave no válida…
export const AUTH_REJECTED = /\b(?:HTTP\s*|status(?:_code)?["':\s]*)40[13]\b|\b40[13]\s+(?:Unauthori[sz]ed|Forbidden)\b|\bUnauthori[sz]ed\b|\bForbidden\b|invalid (?:api[ _-]?key|token|credentials?)|authentication (?:failed|required)|credenciales? (?:no v[aá]lida|incorrecta|rechazada)/i;

/** Lee la salida "stream" de Claude Code línea a línea: resultado, herramientas usadas, cuenta y uso del plan. */
function readClaudeStream(stdout, mcp = null) {
  let final = null;
  let lastText = '';
  let pendingTool = false;
  let limited = false;
  const calls = new Map();
  for (const line of String(stdout).split('\n')) {
    if (!line.startsWith('{')) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type === 'result') final = d;
    else if (d.type === 'system' && d.subtype === 'init') noteApiKeySource(d.apiKeySource);
    else if (d.type === 'rate_limit_event') { const u = noteRateLimit(d.rate_limit_info); if (u) limited = u.status === 'rejected'; }
    const content = Array.isArray(d.message?.content) ? d.message.content : [];
    if (d.type === 'assistant') {
      noteSessionWorks();
      const text = content.filter((c) => c?.type === 'text').map((c) => c.text).join('').trim();
      if (text) lastText = text;
      pendingTool = content.some((c) => c?.type === 'tool_use');
      for (const c of content) {
        if (c?.type !== 'tool_use' || typeof c.name !== 'string' || !c.name.startsWith('mcp__')) continue;
        const known = mcp?.index?.get(c.name);
        calls.set(c.id, {
          name: c.name, connector_id: known?.connector_id ?? '', connector_name: known?.connector_name ?? c.name.split('__')[1] ?? '', tool: known?.tool ?? c.name.split('__').slice(2).join('__'),
          write: !!known?.write, arguments: c.input ?? {}, status: 'ok', preview: '', output: '',
        });
      }
    } else if (d.type === 'user') {
      for (const c of content) {
        if (c?.type !== 'tool_result' || !calls.has(c.tool_use_id)) continue;
        const call = calls.get(c.tool_use_id);
        const text = Array.isArray(c.content) ? c.content.map((x) => (x?.type === 'text' ? x.text : `[${x?.type ?? 'dato'}]`)).join('\n') : String(c.content ?? '');
        call.preview = text.slice(0, 500);
        call.output = text.slice(0, 400_000); // la respuesta entera, para quien tenga que leer datos (no se guarda en la base)
        if (c.is_error) call.status = /permission|haven't granted|not allowed/i.test(text) ? 'denied' : 'error';
        // El sistema de destino rechazó la credencial (no es que el agente no tuviera permiso en Teamit).
        if ((c.is_error || /^\s*\[?HTTP\s*40[13]/i.test(text)) && AUTH_REJECTED.test(text)) { call.status = 'error'; call.auth_failed = true; }
      }
    }
  }
  return { final, lastText, pendingTool, limited, calls };
}

/**
 * Interpreta la salida de `claude -p --output-format stream-json`: el resultado final y, además, qué herramientas
 * de conectores usó el agente por el camino (para dejar constancia). `mcp.index` traduce el nombre de Claude Code
 * (mcp__servidor__herramienta) al conector y la herramienta de Teamit. De paso toma nota del uso del plan.
 */
export function parseClaudeStream(stdout, mcp = null) {
  const { final, lastText, pendingTool, limited, calls } = readClaudeStream(stdout, mcp);
  if (!final) {
    // Un único JSON (o texto) en vez de una secuencia de mensajes: se interpreta como el resultado.
    const whole = String(stdout).trim();
    if (whole && !/^\{"type":/m.test(whole)) return { ...parseClaudeOutput(whole), tool_calls: [] };
    throw new Error('Claude Code no devolvió un resultado');
  }
  const redact = mcp?.redact ?? ((t) => t);
  const tool_calls = [...calls.values()].slice(0, 200).map((c) => ({ ...c, arguments: redact(JSON.stringify(c.arguments)).slice(0, 2000), preview: redact(c.preview), output: redact(c.output ?? '') }));
  // El tope de gasto se comprueba al acabar cada paso: si saltó con la respuesta ya escrita, la respuesta vale (ya está pagada).
  const answered = final.subtype === 'error_max_budget_usd' && final.stop_reason === 'end_turn' && lastText && !pendingTool;
  if (!answered) {
    const problem = resultProblem(final, { limited });
    if (problem) throw new Error(problem.slice(0, 500));
  }
  const u = final.usage ?? {};
  const fromModels = Object.values(final.modelUsage ?? {}).reduce((acc, m) => ({
    input: acc.input + (m.inputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0), output: acc.output + (m.outputTokens ?? 0),
  }), { input: 0, output: 0 });
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  return {
    text: String(answered ? lastText : (final.result ?? '')).trim(),
    input_tokens: input || fromModels.input,
    output_tokens: (u.output_tokens ?? 0) || fromModels.output,
    cost_usd: Number(final.total_cost_usd ?? 0),
    tool_calls,
  };
}

/**
 * Claude Code terminó mal (código de salida distinto de cero, tiempo agotado, no arrancó…): devuelve un error que dice
 * POR QUÉ. Node, por su cuenta, solo dice «Command failed» y repite la orden entera con el encargo dentro, que es lo que
 * acababa viendo la persona. Lo que cuenta está en lo que Claude Code escribió antes de salir.
 */
export function claudeFailure(err, { timeoutMs = null, signal = null, mcp = null, cwd = null } = {}) {
  if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return err; // cancelada a propósito: lo cuenta quien la canceló
  const fail = (message) => Object.assign(new Error(message), { code: err?.code ?? null, killed: !!err?.killed, egress: err?.egress ?? null });
  // Node da el mismo error si falta el programa que si falta la carpeta desde la que se arranca.
  if (err?.code === 'ENOENT' && cwd && !existsSync(cwd)) return fail(`la carpeta de trabajo no existe: ${cwd}`);
  if (err?.code === 'ENOENT') return fail('no encuentro Claude Code en este equipo (el programa «claude»). Instálalo, ábrelo una vez para iniciar sesión y vuelve a intentarlo');
  if (err?.code === 'ENAMETOOLONG' || err?.code === 'E2BIG') return fail('el encargo es demasiado largo para pasárselo a Claude Code (acorta la conversación o empieza una nueva)');
  if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return fail('Claude Code devolvió demasiados datos');
  const stdout = String(err?.stdout ?? '');
  const stderr = String(err?.stderr ?? '');
  // Lo que Claude Code dejó dicho antes de salir manda sobre todo lo demás.
  try {
    const { final, limited } = readClaudeStream(stdout, mcp);
    const data = final ?? (() => { try { const d = JSON.parse(stdout.trim()); return d && typeof d === 'object' ? d : null; } catch { return null; } })();
    const problem = data ? resultProblem({ ...data, is_error: true }, { limited }) : null;
    if (problem) return fail(problem.slice(0, 500));
  } catch { /* salida ilegible: se sigue con lo demás */ }
  if (err?.killed && timeoutMs) return fail(`Claude Code no terminó en ${Math.max(1, Math.round(timeoutMs / 60_000))} minutos y se ha parado`);
  const said = oneLine(stderr.split('\n').filter((l) => l.trim() && !/no stdin data received/i.test(l)).slice(-4).join(' '), 300);
  if (/requires git-bash|git bash/i.test(said)) return fail(`a Claude Code le falta Git para Windows en este equipo: instálalo (git-scm.com) y vuelve a intentarlo (Claude Code dice: «${oneLine(said, 160)}»)`);
  if (classifyAuthError(said)?.scope === 'runtime' || /oauth token/i.test(said)) { noteLoggedOut(); return fail(`${LOGIN_HINT} (Claude Code dice: «${oneLine(said, 160)}»)`); }
  if (said) return fail(`Claude Code terminó con un error: ${said}`);
  const how = err?.signal ? `lo paró la señal ${err.signal}` : `código de salida ${err?.code ?? 'desconocido'}`;
  return fail(`Claude Code terminó sin explicar por qué (${how})`);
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

export { RunError };

const MAX_SUBTICKETS = 10;
const MAX_DEPTH = 2;
const MAX_HISTORY = 10; // comentarios que se envian al modelo (ahorra tokens)
const BLOCK_RE = /```(?:delegar|mejora_herramienta|mejora|memoria|mensaje|subagente|habilidades|hallazgo|inventario|acceso|cambios|recordatorios|proyecto|shell_local)[ \t]*\r?\n[\s\S]*?```/gi;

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

/**
 * La indicación de una persona que cambió un cambio propuesto por otra cosa («Pedir otra cosa»): qué se propuso, con qué
 * argumentos y por qué, y lo que la persona quiere en su lugar, con sus palabras. El resto del contexto (la tarea, su
 * historial y el plan) va en el prompt como siempre.
 */
export function redirectPromptLines(a) {
  let args = a.arguments;
  try { args = JSON.stringify(JSON.parse(a.arguments)); } catch { /* tal cual */ }
  return [
    `INDICACION DE UNA PERSONA: ${a.decided_by ?? 'una persona'} NO ha aceptado un cambio que propusiste y te dice que quiere en su lugar.`,
    `Cambio que propusiste: «${a.title}» en ${a.connector_name} › ${a.tool}, con estos argumentos: ${String(args).slice(0, 3000)}`,
    ...(a.reason ? [`Por que lo propusiste: ${a.reason}`] : []),
    `Lo que quiere en su lugar (sus palabras): «${a.note}»`,
    getPrompt(null, 'tickets.redirect'),
    '',
  ];
}

function buildPrompt({ db = null, ticket, comments, reports, project, connectors, agent, memories, notices, peers, canSpawn, auditLines = [], actionLines = [], secretLines = [], vmLines = [], mcpLines = [], peopleLines = [] }) {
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
  const proto = promptLines(db, 'tickets.protocolo');
  const protocol = [
    ...proto.slice(0, -1),
    proto.at(-1)
      + (peers.length ? ` Tambien a otro agente: {"to":"id","body","kind":"consulta|aviso","wait":true} (consulta = te responde y continuas). Agentes: ${peers.map((p) => `${p.id} (${p.title})`).join('; ')}.` : ''),
    // En una cadena de consultas: a quién ya no puede preguntar (Teamit no lo enviaría). Sin cadena no añade nada.
    ...(peers.length && db ? chainPromptLines(db, ticket, agent.id) : []),
    // Recordatorios: lo apuntado va a la persona responsable del ticket (ver ticketOwner en reminders.js), sugerido.
    ...promptLines(db, 'tickets.protocolo.recordatorios'),
    canSpawn ? getPrompt(db, 'tickets.protocolo.subagente') : '',
    '',
  ].filter((l) => l !== '');
  return [
    ...expertLines,
    ...(project ? [`Proyecto: ${project.name}`, project.description, ''] : []),
    'Conectores disponibles en este proyecto (usa solo estos):',
    ...connectorLines,
    '',
    ...memoryLines(memories),
    // Lo que las personas le han reconocido o pedido ajustar (Proyecto y su ficha en Equipo): solo si le han dicho algo.
    ...feedbackPromptLines(db, agent.id),
    ...peopleLines,
    ...auditLines,
    ...actionLines,
    ...secretLines,
    getPrompt(db, 'tickets.permisos'),
    '',
    ...vmLines,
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
    ...(mcpLines.length ? [...mcpLines, ''] : []),
    // En modo plan, Claude Code guarda el plan en un fichero suyo (~/.claude/plans) que la persona no ve desde Teamit.
    ...promptLines(db, 'tickets.entrega'),
    ...(reports.length
      ? [
          '',
          ...promptLines(db, 'tickets.delegar'),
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
    egress: r.egress ?? null,
    sandbox: r.sandbox ?? null,
  };
};

/**
 * Ejecuta un ticket con su agente asignado.
 * Elige modelo y esfuerzo, inyecta memoria relevante, y al terminar procesa el protocolo (delegar, mensajes,
 * subagentes, memoria, habilidades, mejoras). Deja el resultado como comentario y el ticket en "review"
 * (revision humana), "in_progress" si espera respuestas de otros agentes, o "blocked" si el agente falla.
 */
/**
 * Trabaja un ticket. Todo lo que hace se ejecuta dentro de un ámbito de prompts (promptScope) para saber qué bloques
 * de «Cerebro» usó y con qué versión (métricas por versión y casos de prueba).
 */
export function runTicket(db, runtime, ticketId, opts = {}) {
  const scope = promptScope();
  return scope.run(() => runTicketIn(db, runtime, ticketId, opts, scope));
}

async function runTicketIn(db, runtime, ticketId, opts, scope) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) throw new RunError('Ticket no encontrado', 404);
  if (!ticket.assignee_id) throw new RunError('El ticket no tiene agente asignado', 409);
  if (ticket.status === 'done') throw new RunError('El ticket ya esta cerrado', 409);
  assertCanRun(db, ticket); // proyecto sin auditoria inicial -> no se trabaja
  const audit = isAuditTicket(db, ticket);

  let agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(ticket.assignee_id);
  if (agent.retired_at) throw new RunError(`${agent.name} esta retirado: reasigna el ticket`, 409);
  // El prompt del experto se regenera en cada ejecucion para reflejar sus fuentes actuales.
  if (agent.kind === 'expert') agent = { ...agent, system_prompt: expertPrompt(agent, db) };
  // Ajustes del agente en «Cerebro» (modelo, esfuerzo, herramientas, tope): sin ajustes, nada cambia.
  const settings = getSettings(db, agent.id);
  const busy = db.prepare("SELECT 1 AS x FROM runs WHERE agent_id = ? AND status = 'running'").get(agent.id);
  if (busy) throw new RunError(`${agent.name} ya esta ejecutando otro ticket`, 409);

  const comments = db
    .prepare('SELECT author, body FROM (SELECT author, body, created_at FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at')
    .all(ticketId, MAX_HISTORY)
    // El panel de un comentario es un resumen visual de su texto: al modelo le basta el texto.
    .map((c) => ({ ...c, body: stripPanel(c.body) }));
  const commentCount = Number(db.prepare('SELECT COUNT(*) AS n FROM ticket_comments WHERE ticket_id = ?').get(ticketId).n);
  const reports = db
    .prepare('SELECT id, title FROM agents WHERE manager_id = ? AND retired_at IS NULL')
    .all(agent.id)
    .map((r) => ({ ...r, skills: skillsLine(db, r.id) }));
  const project = ticket.project_id ? db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id) : null;
  const projectId = ticket.project_id ?? 'general';
  const connectors = availableConnectors(db, projectId).filter((c) => c.type !== 'mcp');
  const peers = db.prepare('SELECT id, title FROM agents WHERE retired_at IS NULL AND id != ? ORDER BY created_at LIMIT 30').all(agent.id);
  const canSpawn = agent.kind !== 'sub' && (reports.length > 0 || agent.kind === 'expert');

  const query = `${ticket.title} ${ticket.description} ${comments.map((c) => c.body).join(' ').slice(0, 2000)}`;
  const memories = retrieve(db, { projectId, query });
  const skillsHit = matchSkills(db, agent.id, query);
  const skillLevel = skillsHit.length ? skillsHit.reduce((a, s) => a + s.level, 0) / skillsHit.length : null;

  let plan;
  try {
    plan = applyToPlan(route(db, { agent, ticket, projectId, hasReports: reports.length > 0, commentCount, skillLevel, isAudit: audit }), settings);
  } catch (err) {
    if (!err.budget) throw err;
    logEvent(db, { actor: 'system', type: 'budget_blocked', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { agent: agent.id, reason: err.message }, dedupeMs: 3_600_000 });
    throw new RunError(err.message, 402);
  }

  const controller = new AbortController();
  // Aprobacion humana: sin una aprobacion vigente y de un solo uso, NUNCA se sale del modo solo lectura ("plan").
  const wantsApproval = needsApproval(db, ticket, project, audit);
  // «Pedir otra cosa»: una persona ha cambiado un cambio propuesto por otra indicación. Esta ejecución SOLO lee y propone:
  // no gasta aprobaciones, no escribe con el interruptor de escritura, el navegador solo mira y nada se aprueba ni se hace solo.
  const redirect = opts.redirectFrom
    ? db.prepare("SELECT * FROM connector_actions WHERE id = ? AND source_type = 'ticket' AND source_id = ? AND status = 'redirected'").get(opts.redirectFrom, ticketId) ?? null
    : null;
  const proposeOnly = !!redirect;
  // ¿Puede este equipo ejecutar órdenes locales con un plan aprobado? En Windows (sin aislamiento) no: entonces el trabajo
  // aprobado se hace con los conectores y la fase «acción» solo se usa para lo que de verdad necesita la consola de una máquina.
  const localOk = wantsApproval ? await canAct(runtime) : true;
  let approval = wantsApproval && !proposeOnly ? findUsableApproval(db, ticket) : null;
  // Plan aprobado cuyos pasos se hacen con conectores: no se queda atascado en la fase «acción». Esta ejecución sigue en modo
  // plan (consultas directas; los cambios, en el bloque ```cambios, se hacen como aprobados con el plan) y gasta la aprobación.
  let viaConnectors = null;
  if (approval && !localOk && !needsLocalShell(approval.plan_text)) { viaConnectors = approval; approval = null; }
  const mode = approval ? actionMode() : 'plan';
  let sbx;
  try {
    sbx = loadSandboxConfig(process.env);
    // Si el aislamiento no es suficiente para actuar, se rechaza AHORA: la aprobacion no se gasta y se puede reintentar al arreglarlo.
    await runtime.preflight?.({ permissionMode: mode });
  } catch (err) {
    // Plan aprobado que aquí no se puede ejecutar: la tarea no se queda en «Por hacer» (el latido la reintentaría sin parar).
    // Si ya tiene su resultado, queda para revisar; si no, bloqueada. La aprobación sigue viva para cuando se arregle.
    if (approval) actBlocked(db, ticket, agent);
    throw new RunError(err.message, 409);
  }
  const redirectLines = redirect ? redirectPromptLines(redirect) : [];
  const actionLines = [...redirectLines, ...(!wantsApproval
    ? []
    : approval
      ? [
          `MODO ACCION: ${approval.decided_by?.replace('user:', '') ?? 'una persona'} ha aprobado este plan:`,
          approval.plan_text,
          getPrompt(db, 'tickets.modo_accion'),
          '',
        ]
      : viaConnectors
        ? [
            `PLAN APROBADO por ${String(viaConnectors.decided_by ?? 'una persona').replace(/^user:/, '')}:`,
            viaConnectors.plan_text,
            getPrompt(db, 'tickets.plan_por_conectores'),
            '',
          ]
        : !localOk
          ? [getPrompt(db, 'tickets.modo_conectores'), '']
          : [
              ...promptLines(db, 'tickets.modo_plan'),
              '',
            ])];
  const notices = takeNotices(db, agent.id);
  const runId = randomUUID();
  // Credenciales: el vault decide cuales recibe esta ejecucion (ambito, conector, agente y nivel segun el modo). El agente solo ve sus NOMBRES.
  const secrets = opts.vault
    ? await opts.vault.forRun({ projectId, agentId: agent.id, mode: approval ? 'act' : 'plan', connectorIds: connectors.map((c) => c.id), ticketId, runId, viaProxy: sbx.mode !== 'none' && sbx.network === 'proxy' })
    : null;
  const redact = secrets?.redact ?? ((t) => t);
  const secretLines = secrets
    ? [
        ...(secrets.used.length
          ? [
              getPrompt(db, 'tickets.credenciales'),
              ...secrets.used.map((u) => `- ${u.env.map((e) => (u.file_env.includes(e) ? `${e} (fichero)` : e)).join(', ')}: ${u.name} (${u.level === 'write' ? 'escritura' : 'lectura'})${u.hint ? `. Uso: ${u.hint}` : ''}`),
            ]
          : []),
        ...(secrets.errors.length ? [`Credenciales con problemas (no disponibles; avisa para que un administrador las revise): ${secrets.errors.map((e) => e.name).join(', ')}.`] : []),
        ...(secrets.withheld.length ? [`Credenciales de escritura que tendras solo cuando una persona apruebe tu plan: ${secrets.withheld.map((w) => w.name).join(', ')}.`] : []),
        getPrompt(db, 'tickets.credenciales.pedir'),
        '',
      ]
    : [];
  // Maquinas virtuales: solo si el proyecto las tiene activadas. El agente recibe un socket local y un token de ESTA ejecucion, nada mas.
  let broker = null;
  let vmLines = [];
  try {
    const vmPolicy = opts.vms?.policyOf(projectId);
    if (vmPolicy?.enabled) {
      broker = createBroker({ vms: opts.vms, ctx: { projectId, runId, ticketId, agentId: agent.id, mode: approval ? 'act' : 'plan', redact } });
      const cat = opts.vms.catalog(projectId);
      const mine = opts.vms.list(projectId);
      vmLines = [
        'MAQUINAS VIRTUALES (Linux/Windows) disponibles en este proyecto, con la orden `tvm` (ejecutala con Bash; `tvm help` lista las opciones). Son desechables y aisladas del resto; tu no tienes credenciales de Proxmox ni las necesitas.',
        `Plantillas: ${cat.templates.map((t) => `${t.name} (${t.os}, hasta ${t.max_cores} CPU y ${t.max_memory_mb} MB${t.approval === 'required' ? ', requiere aprobacion de una persona' : ''})`).join('; ')}.`,
        `Limites: ${cat.quotas.max_vms} maquinas a la vez, ${cat.quotas.max_creates_per_run} nuevas por ejecucion, caducan a las ${cat.ttl_hours.default} h (maximo ${cat.ttl_hours.max} h; amplia con tvm extend si hace falta).`,
        mine.length ? `Maquinas actuales: ${mine.map((v) => `${v.name} [${v.os}, ${v.status}${v.ip ? `, ${v.ip}` : ''}]`).join('; ')}.` : 'Ahora no hay ninguna maquina creada.',
        getPrompt(db, 'tickets.maquinas.normas'),
        // El laboratorio existe para esto: que una duda se resuelva con una prueba y no con una opinion.
        ...hypothesisMethod(db),
        '',
      ];
    }
  } catch { broker = null; vmLines = []; }
  // Conectores MCP: el agente los usa mientras trabaja (consultas siempre; cambios solo con el interruptor de escritura).
  // Lo que no puede hacer por su cuenta lo propone con un bloque ```cambios y lo aprueba una persona.
  let mcp = null;
  let proposable = [];
  let browser = null;
  if (!audit && mode === 'plan') {
    try {
      if (runtime.nativeMcp?.()) mcp = await nativeMcp({ db, vault: opts.vault ?? null, projectId, runId, agentId: agent.id, write: !proposeOnly, delivery: isDeliveryStep(db, ticketId) });
      // Sin búsqueda de herramientas (p. ej. con un proxy propio), Claude Code manda todas las definiciones: si no caben,
      // solo entran los conectores que encajan con la tarea (y Gestión).
      if (mcp && !toolSearchOn() && mcp.est_tokens > toolBudget()) {
        const only = pickConnectors(db, mcp.servers, { text: query, budget: toolBudget() });
        mcp.cleanup();
        mcp = await nativeMcp({ db, vault: opts.vault ?? null, projectId, runId, agentId: agent.id, write: !proposeOnly, delivery: isDeliveryStep(db, ticketId), only });
      }
      // Herramientas permitidas en «Cerebro»: solo quitan (los cambios se siguen proponiendo y aprobando como siempre).
      mcp = restrictMcp(mcp, settings);
      // El proyecto de trabajo solo estrecha: lo que no eligió no se usa aquí, aunque la ficha del agente lo permita.
      const workId = workOfTicket(db, ticketId);
      mcp = restrictMcpToWork(db, mcp, workId);
      const direct = new Set([...(mcp?.index.values() ?? [])].map((v) => `${v.connector_id}:${v.tool}`)); // con el interruptor encendido ya las usa directamente
      proposable = restrictProposableToWork(db, proposableCatalog(db, projectId), workId).map((c) => ({ ...c, tools: c.tools.filter((t) => !direct.has(`${c.id}:${t.name}`)) })).filter((c) => c.tools.length);
    } catch (err) {
      logEvent(db, { actor: 'system', type: 'mcp_unavailable', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { reason: String(err.message).slice(0, 200) }, dedupeMs: 600_000 });
    }
    // Navegador: solo si el proyecto lo tiene encendido. Va con los conectores nativos (Claude Code arranca su servidor).
    if (runtime.nativeMcp?.()) {
      try {
        const b = await browserForRun({ db, vault: opts.vault ?? null, project, projectId, agent, runId, ticketId, readOnly: proposeOnly });
        if (b?.unavailable) logEvent(db, { actor: 'system', type: 'browser_unavailable', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { reason: b.unavailable }, dedupeMs: 3_600_000 });
        else if (b) { browser = b; mcp = withBrowser(mcp, b); }
      } catch (err) {
        logEvent(db, { actor: 'system', type: 'browser_unavailable', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { reason: String(err.message).slice(0, 200) }, dedupeMs: 600_000 });
      }
      if (browser) {
        const direct = new Set([...(mcp?.index.values() ?? [])].map((v) => `${v.connector_id}:${v.tool}`));
        proposable = proposable.filter((c) => c.id !== 'navegador' || !direct.has('navegador:actuar'));
      }
    }
  }
  // Habilidades de «Cerebro»: con herramientas, el índice y leer_habilidad (las «siempre», completas); sin herramientas
  // (contenedor, modo acción, auditoría o un runtime sin conectores nativos), solo las «siempre», completas.
  let skills = null;
  if (!audit && mode === 'plan' && runtime.nativeMcp?.() && hasOnDemand(db, agent.id)) {
    try { skills = skillsForRun(db, agent, { runKind: 'ticket', runId }); if (skills) mcp = withSkills(mcp, skills); } catch { skills = null; }
  }
  agent = withSkillDocs(db, agent, { tools: !!skills });
  const mcpLines = [...nativePromptLines(mcp, { first: mcp ? rankConnectors(db, mcp.servers, { text: query }) : null }), ...(browser?.promptLines ?? []), ...proposalPromptLines(proposable)];
  // Lo que pide la tarea y, si es de un proyecto de trabajo, su objetivo (una tarea de un estudio de diseño es de diseño).
  const taskText = `${ticket.title} ${ticket.description ?? ''} ${workGoalOf(db, ticketId)}`;
  const designTask = !audit && isDesignRequest(taskText) && hubConnected(db, { projectId });
  const prompt = buildPrompt({ db, ticket, comments, reports, project, connectors, agent, memories, notices, peers, canSpawn, auditLines: auditDigest(db, ticket), actionLines, secretLines, vmLines, mcpLines: [...mcpLines, ...(audit ? [] : toolsFirstLines(db, mcp)), ...(audit ? [] : designHubLines(db, { kind: 'ticket', agentId: agent.id, projectId, text: taskText, settings })), ...(designTask ? ['', getPrompt(db, 'hub.entregable'), ''] : []), ...(audit ? [] : infraLines(db, { kind: 'ticket', agentId: agent.id, projectId, text: taskText, settings, design: designTask })), ...workRules(db), ...workPromptLines(db, ticketId), ...flowPromptLines(db, ticketId), ...deliveryPromptLines(db, ticketId), ...panelPromptLines('ticket', db), ...toolMemoryLines(db, { query })], peopleLines: peopleContextLines(db, { query }) });
  const promptCalls = scope.calls.slice(); // los bloques con los que se ha montado este encargo
  db.prepare(
    `INSERT INTO runs (id, ticket_id, agent_id, status, started_at, model, effort, complexity, route_reason, skills, mode, approval_id)
     VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(runId, ticketId, agent.id, Date.now(), plan.tier, plan.passEffort ? plan.effort : null, plan.complexity, plan.reason, JSON.stringify(skillsHit.map((s) => s.skill)), approval ? 'act' : 'plan', approval?.id ?? null);
  if (approval) {
    consumeApproval(db, approval, runId); // de un solo uso: se gasta al empezar a actuar
    logEvent(db, { actor: `agent:${agent.id}`, type: 'run_acting', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { approval: approval.id, approved_by: approval.decided_by, mode } });
  }
  if (viaConnectors) {
    consumeApproval(db, viaConnectors, runId); // también de un solo uso: lo que no se haga ahora necesita otro plan
    db.prepare('UPDATE runs SET approval_id = ? WHERE id = ?').run(viaConnectors.id, runId);
    logEvent(db, { actor: `agent:${agent.id}`, type: 'run_acting_connectors', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { approval: viaConnectors.id, approved_by: viaConnectors.decided_by } });
  }
  activeRuns.add(runId);
  controllers.set(runId, { controller, ticketId });
  if (secrets?.used.length) {
    db.prepare('UPDATE runs SET secrets = ? WHERE id = ?').run(JSON.stringify(secrets.used.map((u) => ({ name: u.name, version: u.version, level: u.level }))), runId);
    logEvent(db, { actor: `agent:${agent.id}`, type: 'secret_used', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { secrets: secrets.used.map((u) => u.name), mode: approval ? 'act' : 'plan' } });
  }
  touch(db, runId, memories);
  db.prepare("UPDATE tickets SET status = 'in_progress', updated_at = ? WHERE id = ?").run(Date.now(), ticketId);

  let output;
  let usage = { input: 0, output: 0, cost: 0, egress: null, sandbox: null };
  let ok = true;
  try {
    const res = await runtime(prompt, agent, {
      project,
      connectors,
      env: { ...connectorEnv(connectors), ...(secrets?.env ?? {}) },
      tools: webTools(agent),
      model: plan.model,
      effort: plan.effort,
      passEffort: plan.passEffort,
      maxBudgetUsd: plan.maxBudgetUsd,
      permissionMode: mode,
      signal: controller.signal,
      timeoutMs: runTimeoutMs(),
      runId,
      sandbox: sbx,
      secretsDir: secrets?.dir ?? null,
      egressAllow: egressAllowList({ project, connectors, used: secrets?.used ?? [], agent }),
      broker,
      mcp,
    });
    usage = normUsage(res, prompt);
    usage.tool_calls = Array.isArray(res?.tool_calls) ? res.tool_calls : [];
    output = (mcp?.redact ?? ((t) => t))(redact(usage.text)); // ningun valor de credencial llega a un comentario, a la memoria ni a un hallazgo
  } catch (err) {
    ok = false;
    usage = { ...usage, egress: err.egress ?? null, sandbox: err.sandbox ?? null };
    output = controller.signal.aborted
      ? `Ejecucion cancelada: ${String(controller.signal.reason ?? 'por una persona')}`
      : `Error del agente: ${redact(err.message)}`;
  }
  secrets?.cleanup(); // borra los ficheros temporales de credenciales
  let skillReads = [];
  try { skillReads = skills?.ingest(db) ?? []; } catch { skillReads = []; }
  mcp?.cleanup();
  // A partir de aqui todo es sincrono hasta guardar el resultado: la ejecucion deja de estar "viva".
  activeRuns.delete(runId);
  controllers.delete(runId);

  // Protocolo: lo que el agente pide que ocurra a partir de su respuesta.
  const actor = `agent:${agent.id}`;
  const made = { subtickets: [], improvements: [], memories: [], messages: [], subagents: [], skills: [], findings: [], inventory: [], approval: null, changes: [], reminders: [] };
  if (ok) {
    if (proposable.length) made.changes = recordProposals(db, { output, ticket, agent, projectId });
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
      saveReport(db, ticket, stripPanel(stripBlocks(output)));
    }
    // Primero las herramientas: una petición de acceso con herramientas conectadas sin usar vuelve al agente (no a la persona).
    made.bounced = [];
    const accessAsks = parseBlock(output, 'acceso').slice(0, 3);
    const keptAsks = [];
    for (const r of accessAsks) {
      const chk = checkAccessAsk(db, { ticket, agent, text: `${r?.secret ?? ''} ${r?.reason ?? ''}`, wanted: typeof r?.secret === 'string' ? r.secret : '', toolCalls: usage.tool_calls ?? [], projectId });
      if (chk.bounced) made.bounced.push(chk); else keptAsks.push(r);
    }
    if (opts.vault) {
      for (const r of keptAsks) {
        // Antes de molestar a nadie: ¿hay una regla recordada para esta credencial? («no» frena; «sí» concede sin preguntar, salvo lo crítico)
        const wanted = typeof r?.secret === 'string' ? r.secret : '';
        let known = null;
        try { known = opts.vault.list().find((x) => x.name === wanted.trim().toLowerCase()) ?? null; } catch { known = null; }
        const verdict = decidePermission(db, secretRequest({ agentId: agent.id, projectId, secret: known ?? { name: wanted.trim().toLowerCase() } }));
        if (verdict.decision === 'deny') {
          noteRuleUse(db, verdict.rule, { entityType: 'ticket', entityId: ticketId, projectId, agentId: agent.id, what: `credencial ${wanted.slice(0, 80)}` });
          tellDenied(db, ticketId, DENIED_TEXT(`usar la credencial «${wanted.slice(0, 80)}»`, verdict.rule));
          continue;
        }
        const rid = opts.vault.createRequest({ agent_id: agent.id, project_id: projectId, ticket_id: ticketId, secret: wanted, reason: typeof r?.reason === 'string' ? r.reason : '' });
        if (rid) logEvent(db, { actor, type: 'secret_requested', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { secret: String(r.secret).slice(0, 80), agent: agent.id } });
        if (rid && verdict.decision === 'allow' && known) {
          try {
            opts.vault.decideRequest(rid, 'approve', { actor: `regla:${verdict.rule.id}`, duration: verdict.rule.expires_at || verdict.rule.work_id ? '7d' : 'always', note: 'Permitido por una regla recordada' });
            noteRuleUse(db, verdict.rule, { entityType: 'ticket', entityId: ticketId, projectId, agentId: agent.id, what: `credencial ${known.name}` });
          } catch { /* queda pendiente para una persona */ }
        }
      }
    }
    // Lo que el agente echa en falta en el hub de diseño: a «Mejoras pedidas» (se juntan las parecidas y se cuentan).
    made.toolRequests = ingestToolRequests(db, output, { agent_id: agent.id, ticket_id: ticketId, project_id: projectId });
    made.skills = learnSkills(db, agent.id, parseSkillsUsed(output));
    const used = parseSkillsUsed(output);
    if (used.length) {
      const merged = new Set([...skillsHit.map((s) => s.skill), ...used.map((u) => u.toLowerCase())]);
      db.prepare('UPDATE runs SET skills = ? WHERE id = ?').run(JSON.stringify([...merged]), runId);
    }
    // Una pregunta a la persona que pide acceso («¿me das acceso al tenant?», «que alguien ejecute…») sigue la misma regla.
    const plan = parseMessages(output).filter((m) => {
      if (!((m?.to === HUMAN || m?.to === 'humano') && isAccessAsk(m?.body))) return true;
      const chk = checkAccessAsk(db, { ticket, agent, text: String(m.body), toolCalls: usage.tool_calls ?? [], projectId });
      if (chk.bounced) made.bounced.push(chk);
      return !chk.bounced;
    });
    made.messages = sendMessages(db, { ticket, agent, plan });
    // Lo que el agente quiere que una persona recuerde: a los Recordatorios de quien pidió el ticket (sugerido).
    try {
      const owner = ticketOwner(db, ticket);
      if (owner) made.reminders = agentReminders(db, owner.user, output, { origin: `ticket:${ticketId}`, label: `Ticket «${String(ticket.title).slice(0, 60)}»`, link: `#/tickets/${ticketId}`, reason: `Lo apuntó ${agent.name} trabajando en un ticket.` });
    } catch { made.reminders = []; }
    for (const m of made.messages.filter((x) => x.kind !== 'consulta_frenada')) logEvent(db, { actor, type: m.kind === 'pregunta' ? 'question_asked' : m.kind === 'consulta' ? 'consulta_sent' : 'aviso_sent', entity_type: 'message', entity_id: m.id, project_id: projectId, detail: { to: m.to } });
    if (canSpawn) {
      made.subagents = createSubagents(db, { ticket, agent, plan: parseSubagents(output) });
      for (const s of made.subagents) logEvent(db, { actor, type: 'subagent_created', entity_type: 'agent', entity_id: s.agent_id, project_id: projectId, detail: { ticket: s.ticket_id } });
    }
  }

  const now = Date.now();
  db.prepare('UPDATE runs SET status = ?, output = ?, finished_at = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, sandbox = ?, egress = ? WHERE id = ?').run(
    ok ? 'succeeded' : 'failed', output, now, usage.input, usage.output, usage.cost, usage.sandbox, JSON.stringify(usage.egress ?? {}), runId,
  );
  // Un intento de salir a un destino no autorizado es una senal fuerte (p. ej. instrucciones inyectadas en un ticket o una web): queda registrado.
  if (usage.egress?.denied?.length) {
    logEvent(db, { actor, type: 'egress_denied', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { run: runId, hosts: usage.egress.denied.slice(0, 10).map((d) => d.host) } });
  }
  const toolCalls = usage.tool_calls ?? [];
  try {
    db.prepare('UPDATE runs SET versions = ? WHERE id = ?').run(JSON.stringify(versionTag(db, { blocks: promptCalls.map((c) => c.id), agentId: agent.id, skills: skillVersionsUsed(db, agent.id, skillReads), settingsVersion: settings.version })), runId);
    captureRun(db, { runKind: 'ticket', runId, agentId: agent.id, model: plan.model ?? plan.tier, prompt, system: agent.system_prompt, calls: promptCalls, context: { ticket_id: ticketId, project_id: projectId, mode, tier: plan.tier }, toolCalls, output });
  } catch { /* etiquetar es un extra */ }
  let web = null;
  try { web = finishBrowser(db, browser, { runId, projectId, agentId: agent.id, ticketId }); } catch { /* el registro del navegador es un extra */ }
  try { noteToolHealth(db, toolCalls); } catch { /* solo es un aviso para Integraciones */ }
  try { learnToolUse(db, { task: ticket.title, toolCalls }); } catch { /* aprender es un extra */ }
  if (toolCalls.length) {
    db.prepare('UPDATE runs SET tool_calls = ? WHERE id = ?').run(JSON.stringify(toolCalls.map((c) => ({ connector: c.connector_name, tool: c.tool, write: c.write, status: c.status, arguments: c.arguments, preview: c.preview.slice(0, 300) }))), runId);
    logEvent(db, { actor, type: 'mcp_tools_used', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { run: runId, calls: toolCalls.length, writes: toolCalls.filter((c) => c.write && c.status === 'ok').map((c) => `${c.connector_name} › ${c.tool}`).slice(0, 20) } });
  }
  const comment = ok ? stripBlocks(output) || '(sin salida)' : output;
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, agent.id, comment, now);
  const notes = [];
  if (made.subtickets.length) notes.push(`Delegados ${made.subtickets.length} subtickets.`);
  if (made.improvements.length) notes.push(`Registradas ${made.improvements.length} solicitudes de mejora para las herramientas.`);
  if (made.toolRequests?.length) notes.push(`Pide ${made.toolRequests.length} ${made.toolRequests.length === 1 ? 'mejora' : 'mejoras'} para el hub de diseño (Cerebro › Mejoras pedidas).`);
  const sent = made.messages.filter((m) => m.kind !== 'consulta_frenada');
  if (sent.length) notes.push(`Mensajes enviados: ${sent.map((m) => `${m.kind}${m.reused ? ' (reutilizada)' : ''} a ${m.to}`).join(', ')}.`);
  if (made.subagents.length) notes.push(`Subagentes creados: ${made.subagents.map((s) => s.agent_id).join(', ')}.`);
  if (made.memories.length) notes.push(`Memoria actualizada (${made.memories.length}).`);
  if (made.reminders?.length) notes.push(`Apuntados ${made.reminders.length} ${made.reminders.length === 1 ? 'recordatorio' : 'recordatorios'} para la persona responsable.`);
  if (toolCalls.length) {
    const used = [...new Set(toolCalls.filter((c) => c.status === 'ok').map((c) => c.connector_name))];
    const writes = toolCalls.filter((c) => c.write && c.status === 'ok');
    if (used.length) notes.push(`Sistemas consultados: ${used.join(', ')}.`);
    if (writes.length) notes.push(`CAMBIOS HECHOS en sistemas reales: ${writes.map((c) => `${c.connector_name} › ${c.tool}`).join(', ')}.`);
  }
  if (web) {
    notes.push(`Navegador: ${web.steps} ${web.steps === 1 ? 'paso' : 'pasos'}${web.pages.length ? ` en ${web.pages.slice(0, 3).join(', ')}` : ''}${web.screenshots ? `, ${web.screenshots} capturas` : ''}.${web.writes ? ` HIZO ${web.writes} ${web.writes === 1 ? 'acción' : 'acciones'} en webs.` : ''}${web.refused.length ? ` Bloqueado (fuera de la lista del proyecto): ${web.refused.join(', ')}.` : ''}`);
  }
  if (made.changes.length) notes.push(`Propone ${made.changes.length} ${made.changes.length === 1 ? 'cambio' : 'cambios'} en sistemas reales: pendiente${made.changes.length === 1 ? '' : 's'} de aprobación.`);
  if (made.findings.length || made.inventory.length) notes.push(`Auditoria: ${made.findings.length} hallazgos/lagunas y ${made.inventory.length} elementos de inventario registrados.`);
  if (notes.length) {
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, agent.id, notes.join(' '), now);
  }
  const level = autonomyOf(project);
  // Mientras espera respuestas de otros agentes o de la persona, su plan aún no es el definitivo: se pide aprobación al continuar.
  const waiting = made.messages.some((m) => (m.kind === 'consulta' || m.kind === 'pregunta') && m.wait);
  const bounced = !!made.bounced?.length; // pidió acceso sin usar las herramientas: vuelve a trabajar, sin plan ni revisión
  // Sin consola local (Windows, sin aislamiento) no se pide aprobar un plan para la fase «acción»: aquí no se podría ejecutar.
  // Lo que toca sistemas va por los conectores (cambios propuestos, con sus reglas y la autonomía del proyecto). Si el agente
  // dice que necesita ejecutar órdenes en una máquina, se explica UNA vez con las alternativas y queda para revisar.
  if (ok && wantsApproval && !approval && !viaConnectors && !localOk && !waiting && !bounced && needsLocalShell(output)) {
    made.shellNeeded = true;
    if (sayOnce(db, ticketId, getPrompt(db, 'tickets.shell_local'), now + 1)) {
      logEvent(db, { actor: 'system', type: 'act_unavailable', entity_type: 'ticket', entity_id: ticketId, project_id: projectId, detail: { reason: 'shell_local' } });
    }
  }
  if (ok && wantsApproval && !approval && !viaConnectors && localOk && !waiting && !bounced) {
    made.approval = requestApproval(db, { ticket: { ...ticket, assignee_id: agent.id }, runId, plan: stripBlocks(output) });
    // Con más autonomía, el plan se aprueba solo (queda en el registro como decidido por «autonomía»).
    // Tras «Pedir otra cosa», lo nuevo lo vuelve a ver una persona: no se aprueba solo.
    // Las reglas recordadas van antes que la autonomía: un «no, nunca» frena el plan; un «permitir siempre» lo aprueba sin preguntar.
    let planRule = { decision: 'ask' };
    try { planRule = decidePermission(db, planRequest(db, db.prepare('SELECT * FROM approvals WHERE id = ?').get(made.approval), ticket)); } catch { /* sin reglas */ }
    if (planRule.decision === 'deny') {
      try {
        rejectPlan(db, made.approval, `regla:${planRule.rule.id}`, `Prohibido por una regla recordada: ${planRule.rule.note || 'no se permiten planes de este agente aquí'}`);
        noteRuleUse(db, planRule.rule, { entityType: 'approval', entityId: made.approval, projectId, agentId: agent.id, what: `plan de «${String(ticket.title).slice(0, 80)}»` });
        made.ruleDenied = true;
        tellDenied(db, ticketId, DENIED_TEXT('ejecutar acciones con tu plan', planRule.rule));
      } catch { /* queda pendiente como siempre */ }
    } else if ((planRule.decision === 'allow' || autoApproves(level, ticket)) && !proposeOnly) {
      try {
        approvePlan(db, made.approval, planRule.decision === 'allow' ? `regla:${planRule.rule.id}` : `autonomia:${level}`, planRule.decision === 'allow' ? 'Aprobado solo: una regla recordada lo permite' : `Aprobado solo: el proyecto deja actuar sin preguntar (${level})`);
        made.autoApproved = true;
        if (planRule.decision === 'allow') noteRuleUse(db, planRule.rule, { entityType: 'approval', entityId: made.approval, projectId, agentId: agent.id, what: `plan de «${String(ticket.title).slice(0, 80)}»` });
      } catch { /* si no se puede, queda pendiente como siempre */ }
    }
    notes.push(made.ruleDenied ? 'Propone acciones, pero una regla recordada lo prohíbe: el plan se ha rechazado solo.' : made.autoApproved && planRule.decision === 'allow' ? 'Propone acciones y se aprueban solas porque una regla recordada lo permite.' : made.autoApproved ? `Propone acciones y se aprueban solas por el nivel de autonomía del proyecto (${level}).` : 'Propone acciones: queda pendiente de aprobacion de una persona.');
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, agent.id, notes.at(-1), now);
    // Aprobado solo, pero este equipo no puede ejecutar acciones (sin aislamiento): el resultado ya está, queda para revisar.
    if (made.autoApproved && !(await canAct(runtime))) {
      made.actBlocked = true;
      db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, agent.id, getPrompt(db, 'tickets.accion_sin_aislamiento'), now + 1);
    }
  }
  // Estado: esperando respuestas → en marcha; plan aprobado que va a ejecutarse → por hacer; con hijas delegadas aún abiertas
  // → en marcha (pasa a revisión cuando terminen, ver rollup.js); si no, su resultado queda para revisar.
  const openKids = Number(db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE parent_id = ? AND status IN ('todo', 'in_progress')").get(ticketId).n);
  const nextStatus = !ok ? 'blocked' : bounced && !waiting ? 'todo' : waiting ? 'in_progress' : made.autoApproved && !made.actBlocked ? 'todo' : openKids ? 'in_progress' : 'review';
  db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(nextStatus, now, ticketId);
  // En autonomía total, los cambios propuestos en sistemas externos se hacen solos.
  // Primero las reglas recordadas: «no» frena el cambio (y se le dice al agente), «sí» lo hace sin preguntar (si no es crítico).
  let ruled = { handled: new Set(), allowed: 0, denied: 0 };
  if (ok && made.changes.length) {
    try { ruled = await enforceChanges(db, made.changes, { applyChange: (cid, u) => applyChange(db, opts.vault, cid, u, AUTONOMY_ACCESS), canApply: !!opts.vault && !proposeOnly }); } catch { /* quedan propuestos */ }
    if (ruled.allowed || ruled.denied) {
      db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(
        randomUUID(), ticketId, 'Teamit', `Reglas recordadas: ${ruled.allowed ? `${ruled.allowed} cambio(s) permitido(s) sin preguntar` : ''}${ruled.allowed && ruled.denied ? '; ' : ''}${ruled.denied ? `${ruled.denied} frenado(s)` : ''}.`, now + 2,
      );
    }
  }
  if (ok && made.changes.length && autoAppliesChanges(level) && opts.vault && !proposeOnly) {
    for (const cid of made.changes.filter((c) => !ruled.handled.has(c))) {
      // Ni con autonomía total: lo que escribe en el tenant de un cliente (panel de auditorías M365) lo aprueba una persona.
      // Ni lo que escribe en Gestión: eso lo confirma siempre una persona con su clic.
      try { const row = db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(cid); const crit = row ? changeRequest(db, row).critical : []; if (crit.includes('tenant') || crit.includes('gestion')) continue; } catch { continue; }
      try { await applyChange(db, opts.vault, cid, AUTONOMY_USER, AUTONOMY_ACCESS); made.autoApplied = (made.autoApplied ?? 0) + 1; ruled.handled.add(cid); } catch { /* queda propuesto */ }
    }
  }
  // Plan aprobado que sigue por los conectores: sus cambios ordinarios se hacen como aprobados con el plan (quien lo aprobó
  // queda como quien decidió). Lo crítico (borrar, dinero, credenciales, permisos…) o lo bloqueado sigue esperando a una persona.
  if (ok && viaConnectors && made.changes.length && opts.vault && !proposeOnly) {
    made.planApplied = await applyPlanChanges(db, opts.vault, made.changes.filter((c) => !ruled.handled.has(c)), viaConnectors);
  }
  // Cambios hechos en esta vuelta (por una regla, por la autonomía o con el plan): el agente sigue con sus resultados
  // (cada cambio deja su resultado en la conversación). Con tope de vueltas seguidas sin que intervenga una persona.
  const appliedNow = ruled.allowed + (made.autoApplied ?? 0) + (made.planApplied ?? 0);
  if (ok && appliedNow > 0 && !waiting && !openKids && !proposeOnly && !made.autoApproved && !pendingChangesOf(db, ticketId) && continuationsLeft(db, ticketId) > 0) {
    made.continueWithResults = true;
    db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ? AND status <> 'done'").run(Date.now(), ticketId);
  }
  logEvent(db, {
    actor, type: ok ? 'run_succeeded' : 'run_failed', entity_type: 'ticket', entity_id: ticketId, project_id: projectId,
    detail: { run: runId, model: plan.tier, effort: plan.effort, cost_usd: usage.cost, ...(redirect ? { redirect: redirect.id } : {}) },
  });

  // Si este ticket era una consulta de otro agente, su respuesta vuelve al ticket origen.
  const resolved = resolveConsulta(db, ticketId, ok, output);
  if (resolved) logEvent(db, { actor, type: ok ? 'consulta_answered' : 'consulta_failed', entity_type: 'ticket', entity_id: resolved.parentId, project_id: projectId });
  // Proyecto de trabajo (Proyecto): lo que creó cuelga del encargo y lo que cuenta pasa a «Reflexiones y hallazgos».
  workAfterRun(db, { ticketId, runId, agentId: agent.id, output, ok });
  // Flujo de trabajo: las mejoras que propone (la persona decide) y las tareas de los pasos que ya están listos.
  let flowNext = [];
  // Flujo de entrega: el alcance, lo que se sabe del hub y el plan en Gestión (una propuesta); luego, la etapa siguiente.
  try { if (ok) ingestFlowBlocks(db, { ticketId, agentId: agent.id, output }); if (ok) ingestDeliveryBlocks(db, { ticketId, agentId: agent.id, output }); flowNext = ok ? afterStepRun(db, ticketId) : []; } catch { flowNext = []; }
  // Sus padres se ponen al día (una tarea con su resultado y sin hijas abiertas pasa a revisión).
  let rolled = [];
  try { rolled = rollupParents(db, ticketId, { canAct: await canAct(runtime) }); } catch { rolled = []; }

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
    mode: approval ? 'act' : 'plan',
    approval_requested: made.approval,
    auto_approved: !!made.autoApproved && !made.actBlocked,
    act_blocked: !!made.actBlocked,
    // Hizo cambios con conectores y sigue con sus resultados (la cola lo vuelve a lanzar).
    continue_with_results: !!made.continueWithResults,
    shell_needed: !!made.shellNeeded,
    plan_applied: made.planApplied ?? 0,
    // Tickets que esperaban esta respuesta y ya pueden continuar (la cola los vuelve a lanzar).
    resumed: [...(resolved?.resumedIds ?? []), ...(bounced && !waiting ? [ticketId] : []), ...flowNext],
    bounced: made.bounced?.length ?? 0,
    rolled_up: rolled,
    auto_applied: made.autoApplied ?? 0,
    autonomy: level,
    route: { model: plan.tier, effort: plan.effort, complexity: plan.complexity, reason: plan.reason },
    usage: { input_tokens: usage.input, output_tokens: usage.output, cost_usd: usage.cost },
    sandbox: usage.sandbox,
    egress: usage.egress,
    browser: web,
  };
}

/** ¿Puede este equipo ejecutar un plan aprobado? Sin aislamiento (y sin permiso expreso para actuar sin él), no. */
export async function canAct(runtime) {
  try {
    await runtime?.preflight?.({ permissionMode: actionMode() });
    return true;
  } catch {
    return false;
  }
}

/**
 * ¿Necesita el texto (un plan o una respuesta) ejecutar órdenes en la consola de una máquina? Lo dice el agente con un
 * bloque ```shell_local, o se ve porque el plan trae órdenes en un bloque de código de consola (bash, powershell, cmd…).
 */
const SHELL_FENCE = /```(?:shell_local|bash|sh|zsh|shell|console|powershell|pwsh|ps1|ps|cmd|bat|batch)[ \t]*\r?\n/i;
export const needsLocalShell = (text) => SHELL_FENCE.test(String(text ?? ''));

/** Cuándo habló por última vez una persona en la tarea (o se creó): desde ahí se cuentan las vueltas automáticas. */
function lastHumanAt(db, ticketId) {
  const t = db.prepare('SELECT created_at FROM tickets WHERE id = ?').get(ticketId);
  // Una persona: «humano» o el nombre de una cuenta. No cuentan los agentes, Teamit, las reglas ni la autonomía.
  const c = db.prepare("SELECT MAX(created_at) AS at FROM ticket_comments WHERE ticket_id = ? AND (author = 'humano' OR author IN (SELECT username FROM users))").get(ticketId);
  return Math.max(Number(t?.created_at ?? 0), Number(c?.at ?? 0));
}

/**
 * Una nota de Teamit en la conversación de una tarea, pero solo una vez: si ya está dicha desde la última vez que habló una
 * persona, no se repite (así un plan que aquí no se puede ejecutar no llena la tarea de fallos iguales). Devuelve si la puso.
 */
export function sayOnce(db, ticketId, body, at = Date.now(), author = 'Teamit') {
  const since = lastHumanAt(db, ticketId);
  if (db.prepare('SELECT 1 AS x FROM ticket_comments WHERE ticket_id = ? AND body = ? AND created_at >= ?').get(ticketId, body, since)) return false;
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, author, body, at);
  return true;
}

/** Vueltas automáticas seguidas («sigue con los resultados») que aún se permiten sin que intervenga una persona. */
export const MAX_CONTINUATIONS = 4;
export function continuationsLeft(db, ticketId) {
  const n = Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE ticket_id = ? AND enqueued_by = 'resultados' AND enqueued_at >= ?").get(ticketId, lastHumanAt(db, ticketId)).n);
  return Math.max(0, MAX_CONTINUATIONS - n);
}
const pendingChangesOf = (db, ticketId) => !!db.prepare("SELECT 1 AS x FROM connector_actions WHERE source_type = 'ticket' AND source_id = ? AND status = 'proposed'").get(ticketId);

/**
 * Los cambios de una ejecución que sigue un plan aprobado sin consola local: se hacen como aprobados con el plan los que no son
 * críticos ni están bloqueados por quien administra (y que ninguna regla prohíbe). Devuelve cuántos se hicieron.
 */
async function applyPlanChanges(db, vault, ids, approval) {
  const who = String(approval.decided_by ?? 'una persona').replace(/^user:/, '');
  const user = { id: `plan-${approval.id}`, username: `${who} (plan aprobado)`, role: 'admin' };
  let n = 0;
  for (const id of ids) {
    const a = db.prepare("SELECT * FROM connector_actions WHERE id = ? AND status = 'proposed'").get(id);
    if (!a) continue;
    const req = changeRequest(db, a);
    if (req.blocked || req.critical.length || decidePermission(db, req).decision === 'deny') continue;
    try { await applyChange(db, vault, id, user, AUTONOMY_ACCESS); n += 1; } catch { /* queda propuesto: lo verá una persona */ }
  }
  return n;
}

/** Un plan aprobado que no se puede ejecutar aquí: con resultado, a revisión; sin él, bloqueada. Con una nota (una sola vez). */
function actBlocked(db, ticket, agent) {
  if (!['todo', 'in_progress'].includes(ticket.status)) return;
  const done = db.prepare("SELECT 1 AS x FROM runs WHERE ticket_id = ? AND status = 'succeeded'").get(ticket.id);
  const now = Date.now();
  db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(done ? 'review' : 'blocked', now, ticket.id);
  sayOnce(db, ticket.id, getPrompt(db, 'tickets.accion_sin_aislamiento'), now, agent.id);
  logEvent(db, { actor: 'system', type: 'act_unavailable', entity_type: 'ticket', entity_id: ticket.id, project_id: ticket.project_id, detail: { status: done ? 'review' : 'blocked' } });
  try { rollupParents(db, ticket.id, { canAct: false }); } catch { /* el padre se pondrá al día en otra vuelta */ }
}

/** Cancela la ejecucion en curso de un ticket (si la hay). Devuelve true si la cancelo. */
export function cancelRun(ticketId, reason = 'por una persona') {
  let any = false;
  for (const { controller, ticketId: t } of controllers.values()) {
    if (t === ticketId && !controller.signal.aborted) {
      controller.abort(reason);
      any = true;
    }
  }
  return any;
}

/** Aborta todas las ejecuciones vivas (apagado del servidor). Devuelve cuantas. */
export function abortAll(reason = 'apagado del servidor') {
  let n = 0;
  for (const { controller } of controllers.values()) {
    if (!controller.signal.aborted) { controller.abort(reason); n += 1; }
  }
  // Lo que no es un ticket (chat, vigilancias, evaluaciones) no tiene controlador propio: se para aquí.
  for (const c of liveClaude) killTree(c);
  return n;
}

/** Cuántos procesos de Claude Code hay en marcha ahora mismo (para las pruebas y el diagnóstico). */
export const liveClaudeCount = () => liveClaude.size;

export const activeRunCount = () => activeRuns.size;

/**
 * Recupera ejecuciones huerfanas: filas 'running' que ya no estan vivas en este proceso (el servidor se reinicio,
 * se cayo o fallo a mitad). Se marcan como falladas, su ticket pasa a "Bloqueado" con una nota (para que decida una
 * persona en vez de reintentar a ciegas y gastar de nuevo), y si era una consulta se avisa al ticket que esperaba.
 * Los trabajos de la cola que estaban 'running' tambien se cierran. Devuelve cuantas ejecuciones recupero.
 */
export function recoverOrphans(db, now = Date.now()) {
  const stale = db.prepare("SELECT * FROM runs WHERE status = 'running'").all().filter((r) => !activeRuns.has(r.id));
  const msg = 'Interrumpida: el servidor se reinicio o se detuvo durante la ejecucion. Revisa el ticket y vuelve a ejecutarlo si procede.';
  for (const r of stale) {
    db.prepare("UPDATE runs SET status = 'failed', output = ?, finished_at = ? WHERE id = ?").run(msg, now, r.id);
    const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(r.ticket_id);
    if (!t) continue;
    if (t.status === 'in_progress') {
      db.prepare("UPDATE tickets SET status = 'blocked', updated_at = ? WHERE id = ?").run(now, t.id);
      db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, r.agent_id, msg, now);
    }
    resolveConsulta(db, t.id, false, msg);
    logEvent(db, { actor: 'system', type: 'run_orphaned', entity_type: 'run', entity_id: r.id, project_id: t.project_id, detail: { ticket: t.id, agent: r.agent_id } });
  }
  const liveTickets = new Set([...controllers.values()].map((c) => c.ticketId));
  const jobs = db.prepare("SELECT id, ticket_id FROM jobs WHERE status = 'running'").all().filter((j) => !liveTickets.has(j.ticket_id));
  for (const j of jobs) db.prepare("UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run('Interrumpido por reinicio del servidor', now, j.id);
  return stale.length;
}

/** Comprueba sin gastar nada si un ticket se puede ejecutar ahora (para que el latido no encole lo que va a fallar). */
export function runnable(db, ticket, env = process.env) {
  try {
    assertCanRun(db, ticket, env);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(ticket.assignee_id);
  if (!agent || agent.retired_at) return { ok: false, reason: 'agente retirado o inexistente' };
  // Plan de Claude agotado: el trabajo automático espera a que se renueve en vez de fallar ticket a ticket.
  const hold = subscriptionHold(Date.now(), env);
  if (hold) return { ok: false, reason: holdMessage(hold) };
  const b = budgetStatus(db, agent, ticket.project_id ?? 'general', env);
  if (b.limited && b.remaining <= 0.0001) return { ok: false, reason: `presupuesto agotado (${b.scope})` };
  return { ok: true };
}

/** SLA por prioridad desde TEAMIT_SLA_HOURS ("urgent:4,high:24,medium:72,low:168"). null = sin SLA por defecto. */
export function slaHours(priority, env = process.env) {
  const map = Object.fromEntries(String(env.TEAMIT_SLA_HOURS ?? '').split(',').map((x) => x.trim().split(':')).filter((p) => p.length === 2).map(([k, v]) => [k, Number(v)]));
  const h = map[priority];
  return Number.isFinite(h) && h > 0 ? h : null;
}

/** Marca (una sola vez) los tickets abiertos cuya fecha limite ya paso: comentario, evento y aviso. Devuelve cuantos. */
export function escalateOverdue(db, now = Date.now()) {
  const rows = db.prepare("SELECT * FROM tickets WHERE status != 'done' AND due_at IS NOT NULL AND due_at < ? AND sla_breached_at IS NULL").all(now);
  for (const t of rows) {
    db.prepare('UPDATE tickets SET sla_breached_at = ? WHERE id = ?').run(now, t.id);
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, 'sistema', `SLA vencido: la fecha limite era ${new Date(t.due_at).toISOString().slice(0, 16).replace('T', ' ')} UTC.`, now);
    logEvent(db, { actor: 'system', type: 'sla_breached', entity_type: 'ticket', entity_id: t.id, project_id: t.project_id, detail: { due_at: t.due_at, priority: t.priority } });
  }
  return rows.length;
}

/**
 * Un paso del vigilante (siempre activo, con o sin latido): recupera ejecuciones huerfanas, marca los SLA vencidos y,
 * cada 6 horas, hace el mantenimiento de memoria y subagentes.
 */
let lastMaintenance = 0;
export function watchdogOnce(db, now = Date.now(), { vault = null } = {}) {
  const recovered = recoverOrphans(db, now);
  const overdue = escalateOverdue(db, now);
  if (vault) {
    // Caducidades y credenciales sin rotar: un aviso por secreto y dia (nunca con valores).
    const h = vault.health(now);
    for (const [type, names] of [['secret_expired', h.expired], ['secret_expiring', h.expiring], ['secret_stale', h.stale], ['secret_reauth', h.reauth ?? []]]) {
      for (const name of names) logEvent(db, { actor: 'system', type, entity_type: 'secret', entity_id: name, detail: { secret: name }, dedupeMs: 86_400_000 });
    }
    try { vault.sweep(); } catch { /* limpieza best-effort */ }
    // Inicios de sesion (OAuth) en uso: se renuevan antes de caducar; si el proveedor ya no los acepta, la Bandeja lo avisa.
    if (typeof vault.refreshDue === 'function') vault.refreshDue({ within: 600_000 }).catch(() => {});
  }
  if (now - lastMaintenance > 6 * 3_600_000) {
    lastMaintenance = now;
    try { runMaintenance(db, now); } catch { /* el mantenimiento nunca debe parar al vigilante */ }
  }
  return { recovered, overdue };
}

export function startWatchdog(db, intervalMs = 60_000, opts = {}) {
  let reaping = false;
  const timer = setInterval(() => {
    try { watchdogOnce(db, Date.now(), opts); } catch { /* idem */ }
    // Barrendero de maquinas: destruye las caducadas (una pasada a la vez; un fallo se reintenta en la siguiente vuelta).
    if (opts.vms && !reaping) { reaping = true; opts.vms.reap().catch(() => {}).finally(() => { reaping = false; }); }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Mantenimiento sin modelo: decaimiento de memoria y retirada de subagentes inactivos. */
export function runMaintenance(db, now = Date.now()) {
  const memory = maintainMemory(db, now);
  const retired = expireIdleSubagents(db, now);
  pruneCaptures(db, now);
  if (memory.decayed || retired.length) {
    logEvent(db, { actor: 'system', type: 'maintenance', detail: { ...memory, retired_subagents: retired.length } });
  }
  return { ...memory, retired_subagents: retired.length };
}

/**
 * Un paso del latido: recupera ejecuciones huerfanas y encola los tickets "Por hacer" con agente que se pueden
 * ejecutar. Un ticket cuyo ultimo trabajo fallo hace menos de `backoffMs` no se vuelve a encolar (evita reintentar
 * sin parar algo que falla). La cola limita la concurrencia y ejecuta como mucho un ticket por agente a la vez.
 */
export function heartbeatOnce(db, worker, { backoffMs = 5 * 60_000, now = Date.now() } = {}) {
  recoverOrphans(db, now);
  const rows = db
    .prepare("SELECT * FROM tickets WHERE status = 'todo' AND assignee_id IS NOT NULL ORDER BY created_at")
    .all();
  let enqueued = 0;
  for (const t of rows) {
    if (!runnable(db, t).ok) continue;
    const failed = db.prepare("SELECT finished_at FROM jobs WHERE ticket_id = ? AND status = 'failed' ORDER BY finished_at DESC LIMIT 1").get(t.id);
    if (failed && now - failed.finished_at < backoffMs) continue;
    const r = worker.enqueue(t.id, 'system');
    if (!r.existing) enqueued += 1;
  }
  return enqueued;
}

/** Latido periodico (TEAMIT_AUTORUN=1): encola lo que se puede ejecutar. */
export function startHeartbeat(db, worker, intervalMs = 30_000) {
  const tick = () => {
    // Con la sesión de Claude caducada no se arranca nada: cada ticket fallaría igual (se reanuda al volver a conectar).
    if (aiPaused()) return;
    try { heartbeatOnce(db, worker); } catch { /* un fallo no debe parar el latido */ }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export { parseBlock };
