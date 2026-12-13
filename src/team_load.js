import { aiPaused } from './claude_auth.js';
import { createHash } from 'node:crypto';
import { connectorCaller, fold, gestionTarget } from './timetrack.js';
import { jsonOf, listIn, normTicket } from './reminder_detect.js';
import { toolDate } from './reminder_dates.js';
import { listMcp, mcpOf } from './mcp/registry.js';
import { validWebLinks } from './mcp/weblinks.js';
import { listPeople } from './people.js';

/**
 * Carga del equipo: lo que cada persona tiene abierto AHORA en Gestión (incidencias, proyectos activos, tareas de proyecto
 * y velas), con un nivel de carga (Baja, Media, Alta, Saturada) y su porqué. Lo ven Personas (cada tarjeta) y Hoy («Equipo
 * ahora»). Solo LEE Gestión, siempre con el conector de Gestión BandIT: nunca escribe en ningún sistema.
 *
 * Una sola pasada para todo el equipo (no una por persona):
 *   1. listar_estados (cada 24 h): qué estados están abiertos. Ni RESUELTO 5000, ni CERRADO 6000, ni los de aprobación
 *      (Aprobado 7000, Rechazado 8000), ni lo que cuelga de ellos. Los hijos (3001 PLANIFICADO, 4001 ESPERANDO EXTERNO)
 *      son estados aparte: buscar por el padre no los trae, así que se busca cada uno.
 *   2. buscar_tickets { estado: <id>, limite: 500 } por cada estado abierto (con «desde» si hay más de 500). Trae de todo:
 *      incidencias, proyectos, tareas de proyecto (tipo_actuacion «Proyecto») y velas (tipo_actuacion «Horizonte»).
 *        - incidencias: lo que no es «Proyecto» ni «Horizonte», agrupado por técnico (asignado_a, solo el nombre).
 *          Prioridad del propio listado: URGENT, o gravedad CRITICAL/MAJOR → urgente; HIGH → alta; MEDIUM; LOW; NONE.
 *        - tareas de proyecto: «Proyecto» cuyo id no es un proyecto de listar_proyectos, con su técnico (asignado_a).
 *      Sin listar_estados: buscar_tickets { limite: 500 } y se quedan las abiertas (parcial).
 *   3. listar_proyectos {} (solo los activos): responsable asignado_a, equipo [nombres]. Cada 30 min (o con «Actualizar»).
 *   4. listar_horizontes {} (solo las velas activas): lleva una vela quien es asignado_a, comercial o arquitecto (una vez
 *      por persona; el avistador no cuenta). También cada 30 min.
 *   5. ver_proyecto { id }: solo para saber de qué proyecto es cada tarea (buscar_tickets no lo dice). Se lee el que no se
 *      ha leído nunca, el que cambia su número de tareas o a las 24 h; como mucho 6 por pasada.
 *
 * Cuándo: cada 10 minutos en horario de trabajo (lunes a viernes de 8 a 20, ajustable), y al abrir Personas u Hoy si lo
 * último tiene más de 5 minutos. «Actualizar» fuerza una pasada (como mucho una por minuto). Cada pasada tiene tope de
 * lecturas (20) y el día también (800): leer Gestión por un conector de la cuenta de Claude cuesta una llamada pequeña al
 * modelo por lectura. Pasada normal: 6 lecturas (una por estado abierto); cada 30 min, 8 (con los dos listados); la
 * primera del día, hasta 15. Al día, con pasadas cada 10 min de 8 a 20: 72 × 6 = 432, más listados (24 × 2 = 48), más
 * estados (1) y proyectos (unos 24 a las 24 h, más los que cambian): unas 520, y algo más si se abren las pantallas entre
 * pasadas. Si una parte falla, se conserva lo último que se supo de esa parte, con el error a la vista.
 *
 * Nivel de carga (determinista):
 *   puntos = Σ incidencias según prioridad (urgente 3 · alta 2 · media 1 · baja 0,5 · sin prioridad 1)
 *          + 0,75 por tarea de proyecto abierta + 1 por vela abierta + 0,5 por proyecto activo en el que está.
 *   Umbrales automáticos, según el propio equipo: M = mediana de los puntos de las personas enlazadas (como mínimo 4);
 *   Baja < 0,5·M ≤ Media < 1,25·M ≤ Alta < 2·M ≤ Saturada. En Ajustes se pueden fijar a mano.
 */

export const REFRESH_EVERY_MIN = 10;
export const OPEN_STALE_MS = 5 * 60_000;
export const FORCE_MIN_MS = 60_000;
export const READS_PER_PASS = 20;
export const READS_PER_DAY = 800;
export const STATES_TTL_MS = 24 * 3_600_000;
export const PAGE = 500;
export const MAX_PAGES = 3;
export const MAX_STATES = 12;
export const PROJECTS_PER_PASS = 6;
export const PROJECT_MAX_AGE_MS = 24 * 3_600_000;
export const LISTS_MAX_AGE_MS = 30 * 60_000;
export const MIN_MEDIAN = 4;
export const FACTORS = { media: 0.5, alta: 1.25, saturada: 2 };
export const WEIGHTS = { ticket: { urgente: 3, alta: 2, media: 1, baja: 0.5, '': 1 }, task: 0.75, horizon: 1, project: 0.5 };
export const LEVELS = ['baja', 'media', 'alta', 'saturada'];
export const LEVEL_LABEL = { baja: 'Baja', media: 'Media', alta: 'Alta', saturada: 'Saturada' };
export const SETTINGS_KEY = 'team_load';
export const DEFAULT_SETTINGS = {
  mode: 'auto', fixed: { media: 4, alta: 10, saturada: 16 }, reads_per_pass: READS_PER_PASS, reads_per_day: READS_PER_DAY,
  every_min: REFRESH_EVERY_MIN, work_from: 8, work_to: 20, work_days: [1, 2, 3, 4, 5],
};

const READ = 'responde SOLO con el resultado de la herramienta en JSON, copiado LITERALMENTE (sin resumir, sin inventar, sin texto alrededor).';
const PURPOSE = 'Tarea mecánica de SOLO LECTURA: la carga del equipo para las pantallas Personas y Hoy. No cambies nada.';
const CLOSED_IDS = new Set([5000, 6000]);
const CLOSED_RE = /(resuelt|cerrad|closed|resolved|cancelad|finalizad|completad|terminad)/;
// Estados de aprobación (Aprobado 7000, Rechazado 8000): no son trabajo abierto.
const APPROVAL_IDS = new Set([7000, 8000]);
const APPROVAL_RE = /^(aprobad[oa]|rechazad[oa]|approved|rejected)$/;
const TERMINAL_STAGE = /(ganad|perdid|rechazad)/;
const NOBODY = /^(sin asignar|sin tecnico|nadie|ninguno|ninguna|unassigned|none|-|—|0)$/;

