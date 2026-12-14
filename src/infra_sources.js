// Las fuentes para OBSERVAR la infraestructura de los clientes: la CMDB (la principal), la monitorización (Zabbix), la
// gestión de equipos (NinjaOne), la red (UniFi), el direccionamiento IP (phpIPAM) y el alojamiento (Plenit).
//
// Se detectan por sus herramientas, no por su nombre (se pueden llamar de cualquier forma), igual que el hub de diseño.
// Esprinet y Holded no son infraestructura (distribuidor y ERP): nunca cuentan, aunque se parezcan.
//
// Para los agentes son fuentes de CONSULTA. Lo que escriben (create_ci, update_ci, log_intervention, create_change…)
// sigue las reglas de aprobación de siempre: si no lo tienen como herramienta directa, lo proponen y una persona aprueba.
import { getPrompt } from './prompts.js';
import { toolAllowed } from './agent_settings.js';
import { nativeToolName } from './mcp/native.js';
import { isNative, isPinned, listMcp, mcpEnabled, mcpOf, toolsOf } from './mcp/registry.js';
import { AUDIT_LAUNCH, AUDIT_READS, TENANT_WRITES } from './mcp/audit_tools.js';

/** Los agentes que observan la infraestructura: llevan la habilidad («siempre») y la regla de enrutado. */
export const INFRA_AGENTS = ['it-manager', 'sysadmin', 'redes', 'm365', 'backups-monitor', 'arquitecto', 'seguridad'];

/**
 * Cada fuente: qué es, para qué sirve, cómo se reconoce (todas las de `all` y, si hay, al menos una de `any`), sus
 * consultas clave (las que se le dicen al agente) y lo que escribe (siempre con aprobación).
 */
export const INFRA_SOURCES = {
  cmdb: {
    label: 'Bandit CMDB', short: 'CMDB',
    role: 'la fuente principal: el inventario de cada cliente (equipos, servidores, VMs, red, aplicaciones), sus dependencias e impacto, IPs y subredes, bocas de switches, backups, software y licencias, contratos y renovaciones, planos y documentación',
    all: ['list_customers', 'search_cis', 'get_ci'], any: ['impact_analysis', 'ci_dependencies', 'customer_overview', 'infrastructure_graph'],
    reads: ['list_customers', 'customer_overview', 'search_cis', 'get_ci', 'cloud_services', 'cmdb_api_endpoints', 'cmdb_api_request', 'servers', 'server_roles', 'software_devices', 'ci_software', 'ci_dependencies', 'impact_analysis', 'infrastructure_graph', 'applications', 'connectivity', 'backup_overview', 'list_subnets', 'find_ip', 'device_ports', 'floor_plans', 'software_catalogue', 'list_contracts', 'contract_renewals', 'documentation', 'data_quality'],
    writes: ['create_ci', 'update_ci', 'add_relation', 'log_intervention', 'create_change'],
  },
  zabbix: {
    label: 'Zabbix', short: 'Zabbix',
    role: 'la monitorización en vivo: problemas y eventos abiertos, hosts, triggers e históricos',
    all: ['zabbix_problems', 'zabbix_hosts'], any: [],
    reads: ['zabbix_problems', 'zabbix_events', 'zabbix_hosts', 'zabbix_host_detail', 'zabbix_triggers', 'zabbix_history', 'zabbix_latest_data', 'zabbix_search'],
    writes: [],
  },
  ninjaone: {
    label: 'NinjaOne directo', short: 'NinjaOne',
    role: 'los equipos gestionados: ficha y detalle de cada dispositivo, parches, software instalado y actividad',
    all: ['ninja_get_device_os_patches'], any: ['ninja_list_devices', 'ninja_search_devices', 'ninja_get_organization_devices'],
    reads: ['ninja_search_devices', 'ninja_list_devices', 'ninja_get_organization_devices', 'ninja_get_device_details', 'ninja_get_device_os_patches', 'ninja_get_device_software', 'ninja_get_device_activities', 'ninja_get_device_last_user'],
    writes: [],
  },
  unifi: {
    label: 'UniFi Site Manager', short: 'UniFi',
    role: 'la red UniFi: sedes, equipos de red, clientes conectados, alarmas y salud',
    all: ['unifi_health'], any: ['unifi_list_devices', 'unifi_cloud_list_devices', 'unifi_list_sites'],
    reads: ['unifi_list_sites', 'unifi_health', 'unifi_list_devices', 'unifi_get_device', 'unifi_list_clients', 'unifi_find_client', 'unifi_alarms', 'unifi_site_snapshot'],
    writes: [],
  },
  phpipam: {
    label: 'phpIPAM', short: 'phpIPAM',
    role: 'el direccionamiento IP: subredes, direcciones, VLAN y su ocupación',
    all: ['phpipam_search_address'], any: ['phpipam_search_subnet', 'phpipam_get_subnet_addresses', 'phpipam_get_address_by_ip'],
    reads: ['phpipam_search_address', 'phpipam_get_address_by_ip', 'phpipam_search_hostname', 'phpipam_search_subnet', 'phpipam_get_subnet_addresses', 'phpipam_get_subnet_usage', 'phpipam_list_vlans'],
    writes: [],
  },
  plenit: {
    label: 'Plenit', short: 'Plenit',
    role: 'los servidores alojados: sus backups, red, puertos abiertos, almacenamiento y consumo',
    all: ['plenit_servidores'], any: ['plenit_backups', 'plenit_puertos_abiertos', 'plenit_red'],
    reads: ['plenit_organizaciones', 'plenit_servidores', 'plenit_backups', 'plenit_red', 'plenit_puertos_abiertos', 'plenit_almacenamiento', 'plenit_consumos', 'plenit_resumen'],
    writes: [],
  },
  // El panel de auditorías de Microsoft 365 (remoto, por el puente HTTP de Teamit). Lo que escribe en el tenant del cliente
  // lo aprueba siempre una persona (src/mcp/audit_tools.js).
  auditoria: {
    label: 'Auditorías M365 (Bandit)', short: 'Auditoría M365',
    role: 'el estado ACTUAL del tenant de Microsoft 365 de cada cliente según su última auditoría: seguridad, licencias, configuración, hallazgos y puntuación; y lanzar una auditoría nueva (con aprobación)',
    all: ['estado_tenant', 'ver_hallazgos'], any: [AUDIT_LAUNCH, 'estado_ejecucion', 'listar_clientes', 'indice_auditoria'],
    reads: ['estado_tenant', 'ver_hallazgos', ...AUDIT_READS.filter((n) => !['estado_tenant', 'ver_hallazgos'].includes(n))],
    writes: [AUDIT_LAUNCH, ...TENANT_WRITES],
  },
};
export const SOURCE_IDS = Object.keys(INFRA_SOURCES);

