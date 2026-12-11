import { whenOf } from './reminders.js';
import { cleanLink, normOrigin } from './mcp/weblinks.js';

/**
 * Las acciones de un aviso: un catálogo CERRADO del que el IT Manager elige los botones y las preguntas que encajan con
 * cada aviso. Lo que no está en el catálogo se descarta; lo que trae se recorta y se comprueba aquí. Aquí no se llama a nada:
 * lo que hace cada acción está en watch_act.js.
 *
 *  - actionFields(raw):          valida lo que devuelve la revisión ("acciones" y "preguntas") para guardarlo con el aviso.
 *  - resolveActions(item, ctx):  lo que enseña la tarjeta: las elegidas por la IA (o las de reserva si no hay), ya con su
 *                                nombre, su icono y si escriben en Gestión (piden confirmación). Siempre acaba con
 *                                «Marcar como atendido» y «Descartar».
 *  - fallbackActions(item, ctx): las de reserva, para los avisos antiguos y cuando la IA no dio ninguna.
 *
 * Cada tipo: { label, icon, risk: gestion (escribe en Gestión con la cuenta de la persona: siempre con confirmación) |
 * local (solo en Teamit) | none (abrir o mirar) }.
 */

export const ACTION_TYPES = {
  toque: { icon: 'at', risk: 'gestion', confirm: true },
  comentar: { icon: 'chat', risk: 'gestion', confirm: true },
  estado: { icon: 'status', risk: 'gestion', confirm: true },
  asignar: { icon: 'person', risk: 'local' },
  agente: { icon: 'check', risk: 'local' },
  recordatorio: { icon: 'bell', risk: 'local' },
  preguntar: { icon: 'help', risk: 'local' },
  abrir: { icon: 'out', risk: 'none' },
  posponer: { icon: 'clock', risk: 'local' },
  atendido: { icon: 'check', risk: 'local' },
  descartar: { icon: 'x', risk: 'local' },
};
export const TYPES = Object.keys(ACTION_TYPES);
export const MAX_ACTIONS = 4;
export const MAX_QUESTIONS = 2;
export const MAX_ANSWERS = 3;
export const TEXT_MAX = { toque: 600, comentar: 1000, estado: 600, preguntar: 400 };
export const MAX_SNOOZE_HOURS = 60 * 24;

// El id de cada tipo en la bandeja (los de siempre conservan el suyo: accept, assign, snooze, dismiss).
export const INBOX_ID = { toque: 'toque', comentar: 'comentar', estado: 'estado', asignar: 'assign', agente: 'accept', recordatorio: 'remind', preguntar: 'ask', abrir: 'open', posponer: 'snooze', atendido: 'accept', descartar: 'dismiss' };

const one = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '');
const text = (v, max) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max) : '');
export const foldName = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/* ---------- lo que devuelve la revisión ---------- */

/** Una acción del catálogo, validada: { type, params, porque? } o null si no vale. */
export function cleanAction(raw, now = Date.now()) {
  const r = typeof raw === 'string' ? { tipo: raw } : raw;
  if (!isObj(r)) return null;
  const type = fold(r.tipo ?? r.type ?? (typeof r.accion === 'string' ? r.accion : '') ?? '');
  if (!TYPES.includes(type)) return null;
  const p = isObj(r.params) ? r.params : {};
  const params = {};
  if (type === 'toque' || type === 'comentar' || type === 'preguntar') {
    const t = text(p.texto ?? p.text, TEXT_MAX[type]);
    if (t) params.text = t;
  } else if (type === 'estado') {
    const target = fold(one(p.destino ?? p.target, 40));
    if (/^(cierre|cerrar|solicitar[_ ]cierre|resolver|resuelto)$/.test(target)) params.target = 'cierre';
    else if (/^\d{1,8}$/.test(target)) {
      // Un estado de Gestión por su id: solo con el nombre que se vio (si no, no se sabe a qué se pasa).
      const label = one(p.nombre ?? p.label, 40);
      if (!label) return null;
      params.target = target;
      params.label = label;
    } else return null;
    const t = text(p.texto ?? p.text ?? p.motivo, TEXT_MAX.estado);
    if (t) params.text = t;
  } else if (type === 'recordatorio') {
    const when = one(p.cuando ?? p.when, 40);
    const w = when ? whenOf(when, now) : { ok: false };
    if (!w.ok || w.due_at == null) return null;
    params.when = when;
  } else if (type === 'posponer') {
    const h = Math.round(Number(p.horas ?? p.hours ?? 1));
    if (!Number.isFinite(h) || h < 1 || h > MAX_SNOOZE_HOURS) return null;
    params.hours = h;
  }
  const porque = one(r.porque ?? r.why, 120);
  return { type, params, ...(porque ? { porque } : {}) };
}

