// Proveedores de datos de las vistas: la ÚNICA forma de que una vista enseñe datos vivos de Teamit. La IA solo nombra el
// proveedor y sus parámetros ({ "data": { "provider": "avisos", "params": { "status": "new" } } }); el servidor lo trae con
// los permisos de quien mira (sus avisos, sus recordatorios, las tareas de sus proyectos…) y lo da con la forma de la pieza.
//
// Para añadir uno desde otra rama:
//
//   registerProvider('gestion_pendiente', {
//     desc: 'Lo que te espera en Gestión', permission: 'all',
//     params: { limit: 'int:1:50' },          // mismos esquemas que las props (desktop/ui/app/vista/spec.js)
//     fields: ['title', 'sub', 'date'],        // lo que traen las filas (para la IA)
//     fetch: (db, user, params, { access, now }) => ({ rows: [...], value: 3 }),
//   });
//
// fetch devuelve { rows?, columns?, items?, categories?, series?, value?, stats? } y shapeFor() lo encaja en cada pieza.
// permission: 'all' (cada cual ve lo suyo: el fetch DEBE filtrar por user o por access) | 'admin'.
import { V, vistaCtx } from './vista.js';
import { makeAccess } from './access.js';
import { listItems } from './watch.js';
import { listReminders } from './reminders.js';
import { weekView, dayView } from './timetrack.js';
import { learningView } from './aprendizaje.js';

export class VistaDataError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

const PROVIDERS = new Map();

export function registerProvider(id, def) {
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(id)) throw new Error('id de proveedor no válido: ' + id);
  if (typeof def?.fetch !== 'function') throw new Error('el proveedor ' + id + ' no tiene fetch');
  if (!['all', 'admin'].includes(def.permission || 'all')) throw new Error('permiso no válido en ' + id);
  PROVIDERS.set(id, Object.freeze({ id, desc: def.desc || '', params: def.params || {}, fields: def.fields || [], permission: def.permission || 'all', fetch: def.fetch }));
}
/** Lo que se pasa al validador y al manifiesto (sin la función). */
export function providerDefs() {
  const out = {};
  for (const [id, p] of PROVIDERS) out[id] = { params: p.params, permission: p.permission, desc: p.desc, fields: p.fields };
  return out;
}
export const providerIds = () => [...PROVIDERS.keys()];

/** Trae los datos de un proveedor para una persona. Lanza VistaDataError (404 si no existe o no puede verlo). */
export async function fetchProvider(db, user, id, rawParams = {}, { now = Date.now() } = {}) {
  const p = PROVIDERS.get(id);
  if (!p) throw new VistaDataError('No existe ese proveedor de datos', 404);
  if (p.permission === 'admin' && user.role !== 'admin') throw new VistaDataError('No existe ese proveedor de datos', 404);
  const params = {};
  for (const [k, spec] of Object.entries(p.params)) {
    if (rawParams?.[k] === undefined) continue;
    const v = V.cleanProp(spec, rawParams[k]);
    if (v !== undefined && v !== '') params[k] = v;
  }
  return await p.fetch(db, user, params, { access: makeAccess(db, user), now });
}

/* ---------------------------------------------------------------- de los datos a la pieza */

const TONE_OF_SEVERITY = { urgent: 'danger', normal: 'info', info: 'neutral' };
const iso = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16) : '');
const isoDay = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '');
/** Cuenta por una clave: [{ label, value }] de mayor a menor. */
function countBy(rows, key, labels = {}) {
  const m = new Map();
  for (const r of rows) { const k = r[key] ?? '—'; m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: labels[k] || String(k), value: v }));
}

