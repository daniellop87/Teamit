import { createHash } from 'node:crypto';

/**
 * Paneles: lo que cuentan los agentes, de un vistazo. Un agente (o el modelo barato de «Hazme un panel») escribe un bloque
 * ```panel con JSON que DESCRIBE el panel; la pantalla lo dibuja con sus propias piezas. Del modelo nunca se pinta HTML ni
 * script: el JSON se valida contra este esquema, se recortan los tamaños y se tira lo que no se conoce. Los enlaces tampoco
 * los pone el modelo: los calcula el servidor (incidencias de Gestión con su plantilla web, tareas de Teamit con su ruta).
 *
 * Forma: { "titulo"?: "...", "componentes": [ { "tipo": "...", ... }, ... ] }. Cada componente es opcional y van en el orden
 * en que llegan. Tipos y campos: ver COMPONENT_DOC (es lo mismo que se enseña a los agentes).
 */

export const PANEL_VERSION = 1;
export const PANEL_TYPES = [
  'resumen', 'estado', 'kpis', 'medidor', 'barras', 'lineas', 'donut', 'apiladas', 'tabla', 'entidades',
  'linea_tiempo', 'pasos', 'checklist', 'decision', 'riesgos', 'nota',
];
export const TONES = ['ok', 'aviso', 'mal', 'neutro'];
export const RISK_LEVELS = ['alto', 'medio', 'bajo'];
export const ENTITY_KINDS = ['ticket', 'persona', 'cliente', 'equipo'];
/**
 * Lo que puede hacer cada opción de una decisión. Todas van por caminos que ya existen y que nunca hacen nada arriesgado sin
 * el «sí» de la persona: proponer (el IT Manager lo prepara como propuesta que se aprueba), recordatorio (uno suyo, que
 * confirma antes), asignar (la ventana de «¿A quién se lo doy?», que pide su «sí») y responder (texto al agente).
 */
export const DECISION_ACTIONS = ['proponer', 'recordatorio', 'asignar', 'responder'];

export const LIMITS = {
  json: 20_000, // caracteres del JSON entero
  components: 12,
  title: 90,
  text: 320, // resumen, nota, motivo
  label: 60,
  value: 16, // lo que cabe en una cifra grande
  items: 12, // filas de listas, barras, pasos…
  entities: 24,
  rows: 12,
  cols: 6,
  cell: 80,
  series: 4,
  points: 24,
  parts: 5, // el donut: de 2 a 5 partes
  options: 4,
  optionText: 600,
};

/** Lo que se enseña a los agentes: cada tipo con sus campos (una línea por tipo, corta). */
export const COMPONENT_DOC = [
  'resumen{texto}: una o dos frases, qué pasa (va grande, siempre el primero)',
  'estado{nivel:ok|aviso|mal|neutro, titulo, motivo}: salud o riesgo general',
  'kpis{items[{valor, etiqueta, tono, detalle?, tendencia?:[números]}]}: 2-4 cifras clave',
  'medidor{etiqueta, valor, objetivo, unidad?}: una cifra contra su objetivo o límite',
  'barras{titulo, unidad?, items[{etiqueta, valor}]}: comparar cantidades',
  'lineas{titulo, unidad?, etiquetas[], series[{nombre, valores[]}]}: evolución en el tiempo (máximo 4 series)',
  'donut{titulo, items[{etiqueta, valor}]}: un total repartido en 2-5 partes',
  'apiladas{titulo, etiquetas[], series[{nombre, valores[]}]}: el reparto de varias categorías',
  'tabla{titulo?, columnas[], filas[[celda]]}: celda = texto o {texto, tono?, ref?}',
  'entidades{titulo?, items[{tipo:ticket|persona|cliente|equipo, nombre, ref?, estado?, prioridad?, tono?}]}: ref = número de la incidencia de Gestión',
  'linea_tiempo{items[{fecha:AAAA-MM-DD, texto, tono?}]}: lo que pasó y lo que viene',
  'pasos | checklist{titulo?, items[{texto, hecho}]}',
  'decision{pregunta, opciones[{etiqueta, accion:proponer|recordatorio|asignar|responder, texto?, ref?, cuando?}]}: 2-4 opciones; proponer = el IT Manager lo prepara para aprobar, recordatorio = apuntárselo (cuando), asignar = dar la incidencia ref a una persona, responder = contestar con texto',
  'riesgos{items[{texto, nivel:alto|medio|bajo}]}',
  'nota{texto, tono?}: un aviso corto',
];