const keyOf = (a) => `${a.type}:${a.params?.target ?? ''}`;

/** "acciones" (hasta 4, sin repetir ni «Descartar», que siempre está) y "preguntas" (hasta 2, con 2 o 3 respuestas). */
export function actionFields(raw, now = Date.now()) {
  const out = {};
  if (!isObj(raw)) return out;
  const seen = new Set();
  const acciones = [];
  for (const x of (Array.isArray(raw.acciones) ? raw.acciones : Array.isArray(raw.actions) ? raw.actions : []).slice(0, MAX_ACTIONS * 3)) {
    const a = cleanAction(x, now);
    if (!a || a.type === 'descartar' || seen.has(keyOf(a))) continue;
    seen.add(keyOf(a));
    acciones.push(a);
    if (acciones.length >= MAX_ACTIONS) break;
  }
  if (acciones.length) out.acciones = acciones;
  const preguntas = [];
  for (const q of (Array.isArray(raw.preguntas) ? raw.preguntas : Array.isArray(raw.questions) ? raw.questions : []).slice(0, MAX_QUESTIONS * 3)) {
    if (!isObj(q)) continue;
    const qt = one(q.texto ?? q.text, 80);
    if (!qt) continue;
    const answers = [];
    for (const r of (Array.isArray(q.respuestas) ? q.respuestas : Array.isArray(q.answers) ? q.answers : []).slice(0, MAX_ANSWERS * 3)) {
      if (!isObj(r)) continue;
      const label = one(r.texto ?? r.label ?? r.text, 40);
      const action = cleanAction(isObj(r.accion) ? r.accion : { tipo: r.tipo ?? r.type ?? r.accion, params: r.params }, now);
      if (!label || !action) continue;
      answers.push({ label, action });
      if (answers.length >= MAX_ANSWERS) break;
    }
    if (answers.length >= 2) preguntas.push({ text: qt, answers });
    if (preguntas.length >= MAX_QUESTIONS) break;
  }
  if (preguntas.length) out.preguntas = preguntas;
  return out;
}

/** Cómo se le piden al IT Manager (en la revisión). */
export const ACTION_RULES = [
  'Para que la persona actúe con un clic, cada aviso puede traer "acciones" y "preguntas", SOLO de este catálogo (lo demás se descarta):',
  '- "acciones": hasta 4, la más útil primero: [{"tipo": "toque|comentar|estado|asignar|agente|recordatorio|preguntar|abrir|posponer|atendido", "params": {…}, "porque": "<por qué, 10 palabras como mucho>"}].',
  '  · toque: dar el toque al responsable: un comentario interno en la incidencia de Gestión que le menciona y le pregunta en qué estado está; params.texto (opcional, tu propuesta de texto).',
  '  · comentar: añadir un comentario interno a la incidencia; params.texto.',
  '  · estado: params.destino "cierre" (pedir el cierre con solicitar_cierre) o el id de un estado de Gestión que hayas visto con listar_estados, con params.nombre (su nombre tal cual) y params.texto (el comentario o el motivo).',
  '  · asignar: dárselo a una persona del equipo. agente: encargarlo a los agentes (con "tickets"). recordatorio: params.cuando («el lunes a las 9» o AAAA-MM-DD HH:MM). preguntar: params.texto, lo que habría que hablar con el IT Manager. abrir: abrir el original (con "link"). posponer: params.horas. atendido: darlo por atendido.',
  '- "preguntas": hasta 2, cortas, cada una con 2 o 3 respuestas rápidas y la acción del catálogo de cada respuesta: [{"texto": "¿Lo cierro ya?", "respuestas": [{"texto": "Sí, pide el cierre", "tipo": "estado", "params": {"destino": "cierre"}}, {"texto": "Pregunta antes a Daniel", "tipo": "toque"}, {"texto": "Más tarde", "tipo": "recordatorio", "params": {"cuando": "mañana a las 9"}}]}].',
  '- Si la incidencia está asignada a otra persona ("mine": false), prefiere toque o comentar antes que cerrarla o cambiarla tú.',
  '- Si es suya ("mine": true), prefiere estado o atendido.',
  '- No inventes personas ni estados: usa solo los nombres y los valores de Gestión que hayas visto. toque, comentar y estado solo valen para incidencias de Gestión con su número en evidence.ref.',
];

/* ---------- lo que enseña la tarjeta ---------- */

