import { availableConnectors } from '../connectors.js';
import { isGestionWrite } from '../gestion_guard.js';
import { isHubDesignWrite } from '../design_hub.js';
import { classifyTool, decide, toolForClassify } from '../permissions.js';
import { getPrompt } from '../prompts.js';
import { resolveArgs } from './remote.js';
import { isTenantWrite } from './audit_tools.js';
import { MCP_AGENT_ID, autoWrite, isNative, isPinned, mcpEnabled, mcpOf, resolveCommand, toolsOf, validateSpec } from './registry.js';

/**
 * Conectores «nativos»: en vez de que Teamit haga las llamadas, se le entregan los conectores a Claude Code
 * (`--mcp-config` + `--allowedTools`) y el agente los usa mientras trabaja. Reglas:
 *  - entran TODOS los conectores activos y revisados del proyecto, para cualquier agente (no hay listas por agente), y de
 *    cada uno solo las herramientas con política «allow» (consulta). Todo lo demás lo deniega Claude Code: en `-p`, lo que no está permitido no se ejecuta;
 *  - si el interruptor de escritura está encendido (y quien llama lo admite con `write`), entran también las marcadas
 *    como «cambio» (approve), salvo las que declaran borrar o destruir, que siempre piden aprobación;
 *  - las credenciales salen del Vault y viajan como variables de entorno del proceso (el fichero de configuración
 *    solo lleva referencias `${VAR}`), nunca en la línea de comandos;
 *  - los conectores de la cuenta de Claude Code (los de claude.ai) no llevan configuración: ya los conoce Claude Code,
 *    y aquí solo se permite el nombre de sus herramientas;
 *  - las credenciales se piden al Vault en nombre del agente que trabaja (`agentId`): si una persona limitó TODAS las
 *    credenciales de un conector a otros agentes, ese conector no entra en esta ejecución (es la única forma de acotarlo).
 */

const SAFE = /^[A-Za-z0-9_-]+$/;
const identity = (t) => t;
const noop = () => {};

/** Tokens (aproximados) de la definición de una herramienta tal como le llega al modelo. */
export const defTokens = (t) => Math.ceil((String(t.name ?? '').length + String(t.description ?? '').length + JSON.stringify(t.input_schema ?? t.raw_schema ?? {}).length + 60) / 3.5);

/** Nombre con el que Claude Code expone una herramienta de un servidor MCP. */
export const nativeToolName = (server, tool) => `mcp__${String(server).replace(/[^A-Za-z0-9_-]/g, '_')}__${tool}`;

function winShim(command, args, platform) {
  if (platform !== 'win32') return { command, args };
  const lower = command.toLowerCase();
  if (/\.(cmd|bat)$/.test(lower) || ['npx', 'npm', 'pnpm', 'yarn', 'bunx', 'uvx'].includes(lower)) return { command: 'cmd', args: ['/c', command, ...args] };
  return { command, args };
}

/**
 * ¿Hay una regla «permitir» vigente (y no crítica) para esta escritura de diseño del hub, para este agente y proyecto?
 * Solo escrituras de diseño (set_*, crear_proyecto, crear_cliente…): nunca borrar, ni Gestión, ni tenants.
 */
// Lo que escribe el flujo de entrega en el hub (etapas 2 a 4): el cliente, el proyecto y sus secciones. Solo documentos de diseño.
export const DELIVERY_HUB_WRITE = /^[a-z]+_(set_[a-z0-9_]+|crear_proyecto|crear_cliente|nueva_version|asignar_cliente)$|^vincular_cliente$/;
/** En una tarea del flujo de entrega, las escrituras de diseño del hub van sin aprobación (no tocan sistemas del cliente). */
export const deliveryAllows = (row, t) => isHubDesignWrite(t.name) && DELIVERY_HUB_WRITE.test(t.name) && !t.destructive && !isGestionWrite(row, t.name);