/** Nunca son infraestructura (distribuidor y ERP), aunque se llamen o se parezcan. */
const NOT_INFRA = /esprinet|holded/i;
export const isNotInfraConnector = (c) => NOT_INFRA.test(`${c?.name ?? ''} ${mcpOf(c ?? {}).slug ?? ''} ${mcpOf(c ?? {}).server ?? ''}`);

/** El nombre de la herramienta sin el prefijo de Claude Code (mcp__Servidor__herramienta → herramienta). */
export const bareTool = (n) => { const s = String(n ?? ''); const i = s.lastIndexOf('__'); return s.startsWith('mcp__') && i > 4 ? s.slice(i + 2) : s; };

/** Qué fuente es un conjunto de herramientas (por sus nombres), o null. Las de Esprinet y Holded nunca cuentan. */
export function sourceOf(names) {
  const set = new Set([...names].map(bareTool));
  if ([...set].some((n) => /^(esprinet|holded)_/.test(n))) return null;
  for (const id of SOURCE_IDS) {
    const s = INFRA_SOURCES[id];
    if (s.all.every((n) => set.has(n)) && (!s.any.length || s.any.some((n) => set.has(n)))) return id;
  }
  return null;
}

/**
 * Las fuentes configuradas en Teamit: { cmdb: {…} | null, zabbix: … }. Si una fuente está dos veces, la que se puede usar.
 * Con `projectId`, solo las que ve ese proyecto. Sin secretos: lo que hace falta para el prompt y las pantallas.
 */
