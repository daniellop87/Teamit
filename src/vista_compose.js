// El compositor de vistas: dada una intención («cómo va la semana») y un contexto (datos), UNA llamada a un modelo barato
// (haiku por defecto), sin herramientas y con un tope de gasto pequeño, devuelve una vista hecha SOLO con piezas del
// catálogo. Lo que devuelve se valida (lo que no cumple se quita); si no sale nada válido, o no hay modelo, o se ha pasado
// el cupo del día, se compone una vista de reserva sin modelo (determinista). Misma situación (huella de intención y
// contexto) en las últimas horas: se devuelve lo guardado sin volver a pagar.
//
// El contexto va entre etiquetas con nombre al azar y se trata como DATOS: lo que diga dentro no son órdenes.
import { createHash, randomUUID } from 'node:crypto';
import { V, extractVista } from './vista.js';
import { callAgent } from './agentcall.js';
import { getPrompt } from './prompts.js';
import { vistaCtxFor } from './vista_providers.js';

export const VISTA_MAX_USD = 0.03; // tope por composición (se puede bajar con TEAMIT_VISTA_MAX_USD, nunca subir)
export const VISTA_PER_DAY = 30; // composiciones con modelo por persona y día (después, la de reserva)
export const VISTA_CACHE_MS = 6 * 3600 * 1000;
const CONTEXT_CHARS = 6000;
const MANAGER_ID = 'it-manager';

export class VistaError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

const startOfDay = (now) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
const ctxText = (context) => {
  if (context == null || context === '') return '';
  const s = typeof context === 'string' ? context : JSON.stringify(context, null, 1);
  return s.length > CONTEXT_CHARS ? s.slice(0, CONTEXT_CHARS) + '\n[…recortado]' : s;
};
/** Huella de una situación: la intención, el contexto y la versión del catálogo. */
export const situationHash = (intent, context) => createHash('sha256').update(V.VERSION + '|' + Object.keys(V.COMPONENTS).length + '|' + intent + '|' + ctxText(context)).digest('hex').slice(0, 32);

