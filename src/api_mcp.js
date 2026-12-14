import { join } from 'node:path';
import { publicCandidate, scanDesktop } from './mcp/desktop.js';
import { discoverAccount, scanClaudeCode } from './mcp/claudecode.js';
import {
  McpConfigError, autoWrite, bulkConnectors, discoverTools, getMcp, listMcp, mcpEnabled, publicMcp, recommendedPolicy, registerMcp, setAllToolPolicies, setAutoWrite, setMcpEnabled,
  setToolPolicy, storeSecrets, syncNative, clearAuthError, setWebLinks, isNative, isPinned, mcpOf,
} from './mcp/registry.js';
import { isAuditSpec } from './mcp/audit_tools.js';
import { remoteNeeds, remoteSpec } from './mcp/remote.js';
import { AUDIT_NAME, AUDIT_NEEDS, AUDIT_PRESET, AUDIT_URL, findAuditConnector, missingCredentials, setupAuditConnector } from './auditoria_m365.js';
import { projectWorkdir } from './runner.js';
import { AGENT_SANDBOX_DIR } from './agentcall.js';

/**
 * Administración de los conectores MCP (los de Claude Desktop). Solo administradores: registrar uno es poder
 * ejecutar un programa en este equipo. Devuelve true si atendió la petición.
 *   POST /api/mcp/bulk         { action: activate|disable|policy, ids?, preset?, confirm? }  varios conectores a la vez
 *   PUT  /api/mcp/:id/tools    { preset: recommended|approve|off, only_off?, confirm? }      todas sus herramientas
 */
