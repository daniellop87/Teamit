import { createHash, randomUUID } from 'node:crypto';
import { RunError } from '../errors.js';
import { availableConnectors } from '../connectors.js';
import { logEvent } from '../events.js';
import { McpClient, McpError, formatToolResult } from './client.js';
import { isSensitiveName } from './desktop.js';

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

export function getMcp(db, id) {
  const c = db.prepare('SELECT * FROM connectors WHERE id = ?').get(id);
  if (!c || c.type !== 'mcp') throw new McpConfigError('Conector MCP no encontrado', 404);
  return c;
}

export const toolsOf = (db, connectorId) =>
  db.prepare('SELECT * FROM mcp_tools WHERE connector_id = ? ORDER BY name').all(connectorId)
    .map((t) => ({ ...t, read_only: !!t.read_only, destructive: !!t.destructive, input_schema: JSON.parse(t.input_schema) }));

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

export function registerMcp(db, { name, description = '', spec, scope = 'shared', project_id = null, source = 'manual', source_id = null, needs = [] }, actor = 'system') {
  const clean = validateSpec(spec);
  const title = typeof name === 'string' ? name.trim() : '';
  if (!title || title.length > 100) throw new McpConfigError('name es obligatorio (máximo 100 caracteres)', 400);
  if (!['shared', 'project'].includes(scope)) throw new McpConfigError('scope debe ser "shared" o "project"', 400);
  if (scope === 'project' && !db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(project_id)) throw new McpConfigError('Proyecto no encontrado', 404);
  const id = randomUUID();
  const slug = uniqueSlug(db, slugify(title));
  const config = {
    mcp: {
      ...clean, slug, description: String(description).slice(0, 500), source, source_id,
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
  const client = new McpClient({ command: resolveCommand(spec.command), args: spec.args, env: { ...spec.env, ...secrets.env }, cwd: spec.cwd, timeoutMs, ...(hostEnv ? { hostEnv } : {}) });
  let found, server;
  try {
    await client.start();
    found = await client.listTools();
    server = client.serverInfo;
  } catch (err) {
    patchMcp(db, connectorId, (m) => ({ ...m, last_discovery: { at: Date.now(), ok: false, error: secrets.redact(String(err.message)).slice(0, 300) } }));
    throw new McpConfigError(`No se pudo consultar el conector: ${secrets.redact(String(err.message)).slice(0, 300)}`, 502);
  } finally {
    await client.close().catch(noop);
    secrets.cleanup();
  }

  const before = new Map(toolsOf(db, connectorId).map((t) => [t.name, t]));
  const changed = [];
  const upsert = db.prepare(
    `INSERT INTO mcp_tools (connector_id, name, description, read_only, destructive, input_schema, policy, discovered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (connector_id, name) DO UPDATE SET description = excluded.description, read_only = excluded.read_only,
       destructive = excluded.destructive, input_schema = excluded.input_schema, policy = excluded.policy, discovered_at = excluded.discovered_at`,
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
      let policy = old ? old.policy : (readOnly ? 'allow' : 'off');
      if (old && policy !== 'off') {
        // Una herramienta que cambia de descripción, de parámetros o de naturaleza vuelve a revisarse (nunca se hereda la confianza).
        const same = old.description === description && JSON.stringify(old.input_schema) === schema && old.read_only === !!readOnly && old.destructive === !!destructive;
        if (!same) { policy = 'off'; changed.push(name); }
        if (policy === 'allow' && destructive) policy = 'off';
      }
      upsert.run(connectorId, name, description, readOnly, destructive, schema, policy, now);
    }
    db.prepare(`DELETE FROM mcp_tools WHERE connector_id = ? AND name NOT IN (${[...names].map(() => '?').join(',') || "''"})`).run(connectorId, ...names);
    patchMcp(db, connectorId, (m) => ({
      ...m, spec_hash: specHash(spec), last_discovery: { at: now, ok: true, tools: names.size, server: { name: cleanText(server?.name, 80), version: cleanText(server?.version, 40) }, changed },
    }));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  logEvent(db, { actor, type: 'mcp_discovered', entity_type: 'connector', entity_id: connectorId, project_id: connector.project_id, detail: { tools: found.length, changed } });
  return { tools: toolsOf(db, connectorId), changed };
}

export function setToolPolicy(db, connectorId, toolName, policy, { confirm = false, actor = 'system' } = {}) {
  const connector = getMcp(db, connectorId);
  if (!POLICIES.includes(policy)) throw new McpConfigError('policy debe ser off, allow o approve', 400);
  const tool = db.prepare('SELECT * FROM mcp_tools WHERE connector_id = ? AND name = ?').get(connectorId, toolName);
  if (!tool) throw new McpConfigError('Herramienta no encontrada: lista las herramientas del conector primero', 404);
  if (policy === 'allow' && tool.destructive) throw new McpConfigError('Una herramienta que declara borrar o destruir no puede usarse sin aprobación', 409);
  if (policy === 'allow' && !tool.read_only && !confirm) {
    throw new McpConfigError('Esta herramienta no declara ser de solo lectura. Si estás seguro de que solo consulta, confírmalo (confirm: true).', 409);
  }
  db.prepare('UPDATE mcp_tools SET policy = ? WHERE connector_id = ? AND name = ?').run(policy, connectorId, toolName);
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
  return getMcp(db, connectorId);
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
  const ok = kind === 'read' ? tool.policy === 'allow' : tool.policy === 'allow' || tool.policy === 'approve';
  if (!ok) throw new McpConfigError(kind === 'read' ? `«${toolName}» no se puede usar sin aprobación` : `«${toolName}» no está permitida`, 403);
  return tool;
}

/** Un conjunto de procesos de conector abiertos durante una respuesta: se arrancan al primer uso y se cierran todos al final. */
export function createMcpPool({ db, vault, projectId, mode, hostEnv, timeoutMs = 60_000 }) {
  const live = new Map();
  return {
    async call(connector, toolName, args) {
      const spec = validateSpec(mcpOf(connector));
      let entry = live.get(connector.id);
      if (!entry) {
        const secrets = await envFor({ vault, connector, projectId, mode, runId: `mcp-${mode}-${connector.id}-${Date.now()}` });
        const client = new McpClient({ command: resolveCommand(spec.command), args: spec.args, env: { ...spec.env, ...secrets.env }, cwd: spec.cwd, timeoutMs: 30_000, ...(hostEnv ? { hostEnv } : {}) });
        try { await client.start(); } catch (err) { secrets.cleanup(); throw new McpError(secrets.redact(String(err.message)).slice(0, 300), err.code); }
        entry = { client, secrets };
        live.set(connector.id, entry);
      }
      const result = await entry.client.callTool(toolName, args, timeoutMs);
      return formatToolResult(result, { redact: entry.secrets.redact });
    },
    async closeAll() {
      for (const { client, secrets } of live.values()) { await client.close().catch(noop); secrets.cleanup(); }
      live.clear();
    },
  };
}

// ------------------------------------------------------------------ para el panel

export function publicMcp(db, connector, vault = null) {
  const m = mcpOf(connector);
  const bound = vault ? vault.list().filter((s) => s.connector_id === connector.id) : [];
  const stored = new Set(bound.flatMap((s) => s.env.map((e) => e.env)));
  return {
    id: connector.id, name: connector.name, slug: m.slug, description: m.description ?? '', source: m.source, scope: connector.scope,
    project_id: connector.project_id, enabled: !!connector.enabled, pinned: isNative(connector) || isPinned(connector),
    native: isNative(connector), server: m.server ?? null,
    command: m.command ?? '', args: m.args ?? [], env: m.env ?? {}, cwd: m.cwd ?? null,
    needs: (m.needs ?? []).map((n) => ({ ...n, stored: stored.has(n.env) })),
    secrets: bound.map((s) => ({ name: s.name, level: s.level, enabled: s.enabled, env: s.env.map((e) => e.env) })),
    last_discovery: m.last_discovery ?? null, tools: toolsOf(db, connector.id),
  };
}

export const listMcp = (db) => db.prepare("SELECT * FROM connectors WHERE type = 'mcp' ORDER BY name").all();