export function ruleAllowsDesignWrite(db, row, t, { projectId = null, agentId = null } = {}) {
  if (!isHubDesignWrite(t.name) || t.destructive || isGestionWrite(row, t.name)) return false;
  try {
    const critical = classifyTool(toolForClassify(db, row.id, t.name));
    return decide(db, { kind: 'tool', agentId, projectId, connectorId: row.id, tool: t.name, target: null, critical, blocked: null }).decision === 'allow';
  } catch { return false; }
}

/**
 * Prepara lo que hay que pasarle a Claude Code para un proyecto. Devuelve null si no hay nada que usar.
 * { config, strict, allowedTools, env, redact, cleanup, servers, index, skipped }
 */
export async function nativeMcp({ db, vault = null, projectId = 'general', runId = 'run', write = true, platform = process.platform, agentId = MCP_AGENT_ID, only = null, exclude = null, delivery = false }) {
  if (!mcpEnabled()) return null;
  const canWrite = write && autoWrite(db);
  const servers = [];
  const skipped = [];
  const mcpServers = {};
  const env = {};
  const allowedTools = [];
  const index = new Map();
  const redactors = [];
  const cleanups = [];
  let strict = true;
  let n = 0;
  const bound = vault?.list ? vault.list() : [];

  for (const c of availableConnectors(db, projectId).filter((x) => x.type === 'mcp')) {
    // `only`: solo estos conectores (cuando todos juntos no caben, se entregan solo los que hacen falta).
    if (only && !only.has(c.id)) continue;
    // `exclude`: estos no (p. ej. uno cuya conexión ha caducado: el chat sigue sin él).
    if (exclude?.has(c.id)) continue;
    const row = db.prepare('SELECT * FROM connectors WHERE id = ?').get(c.id);
    if (!row?.enabled) continue;
    const m = mcpOf(row);
    // Lo que escribe en el tenant de un cliente nunca va directo: siempre lo propone el agente y lo aprueba una persona.
    // Lo que escribe en Gestión tampoco: lo propone el agente y lo confirma una persona, siempre.
    // Las escrituras de diseño del hub con una regla «permitir» vigente (las deja «Preparar el equipo»: solo tocan documentos de
    // diseño) se usan directamente: así un agente rellena el diseño sin cinco propuestas por vuelta.
    const tools = toolsOf(db, row.id).filter((t) => SAFE.test(t.name) && !isTenantWrite(t.name) && !isGestionWrite(row, t.name)
      && (t.policy === 'allow' || (canWrite && t.policy === 'approve' && !t.destructive && t.decided) || (t.policy === 'approve' && ((delivery && deliveryAllows(row, t)) || ruleAllowsDesignWrite(db, row, t, { projectId, agentId })))));
    if (!tools.length) continue;

    let server;
    if (isNative(row)) {
      server = m.server;
      strict = false; // los conectores de la cuenta solo existen si Claude Code carga su propia configuración
    } else {
      if (!isPinned(row)) { skipped.push({ name: row.name, reason: 'el comando cambió desde que se revisó' }); continue; }
      const spec = validateSpec(m);
      if (spec.cwd) { skipped.push({ name: row.name, reason: 'necesita una carpeta de trabajo propia' }); continue; }
      server = m.slug;
      const secretEnv = {};
      const mine = bound.filter((s) => s.connector_id === row.id && s.enabled !== false);
      if (mine.length && mine.every((s) => Array.isArray(s.agent_ids) && s.agent_ids.length && !s.agent_ids.includes(agentId))) {
        skipped.push({ name: row.name, reason: 'sus credenciales están limitadas a otros agentes' });
        continue;
      }
      if (vault) {
        const r = await vault.forRun({ projectId: projectId ?? row.project_id ?? 'general', agentId, mode: 'plan', connectorIds: [row.id], runId: `${runId}-${row.id}`, ticketId: null });
        for (const [k, v] of Object.entries(r.env ?? {})) {
          const ref = `TMCP_${n}_${k}`;
          env[ref] = v;
          secretEnv[k] = `\${${ref}}`;
        }
        if (r.redact) redactors.push(r.redact);
        if (r.cleanup) cleanups.push(r.cleanup);
      }
      const cmd = winShim(resolveCommand(spec.command), resolveArgs(spec.args), platform);
      mcpServers[server] = { command: cmd.command, args: cmd.args, env: { ...spec.env, ...secretEnv } };
      n += 1;
    }
    for (const t of tools) {
      const full = nativeToolName(server, t.name);
      allowedTools.push(full);
      index.set(full, { connector_id: row.id, connector_name: row.name, tool: t.name, write: t.policy === 'approve' });
    }
    servers.push({
      id: row.id, slug: m.slug, server, name: row.name, description: m.description ?? '', account: isNative(row),
      // Lo que ocuparían sus definiciones en el contexto si se cargaran todas (nombre, descripción y esquema).
      est_tokens: tools.reduce((n, t) => n + defTokens(t), 0),
      tools: tools.map((t) => ({ name: t.name, full: nativeToolName(server, t.name), description: t.description.slice(0, 200), write: t.policy === 'approve' })),
    });
  }
  if (!servers.length) { for (const fn of cleanups) fn(); return null; }
  return {
    config: JSON.stringify({ mcpServers }),
    strict, allowedTools, env, servers, index, skipped, writes: servers.some((s) => s.tools.some((t) => t.write)),
    est_tokens: servers.reduce((n, s) => n + s.est_tokens, 0),
    redact: redactors.length ? (t) => redactors.reduce((acc, fn) => fn(acc), t) : identity,
    cleanup: cleanups.length ? () => { for (const fn of cleanups.splice(0)) fn(); } : noop,
  };
}