/** Líneas para el prompt de quien escribe paneles. where: ticket | chat | watch | make. */
export function panelPromptLines(where = 'ticket') {
  const when = {
    ticket: 'Empieza cada diagnóstico o informe con un bloque ```panel (JSON) que lo resuma de un vistazo; debajo, el texto detallado de siempre.',
    chat: 'Cuando tu respuesta tenga datos (cifras, varios tickets o personas, fechas, pasos o una decisión para la persona), empiézala con un bloque ```panel (JSON) que lo resuma de un vistazo; debajo, el texto. Para una respuesta corta o una pregunta, sin panel.',
    watch: 'Cada aviso puede llevar "panel": el mismo JSON de un panel (sin el bloque), con lo esencial del aviso de un vistazo.',
    make: 'Convierte el texto en un panel: responde solo con un bloque ```panel (JSON).',
  }[where] ?? '';
  return [
    `Panel visual: la persona no tiene tiempo de leer párrafos. ${when}`,
    'Elige los componentes que encajen con el contenido: cifras → kpis, medidor o un gráfico; una lista de tickets, personas, clientes o equipos → entidades; fechas → linea_tiempo; pasos → pasos o checklist; una elección que debe hacer la persona → decision. Siempre un resumen de una o dos frases.',
    `Tipos: ${COMPONENT_DOC.join('; ')}.`,
    'Ejemplo: ```panel\n{"componentes":[{"tipo":"resumen","texto":"26 proyectos de AGORA siguen en NUEVO desde verano."},{"tipo":"kpis","items":[{"valor":"26","etiqueta":"tickets en NUEVO","tono":"mal"}]},{"tipo":"entidades","items":[{"tipo":"ticket","ref":"14577","nombre":"Migrar PBS","estado":"Nuevo"}]},{"tipo":"decision","pregunta":"¿Los replanifico?","opciones":[{"etiqueta":"Sí, prepáralo","accion":"proponer","texto":"Replanifica los tickets de AGORA"},{"etiqueta":"Recuérdamelo el lunes","accion":"recordatorio","cuando":"el lunes a las 9"}]}]}\n```',
    `Reglas del panel: solo JSON, sin HTML ni enlaces (los pone Teamit); como mucho ${LIMITS.components} componentes y textos cortos; tonos ok|aviso|mal|neutro; cifras reales, nunca inventadas.`,
  ];
}

/* ---------- texto seguro ---------- */

const TAG = /<\/?[a-zA-Z!?][^<>]*>/g;
const HTMLISH = /<\/?[a-zA-Z!?][^<>]*>|javascript\s*:|data\s*:\s*text\/html|\bon[a-z]{3,20}\s*=/i;