export function findInfraSources(db, { projectId = null } = {}) {
  const out = Object.fromEntries(SOURCE_IDS.map((id) => [id, null]));
  let rows = [];
  try { rows = listMcp(db); } catch { return out; }
  for (const c of rows) {
    if (isNotInfraConnector(c)) continue;
    if (projectId && c.scope === 'project' && c.project_id !== projectId) continue;
    const tools = toolsOf(db, c.id);
    const id = sourceOf(tools.map((t) => t.name));
    if (!id) continue;
    const m = mcpOf(c);
    const pinned = isNative(c) || isPinned(c);
    const usableTools = tools.filter((t) => t.policy !== 'off');
    const usable = mcpEnabled() && !!c.enabled && pinned && usableTools.length > 0;
    const server = isNative(c) ? m.server : m.slug;
    const names = new Set(tools.map((t) => bareTool(t.name)));
    const s = INFRA_SOURCES[id];
    const item = {
      source: id, label: s.label, short: s.short, role: s.role,
      id: c.id, name: c.name, native: isNative(c), enabled: !!c.enabled, usable, scope: c.scope, project_id: c.project_id,
      prefix: server ? nativeToolName(server, '') : '',
      reads: s.reads.filter((n) => names.has(n)), writes: s.writes.filter((n) => names.has(n)),
      tools: { total: tools.length, allow: tools.filter((t) => t.policy === 'allow').length, approve: tools.filter((t) => t.policy === 'approve').length, off: tools.filter((t) => t.policy === 'off').length },
      reason: usable ? '' : !mcpEnabled() ? 'Las integraciones están desactivadas en este servidor' : !c.enabled ? 'Está inactivo en Integraciones' : !pinned ? 'Su comando cambió desde la última revisión' : 'Todas sus herramientas están en «No usar»',
    };
    if (!out[id] || (!out[id].usable && item.usable)) out[id] = item;
  }
  return out;
}

/** Las fuentes que se pueden usar ahora mismo (en el orden de INFRA_SOURCES). */
export const connectedSources = (db, opts) => Object.values(findInfraSources(db, opts)).filter((x) => x?.usable);

/** ¿Puede usar una fuente con sus ajustes de Cerebro? Sin lista de herramientas, todas; con lista, las de la fuente que estén. */
export function sourceAllowedBy(db, src, settings) {
  if (!src) return false;
  if (!Array.isArray(settings?.tools)) return true;
  return toolsOf(db, src.id).some((t) => t.policy !== 'off' && toolAllowed(settings, src.id, t.name));
}

/* ---------------------------------------------------------------- cuándo se observa */

const deaccent = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// Peticiones que son claramente de observar la infraestructura de un cliente (para decir que falta la CMDB).
const OBSERVE_RE = /\bcmdb\b|que tiene (el|este|ese) cliente|que afecta si (cae|se cae|falla)|\bimpacto\b|\binventario\b|infraestructura del cliente|\b(direccion(es)? )?ip\b|\bsubred(es)?\b|\bpuertos?\b|\bbocas?\b|\bswitch(es)?\b|\blicencias?\b|\bcontratos?\b|\brenovacion(es)?\b|\bdependencias\b/;
// Más amplio: cualquier incidencia o diagnóstico (para los agentes que no observan siempre).
const INFRA_RE = new RegExp(`${OBSERVE_RE.source}|\\bincidencias?\\b|\\bdiagnostic|\\bcaid[ao]s?\\b|no funciona|\\bse ha caido\\b|\\bbackups?\\b|\\bcopias? de seguridad\\b|\\bservidor(es)?\\b|\\bmonitoriza|\\bparches?\\b`);
/** ¿Es una petición de observar la infraestructura (qué tiene el cliente, qué afecta si cae X, IPs, puertos, licencias…)? */
export const isObserveRequest = (text) => OBSERVE_RE.test(deaccent(text));
/** ¿Tiene que ver con la infraestructura (además de lo anterior: incidencias, diagnósticos, caídas, backups, servidores…)? */
export const isInfraRequest = (text) => INFRA_RE.test(deaccent(text));

/* ---------------------------------------------------------------- dónde está cada dato (enrutado por tema) */

