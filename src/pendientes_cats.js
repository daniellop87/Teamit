/**
 * «Te esperan en Gestión»: las categorías de gestion.bandit.solutions/pendientes y cómo se traducen a herramientas del
 * conector de Gestión. Solo funciones puras (sin base de datos ni red): lo usan la sincronización, la preparación y la
 * pantalla, y se prueba sin nada alrededor.
 *
 *  - De dónde sale cada categoría (sources): listar_pendientes (la lista entera de «Te esperan», si Gestión la ofrece) o,
 *    hoy, listar_aprobaciones (cierres de becarios, entradas en Estudio técnico y consultas al arquitecto).
 *  - Qué lee el equipo de IA para preparar cada cosa (prepReads): solo herramientas de CONSULTA (READ_TOOLS).
 *  - Qué opciones hay y qué cambio exacto hace cada una (optionsFor, callFor): la herramienta la fija Teamit por categoría,
 *    los ids salen del elemento y los valores de listas leídas de Gestión. El modelo solo elige una opción y redacta un
 *    texto; nunca decide la herramienta, los ids ni valores fuera de la lista.
 */

const DAY = 86_400_000;
export const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[_\s]+/g, ' ').trim();
export const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, n);
const one = (s, n) => clip(s, n).replace(/\s+/g, ' ');
const uniq = (a) => [...new Set(a)];

/* ---------------------------------------------------------------- categorías */

/**
 * En el orden de la página. refKind: qué es el elemento (ticket | horizonte | externo | tarea | otro).
 * agent: el especialista de serie (pickAgent afina por el contenido). model: false si no hay nada que preparar.
 */
export const CATEGORIES = [
  { key: 'cierre_becario', label: 'Cierres de becarios', instruction: 'Aprobar o rechazar el cierre.', refKind: 'ticket', agent: 'service-desk-lead',
    re: /cierres? (de )?becari|solicitud(es)? de cierre|cierre/,
    guide: 'Comprueba que la incidencia está de verdad resuelta: que el hilo cierra el problema con el cliente, que la checklist no tiene obligatorias pendientes, que hay tiempo imputado razonable y que la solución está escrita. Gestión ya pasa su propia revisión automática (ia: aprobada, recurrida…; ia_motivos: por qué): compruébala con lo leído (por ejemplo, «no hay tiempo imputado» con ver_tiempos_ticket) y, si sigue sin resolverse, recomienda rechazar. Si algo falta, recomienda rechazar y redacta para el becario un motivo claro, amable y concreto (qué falta y cómo arreglarlo; por ejemplo, que impute el tiempo dedicado con una nota de lo que hizo).' },
  { key: 'tipo_actuacion', label: 'Tipo de actuación no admitido', instruction: 'Corregir el tipo en la incidencia o admitirlo en el cliente.', refKind: 'ticket', agent: 'service-desk-lead',
    re: /tipo.{0,6}actuacion|actuacion no admitid/,
    guide: 'Compara el tipo de actuación de la incidencia con los que admite el cliente. Lo normal es corregir la incidencia a un tipo admitido (di cuál y por qué encaja con lo que se hizo); admitir el tipo en el cliente solo tiene sentido si ese cliente de verdad contrata ese tipo de trabajo. Di cuál de las dos es más sensata y por qué.' },
  { key: 'revision_niveles', label: 'Revisión de niveles', instruction: 'Confirmar o corregir el nivel de la incidencia.', refKind: 'ticket', agent: 'service-desk-lead',
    re: /revision de niveles?|nivel/,
    guide: 'Mira la complejidad real de lo que se hizo (el hilo) y propone el nivel que le corresponde, solo de la lista de niveles válidos.' },
  { key: 'categorias_pedidas', label: 'Categorías pedidas', instruction: 'Crear la categoría pedida o usar una que ya exista.', refKind: 'ticket', agent: 'service-desk-lead',
    re: /categorias? pedid|pedir categoria/,
    guide: 'Si una categoría que ya existe encaja con lo pedido, propón usarla (solo de la lista de categorías válidas). Si ninguna encaja, recomienda crear la pedida a mano en NinjaOne.' },
  { key: 'listas_tareas', label: 'Listas de tareas propuestas', instruction: 'Aceptar o descartar la lista de tareas propuesta.', refKind: 'otro', agent: 'service-desk-lead', model: false,
    re: /listas? de tareas/ },
  { key: 'etiquetas_tareas', label: 'Etiquetas de proyecto en tareas', instruction: 'Poner la etiqueta en el proyecto, no en la tarea.', refKind: 'tarea', agent: 'service-desk-lead',
    re: /etiquetas? de proyecto/,
    guide: 'Las etiquetas de proyecto van en el proyecto, no en sus tareas. Propón qué etiqueta del catálogo poner en el proyecto, sin quitar las que ya tiene.' },
  { key: 'categoria_proyecto', label: '«Categoría proyecto» en incidencias', instruction: 'Poner una categoría de incidencia.', refKind: 'ticket', agent: 'service-desk-lead',
    re: /categoria (de )?proyecto/,
    guide: 'La incidencia lleva una categoría de proyecto. Propón la categoría de incidencia que le corresponde por lo que se hizo, solo de la lista de categorías válidas.' },
  { key: 'externos_sin_responsable', label: 'Externos sin responsable', instruction: 'Poner un responsable al técnico externo.', refKind: 'externo', agent: 'it-manager',
    re: /externos?/,
    guide: 'Sugiere quién del equipo debería ser el responsable de este técnico externo (solo de la lista de personas), con el motivo (cliente, especialidad, carga).' },
  { key: 'restas_puntos', label: 'Restas de puntos sin ver', instruction: 'Revisar la resta de puntos.', refKind: 'otro', agent: 'it-manager', model: false,
    re: /restas? de puntos|puntos/ },
  { key: 'duplicados', label: 'Duplicados por decidir', instruction: 'Fusionar las incidencias o dejarlas separadas.', refKind: 'ticket', agent: 'soporte-n2',
    re: /duplicad|fusion/,
    guide: 'Compara las dos incidencias (asunto, cliente, solicitante, fechas, hilo) y lo que dice la vista previa de la fusión. Recomienda fusionar solo si es el mismo problema del mismo cliente; di cuál se queda (la más completa o la más antigua) y por qué. Si no son el mismo problema, recomienda no fusionar.' },
  { key: 'velas_arquitecto', label: 'Velas esperando al arquitecto', instruction: 'Aprobar el estudio técnico o responder la consulta.', refKind: 'horizonte', agent: 'sysadmin',
    re: /arquitect|estudio tecnico|consulta tecnica/,
    guide: 'Eres la ayuda del arquitecto. Lee la vela y su hilo y prepara un esquema de estudio técnico (alcance, arquitectura propuesta, riesgos, esfuerzo orientativo en horas y preguntas al cliente) o el siguiente paso concreto. Si es una solicitud de entrada en Estudio técnico, recomienda aprobarla si hay datos suficientes o rechazarla diciendo qué falta.' },
  { key: 'velas_ganadas', label: 'Velas ganadas sin poner en marcha', instruction: 'Poner en marcha el proyecto.', refKind: 'horizonte', agent: 'it-manager',
    re: /velas? ganad|ganad/,
    guide: 'La vela está ganada y aún no se ha puesto en marcha. Propón el siguiente paso concreto (convertirla en proyecto, primera tarea, a quién asignarla y cuándo) y un esquema de arranque.' },
];
export const CATEGORY = new Map(CATEGORIES.map((c) => [c.key, c]));

