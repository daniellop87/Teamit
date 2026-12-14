// «Auditorías M365 (Bandit)»: el conector del panel de auditorías de Microsoft 365, ya preparado. Es remoto (Streamable
// HTTP) y lo arranca el puente de Teamit; pide tres credenciales que la persona pega en Integraciones y que van al Vault:
// la clave del panel (Authorization: Bearer bmcp_…) y las dos de Cloudflare Access (Service Auth).
// Disponible para todos los proyectos y todos los agentes. Políticas por nombre (src/mcp/audit_tools.js): consultas solas,
// lanzar_auditoria con aprobación, y lo que escribe en el tenant del cliente siempre con aprobación.
import { logEvent } from './events.js';
import { AUDIT_HEADERS, AUDIT_NAME, AUDIT_PRESET, AUDIT_URL, auditPolicy, isAuditSpec, isTenantWrite } from './mcp/audit_tools.js';
import { McpConfigError, clearAuthError, discoverTools, getMcp, listMcp, mcpEnabled, mcpOf, registerMcp, setMcpEnabled, storeSecrets, toolsOf } from './mcp/registry.js';
import { remoteNeeds, remoteSpec } from './mcp/remote.js';

export { AUDIT_NAME, AUDIT_PRESET, AUDIT_URL };
export const AUDIT_NEEDS = remoteNeeds(AUDIT_HEADERS);

/** El conector del panel, si ya está en Integraciones (el del preset; si no, el que apunta a su dirección). */
export function findAuditConnector(db) {
  const all = listMcp(db).filter((c) => isAuditSpec(mcpOf(c)));
  return all.find((c) => mcpOf(c).preset === AUDIT_PRESET) ?? all[0] ?? null;
}

/** Qué credenciales faltan en el Vault: [{ env, label }]. */
export function missingCredentials(vault, connector) {
  const needs = mcpOf(connector).needs ?? AUDIT_NEEDS;
  if (!vault) return needs;
  const stored = new Set(vault.list().filter((s) => s.connector_id === connector.id && s.enabled !== false).flatMap((s) => s.env.map((e) => e.env)));
  return needs.filter((n) => !stored.has(n.env));
}

/**
 * Aplica las políticas del panel a sus herramientas. Respeta lo que una persona puso en «No usar» (decidido); lo que escribe
 * en el tenant nunca queda como consulta, aunque alguien lo hubiera puesto. Devuelve { allow, approve, kept, changed: [] }.
 */
export function applyAuditPolicies(db, connectorId, { actor = 'system', dry = false } = {}) {
  const out = { allow: 0, approve: 0, kept: 0, changed: [] };
  const update = db.prepare('UPDATE mcp_tools SET policy = ? WHERE connector_id = ? AND name = ?');
  for (const t of toolsOf(db, connectorId)) {
    let want = auditPolicy(t.name);
    if (t.destructive && want === 'allow') want = 'approve';
    if (t.policy === 'off' && t.decided) { out.kept += 1; continue; }
    // Lo que una persona subió a «Cambio» se respeta; solo se baja lo que escribe en el tenant.
    if (t.policy === 'approve' && want === 'allow' && t.decided) { out.approve += 1; continue; }
    if (t.policy !== want && (want !== 'allow' || !isTenantWrite(t.name))) {
      if (!dry) update.run(want, connectorId, t.name);
      out.changed.push({ name: t.name, from: t.policy, to: want });
    }
    out[want] += 1;
  }
  if (out.changed.length && !dry) logEvent(db, { actor, type: 'mcp_policy_preset', entity_type: 'connector', entity_id: connectorId, detail: { preset: AUDIT_PRESET, changed: out.changed.slice(0, 40) } });
  return out;
}

/**
 * Da de alta el conector del panel (o devuelve el que ya hay), guarda las credenciales que lleguen en `values`
 * ({ MCP_BEARER, MCP_HEADER_CF_ACCESS_CLIENT_ID, MCP_HEADER_CF_ACCESS_CLIENT_SECRET }) y, si ya están las tres, lista sus
 * herramientas, aplica sus políticas y lo activa. Devuelve { connector, created, stored: [], missing: [], discovery, enabled }.
 */
export async function setupAuditConnector(db, vault, { connectorId = null, values = {}, actor = 'system', discover = discoverTools } = {}) {
  let c = connectorId ? getMcp(db, connectorId) : findAuditConnector(db);
  let created = false;
  if (!c) {
    c = registerMcp(db, {
      name: AUDIT_NAME, description: 'Estado actual del tenant de Microsoft 365 de cada cliente según su última auditoría: seguridad, licencias, configuración, hallazgos y puntuación. Lanza auditorías nuevas (con aprobación).',
      spec: remoteSpec(AUDIT_URL), scope: 'shared', source: 'preset', source_id: AUDIT_PRESET, needs: AUDIT_NEEDS, preset: AUDIT_PRESET,
    }, actor);
    created = true;
  }
  const stored = [];
  const given = Object.entries(values ?? {}).filter(([env, v]) => AUDIT_NEEDS.some((n) => n.env === env) && typeof v === 'string' && v.trim());
  if (given.length) {
    if (!vault) throw new McpConfigError('Este servidor no tiene el Vault activo: no se pueden guardar las credenciales', 409);
    for (const [env, v] of given) {
      if (v.trim().length < 6 || v.length > 4000) throw new McpConfigError('Cada credencial debe tener entre 6 y 4000 caracteres', 400);
    }
    // Sustituir: si ya hay una credencial para esa variable, se guarda una versión nueva de su valor (no se duplica).
    for (const [env, v] of given) {
      const prev = vault.list().find((x) => x.connector_id === c.id && x.env.some((e) => e.env === env));
      if (prev) vault.setValue(prev.id, { value: v.trim() }, { actor, reason: 'Nueva credencial del panel de auditorías', replace: true });
      else {
        const [r] = storeSecrets(vault, c, { [env]: v.trim() }, actor);
        if (!r.stored) throw new McpConfigError(r.reason, 400);
      }
      stored.push(env);
    }
    clearAuthError(db, c.id);
  }
  const missing = missingCredentials(vault, getMcp(db, c.id));
  let discovery = null;
  let enabled = !!getMcp(db, c.id).enabled;
  if (!missing.length && mcpEnabled() && (given.length || created || !enabled)) {
    try {
      const d = await discover(db, vault, c.id, { actor });
      const pol = applyAuditPolicies(db, c.id, { actor });
      if (!getMcp(db, c.id).enabled && toolsOf(db, c.id).length) setMcpEnabled(db, c.id, true, actor);
      enabled = !!getMcp(db, c.id).enabled;
      discovery = { ok: true, tools: d.tools.length, allow: pol.allow, approve: pol.approve };
    } catch (err) {
      discovery = { ok: false, error: String(err.message).slice(0, 300) };
    }
  }
  logEvent(db, { actor, type: 'audit_connector_setup', entity_type: 'connector', entity_id: c.id, detail: { created, stored, missing: missing.map((m) => m.env), discovery: discovery ? { ok: discovery.ok } : null } });
  return { connector: getMcp(db, c.id), created, stored, missing, discovery, enabled };
}