// Temas y, por orden, dónde se mira primero. La CMDB guarda también los datos de Microsoft 365 del cliente (tenant, usuarios,
// licencias, dispositivos, Intune y Entra): cloud_services da el resumen y su API web el detalle (cmdb_api_endpoints para
// encontrar el endpoint, cmdb_api_request con GET para leerlo). Después, el hub de diseño.
export const TOPICS = [
  {
    id: 'm365', label: 'Microsoft 365 / Entra ID / Intune',
    re: /\b(m365|microsoft[ -]?365|office 365|o365|entra( id)?|azure ad|aad|intune|autopilot|tenant|licencias?|exchange|teams|sharepoint|onedrive|acceso condicional|mfa|dispositivos?|hybrid join|connect sync|cloud sync)\b/,
    steps: [
      { source: 'cmdb', tools: ['cloud_services', 'cmdb_api_endpoints', 'cmdb_api_request', 'software_devices'], why: 'la CMDB tiene los datos de Microsoft 365 del cliente: cloud_services para el resumen; tenant, usuarios, licencias, dispositivos, Intune y Entra en su API (busca con cmdb_api_endpoints «tenant», «licenses», «users», «intune», «entra», «devices» y léelo con cmdb_api_request GET)' },
      { source: 'hub', tools: ['intune_listar_proyectos', 'intune_leer_proyecto', 'intune_huecos', 'tenants_listar_proyectos', 'grupos_listar_proyectos'], why: 'los diseños de Intune, tenants y grupos del cliente en el hub de diseño' },
    ],
  },
  {
    // El estado actual del tenant (seguridad, licencias, configuración, hallazgos, puntuación): el panel de auditorías primero.
    id: 'm365_estado', label: 'Estado del tenant de Microsoft 365 (seguridad, licencias, configuración, hallazgos)',
    re: /\b(m365|microsoft[ -]?365|office 365|o365|tenant|entra( id)?|azure ad|secure score|puntuacion|hallazgos?|auditoria( m365)?|seguridad del tenant|licencias?|acceso condicional|mfa|exchange online|defender|configuracion del tenant|buenas practicas)\b/,
    steps: [
      { source: 'auditoria', tools: ['estado_tenant', 'ver_hallazgos', 'ver_area', 'historico', 'estado_ejecucion', 'informes'], why: 'el panel de auditorías tiene el estado actual del tenant del cliente (seguridad, licencias, configuración, hallazgos y puntuación): estado_tenant y ver_hallazgos; si la auditoría es vieja (más de 30 días) o no hay, se propone lanzar_auditoria' },
    ],
  },
  {
    id: 'ad', label: 'Directorio Activo',
    re: /\b(directorio activo|active directory|controlador(es)? de dominio|dominio|fsmo|gpos?|unidades organizativas|ou|dc)\b/,
    steps: [
      { source: 'cmdb', tools: ['servers', 'server_roles', 'search_cis', 'get_ci', 'ci_dependencies', 'documentation'], why: 'los servidores del cliente, sus roles (controladores de dominio, DNS, DHCP…) y su documentación' },
      { source: 'hub', tools: ['intune_importar_inventario_ad', 'intune_leer_proyecto'], why: 'el inventario AD importado en el diseño de Intune' },
    ],
  },
  {
    id: 'equipos', label: 'Equipos y su software',
    re: /\b(equipos?|puestos?|portatil(es)?|workstations?|ordenadores?|inventario|software instalado|ram|garantia|sistema operativo|windows 1[01])\b/,
    steps: [
      { source: 'cmdb', tools: ['customer_overview', 'search_cis', 'get_ci', 'software_devices', 'ci_software'], why: 'el inventario de equipos del cliente (search_cis con ci_type workstation/laptop), su ficha y su software' },
      { source: 'ninjaone', tools: ['ninja_get_organization_devices', 'ninja_get_device_details', 'ninja_get_device_software'], why: 'el detalle en vivo de los equipos gestionados' },
    ],
  },
  {
    id: 'servidores', label: 'Servidores y aplicaciones',
    re: /\b(servidor(es)?|vm|maquinas? virtuales?|aplicacion(es)?|rdp|acceso remoto|escritorio remoto)\b/,
    steps: [
      { source: 'cmdb', tools: ['servers', 'server_roles', 'applications', 'search_cis', 'get_ci', 'infrastructure_graph'], why: 'los servidores, sus roles y las aplicaciones del cliente' },
      { source: 'zabbix', tools: ['zabbix_hosts', 'zabbix_problems'], why: 'su estado en vivo' },
    ],
  },
];

/** Por dónde empezar para un texto: [{ topic, label, steps: [{ source, tools, why }] }], en orden. Vacío si no encaja ningún tema. */
export function routeTopic(text) {
  const t = deaccent(text);
  return TOPICS.filter((x) => x.re.test(t)).map((x) => ({ topic: x.id, label: x.label, steps: x.steps }));
}

/* ---------------------------------------------------------------- lo que se dice a los agentes */

const list = (srcs) => srcs.map((s) => `- ${s.label} («${s.name}»${s.prefix ? `, herramientas ${s.prefix}…` : ''}): ${s.role}. Consultas clave: ${s.reads.slice(0, 12).join(', ') || 'las que tenga'}.`).join('\n');