const DAY = 86_400_000;
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const startOf = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const json = (s, d) => { try { const v = JSON.parse(s); return v ?? d; } catch { return d; } };
const round1 = (x) => Math.round(x * 10) / 10;
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 20);
const https = (v) => (/^https:\/\/[^\s"'<>]{4,500}$/.test(String(v ?? '').trim()) ? String(v).trim() : '');
const str = (v) => (v == null ? '' : typeof v === 'object' && !Array.isArray(v) ? String(v.nombre ?? v.name ?? v.valor ?? v.value ?? v.label ?? v.titulo ?? '') : Array.isArray(v) ? '' : String(v));
/** El primer campo cuyo nombre encaja (sin acentos ni mayúsculas) y no está vacío. */
function pick(o, re) {
  for (const [k, v] of Object.entries(o ?? {})) if (re.test(fold(k)) && v != null && v !== '') return v;
  return null;
}
const idOf = (v) => { const s = clip(v && typeof v === 'object' ? v.id ?? v.uid ?? '' : v ?? '', 40); return s === '0' ? '' : s; };

/** Se pasó del tope de lecturas: lo que no se leyó se queda como estaba y se lee en la siguiente pasada. */
export class CapError extends Error {}
export class TeamLoadError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/* ---------- ajustes ---------- */

export function getLoadSettings(db) {
  let v = {};
  try { v = json(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SETTINGS_KEY)?.value, {}); } catch { /* sin tabla */ }
  return { ...DEFAULT_SETTINGS, ...v, fixed: { ...DEFAULT_SETTINGS.fixed, ...(v.fixed ?? {}) } };
}

const intIn = (v, lo, hi, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw new TeamLoadError(`${name} debe estar entre ${lo} y ${hi}`);
  return Math.round(n);
};

/** Guarda los ajustes (solo administradores, lo comprueba la API). Devuelve los ajustes completos. */
export function saveLoadSettings(db, body, { actor = 'system' } = {}) {
  const cur = getLoadSettings(db);
  const b = body && typeof body === 'object' ? body : {};
  const next = { ...cur };
  if ('mode' in b) {
    if (!['auto', 'fixed'].includes(b.mode)) throw new TeamLoadError('El modo de los umbrales es «auto» o «fixed»');
    next.mode = b.mode;
  }
  if ('fixed' in b) {
    const f = b.fixed ?? {};
    const t = { media: Number(f.media), alta: Number(f.alta), saturada: Number(f.saturada) };
    if (!Object.values(t).every((x) => Number.isFinite(x) && x > 0 && x <= 999)) throw new TeamLoadError('Los umbrales son puntos entre 0 y 999');
    if (!(t.media < t.alta && t.alta < t.saturada)) throw new TeamLoadError('Los umbrales van de menos a más: Media < Alta < Saturada');
    next.fixed = { media: round1(t.media), alta: round1(t.alta), saturada: round1(t.saturada) };
  }
  if ('reads_per_pass' in b) next.reads_per_pass = intIn(b.reads_per_pass, 3, 60, 'Las lecturas por pasada');
  if ('reads_per_day' in b) next.reads_per_day = intIn(b.reads_per_day, 10, 2000, 'Las lecturas al día');
  if ('every_min' in b) next.every_min = intIn(b.every_min, 5, 120, 'Cada cuántos minutos');
  if ('work_from' in b) next.work_from = intIn(b.work_from, 0, 23, 'La hora de empezar');
  if ('work_to' in b) next.work_to = intIn(b.work_to, 1, 24, 'La hora de acabar');
  if (next.work_from >= next.work_to) throw new TeamLoadError('El horario debe empezar antes de acabar');
  if ('work_days' in b) {
    const d = Array.isArray(b.work_days) ? [...new Set(b.work_days.map(Number).filter((x) => x >= 1 && x <= 7))].sort() : null;
    if (!d) throw new TeamLoadError('Los días van como lista del 1 (lunes) al 7 (domingo)');
    next.work_days = d;
  }
  delete next.priority_detail; // ajuste de una versión anterior (la prioridad ya viene en el listado)
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by')
    .run(SETTINGS_KEY, JSON.stringify(next), Date.now(), actor);
  return next;
}

export function inWorkHours(now, s = DEFAULT_SETTINGS) {
  const d = new Date(now);
  const wd = ((d.getDay() + 6) % 7) + 1;
  const h = d.getHours();
  return s.work_days.includes(wd) && h >= s.work_from && h < s.work_to;
}

/* ---------- leer lo que devuelve Gestión ---------- */

/** «Urgente», { nombre: 'HIGH' }… → urgente | alta | media | baja | '' (sin prioridad o desconocida). */
export function priorityOf(v) {
  const s = fold(str(v));
  if (!s || /sin prioridad|^none$|ningun|^n\/a$/.test(s)) return '';
  if (/urgent|critic|inmediat|muy alta|highest|emergenc/.test(s)) return 'urgente';
  if (/alta|^high|major|mayor/.test(s)) return 'alta';
  if (/media|medium|normal|moderad/.test(s)) return 'media';
  if (/baja|^low|minor|menor|lowest/.test(s)) return 'baja';
  return '';
}
const PRIO_KEYS = /^(prioridad|priority|prioridad_?nombre|priority_?name|urgencia|urgency)$/;
const SEV_KEYS = /^(gravedad|severidad|severity)$/;

/**
 * La prioridad de una incidencia de Gestión (valores de NinjaOne): prioridad URGENT, o gravedad CRITICAL o MAJOR → urgente;
 * si no, la prioridad (HIGH → alta, MEDIUM → media, LOW → baja, NONE → sin prioridad).
 */
export function ticketPriority(prio, sev) {
  if (/critic|major|mayor/.test(fold(str(sev)))) return 'urgente';
  return priorityOf(prio);
}

/** Qué es cada cosa de buscar_tickets, por su tipo_actuacion: 'project' (proyecto o tarea), 'horizon', 'ticket'; null si no lo dice. */
export function kindOf(tipo) {
  if (tipo == null || tipo === '') return null;
  const s = fold(str(tipo));
  if (/proyect|project/.test(s)) return 'project';
  if (/horizont|horizon|vela/.test(s)) return 'horizon';
  return 'ticket';
}

/** Personas que aparecen en un campo: texto («Ana, Bruno»), { id, nombre } o una lista de ellos. [{ name, id }]. */
export function peopleIn(v) {
  if (v == null || v === '') return [];
  if (Array.isArray(v)) return v.flatMap((x) => peopleIn(x)).slice(0, 30);
  if (typeof v === 'object') {
    const name = clip(v.nombre ?? v.name ?? v.nombre_completo ?? v.full_name ?? v.display_name ?? v.tecnico ?? '', 120);
    const id = idOf(v.id ?? v.tecnico_id ?? v.assignee_id ?? v.user_id ?? '');
    return name || id ? [{ name, id }] : [];
  }
  return String(v).split(/[,;\n]| y /).map((x) => clip(x, 120)).filter((x) => x && !NOBODY.test(fold(x))).map((name) => ({ name, id: '' }));
}

/**
 * Los estados abiertos, de lo que devuelve listar_estados ({ estados: [{ id: "1000", nombre, padre: null | 3000 }] }):
 * [{ id, name }]. Fuera los resueltos y cerrados, los de aprobación y lo que cuelga de ellos. Los hijos de un estado
 * abierto (3001 de 3000) se quedan: son estados aparte y hay que buscarlos aparte.
 */
export function parseStates(obj) {
  // Si separa incidencias y tareas, solo las de incidencias.
  let list = null;
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const k = Object.keys(obj).find((x) => /ticket|incidencia/.test(fold(x)));
    if (k) list = listIn(obj[k]);
  }
  list = (list && list.length ? list : listIn(obj)).filter((s) => s && typeof s === 'object');
  const all = list.map((s) => {
    const parent = pick(s, /^(padre|estado_?padre|parent|parent_?id|padre_?id|parent_?status|status_?padre)$/);
    return {
      id: Number(idOf(pick(s, /^(id|estado_?id|status_?id|codigo)$/))),
      name: clip(str(pick(s, /^(nombre|name|estado|status|label|display_?name)$/)), 60),
      parent: parent == null ? null : Number(idOf(parent)) || null,
      parentName: parent && typeof parent === 'object' ? fold(str(parent)) : '',
      kind: fold(str(pick(s, /^(tipo|ambito|entidad|aplica_?a|para|scope|type)$/))),
    };
  }).filter((s) => Number.isFinite(s.id) && s.id > 0);
  const byId = new Map(all.map((s) => [s.id, s]));
  const shut = (id, name) => CLOSED_IDS.has(id) || APPROVAL_IDS.has(id) || CLOSED_RE.test(name) || APPROVAL_RE.test(name);
  const closed = (s, depth = 0) => shut(s.id, fold(s.name)) || (s.parentName && shut(null, s.parentName))
    || (s.parent != null && (shut(s.parent, '') || (depth < 4 && byId.has(s.parent) && closed(byId.get(s.parent), depth + 1))));
  const taskOnly = (s) => /tarea|task/.test(s.kind) && !/ticket|incidencia/.test(s.kind);
  const seen = new Set();
  return all.filter((s) => !closed(s) && !taskOnly(s) && !seen.has(s.id) && seen.add(s.id)).map((s) => ({ id: s.id, name: s.name })).slice(0, MAX_STATES);
}