// Lo que puede ocupar en el prompt la lista de herramientas (unos 6.000 tokens). Un solo conector puede traer cientos de
// herramientas: listarlas todas con su descripción ocupaba decenas de miles de tokens en cada llamada.
export const PROMPT_TOOLS_CHARS = 24_000;

/**
 * Líneas para el prompt: qué sistemas puede usar el agente por su cuenta. Se listan sus herramientas con descripción
 * mientras quepan en `maxChars` (primero los conectores de `first`, los que más encajan con el encargo); del resto solo
 * se dice qué sistema es y cuántas herramientas tiene: el agente las encuentra con la búsqueda de herramientas.
 */
export function nativePromptLines(mcp, { maxChars = PROMPT_TOOLS_CHARS, first = null } = {}) {
  if (!mcp?.servers.length) return [];
  const rank = (s) => { const i = first ? [...first].indexOf(s.id) : -1; return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
  const ordered = first ? [...mcp.servers].sort((a, b) => rank(a) - rank(b)) : mcp.servers;
  let used = 0;
  let compact = 0;
  const listed = ordered.flatMap((s) => {
    const head = `- ${s.name}${s.description ? ` — ${String(s.description).slice(0, 300)}` : ''}`;
    const full = s.tools.map((t) => `    · ${t.full} [${t.write ? 'CAMBIO' : 'consulta'}]${t.description ? `: ${t.description}` : ''}`);
    const size = head.length + full.reduce((n, l) => n + l.length + 1, 0);
    if (used + size <= maxChars) { used += size; return [head, ...full]; }
    // No cabe con detalle: el sistema, cuántas herramientas tiene y cómo se llaman (por el prefijo).
    compact += 1;
    const t0 = s.tools[0];
    const prefix = t0 ? t0.full.slice(0, t0.full.length - t0.name.length) : '';
    const line = `${head} (${s.tools.length} herramientas${prefix ? `, nombres ${prefix}…` : ''}; búscalas por palabra clave con ToolSearch)`;
    used += line.length;
    return [line];
  });
  return [
    'Sistemas reales de la empresa que puedes usar por tu cuenta con tus herramientas:',
    ...listed,
    ...(compact ? ['Hay más herramientas de las que aquí se detallan: si no ves la que necesitas, búscala con ToolSearch (por ejemplo, «intune proyecto» o «tickets») antes de decir que no existe.'] : []),
    getPrompt(null, 'conectores.uso'),
    mcp.writes
      ? getPrompt(null, 'conectores.cambios_autorizados')
      : getPrompt(null, 'conectores.solo_consulta'),
  ];
}
