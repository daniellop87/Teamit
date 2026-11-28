/** Conectores y proyectos: validacion y resolucion de que conectores ve cada proyecto. */

export const SCOPES = ['shared', 'project'];

export class ConnectorError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Conector listo para devolver por API: config como objeto, sin ningun secreto. */
export function publicConnector(row) {
  return { ...row, enabled: !!row.enabled, config: JSON.parse(row.config) };
}

/** Conectores activos que puede usar un proyecto: los compartidos mas los propios. */
export function availableConnectors(db, projectId) {
  return db
    .prepare(
      `SELECT * FROM connectors
       WHERE enabled = 1 AND (scope = 'shared' OR project_id = ?)
       ORDER BY scope DESC, name`,
    )
    .all(projectId)
    .map(publicConnector);
}

/** Variables de entorno con los secretos de los conectores disponibles (solo se pasan al agente de ese proyecto). */
export function connectorEnv(connectors, env = process.env) {
  const out = {};
  for (const c of connectors) {
    if (c.secret_env && env[c.secret_env] !== undefined) out[c.secret_env] = env[c.secret_env];
  }
  return out;
}

/** Valida y normaliza los datos de un conector. `partial` permite omitir campos (PATCH). */
export function validateConnector(db, body, current = null) {
  const out = {};
  const text = (v, field, max) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max) {
      throw new ConnectorError(`${field} es obligatorio (max ${max} caracteres)`);
    }
    return v.trim();
  };
  if (!current || 'name' in body) out.name = text(body.name, 'name', 100);
  if (!current || 'type' in body) out.type = text(body.type, 'type', 50).toLowerCase();
  if ('config' in body) {
    if (body.config === null || typeof body.config !== 'object' || Array.isArray(body.config)) {
      throw new ConnectorError('config debe ser un objeto');
    }
    const json = JSON.stringify(body.config);
    if (json.length > 20000) throw new ConnectorError('config demasiado grande');
    const hook = body.config.improvements_webhook;
    if (hook !== undefined) {
      let u;
      try { u = new URL(hook); } catch { throw new ConnectorError('config.improvements_webhook no es una URL valida'); }
      if (!['https:', 'http:'].includes(u.protocol)) throw new ConnectorError('config.improvements_webhook debe ser http(s)');
    }
    out.config = json;
  }
  if ('secret_env' in body) {
    if (body.secret_env !== null && !/^[A-Z][A-Z0-9_]{0,63}$/.test(body.secret_env ?? '')) {
      throw new ConnectorError('secret_env debe ser el NOMBRE de una variable de entorno (MAYUSCULAS_Y_GUIONES_BAJOS), no el secreto');
    }
    out.secret_env = body.secret_env;
  }
  if ('enabled' in body) out.enabled = body.enabled ? 1 : 0;

  if (!current || 'scope' in body || 'project_id' in body) {
    const scope = body.scope ?? current?.scope ?? 'shared';
    if (!SCOPES.includes(scope)) throw new ConnectorError('scope debe ser "shared" o "project"');
    const projectId = scope === 'shared' ? null : (body.project_id ?? current?.project_id ?? null);
    if (scope === 'project') {
      if (!projectId) throw new ConnectorError('Un conector de proyecto necesita project_id');
      if (!db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(projectId)) {
        throw new ConnectorError('project_id no existe');
      }
    }
    out.scope = scope;
    out.project_id = projectId;
  }
  return out;
}