/**
 * Una línea de buscar_tickets. Forma real: { id, asunto, asignado_a: "Nombre" (sin id), estado: { id, nombre },
 * organizacion, prioridad: LOW|MEDIUM|HIGH|URGENT|NONE, gravedad: MINOR|MODERATE|MAJOR|CRITICAL|null,
 * tipo_actuacion ("Proyecto", "Horizonte"…), creado y actualizado (segundos desde 1970, con decimales) }.
 */
export function ticketOf(raw) {
  const t = normTicket(raw);
  const asg = pick(raw, /^(asignado_?a|asignado|tecnico|assignee|assigned_?to)$/);
  const assignee = NOBODY.test(fold(t.assignee)) ? '' : t.assignee;
  const aid = idOf(pick(raw, /^(asignado_?(a_?)?id|assignee_?id|tecnico_?id|assigned_?to_?id)$/)) || (asg && typeof asg === 'object' ? idOf(asg) : '');
  const prio = pick(raw, PRIO_KEYS);
  const sev = pick(raw, SEV_KEYS);
  const created = toolDate(pick(raw, /^(creado|created(_?at)?|fecha_?creacion|fecha_?alta|create_?time|fecha_?apertura)$/));
  const est = pick(raw, /^(estado|status|state)$/) ?? pick(raw, /^(estado_?nombre|status_?name)$/);
  return {
    ref: t.ref, title: t.title, client: t.client, status: clip(str(est), 40), status_id: t.status_id,
    closed: CLOSED_IDS.has(t.status_id) || APPROVAL_IDS.has(t.status_id) || CLOSED_RE.test(t.status),
    kind: kindOf(pick(raw, /^(tipo_?(de_?)?actuacion)$/)),
    assignee, assignee_id: aid, created: created ?? null,
    priority: ticketPriority(prio, sev), priority_listed: prio != null || sev != null, link: https(t.link),
  };
}

const NAME_RE = /^(nombre|titulo|title|name|proyecto|asunto|descripcion_?corta)$/;
const CLIENT_RE = /^(organizacion|organizacion_?nombre|cliente|organization|client|empresa)$/;
const LEAD_RE = /^(responsable|jefe_?(de_?)?proyecto|project_?manager|pm|propietario|owner|lider|gestor|asignado_?a|asignado|tecnico|comercial|duenyo|dueno)$/;
const MEMBERS_RE = /^(miembros|equipo|tecnicos|participantes|members|team|asignados|recursos|colaboradores|implicados|arquitecto|preventa)$/;

/**
 * Un proyecto de listar_proyectos. Forma real: { id, asunto, asignado_a (responsable), equipo: [nombres], estado { id, nombre },
 * organizacion, progreso, tareas_hechas, tareas_total, … }. sig: cuándo hay que volver a leer sus tareas con ver_proyecto
 * (si cambia su número de tareas; sin ese dato, si cambia cualquier cosa del listado).
 */
export function projectOf(raw) {
  const est = str(pick(raw, /^(estado|status|state|fase_?actual)$/));
  const prog = pick(raw, /^(progreso|avance|progress|porcentaje|completado)$/);
  const done = pick(raw, /^(tareas_?hechas|tareas_?completadas|tasks_?done)$/);
  const total = pick(raw, /^(tareas_?total(es)?|total_?tareas|tasks_?total)$/);
  const progress = done != null && total != null ? `${done}/${total}`
    : prog && typeof prog === 'object' ? (prog.hechas != null && prog.total != null ? `${prog.hechas}/${prog.total}` : str(prog)) : prog ?? '';
  return {
    id: idOf(pick(raw, /^(id|proyecto_?id|project_?id)$/)), name: clip(str(pick(raw, NAME_RE)), 160), client: clip(str(pick(raw, CLIENT_RE)), 120),
    status: clip(est, 40), closed: CLOSED_RE.test(fold(est)), progress: clip(progress, 20),
    lead: peopleIn(pick(raw, LEAD_RE)), members: peopleIn(pick(raw, MEMBERS_RE)), link: https(pick(raw, /^(url|enlace|link|web_?url)$/)),
    sig: hash(total != null ? `tareas:${total}` : JSON.stringify(raw)),
  };
}

const CHILD_RE = /^(tareas|subtareas|hijas|hijos|children|tasks|subtasks|arbol|arbol_?tareas|tree|nodos)$/;
const DONE_RE = /^(hecha|hecho|completada|completado|terminada|done|completed|cerrada|finalizada)$/;

