import { logEvent } from './events.js';
import { recordSignal } from './userlearn.js';
import {
  DAY_MS, GAP_MS, PERSONAL, TimeError, assignBlocks, dayOf, dayRange, describe, fmtMinutes, gestionTarget, groupKey, impute,
  matchContext, roundMinutes, ticketFromTitle, topicOf,
} from './timetrack.js';

/*
 * «Ahora»: lo que Teamit cree que estás haciendo en este momento, para confirmarlo o corregirlo con un clic, y desde ahí
 * proponer actualizar la incidencia o crear una. Todo es de la persona de la sesión: no hay forma de ver ni tocar lo de otra.
 * Nada se escribe en Gestión sin que la persona lo revise y pulse el botón (su clic es la aprobación).
 */

export const NOW_WINDOW_MS = 5 * 60_000; // si el último bloque acabó hace más, no hay «ahora» (pausa, equipo apagado…)
const RUN_SKIP_MS = 60_000; // un vistazo corto a otra ventana (el correo, el chat) no corta lo que estás haciendo
const ASK_AFTER_MIN = 2; // una suposición nueva sin confirmar durante este rato: la tira enseña un «?» discreto

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const REF_RE = /^\d{1,10}$/;
const runKey = (b) => (b.ticket_ref || b.client || b.label ? groupKey(b) : `f:${b.family}`);
const dur = (b) => Math.max(0, b.ended_at - b.started_at);

/** El tramo de trabajo que acaba en el último bloque: los bloques seguidos que van a lo mismo. */
function currentRun(blocks) {
  const cur = blocks.at(-1);
  const key = runKey(cur);
  const run = [cur];
  let edge = cur.started_at;
  let skipped = 0;
  for (let i = blocks.length - 2; i >= 0; i -= 1) {
    const b = blocks[i];
    if (b.entry_id) break;
    if (runKey(b) === key) {
      if (edge - b.ended_at > GAP_MS + skipped) break;
      run.unshift(b);
      edge = b.started_at;
      skipped = 0;
      continue;
    }
    if (dur(b) <= RUN_SKIP_MS && skipped + dur(b) <= RUN_SKIP_MS) { skipped += dur(b); continue; }
    break;
  }
  return run;
}

/**
 * Los tickets más probables para lo que estás haciendo (3–5): los de hoy (más tiempo y más reciente, primero), los números
 * vistos hoy en títulos, los que has imputado estos días, los que has enseñado a Teamit y los de tus avisos.
 */
export function rankAlternatives(db, user, { now = Date.now(), blocks = null, exclude = '', limit = 5 } = {}) {
  const [dayStart] = dayRange(dayOf(now));
  const today = blocks ?? db.prepare('SELECT * FROM time_blocks WHERE user_id = ? AND ended_at >= ? ORDER BY started_at').all(user.id, dayStart);
  const cand = new Map();
  const add = (ref, title, client, score, why) => {
    if (!REF_RE.test(String(ref ?? '')) || ref === exclude) return;
    const c = cand.get(ref) ?? { ticket_ref: ref, ticket_title: '', client: '', score: 0, why: {}, };
    if (!c.ticket_title && title) c.ticket_title = clip(title, 200);
    if (!c.client && client) c.client = clip(client, 80);
    c.score += score;
    c.why[why] = (c.why[why] ?? 0) + score;
    cand.set(ref, c);
  };
  const perRef = new Map();
  for (const b of today) {
    if (b.started_at < dayStart) continue;
    if (b.ticket_ref) perRef.set(b.ticket_ref, { b, ms: (perRef.get(b.ticket_ref)?.ms ?? 0) + dur(b), last: Math.max(perRef.get(b.ticket_ref)?.last ?? 0, b.ended_at) });
    const seen = ticketFromTitle(b.title);
    if (seen && seen !== b.ticket_ref) add(seen, topicOf(b.title), '', 15, 'visto');
  }
  for (const [ref, { b, ms, last }] of perRef) add(ref, b.ticket_title, b.client, Math.min(120, ms / 60_000) + (now - last < 60 * 60_000 ? 40 : 10), 'hoy');
  const recent = db.prepare("SELECT ticket_ref, ticket_title, client FROM time_entries WHERE user_id = ? AND ticket_ref != '' AND created_at > ? ORDER BY created_at DESC LIMIT 200")
    .all(user.id, now - 14 * DAY_MS);
  const per = new Map();
  for (const e of recent) {
    const n = per.get(e.ticket_ref) ?? 0;
    if (n < 3) add(e.ticket_ref, e.ticket_title, e.client, 10, 'reciente');
    per.set(e.ticket_ref, n + 1);
  }
  for (const r of db.prepare("SELECT ticket_ref, ticket_title, client, hits FROM time_rules WHERE user_id = ? AND ticket_ref != '' ORDER BY updated_at DESC LIMIT 50").all(user.id)) {
    add(r.ticket_ref, r.ticket_title, r.client, Math.min(10, (r.hits ?? 0) + 1) * 2, 'aprendido');
  }
  try { for (const t of matchContext(db, user, now).tickets.values()) add(t.ref, t.title, t.client, 5, 'teamit'); } catch { /* sin contexto */ }
  const WHY = { hoy: 'Hoy', visto: 'Visto hoy', reciente: 'Reciente', aprendido: 'Lo usas', teamit: 'Tus avisos' };
  return [...cand.values()].sort((a, b) => b.score - a.score || Number(b.ticket_ref) - Number(a.ticket_ref)).slice(0, limit)
    .map((c) => ({ ticket_ref: c.ticket_ref, ticket_title: c.ticket_title, client: c.client, why: WHY[Object.entries(c.why).sort((x, y) => y[1] - x[1])[0][0]] }));
}