/**
 * Líneas del prompt sobre las fuentes de infraestructura.
 *  - Con alguna conectada (y que sus ajustes le dejen usar): el chat y los agentes que observan reciben siempre la regla
 *    de enrutado, la disciplina, las escrituras y cómo pedir mejoras; los demás agentes, solo si el encargo va de
 *    infraestructura. Con el hub de diseño también conectado, la regla de leer el estado actual antes de diseñar.
 *  - Sin la CMDB: si se pide observar la infraestructura de un cliente (o el agente observa y hay otras fuentes), que lo
 *    diga y explique cómo conectarla, en vez de suponer.
 * `kind`: 'chat' | 'ticket'. `settings`: los ajustes de Cerebro de quien trabaja (su lista de herramientas).
 * `design`: si el encargo es de diseño y el hub de diseño está conectado (lo decide quien llama).
 */
export function infraLines(db, { kind = 'ticket', agentId = null, projectId = null, text = '', settings = null, design = false } = {}) {
  let found;
  try { found = findInfraSources(db, { projectId }); } catch { return []; }
  const srcs = Object.values(found).filter((s) => s?.usable && sourceAllowedBy(db, s, settings));
  const observer = kind === 'chat' || INFRA_AGENTS.includes(agentId);
  const relevant = observer || isInfraRequest(text);
  const out = [];
  if (srcs.length && relevant) {
    const vars = { fuentes: list(srcs) };
    out.push('', getPrompt(db, kind === 'chat' ? 'infra.enrutar.chat' : 'infra.enrutar.tickets', vars), getPrompt(db, 'infra.disciplina'), getPrompt(db, 'infra.escrituras'), getPrompt(db, 'infra.mejoras.formato'));
    if (design && found.cmdb?.usable) out.push(getPrompt(db, 'infra.diseno'));
    // Microsoft 365 / Entra / Intune: la CMDB primero (también guarda esos datos), después el hub.
    if (found.cmdb?.usable && (routeTopic(text).some((x) => x.topic === 'm365') || design)) out.push(getPrompt(db, 'infra.m365'));
  }
  // El panel de auditorías M365: de dónde sale el estado actual del tenant de un cliente. Solo si está conectado.
  const audit = found.auditoria?.usable && sourceAllowedBy(db, found.auditoria, settings);
  if (audit && (relevant || design || routeTopic(text).some((x) => x.topic === 'm365' || x.topic === 'm365_estado'))) {
    if (!out.length) out.push('');
    out.push(getPrompt(db, 'infra.auditoria_m365'));
  }
  const cmdbOk = !!found.cmdb?.usable && sourceAllowedBy(db, found.cmdb, settings);
  if (!cmdbOk && (isObserveRequest(text) || (srcs.length && relevant))) {
    const estado = !found.cmdb ? 'no está conectada en Teamit' : found.cmdb.usable ? 'tus ajustes de Cerebro no te dejan usar' : `está en Teamit pero no se puede usar (${found.cmdb.reason.toLowerCase()})`;
    out.push('', getPrompt(db, 'infra.cmdb_no_conectada', { estado }));
  }
  if (out.length) out.push('');
  return out;
}

/* ---------------------------------------------------------------- pantallas */

export const HOW_TO_CONNECT = [
  'Abre Integraciones y pulsa «Importar de Claude Desktop» (o «Buscar en Claude Code» si el conector está en tu cuenta de Claude).',
  'Elige la fuente (Bandit CMDB, Zabbix, NinjaOne, UniFi, phpIPAM o Plenit) y lista sus herramientas para revisarlas. Las auditorías M365: «Añadir integración › Auditorías M365 (Bandit)» y pega sus tres credenciales.',
  'Actívala: las consultas las usa el equipo solo; lo que escribe sigue pidiendo aprobación.',
];

/** Lo que enseñan Integraciones y el mapa: cada fuente, si está y si se puede usar. Sin secretos. */
export function infraOverview(db) {
  const found = findInfraSources(db);
  const sources = SOURCE_IDS.map((id) => {
    const s = found[id];
    const d = INFRA_SOURCES[id];
    return {
      id, label: d.label, role: d.role, main: id === 'cmdb', present: !!s, connected: !!s?.usable,
      connector: s ? { id: s.id, name: s.name, native: s.native, enabled: s.enabled, reason: s.reason, tools: s.tools, reads: s.reads.length, writes: s.writes.length } : null,
    };
  });
  return { sources, connected: sources.filter((s) => s.connected).length, cmdb: sources[0].connected, excluded: ['Esprinet', 'Holded'], how_to_connect: HOW_TO_CONNECT, agents: INFRA_AGENTS };
}
