// El hub de diseño: el conector MCP donde viven las herramientas de diseño del equipo («Diseñador de Migración IT (toda la
// aplicación)»). Un solo conector con diez canales de diseño (infra, correo, intune, backup, cloud, ficheros, redes, mapas,
// tenants y grupos) y un catálogo de clientes. Sus herramientas se llaman <canal>_<acción> (redes_leer_proyecto…) y tiene
// unas cuantas globales (estado_canales, listar_clientes, vincular_cliente, proponer_vinculos, cargar_organizaciones_gestion).
//
// Aquí se detecta (por sus herramientas, no por su nombre: se puede llamar de cualquier forma), se dice a los agentes que
// diseñen con él (bloques «hub.*» de Cerebro, solo si está conectado) y se guarda en caché lo que dice estado_canales.
//
// IntuneHub, SP Migrator y SP Permisos NO son el hub de diseño: actúan sobre tenants reales y nunca cuentan como diseño.
import { getPrompt } from './prompts.js';
import { toolAllowed } from './agent_settings.js';
import { nativeToolName } from './mcp/native.js';
import { assertCallable, createMcpPool, getMcp, isNative, isPinned, listMcp, mcpEnabled, mcpOf, setToolPolicy, toolsOf } from './mcp/registry.js';
import { logEvent } from './events.js';

export const HUB_NAME = 'Diseñador de Migración IT (toda la aplicación)';
export const HUB_CHANNELS = ['infra', 'correo', 'intune', 'backup', 'cloud', 'ficheros', 'redes', 'mapas', 'tenants', 'grupos'];
export const HUB_GLOBAL_TOOLS = ['estado_canales', 'listar_clientes', 'vincular_cliente', 'proponer_vinculos', 'cargar_organizaciones_gestion'];

/** Qué se diseña en cada canal (para la habilidad, la pantalla Diseños y el mapa). */
export const CHANNEL_INFO = {
  infra: { label: 'Infraestructura', what: 'servidores y CPD, virtualización, identidad local, DNS y certificados, fases, rollback e hypercare', example: 'migrar 12 VMs de VMware a Proxmox' },
  correo: { label: 'Correo', what: 'migración de correo a o entre Microsoft 365: dominios, DNS de correo, buzones, oleadas, coexistencia, SharePoint y OneDrive', example: 'pasar el correo de Google Workspace a Microsoft 365' },
  intune: { label: 'Intune', what: 'gestión de dispositivos: inscripción, cumplimiento, configuración, aplicaciones, baselines y migración a Entra ID', example: 'desplegar Intune en 80 portátiles' },
  backup: { label: 'Backup', what: 'copias y continuidad: políticas, destinos, plan de recuperación (DR) y pruebas de restauración', example: 'una política 3-2-1 para el servidor de ficheros' },
  cloud: { label: 'Cloud', what: 'migración a la nube: landing zone, suscripciones, redes y subredes, cargas, olas, seguridad y rollback', example: 'llevar el ERP a Azure' },
  ficheros: { label: 'Servidores de ficheros', what: 'recursos compartidos, permisos (ACL) y grupos, DFS, destinos (SharePoint, Azure Files), mapeos y corte', example: 'migrar \\\\srv01\\datos a SharePoint' },
  redes: { label: 'Redes', what: 'sedes, VLAN, WAN y VPN, wifi, firewall, racks, cableado, material (BOM) y diagramas (redes_generar_diagrama, redes_exportar_drawio)', example: 'el diagrama de red de la oficina de Bilbao' },
  mapas: { label: 'Mapas', what: 'la visión de conjunto de un cliente: nodos, conexiones y páginas que enlazan sus diseños', example: 'un mapa con todos los proyectos de un cliente' },
  tenants: { label: 'Tenants', what: 'migraciones de tenant a tenant de Microsoft 365 (fusiones y escisiones): inventario, identidad, dominios, oleadas, corte y análisis', example: 'fusionar el tenant de la filial con el de la matriz' },
  grupos: { label: 'Grupos de Entra ID', what: 'nomenclatura, capas, grupos y reglas dinámicas (grupos_simular_reglas) y scripts (grupos_generar_script)', example: 'grupos dinámicos por departamento y sede' },
};

/** Los agentes que diseñan: llevan la habilidad del hub («siempre») y su regla de enrutado. */
export const DESIGN_AGENTS = ['it-manager', 'arquitecto', 'sysadmin', 'redes', 'm365', 'backups-monitor'];