/** Una tarea del árbol de ver_proyecto. */
export function taskOf(t) {
  const est = pick(t, /^(estado|status|state)$/);
  const sid = Number(est && typeof est === 'object' ? est.id : pick(t, /^(estado_?id|status_?id)$/));
  const done = pick(t, DONE_RE);
  const asg = pick(t, /^(asignado_?a|asignado|tecnico|responsable|assignee|assigned_?to)$/);
  const who = peopleIn(asg);
  const aid = idOf(pick(t, /^(asignado_?(a_?)?id|assignee_?id|tecnico_?id)$/));
  return {
    id: idOf(pick(t, /^(id|tarea_?id|task_?id)$/)), title: clip(str(pick(t, NAME_RE)), 160), status: clip(str(est), 40),
    closed: CLOSED_IDS.has(sid) || CLOSED_RE.test(fold(str(est))) || done === true || done === 1 || /^(si|true)$/.test(fold(str(done))),
    assignee: who[0]?.name ?? '', assignee_id: aid || who[0]?.id || '',
    due: toolDate(pick(t, /^(fecha_?fin|fecha_?limite|vencimiento|due(_?date)?|fecha_?(de_?)?entrega|end_?date|fecha_?(de_?)?cierre)$/)) ?? null,
  };
}

/** Todas las tareas de un proyecto (ver_proyecto), estén donde estén en el árbol (también dentro de fases). */
export function tasksOf(obj) {
  const out = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 10) return;
    if (Array.isArray(node)) { for (const x of node) walk(x, depth + 1); return; }
    for (const [k, v] of Object.entries(node)) {
      if (!v || typeof v !== 'object') continue;
      if (Array.isArray(v) && CHILD_RE.test(fold(k))) {
        for (const x of v) {
          if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
          const t = taskOf(x);
          if (t.id && t.title && !seen.has(t.id)) { seen.add(t.id); out.push(t); }
        }
      }
      walk(v, depth + 1);
    }
  };
  walk(obj, 0);
  return out;
}

const OWNER_RE = /^(asignado_?a|asignado|responsable|propietario|owner)$/;
const PART_RE = /^(comercial|arquitecto|preventa|participantes|miembros|equipo|colaboradores|implicados)$/;
/** Todos los valores no vacíos de los campos cuyo nombre encaja. */
function pickAll(o, re) {
  return Object.entries(o ?? {}).filter(([k, v]) => re.test(fold(k)) && v != null && v !== '').map(([, v]) => v);
}

/**
 * Una vela de listar_horizontes. Forma real: { id, asunto, etapa, asignado_a, comercial, arquitecto, avistador, organizacion, … }.
 * La lleva asignado_a; participan comercial y arquitecto. El avistador (quien la vio) no cuenta como carga.
 */
export function horizonOf(raw) {
  const stage = clip(str(pick(raw, /^(etapa|stage|estado|fase)$/)), 40);
  return {
    id: idOf(pick(raw, /^(id|horizonte_?id)$/)), name: clip(str(pick(raw, NAME_RE)), 160), client: clip(str(pick(raw, CLIENT_RE)), 120),
    stage, closed: TERMINAL_STAGE.test(fold(stage)), owner: peopleIn(pick(raw, OWNER_RE)), members: pickAll(raw, PART_RE).flatMap((v) => peopleIn(v)),
    link: https(pick(raw, /^(url|enlace|link|web_?url)$/)),
  };
}

/** Plantillas de enlace web de Gestión (Integraciones › enlaces): incidencia, proyecto, vela y tarea. */
export function linkTemplates(db) {
  const out = {};
  for (const c of listMcp(db).filter((x) => x.enabled && /gesti/i.test(`${x.name} ${mcpOf(x).slug ?? ''}`))) {
    for (const [k, tpl] of Object.entries(validWebLinks(mcpOf(c).web_links))) {
      const kind = /incid|ticket|tique/.test(k) ? 'ticket' : /proyect|project/.test(k) ? 'project' : /horizon|vela/.test(k) ? 'horizon' : /tarea|task/.test(k) ? 'task' : null;
      if (kind && !out[kind]) out[kind] = tpl;
    }
  }
  return out;
}
const linkOf = (tpls, kind, id, own) => own || (tpls[kind] && id ? tpls[kind].replace('{id}', encodeURIComponent(String(id))) : '');

/* ---------- quién es quién ---------- */

const words = (s) => fold(s).split(/[^a-z0-9]+/).filter(Boolean);
/**
 * Encuentra a la persona de Teamit de un técnico de Gestión: por su id de técnico, por su nombre exacto (el de Gestión o el
 * suyo) o, si no, si todas las palabras de un nombre de dos o más palabras están en el otro y solo encaja una persona.
 * Solo cuentan las personas enlazadas con Gestión (con id o nombre de técnico).
 */
export function makeResolver(people) {
  const linked = people.filter((p) => p.active !== false && (p.gestion_id || p.gestion_name));
  const byId = new Map(linked.filter((p) => p.gestion_id).map((p) => [String(p.gestion_id), p.id]));
  const names = linked.map((p) => ({ id: p.id, keys: [...new Set([p.gestion_name, p.name].filter(Boolean).map(fold))] }));
  const cache = new Map();
  return (name, id = '') => {
    if (id && byId.has(String(id))) return byId.get(String(id));
    const n = fold(name);
    if (!n) return null;
    if (cache.has(n)) return cache.get(n);
    let hit = names.filter((x) => x.keys.includes(n));
    if (hit.length !== 1) {
      const w = words(n);
      hit = names.filter((x) => x.keys.some((k) => {
        const kw = words(k);
        const [s, l] = w.length <= kw.length ? [w, new Set(kw)] : [kw, new Set(w)];
        return s.length >= 2 && s.every((x2) => l.has(x2));
      }));
    }
    const r = hit.length === 1 ? hit[0].id : null;
    cache.set(n, r);
    return r;
  };
}

/* ---------- la puntuación ---------- */

export function loadScore(c) {
  const t = WEIGHTS.ticket;
  const tickets = (c.by_priority?.urgente ?? 0) * t.urgente + (c.by_priority?.alta ?? 0) * t.alta + (c.by_priority?.media ?? 0) * t.media
    + (c.by_priority?.baja ?? 0) * t.baja + (c.by_priority?.[''] ?? 0) * t[''];
  return round1(tickets + (c.tasks ?? 0) * WEIGHTS.task + (c.horizons ?? 0) * WEIGHTS.horizon + (c.projects ?? 0) * WEIGHTS.project);
}