/** Busca entre los tickets que Teamit conoce (de hoy, recientes, aprendidos, de tus avisos). Un número escrito vale tal cual. */
export function searchTickets(db, user, q, { now = Date.now() } = {}) {
  const query = fold(clip(q, 80)).replace(/^#/, '');
  const all = rankAlternatives(db, user, { now, limit: 500 });
  const hits = query ? all.filter((t) => t.ticket_ref.includes(query) || fold(t.ticket_title).includes(query) || fold(t.client).includes(query)) : all;
  const out = hits.slice(0, 10);
  if (REF_RE.test(query) && query.length >= 3 && !out.some((t) => t.ticket_ref === query)) out.unshift({ ticket_ref: query, ticket_title: '', client: '', why: 'Escrito por ti' });
  return out;
}

const guessText = (b) => (b.label === PERSONAL ? 'Nada / personal'
  : b.ticket_ref ? `#${b.ticket_ref}${b.client ? ` · ${b.client}` : b.ticket_title ? ` · ${b.ticket_title}` : ''}`
    : b.client || b.label || '');

/** Lo que estás haciendo ahora, si Teamit lo sabe; qué otras cosas podrían ser; y qué se puede hacer con la incidencia. */
export function nowView(db, user, { now = Date.now() } = {}) {
  const blocks = db.prepare('SELECT * FROM time_blocks WHERE user_id = ? AND ended_at >= ? ORDER BY started_at').all(user.id, now - 12 * 60 * 60_000);
  const cur = blocks.at(-1);
  if (!cur || now - cur.ended_at > NOW_WINDOW_MS || cur.entry_id) {
    return { now, current: null, alternatives: rankAlternatives(db, user, { now }), suggestion: null };
  }
  const run = currentRun(blocks);
  const measured = run.reduce((a, b) => a + dur(b), 0) / 60_000;
  const extra = run.reduce((a, b) => a + (Number(b.extra_min) || 0), 0);
  const confirmed = cur.match_source === 'user';
  const personal = cur.label === PERSONAL;
  const known = !!(cur.ticket_ref || cur.client || cur.label);
  const current = {
    block_id: cur.id, block_ids: run.map((b) => b.id), app: cur.app, title: cur.title,
    started_at: run[0].started_at, ended_at: cur.ended_at, day: dayOf(run[0].started_at),
    measured_min: Math.round(measured), extra_min: Math.round(extra), minutes: Math.max(0, Math.round(measured + extra)),
    guess: known ? { ticket_ref: cur.ticket_ref, ticket_title: cur.ticket_title, client: cur.client, label: cur.label, match_source: cur.match_source } : null,
    text: guessText(cur), confirmed, personal,
    // Una suposición sin confirmar (o nada) que ya dura un rato: la tira lo enseña con un «?», sin más.
    ask: !confirmed && measured >= ASK_AFTER_MIN,
  };
  return { now, current, alternatives: rankAlternatives(db, user, { now, exclude: cur.ticket_ref }), suggestion: suggestionFor(run, cur, current) };
}

/** Con lo confirmado: actualizar la incidencia que ya tiene, o crear una si es trabajo de un cliente sin incidencia. */
function suggestionFor(run, cur, current) {
  if (!current.confirmed || current.personal) return null;
  const minutes = roundMinutes(current.minutes) || current.minutes;
  const what = describe(run);
  if (cur.ticket_ref) {
    return { kind: 'update', ticket_ref: cur.ticket_ref, ticket_title: cur.ticket_title, client: cur.client, minutes, day: current.day, block_ids: current.block_ids, note: what };
  }
  if (cur.client || cur.label) {
    const subject = clip(cur.label || topicOf(cur.title) || what, 160);
    return {
      kind: 'create', client: cur.client, subject, minutes, day: current.day, block_ids: current.block_ids,
      description: clip(`${what}${what.endsWith('.') ? '' : '.'} Tiempo dedicado: ${fmtMinutes(current.minutes)}.`, 2000),
    };
  }
  return null;
}

/**
 * Confirmar o corregir lo de ahora: «confirm» deja la suposición como decidida por la persona; «assign» lo pone en otro ticket,
 * cliente o etiqueta; «personal» lo saca (ni cuenta ni se imputa). Las tres enseñan a Teamit para la próxima vez.
 * `minutes`: cuánto dice la persona que lleva; se guarda como ajuste sobre lo medido y es lo que se propone imputar.
 */
export function setNow(db, user, body = {}, { now = Date.now() } = {}) {
  const ids = Array.isArray(body.block_ids) ? [...new Set(body.block_ids.filter((x) => typeof x === 'string'))].slice(0, 500) : [];
  if (!ids.length) throw new TimeError('Indica qué bloques', 400);
  const rows = ids.map((id) => db.prepare('SELECT * FROM time_blocks WHERE id = ? AND user_id = ?').get(id, user.id));
  if (rows.some((r) => !r)) throw new TimeError('Bloque no encontrado', 404);
  rows.sort((a, b) => a.started_at - b.started_at);
  const last = rows.at(-1);
  const action = ['confirm', 'assign', 'personal'].includes(body.action) ? body.action : 'confirm';
  if (action === 'confirm') {
    if (!last.ticket_ref && !last.client && !last.label) throw new TimeError('No hay nada que confirmar: elige a qué va', 400);
    assignBlocks(db, user, { block_ids: ids, ticket_ref: last.ticket_ref, ticket_title: last.ticket_title, client: last.client, label: last.label, scope: 'title' }, { now });
  } else if (action === 'personal') {
    assignBlocks(db, user, { block_ids: ids, ticket_ref: '', ticket_title: '', client: '', label: PERSONAL, scope: 'title' }, { now });
  } else {
    assignBlocks(db, user, { block_ids: ids, ticket_ref: body.ticket_ref, ticket_title: body.ticket_title, client: body.client, label: body.label, scope: 'title' }, { now });
  }
  if (body.minutes !== undefined && body.minutes !== null && action !== 'personal') {
    const minutes = Number(body.minutes);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 16 * 60) throw new TimeError('Los minutos deben estar entre 0 y 960', 400);
    const measured = rows.reduce((a, b) => a + dur(b), 0) / 60_000;
    db.exec('BEGIN');
    try {
      const upd = db.prepare('UPDATE time_blocks SET extra_min = ? WHERE id = ? AND user_id = ? AND entry_id IS NULL');
      for (const r of rows) upd.run(r.id === last.id ? Math.round((minutes - measured) * 10) / 10 : 0, r.id, user.id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return nowView(db, user, { now });
}

/* ---------- incidencias: actualizar la que hay o crear una (solo con Gestión) ---------- */

/** Campos de crear_ticket de Gestión. Los cinco primeros se piden siempre (sin ellos la incidencia no se puede resolver bien). */
const CREATE_FIELDS = ['subject', 'organization', 'group', 'category_main', 'category_other', 'action_type', 'on_site', 'business_area', 'priority', 'description'];
const REQUIRED = { subject: 'Asunto', organization: 'Cliente', group: 'Nivel', category_main: 'Categoría', action_type: 'Tipo de actuación' };
const OPTION_KEYS = {
  organization: 'organizations', group: 'groups', category_main: 'categories', category_other: 'other_categories', action_type: 'action_types',
  on_site: 'on_site', business_area: 'business_areas', priority: 'priorities',
};
const OPTION_LABELS = { category_other: 'Otras categorías', on_site: 'Presencial', business_area: 'Área de negocio', priority: 'Prioridad' };

const optionsCache = new Map(); // conector → { at, options } (los desplegables de Gestión cambian poco)
const OPTIONS_TTL = 6 * 60 * 60_000;
const READ_RAW = 'responde solo «OK».';

const emptyOptions = () => ({ organizations: [], groups: [], categories: [], other_categories: [], action_types: [], on_site: [], business_areas: [], priorities: [], action_types_by_client: {} });

/** El JSON de una respuesta (entera, o el primer objeto que haya dentro del texto). */
function jsonOf(text) {
  const s = String(text ?? '');
  for (const cand of [s, s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)]) { try { const o = JSON.parse(cand); if (o && typeof o === 'object') return o; } catch { /* siguiente */ } }
  return null;
}

/**
 * Saca las listas de valores de una o varias respuestas de Gestión (empezar_aqui, listar_organizaciones…), busque donde
 * busque las claves. Lo que no aparece queda vacío: nunca se inventa un valor.
 */
export function parseOptions(...texts) {
  const out = emptyOptions();
  const PAT = {
    organizations: /^(organizations?|organizaciones|clientes?|clients?)$/i,
    groups: /^(groups?|grupos?|niveles?|nivel)$/i,
    categories: /^(categories|categorias|categorías|category_main|categoria_principal|categoría_principal)$/i,
    other_categories: /^(other_categories|category_other|otras_categor[ií]as)$/i,
    action_types: /^(action_types?|tipos?_?(de_?)?actuaci[oó]n|actuaciones)$/i,
    on_site: /^(on_site|presencial(es)?)$/i,
    business_areas: /^(business_areas?|(horizonte_)?[aá]reas?(_de)?_?negocio)$/i,
    priorities: /^(priorit(y|ies)|prioridad(es)?)$/i,
  };
  const val = (x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? x.nombre ?? x.name ?? x.valor ?? x.value ?? x.label ?? null : null);
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 6) return;
    for (const [k, v] of Object.entries(o)) {
      const key = Object.keys(PAT).find((p) => PAT[p].test(k));
      if (key && Array.isArray(v) && !out[key].length) out[key] = [...new Set(v.map(val).filter((x) => typeof x === 'string' && x.trim()).map((x) => clip(x, 160)))].slice(0, 3000);
      else if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  const objs = texts.map(jsonOf).filter(Boolean);
  for (const o of objs) walk(o, 0);
  out.priorities = out.priorities.filter((p) => p !== 'NONE');
  // Tipos de actuación permitidos por cliente (ver_tipos_actuacion_cliente sin cliente): { clientes: { <id>: [tipos] } }.
  const ids = new Map();
  for (const o of objs) {
    const list = o.organizaciones ?? o.organizations;
    if (Array.isArray(list)) for (const x of list) if (x && typeof x === 'object' && x.id != null && val(x)) ids.set(String(x.id), clip(val(x), 160));
  }
  for (const o of objs) {
    const byId = o.clientes ?? o.clients;
    if (!byId || Array.isArray(byId) || typeof byId !== 'object') continue;
    for (const [id, types] of Object.entries(byId)) {
      const name = ids.get(String(id)) ?? (out.organizations.includes(id) ? id : null);
      if (name && Array.isArray(types) && types.length) out.action_types_by_client[name] = types.filter((t) => typeof t === 'string').map((t) => clip(t, 160));
    }
  }
  return out;
}

/**
 * Los valores válidos de los desplegables de Gestión, guardados unas horas. Se leen de la respuesta de Gestión tal cual
 * (empezar_aqui, listar_organizaciones y ver_tipos_actuacion_cliente, a la vez). Nunca se inventan.
 */
export async function incidentOptions(db, { caller, refresh = false, now = Date.now() } = {}) {
  const { target, missing } = gestionTarget(db, 'empezar_aqui');
  if (!target) return { options: null, missing };
  const hit = optionsCache.get(target.connector_id);
  if (hit && !refresh && now - hit.at < OPTIONS_TTL) return { options: hit.options, cached: true };
  const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.connector_id);
  const purpose = 'Tarea mecánica: hacen falta los valores válidos de Gestión para un formulario.';
  const ask = async (tool) => {
    if (tool !== 'empezar_aqui' && !gestionTarget(db, tool).target) return { ok: false, output: '', skipped: true };
    try { return await caller({ connector, tool, args: {}, purpose, read: READ_RAW }); } catch (err) { return { ok: false, output: err.message }; }
  };
  const [start, orgs, types] = await Promise.all([ask('empezar_aqui'), ask('listar_organizaciones'), ask('ver_tipos_actuacion_cliente')]);
  if (!start.ok) return { options: null, missing: { reason: `Gestión no ha devuelto los valores: ${clip(start.output, 200)}`, tools: ['empezar_aqui'] } };
  const options = parseOptions(start.output, orgs.ok ? orgs.output : '', types.ok ? types.output : '');
  const lack = [['groups', 'niveles'], ['categories', 'categorías'], ['action_types', 'tipos de actuación'], ['organizations', 'clientes']].filter(([k]) => !options[k].length).map(([, l]) => l);
  // Si falta algo no se guarda: la próxima vez se vuelve a pedir (antes se quedaba vacío unas horas).
  if (lack.length) return { options, missing: { reason: `Gestión no ha devuelto ${lack.join(', ')}.${orgs.skipped && !options.organizations.length ? ' Falta «listar_organizaciones» en el conector.' : ''}`, tools: ['empezar_aqui', 'listar_organizaciones'] } };
  optionsCache.set(target.connector_id, { at: now, options });
  return { options };
}
export const clearOptionsCache = () => optionsCache.clear();
/** Las organizaciones de Gestión que ya están guardadas (sin llamar a nada). Las usan los recordatorios para el cliente. */
export const cachedOrganizations = () => [...new Set([...optionsCache.values()].flatMap((h) => h.options?.organizations ?? []))];

/** Lo que devuelve crear_ticket: busca el número de la incidencia nueva. */
export function ticketIdOf(text) {
  const s = String(text ?? '');
  try {
    const o = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1));
    const v = o.id ?? o.ticket_id ?? o.ticketId ?? o.numero ?? o.ticket?.id;
    if (REF_RE.test(String(v ?? ''))) return String(v);
  } catch { /* texto */ }
  const m = /(?:#|\bid\b\D{0,6}|incidencia\D{0,12}|ticket\D{0,12})(\d{3,10})/i.exec(s);
  return m ? m[1] : '';
}