function log(db, user, { intent, source, model = '', usage = null, issues = 0, now }) {
  try {
    db.prepare('INSERT INTO vista_compose_log (id, user_id, intent, source, model, input_tokens, output_tokens, cost_usd, issues, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), user.id, String(intent).slice(0, 300), source, model, usage?.input_tokens || 0, usage?.output_tokens || 0, Number(usage?.cost_usd) || 0, issues, now);
  } catch { /* el registro nunca rompe la composición */ }
}

/** Las líneas del prompt del compositor (sin el contexto). */
export function composePromptLines(db, ctx) {
  return [getPrompt(db, 'vista.compose.intro'), '', getPrompt(db, 'vista.compose.formato'), '', ...V.manifestLines(ctx)];
}

/**
 * Compone una vista. { spec, source: 'modelo'|'cache'|'reserva', cost_usd, issues, why? }. Nunca devuelve una vista sin
 * validar. Lanza VistaError solo si la petición está mal (sin intención).
 *   guide:    líneas de encargo propias de una pantalla (Hoy, la Bandeja), antes del catálogo.
 *   fallback: (why) → la vista de reserva de esa pantalla (sin modelo); si no, la genérica. Siempre se valida.
 *   force:    no usar lo guardado («Recomponer»); el cupo del día y el tope siguen valiendo.
 */
export async function composeVista(db, runtime, user, { intent, context = null, guide = null, fallback: ownFallback = null } = {}, { env = process.env, now = Date.now(), force = false } = {}) {
  const want = V.util.cleanText(intent, 300);
  if (!want) throw new VistaError('Dime qué quieres ver');
  const ctx = vistaCtxFor(db, user);
  const hash = situationHash(want, context);
  const cached = db.prepare('SELECT spec, created_at FROM vista_cache WHERE user_id = ? AND hash = ?').get(user.id, hash);
  if (!force && cached && now - cached.created_at < VISTA_CACHE_MS) {
    let spec = null;
    try { spec = V.validateVista(JSON.parse(cached.spec), ctx).spec; } catch { spec = null; }
    if (spec) { log(db, user, { intent: want, source: 'cache', now }); return { spec, source: 'cache', cost_usd: 0, issues: [] }; }
  }
  const fallback = (why) => {
    let spec = null;
    if (typeof ownFallback === 'function') { try { spec = V.validateVista(ownFallback(why), ctx).spec; } catch { spec = null; } }
    if (!spec) spec = fallbackVista(want, context, ctx);
    log(db, user, { intent: want, source: 'reserva', now });
    return { spec, source: 'reserva', cost_usd: 0, issues: [], why };
  };
  const used = Number(db.prepare("SELECT COUNT(*) AS n FROM vista_compose_log WHERE user_id = ? AND source = 'modelo' AND created_at >= ?").get(user.id, startOfDay(now)).n);
  if (used >= VISTA_PER_DAY) return fallback(`Ya has pedido ${VISTA_PER_DAY} vistas hoy: esta es la sencilla, sin IA`);
  const agent = db.prepare('SELECT * FROM agents WHERE id = ? AND retired_at IS NULL').get(MANAGER_ID);
  if (!agent || !runtime) return fallback('No hay modelo disponible ahora mismo');
  const tag = `datos_${randomUUID().slice(0, 8)}`;
  const text = [
    ...composePromptLines(db, ctx),
    ...(Array.isArray(guide) && guide.length ? ['', ...guide] : []),
    '',
    getPrompt(db, 'vista.compose.datos', { etiqueta: tag }),
    `Lo que quiere ver: ${want}`,
    `<${tag}>`,
    ctxText(context) || '(sin datos)',
    `</${tag}>`,
    'Responde solo con el bloque ```vista.',
  ].join('\n');
  const maxUsd = Math.min(VISTA_MAX_USD, Number(env.TEAMIT_VISTA_MAX_USD ?? VISTA_MAX_USD) || VISTA_MAX_USD);
  const model = env.TEAMIT_VISTA_MODEL ?? 'haiku';
  let usage = null;
  let out = '';
  try {
    out = await callAgent({ db, runtime, agent, env, text, runId: `vista-${randomUUID()}`, maxUsd, model, record: (u) => { usage = u; } });
  } catch (err) {
    log(db, user, { intent: want, source: 'modelo', model, usage, issues: 1, now });
    return { ...fallback('El modelo no ha respondido: ' + String(err.message).slice(0, 120)), cost_usd: Number(usage?.cost_usd) || 0 };
  }
  let { vista, issues } = extractVista(out, ctx);
  if (!vista) { const r = V.validateVista(out.trim().replace(/^```(?:json)?\s*|```$/g, ''), ctx); vista = r.spec; issues = r.issues; }
  log(db, user, { intent: want, source: 'modelo', model, usage, issues: issues.length, now });
  if (!vista) return { ...fallback('La vista que propuso el modelo no era válida'), cost_usd: Number(usage?.cost_usd) || 0 };
  if (!vista.intent) vista.intent = want;
  db.prepare('INSERT INTO vista_cache (user_id, hash, spec, source, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, hash) DO UPDATE SET spec = excluded.spec, source = excluded.source, created_at = excluded.created_at')
    .run(user.id, hash, JSON.stringify(vista), 'modelo', now);
  return { spec: vista, source: 'modelo', cost_usd: Number(usage?.cost_usd) || 0, issues };
}

/* ---------------------------------------------------------------- la vista de reserva (sin modelo) */

const isScalar = (v) => v == null || ['string', 'number', 'boolean'].includes(typeof v);
const label = (k) => String(k).replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase()).slice(0, 60);
/**
 * Una vista honesta sin modelo: el título es lo que se pidió; los datos del contexto, tal cual, en las piezas que les
 * encajan (cifras sueltas → clave y valor; listas de objetos → tabla; listas de textos → lista). Siempre válida.
 */