export function median(xs) {
  const s = xs.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Los umbrales (en puntos) a partir de los puntos del equipo, o los fijos de los ajustes. */
export function thresholdsFor(scores, settings = DEFAULT_SETTINGS) {
  const med = round1(median(scores));
  if (settings.mode === 'fixed') return { mode: 'fixed', median: med, ...settings.fixed };
  const m = Math.max(MIN_MEDIAN, med);
  return { mode: 'auto', median: med, media: round1(FACTORS.media * m), alta: round1(FACTORS.alta * m), saturada: round1(FACTORS.saturada * m) };
}

export const levelOf = (score, th) => (score >= th.saturada ? 'saturada' : score >= th.alta ? 'alta' : score >= th.media ? 'media' : 'baja');

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/** «Alta: 9 incidencias (3 urgentes), 4 tareas, 2 velas, 3 proyectos». */
export function whyText(level, c) {
  const parts = [];
  if (c.tickets) parts.push(plural(c.tickets, 'incidencia', 'incidencias') + (c.urgent ? ` (${plural(c.urgent, 'urgente', 'urgentes')})` : ''));
  if (c.tasks) parts.push(plural(c.tasks, 'tarea', 'tareas'));
  if (c.horizons) parts.push(plural(c.horizons, 'vela', 'velas'));
  if (c.projects) parts.push(plural(c.projects, 'proyecto', 'proyectos'));
  return `${LEVEL_LABEL[level]}: ${parts.length ? parts.join(', ') : 'nada abierto'}`;
}

const PRIO_ORDER = { urgente: 0, alta: 1, media: 2, '': 3, baja: 4 };

/**
 * La carga de cada persona a partir de lo leído (sin llamar a nada): se recalcula en cada consulta, así que enlazar a una
 * persona o cambiar los umbrales se ve al momento. sources: { tickets, projects, horizons } (con sus items); tasks: Map
 * proyecto → { tasks } de ver_proyecto (de qué proyecto es cada tarea; y las tareas mismas si buscar_tickets no dice el tipo).
 */
export function computeLoad({ people, sources = {}, tasks = new Map(), settings = DEFAULT_SETTINGS, links = {}, now = Date.now() }) {
  const resolve = makeResolver(people);
  const active = people.filter((p) => p.active !== false);
  const per = new Map(active.map((p) => [p.id, {
    tickets: [], projects: new Map(), tasks: [], horizons: new Map(), by_priority: { urgente: 0, alta: 0, media: 0, baja: 0, '': 0 }, by_state: new Map(),
  }]));
  const unmatched = new Map();
  const today = startOf(now);
  const totals = { tickets_open: 0, urgent: 0, high: 0, unassigned: 0, new_today: 0, created_known: 0, priority_known: 0, projects_active: 0, tasks_open: 0, horizons_open: 0 };
  const states = new Map();
  // buscar_tickets trae también proyectos, tareas de proyecto y velas (tipo_actuacion). Si lo dice, las tareas salen de ahí.
  const items = sources.tickets?.items ?? [];
  const typed = items.some((t) => t.kind != null);
  const projectItems = sources.projects?.items ?? null;
  const projectIds = new Set((projectItems ?? []).map((p) => String(p.id)));
  const taskTickets = [];

  for (const t of items) {
    if (t.closed) continue;
    if (t.kind === 'horizon') continue; // las velas se cuentan con listar_horizontes
    if (t.kind === 'project') {
      // Un proyecto (está en listar_proyectos) o una tarea de proyecto. Sin el listado de proyectos no se distinguen.
      if (projectItems && !projectIds.has(String(t.ref))) taskTickets.push(t);
      continue;
    }
    const prio = t.priority || '';
    totals.tickets_open += 1;
    if (t.priority_listed || prio) totals.priority_known += 1;
    if (prio === 'urgente') totals.urgent += 1;
    if (prio === 'alta') totals.high += 1;
    if (t.created != null) { totals.created_known += 1; if (t.created >= today) totals.new_today += 1; }
    const st = t.status || 'Sin estado';
    states.set(st, (states.get(st) ?? 0) + 1);
    if (!t.assignee && !t.assignee_id) { totals.unassigned += 1; continue; }
    const pid = resolve(t.assignee, t.assignee_id);
    const box = pid && per.get(pid);
    if (!box) { const k = t.assignee || `Técnico ${t.assignee_id}`; unmatched.set(k, (unmatched.get(k) ?? 0) + 1); continue; }
    box.tickets.push({ ref: t.ref, title: t.title, client: t.client, status: t.status, priority: prio, created: t.created, link: linkOf(links, 'ticket', t.ref, t.link) });
    box.by_priority[prio] += 1;
    box.by_state.set(st, (box.by_state.get(st) ?? 0) + 1);
  }

  let projectsRead = 0;
  const join = (pid, proj, role) => {
    const box = pid && per.get(pid);
    if (!box) return null;
    const cur = box.projects.get(proj.id);
    if (!cur || (role === 'responsable' && cur.role !== 'responsable')) box.projects.set(proj.id, { ...proj, role, tasks_open: cur?.tasks_open ?? 0 });
    return box;
  };
  const addTask = (t, proj, due) => {
    totals.tasks_open += 1;
    if (!t.assignee && !t.assignee_id) return;
    const pid = resolve(t.assignee, t.assignee_id);
    const box = pid && per.get(pid);
    if (!box) return;
    box.tasks.push({ id: t.id, title: t.title, project_id: proj?.id ?? '', project: proj?.name ?? '', client: t.client || proj?.client || '', status: t.status, due: due ?? null,
      link: linkOf(links, 'task', t.id, '') || proj?.link || '' });
    if (proj) { join(pid, proj, 'miembro'); box.projects.get(proj.id).tasks_open += 1; }
  };
  const taskProject = new Map(); // tarea → { proj, due } (de ver_proyecto)
  for (const p of projectItems ?? []) {
    if (p.closed) continue;
    totals.projects_active += 1;
    const proj = { id: p.id, name: p.name, client: p.client, status: p.status, progress: p.progress, link: linkOf(links, 'project', p.id, p.link) };
    for (const x of p.lead) join(resolve(x.name, x.id), proj, 'responsable');
    for (const x of p.members) join(resolve(x.name, x.id), proj, 'miembro');
    const list = tasks.get(String(p.id));
    if (!list) continue;
    projectsRead += 1;
    for (const x of list.lead ?? []) join(resolve(x.name, x.id), proj, 'responsable');
    for (const t of list.tasks ?? []) {
      if (typed) { taskProject.set(String(t.id), { proj, due: t.due }); continue; }
      // buscar_tickets no dice el tipo: las tareas salen de ver_proyecto (lo último leído de cada proyecto).
      if (!t.closed) addTask(t, proj, t.due);
    }
  }
  // Las tareas abiertas de buscar_tickets (estado y técnico al día); su proyecto, de ver_proyecto si ya se leyó.
  for (const t of taskTickets) {
    const m = taskProject.get(String(t.ref));
    addTask({ id: t.ref, title: t.title, client: t.client, status: t.status, assignee: t.assignee, assignee_id: t.assignee_id }, m?.proj ?? null, m?.due);
  }

  for (const v of sources.horizons?.items ?? []) {
    if (v.closed) continue;
    totals.horizons_open += 1;
    const hz = { id: v.id, name: v.name, client: v.client, stage: v.stage, link: linkOf(links, 'horizon', v.id, v.link) };
    for (const [list, role] of [[v.owner, 'responsable'], [v.members, 'participa']]) {
      for (const x of list) {
        const box = per.get(resolve(x.name, x.id));
        if (box && !box.horizons.has(v.id)) box.horizons.set(v.id, { ...hz, role });
      }
    }
  }

  const linked = (p) => !!(p.gestion_id || p.gestion_name);
  const rows = active.map((p) => {
    const b = per.get(p.id);
    const counts = {
      tickets: b.tickets.length, urgent: b.by_priority.urgente, high: b.by_priority.alta, projects: b.projects.size, tasks: b.tasks.length, horizons: b.horizons.size,
      by_priority: b.by_priority,
    };
    return { p, b, counts, score: linked(p) ? loadScore(counts) : null };
  });
  const th = thresholdsFor(rows.filter((r) => r.score != null).map((r) => r.score), settings);
  const lists = {};
  const out = rows.map(({ p, b, counts, score }) => {
    const level = score == null ? null : levelOf(score, th);
    lists[p.id] = {
      tickets: b.tickets.sort((x, y) => PRIO_ORDER[x.priority] - PRIO_ORDER[y.priority] || (x.created ?? 0) - (y.created ?? 0)).slice(0, 200),
      projects: [...b.projects.values()].sort((x, y) => (x.role === 'responsable' ? 0 : 1) - (y.role === 'responsable' ? 0 : 1) || y.tasks_open - x.tasks_open || x.name.localeCompare(y.name, 'es')),
      tasks: b.tasks.sort((x, y) => (x.due ?? Infinity) - (y.due ?? Infinity)).slice(0, 200),
      horizons: [...b.horizons.values()],
    };
    return {
      person_id: p.id, name: p.name, role: p.role ?? '', linked: linked(p), level, level_label: level ? LEVEL_LABEL[level] : null, score,
      why: level ? whyText(level, counts) : 'Sin vincular a Gestión',
      counts: { tickets: counts.tickets, urgent: counts.urgent, high: counts.high, projects: counts.projects, tasks: counts.tasks, horizons: counts.horizons },
      by_priority: { ...counts.by_priority }, by_state: [...b.by_state.entries()].sort((x, y) => y[1] - x[1]).map(([name, count]) => ({ name, count })),
    };
  });
  return {
    totals: {
      ...totals,
      // Sin la prioridad de ninguna incidencia no se puede decir cuántas son urgentes: null, no 0.
      urgent: totals.priority_known ? totals.urgent : null, high: totals.priority_known ? totals.high : null,
      new_today: totals.created_known ? totals.new_today : null,
    },
    by_state: [...states.entries()].sort((x, y) => y[1] - x[1]).map(([name, count]) => ({ name, count })),
    levels: { ...th, weights: WEIGHTS, factors: th.mode === 'auto' ? FACTORS : null, min_median: MIN_MEDIAN },
    people: out.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.name.localeCompare(b.name, 'es')),
    unmatched: [...unmatched.entries()].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([name, tickets]) => ({ name, tickets })),
    coverage: { projects_read: projectsRead, projects_total: totals.projects_active },
    lists,
  };
}

