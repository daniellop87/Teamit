import { publicCandidate, scanDesktop } from './mcp/desktop.js';
import {
  McpConfigError, discoverTools, getMcp, listMcp, mcpEnabled, publicMcp, registerMcp, setMcpEnabled, setToolPolicy, storeSecrets,
} from './mcp/registry.js';

/**
 * Administración de los conectores MCP (los de Claude Desktop). Solo administradores: registrar uno es poder
 * ejecutar un programa en este equipo. Devuelve true si atendió la petición.
 */
export async function mcpApi({ db, vault, req, res, user, parts, h, access }) {
  const [resource, id, sub, subId] = parts;
  if (resource !== 'mcp') return false;
  if (!access.admin) throw new h.HttpError(403, 'Solo para administradores');
  const actor = `user:${user.username}`;
  const send = (status, body) => h.send(res, status, body);

  if (!id && req.method === 'GET') {
    send(200, { enabled: mcpEnabled(), vault: !!vault, connectors: listMcp(db).map((c) => publicMcp(db, c, vault)) });
    return true;
  }

  // Lo que hay instalado en Claude Desktop (solo se lee; lo sensible no sale del servidor)
  if (id === 'desktop' && req.method === 'GET') {
    const scan = scanDesktop();
    const imported = new Set(listMcp(db).map((c) => JSON.parse(c.config).mcp).map((m) => `${m.source}:${m.source_id}`));
    send(200, {
      dir: scan.dir, found: scan.found, warnings: scan.warnings,
      candidates: scan.candidates.map((c) => ({ ...publicCandidate(c), already_imported: imported.has(`${c.source}:${c.id}`) })),
    });
    return true;
  }

  if (id === 'import' && req.method === 'POST') {
    const body = await h.readJson(req);
    if (!Array.isArray(body.keys) || !body.keys.length || body.keys.length > 50) throw new h.HttpError(400, 'keys debe ser una lista de 1 a 50 conectores');
    const scan = scanDesktop();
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

  if (id && sub === 'secrets' && req.method === 'POST') {
    const connector = getMcp(db, id);
    if (!vault) throw new h.HttpError(409, 'Este servidor no tiene el Vault activo');
    const b = await h.readJson(req);
    if (typeof b.env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.env) || b.env.toUpperCase().startsWith('TEAMIT_')) throw new h.HttpError(400, 'env no es un nombre de variable válido');
    if (typeof b.value !== 'string' || b.value.length < 6 || b.value.length > 4000) throw new h.HttpError(400, 'value debe tener entre 6 y 4000 caracteres');
    const [r] = storeSecrets(vault, connector, { [b.env]: b.value }, actor);
    if (!r.stored) throw new h.HttpError(400, r.reason);
    send(201, { stored: true, name: r.name, connector: publicMcp(db, connector, vault) });
    return true;
  }

  if (id && sub === 'enable' && req.method === 'POST') {
    const b = await h.readJson(req);
    send(200, publicMcp(db, setMcpEnabled(db, id, b.enabled === true, actor), vault));
    return true;
  }

  throw new McpConfigError('Ruta no encontrada', 404);
}