/** El número de la incidencia de Gestión de un aviso (de la prueba o de su enlace). Vacío si no es una incidencia. */
export function gestionRef(brief = {}) {
  const ev = isObj(brief.evidence) ? brief.evidence : {};
  const origin = normOrigin(brief.source);
  const ref = one(ev.ref, 20).replace(/^#/, '');
  if (/^\d{1,10}$/.test(ref) && (ev.kind === 'incidencia' || (!ev.kind && origin === 'gestion'))) return ref;
  if (origin === 'gestion' && (!ev.kind || ev.kind === 'incidencia')) {
    for (const l of [ev.link, brief.link]) {
      const m = /\/(?:tickets?|incidencias?)\/(\d{1,10})(?:[/?#]|$)/.exec(String(l ?? ''));
      if (m) return m[1];
    }
  }
  return '';
}

/** De quién es: { kind: mine | other | none | unknown, name }. Con sus nombres conocidos (Personas, avisos suyos). */
export function ownerOf(brief = {}, selves = []) {
  const name = one(brief.owner, 60);
  if (brief.mine === true || brief.owner_kind === 'user') return { kind: 'mine', name };
  if (brief.mine === false || brief.owner_kind === 'other') return { kind: 'other', name };
  if (brief.owner_kind === 'none') return { kind: 'none', name: '' };
  const me = (selves || []).map(foldName).filter(Boolean);
  if (name && me.length) return { kind: me.includes(foldName(name)) ? 'mine' : 'other', name };
  return { kind: 'unknown', name };
}

const shortName = (n) => (n.length <= 20 ? n : n.split(/\s+/)[0]);
const firstName = (n) => String(n || '').split(/\s+/)[0] || '';

function openLabel(source, link) {
  const o = normOrigin(source);
  if (o === 'gestion') return /\/proyecto/.test(link) ? 'Abrir el proyecto' : 'Abrir la incidencia';
  if (o === 'outlook') return 'Abrir el correo';
  if (o === 'teams') return 'Abrir en Teams';
  if (o === 'calendario') return 'Abrir la reunión';
  return 'Abrir el original';
}
function hoursLabel(h) {
  if (h < 24) return `Posponer ${h} h`;
  const d = Math.round(h / 24);
  return d === 1 ? 'Posponer 1 día' : `Posponer ${d} días`;
}
function whenLabel(when) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?/.exec(when);
  if (m) return `el ${m[3]}/${m[2]}${m[4] ? ` a las ${m[4]}:${m[5]}` : ''}`;
  return when;
}

/** El texto del toque por defecto: menciona al responsable (en Gestión, «@Nombre Apellido» le avisa) y pregunta el estado. */
export const toqueText = (owner) => `@${owner} Hola ${firstName(owner)}, ¿en qué estado está? ¿Se puede cerrar?`;
/** El toque siempre menciona al responsable: si el texto editado no lo hace, se le pone delante. */
export function withMention(t, owner) {
  const s = String(t ?? '').trim();
  if (!owner) return s;
  if (fold(s).includes(`@${fold(owner)}`)) return s;
  return `@${owner} ${s}`.trim();
}

/**
 * Una acción con su nombre y si se puede hacer con este aviso. Null si no encaja (sin incidencia para escribir, sin enlace
 * para abrir, un estado que no se puede tocar porque es de otra persona…). ctx: { selves, tools: { <tool>: { ok, reason } },
 * agentName(id), now }.
 */
export function describe(a, item, ctx = {}) {
  const b = isObj(item.brief) ? item.brief : {};
  const def = ACTION_TYPES[a.type];
  if (!def) return null;
  const params = { ...(a.params || {}) };
  const ref = gestionRef(b);
  const own = ownerOf(b, ctx.selves);
  const tool = (name) => (ctx.tools && ctx.tools[name]) || { ok: false, reason: 'Falta el conector Gestión BandIT.' };
  let label = '';
  let use = null;
  switch (a.type) {
    case 'toque':
      if (!ref || !own.name || own.kind === 'mine') return null;
      label = `Dar el toque a ${shortName(own.name)}`;
      use = 'comentar_ticket';
      break;
    case 'comentar':
      if (!ref) return null;
      label = 'Añadir comentario';
      use = 'comentar_ticket';
      break;
    case 'estado':
      if (!ref) return null;
      if (params.target === 'cierre') { label = 'Pedir el cierre'; use = 'solicitar_cierre'; } else {
        // Mover de estado lo que es de otra persona no: para eso está el toque o pedir el cierre.
        if (own.kind === 'other') return null;
        label = `Pasar a ${params.label}`;
        use = 'mover_estado';
      }
      break;
    case 'asignar': label = 'Asignar a una persona'; break;
    case 'agente': {
      const crew = [...new Set((Array.isArray(item.tickets) ? item.tickets : []).map((t) => t.assignee_id).filter(Boolean))];
      if (!crew.length) return describe({ ...a, type: 'atendido' }, item, ctx);
      const name = ctx.agentName ? ctx.agentName(crew[0]) : crew[0];
      label = crew.length === 1 ? `Encargar a un agente: ${name}` : 'Que lo haga un agente';
      params.agents = crew.map((x) => (ctx.agentName ? ctx.agentName(x) : x)).slice(0, 6);
      break;
    }
    case 'recordatorio': {
      const w = whenOf(params.when, ctx.now ?? Date.now());
      if (!w.ok || w.due_at == null || w.due_at <= (ctx.now ?? Date.now())) return null;
      label = `Recuérdamelo ${whenLabel(params.when)}`;
      params.due_at = w.due_at;
      break;
    }
    case 'preguntar': label = 'Pregúntale al Manager'; break;
    case 'abrir': {
      const link = cleanLink(b.link) || cleanLink(b.evidence?.link);
      if (!link) return null;
      label = openLabel(b.source, link);
      params.link = link;
      break;
    }
    case 'posponer': params.hours = params.hours || 1; label = hoursLabel(params.hours); break;
    case 'atendido': label = 'Marcar como atendido'; break;
    case 'descartar': label = 'Descartar'; break;
    default: return null;
  }
  const out = { type: a.type, label, icon: def.icon, risk: def.risk, confirm: !!def.confirm, params, ...(a.porque ? { porque: a.porque } : {}) };
  if (use) {
    const t = tool(use);
    out.tool = use;
    out.ref = ref;
    if (own.name) out.owner = own.name;
    if (!t.ok) out.off = t.reason || `Falta «${use}» de Gestión BandIT.`;
  }
  return out;
}

/** Las de reserva: avisos antiguos o sin acciones de la IA. */
export function fallbackActions(item, ctx = {}) {
  const b = isObj(item.brief) ? item.brief : {};
  const own = ownerOf(b, ctx.selves);
  const list = [];
  if (own.kind === 'other' && gestionRef(b) && own.name) list.push({ type: 'toque', params: {} });
  if ((Array.isArray(item.tickets) ? item.tickets : []).length) list.push({ type: 'agente', params: {} });
  list.push({ type: 'abrir', params: {} }, { type: 'asignar', params: {} }, { type: 'posponer', params: { hours: 1 } }, { type: 'atendido', params: {} });
  return list;
}

/**
 * Lo que enseña la tarjeta: { acciones: [...], preguntas: [...], origen: ia | reglas }. Cada acción lleva su `key` (a0…,
 * f0…, q0a1…, atendido, descartar): al pulsarla, el servidor la busca por esa clave, con los datos que guardó él.
 */
export function resolveActions(item, ctx = {}) {
  const b = isObj(item.brief) ? item.brief : {};
  const seen = new Set();
  const pick = (list, prefix) => {
    const out = [];
    list.forEach((a, n) => {
      const d = describe(a, item, ctx);
      if (!d) return;
      const k = `${d.type}:${d.params.target ?? ''}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ key: `${prefix}${n}`, ...d });
    });
    return out;
  };
  const ai = Array.isArray(b.acciones) ? b.acciones.slice(0, MAX_ACTIONS) : [];
  let acciones = pick(ai, 'a');
  let origen = 'ia';
  if (!acciones.length) { seen.clear(); acciones = pick(fallbackActions(item, ctx), 'f'); origen = 'reglas'; }
  for (const type of ['atendido', 'descartar']) {
    if (seen.has(`${type}:`)) continue;
    const d = describe({ type, params: {} }, item, ctx);
    if (d) acciones.push({ key: type, ...d, fixed: true });
    seen.add(`${type}:`);
  }
  const preguntas = [];
  (Array.isArray(b.preguntas) ? b.preguntas : []).slice(0, MAX_QUESTIONS).forEach((q, qi) => {
    const answers = [];
    (q.answers || []).slice(0, MAX_ANSWERS).forEach((r, ai2) => {
      const d = describe(r.action, item, ctx);
      if (d) answers.push({ key: `q${qi}a${ai2}`, label: r.label, action: d });
    });
    if (answers.length >= 2) preguntas.push({ text: q.text, answers });
  });
  return { acciones, preguntas, origen };
}

/** Busca una acción de la tarjeta por su clave (también las respuestas de las preguntas). */
export function findAction(resolved, key) {
  const k = String(key ?? '');
  const a = resolved.acciones.find((x) => x.key === k);
  if (a) return { action: a, via: 'boton' };
  for (const q of resolved.preguntas) {
    const r = q.answers.find((x) => x.key === k);
    if (r) return { action: { key: r.key, ...r.action }, via: 'pregunta', question: q.text, answer: r.label };
  }
  return null;
}