/* ---------- la pasada ---------- */

function stateRow(db) {
  return db.prepare('SELECT * FROM team_load_state WHERE id = 1').get()
    ?? { id: 1, data: '{}', status: '', note: '', refreshed_at: null, attempted_at: null, read_day: '', day_reads: 0, last_reads: 0, states: '[]', states_at: null };
}
function saveState(db, s) {
  db.prepare(`INSERT INTO team_load_state (id, data, status, note, refreshed_at, attempted_at, read_day, day_reads, last_reads, states, states_at)
              VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (id) DO UPDATE SET data = excluded.data, status = excluded.status, note = excluded.note, refreshed_at = excluded.refreshed_at,
                attempted_at = excluded.attempted_at, read_day = excluded.read_day, day_reads = excluded.day_reads, last_reads = excluded.last_reads,
                states = excluded.states, states_at = excluded.states_at`)
    .run(s.data, s.status, clip(s.note, 600), s.refreshed_at ?? null, s.attempted_at ?? null, s.read_day ?? '', s.day_reads ?? 0, s.last_reads ?? 0, s.states ?? '[]', s.states_at ?? null);
}

/** Las lecturas de una pasada, con su tope. Cada una con la herramienta de Gestión BandIT (nunca otro conector). */
function reader(db, caller, cap) {
  let reads = 0;
  return {
    get reads() { return reads; },
    left: () => Math.max(0, cap - reads),
    has: (tool) => !!gestionTarget(db, tool).target,
    async read(tool, args) {
      const { target, missing } = gestionTarget(db, tool);
      if (!target) throw Object.assign(new Error(missing.reason), { missing });
      if (reads >= cap) throw new CapError(tool);
      reads += 1;
      const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.connector_id);
      const r = await caller({ connector, tool, args, read: READ, purpose: PURPOSE });
      if (!r?.ok) throw new Error(`Gestión no ha respondido bien a «${tool}»: ${clip(r?.output, 160) || 'sin respuesta'}`);
      // Una respuesta recortada o ilegible no es «cero»: mejor fallar (y quedarse con lo anterior) que contar de menos.
      const out = String(r.output ?? '');
      if (/\[\.\.\.recortado/.test(out)) throw new Error(`La respuesta de Gestión a «${tool}» llegó recortada`);
      const data = jsonOf(out);
      if (data == null && out.trim()) throw new Error(`No se ha entendido la respuesta de Gestión a «${tool}»: ${clip(out, 120)}`);
      return data;
    },
  };
}

/** Todas las incidencias abiertas: una búsqueda por estado abierto (con páginas de 500). */
async function readTickets(io, states) {
  const byRef = new Map();
  let partial = false, note = '';
  const take = (list, fallbackStatus = '') => {
    for (const raw of list) {
      const t = ticketOf(raw);
      if (!t.ref || t.closed) continue;
      byRef.set(t.ref, t.status ? t : { ...t, status: fallbackStatus });
    }
  };
  if (states.length) {
    for (const s of states) {
      for (let page = 0; page < MAX_PAGES; page++) {
        const list = listIn(await io.read('buscar_tickets', page ? { estado: String(s.id), limite: PAGE, desde: page * PAGE } : { estado: String(s.id), limite: PAGE }));
        take(list, s.name);
        if (list.length < PAGE) break;
        if (page === MAX_PAGES - 1) { partial = true; note = `En «${s.name}» hay más de ${PAGE * MAX_PAGES} incidencias: solo se cuentan las primeras.`; }
      }
    }
  } else {
    take(listIn(await io.read('buscar_tickets', { limite: PAGE })));
    partial = true;
    note = 'Gestión no ha dado sus estados (listar_estados): solo se miran las 500 incidencias más recientes.';
  }
  return { items: [...byRef.values()], partial, note };
}