/** Conectores que nunca son de diseño (tocan tenants reales). */
const NOT_DESIGN = /intune[\s_-]*hub|sp[\s_-]*migrator|sp[\s_-]*permisos/i;
export const isNotDesignConnector = (c) => NOT_DESIGN.test(`${c?.name ?? ''} ${mcpOf(c ?? {}).slug ?? ''} ${mcpOf(c ?? {}).server ?? ''}`);

const deaccent = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const DESIGN_RE = /\bdisen(?:a|ar|o|os|e|es|ame|amelo|amos|emos|ando|ado|ada|ados|adas|ador)\b|plan(?:es)? de migracion|propuestas? tecnicas?|estudios? tecnicos?|arquitectur|diagramas? de red/;
/** ¿Es una petición de diseño? («diseña», «plan de migración», «propuesta técnica», «estudio técnico», «arquitectura», «diagrama de red»…). */
export const isDesignRequest = (text) => DESIGN_RE.test(deaccent(text));

const CORE = /_(resumen_diseno|listar_proyectos|leer_proyecto|huecos)$/;
/** Los canales que tiene un conjunto de herramientas (por el prefijo de sus nombres). */
export function hubChannelsOf(names) {
  const list = [...names];
  return HUB_CHANNELS.filter((c) => list.some((n) => n.startsWith(`${c}_`)));
}
/**
 * ¿Es el hub de diseño? Por sus herramientas: estado_canales y al menos dos canales con sus herramientas de diseño
 * (<canal>_resumen_diseno, _listar_proyectos, _leer_proyecto o _huecos). Su nombre no cuenta: se puede llamar de cualquier forma.
 */
export function looksLikeDesignHub(names) {
  const set = new Set([...names].map(String));
  const chans = new Set();
  for (const n of set) {
    const m = CORE.exec(n);
    if (!m) continue;
    const ch = n.slice(0, n.length - m[0].length);
    if (HUB_CHANNELS.includes(ch)) chans.add(ch);
  }
  // Con estado_canales bastan dos canales. Sin él (p. ej. un catálogo que se cortó al importarlo) hacen falta tres canales y
  // el catálogo de clientes: es el mismo hub, y decirle a los agentes que «no está conectado» les hacía abandonar el diseño.
  if (set.has('estado_canales')) return chans.size >= 2;
  return chans.size >= 3 && set.has('listar_clientes');
}

/** Las herramientas que solo leen del hub (para dejarlas como consulta con un clic: nunca las que escriben). */
const HUB_READ = /^(estado_canales|listar_clientes|[a-z]+_(listar_proyectos|leer_proyecto|leer_topologia|leer_necesidades|resumen_diseno|huecos|enums|info_cliente|grupos_referenciados|usos_grupos|listar_conexiones_recolector|listar_auditorias_panel))$/;
// Los análisis del hub (<canal>_analizar_*) que el propio hub declara «Solo lectura» también son consultas.
const HUB_ANALYSIS = /^[a-z]+_analizar_[a-z_]+$/;
export const isHubReadTool = (name, description = '') => HUB_READ.test(String(name)) || (HUB_ANALYSIS.test(String(name)) && /\bsolo lectura\b/i.test(String(description)));

/**
 * ¿Es una herramienta de diseño del hub que escribe en el diseño (set_*, crear_proyecto, nueva_version, importar_*, asignar_cliente,
 * vincular_cliente…)? Solo guardan diseños en el hub y no tocan tenants: no son críticas (se pueden recordar como «siempre»).
 * Borrar elementos (_eliminar_items) no entra: borrar sigue siendo crítico.
 */
const HUB_DESIGN_WRITE = new RegExp(`^((${HUB_CHANNELS.join('|')})_(set_[a-z_]+|crear_proyecto|crear_cliente|nueva_version|importar_[a-z_]+|asignar_cliente|enlace_info_cliente|proponer_[a-z_]+|aplicar_[a-z_]+|generar_[a-z_]+|construir_[a-z_]+|simular_[a-z_]+|analizar_[a-z_]+|recoger_[a-z_]+|mover_a_pagina|ordenar|enlazar_diseno|traer_disenos_cliente|sustituir_equipo|exportar_drawio|comprobar_antes_de_ejecutar|verificar_ejecucion|matriz_usuarios|impacto_estado_actual|usos_grupos|sugerencias_[a-z_]+|guia_faseado)|vincular_cliente|proponer_vinculos|cargar_organizaciones_gestion)$`);
export const isHubDesignWrite = (name) => HUB_DESIGN_WRITE.test(String(name)) && !/_eliminar_items$/.test(String(name));

