// Las herramientas del panel de auditorías de Microsoft 365 de Bandit (https://auditorias.bandit.solutions/mcp) y lo que
// Teamit permite con cada una. Módulo hoja (sin dependencias): lo usan el registro de conectores, el motor de permisos,
// la preparación del equipo y el prompt.
//
//  - Consultas: los agentes las usan solos.
//  - lanzar_auditoria: con aprobación (se puede recordar en «Permisos recordados»).
//  - Las que ESCRIBEN EN EL TENANT DEL CLIENTE: siempre con aprobación de una persona. Nunca pasan a «Consulta», nunca entran
//    en «cambios sin aprobación», ni en reglas recordadas de «siempre», ni en «Poner el equipo a trabajar», ni en la
//    autonomía del proyecto. Esta exclusión va por el nombre de la herramienta, en cualquier conector.
//  - Cualquier otra que aparezca: con aprobación.

export const AUDIT_PRESET = 'auditoria-m365';
export const AUDIT_NAME = 'Auditorías M365 (Bandit)';
export const AUDIT_URL = 'https://auditorias.bandit.solutions/mcp';
export const AUDIT_HOST = 'auditorias.bandit.solutions';

export const AUDIT_READS = [
  'listar_clientes', 'estado_tenant', 'ver_hallazgos', 'ver_area', 'historico', 'comparar', 'estado_ejecucion', 'informes',
  'preparacion_tenant', 'indice_auditoria', 'ver_seccion', 'ver_tabla', 'ver_datos_motor', 'ver_correcciones', 'ver_revision',
];
export const AUDIT_LAUNCH = 'lanzar_auditoria';
/** Escriben en el tenant del cliente: siempre las aprueba una persona. */
export const TENANT_WRITES = ['preparar_correccion', 'aplicar_revision', 'ejecutar_paquete', 'registrar_decision_cliente', 'marcar_preparacion'];

/** Las tres credenciales (cabeceras) que pide el panel. */
export const AUDIT_HEADERS = [
  { name: 'Authorization', bearer: true, label: 'Clave del panel (bmcp_…)' },
  { name: 'CF-Access-Client-Id', label: 'Cloudflare Access Client ID' },
  { name: 'CF-Access-Client-Secret', label: 'Cloudflare Access Client Secret' },
];

const bare = (n) => { const s = String(n ?? ''); const i = s.lastIndexOf('__'); return s.startsWith('mcp__') && i > 4 ? s.slice(i + 2) : s; };

/** ¿Escribe en el tenant de un cliente? (siempre con aprobación, sin excepciones) */
export const isTenantWrite = (name) => TENANT_WRITES.includes(bare(name));
/** ¿Es una de las herramientas conocidas del panel que no tocan el tenant? (consultas y lanzar_auditoria) */
export const isAuditKnownSafe = (name) => { const b = bare(name); return b === AUDIT_LAUNCH || AUDIT_READS.includes(b); };

/** La política por defecto de una herramienta del panel. */
export function auditPolicy(name) {
  const b = bare(name);
  if (AUDIT_READS.includes(b)) return 'allow';
  return 'approve'; // lanzar_auditoria, las que escriben en el tenant y cualquier otra
}

/** ¿Es el conector del panel? Por la marca del preset o por su dirección. `m` = config.mcp. */
export function isAuditSpec(m) {
  if (!m || typeof m !== 'object') return false;
  if (m.preset === AUDIT_PRESET) return true;
  const args = Array.isArray(m.args) ? m.args : [];
  const i = args.indexOf('--url');
  if (i < 0) return false;
  try { return new URL(args[i + 1]).hostname === AUDIT_HOST; } catch { return false; }
}

/** ¿Tienen estas herramientas la forma del panel? (para reconocerlo aunque se haya añadido a mano con otro nombre) */
export const looksLikeAudit = (names) => { const set = new Set([...names].map(bare)); return set.has('estado_tenant') && set.has('ver_hallazgos'); };