const inFlight = new WeakMap(); // db → la pasada en marcha

/**
 * Una pasada: lee Gestión para todo el equipo (con los topes) y guarda lo leído. Nunca escribe en Gestión.
 * deps: { caller } (el llamador de conectores; en las pruebas, uno de mentira). Devuelve un resumen de la pasada.
 */
export async function runPass(db, { caller, now = Date.now(), force = false } = {}) {
  const settings = getLoadSettings(db);
  const st = stateRow(db);
  const today = dayKey(now);
  const dayReads = st.read_day === today ? Number(st.day_reads) || 0 : 0;
  const base = { ...st, read_day: today, day_reads: dayReads, attempted_at: now };
  if (!gestionTarget(db, 'buscar_tickets').target) {
    saveState(db, { ...base, status: 'unavailable', note: gestionTarget(db, 'buscar_tickets').missing.reason, last_reads: 0 });
    return { status: 'unavailable', reads: 0 };
  }
  const room = Math.max(0, settings.reads_per_day - dayReads);
  if (room <= 0) {
    saveState(db, { ...base, status: 'budget', note: `Tope diario de lecturas de Gestión alcanzado (${settings.reads_per_day}). Se sigue mañana con lo último leído.`, last_reads: 0 });
    return { status: 'budget', reads: 0 };
  }
  const io = reader(db, caller, Math.min(settings.reads_per_pass, room));
  const prev = json(st.data, {});
  const src = { tickets: prev.tickets ?? null, projects: prev.projects ?? null, horizons: prev.horizons ?? null };
  const notes = [];
  let capped = false, errors = 0, fresh = 0;
  const fail = (what, e) => {
    if (e instanceof CapError) { capped = true; return; }
    errors += 1;
    notes.push(`${what}: ${clip(e.message, 160)}`);
  };

  // 1. Estados abiertos (cada 24 h).
  let states = json(st.states, []);
  let statesAt = st.states_at ?? null;
  if ((!states.length || !statesAt || now - statesAt > STATES_TTL_MS) && io.has('listar_estados')) {
    try {
      const s = parseStates(await io.read('listar_estados', {}));
      if (s.length) { states = s; statesAt = now; } else notes.push('listar_estados no devolvió estados abiertos');
    } catch (e) { fail('Estados', e); }
  }

  // 2. Incidencias abiertas (solo si caben todas las búsquedas: a medias no sirven y se queda lo anterior).
  const need = Math.max(1, states.length);
  if (!capped && io.left() >= need) {
    try {
      const r = await readTickets(io, states);
      src.tickets = { items: r.items, at: now, error: '', partial: r.partial, note: r.note };
      if (r.note) notes.push(r.note);
      fresh += 1;
    } catch (e) { fail('Incidencias', e); if (!(e instanceof CapError) && src.tickets) src.tickets = { ...src.tickets, error: clip(e.message, 200) }; }
  } else capped = true;

  // 3. Proyectos activos (el listado, cada 30 min o al forzar).
  const stale = (sec) => force || !sec || sec.error || !sec.at || now - sec.at >= LISTS_MAX_AGE_MS;
  if (!capped && io.has('listar_proyectos') && stale(src.projects)) {
    try {
      const items = listIn(await io.read('listar_proyectos', {})).map(projectOf).filter((p) => p.id && !p.closed);
      src.projects = { items, at: now, error: '' };
      fresh += 1;
    } catch (e) { fail('Proyectos', e); if (!(e instanceof CapError) && src.projects) src.projects = { ...src.projects, error: clip(e.message, 200) }; }
  }

  // 4. Velas abiertas (igual).
  if (!capped && io.has('listar_horizontes') && stale(src.horizons)) {
    try {
      const items = listIn(await io.read('listar_horizontes', {})).map(horizonOf).filter((v) => v.id && !v.closed);
      src.horizons = { items, at: now, error: '' };
      fresh += 1;
    } catch (e) { fail('Velas', e); if (!(e instanceof CapError) && src.horizons) src.horizons = { ...src.horizons, error: clip(e.message, 200) }; }
  }

  // 5. De qué proyecto es cada tarea (ver_proyecto): los no leídos, los que cambian su número de tareas o a las 24 h.
  //    Como mucho PROJECTS_PER_PASS; los demás, con lo último leído.
  let projectsRead = 0;
  if (src.projects?.items && io.has('ver_proyecto')) {
    const ids = new Set(src.projects.items.map((p) => String(p.id)));
    // Lo de los proyectos que ya no están activos se olvida.
    for (const r of db.prepare('SELECT project_id FROM team_load_projects').all()) if (!ids.has(r.project_id)) db.prepare('DELETE FROM team_load_projects WHERE project_id = ?').run(r.project_id);
    const cache = new Map(db.prepare('SELECT project_id, sig, read_at FROM team_load_projects').all().map((r) => [r.project_id, r]));
    const due = src.projects.items.filter((p) => { const c = cache.get(String(p.id)); return !c || c.sig !== p.sig || now - c.read_at > PROJECT_MAX_AGE_MS; })
      .sort((a, b) => (cache.get(String(a.id))?.read_at ?? 0) - (cache.get(String(b.id))?.read_at ?? 0));
    for (const p of due.slice(0, PROJECTS_PER_PASS)) {
      if (capped || io.left() < 1) { capped = true; break; }
      try {
        const obj = await io.read('ver_proyecto', { id: Number(p.id) });
        const root = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj.proyecto ?? obj.project ?? obj : obj;
        const data = { tasks: tasksOf(root), lead: root && typeof root === 'object' && !Array.isArray(root) ? peopleIn(pick(root, LEAD_RE)) : [] };
        db.prepare(`INSERT INTO team_load_projects (project_id, sig, data, read_at) VALUES (?, ?, ?, ?)
                    ON CONFLICT (project_id) DO UPDATE SET sig = excluded.sig, data = excluded.data, read_at = excluded.read_at`).run(String(p.id), p.sig, JSON.stringify(data), now);
        projectsRead += 1;
      } catch (e) { fail(`Proyecto ${p.id}`, e); }
    }
    if (due.length > projectsRead && !notes.some((n) => /proyectos por leer/.test(n))) notes.push(`${due.length - projectsRead} proyectos por leer en las próximas pasadas`);
  }

  if (capped) notes.push('Tope de lecturas de esta pasada: lo que falta se lee en la siguiente.');
  const status = fresh === 0 && errors ? 'error' : errors || capped || src.tickets?.partial ? 'partial' : 'ok';
  saveState(db, {
    ...base, data: JSON.stringify(src), status, note: notes.join(' · '),
    refreshed_at: fresh ? now : st.refreshed_at ?? null, day_reads: dayReads + io.reads, last_reads: io.reads,
    states: JSON.stringify(states), states_at: statesAt,
  });
  return { status, reads: io.reads, projects_read: projectsRead, notes };
}