/**
 * El hub de diseño configurado en Teamit, o null. Si hay varios, el que se puede usar. Con `projectId`, solo los que ve ese
 * proyecto (los compartidos y los suyos). Devuelve lo que hace falta para el prompt y las pantallas, sin secretos.
 */
export function findDesignHub(db, { projectId = null } = {}) {
  let rows = [];
  try { rows = listMcp(db); } catch { return null; }
  const found = [];
  for (const c of rows) {
    if (isNotDesignConnector(c)) continue;
    if (projectId && c.scope === 'project' && c.project_id !== projectId) continue;
    const tools = toolsOf(db, c.id);
    if (!looksLikeDesignHub(tools.map((t) => t.name))) continue;
    const m = mcpOf(c);
    const pinned = isNative(c) || isPinned(c);
    const usableTools = tools.filter((t) => t.policy !== 'off');
    const usable = mcpEnabled() && !!c.enabled && pinned && usableTools.length > 0;
    const server = isNative(c) ? m.server : m.slug;
    found.push({
      id: c.id, name: c.name, slug: m.slug ?? '', native: isNative(c), enabled: !!c.enabled, pinned, usable,
      scope: c.scope, project_id: c.project_id,
      prefix: server ? nativeToolName(server, '') : '',
      channels: hubChannelsOf(tools.map((t) => t.name)),
      tools: { total: tools.length, allow: tools.filter((t) => t.policy === 'allow').length, approve: tools.filter((t) => t.policy === 'approve').length, off: tools.filter((t) => t.policy === 'off').length },
      reads_pending: tools.filter((t) => isHubReadTool(t.name, t.description) && t.policy !== 'allow' && !t.destructive).map((t) => t.name),
      reason: usable ? '' : !mcpEnabled() ? 'Las integraciones están desactivadas en este servidor' : !c.enabled ? 'Está inactivo en Integraciones' : !pinned ? 'Su comando cambió desde la última revisión' : 'Todas sus herramientas están en «No usar»',
    });
  }
  return found.find((h) => h.usable) ?? found[0] ?? null;
}

/** ¿Está conectado y se puede usar? */
export const hubConnected = (db, opts) => !!findDesignHub(db, opts)?.usable;

/* ---------------------------------------------------------------- herramientas permitidas por agente */

const hubKeys = (db, hub) => toolsOf(db, hub.id).filter((t) => t.policy !== 'off').map((t) => `${hub.id}:${t.name}`);

/**
 * ¿Puede usar el hub con sus ajustes de Cerebro? Sin lista de herramientas (lo normal), todas. Con lista, las del hub que estén.
 * `settings`: { tools: null | [] } (getSettings). Devuelve { allowed, restricted, count, total }.
 */
export function hubAllowedBy(db, hub, settings) {
  if (!hub) return { allowed: false, restricted: false, count: 0, total: 0 };
  const keys = hubKeys(db, hub);
  if (!Array.isArray(settings?.tools)) return { allowed: keys.length > 0, restricted: false, count: keys.length, total: keys.length };
  const n = keys.filter((k) => { const i = k.indexOf(':'); return toolAllowed(settings, k.slice(0, i), k.slice(i + 1)); }).length;
  return { allowed: n > 0, restricted: true, count: n, total: keys.length };
}

/** Las claves «conector:herramienta» del hub que se pueden usar (para añadirlas a una lista restringida). */
export const hubToolKeys = (db, hub) => (hub ? hubKeys(db, hub) : []);

/* ---------------------------------------------------------------- lo que se dice a los agentes */

const channelList = (hub) => (hub.channels.length ? hub.channels : HUB_CHANNELS).join(', ');

/**
 * Líneas del prompt sobre el hub de diseño.
 *  - Conectado (y el agente puede usarlo): el chat del IT Manager y los agentes que diseñan reciben siempre la regla de
 *    enrutado, los conectores que no son de diseño, las escrituras y cómo pedir mejoras; los demás agentes de tickets,
 *    solo si el encargo es de diseño.
 *  - Sin conectar: solo si se pide un diseño, que lo diga y explique cómo conectarlo (en vez de improvisar).
 * `kind`: 'chat' | 'ticket'. `settings`: los ajustes de Cerebro de quien trabaja (su lista de herramientas).
 */