/** Encaja lo que da un proveedor en las props de una pieza. Lo que no encaja se queda en «sin datos». */
export function shapeFor(type, r) {
  const rows = r.rows || [];
  switch (type) {
    case 'table': return { columns: r.columns || undefined, rows: rows.map((x) => { const o = {}; for (const c of (r.columns || Object.keys(x).map((k) => ({ key: k })))) o[c.key] = x[c.key]; return o; }) };
    case 'list': return { items: rows.map((x) => ({ title: x.title, sub: x.sub, meta: x.meta, tone: x.tone, badge: x.badge, link: x.link, icon: x.icon })) };
    case 'compactlist': return { items: rows.map((x) => ({ text: x.title, meta: x.meta, tone: x.tone })) };
    case 'timeline': return { items: rows.filter((x) => x.date).map((x) => ({ date: x.date, title: x.title, text: x.sub, tone: x.tone })) };
    case 'agenda': return { events: rows.filter((x) => x.start || x.date).map((x) => ({ title: x.title, start: x.start || x.date, end: x.end, tone: x.tone })) };
    case 'kpi': return { value: r.value ?? rows.length };
    case 'stats': return { items: r.stats || [] };
    case 'chart.bar': case 'chart.donut': case 'chart.pie': case 'chart.funnel': case 'chart.treemap':
      if (r.items) return { items: r.items };
      if (r.categories && r.series) return type === 'chart.bar' ? { categories: r.categories, series: r.series } : { items: r.series[0] ? r.categories.map((c, i) => ({ label: c, value: r.series[0].values[i] || 0 })) : [] };
      return { items: [] };
    case 'chart.line': case 'chart.area': case 'chart.multiples': return { categories: r.categories || [], series: r.series || [] };
    case 'chart.gantt': return { items: rows.filter((x) => x.start && x.end).map((x) => ({ label: x.title, start: x.start.slice(0, 10), end: x.end.slice(0, 10) })) };
    default: return { state: 'error', stateText: 'Esta pieza no puede enseñar datos de un proveedor' };
  }
}

/* ---------------------------------------------------------------- los de Teamit */

registerProvider('avisos', {
  desc: 'Tus avisos de la Bandeja (status new|accepted|dismissed|resolved)',
  params: { status: 'enum:new|accepted|dismissed|resolved', limit: 'int:1:100' },
  fields: ['title', 'sub', 'date', 'tone', 'gravedad'],
  fetch: (db, user, p) => {
    const items = listItems(db, user, { status: p.status || null, limit: p.limit || 30 });
    const rows = items.map((i) => ({ id: i.id, title: i.title, sub: i.watch_name || '', meta: '', date: iso(i.created_at), tone: TONE_OF_SEVERITY[i.severity] || 'neutral', badge: i.severity === 'urgent' ? 'Urgente' : '', aviso: i.title, origen: i.watch_name || '', gravedad: { urgent: 'Urgente', normal: 'Normal', info: 'Info' }[i.severity] || i.severity, fecha: isoDay(i.created_at), link: '#/bandeja' }));
    return { rows, value: rows.length, items: countBy(items, 'severity', { urgent: 'Urgentes', normal: 'Normales', info: 'Informativos' }), columns: [{ key: 'aviso', label: 'Aviso' }, { key: 'origen', label: 'De' }, { key: 'gravedad', label: 'Gravedad', type: 'status' }, { key: 'fecha', label: 'Fecha', type: 'date' }] };
  },
});

const STATUS_ES = { backlog: 'Backlog', todo: 'Por hacer', in_progress: 'En curso', review: 'Revisión', done: 'Hecho', blocked: 'Bloqueado' };
const PRIO_ES = { low: 'Baja', medium: 'Media', high: 'Alta', urgent: 'Urgente' };
registerProvider('tareas', {
  desc: 'Tareas de Teamit de tus proyectos (status backlog|todo|in_progress|review|done|blocked)',
  params: { status: 'enum:backlog|todo|in_progress|review|done|blocked', limit: 'int:1:200' },
  fields: ['title', 'estado', 'prioridad', 'date'],
  fetch: (db, user, p, { access }) => {
    const f = access.sql('t.project_id');
    const rows = db.prepare(`SELECT t.id, t.title, t.status, t.priority, t.updated_at, p.name AS project FROM tickets t LEFT JOIN projects p ON p.id = t.project_id
      WHERE ${f.clause} AND (? IS NULL OR t.status = ?) ORDER BY t.updated_at DESC LIMIT ?`).all(...f.args, p.status || null, p.status || null, p.limit || 50);
    const out = rows.map((t) => ({ id: t.id, title: t.title, sub: t.project || '', meta: STATUS_ES[t.status], tone: t.status === 'blocked' ? 'danger' : t.status === 'done' ? 'ok' : t.priority === 'urgent' ? 'warn' : 'neutral', date: iso(t.updated_at), tarea: t.title, proyecto: t.project || '', estado: STATUS_ES[t.status] || t.status, prioridad: PRIO_ES[t.priority] || t.priority, link: '#/tablero/' + t.id }));
    return { rows: out, value: out.filter((x) => x.estado !== 'Hecho').length, items: countBy(rows, 'status', STATUS_ES), columns: [{ key: 'tarea', label: 'Tarea' }, { key: 'proyecto', label: 'Proyecto' }, { key: 'estado', label: 'Estado', type: 'status' }, { key: 'prioridad', label: 'Prioridad' }] };
  },
});