function ownBlocks(db, user, ids) {
  const list = Array.isArray(ids) ? [...new Set(ids.filter((x) => typeof x === 'string'))].slice(0, 2000) : [];
  for (const id of list) if (!db.prepare('SELECT 1 FROM time_blocks WHERE id = ? AND user_id = ?').get(id, user.id)) throw new TimeError('Bloque no encontrado', 404);
  return list;
}

/**
 * Crea una incidencia en Gestión con los campos que la persona ha revisado (nunca con otro conector) y, si lo pide, le pasa
 * el tiempo: asigna esos ratos a la incidencia nueva y lo imputa con comentar_ticket.
 */
export async function createIncident(db, user, body = {}, { caller, now = Date.now(), assigneeId = null } = {}) {
  const f = body.fields ?? {};
  const fields = {};
  for (const k of CREATE_FIELDS) { const v = clip(f[k], k === 'description' ? 4000 : 200); if (v) fields[k] = v; }
  const lack = Object.entries(REQUIRED).filter(([k]) => !fields[k]).map(([, l]) => l);
  if (lack.length) throw new TimeError(`Falta: ${lack.join(', ')}`, 400);
  // El técnico al que se asigna al crearla: solo lo pone Teamit (desde «Asignar a una persona» de un aviso), nunca el cuerpo.
  if (assigneeId) fields.assignee_id = clip(assigneeId, 60);
  if (fields.priority && !['NONE', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(fields.priority)) throw new TimeError('Prioridad no válida', 400);
  const blockIds = ownBlocks(db, user, body.block_ids);
  const { target, missing } = gestionTarget(db, 'crear_ticket');
  if (!target) throw Object.assign(new TimeError(missing.reason, 409), { missing });
  // Si ya se tienen los desplegables de Gestión, solo valen esos valores (se ha dicho a la persona en el formulario).
  const known = optionsCache.get(target.connector_id)?.options;
  if (known) {
    for (const [k, list] of Object.entries(OPTION_KEYS)) {
      if (fields[k] && known[list]?.length && !known[list].includes(fields[k])) throw new TimeError(`«${fields[k]}» no es un valor válido de Gestión para ${REQUIRED[k] ?? OPTION_LABELS[k] ?? k}`, 400);
    }
    const allowed = known.action_types_by_client?.[fields.organization];
    if (allowed?.length && fields.action_type && !allowed.includes(fields.action_type)) throw new TimeError(`${fields.organization} solo admite estos tipos de actuación: ${allowed.join(', ')}`, 400);
  }
  const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.connector_id);
  let r;
  try {
    r = await caller({ connector, tool: 'crear_ticket', args: fields, purpose: 'Tarea mecánica: la persona ha revisado esta incidencia y ha pulsado «Crear incidencia».' });
  } catch (err) {
    r = { ok: false, output: err.message };
  }
  const ref = r.ok ? ticketIdOf(r.output) : '';
  logEvent(db, {
    actor: `user:${user.username}`, type: 'time_ticket_created', entity_type: 'ticket_external', entity_id: ref || null,
    detail: { connector: connector.name, tool: 'crear_ticket', status: r.ok ? 'applied' : 'failed', ticket: ref, organization: fields.organization },
  });
  if (!r.ok) return { status: 'failed', error: clip(r.output, 300) || 'Gestión devolvió un error' };
  recordSignal(db, user, { domain: 'imputacion', kind: 'incident', subject: fields.organization, ref, data: { action_type: fields.action_type, group: fields.group, category: fields.category_main } });
  let imputed = null;
  if (ref && blockIds.length) {
    assignBlocks(db, user, { block_ids: blockIds, ticket_ref: ref, ticket_title: fields.subject, client: fields.organization, scope: 'title' }, { now });
    const minutes = Math.round(Number(body.minutes));
    if (body.impute && minutes > 0) {
      const t = gestionTarget(db, 'comentar_ticket').target;
      if (t) {
        const out = await impute(db, user, { items: [{ day: body.day || dayOf(now), ticket_ref: ref, ticket_title: fields.subject, client: fields.organization, minutes, description: fields.description || fields.subject, block_ids: blockIds }] }, { caller, now, target: t });
        imputed = out.results[0];
      } else imputed = { status: 'failed', error: 'Falta «comentar_ticket» de Gestión para imputar el tiempo' };
    }
  }
  return {
    status: 'created', ticket_ref: ref, imputed,
    note: ref ? '' : 'Creada, pero no he podido leer su número: asígnale el tiempo a mano cuando lo veas en Gestión.',
  };
}