export function designHubLines(db, { kind = 'ticket', agentId = null, projectId = null, text = '', settings = null } = {}) {
  let hub = null;
  try { hub = findDesignHub(db, { projectId }); } catch { hub = null; }
  const design = isDesignRequest(text);
  const usable = hub?.usable && hubAllowedBy(db, hub, settings).allowed;
  if (usable) {
    const designer = kind === 'chat' || DESIGN_AGENTS.includes(agentId);
    if (!designer && !design) return [];
    const vars = { conector: hub.name, prefijo: hub.prefix || `${hub.slug}: `, canales: channelList(hub) };
    return [
      '',
      ...(kind === 'chat' ? [getPrompt(db, 'hub.enrutar.chat', vars)] : [getPrompt(db, 'hub.enrutar.tickets', vars)]),
      getPrompt(db, 'hub.excluidos'),
      getPrompt(db, 'hub.escrituras'),
      getPrompt(db, 'hub.mejoras.formato'),
      '',
    ];
  }
  if (!design) return [];
  const estado = !hub ? 'no está conectado en Teamit' : hub.usable ? 'tus ajustes de Cerebro no te dejan usar' : `está en Teamit pero no se puede usar (${hub.reason.toLowerCase()})`;
  return ['', getPrompt(db, 'hub.no_conectado', { estado }), ''];
}

/* ---------------------------------------------------------------- estado de los canales (caché) */

const STATUS_KEY = 'design_hub_status';
export const STATUS_TTL_MS = 60 * 60_000;

export function cachedStatus(db) {
  try { return JSON.parse(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(STATUS_KEY)?.value ?? 'null'); } catch { return null; }
}
function saveStatus(db, value, actor) {
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by')
    .run(STATUS_KEY, JSON.stringify(value), Date.now(), actor);
}

const parseJson = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
const truthy = (v) => (typeof v === 'boolean' ? v : typeof v === 'number' ? v > 0 : typeof v === 'string' ? /^(ok|activo|activa|conectado|conectada|disponible|si|sí|true|up|listo)$/i.test(v.trim()) : null);

/** Lo que devuelve estado_canales, en [{ id, ok, detail }]. Acepta lista u objeto; lo que no se entiende queda como «sin datos». */
export function parseChannelStatus(text, fallback = []) {
  const j = parseJson(String(text ?? '').trim());
  const src = j && typeof j === 'object' ? (Array.isArray(j) ? j : Array.isArray(j.canales) ? j.canales : Array.isArray(j.channels) ? j.channels : j.canales && typeof j.canales === 'object' ? j.canales : j) : null;
  const out = new Map();
  const add = (id, v) => {
    const key = deaccent(id).replace(/[^a-z]/g, '');
    if (!HUB_CHANNELS.includes(key)) return;
    const o = v && typeof v === 'object' ? v : { estado: v };
    const ok = truthy(o.ok ?? o.conectado ?? o.disponible ?? o.estado ?? o.status ?? o.activo);
    const detail = String(o.detalle ?? o.mensaje ?? o.message ?? o.error ?? (typeof o.estado === 'string' ? o.estado : '') ?? '').slice(0, 200);
    const raw = o.proyectos ?? o.projects ?? o.total;
    const projects = Array.isArray(raw) ? raw.length : typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    out.set(key, { id: key, ok, detail, ...(projects !== null ? { projects } : {}) });
  };
  if (Array.isArray(src)) for (const it of src) add(it?.canal ?? it?.channel ?? it?.id ?? it?.nombre ?? it?.name ?? '', it);
  else if (src && typeof src === 'object') for (const [k, v] of Object.entries(src)) add(k, v);
  else {
    // Texto libre: «infra: ok», «redes — sin conexión»…
    for (const line of String(text ?? '').split('\n')) {
      const m = /^\W*([a-záéíóú]+)\W+(.*)$/i.exec(line.trim());
      if (m) add(m[1], m[2]);
    }
  }
  for (const id of fallback) if (!out.has(id)) out.set(id, { id, ok: null, detail: '' });
  return HUB_CHANNELS.filter((c) => out.has(c)).map((c) => out.get(c));
}

/** Cuántos proyectos devuelve <canal>_listar_proyectos (lista, o un objeto con su lista). null si no se entiende. */
export function countProjects(text) {
  const j = parseJson(String(text ?? '').trim());
  if (Array.isArray(j)) return j.length;
  if (j && typeof j === 'object') {
    for (const k of ['proyectos', 'projects', 'items', 'resultados', 'data']) if (Array.isArray(j[k])) return j[k].length;
    for (const k of ['total', 'count']) if (Number.isFinite(j[k])) return j[k];
  }
  return null;
}

/**
 * Pregunta al hub su estado (estado_canales) y cuántos diseños hay por canal (<canal>_listar_proyectos, solo si se pueden
 * usar como consulta). Solo herramientas de consulta: nunca escribe. Guarda el resultado en caché y lo devuelve.
 */