export async function mcpApi({ db, vault, req, res, user, parts, h, access }) {
  const [resource, id, sub, subId] = parts;
  if (resource !== 'mcp') return false;
  if (!access.admin) throw new h.HttpError(403, 'Solo para administradores');
  const actor = `user:${user.username}`;
  const send = (status, body) => h.send(res, status, body);

  if (!id && req.method === 'GET') {
    send(200, { enabled: mcpEnabled(), vault: !!vault, auto_write: autoWrite(db), connectors: listMcp(db).map((c) => publicMcp(db, c, vault)) });
    return true;
  }

  // Interruptor: los agentes pueden hacer cambios sin pedir aprobación. Encenderlo exige confirmarlo expresamente.
  if (id === 'write' && req.method === 'POST') {
    const b = await h.readJson(req);
    if (b.on === true && b.confirm !== true) throw new h.HttpError(409, 'Encender los cambios automáticos requiere confirmación (confirm: true)');
    send(200, { auto_write: setAutoWrite(db, b.on === true, actor) });
    return true;
  }

  // Conectores de la cuenta de Claude Code (los de claude.ai y los remotos): se le pregunta a Claude Code qué tiene.
  if (id === 'claude-code' && req.method === 'POST') {
    let found;
    try {
      found = await discoverAccount({ cwd: join(projectWorkdir({ workdir: AGENT_SANDBOX_DIR }), 'descubrir') });
    } catch (err) {
      throw new h.HttpError(502, String(err.message).slice(0, 300));
    }
    const usable = found.servers.filter((s) => s.tools.length);
    const result = syncNative(db, { servers: usable }, actor);
    send(200, {
      ...result, version: found.version,
      ignored: found.servers.filter((s) => !s.tools.length).map((s) => ({ name: s.title, status: s.status })),
      connectors: listMcp(db).map((c) => publicMcp(db, c, vault)),
    });
    return true;
  }

  // Lo que hay instalado en Claude Desktop (solo se lee; lo sensible no sale del servidor)
  if (id === 'desktop' && req.method === 'GET') {
    const scan = scanDesktop();
    const code = scanClaudeCode();
    const imported = new Set(listMcp(db).map((c) => JSON.parse(c.config).mcp).map((m) => `${m.source}:${m.source_id}`));
    send(200, {
      dir: scan.dir, found: scan.found || code.found, desktop_found: scan.found, claude_code_found: code.found, warnings: [...scan.warnings, ...code.warnings],
      candidates: [...scan.candidates, ...code.candidates].map((c) => ({ ...publicCandidate(c), already_imported: imported.has(`${c.source}:${c.id}`) })),
    });
    return true;
  }

  if (id === 'import' && req.method === 'POST') {
    const body = await h.readJson(req);
    if (!Array.isArray(body.keys) || !body.keys.length || body.keys.length > 50) throw new h.HttpError(400, 'keys debe ser una lista de 1 a 50 conectores');
    const scan = { candidates: [...scanDesktop().candidates, ...scanClaudeCode().candidates] };
    const results = [];
    for (const key of body.keys) {
      const c = scan.candidates.find((x) => x.key === key);
      if (!c) { results.push({ key, ok: false, error: 'No está en Claude Desktop' }); continue; }
      if (!c.importable) { results.push({ key, ok: false, error: c.warnings[0] ?? 'No se puede importar' }); continue; }
      try {
        const connector = registerMcp(db, {
          name: c.display_name, description: c.description, spec: { command: c.command, args: c.args, env: c.env },
          scope: body.scope ?? 'shared', project_id: body.project_id ?? null, source: c.source, source_id: c.id, needs: c.needs,
        }, actor);
        const secrets = Object.keys(c._secrets).length
          ? (vault ? storeSecrets(vault, connector, c._secrets, actor) : Object.keys(c._secrets).map((env) => ({ env, stored: false, reason: 'Este servidor no tiene el Vault activo' })))
          : [];
        results.push({ key, ok: true, connector: publicMcp(db, connector, vault), secrets, warnings: c.warnings });
      } catch (err) {
        results.push({ key, ok: false, error: err.message });
      }
    }
    send(200, { results });
    return true;
  }

  // Integraciones ya preparadas (de momento, el panel de auditorías M365): si están y qué credenciales les faltan.
  if (id === 'presets' && !sub && req.method === 'GET') {
    const c = findAuditConnector(db);
    send(200, { presets: [{
      id: AUDIT_PRESET, name: AUDIT_NAME, url: AUDIT_URL, needs: AUDIT_NEEDS,
      connector_id: c?.id ?? null, enabled: !!c?.enabled, missing: c ? missingCredentials(vault, c).map((n) => n.env) : AUDIT_NEEDS.map((n) => n.env),
    }] });
    return true;
  }
  // Dar de alta (o completar) «Auditorías M365 (Bandit)»: { values: { MCP_BEARER, MCP_HEADER_CF_ACCESS_CLIENT_ID, … } }.
  // Con las tres credenciales lista sus herramientas, aplica sus políticas y la activa para todo el equipo.
  if (id === 'presets' && sub === AUDIT_PRESET && req.method === 'POST') {
    const b = await h.readJson(req);
    const r = await setupAuditConnector(db, vault, { values: b.values && typeof b.values === 'object' ? b.values : {}, actor });
    send(r.created ? 201 : 200, { ...r, connector: publicMcp(db, r.connector, vault) });
    return true;
  }

  // Alta de una remota (MCP por HTTP): { name, description?, url, headers: [{ name, label?, bearer? }], values?: { <env>: valor }, scope?, project_id? }.
  // Se guarda como un conector que arranca el puente HTTP de Teamit; los valores de las cabeceras van al Vault.
  if (id === 'remote' && req.method === 'POST') {
    const b = await h.readJson(req);
    let spec, needs;
    try { spec = remoteSpec(b.url); needs = remoteNeeds(b.headers); } catch (err) { throw new h.HttpError(400, err.message); }
    const values = b.values && typeof b.values === 'object' ? Object.entries(b.values).filter(([env, v]) => needs.some((n) => n.env === env) && typeof v === 'string' && v.trim()) : [];
    if (values.length && !vault) throw new h.HttpError(409, 'Este servidor no tiene el Vault activo: no se pueden guardar las credenciales');
    for (const [, v] of values) if (v.trim().length < 6 || v.length > 4000) throw new h.HttpError(400, 'Cada credencial debe tener entre 6 y 4000 caracteres');
    const connector = registerMcp(db, {
      name: b.name, description: b.description ?? `Remota: ${spec.args[2]}`, spec, scope: b.scope ?? 'shared', project_id: b.project_id ?? null, source: 'remote', needs,
    }, actor);
    const secrets = values.length ? storeSecrets(vault, connector, Object.fromEntries(values.map(([k, v]) => [k, v.trim()])), actor) : [];
    send(201, { ...publicMcp(db, getMcp(db, connector.id), vault), stored: secrets });
    return true;
  }

  // Alta a mano
  if (id === 'connectors' && req.method === 'POST') {
    const b = await h.readJson(req);
    const connector = registerMcp(db, {
      name: b.name, description: b.description ?? '', spec: { command: b.command, args: b.args ?? [], env: b.env ?? {}, cwd: b.cwd },
      scope: b.scope ?? 'shared', project_id: b.project_id ?? null, source: 'manual',
      needs: Array.isArray(b.needs) ? b.needs.filter((n) => n && typeof n.env === 'string') : [],
    }, actor);
    send(201, publicMcp(db, connector, vault));
    return true;
  }

  if (id && sub === 'discover' && req.method === 'POST') {
    getMcp(db, id);
    const r = await discoverTools(db, vault, id, { actor });
    send(200, { ...r, connector: publicMcp(db, getMcp(db, id), vault) });
    return true;
  }

  if (id && sub === 'tools' && subId && req.method === 'PUT') {
    const b = await h.readJson(req);
    send(200, setToolPolicy(db, id, decodeURIComponent(subId), b.policy, { confirm: b.confirm === true, actor }));
    return true;
  }

  // Enlaces web de la integración: cómo se abre en el navegador una incidencia, un proyecto… a partir de su id.
  if (id && sub === 'links' && req.method === 'PUT') {
    const connector = getMcp(db, id);
    const b = await h.readJson(req);
    send(200, publicMcp(db, setWebLinks(db, connector.id, b.web_links ?? {}), vault));
    return true;
  }

  if (id && sub === 'secrets' && req.method === 'POST') {
    const connector = getMcp(db, id);
    if (!vault) throw new h.HttpError(409, 'Este servidor no tiene el Vault activo');
    const b = await h.readJson(req);
    if (typeof b.env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.env) || b.env.toUpperCase().startsWith('TEAMIT_')) throw new h.HttpError(400, 'env no es un nombre de variable válido');
    if (typeof b.value !== 'string' || b.value.length < 6 || b.value.length > 4000) throw new h.HttpError(400, 'value debe tener entre 6 y 4000 caracteres');
    if (isAuditSpec(mcpOf(connector)) && (mcpOf(connector).needs ?? []).some((n) => n.env === b.env)) {
      // El panel de auditorías: la credencial se guarda (o se sustituye) y, con las tres puestas, se listan sus herramientas,
      // se aplican sus políticas y se activa para todo el equipo (lo que escribe en el tenant, siempre con aprobación).
      let s;
      try { s = await setupAuditConnector(db, vault, { connectorId: connector.id, values: { [b.env]: b.value }, actor }); } catch (err) { throw new h.HttpError(err.status ?? 400, err.message); }
      send(201, { stored: true, missing: s.missing, discovery: s.discovery ? { ...s.discovery, changed: [], enabled: s.enabled } : null, connector: publicMcp(db, getMcp(db, connector.id), vault) });
      return true;
    }
    const [r] = storeSecrets(vault, connector, { [b.env]: b.value }, actor);
    if (!r.stored) throw new h.HttpError(400, r.reason);
    clearAuthError(db, connector.id);
    // Con otra credencial el conector puede ofrecer otras herramientas (sin ella, algunos solo dan una de estado): si ya se
    // había revisado, se vuelven a listar ahora. Si falla, la credencial queda guardada igual y se dice por qué.
    let discovery = null;
    if (!isNative(connector) && isPinned(connector) && mcpEnabled()) {
      try {
        const d = await discoverTools(db, vault, connector.id, { actor });
        discovery = { ok: true, tools: d.tools.length, changed: d.changed };
      } catch (err) {
        discovery = { ok: false, error: String(err.message).slice(0, 300) };
      }
    }
    send(201, { stored: true, name: r.name, discovery, connector: publicMcp(db, getMcp(db, connector.id), vault) });
    return true;
  }

  // Varios conectores a la vez: activarlos todos con la clasificación recomendada, desactivarlos o reclasificarlos.
  if (id === 'bulk' && !sub && req.method === 'POST') {
    const b = await h.readJson(req);
    const r = await bulkConnectors(db, vault, { ids: Array.isArray(b.ids) ? b.ids : null, action: b.action, preset: b.preset ?? 'recommended', confirm: b.confirm === true, actor });
    send(200, { ...r, connectors: listMcp(db).map((c) => publicMcp(db, c, vault)) });
    return true;
  }

  // Todas las herramientas de un conector de una vez.
  if (id && sub === 'tools' && !subId && req.method === 'PUT') {
    const b = await h.readJson(req);
    const unknown = getMcp(db, id) && b.preset === 'recommended' ? publicMcp(db, getMcp(db, id), vault).tools.filter((t) => !t.read_only && recommendedPolicy(t) === 'allow') : [];
    if (unknown.length && b.confirm !== true) throw new h.HttpError(409, `Hay ${unknown.length} herramientas que parecen de consulta pero no lo declaran: confirma que quieres que los agentes las usen solos (confirm: true)`);
    const summary = setAllToolPolicies(db, id, b.preset, { onlyOff: b.only_off === true, actor });
    send(200, { ...summary, connector: publicMcp(db, getMcp(db, id), vault) });
    return true;
  }

  if (id && sub === 'enable' && req.method === 'POST') {
    const b = await h.readJson(req);
    send(200, publicMcp(db, setMcpEnabled(db, id, b.enabled === true, actor), vault));
    return true;
  }

  throw new McpConfigError('Ruta no encontrada', 404);
}