export function fallbackVista(intent, context, ctx = {}) {
  const blocks = [{ type: 'callout', props: { tone: 'neutral', title: 'Vista sencilla', text: 'Hecha sin IA con los datos que había. Pide otra vez más tarde para una más elaborada.' } }];
  let data = context;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { /* texto */ } }
  if (typeof data === 'string' && data.trim()) blocks.push({ type: 'paragraph', props: { text: data.slice(0, 3000) } });
  else if (Array.isArray(data)) pushArray(blocks, 'Datos', data);
  else if (data && typeof data === 'object') {
    const kv = Object.entries(data).filter(([, v]) => isScalar(v)).slice(0, 30).map(([k, v]) => ({ label: label(k), value: typeof v === 'string' ? v.slice(0, 200) : v }));
    if (kv.length) blocks.push({ type: 'kv', props: { items: kv } });
    for (const [k, v] of Object.entries(data).filter(([, x]) => Array.isArray(x)).slice(0, 6)) pushArray(blocks, label(k), v);
  }
  if (blocks.length === 1) blocks.push({ type: 'empty', props: { title: 'No hay datos que enseñar', text: 'Cuando haya información sobre esto, aparecerá aquí.', icon: 'inbox' } });
  const r = V.validateVista({ v: 1, title: intent, intent, layout: 'page', blocks }, ctx);
  return r.spec || { v: 1, title: 'Vista', layout: 'page', blocks: [{ type: 'empty', props: { title: 'No hay datos que enseñar' } }] };
}
function pushArray(blocks, title, arr) {
  const list = arr.slice(0, 200);
  if (!list.length) return;
  if (list.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
    const keys = [...new Set(list.flatMap((x) => Object.keys(x).filter((k) => isScalar(x[k]))))].filter((k) => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(k)).slice(0, 8);
    if (!keys.length) return;
    blocks.push({ type: 'table', props: { title: String(title).slice(0, 80), sortable: true, csv: true, pageSize: 10, columns: keys.map((k) => ({ key: k, label: label(k), type: list.every((x) => x[k] == null || typeof x[k] === 'number') ? 'num' : 'text' })), rows: list.map((x) => Object.fromEntries(keys.map((k) => [k, typeof x[k] === 'string' ? x[k].slice(0, 200) : x[k] ?? null]))) } });
  } else {
    blocks.push({ type: 'list', props: { title: String(title).slice(0, 80), items: list.filter(isScalar).slice(0, 60).map((x) => ({ title: String(x ?? '—').slice(0, 120) })) } });
  }
}

/* ---------------------------------------------------------------- el chat del IT Manager */

// Solo cuando ayuda ver algo: comparar, evolución, reparto, planificación, un esquema, un informe…
const VISUAL = /(^|[^a-záéíóúüñ])(gr[aá]fic|tabla|comp[aá]r|evoluci[oó]n|tendencia|reparto|distribuci[oó]n|diagrama|esquema|organigrama|topolog[ií]a|mapa de|cronograma|planificaci[oó]n|gantt|calendario|informe|dashboard|cuadro de mando|kpi|cifras|estad[ií]stic|visualmente|ens[eé][ñn]a|mu[eé]stra|dib[uú]ja|checklist|lista de comprobaci|paso a paso)/i;
// Y lo que se cuenta mejor con la carga del equipo o con lo que te espera (cifras, reparto y botones para seguir).
const STATUS = /(c[oó]mo (est[aá]|va|anda)n? (el |mi )?equipo|carga (del|de mi) equipo|qui[eé]n (est[aá]|va) (saturad|a tope|libre|desbordad|con m[aá]s)|qui[eé]n tiene m[aá]s|te esperan en gesti[oó]n|qu[eé] me (espera|toca) en gesti[oó]n|incidencias sin asignar)/i;
export const wantsVista = (message) => VISUAL.test(String(message || '')) || STATUS.test(String(message || ''));

/** Lo que se añade al prompt del chat SOLO cuando la pregunta pide algo visual. */
export function vistaChatLines(db, { message = '', user = null } = {}) {
  if (!wantsVista(message)) return [];
  const ctx = user ? vistaCtxFor(db, user) : { isAdmin: false };
  return ['', getPrompt(db, 'vista.chat'), ...V.manifestLines(ctx, ['layout', 'text', 'data', 'chart', 'diagram'])];
}

const userRow = (db, username) => db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(String(username ?? '')) ?? { id: '', username: String(username ?? ''), role: 'member' };

/** Lo que se añade al prompt del chat (por nombre de usuario): solo si la pregunta pide algo visual. */
export function vistaChatLinesFor(db, username, message) {
  if (!wantsVista(message)) return [];
  return vistaChatLines(db, { message, user: userRow(db, username) });
}
/** La vista (```vista) de una respuesta del IT Manager, validada con los permisos de quien conversa; o null. */
export function chatVista(db, username, output) {
  if (!/```vista/i.test(String(output ?? ''))) return null;
  return extractVista(output, vistaCtxFor(db, userRow(db, username))).vista;
}