/** La categoría de lo que diga Gestión: su clave, su título tal cual o, si no, por palabras. null si no se sabe. */
export function categoryOf(raw) {
  const k = fold(raw).replace(/[«»"']/g, '');
  if (!k) return null;
  for (const c of CATEGORIES) if (k === c.key.replace(/_/g, ' ') || k === fold(c.label).replace(/[«»"']/g, '')) return c.key;
  // Las más concretas primero (categoría proyecto antes que categorías pedidas; ganadas antes que arquitecto).
  for (const key of ['categoria_proyecto', 'categorias_pedidas', 'tipo_actuacion', 'etiquetas_tareas', 'listas_tareas', 'velas_ganadas', 'velas_arquitecto', 'cierre_becario', 'duplicados', 'restas_puntos', 'externos_sin_responsable', 'revision_niveles']) {
    if (CATEGORY.get(key).re.test(k)) return key;
  }
  return null;
}

/* ---------------------------------------------------------------- herramientas */

/** Las únicas herramientas que se usan para LEER. La preparación y la sincronización no pueden usar otras. */
export const READ_TOOLS = new Set([
  'listar_pendientes', 'listar_aprobaciones', 'quien_soy', 'empezar_aqui', 'ver_ticket', 'ver_hilo_ticket', 'ver_tareas_ticket',
  'ver_tiempos_ticket', 'ver_tipos_actuacion_cliente', 'ver_fusion', 'ver_horizonte', 'listar_horizontes', 'ver_externo',
  'listar_externos', 'listar_etiquetas_proyecto', 'listar_asignables',
]);

/** De dónde sale cada categoría hoy. listar_pendientes (si Gestión la ofrece) da todas. */
export const SOURCE_TOOLS = ['listar_pendientes', 'listar_aprobaciones'];
export const APPROVAL_CATEGORIES = ['cierre_becario', 'velas_arquitecto'];
export const sourceCovers = (tool) => (tool === 'listar_pendientes' ? CATEGORIES.map((c) => c.key) : tool === 'listar_aprobaciones' ? APPROVAL_CATEGORIES : []);

/**
 * Las escrituras que puede proponer cada categoría, con el esquema real del conector de Gestión (los conectores de la cuenta
 * de Claude no traen esquema a Teamit: este es el que se comprueba antes de enseñar y antes de hacer).
 */
export const WRITE_SCHEMAS = {
  resolver_solicitud_cierre: { required: ['id', 'decision'], properties: { id: { type: 'number' }, decision: { type: 'string', enum: ['aprobar', 'rechazar'] }, motivo: { type: 'string' }, campos: { type: 'object' } } },
  editar_ticket: { required: ['id'], properties: { id: { type: 'number' }, action_type: { type: 'string' }, group: { type: 'string' }, category_main: { type: 'string' }, category_other: { type: 'string' } } },
  fijar_tipos_actuacion_cliente: { required: ['organizacion', 'tipos'], properties: { organizacion: { type: 'string' }, tipos: { type: 'array' } } },
  fusionar_ticket: { required: ['id', 'destino'], properties: { id: { type: 'number' }, destino: { type: 'number' }, respuestas: { type: 'object' } } },
  resolver_solicitud_etapa: { required: ['request_id', 'decision'], properties: { request_id: { type: 'number' }, decision: { type: 'string', enum: ['aprobar', 'rechazar'] }, motivo: { type: 'string' } } },
  responder_consulta: { required: ['request_id', 'respuesta'], properties: { request_id: { type: 'number' }, respuesta: { type: 'string' } } },
  etiquetar_proyecto: { required: ['proyecto_id', 'etiquetas'], properties: { proyecto_id: { type: 'number' }, etiquetas: { type: 'array' } } },
};
export const WRITE_TOOLS = new Set(Object.keys(WRITE_SCHEMAS));

/** Comprueba una escritura contra su esquema: herramienta conocida, obligatorios, tipos, valores de lista y nada de más. */
export function checkWrite(tool, args) {
  const s = WRITE_SCHEMAS[tool];
  if (!s) return `«${tool}» no es una escritura que Teamit pueda proponer aquí`;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Los argumentos no son válidos';
  for (const k of s.required) if (args[k] === undefined || args[k] === '' || (typeof args[k] === 'number' && !Number.isFinite(args[k]))) return `Falta «${k}»`;
  for (const [k, v] of Object.entries(args)) {
    const p = s.properties[k];
    if (!p) return `«${k}» no es un argumento de ${tool}`;
    const ok = p.type === 'number' ? typeof v === 'number' && Number.isFinite(v) : p.type === 'string' ? typeof v === 'string' : p.type === 'array' ? Array.isArray(v) && v.every((x) => typeof x === 'string') : p.type === 'object' ? v && typeof v === 'object' && !Array.isArray(v) : true;
    if (!ok) return `«${k}» debe ser ${p.type}`;
    if (p.enum && !p.enum.includes(v)) return `«${k}» debe ser ${p.enum.join(' o ')}`;
  }
  if (JSON.stringify(args).length > 6000) return 'Los argumentos son demasiado largos';
  return null;
}

/* ---------------------------------------------------------------- leer respuestas */

export function parseJsonLoose(text) {
  if (text && typeof text === 'object') return text;
  const s = String(text ?? '');
  for (const cand of [s, s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1), s.slice(s.indexOf('['), s.lastIndexOf(']') + 1)]) {
    if (!cand) continue;
    try { return JSON.parse(cand); } catch { /* siguiente */ }
  }
  return null;
}
const scalar = (x) => (x == null ? '' : typeof x === 'string' || typeof x === 'number' ? String(x) : typeof x === 'object' && !Array.isArray(x) ? String(x.nombre ?? x.name ?? x.valor ?? x.value ?? x.label ?? x.titulo ?? '') : '');
/** El primer campo cuyo nombre (sin tildes, guiones ni mayúsculas) encaja. */
function pick(o, re) {
  if (!o || typeof o !== 'object') return '';
  for (const k of Object.keys(o)) if (re.test(fold(k))) { const v = scalar(o[k]); if (v) return v; }
  return '';
}
function pickRaw(o, re) {
  if (!o || typeof o !== 'object') return undefined;
  for (const k of Object.keys(o)) if (re.test(fold(k))) return o[k];
  return undefined;
}
const boolOf = (v) => (v === true || v === 'true' || v === 1 || v === 'si' || v === 'sí' ? true : v === false || v === 'false' || v === 0 || v === 'no' ? false : null);
const idOf = (v) => { const m = /\d{1,9}/.exec(String(v ?? '')); return m ? m[0] : ''; };

/**
 * AAAA-MM-DD de lo que diga Gestión: «2026-12-11 12:09» (hora local, listar_aprobaciones), «1796903466.63» (segundos
 * desde 1970 en texto, ver_ticket), «hoy», «hace 3 días»…
 */
export function sinceOf(v, now = Date.now()) {
  const s = String(v ?? '').trim();
  const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (/^\d{9,10}(\.\d+)?$/.test(s)) return day(Number(s) * 1000);
  if (/^\d{12,13}$/.test(s)) return day(Number(s));
  const f = fold(s);
  if (f === 'hoy') return day(now);
  if (f === 'ayer') return day(now - DAY);
  const ago = /hace (\d{1,3}) d/.exec(f);
  if (ago) return day(now - Number(ago[1]) * DAY);
  const es = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (es) return `${es[3]}-${es[2].padStart(2, '0')}-${es[1].padStart(2, '0')}`;
  return '';
}

const TITLE = /^(asunto|titulo|title|subject|nombre|resumen)$/;
const CLIENT = /^(cliente|organizacion|organization|client|org|empresa)$/;
const SINCE = /^(desde|fecha|creado|created( at)?|fecha solicitud|solicitado|pedido el|requested at|since)$/;
const OWNER = /^(responsable|aprobador|decide|le toca a|turno de|arquitecto|tecnico responsable)$/;
const MINE_FLAG = /^(te toca|tu turno|mio|para ti|es mio|mine)$/;
const WHO = /^(becario|solicitante|pedido por|tecnico|requested by|autor|quien)$/;
const LINK = /^(enlace|url|link)$/;

/**
 * Un elemento tal como lo dé Gestión, en la forma común. category: la clave; sub: etapa | consulta (velas).
 * approval: viene de listar_aprobaciones, donde «id» es SIEMPRE el de la solicitud (en un cierre, la incidencia va en
 * «ticket_id»; resolver_solicitud_cierre pide la incidencia, resolver_solicitud_etapa la solicitud).
 */
function normItem(o, category, { source, sub = '', approval = false } = {}) {
  const cat = CATEGORY.get(category);
  let refKind = cat.refKind;
  let refId = '', requestId = '';
  const tk = idOf(pick(o, /^(ticket id|id ticket|incidencia( id)?|ticket)$/));
  const hz = idOf(pick(o, /^(horizonte( id)?|horizon id|vela( id)?)$/));
  const ex = idOf(pick(o, /^(externo id|id externo|externo)$/));
  const req = idOf(pick(o, /^(solicitud( id)?|request id|id solicitud|consulta id)$/));
  const id = idOf(pick(o, /^id$/));
  const kindTxt = fold(pick(o, /^(tipo|kind|clase)$/));
  if (refKind === 'horizonte') { refId = hz || (req || approval ? '' : id); requestId = req || (hz || approval ? id : ''); }
  else if (refKind === 'externo') refId = ex || id;
  else if (category === 'cierre_becario' && approval) { refId = tk; requestId = tk ? '' : req || id; }
  else if (category === 'cierre_becario') { refId = tk || id; requestId = req && req !== refId ? req : ''; }
  else { refId = tk || id; requestId = req; }
  if (/horizonte|vela/.test(kindTxt) && refKind !== 'horizonte') refKind = 'horizonte';
  const flag = boolOf(pickRaw(o, MINE_FLAG));
  const out = {
    category, sub, source,
    ref_kind: refKind, ref_id: refId, request_id: requestId,
    title: one(pick(o, TITLE), 200),
    client: one(pick(o, CLIENT), 120),
    since: sinceOf(pick(o, SINCE)),
    owner: one(pick(o, OWNER), 80),
    who: one(pick(o, WHO), 80),
    mine_flag: flag,
    urgent: boolOf(pickRaw(o, /^(urgente|urgent|vencido)$/)) === true || /critical|critica|urgente/.test(fold(pick(o, /^(prioridad|priority)$/))),
    link: (() => { const l = pick(o, LINK); return /^https:\/\/[^\s]+$/.test(l) ? l.slice(0, 500) : ''; })(),
    detail: trimDetail(o),
  };
  // Duplicados: la otra incidencia; etiquetas: el proyecto y la etiqueta; categorías pedidas: el nombre pedido.
  if (category === 'duplicados') out.detail.otro = idOf(pick(o, /^(otro|otra|duplicado de|duplicada de|destino|posible duplicado|par|con)$/));
  if (category === 'etiquetas_tareas') {
    out.detail.proyecto_id = idOf(pick(o, /^(proyecto( id)?|project id)$/));
    out.detail.etiqueta = one(pick(o, /^(etiqueta|label)$/), 80);
    const cur = pickRaw(o, /^(etiquetas proyecto|etiquetas del proyecto|etiquetas actuales)$/);
    if (Array.isArray(cur)) out.detail.etiquetas_proyecto = cur.map((x) => one(scalar(x), 80)).filter(Boolean).slice(0, 30);
  }
  if (category === 'categorias_pedidas') out.detail.pedida = one(pick(o, /^(categoria|categoria pedida|nombre categoria|pedida)$/), 120);
  // Cierres: el id de la solicitud (solo para enseñarlo) y la revisión automática de Gestión («ia»: aprobada | recurrida…,
  // con sus motivos). Se enseñan como prueba y el especialista los comprueba.
  if (category === 'cierre_becario') {
    if (approval && id && id !== refId) out.detail.solicitud_id = id;
    const motivos = pickRaw(o, /^(ia motivos|motivos ia)$/);
    if (Array.isArray(motivos)) out.detail.ia_motivos = motivos.map((x) => one(scalar(x), 300)).filter(Boolean).slice(0, 8);
  }
  if (!out.title) out.title = one(pick(o, /^(descripcion|motivo|nota)$/), 200) || (refId ? `#${refId}` : cat.label);
  return out;
}

/** Lo que se guarda de lo que dijo Gestión: escalares cortos (sin objetos grandes), para enseñarlo y para preparar. */
function trimDetail(o) {
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(o ?? {})) {
    if (n >= 30) break;
    if (v == null || typeof v === 'object') continue;
    out[clip(k, 40)] = typeof v === 'string' ? clip(v, 400) : v;
    n++;
  }
  return out;
}

/** Todas las listas de objetos de una respuesta, con la clave que las contiene. */
function listsOf(obj) {
  const found = [];
  const walk = (o, key, d) => {
    if (!o || typeof o !== 'object' || d > 5) return;
    if (Array.isArray(o)) {
      if (o.some((x) => x && typeof x === 'object' && !Array.isArray(x))) found.push({ key, list: o });
      o.forEach((x) => walk(x, key, d + 1));
      return;
    }
    for (const [k, v] of Object.entries(o)) walk(v, k, d + 1);
  };
  walk(obj, '', 0);
  return found;
}

export const MAX_PER_CATEGORY = 30;

const subOf = (t) => (/consulta/.test(t) ? 'consulta' : /estudio|etapa/.test(t) ? 'etapa' : /cierre/.test(t) ? 'cierre' : '');
const PENDING = /^(pending|pendiente|abierta|open)$/;

/**
 * listar_aprobaciones → elementos de «Cierres de becarios» y «Velas esperando al arquitecto». La forma real es
 * { cierres: [...], etapas: [...] } (y, si un día llegan aparte, consultas: [...]); la lista de cada clave manda sobre el
 * «tipo» del elemento. Si no trae esas claves, se busca cualquier lista con «tipo». Lo que no esté pendiente se salta.
 * Devuelve { items, ok } (ok: false si no se entiende).
 */
export function parseApprovals(text) {
  const obj = parseJsonLoose(text);
  if (obj == null) return { items: [], ok: false };
  const known = obj && typeof obj === 'object' && !Array.isArray(obj)
    ? Object.entries(obj).filter(([k, v]) => Array.isArray(v) && subOf(fold(k))).map(([k, v]) => ({ key: k, list: v, sub: subOf(fold(k)) }))
    : [];
  const lists = known.length ? known : listsOf(obj).map(({ key, list }) => ({ key, list, sub: '' }));
  const items = [];
  for (const { key, list, sub: byKey } of lists) {
    for (const o of list) {
      if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
      const estado = fold(pick(o, /^(estado|status)$/));
      if (estado && !PENDING.test(estado)) continue;
      const sub = byKey || subOf(fold(`${pick(o, /^(tipo|kind|clase|categoria)$/)} ${key}`));
      if (!sub) continue;
      const it = normItem(o, sub === 'cierre' ? 'cierre_becario' : 'velas_arquitecto', { source: 'listar_aprobaciones', sub: sub === 'cierre' ? '' : sub, approval: true });
      if (it.ref_id || it.request_id) items.push(it);
    }
  }
  return { items: dedupe(items), ok: true };
}

/**
 * listar_pendientes (la lista entera de «Te esperan»): { categorias: [{ clave|titulo, total, elementos: [...] }] }.
 * Devuelve { items, ok, counts: { clave: total }, truncated: Set(clave) }.
 */
export function parsePendientes(text) {
  const obj = parseJsonLoose(text);
  if (obj == null) return { items: [], ok: false, counts: {}, truncated: new Set() };
  const cats = Array.isArray(obj) ? obj : Array.isArray(obj.categorias) ? obj.categorias : Array.isArray(obj.categories) ? obj.categories : [];
  const items = [];
  const counts = {};
  const truncated = new Set();
  for (const c of cats) {
    if (!c || typeof c !== 'object') continue;
    const key = categoryOf(pick(c, /^(clave|key|id)$/)) ?? categoryOf(pick(c, /^(titulo|title|nombre|categoria|label)$/));
    if (!key) continue;
    const list = pickRaw(c, /^(elementos|items|pendientes|lista|cosas)$/);
    const arr = Array.isArray(list) ? list.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) : [];
    const total = Number(pickRaw(c, /^(total|count|cuantos|n)$/));
    counts[key] = Number.isFinite(total) ? total : arr.length;
    if (arr.length > MAX_PER_CATEGORY || (Number.isFinite(total) && total > arr.length)) truncated.add(key);
    for (const o of arr.slice(0, MAX_PER_CATEGORY)) {
      const sub = key === 'velas_arquitecto' ? (/consulta/.test(fold(pick(o, /^(tipo|kind)$/))) ? 'consulta' : 'etapa') : '';
      const it = normItem(o, key, { source: 'listar_pendientes', sub });
      if (it.ref_id || it.request_id) items.push(it);
    }
  }
  return { items: dedupe(items), ok: true, counts, truncated };
}

/** Clave estable de un elemento: categoría + qué es + su id (las solicitudes, por su id de solicitud). */
export const itemKey = (it) => `${it.category}:${it.request_id ? `solicitud${it.sub ? '-' + it.sub : ''}:${it.request_id}` : `${it.ref_kind}:${it.ref_id}`}`;
function dedupe(items) {
  const seen = new Map();
  for (const it of items) if (!seen.has(itemKey(it))) seen.set(itemKey(it), it);
  return [...seen.values()];
}

/**
 * ¿Le toca a la persona? Lo que diga Gestión («te toca»); si no lo dice, el responsable comparado con cómo se llama la
 * persona en Gestión; si tampoco, lo que trae su propia lista de aprobaciones es suyo.
 */
export function turnOf(it, selves = []) {
  if (it.mine_flag === true) return { turn: 'mine', owner: '' };
  if (it.mine_flag === false) return { turn: 'other', owner: it.owner };
  if (it.owner) {
    const k = fold(it.owner);
    const mine = selves.some((s) => { const f = fold(s); return f && (f === k || f.startsWith(k + ' ') || k.startsWith(f + ' ')); });
    return mine ? { turn: 'mine', owner: '' } : { turn: 'other', owner: it.owner };
  }
  return { turn: 'mine', owner: '' };
}

/* ---------------------------------------------------------------- valores válidos */

const strList = (v) => (Array.isArray(v) ? v.map((x) => one(scalar(x), 120)).filter(Boolean) : []);

/**
 * Los valores válidos de empezar_aqui que hacen falta aquí: niveles (group), categorías de incidencia (category_main),
 * tipos de actuación y etiquetas. Lo que no aparezca no se ofrece (nunca se inventa un valor).
 */
export function parseCatalog(text) {
  const obj = parseJsonLoose(text);
  const out = { grupos: [], categorias: [], tipos_actuacion: [], etiquetas: [] };
  if (!obj || typeof obj !== 'object') return out;
  const walk = (o, path, d) => {
    if (!o || typeof o !== 'object' || d > 6) return;
    if (Array.isArray(o)) return;
    for (const [k, v] of Object.entries(o)) {
      const f = fold(k);
      const p = `${path} ${f}`;
      if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string' || (x && typeof x === 'object' && !Array.isArray(x) && scalar(x)))) {
        const list = strList(v);
        const project = /proyecto|vertical|horizonte|vela/.test(p);
        if (/^(group|groups|grupos?|niveles?)$/.test(f) && !project && !out.grupos.length) out.grupos = list;
        else if (/^(category main|categorias?|categories|categoria principal)$/.test(f) && !project && !out.categorias.length) out.categorias = list;
        else if (/^(action types?|tipos? (de )?actuacion(es)?|tipos actuacion)$/.test(f) && !out.tipos_actuacion.length) out.tipos_actuacion = list;
        else if (/^etiquetas?( proyecto)?$/.test(f) && !out.etiquetas.length) out.etiquetas = list;
      } else if (v && typeof v === 'object') walk(v, p, d + 1);
    }
  };
  walk(obj, '', 0);
  return out;
}

/** ver_tipos_actuacion_cliente → { restricted, admitted }. */
export function parseAdmitted(text) {
  const o = parseJsonLoose(text);
  if (!o || typeof o !== 'object') return { restricted: null, admitted: [] };
  const inner = Array.isArray(o) ? { tipos: o } : o;
  const admitted = strList(pickRaw(inner, /^(tipos|tipos admitidos|admitidos|permitidos|tipos permitidos|action types)$/));
  const r = boolOf(pickRaw(inner, /^(restringido|restricted)$/));
  return { restricted: r ?? admitted.length > 0, admitted };
}

/** Lo que falta por clasificar (clasificacion_pendiente de ver_ticket), dicho en castellano. */
export const CLASS_LABEL = { action: 'tipo de actuación', catmain: 'categoría principal', catother: 'otras categorías', group: 'nivel', onsite: 'presencial o no' };

/**
 * Lo que importa de ver_ticket: tipo de actuación, nivel, categoría, cliente, asunto, estado ({ id, nombre }), lo que falta
 * por clasificar (clasificacion_pendiente: action, catmain, catother, group, onsite), la checklist (tareas: { hechas,
 * obligatorias_pendientes, total }), quién la lleva y cuándo se creó (segundos desde 1970 en texto).
 */
export function parseTicket(text) {
  const o0 = parseJsonLoose(text);
  if (!o0 || typeof o0 !== 'object' || Array.isArray(o0)) return {};
  const o = o0.ticket && typeof o0.ticket === 'object' ? o0.ticket : o0.incidencia && typeof o0.incidencia === 'object' ? o0.incidencia : o0;
  const tasks = pickRaw(o, /^(tareas|checklist)$/);
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  return {
    action_type: one(pick(o, /^(action type|tipo de actuacion|tipo actuacion)$/), 120),
    group: one(pick(o, /^(group|grupo|nivel)$/), 60),
    category: one(pick(o, /^(category main|categoria|categoria principal)$/), 120),
    client: one(pick(o, CLIENT), 120),
    subject: one(pick(o, TITLE), 200),
    status: one(pick(o, /^(estado|status)$/), 40),
    pending_class: strList(pickRaw(o, /^(clasificacion pendiente|pending classification)$/)).map((x) => x.toLowerCase()).slice(0, 10),
    tasks: tasks && typeof tasks === 'object' && !Array.isArray(tasks)
      ? { done: num(tasks.hechas), required_pending: num(tasks.obligatorias_pendientes), total: num(tasks.total) } : null,
    assignee: one(pick(o, /^(asignado a|assignee|tecnico)$/), 80),
    created: sinceOf(pick(o, /^(creado|created( at)?)$/)),
  };
}

/** Lo que importa de listar_etiquetas_proyecto: los nombres. */
export function parseLabels(text) {
  const o = parseJsonLoose(text);
  const lists = listsOf(o);
  if (Array.isArray(o) && o.every((x) => typeof x === 'string')) return strList(o);
  const list = lists[0]?.list ?? [];
  return list.map((x) => one(pick(x, /^(nombre|name|etiqueta|label)$/), 80)).filter(Boolean).slice(0, 200);
}

/* ---------------------------------------------------------------- preparar: qué leer */

/** Las lecturas (herramienta, argumentos) para preparar un elemento. Todas de READ_TOOLS. */
export function prepReads(it) {
  const id = Number(it.ref_id);
  const has = Number.isFinite(id) && id > 0;
  const det = it.detail ?? {};
  switch (it.category) {
    case 'cierre_becario': return has ? [['ver_ticket', { id }], ['ver_hilo_ticket', { id, limite: 30 }], ['ver_tareas_ticket', { ticket_id: id }], ['ver_tiempos_ticket', { id }]] : [];
    case 'tipo_actuacion': return [...(has ? [['ver_ticket', { id }]] : []), ...(it.client ? [['ver_tipos_actuacion_cliente', { organizacion: it.client }]] : [])];
    case 'revision_niveles': return has ? [['ver_ticket', { id }], ['ver_hilo_ticket', { id, limite: 15 }]] : [];
    case 'categorias_pedidas':
    case 'categoria_proyecto': return has ? [['ver_ticket', { id }], ['ver_hilo_ticket', { id, limite: 10 }]] : [];
    case 'etiquetas_tareas': return [['listar_etiquetas_proyecto', { activas: true }]];
    case 'duplicados': {
      const b = Number(det.otro);
      return has && Number.isFinite(b) && b > 0 ? [['ver_ticket', { id }], ['ver_ticket', { id: b }], ['ver_fusion', { id, destino: b }]] : has ? [['ver_ticket', { id }]] : [];
    }
    case 'velas_arquitecto':
    case 'velas_ganadas': return has ? [['ver_horizonte', { id }], ...(it.category === 'velas_arquitecto' ? [['ver_hilo_ticket', { id, limite: 15 }]] : [])] : [];
    case 'externos_sin_responsable': return has ? [['ver_externo', { externo_id: id }]] : [];
    default: return [];
  }
}
/**
 * Lo que hay que leer después, con lo ya leído: en «Tipo de actuación», si «Te esperan» no traía el cliente, los tipos que
 * admite el cliente que dice la incidencia.
 */
export function moreReads(it, reads = {}) {
  if (it.category === 'tipo_actuacion' && !it.client && !(reads.ver_tipos_actuacion_cliente ?? []).length && (reads.ver_ticket ?? []).length) {
    const t = parseTicket(reads.ver_ticket[0]);
    if (t.client) return [['ver_tipos_actuacion_cliente', { organizacion: t.client }]];
  }
  return [];
}

/** Las categorías que necesitan los valores válidos de empezar_aqui. */
export const NEEDS_CATALOG = new Set(['revision_niveles', 'categorias_pedidas', 'categoria_proyecto']);
/** ¿Hacen falta los valores de empezar_aqui? También en «Tipo de actuación» si el cliente admite todos (restringido: false). */
export function needsCatalog(it, reads = {}) {
  if (NEEDS_CATALOG.has(it.category)) return true;
  const adm = (reads.ver_tipos_actuacion_cliente ?? [])[0];
  return it.category === 'tipo_actuacion' && !!adm && parseAdmitted(adm).restricted === false;
}

/**
 * El contexto con el que se construyen las opciones y el cambio exacto: ids, cliente y las listas leídas de Gestión.
 * reads: { herramienta: [texto, …] } con lo leído. catalog: parseCatalog. people: nombres del equipo humano de Teamit.
 */
export function buildContext(it, { reads = {}, catalog = null, people = [] } = {}) {
  const first = (t) => (reads[t] ?? [])[0];
  const ticket = first('ver_ticket') ? parseTicket(first('ver_ticket')) : {};
  const ctx = {
    category: it.category, sub: it.sub || it.detail?.sub || '', ref_id: it.ref_id, request_id: it.request_id, title: it.title,
    client: it.client || ticket.client || '',
  };
  const cat = catalog ?? { grupos: [], categorias: [], tipos_actuacion: [], etiquetas: [] };
  const warnings = [];
  const missing = (ticket.pending_class ?? []).map((k) => CLASS_LABEL[k] ?? k);
  if (it.category === 'cierre_becario') {
    // La revisión automática de Gestión y la checklist: hechos que se enseñan siempre, se elija lo que se elija.
    const ia = one(it.detail?.ia ?? '', 40);
    const motivos = Array.isArray(it.detail?.ia_motivos) ? it.detail.ia_motivos : [];
    ctx.ia = ia;
    ctx.ia_motivos = motivos;
    if (ia && !/^(aprobada|ok|valida|correcta)$/.test(fold(ia))) warnings.push(`La revisión automática de Gestión dice «${ia}»${motivos.length ? `: ${motivos.join(' ')}` : '.'}`);
    ctx.required_pending = ticket.tasks?.required_pending ?? null;
    if (ctx.required_pending > 0) warnings.push(`La checklist tiene ${ctx.required_pending} ${ctx.required_pending === 1 ? 'tarea obligatoria pendiente' : 'tareas obligatorias pendientes'}: aprobar fallaría.`);
    if (missing.length) warnings.push(`A la incidencia le falta por clasificar: ${missing.join(', ')}. Al aprobar, Gestión puede negarse a cerrarla hasta que se rellene.`);
  }
  if (it.category === 'tipo_actuacion') {
    const adm = first('ver_tipos_actuacion_cliente') ? parseAdmitted(first('ver_tipos_actuacion_cliente')) : { restricted: null, admitted: [] };
    ctx.current_type = ticket.action_type || one(it.detail?.tipo_actuacion ?? it.detail?.action_type ?? '', 120);
    ctx.no_type = !ctx.current_type && (ticket.pending_class ?? []).includes('action');
    // restringido: false = el cliente admite todos: se ofrecen los tipos válidos de Gestión (empezar_aqui).
    const pool = adm.restricted === false ? cat.tipos_actuacion : adm.admitted;
    ctx.admitted = pool.filter((t) => fold(t) !== fold(ctx.current_type));
    ctx.restricted = adm.restricted;
    ctx.all_admitted = adm.admitted;
    if (adm.restricted === true) warnings.push(`El cliente solo admite: ${adm.admitted.join(', ') || '(ninguno)'}.`);
    if (ctx.no_type) warnings.push('La incidencia aún no tiene tipo de actuación.');
  }
  ctx.warnings = warnings;
  if (it.category === 'revision_niveles') { ctx.current = ticket.group; ctx.choices = cat.grupos; }
  if (it.category === 'categorias_pedidas') { ctx.current = ticket.category; ctx.requested = it.detail?.pedida || ''; ctx.choices = cat.categorias; }
  if (it.category === 'categoria_proyecto') { ctx.current = ticket.category; ctx.choices = cat.categorias.filter((c) => fold(c) !== fold(ticket.category)); }
  if (it.category === 'etiquetas_tareas') {
    ctx.proyecto_id = it.detail?.proyecto_id || '';
    ctx.label = it.detail?.etiqueta || '';
    ctx.current_labels = Array.isArray(it.detail?.etiquetas_proyecto) ? it.detail.etiquetas_proyecto : null;
    ctx.choices = first('listar_etiquetas_proyecto') ? parseLabels(first('listar_etiquetas_proyecto')) : cat.etiquetas;
  }
  if (it.category === 'duplicados') {
    ctx.pair = [it.ref_id, String(it.detail?.otro ?? '')].filter((x) => /^\d+$/.test(x));
  }
  if (it.category === 'externos_sin_responsable') ctx.people = people.slice(0, 40);
  return ctx;
}

/* ---------------------------------------------------------------- opciones y cambio exacto */

const TEXT_MAX = 1000;
const quote = (v) => `«${v}»`;

/**
 * Las opciones de un elemento, ya con sus valores válidos. Serializable (va a la pantalla tal cual):
 * { key, label, tool|null, manual, irreversible, value?: { name, label, choices }, text?: { label, required, max }, disabled? }.
 */
export function optionsFor(it, ctx = {}) {
  const id = Number(ctx.ref_id ?? it.ref_id);
  const okId = Number.isFinite(id) && id > 0;
  const noId = okId ? undefined : 'Falta el número de la incidencia';
  const req = Number(ctx.request_id ?? it.request_id);
  const okReq = Number.isFinite(req) && req > 0;
  const manual = (key, label) => ({ key, label, tool: null, manual: true });
  switch (it.category) {
    case 'cierre_becario': {
      const pending = Number(ctx.required_pending) > 0;
      const approve = { key: 'aprobar', label: 'Aprobar el cierre', tool: 'resolver_solicitud_cierre',
        disabled: noId ?? (pending ? 'La checklist tiene tareas obligatorias pendientes: el cierre fallaría' : undefined) };
      // El motivo que se sugiere al cambiar (solo en la pantalla; nunca va al modelo fuera de los datos).
      const hint = (ctx.ia_motivos ?? []).length ? clip(`Antes de pedir el cierre, revisa esto: ${ctx.ia_motivos.join(' ')}`, TEXT_MAX) : '';
      const reject = { key: 'rechazar', label: 'Rechazar el cierre', tool: 'resolver_solicitud_cierre', text: { label: 'Motivo para el becario', required: true, max: TEXT_MAX, ...(hint ? { suggested: hint } : {}) }, disabled: noId };
      // Si la revisión de Gestión lo ha recurrido o la checklist no deja cerrar, rechazar va primero.
      const flagged = pending || (ctx.ia && !/^(aprobada|ok|valida|correcta)$/.test(fold(ctx.ia)));
      return flagged ? [reject, approve] : [approve, reject];
    }
    case 'tipo_actuacion':
      return [
        { key: 'cambiar_tipo', label: ctx.no_type ? 'Poner el tipo en la incidencia' : 'Cambiar el tipo en la incidencia', tool: 'editar_ticket',
          value: { name: 'tipo', label: ctx.restricted === false ? 'Tipo de actuación' : 'Tipo admitido por el cliente', choices: ctx.admitted ?? [] },
          disabled: noId ?? (ctx.admitted?.length ? undefined : ctx.restricted === false ? 'Gestión no ha dado la lista de tipos de actuación' : 'No se sabe qué tipos admite el cliente') },
        { key: 'admitir_tipo', label: ctx.current_type ? `Admitir ${quote(ctx.current_type)} en el cliente` : 'Admitir el tipo en el cliente', tool: 'fijar_tipos_actuacion_cliente',
          disabled: !ctx.client ? 'No se sabe el cliente' : ctx.restricted === false ? 'El cliente ya admite todos los tipos' : ctx.no_type ? 'La incidencia aún no tiene tipo de actuación' : !ctx.current_type ? 'No se sabe el tipo de la incidencia' : ctx.restricted !== true ? 'No se ha podido leer la lista de tipos del cliente' : undefined },
      ];
    case 'revision_niveles':
      return [
        { key: 'cambiar_nivel', label: 'Poner el nivel correcto', tool: 'editar_ticket', value: { name: 'nivel', label: 'Nivel', choices: ctx.choices ?? [] },
          disabled: noId ?? (ctx.choices?.length ? undefined : 'Gestión no ha dado la lista de niveles') },
        manual('mantener', 'Dejar el nivel como está (se confirma en Gestión)'),
      ];
    case 'categorias_pedidas':
      return [
        { key: 'usar_existente', label: 'Usar una categoría que ya existe', tool: 'editar_ticket', value: { name: 'categoria', label: 'Categoría', choices: ctx.choices ?? [] },
          disabled: noId ?? (ctx.choices?.length ? undefined : 'Gestión no ha dado la lista de categorías') },
        manual('crear_a_mano', 'Crear la categoría pedida en NinjaOne (a mano)'),
      ];
    case 'categoria_proyecto':
      return [
        { key: 'cambiar_categoria', label: 'Poner una categoría de incidencia', tool: 'editar_ticket', value: { name: 'categoria', label: 'Categoría', choices: ctx.choices ?? [] },
          disabled: noId ?? (ctx.choices?.length ? undefined : 'Gestión no ha dado la lista de categorías') },
      ];
    case 'etiquetas_tareas': {
      const pid = Number(ctx.proyecto_id);
      return [
        { key: 'etiquetar_proyecto', label: 'Poner la etiqueta en el proyecto', tool: 'etiquetar_proyecto', value: { name: 'etiqueta', label: 'Etiqueta', choices: ctx.choices ?? [] },
          disabled: !(Number.isFinite(pid) && pid > 0) ? 'No se sabe el proyecto' : !Array.isArray(ctx.current_labels) ? 'No se saben las etiquetas que ya tiene el proyecto (se borrarían)' : ctx.choices?.length ? undefined : 'Gestión no ha dado el catálogo de etiquetas' },
        manual('a_mano', 'Quitarla de la tarea en Gestión (a mano)'),
      ];
    }
    case 'duplicados':
      return [
        { key: 'fusionar', label: 'Fusionar las dos incidencias', tool: 'fusionar_ticket', irreversible: true, value: { name: 'destino', label: 'La que se queda', choices: (ctx.pair ?? []).map((x) => `#${x}`) },
          disabled: (ctx.pair ?? []).length === 2 ? undefined : 'No se sabe cuál es la otra incidencia' },
        manual('no_fusionar', 'No son duplicados (se decide en Gestión)'),
      ];
    case 'velas_arquitecto':
      if ((ctx.sub || it.sub) === 'consulta') {
        return [{ key: 'responder', label: 'Responder la consulta técnica', tool: 'responder_consulta', text: { label: 'Respuesta del arquitecto', required: true, max: 3000 }, disabled: okReq ? undefined : 'Falta el número de la solicitud' }];
      }
      return [
        { key: 'aprobar', label: 'Aprobar la entrada en Estudio técnico', tool: 'resolver_solicitud_etapa', disabled: okReq ? undefined : 'Falta el número de la solicitud' },
        { key: 'rechazar', label: 'Rechazar la entrada en Estudio técnico', tool: 'resolver_solicitud_etapa', text: { label: 'Motivo (qué falta)', required: true, max: TEXT_MAX }, disabled: okReq ? undefined : 'Falta el número de la solicitud' },
      ];
    case 'velas_ganadas':
      return [manual('poner_en_marcha', 'Ponerla en marcha en Gestión (convertirla en proyecto)')];
    case 'externos_sin_responsable':
      return [{ ...manual('responsable', 'Poner este responsable en Gestión (a mano)'), value: { name: 'persona', label: 'Responsable', choices: ctx.people ?? [] } }];
    case 'listas_tareas':
      return [manual('revisar', 'Revisar la lista en Gestión')];
    case 'restas_puntos':
      return [manual('revisar', 'Revisar la resta en Gestión')];
    default:
      return [];
  }
}

/** El valor de la lista que corresponde a lo que se elige (igual, o igual sin tildes ni mayúsculas). null si no está. */
export function canonical(choices, v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim();
  if (!s) return null;
  return choices.find((c) => c === s) ?? choices.find((c) => fold(c) === fold(s)) ?? null;
}

/** El cambio exacto de una elección ya validada: { tool, args } o null si se hace a mano. */
export function callFor(it, ctx, choice) {
  const id = Number(ctx.ref_id ?? it.ref_id);
  const req = Number(ctx.request_id ?? it.request_id);
  const v = choice.values ?? {};
  const t = choice.text ?? '';
  switch (`${it.category}:${choice.option}`) {
    case 'cierre_becario:aprobar': return { tool: 'resolver_solicitud_cierre', args: { id, decision: 'aprobar' } };
    case 'cierre_becario:rechazar': return { tool: 'resolver_solicitud_cierre', args: { id, decision: 'rechazar', motivo: t } };
    case 'tipo_actuacion:cambiar_tipo': return { tool: 'editar_ticket', args: { id, action_type: v.tipo } };
    case 'tipo_actuacion:admitir_tipo': return { tool: 'fijar_tipos_actuacion_cliente', args: { organizacion: ctx.client, tipos: uniq([...(ctx.all_admitted ?? []), ctx.current_type]) } };
    case 'revision_niveles:cambiar_nivel': return { tool: 'editar_ticket', args: { id, group: v.nivel } };
    case 'categorias_pedidas:usar_existente':
    case 'categoria_proyecto:cambiar_categoria': return { tool: 'editar_ticket', args: { id, category_main: v.categoria } };
    case 'etiquetas_tareas:etiquetar_proyecto': return { tool: 'etiquetar_proyecto', args: { proyecto_id: Number(ctx.proyecto_id), etiquetas: uniq([...(ctx.current_labels ?? []), v.etiqueta]) } };
    case 'duplicados:fusionar': {
      const keep = Number(String(v.destino).replace('#', ''));
      const other = (ctx.pair ?? []).map(Number).find((x) => x !== keep);
      return { tool: 'fusionar_ticket', args: { id: other, destino: keep } };
    }
    case 'velas_arquitecto:aprobar': return { tool: 'resolver_solicitud_etapa', args: { request_id: req, decision: 'aprobar' } };
    case 'velas_arquitecto:rechazar': return { tool: 'resolver_solicitud_etapa', args: { request_id: req, decision: 'rechazar', motivo: t } };
    case 'velas_arquitecto:responder': return { tool: 'responder_consulta', args: { request_id: req, respuesta: t } };
    default: return null;
  }
}

/**
 * Valida una elección (la del modelo o la de «Cambiar»): la opción tiene que ser una de las válidas y no estar
 * desactivada, los valores de su lista y el texto dentro de su tope. Cualquier «tool» o «arguments» que traiga se ignora:
 * el cambio lo construye callFor. Devuelve { ok, choice, call, error }.
 */
export function validateChoice(it, ctx, raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const key = one(r.opcion ?? r.option ?? '', 40);
  const opt = optionsFor(it, ctx).find((o) => o.key === key);
  if (!opt) return { ok: false, error: key ? `«${key}» no es una de las opciones válidas` : 'No se ha elegido ninguna opción' };
  if (opt.disabled) return { ok: false, error: opt.disabled };
  const values = {};
  if (opt.value) {
    const src = r.valores ?? r.values ?? {};
    const got = canonical(opt.value.choices, src && typeof src === 'object' ? src[opt.value.name] : undefined);
    if (got == null) return { ok: false, error: `Ese valor de «${opt.value.label}» no está entre los válidos de Gestión` };
    values[opt.value.name] = got;
  }
  let text = '';
  if (opt.text) {
    text = clip(r.texto ?? r.text ?? '', opt.text.max ?? TEXT_MAX);
    if (opt.text.required && !text) return { ok: false, error: `Falta: ${opt.text.label}` };
  }
  const choice = { option: key, values, text };
  if (opt.manual) return { ok: true, choice, call: null, option: opt };
  const call = callFor(it, ctx, choice);
  const bad = call ? checkWrite(call.tool, call.args) : 'No se puede construir el cambio';
  if (bad) return { ok: false, error: bad };
  return { ok: true, choice, call, option: opt };
}

/** El cambio dicho en castellano llano, para la confirmación. { lines, irreversible }. */
export function describeCall(it, call) {
  if (!call) return { lines: [], irreversible: false };
  const a = call.args;
  const tk = (n) => `la incidencia #${n}`;
  const title = it.title && !/^#\d+$/.test(it.title) ? ` ${quote(it.title)}` : '';
  switch (call.tool) {
    case 'resolver_solicitud_cierre':
      return a.decision === 'aprobar'
        ? { lines: [`Aprobar el cierre de ${tk(a.id)}${title}.`, 'El cierre se aplica en NinjaOne con tu cuenta.'], irreversible: false }
        : { lines: [`Rechazar el cierre de ${tk(a.id)}${title}.`, `El becario recibirá este motivo: ${quote(a.motivo)}`], irreversible: false };
    case 'editar_ticket': {
      const what = a.action_type ? `el tipo de actuación a ${quote(a.action_type)}` : a.group ? `el nivel a ${quote(a.group)}` : a.category_main ? `la categoría a ${quote(a.category_main)}` : 'sus datos';
      return { lines: [`Cambiar ${what} en ${tk(a.id)}${title}.`], irreversible: false };
    }
    case 'fijar_tipos_actuacion_cliente':
      return { lines: [`Dejar al cliente ${quote(a.organizacion)} con estos tipos de actuación admitidos: ${a.tipos.map(quote).join(', ')}.`, 'Sustituye la lista entera del cliente.'], irreversible: false };
    case 'fusionar_ticket':
      return { lines: [`Fusionar ${tk(a.id)} en ${tk(a.destino)}: se trae su hilo como notas internas y se resuelve la #${a.id}.`, 'No se puede deshacer.'], irreversible: true };
    case 'resolver_solicitud_etapa':
      return a.decision === 'aprobar'
        ? { lines: [`Aprobar que la vela${title} entre en Estudio técnico (solicitud #${a.request_id}).`], irreversible: false }
        : { lines: [`Rechazar que la vela${title} entre en Estudio técnico (solicitud #${a.request_id}).`, `Motivo: ${quote(a.motivo)}`], irreversible: false };
    case 'responder_consulta':
      return { lines: [`Responder la consulta técnica #${a.request_id}${title}.`, `Respuesta: ${quote(clip(a.respuesta, 600))}`], irreversible: false };
    case 'etiquetar_proyecto':
      return { lines: [`Dejar el proyecto #${a.proyecto_id} con estas etiquetas: ${a.etiquetas.map(quote).join(', ')}.`], irreversible: false };
    default:
      return { lines: [`${call.tool}`], irreversible: false };
  }
}

/* ---------------------------------------------------------------- quién lo prepara */

const SPECIALISTS = [
  ['m365', /microsoft|m365|office 365|\b365\b|outlook|exchange|teams|sharepoint|onedrive|entra|azure ad|licenc|correo|buzon/],
  ['redes', /\bred(es)?\b|vpn|firewall|fortigate|wifi|wi-fi|switch|router|dns|dhcp|conectividad|fibra|internet/],
  ['backups-monitor', /backup|copia|veeam|restaur|monitori|zabbix|alerta/],
  ['seguridad', /seguridad|phishing|malware|virus|ransom|vulnerab|antivirus|edr|ciber|brecha|mfa/],
  ['sysadmin', /servidor|server|windows|linux|vmware|hyper-v|proxmox|parche|actualizaci|dominio|active directory|\bad\b|impresora/],
];

/** El especialista que prepara un elemento: por el contenido (cliente, asunto, categoría) o el de serie de la categoría. */
export function pickAgent(it, exists = () => true, text = '') {
  const t = fold(`${it.title} ${it.client} ${text}`);
  const cat = CATEGORY.get(it.category);
  if (['cierre_becario', 'duplicados', 'revision_niveles', 'velas_arquitecto'].includes(it.category)) {
    for (const [id, re] of SPECIALISTS) if (re.test(t) && exists(id)) return id;
  }
  if (cat && exists(cat.agent)) return cat.agent;
  return 'it-manager';
}