const callerOf = (db, deps) => deps.caller ?? connectorCaller({ db, vault: deps.vault ?? null, runtime: deps.runtime ?? null, env: deps.env ?? process.env });

/** Lanza una pasada si no hay otra en marcha. Devuelve la promesa (la que ya estaba, si había una). */
export function refreshTeamLoad(db, deps = {}, { now = Date.now(), force = false } = {}) {
  const running = inFlight.get(db);
  if (running) return running;
  const p = runPass(db, { caller: callerOf(db, deps), now, force }).catch((e) => {
    const st = stateRow(db);
    saveState(db, { ...st, status: 'error', note: clip(e.message, 300), attempted_at: now });
    return { status: 'error', reads: 0, error: e.message };
  }).finally(() => inFlight.delete(db));
  inFlight.set(db, p);
  return p;
}

export const teamLoadRunning = (db) => inFlight.has(db);
/** Para las pruebas: espera a que acabe la pasada en marcha (si hay). */
export const teamLoadIdle = (db) => inFlight.get(db) ?? Promise.resolve(null);

/** Al abrir Personas u Hoy: si lo último tiene más de 5 minutos, se rehace en segundo plano. Devuelve true si la lanzó. */
export function ensureFresh(db, deps = {}, { now = Date.now(), maxAgeMs = OPEN_STALE_MS } = {}) {
  if (inFlight.has(db)) return false;
  const st = stateRow(db);
  const last = Math.max(st.refreshed_at ?? 0, st.attempted_at ?? 0);
  if (last && now - last < maxAgeMs) return false;
  if (!gestionTarget(db, 'buscar_tickets').target) return false;
  refreshTeamLoad(db, deps, { now });
  return true;
}

/** «Actualizar»: una pasada ya (como mucho una por minuto, y con los topes de siempre). */
export function requestRefresh(db, deps = {}, { now = Date.now() } = {}) {
  if (inFlight.has(db)) return { started: false, running: true, note: 'Ya se está leyendo Gestión' };
  const st = stateRow(db);
  if (st.attempted_at && now - st.attempted_at < FORCE_MIN_MS) return { started: false, running: false, note: 'Se acaba de leer hace menos de un minuto' };
  if (!gestionTarget(db, 'buscar_tickets').target) throw new TeamLoadError(gestionTarget(db, 'buscar_tickets').missing.reason, 409);
  refreshTeamLoad(db, deps, { now, force: true });
  return { started: true, running: true };
}

/** Cada minuto se mira si toca: en horario de trabajo, cada `every_min` minutos y solo con Gestión conectada. */
export async function teamLoadTick(db, deps = {}, { now = Date.now() } = {}) {
  const s = getLoadSettings(db);
  if (!inWorkHours(now, s) || inFlight.has(db)) return false;
  const st = stateRow(db);
  if (st.attempted_at && now - st.attempted_at < s.every_min * 60_000) return false;
  if (!gestionTarget(db, 'buscar_tickets').target) return false;
  await refreshTeamLoad(db, deps, { now });
  return true;
}

export function startTeamLoad(db, deps = {}, { tickMs = 60_000 } = {}) {
  let busy = false;
  const timer = setInterval(async () => {
    // Sesión de Claude caducada: en pausa, sin intentarlo ni dejar errores (se reanuda solo al volver a conectar).
    if (busy || aiPaused()) return;
    busy = true;
    try { await teamLoadTick(db, deps); } catch { /* el planificador no se para */ } finally { busy = false; }
  }, tickMs);
  timer.unref();
  return () => clearInterval(timer);
}

/* ---------- lo que se enseña ---------- */

function view(db, { now = Date.now() } = {}) {
  const st = stateRow(db);
  const settings = getLoadSettings(db);
  const src = json(st.data, {});
  const tasks = new Map(db.prepare('SELECT project_id, data FROM team_load_projects').all().map((r) => [r.project_id, json(r.data, {})]));
  const people = listPeople(db);
  const load = computeLoad({ people, sources: src, tasks, settings, links: linkTemplates(db), now });
  return { st, settings, src, load };
}

const section = (s) => (s ? { at: s.at ?? null, error: s.error ?? '', partial: !!s.partial, count: (s.items ?? []).length } : null);

/** El resumen para Personas y Hoy (sin las listas de cada persona). Cualquiera con sesión. */
export function getTeamLoad(db, { now = Date.now() } = {}) {
  const { st, settings, src, load } = view(db, { now });
  const missing = gestionTarget(db, 'buscar_tickets').missing;
  const day = st.read_day === dayKey(now) ? st.day_reads : 0;
  return {
    status: st.refreshed_at || st.attempted_at ? st.status || 'ok' : missing ? 'unavailable' : 'never',
    note: st.note || (missing && !st.refreshed_at ? missing.reason : ''),
    available: !missing, missing: missing ?? null,
    refreshed_at: st.refreshed_at ?? null, attempted_at: st.attempted_at ?? null,
    age_min: st.refreshed_at ? Math.max(0, Math.floor((now - st.refreshed_at) / 60_000)) : null,
    refreshing: inFlight.has(db),
    reads: { last_pass: st.last_reads ?? 0, today: day, per_pass: settings.reads_per_pass, per_day: settings.reads_per_day },
    totals: load.totals, by_state: load.by_state.slice(0, 8), levels: load.levels, people: load.people, unmatched: load.unmatched,
    sources: { tickets: section(src.tickets), projects: section(src.projects), horizons: section(src.horizons), tasks: load.coverage },
  };
}

/**
 * El detalle de una persona: sus incidencias (número, asunto, cliente, estado, prioridad, enlace), proyectos, tareas y
 * velas. Mismos permisos que su ficha en Personas: cualquiera con sesión; las inactivas, solo administradores.
 */
export function personLoad(db, personId, { admin = false, now = Date.now() } = {}) {
  const p = db.prepare('SELECT id, name, active FROM team_people WHERE id = ?').get(String(personId ?? ''));
  if (!p || (!p.active && !admin)) throw new TeamLoadError('Persona no encontrada', 404);
  const { st, load } = view(db, { now });
  const row = load.people.find((x) => x.person_id === p.id) ?? { person_id: p.id, name: p.name, linked: false, level: null, level_label: null, score: null, why: 'Inactiva', counts: { tickets: 0, urgent: 0, high: 0, projects: 0, tasks: 0, horizons: 0 }, by_priority: {}, by_state: [] };
  return { ...row, refreshed_at: st.refreshed_at ?? null, ...(load.lists[p.id] ?? { tickets: [], projects: [], tasks: [], horizons: [] }) };
}

export const _test = { stateRow, DAY };