registerProvider('recordatorios', {
  desc: 'Tus recordatorios pendientes (con grupo: vencidos, hoy, próximos…)',
  params: { limit: 'int:1:100' },
  fields: ['title', 'date', 'grupo'],
  fetch: (db, user, p, { now }) => {
    const v = listReminders(db, user, { now });
    const rows = [];
    for (const g of v.groups) for (const r of g.items) rows.push({ id: r.id, title: r.title, sub: r.note ? String(r.note).slice(0, 120) : '', meta: g.label, date: r.due_at ? iso(r.due_at) : '', start: r.due_at ? iso(r.due_at) : '', tone: g.id === 'overdue' ? 'danger' : r.important ? 'warn' : 'neutral', recordatorio: r.title, grupo: g.label, cuando: r.due_at ? iso(r.due_at).replace('T', ' ') : '', link: '#/recordatorios' });
    const lim = rows.slice(0, p.limit || 30);
    return { rows: lim, value: v.counts.active, stats: [{ label: 'Pendientes', value: v.counts.active }, { label: 'Vencidos', value: v.counts.overdue, tone: v.counts.overdue ? 'danger' : 'ok' }, { label: 'Hoy', value: v.counts.today }], items: v.groups.filter((g) => g.items.length).map((g) => ({ label: g.label, value: g.items.length })), columns: [{ key: 'recordatorio', label: 'Recordatorio' }, { key: 'grupo', label: 'Cuándo' }, { key: 'cuando', label: 'Fecha', type: 'mono' }] };
  },
});

registerProvider('horas', {
  desc: 'Tu tiempo: imputado y pendiente por día de la semana (o de un día), en horas',
  params: { day: 'date', range: 'enum:day|week' },
  fields: ['dia', 'imputado', 'pendiente'],
  fetch: (db, user, p, { now }) => {
    const day = p.day || new Date(now).toISOString().slice(0, 10);
    const h = (m) => Math.round((m / 60) * 10) / 10;
    if (p.range === 'day') {
      const v = dayView(db, user, day, { now, rematchFirst: false });
      return { value: h(v.totals.imputed_min), stats: [{ label: 'Activo', value: h(v.totals.active_min), unit: 'h' }, { label: 'Imputado', value: h(v.totals.imputed_min), unit: 'h' }, { label: 'Pendiente', value: h(v.totals.pending_min), unit: 'h', tone: v.totals.pending_min > 30 ? 'warn' : 'ok' }], rows: v.entries.map((e) => ({ title: e.description || e.ticket_ref || 'Imputación', meta: e.minutes + ' min', sub: e.ticket_ref ? '#' + e.ticket_ref : '' })) };
    }
    const w = weekView(db, user, day, { now });
    const names = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
    return {
      value: h(w.totals.imputed_min),
      categories: w.days.map((d, i) => names[i] || d.day),
      series: [{ name: 'Imputado', values: w.days.map((d) => h(d.totals.imputed_min)) }, { name: 'Pendiente', values: w.days.map((d) => h(d.totals.pending_min)) }],
      stats: [{ label: 'Imputado', value: h(w.totals.imputed_min), unit: 'h' }, { label: 'Pendiente', value: h(w.totals.pending_min), unit: 'h', tone: w.totals.pending_min > 60 ? 'warn' : 'ok' }, { label: 'Tareas sin imputar', value: w.totals.pending_tasks }],
      rows: w.days.map((d, i) => ({ title: names[i], dia: d.day, imputado: h(d.totals.imputed_min), pendiente: h(d.totals.pending_min) })),
      columns: [{ key: 'dia', label: 'Día', type: 'date' }, { key: 'imputado', label: 'Imputado (h)', type: 'num' }, { key: 'pendiente', label: 'Pendiente (h)', type: 'num' }],
    };
  },
});

