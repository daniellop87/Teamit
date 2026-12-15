import { createHash, randomUUID } from 'node:crypto';
import { isGestionWrite } from '../gestion_guard.js';
import { RunError } from '../errors.js';
import { availableConnectors } from '../connectors.js';
import { logEvent } from '../events.js';
import { McpClient, McpError, formatToolResult } from './client.js';
import { isSensitiveName } from './desktop.js';
import { validWebLinks } from './weblinks.js';
import { isRemoteSpec, remoteUrlOf, resolveArgs } from './remote.js';
import { auditPolicy, isAuditSpec, isTenantWrite } from './audit_tools.js';

/**
 * Conectores MCP (los servidores de Claude Desktop) registrados en Teamit.
 * Son filas de `connectors` con type 'mcp' y config.mcp = { command, args, env, ... }.
 * Registrar uno equivale a poder ejecutar un programa en este equipo, así que:
 *  - solo lo hacen los administradores;
 *  - lo que se ejecuta queda fijado por una huella (spec_hash) al revisar sus herramientas: si el comando cambia
 *    después, no se ejecuta hasta volver a revisarlo;
 *  - cada herramienta tiene una política (off / allow / approve) y por defecto no se usa ninguna que pueda escribir.
 */

export class McpConfigError extends RunError {}

export const POLICIES = ['off', 'allow', 'approve'];
export const MCP_AGENT_ID = 'it-manager';
export const mcpEnabled = (env = process.env) => env.TEAMIT_MCP_DISABLED !== '1';

const identity = (t) => t;
const noop = () => {};
const sha = (text) => createHash('sha256').update(text).digest('hex');

export function slugify(text) {
  return String(text).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'conector';
}

/** El programa de Node que ya ejecuta Teamit sirve para los servidores `node`, vengan de donde vengan. */
export const resolveCommand = (command) => (/^node(\.exe)?$/i.test(command) ? process.execPath : command);

// ------------------------------------------------------------------ especificación y huella

export function validateSpec(spec) {
  const bad = (m) => { throw new McpConfigError(m, 400); };
  if (!spec || typeof spec !== 'object') bad('Falta la configuración del conector');
  if (typeof spec.command !== 'string' || !spec.command.trim() || spec.command.length > 500 || /[\0\r\n]/.test(spec.command)) bad('command debe ser un texto de 1 a 500 caracteres');
  const args = spec.args ?? [];
  if (!Array.isArray(args) || args.length > 50 || args.some((a) => typeof a !== 'string' || a.length > 2000 || a.includes('\0'))) bad('args debe ser una lista de hasta 50 textos');
  const env = spec.env ?? {};
  if (typeof env !== 'object' || Array.isArray(env) || Object.keys(env).length > 50) bad('env debe ser un objeto de hasta 50 variables');
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || k.toUpperCase().startsWith('TEAMIT_')) bad(`Nombre de variable no válido: ${k}`);
    if (typeof v !== 'string' || v.length > 4000) bad(`El valor de ${k} debe ser un texto`);
    if (isSensitiveName(k)) bad(`${k} parece una credencial: guárdala en el Vault, no en la configuración del conector`);
  }
  if (spec.cwd != null && (typeof spec.cwd !== 'string' || spec.cwd.length > 500 || spec.cwd.includes('\0'))) bad('cwd no es válido');
  return { command: spec.command.trim(), args: [...args], env: { ...env }, cwd: spec.cwd || null };
}

export const specHash = (s) => sha(JSON.stringify([s.command, s.args, Object.entries(s.env).sort(), s.cwd ?? null]));

const parseConfig = (c) => { try { return JSON.parse(c.config); } catch { return {}; } };
export const mcpOf = (c) => parseConfig(c).mcp ?? {};
/** Conector de la cuenta de Claude Code (p. ej. los de claude.ai): no lo arranca Teamit, lo usa Claude Code directamente. */
export const isNative = (c) => mcpOf(c).native === true;

// ------------------------------------------------------------------ interruptor de escritura

/**
 * «Los agentes pueden hacer cambios sin pedir aprobación.» Apagado por defecto. Con él encendido, las herramientas
 * marcadas como «cambio» (política approve) pasan a usarse directamente; las que declaran borrar o destruir siguen
 * pidiendo aprobación siempre.
 */