/** Un texto de una línea: sin etiquetas, sin caracteres de control, espacios juntos y con un tope. */
export function cleanText(v, max = LIMITS.text) {
  if (v == null || typeof v === 'object' || typeof v === 'function') return '';
  let s = String(v);
  s = s.replace(TAG, ' ').replace(/javascript\s*:/gi, '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** Un número de verdad («1.234», «12,5», 7) o null. */
export function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  let s = v.trim().replace(/\s/g, '');
  if (!/^-?[\d.,]+%?$/.test(s)) return null;
  s = s.replace('%', '');
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const tone = (v, fallback = 'neutro') => {
  const t = String(v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (TONES.includes(t)) return t;
  if (/^(bien|bueno|good|verde|correcto|success)$/.test(t)) return 'ok';
  if (/^(warning|warn|atencion|amarillo|medio)$/.test(t)) return 'aviso';
  if (/^(bad|error|critico|critical|rojo|danger|alto|urgente)$/.test(t)) return 'mal';
  return fallback;
};
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const bool = (v) => v === true || v === 1 || /^(true|si|sí|hecho|ok|x)$/i.test(String(v ?? '').trim());

/**
 * Una referencia a algo que se puede abrir: un número de incidencia de Gestión («14577», «#14577») o una tarea de Teamit
 * («teamit:<id>»). Lo demás no vale. Devuelve { kind: 'gestion'|'teamit', id } o null.
 */
export function cleanRef(v) {
  const s = String(v ?? '').trim();
  let m = /^(?:gesti[oó]n[:\s#]*|#)?(\d{3,8})$/i.exec(s);
  if (m) return { kind: 'gestion', id: m[1] };
  m = /^teamit:([A-Za-z0-9-]{6,64})$/.exec(s);
  if (m) return { kind: 'teamit', id: m[1] };
  return null;
}
const refString = (r) => (r ? (r.kind === 'gestion' ? r.id : `teamit:${r.id}`) : '');

/** Una fecha AAAA-MM-DD (o DD/MM/AAAA) válida, en AAAA-MM-DD; si no, ''. */
export function cleanDate(v) {
  const s = String(v ?? '').trim();
  let y, mo, d;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) [, y, mo, d] = m;
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) [, d, mo, y] = m;
  else return '';
  const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (dt.getUTCMonth() !== Number(mo) - 1 || dt.getUTCDate() !== Number(d) || Number(y) < 1990 || Number(y) > 2100) return '';
  return dt.toISOString().slice(0, 10);
}

/* ---------- cada componente ---------- */

const NORMALIZE = {
  resumen: (c) => {
    const texto = cleanText(c.texto ?? c.text, LIMITS.text);
    return texto ? { texto } : null;
  },
  nota: (c) => {
    const texto = cleanText(c.texto ?? c.text, LIMITS.text);
    return texto ? { texto, tono: tone(c.tono) } : null;
  },
  estado: (c) => {
    const titulo = cleanText(c.titulo ?? c.title, LIMITS.label);
    const motivo = cleanText(c.motivo ?? c.texto, LIMITS.text);
    if (!titulo && !motivo) return null;
    return { nivel: tone(c.nivel ?? c.tono), titulo: titulo || { ok: 'Todo en orden', aviso: 'Requiere atención', mal: 'En riesgo', neutro: 'Estado' }[tone(c.nivel ?? c.tono)], motivo };
  },
  kpis: (c) => {
    const items = list(c.items, 6).map((k) => {
      if (!k || typeof k !== 'object') return null;
      const valor = cleanText(k.valor ?? k.value, LIMITS.value);
      const etiqueta = cleanText(k.etiqueta ?? k.label, LIMITS.label);
      if (!valor || !etiqueta) return null;
      const out = { valor, etiqueta, tono: tone(k.tono) };
      const detalle = cleanText(k.detalle, LIMITS.label);
      if (detalle) out.detalle = detalle;
      if (Array.isArray(k.tendencia)) {
        const pts = k.tendencia.slice(0, LIMITS.points).map(num).filter((n) => n != null);
        if (pts.length >= 2) out.tendencia = pts;
      } else if (['sube', 'baja', 'igual'].includes(k.tendencia)) out.tendencia = k.tendencia;
      return out;
    }).filter(Boolean);
    return items.length ? { items } : null;
  },
  medidor: (c) => {
    const valor = num(c.valor), objetivo = num(c.objetivo);
    const etiqueta = cleanText(c.etiqueta ?? c.titulo, LIMITS.label);
    if (valor == null || objetivo == null || objetivo <= 0 || !etiqueta) return null;
    return { etiqueta, valor, objetivo, unidad: cleanText(c.unidad, 12), tono: tone(c.tono, valor >= objetivo ? 'ok' : 'aviso') };
  },
  barras: (c) => {
    const items = list(c.items, LIMITS.items).map((b) => {
      const etiqueta = cleanText(b?.etiqueta ?? b?.label, LIMITS.label);
      const valor = num(b?.valor ?? b?.value);
      return etiqueta && valor != null && valor >= 0 ? { etiqueta, valor } : null;
    }).filter(Boolean);
    return items.length ? { titulo: cleanText(c.titulo, LIMITS.title), unidad: cleanText(c.unidad, 12), items } : null;
  },
  donut: (c) => {
    let items = list(c.items, 20).map((b) => {
      const etiqueta = cleanText(b?.etiqueta ?? b?.label, LIMITS.label);
      const valor = num(b?.valor ?? b?.value);
      return etiqueta && valor != null && valor > 0 ? { etiqueta, valor } : null;
    }).filter(Boolean);
    if (items.length < 2) return null;
    if (items.length > LIMITS.parts) {
      // Más de 5 partes no se leen: las pequeñas van a «Otros».
      const sorted = [...items].sort((a, b) => b.valor - a.valor);
      const rest = sorted.slice(LIMITS.parts - 1).reduce((s, x) => s + x.valor, 0);
      items = [...sorted.slice(0, LIMITS.parts - 1), { etiqueta: 'Otros', valor: rest }];
    }
    return { titulo: cleanText(c.titulo, LIMITS.title), unidad: cleanText(c.unidad, 12), items };
  },
  lineas: (c) => series(c, { minPoints: 2 }),
  apiladas: (c) => series(c, { minPoints: 1, max: 8 }),
  tabla: (c) => {
    const columnas = list(c.columnas ?? c.columns, LIMITS.cols).map((x) => cleanText(x, LIMITS.label));
    if (!columnas.length) return null;
    const filas = list(c.filas ?? c.rows, LIMITS.rows).filter(Array.isArray).map((r) => columnas.map((_, i) => cell(r[i])));
    return filas.length ? { titulo: cleanText(c.titulo, LIMITS.title), columnas, filas } : null;
  },
  entidades: (c) => {
    const seen = new Set();
    const items = list(c.items, LIMITS.entities * 2).map((e) => {
      if (!e || typeof e !== 'object') return null;
      const r = cleanRef(e.ref ?? e.id);
      const nombre = cleanText(e.nombre ?? e.name ?? e.titulo, LIMITS.label) || (r ? (r.kind === 'gestion' ? `#${r.id}` : 'Tarea') : '');
      if (!nombre) return null;
      const tipo = ENTITY_KINDS.includes(e.tipo) ? e.tipo : r ? 'ticket' : 'ticket';
      const key = `${tipo}|${refString(r) || nombre}`;
      if (seen.has(key)) return null;
      seen.add(key);
      const out = { tipo, nombre };
      if (r) out.ref = refString(r);
      const estado = cleanText(e.estado, 24);
      const prioridad = cleanText(e.prioridad, 16);
      if (estado) out.estado = estado;
      if (prioridad) out.prioridad = prioridad;
      if (e.tono) out.tono = tone(e.tono);
      return out;
    }).filter(Boolean).slice(0, LIMITS.entities);
    if (!items.length) return null;
    const total = num(c.total);
    return { titulo: cleanText(c.titulo, LIMITS.title), items, ...(total != null && total > items.length ? { total: Math.round(total) } : {}) };
  },
  linea_tiempo: (c) => {
    const items = list(c.items, LIMITS.items * 2).map((e) => {
      const fecha = cleanDate(e?.fecha ?? e?.date);
      const texto = cleanText(e?.texto ?? e?.text, 140);
      return fecha && texto ? { fecha, texto, tono: tone(e?.tono) } : null;
    }).filter(Boolean).sort((a, b) => a.fecha.localeCompare(b.fecha)).slice(0, LIMITS.items);
    return items.length ? { titulo: cleanText(c.titulo, LIMITS.title), items } : null;
  },
  pasos: (c) => steps(c),
  checklist: (c) => steps(c),
  decision: (c) => {
    const pregunta = cleanText(c.pregunta ?? c.question, 200);
    const opciones = list(c.opciones ?? c.options, LIMITS.options * 2).map((o) => {
      if (!o || typeof o !== 'object' || !DECISION_ACTIONS.includes(o.accion)) return null;
      const etiqueta = cleanText(o.etiqueta ?? o.label, 48);
      if (!etiqueta) return null;
      const out = { etiqueta, accion: o.accion };
      const texto = cleanText(o.texto, LIMITS.optionText);
      if (texto) out.texto = texto;
      if (o.accion === 'asignar') {
        const r = cleanRef(o.ref);
        if (!r || r.kind !== 'gestion') return null; // asignar solo vale para una incidencia de Gestión concreta
        out.ref = r.id;
      }
      if (o.accion === 'recordatorio') {
        const cuando = cleanText(o.cuando, 60);
        if (cuando) out.cuando = cuando;
        if (!out.texto) out.texto = pregunta || etiqueta;
      }
      if ((o.accion === 'proponer' || o.accion === 'responder') && !out.texto) out.texto = etiqueta;
      return out;
    }).filter(Boolean).slice(0, LIMITS.options);
    return pregunta && opciones.length >= 2 ? { pregunta, opciones } : null;
  },
  riesgos: (c) => {
    const items = list(c.items, 8).map((r) => {
      const texto = cleanText(r?.texto ?? r?.text, 160);
      const n = String(r?.nivel ?? '').toLowerCase();
      return texto ? { texto, nivel: RISK_LEVELS.includes(n) ? n : 'medio' } : null;
    }).filter(Boolean);
    return items.length ? { items } : null;
  },
};

function series(c, { minPoints, max = LIMITS.points }) {
  const etiquetas = list(c.etiquetas ?? c.labels, max).map((x) => cleanText(x, 24));
  if (etiquetas.length < minPoints) return null;
  const sers = list(c.series, LIMITS.series).map((s) => {
    const nombre = cleanText(s?.nombre ?? s?.name, 40);
    const valores = etiquetas.map((_, i) => { const n = num((s?.valores ?? s?.values ?? [])[i]); return n == null ? 0 : n; });
    return nombre ? { nombre, valores } : null;
  }).filter(Boolean);
  return sers.length ? { titulo: cleanText(c.titulo, LIMITS.title), unidad: cleanText(c.unidad, 12), etiquetas, series: sers } : null;
}

function steps(c) {
  const items = list(c.items, LIMITS.items).map((s) => {
    if (typeof s === 'string') { const texto = cleanText(s, 160); return texto ? { texto, hecho: false } : null; }
    const texto = cleanText(s?.texto ?? s?.text, 160);
    return texto ? { texto, hecho: bool(s?.hecho ?? s?.done) } : null;
  }).filter(Boolean);
  return items.length ? { titulo: cleanText(c.titulo, LIMITS.title), items } : null;
}

function cell(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const texto = cleanText(v.texto ?? v.text ?? v.valor, LIMITS.cell);
    const out = { texto };
    if (v.tono) out.tono = tone(v.tono);
    const r = cleanRef(v.ref);
    if (r) { out.ref = refString(r); if (!out.texto) out.texto = r.kind === 'gestion' ? `#${r.id}` : 'Tarea'; }
    return out;
  }
  return { texto: cleanText(v, LIMITS.cell) };
}

/* ---------- leer, validar y normalizar ---------- */

function toObject(raw) {
  if (raw == null) return null;
  let v = raw;
  if (typeof v === 'string') {
    if (v.length > LIMITS.json) return null;
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (Array.isArray(v)) v = { componentes: v };
  if (!v || typeof v !== 'object') return null;
  return v;
}
const componentsOf = (o) => (Array.isArray(o.componentes) ? o.componentes : Array.isArray(o.components) ? o.components : Array.isArray(o.bloques) ? o.bloques : []);

function scanStrings(v, depth, onString) {
  if (depth > 6) return;
  if (typeof v === 'string') onString(v);
  else if (Array.isArray(v)) v.forEach((x) => scanStrings(x, depth + 1, onString));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => scanStrings(x, depth + 1, onString));
}

/**
 * Comprueba un panel tal como llega del modelo, sin arreglarlo. Devuelve { ok, errors }: qué no cumple (HTML o script,
 * tipos que no existen, demasiados componentes o elementos, JSON demasiado grande o roto). normalizePanel arregla lo que
 * se pueda; esto sirve para saber si el modelo se portó bien (y para las pruebas).
 */
export function validatePanel(raw) {
  const errors = [];
  const size = typeof raw === 'string' ? raw.length : (() => { try { return JSON.stringify(raw ?? null).length; } catch { return Infinity; } })();
  if (size > LIMITS.json) return { ok: false, errors: [`demasiado grande (${size} caracteres; máximo ${LIMITS.json})`] };
  const o = toObject(raw);
  if (!o) return { ok: false, errors: ['no es un JSON de panel'] };
  const comps = componentsOf(o);
  if (!comps.length) errors.push('no tiene componentes');
  if (comps.length > LIMITS.components) errors.push(`demasiados componentes (${comps.length}; máximo ${LIMITS.components})`);
  for (const c of comps) {
    if (!c || typeof c !== 'object' || !PANEL_TYPES.includes(c.tipo)) { errors.push(`tipo desconocido: ${cleanText(c?.tipo ?? typeof c, 30)}`); continue; }
    for (const k of ['items', 'filas', 'opciones', 'series', 'etiquetas']) {
      const max = { items: c.tipo === 'entidades' ? LIMITS.entities : c.tipo === 'donut' ? LIMITS.parts : LIMITS.items, filas: LIMITS.rows, opciones: LIMITS.options, series: LIMITS.series, etiquetas: LIMITS.points }[k];
      if (Array.isArray(c[k]) && c[k].length > max) errors.push(`${c.tipo}: demasiados ${k} (${c[k].length}; máximo ${max})`);
    }
    if (c.tipo === 'decision') {
      for (const op of Array.isArray(c.opciones) ? c.opciones : []) if (!DECISION_ACTIONS.includes(op?.accion)) errors.push(`decision: acción no permitida (${cleanText(op?.accion, 30) || 'ninguna'})`);
    }
  }
  let html = false;
  scanStrings(o, 0, (s) => { if (HTMLISH.test(s)) html = true; });
  if (html) errors.push('contiene HTML o script');
  return { ok: errors.length === 0, errors };
}

/**
 * Lo que se guarda y se pinta: solo los tipos conocidos, con sus campos recortados. null si no queda nada que enseñar.
 * El resumen, si lo hay, va siempre el primero.
 */
export function normalizePanel(raw, { auto = false } = {}) {
  const size = typeof raw === 'string' ? raw.length : (() => { try { return JSON.stringify(raw ?? null).length; } catch { return Infinity; } })();
  if (size > LIMITS.json) return null;
  const o = toObject(raw);
  if (!o) return null;
  const out = [];
  for (const c of componentsOf(o).slice(0, LIMITS.components * 2)) {
    if (out.length >= LIMITS.components) break;
    if (!c || typeof c !== 'object' || !PANEL_TYPES.includes(c.tipo)) continue;
    const n = NORMALIZE[c.tipo](c);
    if (n) out.push({ tipo: c.tipo, ...n });
  }
  if (!out.length) return null;
  out.sort((a, b) => (a.tipo === 'resumen' ? 0 : 1) - (b.tipo === 'resumen' ? 0 : 1));
  const panel = { v: PANEL_VERSION, componentes: out };
  const titulo = cleanText(o.titulo, LIMITS.title);
  if (titulo) panel.titulo = titulo;
  if (auto) panel.auto = true;
  return panel;
}

const PANEL_BLOCK = /```panel[ \t]*\r?\n([\s\S]*?)```/gi;
const OPEN_PANEL = /```panel[ \t]*(\r?\n|$)/i;

/** Quita los bloques ```panel de un texto (también uno a medio escribir, desde donde empieza). */
export function stripPanel(text) {
  let t = String(text ?? '').replace(PANEL_BLOCK, '');
  const open = t.search(OPEN_PANEL);
  if (open >= 0) t = t.slice(0, open);
  return t.replace(/^\s+/, '').replace(/\s+$/, '');
}

/** El primer bloque ```panel de un texto, normalizado, y el texto sin él. { panel: objeto|null, text, errors }. */
export function extractPanel(text) {
  const s = String(text ?? '');
  const m = /```panel[ \t]*\r?\n([\s\S]*?)```/i.exec(s);
  if (!m) return { panel: null, text: s.trim(), errors: [] };
  const { errors } = validatePanel(m[1]);
  return { panel: normalizePanel(m[1]), text: stripPanel(s), errors };
}

/** Huella de un texto: para no rehacer un panel si el texto no ha cambiado. */
export const textHash = (s) => createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 32);

/**
 * Pone los enlaces que sí se pueden abrir. linkOf(ref) → 'https://…' | '#/…' | '' (lo decide el servidor: plantilla web
 * de la incidencia en Gestión, o la ruta de la tarea en Teamit). Devuelve un panel nuevo.
 */
export function withLinks(panel, linkOf) {
  if (!panel) return panel;
  const fix = (x) => {
    if (!x?.ref) return x;
    const link = linkOf(x.ref);
    return /^https:\/\/[^\s"'<>]{4,500}$/.test(link) || /^#\/[A-Za-z0-9/_%-]{1,200}$/.test(link) ? { ...x, enlace: link } : x;
  };
  return {
    ...panel,
    componentes: panel.componentes.map((c) => {
      if (c.tipo === 'entidades') return { ...c, items: c.items.map(fix) };
      if (c.tipo === 'tabla') return { ...c, filas: c.filas.map((r) => r.map(fix)) };
      return c;
    }),
  };
}

/* ---------- panel automático a partir de texto (sin modelo) ---------- */

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MON3 = MONTHS.map((m) => m.slice(0, 3));
const fold = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
// Lo que una cifra cuenta («26 tickets», «3 hilos»): palabras que no son unidades de fecha ni conectores.
const NOT_NOUN = /^(de|del|y|o|a|en|el|la|los|las|por|para|con|que|al|un|una|horas?|h|min|minutos|dias?|semanas?|meses|mes|anos?|años?|am|pm|gb|tb|mb|x)$/i;
const NOUN_STOP = new Set([...MONTHS, ...MON3]);

function sentences(text) {
  return String(text ?? '').replace(/\r/g, '').split(/(?<=[.!?…])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

/** Las cifras que cuentan algo: «13+ tickets», «26 tickets tipo_actuacion=Proyecto», «3 hilos». */
function countsOf(text) {
  const out = [];
  const re = /(?<![\d/.,:-])(\d{1,5})(\+?)\s+([A-Za-zÁÉÍÓÚÑáéíóúñü_]{3,24})/g;
  for (const m of String(text).matchAll(re)) {
    const word = m[3];
    if (NOT_NOUN.test(word) || NOUN_STOP.has(fold(word))) continue;
    // Los números de incidencia («ticket 14577») no son cantidades.
    if (Number(m[1]) >= 1000) continue;
    const noun = fold(word).replace(/_.*/, '').replace(/s$/, '');
    // La misma cosa contada dos veces («13+ tickets» y luego «26 tickets»): vale la cifra mayor.
    const prev = out.find((x) => x.noun === noun);
    if (prev) { if (Number(m[1]) > prev.n) Object.assign(prev, { valor: `${m[1]}${m[2]}`, n: Number(m[1]) }); continue; }
    const after = String(text).slice(m.index + m[0].length, m.index + m[0].length + 40).match(/^\s*(?:tipo\s+\S+|en\s+[A-ZÁÉÍÓÚÑ][\w/-]+|de\s+[a-záéíóúñ]+)?/);
    const label = cleanText(`${word.replace(/_.*/, '')}${after && after[0].trim() ? ` ${after[0].trim()}` : ''}`, 40);
    out.push({ valor: `${m[1]}${m[2]}`, etiqueta: label, n: Number(m[1]), noun });
    if (out.length >= 4) break;
  }
  return out;
}

/** Números de incidencia: tras «IDs:», «#», «ticket»/«incidencia». */
function ticketIdsOf(text) {
  const s = String(text);
  const ids = [];
  const add = (id) => { if (!ids.includes(id)) ids.push(id); };
  for (const m of s.matchAll(/\bIDs?\s*[:=]\s*((?:#?\d{3,8}[\s,;y…]*(?:\.\.\.)?)+)/gi)) for (const d of m[1].matchAll(/\d{3,8}/g)) add(d[0]);
  for (const m of s.matchAll(/(?:#|\b(?:tickets?|incidencias?|ticket_id)\s*#?\s*)(\d{3,8})\b/gi)) add(m[1]);
  return ids.slice(0, LIMITS.entities);
}

/** Fechas con su frase: 12/06/2026, 2026-06-12, «12 de junio de 2026», «jun-ago 2026» (el primer día del primer mes). */
function datesOf(text, now = Date.now()) {
  const out = [];
  const year = new Date(now).getFullYear();
  // El trozo de la frase donde está la fecha («el último del 28/08/2026»), no la frase entera.
  const clause = (sentence, needle) => {
    const parts = sentence.split(/[,;]\s+|\s+y\s+(?=(?:el|la|los|las|lo)\b)/);
    const hit = parts.find((p) => p.includes(needle)) ?? sentence;
    return hit.replace(/^\s*\d{1,2}\)\s*/, '').replace(/[.:]\s*$/, '');
  };
  const push = (iso, sentence, label, needle) => {
    if (!iso || out.some((x) => x.fecha === iso)) return;
    out.push({ fecha: iso, texto: cleanText(label || clause(sentence, needle), 120) });
  };
  for (const sent of sentences(text)) {
    for (const m of sent.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
      const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : year;
      push(cleanDate(`${y}-${m[2]}-${m[1]}`), sent, '', m[0]);
    }
    for (const m of sent.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) push(cleanDate(m[1]), sent, '', m[0]);
    for (const m of sent.matchAll(/\b(\d{1,2})\s+de\s+([a-záéíóú]+)(?:\s+(?:de\s+)?(\d{4}))?/gi)) {
      const mo = MONTHS.indexOf(fold(m[2]));
      if (mo >= 0) push(cleanDate(`${m[3] ?? year}-${mo + 1}-${m[1]}`), sent, '', m[0]);
    }
    for (const m of sent.matchAll(/\b(ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic)[a-z]*\.?\s*[-–a]\s*(ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic)[a-z]*\.?\s+(\d{4})/gi)) {
      const a = MON3.indexOf(fold(m[1]).slice(0, 3));
      if (a >= 0) push(cleanDate(`${m[3]}-${a + 1}-1`), sent, `Empieza el periodo ${m[0]}`, m[0]);
    }
    if (out.length >= 8) break;
  }
  return out.sort((a, b) => a.fecha.localeCompare(b.fecha)).slice(0, 6);
}

/** Pasos numerados: «1) … 2) … 3) …» en una línea o «1. …» en líneas. */
function stepsOf(text) {
  const s = String(text);
  const inline = [...s.matchAll(/(?:^|\s)(\d{1,2})\)\s+([^]+?)(?=\s\d{1,2}\)\s|$|\n\n)/g)];
  let items = inline.map((m) => cleanText(m[2].split('\n')[0], 160)).filter(Boolean);
  if (items.length < 2) items = [...s.matchAll(/^\s*\d{1,2}[.)]\s+(.+)$/gm)].map((m) => cleanText(m[1], 160)).filter(Boolean);
  return items.length >= 2 ? items.slice(0, LIMITS.items) : [];
}

/** Frases que suenan a problema («ninguno tiene checklist», «sin responsable», «bloqueado»…). */
function risksOf(text, skip = '') {
  const out = [];
  const key = (t) => fold(t).replace(/[^a-z0-9 ]/g, '').split(' ').filter(Boolean).slice(0, 3).join(' ');
  for (const sent of sentences(text)) {
    const f = fold(sent);
    let nivel = null;
    if (/\b(caido|caida|urgente|critico|vencid[oa]|perdid[oa]|sin copia|falla|fallo|error)\b/.test(f)) nivel = 'alto';
    else if (/\b(ningun[oa]?|sin |no tiene|no hay|bloquead|parad[oa]|retras|pendiente desde|llevan desde)/.test(f)) nivel = 'medio';
    if (!nivel) continue;
    const texto = cleanText(sent.replace(/^(diagn[oó]stico|origen|qu[eé] pasa|qu[eé] se comprob[oó]|soluci[oó]n propuesta)\s*:\s*/i, ''), 140);
    if (texto && texto !== skip && !out.some((r) => key(r.texto) === key(texto))) out.push({ texto, nivel });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * Un panel básico a partir de texto, sin modelo: el resumen (la primera frase), las cifras que cuentan algo, los números de
 * incidencia, las fechas, los pasos «1) 2) 3)» y lo que suena a problema. Se marca como automático («resumen automático»).
 * Devuelve null si el texto no da para más que su primera frase.
 */
export function autoPanel(text, { titulo = '', now = Date.now() } = {}) {
  // Sin bloques de código ni marcas de Markdown (negritas, títulos, citas, enlaces): solo el texto.
  const raw = String(text ?? '').replace(/```[\s\S]*?```/g, ' ').slice(0, 30_000)
    .replace(/\*\*|__|`/g, '').replace(/^[ \t]*(#{1,6}|>)[ \t]*/gm, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  if (raw.trim().length < 40) return null;
  const first = sentences(raw.replace(/^\s*(diagn[oó]stico|resumen|origen)\s*:\s*/i, ''))[0] ?? '';
  const comps = [];
  if (first) comps.push({ tipo: 'resumen', texto: first });
  const counts = countsOf(raw);
  const ids = ticketIdsOf(raw);
  if (counts.length) comps.push({ tipo: 'kpis', items: counts.map((k, i) => ({ valor: k.valor, etiqueta: k.etiqueta, tono: i === 0 ? 'aviso' : 'neutro' })) });
  if (ids.length) comps.push({ tipo: 'entidades', titulo: ids.length === 1 ? 'Incidencia' : `Incidencias (${ids.length})`, items: ids.map((id) => ({ tipo: 'ticket', ref: id, nombre: `#${id}` })) });
  const dates = datesOf(raw, now);
  if (dates.length) comps.push({ tipo: 'linea_tiempo', items: dates });
  const steps = stepsOf(raw);
  if (steps.length) comps.push({ tipo: 'pasos', titulo: 'Pasos propuestos', items: steps.map((t) => ({ texto: t, hecho: false })) });
  const risks = risksOf(raw, first);
  if (risks.length) comps.push({ tipo: 'riesgos', items: risks });
  if (comps.length < 2) return null;
  return normalizePanel({ titulo, componentes: comps }, { auto: true });
}