/** Añade una nota interna a la incidencia (comentar_ticket de Gestión) y, si la persona lo pide, imputa el tiempo en la misma nota. */
export async function updateIncident(db, user, body = {}, { caller, now = Date.now() } = {}) {
  const ref = clip(body.ticket_ref, 12).replace(/^#/, '');
  if (!REF_RE.test(ref)) throw new TimeError('Falta el número de la incidencia', 400);
  const note = clip(body.note, 4000);
  if (!note) throw new TimeError('Escribe la nota', 400);
  const blockIds = ownBlocks(db, user, body.block_ids);
  const { target, missing } = gestionTarget(db, 'comentar_ticket');
  if (!target) throw Object.assign(new TimeError(missing.reason, 409), { missing });
  const minutes = Math.round(Number(body.minutes));
  if (body.impute && minutes > 0 && blockIds.length) {
    const out = await impute(db, user, { items: [{ day: body.day || dayOf(now), ticket_ref: ref, ticket_title: clip(body.ticket_title, 200), client: clip(body.client, 80), minutes, description: note, block_ids: blockIds }] }, { caller, now, target });
    return { status: out.results[0].status, error: out.results[0].error ?? '', imputed: out.results[0], undo_note: out.undo_note };
  }
  const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.connector_id);
  const args = { id: Number(ref), comentario: note, publico: false };
  let r;
  try {
    r = await caller({ connector, tool: 'comentar_ticket', args, purpose: 'Tarea mecánica: la persona ha revisado esta nota interna y ha pulsado «Añadir nota».' });
  } catch (err) {
    r = { ok: false, output: err.message };
  }
  logEvent(db, {
    actor: `user:${user.username}`, type: 'time_ticket_note', entity_type: 'ticket_external', entity_id: ref,
    detail: { connector: connector.name, tool: 'comentar_ticket', status: r.ok ? 'applied' : 'failed' },
  });
  return r.ok ? { status: 'applied' } : { status: 'failed', error: clip(r.output, 300) || 'Gestión devolvió un error' };
}


