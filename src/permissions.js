import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { isHubDesignWrite, looksLikeDesignHub } from './design_hub.js';
import { isAuditKnownSafe, isTenantWrite } from './mcp/audit_tools.js';
import { isGestionConnector, isGestionReadTool } from './gestion_guard.js';

/** La herramienta de un conector tal y como la clasifica classifyTool (sabiendo si el conector es el hub de diseño). */
export function toolForClassify(db, connectorId, name) {
  const t = db.prepare('SELECT name, destructive FROM mcp_tools WHERE connector_id = ? AND name = ?').get(connectorId, name) ?? { name };
  let hub = false;
  try { hub = isHubDesignWrite(name) && looksLikeDesignHub(db.prepare('SELECT name FROM mcp_tools WHERE connector_id = ?').all(connectorId).map((r) => r.name)); } catch { hub = false; }
  let gestion = false;
  try { gestion = isGestionConnector(db.prepare('SELECT name FROM connectors WHERE id = ?').get(connectorId)); } catch { gestion = false; }
  return { ...t, hub, gestion };
}

/**
 * Permisos recordados: el motor ÚNICO de reglas de «recuerda lo que he decidido». Cuando un agente necesita permiso para algo
 * (un cambio en un conector o en el navegador, un plan para actuar, una máquina de pruebas, una credencial), antes de molestar a
 * una persona se miran estas reglas; una regla de «permitir» lo deja pasar sin preguntar (y queda en el registro como «permitido por
 * regla»), una de «no» lo frena con un motivo, y sin regla se pregunta como siempre.
 *
 * ORDEN de decisión (lo primero que se cumple manda):
 *   1. Un bloqueo de quien administra (herramienta en «No usar», conector apagado, proyecto en «solo consulta», máquinas apagadas…):
 *      ninguna regla lo salta. Se devuelve 'ask' con el motivo; la acción no se hace.
 *   2. Una regla de «no» vigente que encaje: se deniega. Un «no» gana siempre a un «sí» (también si el ámbito es más ancho).
 *   3. Una regla de «sí» vigente que encaje, y solo si la acción NO es crítica: se permite.
 *   4. Nada encaja: se pregunta (y la autonomía del proyecto decide lo suyo, como antes).
 *
 * LÍMITES DUROS: hay clases de acción que nunca se pueden recordar como «siempre», ni con regla manual: borrar datos, cambios masivos o
 * irreversibles, dinero, crear o cambiar credenciales, cambiar permisos o accesos, apagar la auditoría, asignar trabajo en Gestión,
 * y lo que el código ya reserva a una persona (planes de prioridad alta o urgente, credenciales de escritura o de acceso a máquinas).
 * Para esas, la tarjeta solo ofrece «Solo esta vez» y «No».
 */

export class PermissionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const KINDS = ['tool', 'plan', 'vm', 'secret'];
export const KIND_LABEL = { tool: 'cambios en sistemas', plan: 'planes para actuar', vm: 'máquinas de pruebas', secret: 'credenciales' };
export const EXPIRIES = ['forever', '30d', 'project_end'];
export const EXPIRY_LABEL = { forever: 'para siempre', '30d': 'durante 30 días', project_end: 'hasta que acabe el proyecto' };
const DAY = 86_400_000;

/* ------------------------------------------------------------------ clases críticas (límites duros) */

export const CRITICAL_CLASSES = {
  destructive: 'borra o destruye datos',
  mass: 'cambia muchas cosas a la vez o no se puede deshacer',
  financial: 'mueve dinero o hace un pago',
  credentials: 'crea o cambia credenciales o secretos',
  permissions: 'cambia permisos, accesos o usuarios',
  audit: 'toca el registro de auditoría',
  assign: 'asigna trabajo en Gestión (lo aprueba siempre una persona)',
  priority: 'es de prioridad alta o urgente (esas las decide siempre una persona)',
  machine: 'da una sesión en una máquina o escritura en un sistema',
  tenant: 'escribe en el tenant de Microsoft 365 de un cliente (lo aprueba siempre una persona)',
  gestion: 'escribe en Gestión (tickets, tareas, proyectos): lo confirma siempre una persona',
};