export function autoWrite(db) {
  try { return db.prepare("SELECT value FROM app_settings WHERE key = 'mcp_auto_write'").get()?.value === '1'; } catch { return false; }
}
export function setAutoWrite(db, on, actor = 'system') {
  db.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES ('mcp_auto_write', ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
    .run(on ? '1' : '0', Date.now(), actor);
  logEvent(db, { actor, type: on ? 'mcp_auto_write_on' : 'mcp_auto_write_off', entity_type: 'settings', entity_id: 'mcp_auto_write', detail: {} });
  return autoWrite(db);
}

function patchMcp(db, connectorId, fn) {
  const c = db.prepare('SELECT config FROM connectors WHERE id = ?').get(connectorId);
  const config = JSON.parse(c.config);
  config.mcp = fn(config.mcp ?? {});
  db.prepare('UPDATE connectors SET config = ? WHERE id = ?').run(JSON.stringify(config), connectorId);
}

/**
 * Anota lo que pasó al usar las herramientas de cada conector: si su sistema rechazó la credencial (401/403…), el conector
 * queda marcado («Credencial rechazada» en Integraciones) hasta que una llamada vuelva a ir bien o se pegue otra credencial.
 */
export function noteToolHealth(db, toolCalls = []) {
  const by = new Map();
  for (const t of toolCalls) {
    if (!t?.connector_id) continue;
    const s = by.get(t.connector_id) ?? { failed: null, ok: false };
    if (t.auth_failed && !s.failed) s.failed = t;
    if (t.status === 'ok') s.ok = true;
    by.set(t.connector_id, s);
  }
  for (const [id, s] of by) {
    if (!db.prepare('SELECT 1 FROM connectors WHERE id = ?').get(id)) continue;
    if (s.failed) {
      patchMcp(db, id, (m) => ({ ...m, auth_error: { at: Date.now(), tool: cleanText(s.failed.tool, 80), detail: cleanText(String(s.failed.preview ?? '').replace(/\s+/g, ' '), 200) } }));
    } else if (s.ok) {
      patchMcp(db, id, (m) => { if (!m.auth_error) return m; const { auth_error, ...rest } = m; return rest; });
    }
  }
}

/** Guarda los enlaces web de una integración ({tipo: 'https://…/{id}'}); los que no son válidos se descartan. */
export function setWebLinks(db, connectorId, raw) {
  const links = validWebLinks(raw);
  patchMcp(db, connectorId, (m) => ({ ...m, web_links: links }));
  return getMcp(db, connectorId);
}

/** Al pegar una credencial nueva se olvida el rechazo anterior: la próxima llamada dirá si vale. */
export function clearAuthError(db, connectorId) {
  patchMcp(db, connectorId, (m) => { if (!m.auth_error) return m; const { auth_error, ...rest } = m; return rest; });
}

export function getMcp(db, id) {
  const c = db.prepare('SELECT * FROM connectors WHERE id = ?').get(id);
  if (!c || c.type !== 'mcp') throw new McpConfigError('Conector MCP no encontrado', 404);
  return c;
}

export const toolsOf = (db, connectorId) =>
  db.prepare('SELECT * FROM mcp_tools WHERE connector_id = ? ORDER BY name').all(connectorId)
    .map((t) => ({ ...t, read_only: !!t.read_only, destructive: !!t.destructive, decided: !!t.decided, input_schema: JSON.parse(t.input_schema) }));

/** ¿Lo que hay guardado es lo mismo que se revisó? Sin revisión previa, tampoco. */
export function isPinned(connector) {
  const m = mcpOf(connector);
  if (!m.spec_hash || typeof m.command !== 'string') return false;
  try { return specHash(validateSpec(m)) === m.spec_hash; } catch { return false; }
}

// ------------------------------------------------------------------ alta

function uniqueSlug(db, base) {
  const taken = new Set(db.prepare("SELECT config FROM connectors WHERE type = 'mcp'").all().map((r) => mcpOf(r).slug));
  let slug = base, n = 2;
  while (taken.has(slug)) slug = `${base}-${n++}`;
  return slug;
}

export function registerMcp(db, { name, description = '', spec, scope = 'shared', project_id = null, source = 'manual', source_id = null, needs = [], preset = null }, actor = 'system') {
  const clean = validateSpec(spec);
  const title = typeof name === 'string' ? name.trim() : '';
  if (!title || title.length > 100) throw new McpConfigError('name es obligatorio (máximo 100 caracteres)', 400);
  if (!['shared', 'project'].includes(scope)) throw new McpConfigError('scope debe ser "shared" o "project"', 400);
  if (scope === 'project' && !db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(project_id)) throw new McpConfigError('Proyecto no encontrado', 404);
  const id = randomUUID();
  const slug = uniqueSlug(db, slugify(title));
  const config = {
    mcp: {
      ...clean, slug, description: String(description).slice(0, 500), source, source_id, ...(preset ? { preset: String(preset).slice(0, 40) } : {}),
      needs: needs.map((n) => ({ env: String(n.env), label: String(n.label ?? n.env).slice(0, 100) })).slice(0, 50),
    },
  };
  db.prepare('INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?)')
    .run(id, title, 'mcp', scope, scope === 'project' ? project_id : null, JSON.stringify(config), Date.now());
  logEvent(db, { actor, type: 'mcp_registered', entity_type: 'connector', entity_id: id, project_id: scope === 'project' ? project_id : null, detail: { name: title, source, command: clean.command } });
  return getMcp(db, id);
}

// ------------------------------------------------------------------ credenciales (Vault)

async function envFor({ vault, connector, projectId, mode, runId }) {
  if (!vault) return { env: {}, redact: identity, cleanup: noop };
  const r = await vault.forRun({ projectId: projectId ?? connector.project_id ?? 'general', agentId: MCP_AGENT_ID, mode, connectorIds: [connector.id], runId, ticketId: null });
  return { env: r.env ?? {}, redact: r.redact ?? identity, cleanup: r.cleanup ?? noop };
}

/** Guarda en el Vault los datos sensibles de un conector (solo escritura: nunca se leen de vuelta). */
export function storeSecrets(vault, connector, secrets, actor = 'system') {
  const out = [];
  const slug = mcpOf(connector).slug;
  for (const [env, value] of Object.entries(secrets)) {
    // El texto cifrado de Claude Desktop no es la credencial: guardarlo haría que el conector fallara (401/403).
    if (/^__encrypted__:/.test(String(value))) { out.push({ env, stored: false, reason: 'Claude Desktop la guarda cifrada: pégala en Teamit' }); continue; }
    let name = `mcp-${slug}-${env.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(0, 60);
    try {
      let n = 2;
      const existing = new Set(vault.list().map((s) => s.name));
      const base = name;
      while (existing.has(name)) name = `${base}-${n++}`;
      vault.create({
        name, description: `Credencial del conector «${connector.name}»`, type: 'generic', level: 'read',
        scope: connector.scope === 'shared' ? 'global' : 'project', project_id: connector.project_id,
        connector_id: connector.id, fields: { value: String(value) }, env_map: [{ env, field: 'value' }],
      }, actor);
      out.push({ env, stored: true, name });
    } catch (err) {
      out.push({ env, stored: false, reason: String(err.message).slice(0, 200) });
    }
  }
  return out;
}

// ------------------------------------------------------------------ descubrir herramientas

const cleanText = (t, max) => String(t ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

export async function discoverTools(db, vault, connectorId, { timeoutMs = 30_000, actor = 'system', hostEnv } = {}) {
  if (!mcpEnabled()) throw new McpConfigError('Los conectores MCP están desactivados en este servidor (TEAMIT_MCP_DISABLED)', 409);
  const connector = getMcp(db, connectorId);
  if (isNative(connector)) throw new McpConfigError('Este conector es de la cuenta de Claude Code: sus herramientas se actualizan con «Buscar en Claude Code»', 400);
  const spec = validateSpec(mcpOf(connector));
  const secrets = await envFor({ vault, connector, mode: 'plan', runId: `mcp-discover-${connectorId}` });
  const client = new McpClient({ command: resolveCommand(spec.command), args: resolveArgs(spec.args), env: { ...spec.env, ...secrets.env }, cwd: spec.cwd, timeoutMs, ...(hostEnv ? { hostEnv } : {}) });
  let found, server, log = '';
  // Lo que el conector escribe en su salida de errores explica por qué ofrece menos herramientas de las esperadas
  // (p. ej. «no se pudieron leer las herramientas de la CMDB: 401»). Se guarda el final, con las credenciales tapadas.
  const tail = () => secrets.redact(String(client.stderr ?? '').trim()).slice(-800);
  try {
    await client.start();
    found = await client.listTools();
    server = client.serverInfo;
  } catch (err) {
    await client.close().catch(noop);
    const said = tail();
    patchMcp(db, connectorId, (m) => ({ ...m, last_discovery: { at: Date.now(), ok: false, error: secrets.redact(String(err.message)).slice(0, 300), ...(said ? { log: said } : {}) } }));
    throw new McpConfigError(`No se pudo consultar el conector: ${secrets.redact(String(err.message)).slice(0, 300)}`, 502);
  } finally {
    await client.close().catch(noop);
    log = tail();
    secrets.cleanup();
  }

  const before = new Map(toolsOf(db, connectorId).map((t) => [t.name, t]));
  const changed = [];
  const audit = isAuditSpec(mcpOf(connector));
  const upsert = db.prepare(
    `INSERT INTO mcp_tools (connector_id, name, description, read_only, destructive, input_schema, policy, decided, discovered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (connector_id, name) DO UPDATE SET description = excluded.description, read_only = excluded.read_only,
       destructive = excluded.destructive, input_schema = excluded.input_schema, policy = excluded.policy, decided = excluded.decided, discovered_at = excluded.discovered_at`,
  );
  const now = Date.now();
  db.exec('BEGIN');
  try {
    const names = new Set();
    for (const t of found) {
      const name = cleanText(t.name, 128);
      if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name) || names.has(name)) continue;
      names.add(name);
      const ann = t.annotations && typeof t.annotations === 'object' ? t.annotations : {};
      const readOnly = ann.readOnlyHint === true ? 1 : 0;
      const destructive = ann.destructiveHint === true ? 1 : 0;
      const description = cleanText(t.description, 1000);
      const schema = JSON.stringify(t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : {}).slice(0, 20_000);
      const old = before.get(name);
      // El panel de auditorías M365: sus políticas vienen dadas por el nombre (consultas solas, el resto con aprobación).
      let policy = old ? old.policy : audit ? auditPolicy(name) : (readOnly ? 'allow' : 'off');
      let decided = old ? (old.decided ? 1 : 0) : 0;
      if (old && policy !== 'off') {
        // Una herramienta que cambia de descripción, de parámetros o de naturaleza vuelve a revisarse (nunca se hereda la confianza):
        // queda en «No usar» como decisión tomada, para que activar el conector no la vuelva a poner en uso sin que nadie la mire.
        const same = old.description === description && JSON.stringify(old.input_schema) === schema && old.read_only === !!readOnly && old.destructive === !!destructive;
        if (!same) { policy = 'off'; decided = 1; changed.push(name); }
        if (policy === 'allow' && destructive) { policy = 'off'; decided = 1; }
      }
      // Lo que escribe en el tenant de un cliente nunca se usa sin aprobación, lo declare como lo declare el servidor.
      if (policy === 'allow' && isTenantWrite(name)) { policy = 'approve'; decided = 1; }
      // Y lo que escribe en Gestión, igual: lo confirma siempre una persona.
      if (policy === 'allow' && isGestionWrite(connector, name)) { policy = 'approve'; decided = 1; }
      upsert.run(connectorId, name, description, readOnly, destructive, schema, policy, decided, now);
    }
    db.prepare(`DELETE FROM mcp_tools WHERE connector_id = ? AND name NOT IN (${[...names].map(() => '?').join(',') || "''"})`).run(connectorId, ...names);
    patchMcp(db, connectorId, (m) => ({
      ...m, spec_hash: specHash(spec), last_discovery: { at: now, ok: true, tools: names.size, server: { name: cleanText(server?.name, 80), version: cleanText(server?.version, 40) }, changed, ...(log ? { log } : {}) },
    }));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  logEvent(db, { actor, type: 'mcp_discovered', entity_type: 'connector', entity_id: connectorId, project_id: connector.project_id, detail: { tools: found.length, changed } });
  // Si ya está activo, las herramientas nuevas entran con lo recomendado: activar un conector es darle acceso a todo el equipo.
  const defaults = getMcp(db, connectorId).enabled ? applyDefaults(db, connectorId, { actor }) : null;
  return { tools: toolsOf(db, connectorId), changed, ...(defaults ? { defaults } : {}) };
}

export function setToolPolicy(db, connectorId, toolName, policy, { confirm = false, actor = 'system' } = {}) {
  const connector = getMcp(db, connectorId);
  if (!POLICIES.includes(policy)) throw new McpConfigError('policy debe ser off, allow o approve', 400);
  const tool = db.prepare('SELECT * FROM mcp_tools WHERE connector_id = ? AND name = ?').get(connectorId, toolName);
  if (!tool) throw new McpConfigError('Herramienta no encontrada: lista las herramientas del conector primero', 404);
  if (policy === 'allow' && tool.destructive) throw new McpConfigError('Una herramienta que declara borrar o destruir no puede usarse sin aprobación', 409);
  if (policy === 'allow' && isTenantWrite(toolName)) throw new McpConfigError('Esta herramienta escribe en el tenant de un cliente: siempre la aprueba una persona', 409);
  if (policy === 'allow' && isGestionWrite(connector, toolName)) throw new McpConfigError('Esta herramienta escribe en Gestión: siempre la confirma una persona', 409);
  if (policy === 'allow' && !tool.read_only && !confirm) {
    throw new McpConfigError('Esta herramienta no declara ser de solo lectura. Si estás seguro de que solo consulta, confírmalo (confirm: true).', 409);
  }
  db.prepare('UPDATE mcp_tools SET policy = ?, decided = 1 WHERE connector_id = ? AND name = ?').run(policy, connectorId, toolName);
  logEvent(db, { actor, type: 'mcp_policy', entity_type: 'connector', entity_id: connectorId, project_id: connector.project_id, detail: { tool: toolName, policy } });
  return toolsOf(db, connectorId).find((t) => t.name === toolName);
}

export function setMcpEnabled(db, connectorId, enabled, actor = 'system') {
  const connector = getMcp(db, connectorId);
  if (enabled) {
    if (!mcpEnabled()) throw new McpConfigError('Los conectores MCP están desactivados en este servidor', 409);
    if (!isNative(connector) && !isPinned(connector)) throw new McpConfigError('Antes de activarlo hay que listar sus herramientas para revisarlas (y el comando no puede haber cambiado desde entonces)', 409);
  }
  db.prepare('UPDATE connectors SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, connectorId);
  logEvent(db, { actor, type: enabled ? 'mcp_enabled' : 'mcp_disabled', entity_type: 'connector', entity_id: connectorId, project_id: connector.project_id });
  // Activar = que todo el equipo la use: lo que nadie ha clasificado y sigue en «No usar» pasa a lo recomendado.
  if (enabled) applyDefaults(db, connectorId, { actor });
  return getMcp(db, connectorId);
}

// ------------------------------------------------------------------ acciones en masa

// Verbos que, en el nombre de una herramienta, indican que solo consulta o que cambia algo. Solo sirve para proponer una
// clasificación de partida a quien administra: ante la duda (ningún verbo, o los dos), la herramienta se trata como cambio.
// También en español: muchos conectores propios (Gestión, el Diseñador…) nombran así sus herramientas (listar_, ver_, leer_…).
const READ_VERB = /(^|[_-])(search|list|get|read|find|fetch|query|view|show|lookup|describe|count|check|availability|status|whoami|buscar|listar|ver|leer|consultar|obtener|mostrar|describir|contar|comprobar|estado|quien)([_-]|$)/i;
const WRITE_VERB = /(^|[_-])(create|update|delete|remove|send|write|set|add|modify|move|copy|rename|trash|untrash|post|reply|forward|upload|respond|batch|edit|patch|put|insert|drop|run|execute|exec|start|stop|restart|approve|reject|assign|close|open|archive|merge|share|unshare|certify|uncertify|generate|import|export|sync|reset|enable|disable|invite|kick|ban|pay|buy|order|cancel|schedule|crear|editar|borrar|eliminar|actualizar|modificar|escribir|enviar|mandar|responder|asignar|mover|copiar|renombrar|cambiar|fijar|anadir|quitar|importar|exportar|generar|aplicar|cancelar|resolver|solicitar|pedir|comentar|marcar|fusionar|reabrir|convertir|guardar|subir|dar|revocar|activar|desactivar|vincular|desvincular|enlazar|proponer|recoger|sustituir|ejecutar|cerrar|abrir|archivar|compartir|programar|pagar|comprar|invitar|ordenar|registrar|alta|baja|restaurar|valorar|etiquetar|corregir|sincronizar|aprobar|rechazar)([_-]|$)/i;

/** ¿Se puede dejar esta herramienta como «consulta» sin preguntar más? Lo que declara el conector manda sobre el nombre. */
export function looksReadOnly(tool) {
  if (tool.destructive) return false;
  if (tool.read_only) return true;
  return READ_VERB.test(tool.name) && !WRITE_VERB.test(tool.name);
}

/** Política recomendada: lo que solo consulta lo usan solos; todo lo demás es un cambio (pide aprobación). */
export function recommendedPolicy(tool, connector = null) {
  if (isTenantWrite(tool.name)) return 'approve';
  if (connector && isGestionWrite(connector, tool.name)) return 'approve';
  if (connector && isAuditSpec(mcpOf(connector))) return auditPolicy(tool.name);
  return looksReadOnly(tool) ? 'allow' : 'approve';
}

const PRESETS = ['recommended', 'approve', 'off'];

/** Cambia de una vez la política de todas las herramientas de un conector. `onlyOff`: respeta las ya clasificadas. */
export function setAllToolPolicies(db, connectorId, preset, { onlyOff = false, actor = 'system' } = {}) {
  const connector = getMcp(db, connectorId);
  if (!PRESETS.includes(preset)) throw new McpConfigError('preset debe ser recommended, approve u off', 400);
  const out = { allow: 0, approve: 0, off: 0, changed: 0 };
  const update = db.prepare('UPDATE mcp_tools SET policy = ?, decided = 1 WHERE connector_id = ? AND name = ?');
  for (const t of toolsOf(db, connectorId)) {
    const policy = onlyOff && t.policy !== 'off' ? t.policy : preset === 'recommended' ? recommendedPolicy(t, connector) : preset;
    if (policy !== t.policy) out.changed += 1;
    // Lo aplica una persona: queda como decidido (también un «No usar» que ya estaba, si lo elige ahora a propósito).
    if (policy !== t.policy || !t.decided) update.run(policy, connectorId, t.name);
    out[policy] += 1;
  }
  if (out.changed) logEvent(db, { actor, type: 'mcp_policy_bulk', entity_type: 'connector', entity_id: connectorId, project_id: connector.project_id, detail: { preset, only_off: onlyOff, ...out } });
  return out;
}

/**
 * Lo que vale por defecto al activar un conector: TODO el equipo (cada agente y el IT Manager) usa sus herramientas con lo
 * recomendado. Solo toca las que siguen en «No usar» y nadie ha clasificado (decided = 0): lo que una persona eligió, o lo que
 * Teamit apagó para que se vuelva a revisar, se respeta. Las de cambio quedan «con aprobación»; nunca se usan solas.
 * `skip`: nombres que no se tocan. Devuelve { allow, approve, names }.
 */
export function applyDefaults(db, connectorId, { actor = 'system', skip = [] } = {}) {
  const connector = getMcp(db, connectorId);
  const out = { allow: 0, approve: 0, names: [] };
  const update = db.prepare("UPDATE mcp_tools SET policy = ? WHERE connector_id = ? AND name = ? AND policy = 'off' AND decided = 0");
  for (const t of toolsOf(db, connectorId)) {
    if (t.policy !== 'off' || t.decided || skip.includes(t.name)) continue;
    const policy = recommendedPolicy(t, connector);
    update.run(policy, connectorId, t.name);
    out[policy] += 1;
    out.names.push(t.name);
  }
  if (out.names.length) {
    logEvent(db, { actor, type: 'mcp_policy_default', entity_type: 'connector', entity_id: connectorId, project_id: connector.project_id, detail: { allow: out.allow, approve: out.approve, tools: out.names.slice(0, 50) } });
  }
  return out;
}

/**
 * Al arrancar (corrección de una vez, idempotente): los conectores que ya estaban activos reciben lo que vale por defecto en
 * las herramientas que nadie ha clasificado. Antes, activar un conector no las tocaba y se quedaban todas en «No usar», así
 * que ningún agente podía usarlo. Las que Teamit apagó en la última revisión por haber cambiado no se tocan.
 */
export function fillDefaults(db, actor = 'system:arranque') {
  const out = [];
  for (const c of listMcp(db)) {
    if (!c.enabled || !(isNative(c) || isPinned(c))) continue;
    const changed = Array.isArray(mcpOf(c).last_discovery?.changed) ? mcpOf(c).last_discovery.changed : [];
    const r = applyDefaults(db, c.id, { actor, skip: changed });
    if (r.names.length) out.push({ id: c.id, name: c.name, allow: r.allow, approve: r.approve });
  }
  return out;
}

/** ¿Se guardó alguna credencial del conector después de listar sus herramientas? (Con otra credencial puede ofrecer otras.) */
export function credentialsNewer(connector, bound = []) {
  if (isNative(connector)) return false;
  const ld = mcpOf(connector).last_discovery;
  if (!ld?.ok || !ld.at) return false;
  return bound.some((s) => s.connector_id === connector.id && s.enabled !== false && Number(s.updated_at ?? s.created_at ?? 0) > ld.at);
}

/**
 * Al arrancar, en segundo plano: los conectores activos cuya credencial se guardó después de listar sus herramientas se
 * vuelven a listar. Algunos (p. ej. el Diseñador de Migración IT) sin credencial solo ofrecen una herramienta de estado, y
 * el equipo se quedaba sin las demás. Solo los ya revisados y con el mismo comando (la huella): no se ejecuta nada nuevo.
 */
export async function refreshStale(db, vault, { discover = discoverTools, actor = 'system:arranque' } = {}) {
  if (!vault || !mcpEnabled()) return [];
  const bound = vault.list();
  const out = [];
  for (const c of listMcp(db)) {
    if (!c.enabled || isNative(c) || !isPinned(c) || !credentialsNewer(c, bound)) continue;
    try {
      const r = await discover(db, vault, c.id, { actor });
      out.push({ id: c.id, name: c.name, ok: true, tools: r.tools.length });
    } catch (err) {
      out.push({ id: c.id, name: c.name, ok: false, error: String(err.message).slice(0, 200) });
    }
  }
  return out;
}

const RANK = { off: 0, approve: 1, allow: 2 };

/**
 * Dar acceso al equipo a un conector (lo propone el IT Manager y lo aprueba un administrador). Nunca quita acceso:
 *  - si no está revisado, o se guardó una credencial después de revisarlo, vuelve a listar sus herramientas;
 *  - `tools` = 'todas': todas las que estén en «No usar» pasan a lo recomendado (también las que alguien apagó);
 *    una lista: solo esas, y como mínimo a lo recomendado (una de cambio sigue pidiendo aprobación);
 *  - lo activa (y con ello lo que nadie clasificó pasa a lo recomendado).
 * Las destructivas nunca quedan como consulta. Devuelve { enabled, allow, approve, changed, discovered }.
 */
export async function grantAccess(db, vault, connectorId, { tools = 'todas', actor = 'system', discover = discoverTools } = {}) {
  let c = getMcp(db, connectorId);
  let discovered = false;
  if (!isNative(c) && (!isPinned(c) || credentialsNewer(c, vault ? vault.list() : []))) {
    await discover(db, vault, c.id, { actor });
    discovered = true;
    c = getMcp(db, connectorId);
  }
  const all = toolsOf(db, c.id);
  const wanted = tools === 'todas' ? all.filter((t) => t.policy === 'off') : all.filter((t) => tools.includes(t.name));
  if (tools !== 'todas') {
    const missing = tools.filter((n) => !all.some((t) => t.name === n));
    if (missing.length) throw new McpConfigError(`El conector no tiene ${missing.length === 1 ? 'la herramienta' : 'las herramientas'} ${missing.map((n) => `«${n}»`).join(', ')}`, 409);
  }
  const changed = [];
  const update = db.prepare('UPDATE mcp_tools SET policy = ?, decided = 1 WHERE connector_id = ? AND name = ?');
  for (const t of wanted) {
    const rec = recommendedPolicy(t, c);
    if (RANK[rec] <= RANK[t.policy]) continue;
    update.run(rec, c.id, t.name);
    changed.push({ name: t.name, policy: rec });
  }
  if (!c.enabled) setMcpEnabled(db, c.id, true, actor);
  const now = toolsOf(db, c.id);
  const result = {
    enabled: true, discovered, changed,
    allow: now.filter((t) => t.policy === 'allow').length, approve: now.filter((t) => t.policy === 'approve').length, off: now.filter((t) => t.policy === 'off').length,
  };
  logEvent(db, { actor, type: 'mcp_access_granted', entity_type: 'connector', entity_id: c.id, project_id: c.project_id, detail: { tools: tools === 'todas' ? 'todas' : tools.slice(0, 50), changed: changed.length, discovered } });
  return result;
}

/**
 * Acciones sobre varios conectores a la vez (todos, si no se indican):
 *   activate  lista las herramientas de los que aún no se han revisado, clasifica las que estén sin clasificar con lo
 *             recomendado (consultas: las usan solos; el resto: cambio, pide aprobación) y activa el conector.
 *   disable   desactiva los conectores (su clasificación se conserva).
 *   policy    aplica una clasificación a TODAS sus herramientas: recommended, approve (todo pide aprobación) u off.
 * Marcar como consulta herramientas que no declaran ser de solo lectura exige confirmación expresa (confirm).
 * Un conector que falla no detiene a los demás: cada uno lleva su resultado.
 */
export async function bulkConnectors(db, vault, { ids = null, action, preset = 'recommended', confirm = false, actor = 'system', discover = discoverTools } = {}) {
  if (!['activate', 'disable', 'policy'].includes(action)) throw new McpConfigError('action debe ser activate, disable o policy', 400);
  if (action !== 'disable' && !PRESETS.includes(preset)) throw new McpConfigError('preset debe ser recommended, approve u off', 400);
  if (ids !== null && (!Array.isArray(ids) || ids.length > 500 || ids.some((x) => typeof x !== 'string'))) throw new McpConfigError('ids debe ser una lista de conectores', 400);
  const all = listMcp(db);
  const chosen = ids === null ? all : all.filter((c) => ids.includes(c.id));
  if (ids !== null && chosen.length !== new Set(ids).size) throw new McpConfigError('Alguno de los conectores indicados no existe', 404);
  if (action === 'activate' && !mcpEnabled()) throw new McpConfigError('Los conectores MCP están desactivados en este servidor', 409);
  const results = [];
  for (const c of chosen) {
    const r = { id: c.id, name: c.name, ok: true };
    try {
      if (action === 'disable') {
        if (c.enabled) setMcpEnabled(db, c.id, false, actor);
      } else {
        // Sin revisar (o con el comando cambiado desde la revisión): hay que arrancarlo y ver qué ofrece antes de activarlo.
        if (action === 'activate' && !isNative(c) && !isPinned(c)) await discover(db, vault, c.id, { actor });
        const unknown = toolsOf(db, c.id).filter((t) => !t.read_only && (action === 'activate' ? t.policy === 'off' : true) && preset === 'recommended' && recommendedPolicy(t, c) === 'allow');
        if (unknown.length && !confirm) throw new McpConfigError(`Hay ${unknown.length} herramientas que parecen de consulta pero no lo declaran: confirma que quieres que los agentes las usen solos (confirm: true)`, 409);
        Object.assign(r, setAllToolPolicies(db, c.id, preset, { onlyOff: action === 'activate', actor }));
        if (action === 'activate') {
          if (!toolsOf(db, c.id).length) throw new McpConfigError('No ofrece ninguna herramienta', 409);
          if (!getMcp(db, c.id).enabled) setMcpEnabled(db, c.id, true, actor);
        }
      }
    } catch (err) {
      r.ok = false;
      r.error = String(err.message).slice(0, 300);
    }
    r.enabled = !!getMcp(db, c.id).enabled;
    results.push(r);
  }
  return { results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

// ------------------------------------------------------------------ conectores de la cuenta de Claude Code

/**
 * Guarda lo que Claude Code dice tener conectado por su cuenta (p. ej. los conectores de claude.ai): un conector por
 * servidor y sus herramientas, todas en «no usar». Claude Code solo informa de los nombres, no de si una herramienta
 * escribe, así que es la persona quien clasifica cada una. Devuelve { added, updated, new_tools, removed_tools }.
 */
export function syncNative(db, found, actor = 'system') {
  const now = Date.now();
  const existing = new Map(listMcp(db).filter(isNative).map((c) => [mcpOf(c).server, c]));
  const out = { added: [], updated: [], new_tools: 0, removed_tools: 0 };
  db.exec('BEGIN');
  try {
    for (const srv of found.servers.slice(0, 100)) {
      const tools = srv.tools.filter((t) => /^[A-Za-z0-9_-]{1,128}$/.test(t)).slice(0, 500);
      let row = existing.get(srv.name);
      if (!row) {
        const id = randomUUID();
        const title = cleanText(srv.title ?? srv.name, 100) || srv.name;
        const config = { mcp: { native: true, server: srv.name, slug: uniqueSlug(db, slugify(title)), description: 'Conector de la cuenta de Claude Code', source: 'claude-code-account', source_id: srv.name } };
        db.prepare('INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at) VALUES (?, ?, ?, ?, NULL, ?, NULL, 0, ?)')
          .run(id, title, 'mcp', 'shared', JSON.stringify(config), now);
        row = getMcp(db, id);
        out.added.push(title);
      } else out.updated.push(row.name);
      const before = new Set(toolsOf(db, row.id).map((t) => t.name));
      const insert = db.prepare("INSERT INTO mcp_tools (connector_id, name, description, read_only, destructive, input_schema, policy, discovered_at) VALUES (?, ?, '', 0, 0, '{}', 'off', ?) ON CONFLICT (connector_id, name) DO NOTHING");
      for (const t of tools) { if (!before.has(t)) out.new_tools += 1; insert.run(row.id, t, now); }
      const gone = [...before].filter((t) => !tools.includes(t));
      for (const t of gone) db.prepare('DELETE FROM mcp_tools WHERE connector_id = ? AND name = ?').run(row.id, t);
      out.removed_tools += gone.length;
      patchMcp(db, row.id, (m) => ({ ...m, last_discovery: { at: now, ok: true, tools: tools.length, status: cleanText(srv.status, 40) } }));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  logEvent(db, { actor, type: 'mcp_account_synced', entity_type: 'connector', entity_id: null, detail: { servers: found.servers.length, added: out.added } });
  // Las herramientas nuevas de un conector que ya está activo entran con lo recomendado, como al activarlo.
  for (const c of listMcp(db).filter((x) => isNative(x) && x.enabled)) applyDefaults(db, c.id, { actor });
  return out;
}

// ------------------------------------------------------------------ lo que ve y usa el IT Manager

const schemaSummary = (schema) => {
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const req = new Set(Array.isArray(schema?.required) ? schema.required : []);
  return Object.entries(props).slice(0, 12).map(([k, v]) => `${k}${req.has(k) ? '*' : ''}: ${typeof v?.type === 'string' ? v.type : 'any'}`).join(', ');
};

/** Conectores MCP activos y revisados que puede usar un proyecto, con las herramientas que el IT Manager puede usar. */
export function mcpCatalog(db, projectId) {
  if (!mcpEnabled()) return [];
  const out = [];
  for (const c of availableConnectors(db, projectId).filter((x) => x.type === 'mcp')) {
    const row = db.prepare('SELECT * FROM connectors WHERE id = ?').get(c.id);
    if (!isPinned(row)) continue;
    const tools = toolsOf(db, c.id).filter((t) => t.policy !== 'off');
    if (!tools.length) continue;
    const m = mcpOf(row);
    out.push({
      id: c.id, slug: m.slug, name: c.name, description: m.description ?? '',
      tools: tools.map((t) => ({ name: t.name, description: t.description.slice(0, 300), policy: t.policy, schema: schemaSummary(t.input_schema), raw_schema: t.input_schema })),
    });
  }
  return out;
}

/** Sistemas que los agentes pueden usar en un proyecto (importados o de la cuenta de Claude Code), con alguna herramienta permitida. */
export function usableConnectors(db, projectId) {
  if (!mcpEnabled()) return [];
  const out = [];
  for (const c of availableConnectors(db, projectId).filter((x) => x.type === 'mcp')) {
    const row = db.prepare('SELECT * FROM connectors WHERE id = ?').get(c.id);
    if (!row?.enabled || !(isNative(row) || isPinned(row))) continue;
    const tools = toolsOf(db, c.id).filter((t) => t.policy !== 'off');
    if (tools.length) out.push({ id: c.id, slug: mcpOf(row).slug, name: c.name, native: isNative(row), tools: tools.length, writes: tools.filter((t) => t.policy === 'approve').length });
  }
  return out;
}

/** Comprueba argumentos contra el esquema de la herramienta (lo mínimo: obligatorios y tipos simples). Devuelve un texto de error o null. */
export function checkArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments debe ser un objeto';
  if (JSON.stringify(args).length > 20_000) return 'arguments es demasiado grande';
  const props = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  for (const k of Array.isArray(schema?.required) ? schema.required : []) if (args[k] === undefined) return `falta el argumento obligatorio «${k}»`;
  for (const [k, v] of Object.entries(args)) {
    const t = props[k]?.type;
    if (!t) continue;
    const ok = t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' : t === 'string' ? typeof v === 'string' : t === 'boolean' ? typeof v === 'boolean' : t === 'array' ? Array.isArray(v) : t === 'object' ? v && typeof v === 'object' && !Array.isArray(v) : true;
    if (!ok) return `el argumento «${k}» debe ser ${t}`;
  }
  return null;
}

/**
 * ¿Se puede ejecutar esta herramienta así? kind = 'read' (la pide el IT Manager por su cuenta: solo política allow)
 * o 'approved' (una persona la aprobó: allow o approve). Lanza si no.
 */
export function assertCallable(db, connector, toolName, kind) {
  if (!mcpEnabled()) throw new McpConfigError('Los conectores MCP están desactivados', 409);
  if (!connector || connector.type !== 'mcp' || !connector.enabled) throw new McpConfigError('El conector no está activo', 409);
  if (!isPinned(connector)) throw new McpConfigError('El comando del conector cambió desde que se revisó: vuelve a listar sus herramientas', 409);
  const tool = toolsOf(db, connector.id).find((t) => t.name === toolName);
  if (!tool) throw new McpConfigError(`El conector no tiene la herramienta «${toolName}»`, 404);
  const ok = kind === 'read' ? tool.policy === 'allow' && !isTenantWrite(toolName) && !isGestionWrite(connector, toolName) : tool.policy === 'allow' || tool.policy === 'approve';
  if (!ok) throw new McpConfigError(kind === 'read' ? `«${toolName}» no se puede usar sin aprobación` : `«${toolName}» no está permitida`, 403);
  return tool;
}

/** Un conjunto de procesos de conector abiertos durante una respuesta: se arrancan al primer uso y se cierran todos al final. */
export function createMcpPool({ db, vault, projectId, mode, hostEnv, timeoutMs = 60_000 }) {
  const live = new Map();
  return {
    /** limit: hasta cuántos caracteres de la respuesta (por defecto los de formatToolResult; quien lee datos pide más). */
    async call(connector, toolName, args, { limit } = {}) {
      const spec = validateSpec(mcpOf(connector));
      let entry = live.get(connector.id);
      if (!entry) {
        const secrets = await envFor({ vault, connector, projectId, mode, runId: `mcp-${mode}-${connector.id}-${Date.now()}` });
        const client = new McpClient({ command: resolveCommand(spec.command), args: resolveArgs(spec.args), env: { ...spec.env, ...secrets.env }, cwd: spec.cwd, timeoutMs: 30_000, ...(hostEnv ? { hostEnv } : {}) });
        try { await client.start(); } catch (err) { secrets.cleanup(); throw new McpError(secrets.redact(String(err.message)).slice(0, 300), err.code); }
        entry = { client, secrets };
        live.set(connector.id, entry);
      }
      const result = await entry.client.callTool(toolName, args, timeoutMs);
      return formatToolResult(result, { redact: entry.secrets.redact, limit });
    },
    async closeAll() {
      for (const { client, secrets } of live.values()) { await client.close().catch(noop); secrets.cleanup(); }
      live.clear();
    },
  };
}

// ------------------------------------------------------------------ para el panel

/**
 * Quién puede usar un conector y cómo, dicho para el panel. No hay permisos por agente: un conector activo del proyecto lo
 * usan todos (cada agente en sus tickets y el IT Manager en el chat). Lo único que lo limita a algunos agentes es que TODAS
 * sus credenciales del Vault estén limitadas a ciertos agentes (entonces solo esos la reciben).
 */
export function accessOf(connector, tools, bound = []) {
  const usable = tools.filter((t) => t.policy !== 'off');
  const consult = usable.filter((t) => t.policy === 'allow').length;
  const change = usable.length - consult;
  const live = bound.filter((s) => s.enabled !== false);
  const restricted = live.length > 0 && live.every((s) => Array.isArray(s.agent_ids) && s.agent_ids.length);
  const limitedTo = restricted ? [...new Set(live.flatMap((s) => s.agent_ids))] : null;
  let reason = '';
  if (!mcpEnabled()) reason = 'Las integraciones están desactivadas en este servidor';
  else if (!connector.enabled) reason = 'Está inactiva';
  else if (!isNative(connector) && !isPinned(connector)) reason = 'Su comando cambió desde la última revisión';
  else if (!usable.length) reason = tools.length ? 'Todas sus herramientas están en «No usar»' : 'No ofrece herramientas';
  return {
    usable: !reason, reason, consult, change,
    who: reason ? 'none' : limitedTo ? 'some' : 'all',
    limited_to: limitedTo,
    project_id: connector.scope === 'project' ? connector.project_id : null,
  };
}

export function publicMcp(db, connector, vault = null) {
  const m = mcpOf(connector);
  const bound = vault ? vault.list().filter((s) => s.connector_id === connector.id) : [];
  const stored = new Set(bound.flatMap((s) => s.env.map((e) => e.env)));
  const tools = toolsOf(db, connector.id);
  return {
    access: accessOf(connector, tools, bound),
    // Se guardó una credencial después de listar sus herramientas: con ella puede ofrecer otras (hay que volver a listarlas).
    stale_tools: credentialsNewer(connector, bound),
    id: connector.id, name: connector.name, slug: m.slug, description: m.description ?? '', source: m.source, scope: connector.scope,
    project_id: connector.project_id, enabled: !!connector.enabled, pinned: isNative(connector) || isPinned(connector),
    native: isNative(connector), server: m.server ?? null,
    // Remota (MCP por HTTP a través del puente de Teamit): su dirección. Las cabeceras están en el Vault.
    remote: isRemoteSpec(m) ? { url: remoteUrlOf(m) } : null,
    command: m.command ?? '', args: m.args ?? [], env: m.env ?? {}, cwd: m.cwd ?? null,
    needs: (m.needs ?? []).map((n) => ({ ...n, stored: stored.has(n.env) })),
    secrets: bound.map((s) => ({ name: s.name, level: s.level, enabled: s.enabled, env: s.env.map((e) => e.env) })),
    last_discovery: m.last_discovery ?? null, auth_error: m.auth_error ?? null, web_links: m.web_links ?? {},
    preset: m.preset ?? null,
    tools: tools.map((t) => (isTenantWrite(t.name) ? { ...t, always_ask: true } : t)),
  };
}

export const listMcp = (db) => db.prepare("SELECT * FROM connectors WHERE type = 'mcp' ORDER BY name").all();