export async function refreshHubStatus(db, vault, { actor = 'system', pool = null } = {}) {
  const hub = findDesignHub(db);
  if (!hub) throw Object.assign(new Error('No hay hub de diseño en Integraciones'), { status: 404 });
  if (!hub.usable) throw Object.assign(new Error(`El hub de diseño no se puede usar: ${hub.reason}`), { status: 409 });
  if (hub.native) {
    // Los conectores de la cuenta de Claude Code los arranca Claude Code, no Teamit: no se pueden consultar desde aquí.
    const value = { at: Date.now(), connector_id: hub.id, channels: hub.channels.map((id) => ({ id, ok: null, detail: '' })), error: 'Es un conector de tu cuenta de Claude: Teamit no lo puede consultar directamente (lo usan los agentes).' };
    saveStatus(db, value, actor);
    return value;
  }
  const connector = getMcp(db, hub.id);
  const own = !pool;
  const p = pool ?? createMcpPool({ db, vault, projectId: hub.project_id ?? 'general', mode: 'plan' });
  let value;
  try {
    let channels = hub.channels.map((id) => ({ id, ok: null, detail: '' }));
    let error = null;
    try {
      assertCallable(db, connector, 'estado_canales', 'read');
      const r = await p.call(connector, 'estado_canales', {});
      if (r.isError) error = `estado_canales: ${String(r.text).slice(0, 200)}`;
      else channels = parseChannelStatus(r.text, hub.channels);
    } catch (err) { error = String(err.message).slice(0, 200); }
    const tools = new Map(toolsOf(db, hub.id).map((t) => [t.name, t]));
    for (const ch of channels) {
      if (ch.projects != null) continue;
      const t = tools.get(`${ch.id}_listar_proyectos`);
      if (!t || t.policy !== 'allow') continue;
      try {
        const r = await p.call(connector, t.name, {});
        if (!r.isError) { const n = countProjects(r.text); if (n != null) ch.projects = n; }
      } catch { /* un canal que falla no tapa a los demás */ }
    }
    value = { at: Date.now(), connector_id: hub.id, channels, error };
  } finally {
    if (own) await p.closeAll();
  }
  saveStatus(db, value, actor);
  logEvent(db, { actor, type: 'design_hub_checked', entity_type: 'connector', entity_id: hub.id, detail: { channels: value.channels.length, error: value.error } });
  return value;
}

/** Lo que enseñan la pantalla Diseños y el mapa: si está conectado, sus canales y lo último que se supo de ellos. */
export function hubOverview(db) {
  const hub = findDesignHub(db);
  const cache = cachedStatus(db);
  const status = cache && hub && cache.connector_id === hub.id ? cache : null;
  return {
    name: HUB_NAME,
    connected: !!hub?.usable,
    hub: hub ? { id: hub.id, name: hub.name, native: hub.native, enabled: hub.enabled, usable: hub.usable, reason: hub.reason, channels: hub.channels, tools: hub.tools, reads_pending: hub.reads_pending } : null,
    channels: HUB_CHANNELS.map((id) => {
      const s = status?.channels?.find((c) => c.id === id);
      return { id, label: CHANNEL_INFO[id].label, what: CHANNEL_INFO[id].what, present: !!hub?.channels.includes(id), ok: s ? s.ok : null, detail: s?.detail ?? '', projects: s?.projects ?? null };
    }),
    status_at: status?.at ?? null,
    status_error: status?.error ?? null,
    stale: !status || Date.now() - status.at > STATUS_TTL_MS,
    how_to_connect: [
      'Abre Integraciones y pulsa «Importar de Claude Desktop» (o «Buscar en Claude Code» si el hub está en tu cuenta de Claude).',
      `Elige «${HUB_NAME}» y lista sus herramientas para revisarlas.`,
      'Actívalo: las consultas las usa el equipo solo; lo que escribe en el hub sigue pidiendo aprobación.',
    ],
  };
}

/**
 * Deja como consulta las herramientas del hub que solo leen (listar, leer, resumen, huecos, enums…). Lo decide un
 * administrador con un clic; nunca toca las que escriben ni las que declaran borrar.
 */
export function allowHubReads(db, { actor = 'system' } = {}) {
  const hub = findDesignHub(db);
  if (!hub) throw Object.assign(new Error('No hay hub de diseño en Integraciones'), { status: 404 });
  const changed = [];
  for (const name of hub.reads_pending) {
    setToolPolicy(db, hub.id, name, 'allow', { confirm: true, actor });
    changed.push(name);
  }
  return { changed };
}