// Palabras (en el nombre de la herramienta, troceado) que ponen una acción en cada clase.
const WORDS = {
  destructive: ['delete', 'remove', 'drop', 'destroy', 'purge', 'wipe', 'erase', 'truncate', 'kill', 'uninstall', 'borrar', 'eliminar', 'quitar', 'destruir', 'vaciar', 'papelera', 'revoke', 'revocar'],
  mass: ['bulk', 'batch', 'mass', 'masivo', 'masiva', 'merge', 'fusionar', 'reset', 'restore', 'restaurar', 'sync', 'sincronizar', 'migrar', 'migrate', 'import', 'importar'],
  financial: ['pay', 'payment', 'refund', 'charge', 'invoice', 'bill', 'buy', 'purchase', 'checkout', 'wire', 'transfer', 'pagar', 'pago', 'cobrar', 'comprar', 'factura', 'facturar', 'abonar', 'transferir', 'remesa', 'cobro'],
  credentials: ['credential', 'credentials', 'secret', 'secrets', 'password', 'passwd', 'token', 'apikey', 'vault', 'certificate', 'credencial', 'credenciales', 'contrasena', 'secreto', 'clave', 'rotate', 'rotar'],
  permissions: ['role', 'roles', 'permission', 'permissions', 'permiso', 'permisos', 'acl', 'grant', 'privilege', 'privileges', 'user', 'users', 'usuario', 'usuarios', 'rol', 'acceso', 'access', 'share', 'unshare', 'compartir', 'invite', 'invitar'],
  audit: ['audit', 'auditoria', 'auditlog'],
};
const tokens = (name) => String(name ?? '')
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Qué clases críticas toca una herramienta de un conector. `tool` = { name, destructive }. */
export function classifyTool(tool = {}, args = null) {
  const classes = new Set();
  const toks = tokens(tool.name);
  if (tool.destructive) classes.add('destructive');
  // Escribir en el tenant de un cliente (panel de auditorías M365): límite duro, nunca se recuerda ni va solo.
  if (isTenantWrite(tool.name)) classes.add('tenant');
  // Escribir en Gestión: límite duro. Ni una regla «siempre», ni la autonomía, ni un plan aprobado lo hacen solos.
  if (tool.gestion && !isGestionReadTool(tool.name)) classes.add('gestion');
  // El hub de diseño solo guarda diseños (no toca tenants): sus escrituras de diseño no son críticas y se pueden recordar.
  // Borrar elementos de un diseño sí (no entra en isHubDesignWrite).
  if (tool.hub && isHubDesignWrite(tool.name)) return [...classes];
  // La llamada genérica a la API de la CMDB: leer (GET) no es crítico; cualquier otro método escribe en un sistema real.
  if (/^cmdb_api_request$/.test(String(tool.name ?? ''))) {
    const method = String(args?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') classes.add('machine');
    return [...classes];
  }
  for (const [cls, words] of Object.entries(WORDS)) if (toks.some((t) => words.includes(t))) classes.add(cls);
  // «auditoria» en las herramientas del panel de auditorías M365 (lanzar_auditoria, indice_auditoria) no es el registro de
  // auditoría de Teamit: lanzar una auditoría se puede recordar.
  if (isAuditKnownSafe(tool.name)) classes.delete('audit');
  // Muchos elementos de golpe: una lista larga en los argumentos es un cambio masivo.
  if (args && typeof args === 'object') {
    for (const v of Object.values(args)) if (Array.isArray(v) && v.length > 10) classes.add('mass');
  }
  return [...classes];
}

const BROWSER_WORDS = /\b(pagar|pago|comprar|tarjeta|card|iban|checkout|password|contrase[nñ]a|borrar|eliminar|delete|remove|cancelar suscripci[oó]n|transferir)\b/i;
/** Una acción del navegador (rellenar, pulsar, enviar) es crítica si toca dinero, contraseñas o borra algo. */
export function classifyBrowser(args = {}) {
  const text = JSON.stringify(args ?? {});
  const classes = [];
  if (/\b(pagar|pago|comprar|tarjeta|card|iban|checkout|transferir)\b/i.test(text)) classes.push('financial');
  if (/\b(password|contrase[nñ]a)\b/i.test(text)) classes.push('credentials');
  if (/\b(borrar|eliminar|delete|remove)\b/i.test(text)) classes.push('destructive');
  return BROWSER_WORDS.test(text) ? classes : [];
}

const PLAN_WORDS = [
  ['destructive', /\b(rm\s+-rf|drop\s+(table|database)|truncate|destroy|purge|wipe|delete|borrar|eliminar|destruir|formatear)\b/i],
  ['financial', /\b(pagar|pago|comprar|factura|cobrar|refund|invoice|payment)\b/i],
  ['credentials', /\b(contrase[nñ]a|password|credencial|secreto|api[_ -]?key|token)\b/i],
  ['permissions', /\b(permisos?|roles?|acl|privilegios?|usuarios?\s+(nuevo|admin))\b/i],
];
/** Un plan es crítico si es de prioridad alta o urgente (lo que ya reserva el nivel «confiar») o si nombra algo de lo anterior. */
export function classifyPlan({ priority = 'medium', text = '' } = {}) {
  const classes = [];
  if (['high', 'urgent'].includes(priority)) classes.push('priority');
  for (const [cls, re] of PLAN_WORDS) if (re.test(String(text))) classes.push(cls);
  return classes;
}

/** Una credencial: las de escritura y las que dan una sesión en una máquina no se recuerdan como «siempre». */
export function classifySecret(secret = {}) {
  const classes = [];
  if (secret.level === 'write') classes.push('machine');
  if (['ssh_key', 'ssh', 'proxmox'].includes(secret.type)) classes.push('machine');
  return [...new Set(classes)];
}

/** Resumen de clases para decírselo a la persona: «borra o destruye datos; mueve dinero…». null si no hay nada crítico. */
export function criticalReason(classes = []) {
  if (!classes.length) return null;
  return { classes, why: classes.map((c) => CRITICAL_CLASSES[c]).filter(Boolean).join('; ') };
}

/* ------------------------------------------------------------------ reglas */

const clean = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

/** ¿Ha acabado el proyecto de trabajo? (archivado, o todas sus tareas hechas) */
function workEnded(db, workId) {
  const w = db.prepare('SELECT archived_at FROM work_projects WHERE id = ?').get(workId);
  if (!w) return true;
  if (w.archived_at) return true;
  const t = db.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS d FROM tickets WHERE work_id = ?").get(workId);
  return Number(t.n) > 0 && Number(t.n) === Number(t.d);
}

/** ¿Está vigente? (no revocada, no caducada, su proyecto de trabajo no ha acabado) */
export function ruleActive(db, rule, now = Date.now()) {
  if (rule.revoked_at) return false;
  if (rule.expires_at != null && rule.expires_at <= now) return false;
  if (rule.work_id && workEnded(db, rule.work_id)) return false;
  return true;
}

const matches = (rule, req) => rule.kind === req.kind
  && (rule.agent_id == null || rule.agent_id === req.agentId)
  && (rule.project_id == null || rule.project_id === req.projectId)
  && (rule.connector_id == null || rule.connector_id === req.connectorId)
  && (rule.tool == null || rule.tool === req.tool)
  && (rule.target == null || rule.target === req.target);

/** Las reglas vigentes que encajan con una petición, las de «no» primero. */
export function matchingRules(db, req, now = Date.now()) {
  return db.prepare('SELECT * FROM permission_rules WHERE kind = ? AND revoked_at IS NULL').all(req.kind)
    .filter((r) => matches(r, req) && ruleActive(db, r, now))
    .sort((a, b) => (a.effect === b.effect ? a.created_at - b.created_at : a.effect === 'deny' ? -1 : 1));
}

/**
 * Qué se hace con una petición. req = { kind, agentId, projectId, connectorId, tool, target, critical: [clases], blocked: motivo|null }.
 * Devuelve { decision: 'allow'|'deny'|'ask', rule?, blocked?, critical? }. Ver el orden arriba.
 */
export function decide(db, req, now = Date.now()) {
  if (req.blocked) return { decision: 'ask', blocked: req.blocked };
  const rules = matchingRules(db, req, now);
  const deny = rules.find((r) => r.effect === 'deny');
  if (deny) return { decision: 'deny', rule: deny };
  const crit = criticalReason(req.critical);
  if (crit) return { decision: 'ask', critical: crit };
  const allow = rules.find((r) => r.effect === 'allow');
  if (allow) return { decision: 'allow', rule: allow };
  return { decision: 'ask' };
}

/** Apunta que una regla se ha usado y lo deja en el registro («permitido por regla» / «frenado por regla»). Sin avisos. */
export function noteUse(db, rule, { entityType, entityId, projectId = null, agentId = null, what = '' } = {}) {
  const now = Date.now();
  db.prepare('UPDATE permission_rules SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(now, rule.id);
  logEvent(db, {
    actor: agentId ? `agent:${agentId}` : 'system', type: rule.effect === 'allow' ? 'permission_rule_allowed' : 'permission_rule_denied',
    entity_type: entityType, entity_id: entityId, project_id: projectId,
    detail: { rule: rule.id, effect: rule.effect, kind: rule.kind, what: String(what).slice(0, 200), scope: scopeOf(rule), created_by: rule.created_by },
  });
}

const expiresFor = (db, expiry, workId, now) => {
  if (expiry === 'forever' || expiry == null) return { expires_at: null, work_id: null };
  if (expiry === '30d') return { expires_at: now + 30 * DAY, work_id: null };
  if (expiry === 'project_end') {
    if (!workId) throw new PermissionError('Esta petición no pertenece a un proyecto de trabajo: elige «para siempre» o «30 días»', 400);
    return { expires_at: null, work_id: workId };
  }
  throw new PermissionError('La duración no es válida', 400);
};

/** Quien puede crear una regla: un administrador, o el responsable del proyecto si la regla es de UN agente en SU proyecto. */
export function assertCanCreate(access, { project_id, agent_id }) {
  if (access.admin) return;
  if (!project_id) throw new PermissionError('Una regla para todos los proyectos solo la puede crear un administrador', 403);
  if (!agent_id) throw new PermissionError('Una regla para cualquier agente solo la puede crear un administrador', 403);
  if (!access.isManager(project_id)) throw new PermissionError('Solo un administrador o el responsable del proyecto puede dejar reglas', 403);
}

/** Se puede tocar (revocar, editar) si se podría haber creado. */
export const assertCanManage = assertCanCreate;

/**
 * Crea una regla. input = { effect, kind, agent_id, project_id, connector_id, tool, target, expiry, work_id, note, source_ref }.
 * `critical`: las clases críticas de la acción concreta (si las hay, no se puede recordar un «sí»). Lanza PermissionError.
 */
export function createRule(db, input, { actor, access, critical = [], now = Date.now() }) {
  const effect = input.effect;
  if (!['allow', 'deny'].includes(effect)) throw new PermissionError('effect debe ser allow o deny');
  if (!KINDS.includes(input.kind)) throw new PermissionError('kind no válido');
  const r = {
    kind: input.kind, effect,
    agent_id: clean(input.agent_id, 64), project_id: clean(input.project_id, 64), connector_id: clean(input.connector_id, 120),
    tool: clean(input.tool, 160), target: clean(input.target, 200),
  };
  assertCanCreate(access, r);
  if (r.agent_id && !db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(r.agent_id)) throw new PermissionError('El agente no existe', 404);
  if (r.project_id && !db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(r.project_id)) throw new PermissionError('El proyecto no existe', 404);
  if (r.kind === 'tool' && effect === 'allow' && !r.connector_id) throw new PermissionError('Para permitir hay que decir en qué conector: «todos los conectores» no se puede recordar', 400);
  if (r.kind === 'tool' && r.tool && !r.connector_id) throw new PermissionError('Una herramienta se elige dentro de un conector', 400);
  if (r.kind === 'plan' && effect === 'allow' && !(r.agent_id && r.project_id)) throw new PermissionError('Permitir planes solo se puede para un agente en un proyecto concreto', 400);
  if (r.kind === 'secret' && effect === 'allow' && !r.target) throw new PermissionError('Hay que decir de qué credencial se trata', 400);
  if (effect === 'allow' && critical.length) {
    throw new PermissionError(`Esto no se puede recordar como «siempre»: ${criticalReason(critical).why}. Solo se puede permitir esta vez.`, 409);
  }
  // Una regla de permitir con una herramienta concreta tampoco es posible si esa herramienta es crítica por su nombre.
  if (effect === 'allow' && r.kind === 'tool' && r.tool) {
    const cls = classifyTool(toolForClassify(db, r.connector_id, r.tool));
    if (cls.length) throw new PermissionError(`Esto no se puede recordar como «siempre»: ${criticalReason(cls).why}. Solo se puede permitir esta vez.`, 409);
  }
  // Gestión entera (o una escritura suya): nunca «siempre». Las escrituras en Gestión las confirma una persona cada vez.
  if (effect === 'allow' && r.kind === 'tool' && r.connector_id && (!r.tool || !isGestionReadTool(r.tool))) {
    const conn = db.prepare('SELECT name FROM connectors WHERE id = ?').get(r.connector_id);
    if (isGestionConnector(conn)) throw new PermissionError(`Esto no se puede recordar como «siempre»: ${CRITICAL_CLASSES.gestion}. Solo se puede permitir esta vez.`, 409);
  }
  const { expires_at, work_id } = expiresFor(db, input.expiry ?? 'forever', clean(input.work_id, 64), now);
  // La misma regla vigente no se duplica: se devuelve la que ya hay (con la duración nueva).
  const twin = db.prepare(
    `SELECT * FROM permission_rules WHERE revoked_at IS NULL AND kind = ? AND effect = ? AND agent_id IS ? AND project_id IS ? AND connector_id IS ? AND tool IS ? AND target IS ?`,
  ).all(r.kind, r.effect, r.agent_id, r.project_id, r.connector_id, r.tool, r.target).find((x) => ruleActive(db, x, now));
  if (twin) {
    db.prepare('UPDATE permission_rules SET expires_at = ?, work_id = ?, updated_at = ? WHERE id = ?').run(expires_at, work_id, now, twin.id);
    return get(db, twin.id);
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO permission_rules (id, effect, kind, agent_id, project_id, connector_id, tool, target, expires_at, work_id, note, created_by, created_at, updated_at, source_ref)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, effect, r.kind, r.agent_id, r.project_id, r.connector_id, r.tool, r.target, expires_at, work_id, clean(input.note, 300) ?? '', actor, now, now, clean(input.source_ref, 100));
  const rule = get(db, id);
  logEvent(db, { actor, type: 'permission_rule_created', entity_type: 'permission_rule', entity_id: id, project_id: r.project_id, detail: { effect, kind: r.kind, scope: scopeOf(rule), source: input.source_ref ?? null } });
  return rule;
}

export function get(db, id) {
  const r = db.prepare('SELECT * FROM permission_rules WHERE id = ?').get(id);
  if (!r) throw new PermissionError('Regla no encontrada', 404);
  return r;
}

/** Cambia una regla: permitir/no, ámbito o duración. Mismas comprobaciones que al crearla. */
export function updateRule(db, id, patch, { actor, access, critical = [], now = Date.now() }) {
  const cur = get(db, id);
  if (cur.revoked_at) throw new PermissionError('La regla ya está revocada', 409);
  assertCanManage(access, cur);
  const next = {
    effect: patch.effect ?? cur.effect, kind: cur.kind,
    agent_id: 'agent_id' in patch ? patch.agent_id : cur.agent_id, project_id: 'project_id' in patch ? patch.project_id : cur.project_id,
    connector_id: 'connector_id' in patch ? patch.connector_id : cur.connector_id, tool: 'tool' in patch ? patch.tool : cur.tool, target: 'target' in patch ? patch.target : cur.target,
    expiry: 'expiry' in patch ? patch.expiry : cur.work_id ? 'project_end' : cur.expires_at ? '30d' : 'forever',
    work_id: cur.work_id, note: 'note' in patch ? patch.note : cur.note,
  };
  // Se crea la nueva versión con las mismas validaciones y se retira la vieja (queda constancia de quién y cuándo).
  const fresh = createRule(db, { ...next, source_ref: cur.source_ref }, { actor, access, critical, now });
  if (fresh.id !== cur.id) {
    db.prepare('UPDATE permission_rules SET revoked_at = ?, revoked_by = ?, updated_at = ? WHERE id = ?').run(now, `${actor} (editada)`, now, cur.id);
    db.prepare('UPDATE permission_rules SET uses = ?, last_used_at = ?, created_at = ? WHERE id = ?').run(cur.uses, cur.last_used_at, cur.created_at, fresh.id);
  }
  logEvent(db, { actor, type: 'permission_rule_edited', entity_type: 'permission_rule', entity_id: fresh.id, project_id: fresh.project_id, detail: { from: cur.id, effect: fresh.effect, scope: scopeOf(fresh) } });
  return get(db, fresh.id);
}

/** Revoca una regla: deja de aplicarse al instante. */
export function revokeRule(db, id, { actor, access, now = Date.now() }) {
  const r = get(db, id);
  if (r.revoked_at) return r;
  assertCanManage(access, r);
  db.prepare('UPDATE permission_rules SET revoked_at = ?, revoked_by = ?, updated_at = ? WHERE id = ?').run(now, actor, now, id);
  logEvent(db, { actor, type: 'permission_rule_revoked', entity_type: 'permission_rule', entity_id: id, project_id: r.project_id, detail: { effect: r.effect, kind: r.kind, scope: scopeOf(r), uses: r.uses } });
  return get(db, id);
}

/* ------------------------------------------------------------------ cómo se cuenta una regla */

/** El ámbito de una regla, en claro, para el registro y para la pantalla. */
export function scopeOf(r) {
  return {
    agent: r.agent_id ?? 'cualquier agente', project: r.project_id ?? 'todos los proyectos',
    connector: r.connector_id ?? null, tool: r.tool ?? null, target: r.target ?? null,
    expires: r.work_id ? 'project_end' : r.expires_at ? new Date(r.expires_at).toISOString().slice(0, 10) : 'forever',
  };
}

/** Una regla vista por una persona: con frase, nombres, estado y quién la creó. */
export function describeRule(db, r, now = Date.now()) {
  const agent = r.agent_id ? db.prepare('SELECT name FROM agents WHERE id = ?').get(r.agent_id)?.name ?? r.agent_id : null;
  const project = r.project_id ? db.prepare('SELECT name FROM projects WHERE id = ?').get(r.project_id)?.name ?? r.project_id : null;
  const conn = r.connector_id ? (r.connector_id === 'navegador' ? 'el navegador' : db.prepare('SELECT name FROM connectors WHERE id = ?').get(r.connector_id)?.name ?? r.connector_id) : null;
  const who = agent ? `El agente ${agent}` : 'Cualquier agente';
  const where = project ? ` en ${project}` : ' en todos los proyectos';
  const dur = r.work_id ? ' hasta que acabe el proyecto' : r.expires_at ? ` hasta el ${new Date(r.expires_at).toLocaleDateString('es-ES')}` : '';
  let verb = r.effect === 'allow' ? 'puede' : 'NO puede';
  let what;
  if (r.kind === 'tool') what = `${r.tool ? `usar «${r.tool}»` : 'hacer cambios ordinarios'}${conn ? ` en ${conn}` : ' en cualquier sistema'}`;
  else if (r.kind === 'plan') what = 'actuar con sus planes';
  else if (r.kind === 'vm') what = `pedir máquinas${r.target ? ` de la plantilla ${r.target}` : ''}`;
  else what = `usar la credencial ${r.target ?? '(cualquiera)'}`;
  const sentence = `${who} ${verb} ${what}${r.effect === 'allow' ? ' sin preguntar' : ''}${where}${dur}.`;
  const state = r.revoked_at ? 'revoked' : ruleActive(db, r, now) ? 'active' : 'expired';
  return { ...r, agent_name: agent, project_name: project, connector_name: conn, sentence, state, scope: scopeOf(r) };
}

export function listRules(db, access, { state = null } = {}) {
  const rows = db.prepare('SELECT * FROM permission_rules ORDER BY revoked_at IS NOT NULL, created_at DESC LIMIT 500').all();
  return rows.filter((r) => access.admin || (r.project_id && access.can(r.project_id))).map((r) => describeRule(db, r)).filter((r) => !state || r.state === state);
}

/** Lo que un agente puede hacer por su cuenta (reglas de «sí» vigentes), para su ficha. */
export function agentRules(db, agentId, access) {
  return listRules(db, access, { state: 'active' }).filter((r) => r.agent_id === agentId || r.agent_id == null);
}