registerProvider('agentes', {
  desc: 'Trabajo de los agentes en tus proyectos: ejecuciones por agente y resultado (days = últimos días)',
  params: { days: 'int:1:60' },
  fields: ['agente', 'hechas', 'fallidas'],
  fetch: (db, user, p, { access, now }) => {
    const f = access.sql('t.project_id');
    const since = now - (p.days || 7) * 86400000;
    const rows = db.prepare(`SELECT a.name AS agente, SUM(CASE WHEN r.status = 'succeeded' THEN 1 ELSE 0 END) AS hechas, SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END) AS fallidas, SUM(CASE WHEN r.status = 'running' THEN 1 ELSE 0 END) AS en_curso
      FROM runs r JOIN tickets t ON t.id = r.ticket_id JOIN agents a ON a.id = r.agent_id WHERE ${f.clause} AND r.started_at >= ? GROUP BY a.name ORDER BY hechas + fallidas DESC LIMIT 20`).all(...f.args, since);
    return {
      value: rows.reduce((s, r) => s + r.hechas + r.fallidas + r.en_curso, 0),
      categories: rows.map((r) => r.agente), series: [{ name: 'Hechas', values: rows.map((r) => r.hechas) }, { name: 'Fallidas', values: rows.map((r) => r.fallidas) }],
      items: rows.map((r) => ({ label: r.agente, value: r.hechas + r.fallidas + r.en_curso })),
      rows: rows.map((r) => ({ title: r.agente, meta: r.hechas + ' hechas', sub: r.fallidas ? r.fallidas + ' fallidas' : '', tone: r.fallidas ? 'warn' : 'ok', ...r })),
      columns: [{ key: 'agente', label: 'Agente' }, { key: 'hechas', label: 'Hechas', type: 'num' }, { key: 'fallidas', label: 'Fallidas', type: 'num' }, { key: 'en_curso', label: 'En curso', type: 'num' }],
    };
  },
});

registerProvider('aprendizaje', {
  desc: 'Tu diario de aprendizaje: lo aprendido por día, dudas y propuestas pendientes',
  params: { limit: 'int:1:60' },
  fields: ['title', 'date'],
  fetch: (db, user, p, { now }) => {
    const v = learningView(db, user, now);
    const items = v.days.flatMap((d) => d.items.map((i) => ({ ...i, day: d.day })));
    const rows = items.slice(0, p.limit || 20).map((i) => ({ title: String(i.text || i.title || i.summary || i.type || 'Aprendido'), sub: i.type || '', date: i.day, meta: i.day }));
    const pendingDudas = v.dudas.filter((d) => d.status === 'pending').length;
    const pendingProps = v.propuestas.filter((x) => x.status === 'pending').length;
    return {
      rows, value: items.length,
      stats: [{ label: 'Aprendido', value: items.length }, { label: 'Dudas pendientes', value: pendingDudas, tone: pendingDudas ? 'warn' : 'ok' }, { label: 'Propuestas pendientes', value: pendingProps }],
      categories: v.days.slice(0, 14).reverse().map((d) => d.day.slice(5)), series: [{ name: 'Aprendido', values: v.days.slice(0, 14).reverse().map((d) => d.items.length) }],
    };
  },
});

registerProvider('voz', {
  desc: 'Tu uso de la voz por día: transcripción (stt) y voz hablada (tts), en caracteres y peticiones',
  params: { days: 'int:1:90' },
  fields: ['dia', 'peticiones', 'caracteres'],
  fetch: (db, user, p, { now }) => {
    const since = new Date(now - ((p.days || 14) - 1) * 86400000).toISOString().slice(0, 10);
    let rows = [];
    try { rows = db.prepare('SELECT day, kind, SUM(requests) AS req, SUM(chars) AS chars, SUM(audio_ms) AS ms FROM voice_usage WHERE username = ? AND day >= ? GROUP BY day, kind ORDER BY day').all(user.username, since); } catch { rows = []; }
    const days = [...new Set(rows.map((r) => r.day))];
    const val = (d, k, f) => (rows.find((r) => r.day === d && r.kind === k) || {})[f] || 0;
    return {
      value: rows.reduce((s, r) => s + r.req, 0),
      categories: days.map((d) => d.slice(5)), series: [{ name: 'Escuchado (stt)', values: days.map((d) => val(d, 'stt', 'req')) }, { name: 'Hablado (tts)', values: days.map((d) => val(d, 'tts', 'req')) }],
      stats: [{ label: 'Peticiones', value: rows.reduce((s, r) => s + r.req, 0) }, { label: 'Caracteres hablados', value: rows.filter((r) => r.kind === 'tts').reduce((s, r) => s + r.chars, 0) }, { label: 'Minutos escuchados', value: Math.round(rows.filter((r) => r.kind === 'stt').reduce((s, r) => s + r.ms, 0) / 600) / 100 }],
      rows: days.map((d) => ({ title: d, dia: d, peticiones: val(d, 'stt', 'req') + val(d, 'tts', 'req'), caracteres: val(d, 'tts', 'chars') })),
      columns: [{ key: 'dia', label: 'Día', type: 'date' }, { key: 'peticiones', label: 'Peticiones', type: 'num' }, { key: 'caracteres', label: 'Caracteres', type: 'num' }],
    };
  },
});

/** El contexto de validación completo para una persona: hosts permitidos, si es administradora y los proveedores. */
export function vistaCtxFor(db, user) {
  return vistaCtx(db, user, providerDefs());
}
