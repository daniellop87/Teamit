import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { recordSignal } from './userlearn.js';
import { listMcp, mcpOf } from './mcp/registry.js';
import { validWebLinks } from './mcp/weblinks.js';
import {
  DAY_MS, DAY_RE, PERSONAL, TIME_TOOLS, TimeError, appOf, assignBlocks, dayOf, dayRange, describe, fmtMinutes, fold, gestionTarget,
  getSettings, groupKey, hhmm, proposals, publicEntry, roundMinutes, saveSettings, skipItems, timeTarget, weekOf,
} from './timetrack.js';
import { rankAlternatives } from './timenow.js';

/*
 * Calendario de imputaciones de «Mi tiempo»: lo imputado en Gestión (copia local), lo imputado o preparado desde Teamit, la
 * actividad registrada sin imputar y lo que falta para el objetivo de cada día. Todo es de la persona de la sesión: cada
 * consulta va por su user_id y no hay forma de ver ni tocar lo de otra (tampoco un administrador).
 *
 * Gestión no tiene «mis imputaciones por fecha». Se reconstruye así: quien_soy da el nombre de técnico; se juntan los tickets
 * candidatos (los asignados a la persona y con movimiento desde el principio del rango, los de sus imputaciones y su actividad
 * en Teamit) y se lee ver_tiempos_ticket de cada uno, quedándose solo con lo de su nombre y dentro del rango. Se guarda en
 * time_gestion_entries; se vuelve a leer a petición («Actualizar desde Gestión») y, en segundo plano, como mucho cada 30 min.
 *
 * Nada se escribe en Gestión sin el clic de la persona («Imputar»): un borrador (status 'draft') solo es una nota local.
 */

export const SYNC_EVERY_MS = 30 * 60_000;
export const MAX_SYNC_TICKETS = 25;
export const SYNC_PARALLEL = 4;
export const MAX_RANGE_DAYS = 62;
const REF_RE = /^\d{1,10}$/;
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const pad = (n) => String(n).padStart(2, '0');

/* ---------- fechas y horas ---------- */

export const weekdayOf = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d).getDay(); };
export const dayName = (day) => DAY_NAMES[weekdayOf(day)];
export function shiftDay(day, n) { const [y, m, d] = day.split('-').map(Number); return dayOf(new Date(y, m - 1, d + n).getTime()); }
export function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to && out.length <= 400; d = shiftDay(d, 1)) out.push(d);
  return out;
}
/** «hoy», «ayer» o «el martes»: cómo se dice un día en una frase. */
export function dayWord(day, today) {
  if (day === today) return 'hoy';
  if (day === shiftDay(today, -1)) return 'ayer';
  const diff = Math.round((dayRange(today)[0] - dayRange(day)[0]) / DAY_MS);
  return diff > 0 && diff < 7 ? `el ${dayName(day)}` : `el ${dayName(day)} ${Number(day.slice(8))}`;
}

/** «9», «9:5», «09.30», «930», «9h30» → «09:30» (o '' si no es una hora). */
export function normHm(v) {
  const s = String(v ?? '').trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return '';
  let m = /^(\d{1,2})(?:[:.h](\d{1,2}))?h?$/.exec(s);
  if (!m) m = /^(\d{1,2})(\d{2})$/.exec(s);
  if (!m) return '';
  const h = Number(m[1]), min = Number(m[2] ?? 0);
  if (h > 23 || min > 59) return '';
  return `${pad(h)}:${pad(min)}`;
}
export const minsOfHm = (hm) => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; };
const hmOfMins = (x) => `${pad(Math.floor(x / 60) % 24)}:${pad(x % 60)}`;

/** Rango de fechas pedido: válido, ordenado y de 62 días como mucho. */
export function validRange(from, to) {
  if (!DAY_RE.test(String(from)) || !DAY_RE.test(String(to))) throw new TimeError('Las fechas deben ser AAAA-MM-DD', 400);
  if (to < from) throw new TimeError('La fecha final es anterior a la inicial', 400);
  if (daysBetween(from, to).length > MAX_RANGE_DAYS) throw new TimeError(`Como mucho ${MAX_RANGE_DAYS} días de una vez`, 400);
  return [from, to];
}

/* ---------- objetivos y huecos ---------- */

export function targetOf(settings, day) { return Number(settings.targets?.[weekdayOf(day)] ?? 0) || 0; }

/** Lo que falta para el objetivo de un día (solo días ya empezados) y la frase para decirlo. */
export function gapOf(target, imputed, day, today) {
  if (day > today || target <= 0) return { gap_min: 0, gap_text: '' };
  const gap = Math.max(0, target - imputed);
  if (gap < 1) return { gap_min: 0, gap_text: '' };
  return { gap_min: gap, gap_text: `Te faltan ${fmtMinutes(gap)} ${day === today ? 'hoy' : `el ${dayName(day)}`}` };
}

/* ---------- lo que devuelve Gestión ---------- */

const KEYS = {
  id: /^(id|numero|n[uú]mero|ticket_id|id_ticket|ticket|incidencia|ref)$/i,
  title: /^(asunto|t[ií]tulo|title|subject|resumen|summary|nombre)$/i,
  client: /^(cliente|client|organizaci[oó]n|organization|organizacion_nombre|empresa|company)$/i,
  date: /^(fecha|fecha_trabajo|date|d[ií]a|day|fecha_imputacion|work_date|created_at|creado)$/i,
  tech: /^(t[eé]cnico|technician|usuario|user|autor|author|imputado_por|agente|agent|persona)$/i,
  minutes: /^(minutos|minutes|mins|tiempo_minutos|duracion_minutos|time_minutes|tiempo|duraci[oó]n|duration)$/i,
  hours: /^(horas|hours)$/i,
  remote: /^(remoto|remote|en_remoto|es_remoto)$/i,
  note: /^(nota|comentario|comment|descripci[oó]n|description|note|texto|text|body|detalle)$/i,
  start: /^(hora_inicio|inicio|start|start_time|desde)$/i,
  end: /^(hora_fin|fin|end|end_time|hasta)$/i,
};
const pick = (o, re) => { for (const [k, v] of Object.entries(o)) if (re.test(k)) return v; return undefined; };
const nameOf = (v) => (typeof v === 'string' ? v : v && typeof v === 'object' ? v.nombre ?? v.name ?? v.full_name ?? v.display_name ?? '' : '');

/** Saca el primer JSON (objeto o array) de un texto. null si no hay. */
export function jsonOf(text) {
  if (text && typeof text === 'object') return text;
  const s = String(text ?? '').trim();
  for (const cand of [s, s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1), s.slice(s.indexOf('['), s.lastIndexOf(']') + 1)]) {
    if (!cand) continue;
    try { return JSON.parse(cand); } catch { /* siguiente */ }
  }
  return null;
}

/** Fecha de Gestión → AAAA-MM-DD («2026-12-09», «2026-12-09T10:00», «09/12/2026»). '' si no se entiende. */
export function normDate(v) {
  const s = String(v ?? '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(s);
  if (m) { const y = m[3].length === 2 ? `20${m[3]}` : m[3]; return `${y}-${pad(m[2])}-${pad(m[1])}`; }
  return '';
}

/** Minutos de un valor de Gestión: 45, «45», «45 min», «1 h 30 min», «01:30», «1,5 h». */
export function normMinutes(v, hoursValue) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  const s = fold(v);
  if (s) {
    let m = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
    m = /(\d+(?:[.,]\d+)?)\s*h(?:oras?|rs?)?\b(?:\s*(?:y\s*)?(\d+)\s*m)?/.exec(s);
    if (m) return Math.round(Number(m[1].replace(',', '.')) * 60 + Number(m[2] ?? 0));
    m = /^(\d+(?:[.,]\d+)?)\s*(?:m|min|mins|minutos?)?$/.exec(s);
    if (m) return Math.round(Number(m[1].replace(',', '.')));
  }
  if (hoursValue != null && Number.isFinite(Number(String(hoursValue).replace(',', '.')))) return Math.round(Number(String(hoursValue).replace(',', '.')) * 60);
  return 0;
}

/** El nombre de la persona en Gestión (lo que devuelve quien_soy). */
export function parseWhoAmI(text) {
  const o = jsonOf(text);
  if (o && typeof o === 'object') {
    const walk = (x, depth) => {
      if (!x || typeof x !== 'object' || depth > 4) return '';
      const direct = pick(x, /^(nombre|name|full_name|nombre_completo|display_name|displayname|usuario_nombre)$/i);
      if (typeof direct === 'string' && direct.trim()) return direct;
      for (const v of Object.values(x)) { const r = walk(v, depth + 1); if (r) return r; }
      return '';
    };
    const n = walk(o, 0);
    if (n) return clip(n, 120);
  }
  const m = /(?:nombre|eres|soy|usuario)\s*[:=]?\s*«?"?([A-ZÁÉÍÓÚÑ][\wÁÉÍÓÚÑáéíóúñü.'-]+(?:\s+[A-ZÁÉÍÓÚÑ][\wÁÉÍÓÚÑáéíóúñü.'-]+){0,4})/.exec(String(text ?? ''));
  return m ? clip(m[1], 120) : '';
}

/** Tickets de buscar_tickets: [{ ref, title, client }]. */
export function parseTicketList(text) {
  const o = jsonOf(text);
  const out = new Map();
  const visit = (x, depth) => {
    if (!x || typeof x !== 'object' || depth > 5) return;
    if (Array.isArray(x)) { for (const it of x) visit(it, depth + 1); return; }
    const id = pick(x, KEYS.id);
    const title = pick(x, KEYS.title);
    if (id != null && REF_RE.test(String(id).replace(/^#/, '')) && (title != null || pick(x, KEYS.client) != null)) {
      const ref = String(id).replace(/^#/, '');
      if (!out.has(ref)) out.set(ref, { ref, title: clip(nameOf(title), 200), client: clip(nameOf(pick(x, KEYS.client)), 80) });
      return;
    }
    for (const v of Object.values(x)) if (v && typeof v === 'object') visit(v, depth + 1);
  };
  if (o) visit(o, 0);
  if (!out.size) for (const m of String(text ?? '').matchAll(/#\s?(\d{3,8})\b[^\n]*/g)) if (!out.has(m[1])) out.set(m[1], { ref: m[1], title: clip(m[0].replace(/#\s?\d+\s*[-:·]?\s*/, ''), 200), client: '' });
  return [...out.values()];
}

/** Imputaciones de ver_tiempos_ticket: { title, client, entries: [{ day, technician, minutes, remote, note, start_hm, end_hm }] }. */
export function parseTimes(text) {
  const o = jsonOf(text);
  const res = { title: '', client: '', entries: [] };
  if (!o) return res;
  if (!Array.isArray(o)) {
    res.title = clip(nameOf(pick(o, KEYS.title) ?? pick(o.ticket ?? {}, KEYS.title)), 200);
    res.client = clip(nameOf(pick(o, KEYS.client) ?? pick(o.ticket ?? {}, KEYS.client)), 80);
  }
  const looks = (x) => x && typeof x === 'object' && !Array.isArray(x) && pick(x, KEYS.date) != null && (pick(x, KEYS.minutes) != null || pick(x, KEYS.hours) != null);
  const seen = new Set();
  const visit = (x, depth) => {
    if (!x || typeof x !== 'object' || depth > 6 || seen.has(x)) return;
    seen.add(x);
    if (Array.isArray(x)) {
      if (x.some(looks)) {
        for (const e of x.filter(looks)) {
          const day = normDate(pick(e, KEYS.date));
          const minutes = normMinutes(pick(e, KEYS.minutes), pick(e, KEYS.hours));
          if (!day || minutes <= 0) continue;
          const r = pick(e, KEYS.remote);
          res.entries.push({
            day, minutes, technician: clip(nameOf(pick(e, KEYS.tech)), 120),
            remote: r == null ? null : r === true || /^(s[ií]|true|1|yes|remoto)$/i.test(String(r)),
            note: clip(nameOf(pick(e, KEYS.note)), 1000), start_hm: normHm(pick(e, KEYS.start)), end_hm: normHm(pick(e, KEYS.end)),
          });
        }
        return;
      }
      for (const it of x) visit(it, depth + 1);
      return;
    }
    for (const v of Object.values(x)) if (v && typeof v === 'object') visit(v, depth + 1);
  };
  visit(o, 0);
  return res;
}

/** ¿Es la misma persona? Nombre igual, o todas las palabras del más corto (al menos dos) están en el otro. */
export function sameTechnician(a, b) {
  const words = (s) => fold(s).replace(/[^a-z0-9ñ ]/g, ' ').split(' ').filter(Boolean);
  const x = words(a), y = words(b);
  if (!x.length || !y.length) return false;
  if (x.join(' ') === y.join(' ')) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 2 && short.every((w) => long.includes(w));
}

/* ---------- leer de Gestión ---------- */

const READ_WHO = 'responde SOLO con un objeto JSON, sin texto alrededor: {"nombre": "<tu nombre completo tal como aparece en Gestión>"}';
const READ_TICKETS = 'responde SOLO con un array JSON, sin texto alrededor, con un objeto por ticket y los valores copiados LITERALMENTE: [{"id": <número>, "asunto": "...", "cliente": "<organización>"}]';
const timesShape = (from, to) => `{"asunto": "...", "cliente": "<organización>", "imputaciones": [{"fecha": "AAAA-MM-DD", "tecnico": "...", "minutos": <número>, "remoto": true|false, "nota": "...", "hora_inicio": "HH:MM o vacío", "hora_fin": "HH:MM o vacío"}]} con los valores copiados LITERALMENTE, sin inventar nada, y solo las imputaciones con fecha entre ${from} y ${to}`;

const syncing = new Set();
const lastAuto = new Map();
const lastError = new Map();

/** Cómo va la copia de Gestión de esta persona: cuándo se leyó, de qué fechas y si falló algo. */
export function syncInfo(db, user, now = Date.now()) {
  const r = db.prepare('SELECT * FROM time_gestion_sync WHERE user_id = ?').get(user.id);
  const { target, missing } = gestionTarget(db, 'ver_tiempos_ticket');
  return {
    available: !!target, reason: target ? '' : missing.reason, running: syncing.has(user.id),
    synced_at: r?.synced_at ?? null, age_min: r?.synced_at ? Math.max(0, Math.round((now - r.synced_at) / 60_000)) : null,
    from: r?.from_day ?? '', to: r?.to_day ?? '', technician: r?.technician ?? '',
    tickets: r?.tickets_total ?? 0, failed: r?.tickets_failed ?? 0, entries: r?.entries ?? 0, calls: r?.calls ?? 0, cost_usd: r?.cost_usd ?? 0,
    error: r?.error ?? lastError.get(user.id) ?? '',
  };
}

/** Tickets en los que puede haber tiempo de esta persona: los suyos en Teamit (imputaciones, actividad, lo aprendido y lo ya leído). */
function localCandidates(db, user, from, to) {
  const [start] = dayRange(from);
  const [, end] = dayRange(to);
  const out = new Map();
  const add = (ref, title, client, prio) => {
    if (!REF_RE.test(String(ref ?? ''))) return;
    const c = out.get(ref) ?? { ref, title: '', client: '', prio: 0 };
    if (!c.title && title) c.title = clip(title, 200);
    if (!c.client && client) c.client = clip(client, 80);
    c.prio = Math.max(c.prio, prio);
    out.set(ref, c);
  };
  for (const r of db.prepare("SELECT ticket_ref, ticket_title, client FROM time_entries WHERE user_id = ? AND ticket_ref != '' AND day >= ? AND day <= ?").all(user.id, from, to)) add(r.ticket_ref, r.ticket_title, r.client, 5);
  for (const r of db.prepare("SELECT ticket_ref, ticket_title, client FROM time_blocks WHERE user_id = ? AND ticket_ref != '' AND started_at >= ? AND started_at < ?").all(user.id, start, end)) add(r.ticket_ref, r.ticket_title, r.client, 4);
  for (const r of db.prepare("SELECT ticket_ref, ticket_title, client FROM time_gestion_entries WHERE user_id = ? AND day >= ?").all(user.id, shiftDay(from, -30))) add(r.ticket_ref, r.ticket_title, r.client, 2);
  for (const r of db.prepare("SELECT ticket_ref, ticket_title, client FROM time_entries WHERE user_id = ? AND ticket_ref != '' AND day >= ? AND day < ?").all(user.id, shiftDay(from, -30), from)) add(r.ticket_ref, r.ticket_title, r.client, 1);
  return out;
}

/**
 * Lee de Gestión lo imputado por esta persona entre `from` y `to` y lo guarda. Lo que no se pueda leer de un ticket se queda
 * como estaba (la copia anterior); se dice cuántos fallaron. Devuelve { status: ok|partial|failed|unavailable|running, ... }.
 */
export async function syncGestion(db, user, { caller, from, to, now = Date.now(), maxTickets = MAX_SYNC_TICKETS } = {}) {
  validRange(from, to);
  const { target, missing } = gestionTarget(db, 'ver_tiempos_ticket');
  if (!target) return { status: 'unavailable', reason: missing.reason };
  if (syncing.has(user.id)) return { status: 'running' };
  syncing.add(user.id);
  lastAuto.set(user.id, now);
  let calls = 0, cost = 0;
  const conn = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.connector_id);
  const prev = db.prepare('SELECT * FROM time_gestion_sync WHERE user_id = ?').get(user.id);
  const record = (fields) => {
    db.prepare(
      `INSERT INTO time_gestion_sync (user_id, technician, from_day, to_day, synced_at, tickets_total, tickets_failed, entries, calls, cost_usd, error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET technician = excluded.technician, from_day = excluded.from_day, to_day = excluded.to_day, synced_at = excluded.synced_at,
         tickets_total = excluded.tickets_total, tickets_failed = excluded.tickets_failed, entries = excluded.entries, calls = excluded.calls,
         cost_usd = excluded.cost_usd, error = excluded.error, updated_at = excluded.updated_at`,
    ).run(user.id, fields.technician ?? prev?.technician ?? '', fields.from ?? prev?.from_day ?? '', fields.to ?? prev?.to_day ?? '', fields.synced_at ?? prev?.synced_at ?? null,
      fields.tickets ?? 0, fields.failed ?? 0, fields.entries ?? 0, calls, Math.round(cost * 10000) / 10000, fields.error ?? '', now);
  };
  try {
    // 1. Quién es en Gestión (su nombre de técnico). Lo que la persona haya escrito en Ajustes manda.
    const settings = getSettings(db, user.id);
    let name = settings.gestion_name || (prev?.technician && prev.synced_at && now - prev.synced_at < 7 * DAY_MS ? prev.technician : '');
    if (!name) {
      const who = gestionTarget(db, 'quien_soy').target;
      if (who) {
        calls += 1;
        try {
          const r = await caller({ connector: db.prepare('SELECT * FROM connectors WHERE id = ?').get(who.connector_id), tool: 'quien_soy', args: {}, purpose: 'Tarea mecánica de lectura: hace falta el nombre de la persona en Gestión.', read: READ_WHO });
          cost += Number(r.cost_usd) || 0;
          if (r.ok) name = parseWhoAmI(r.output);
        } catch { /* sin nombre */ }
      }
    }
    if (!name) {
      const error = 'No sé tu nombre de técnico en Gestión. Escríbelo en los ajustes del calendario.';
      lastError.set(user.id, error);
      record({ error, synced_at: prev?.synced_at ?? null, technician: '' });
      return { status: 'failed', error };
    }
    // 2. Tickets candidatos: los de Teamit y los asignados a la persona con movimiento desde el principio del rango.
    const cand = localCandidates(db, user, from, to);
    let searchFailed = false;
    const search = gestionTarget(db, 'buscar_tickets').target;
    if (search) {
      calls += 1;
      try {
        const r = await caller({ connector: db.prepare('SELECT * FROM connectors WHERE id = ?').get(search.connector_id), tool: 'buscar_tickets', args: { asignado: name, desde: from, limite: 50 }, purpose: 'Tarea mecánica de lectura: los tickets de esta persona.', read: READ_TICKETS });
        cost += Number(r.cost_usd) || 0;
        if (r.ok) for (const t of parseTicketList(r.output)) { const c = cand.get(t.ref) ?? { ref: t.ref, title: '', client: '', prio: 0 }; c.title ||= t.title; c.client ||= t.client; c.prio = Math.max(c.prio, 3); cand.set(t.ref, c); }
        else searchFailed = true;
      } catch { searchFailed = true; }
    }
    const list = [...cand.values()].sort((a, b) => b.prio - a.prio || Number(b.ref) - Number(a.ref)).slice(0, maxTickets);
    // 3. ver_tiempos_ticket de cada uno, de pocos en pocos a la vez. Un ticket que falla no para los demás.
    const read = new Map();
    let failed = 0;
    const readOne = async (t) => {
      calls += 1;
      let r;
      try {
        r = await caller({ connector: conn, tool: 'ver_tiempos_ticket', args: { id: Number(t.ref) }, purpose: 'Tarea mecánica de lectura: el tiempo imputado en este ticket.', read: `responde SOLO con un objeto JSON, sin texto alrededor: ${timesShape(from, to)}` });
      } catch (err) {
        r = { ok: false, output: err.message };
      }
      cost += Number(r?.cost_usd) || 0;
      if (!r?.ok) { failed += 1; return; }
      read.set(t.ref, { t, parsed: parseTimes(r.output) });
    };
    for (let i = 0; i < list.length; i += SYNC_PARALLEL) await Promise.all(list.slice(i, i + SYNC_PARALLEL).map(readOne));
    // 4. Se guarda lo de esta persona y del rango; lo de los tickets que no se pudieron leer, se queda como estaba.
    let entries = 0;
    db.exec('BEGIN');
    try {
      const del = db.prepare('DELETE FROM time_gestion_entries WHERE user_id = ? AND ticket_ref = ? AND day >= ? AND day <= ?');
      const ins = db.prepare(
        `INSERT INTO time_gestion_entries (id, user_id, ticket_ref, ticket_title, client, day, minutes, technician, remote, note, start_hm, end_hm, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const [ref, { t, parsed }] of read) {
        del.run(user.id, ref, from, to);
        for (const e of parsed.entries) {
          if (e.day < from || e.day > to || !sameTechnician(e.technician, name)) continue;
          ins.run(randomUUID(), user.id, ref, clip(parsed.title || t.title, 200), clip(parsed.client || t.client, 80), e.day, e.minutes, e.technician,
            e.remote == null ? null : e.remote ? 1 : 0, e.note, e.start_hm, e.end_hm, now);
          entries += 1;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const error = [failed ? `${failed} de ${list.length} tickets no se pudieron leer` : '', searchFailed ? 'la búsqueda de tus tickets falló' : ''].filter(Boolean).join('; ');
    lastError.delete(user.id);
    // El rango guardado: el pedido (si se solapa con el anterior y es reciente, se juntan).
    const keep = prev?.from_day && prev.synced_at && now - prev.synced_at < SYNC_EVERY_MS && !(to < prev.from_day || from > prev.to_day);
    record({ technician: name, from: keep ? (prev.from_day < from ? prev.from_day : from) : from, to: keep ? (prev.to_day > to ? prev.to_day : to) : to, synced_at: now, tickets: list.length, failed, entries, error });
    logEvent(db, { actor: `user:${user.username}`, type: 'time_gestion_sync', entity_type: 'user', entity_id: user.id, detail: { from, to, tickets: list.length, failed, entries, calls, cost_usd: Math.round(cost * 10000) / 10000 } });
    return { status: failed || searchFailed ? 'partial' : 'ok', technician: name, tickets: list.length, failed, entries, calls, cost_usd: cost, error };
  } catch (err) {
    lastError.set(user.id, clip(err.message, 300));
    record({ error: clip(err.message, 300) });
    return { status: 'failed', error: clip(err.message, 300) };
  } finally {
    syncing.delete(user.id);
  }
}

/** En segundo plano: si la copia de Gestión del rango tiene más de 30 minutos (o no lo cubre), se vuelve a leer. Como mucho cada 30 min. */
export function maybeSyncInBackground(db, user, { caller, from, to, now = Date.now(), env = process.env } = {}) {
  if (env.TEAMIT_TIME_GESTION_AUTO === '0' || !caller) return false;
  if (syncing.has(user.id) || now - (lastAuto.get(user.id) ?? 0) < SYNC_EVERY_MS) return false;
  const s = db.prepare('SELECT * FROM time_gestion_sync WHERE user_id = ?').get(user.id);
  const fresh = s?.synced_at && now - s.synced_at < SYNC_EVERY_MS && s.from_day <= from && s.to_day >= to;
  if (fresh || !gestionTarget(db, 'ver_tiempos_ticket').target) return false;
  syncGestion(db, user, { caller, from, to, now }).catch(() => {});
  return true;
}
export const resetSyncState = () => { syncing.clear(); lastAuto.clear(); lastError.clear(); };

/** Enlace web a un ticket de Gestión, si la integración lo tiene configurado ({id} en la plantilla). */
export function ticketUrlTemplate(db) {
  const { target } = gestionTarget(db, 'ver_tiempos_ticket');
  const fallback = gestionTarget(db, 'comentar_ticket').target;
  const id = target?.connector_id ?? fallback?.connector_id;
  const c = id ? listMcp(db).find((x) => x.id === id) : listMcp(db).find((x) => /gesti/i.test(x.name));
  if (!c) return '';
  const links = validWebLinks(mcpOf(c).web_links);
  const key = Object.keys(links).find((k) => /incid|ticket|tique/.test(k)) ?? Object.keys(links)[0];
  return key ? links[key] : '';
}

/* ---------- el calendario ---------- */

const ACTIVE = ['draft', 'running', 'applied', 'failed', 'exported'];

/** Empareja lo imputado desde Teamit con su copia de Gestión (mismo día, ticket y minutos): se enseña y se cuenta una vez. */
function pairEntries(teamit, gestion) {
  const used = new Set();
  const pairs = new Map(); // entry id → gestion row
  for (const e of teamit.filter((x) => x.status === 'applied')) {
    const g = gestion.find((x) => !used.has(x.id) && x.day === e.day && x.ticket_ref === e.ticket_ref && x.minutes === e.minutes
      && (!x.start_hm || !e.start_hm || x.start_hm === e.start_hm));
    if (g) { used.add(g.id); pairs.set(e.id, g); }
  }
  return pairs;
}

/** Actividad registrada sin imputar de un día, en tramos (mismo ticket o cliente, huecos de 5 minutos como mucho). */
export function trackedSegments(blocks) {
  const out = [];
  for (const b of [...blocks].sort((a, c) => a.started_at - c.started_at)) {
    if (b.entry_id || b.label === PERSONAL) continue;
    const key = b.ticket_ref || b.client || b.label ? groupKey(b) : 'u:';
    const last = out.at(-1);
    if (last && last.key === key && b.started_at - last.ended_at <= 5 * 60_000) {
      last.ended_at = Math.max(last.ended_at, b.ended_at);
      last.ms += Math.max(0, b.ended_at - b.started_at);
      last.block_ids.push(b.id);
      last.apps.set(appOf(b.app), (last.apps.get(appOf(b.app)) ?? 0) + (b.ended_at - b.started_at));
      last.blocks.push(b);
      continue;
    }
    out.push({
      key, started_at: b.started_at, ended_at: b.ended_at, ms: Math.max(0, b.ended_at - b.started_at), block_ids: [b.id],
      ticket_ref: b.ticket_ref, ticket_title: b.ticket_title, client: b.client, label: b.label, apps: new Map([[appOf(b.app), b.ended_at - b.started_at]]), blocks: [b],
    });
  }
  return out.filter((s) => s.ms >= 60_000).map((s) => ({
    started_at: s.started_at, ended_at: s.ended_at, start_hm: hhmm(s.started_at), end_hm: hhmm(s.ended_at), minutes: Math.round(s.ms / 60_000),
    ticket_ref: s.ticket_ref, ticket_title: s.ticket_title, client: s.client, label: s.label, block_ids: s.block_ids,
    apps: [...s.apps].sort((a, b) => b[1] - a[1]).map(([a]) => appName(a)).slice(0, 3), description: describe(s.blocks),
  }));
}

const APP_NAMES = { outlook: 'Outlook', olk: 'Outlook', 'ms-teams': 'Teams', teams: 'Teams', chrome: 'Chrome', msedge: 'Edge', brave: 'Brave', firefox: 'Firefox', mstsc: 'Escritorio remoto', anydesk: 'AnyDesk', teamviewer: 'TeamViewer', winword: 'Word', excel: 'Excel', powerpnt: 'PowerPoint', code: 'VS Code', windowsterminal: 'Terminal', powershell: 'PowerShell', pwsh: 'PowerShell', putty: 'PuTTY', explorer: 'Explorador', teamit: 'Teamit', zoom: 'Zoom', slack: 'Slack', onenote: 'OneNote' };
export const appName = (a) => APP_NAMES[a] ?? (a ? a.charAt(0).toUpperCase() + a.slice(1) : 'otro programa');

/** Lo de varios días de esta persona: imputado (Gestión y Teamit), borradores, actividad sin imputar, propuestas y huecos. */
export function calendarView(db, user, { from, to, now = Date.now() } = {}) {
  validRange(from, to);
  const today = dayOf(now);
  const settings = getSettings(db, user.id);
  const [start] = dayRange(from);
  const [, end] = dayRange(to);
  const teamit = db.prepare(`SELECT * FROM time_entries WHERE user_id = ? AND day >= ? AND day <= ? AND status IN (${ACTIVE.map(() => '?').join(', ')}) ORDER BY day, start_hm, created_at`).all(user.id, from, to, ...ACTIVE);
  const gestion = db.prepare('SELECT * FROM time_gestion_entries WHERE user_id = ? AND day >= ? AND day <= ? ORDER BY day, start_hm, ticket_ref').all(user.id, from, to);
  const blocks = db.prepare('SELECT * FROM time_blocks WHERE user_id = ? AND started_at >= ? AND started_at < ? ORDER BY started_at').all(user.id, start, end);
  const pairs = pairEntries(teamit, gestion);
  const pairedG = new Map([...pairs].map(([eid, g]) => [g.id, eid]));
  const days = daysBetween(from, to).map((day) => {
    const items = [];
    for (const g of gestion.filter((x) => x.day === day)) {
      items.push({ kind: 'gestion', id: `g:${g.id}`, ticket_ref: g.ticket_ref, ticket_title: g.ticket_title, client: g.client, minutes: g.minutes, note: g.note,
        start_hm: g.start_hm, end_hm: g.end_hm, remote: g.remote == null ? null : !!g.remote, technician: g.technician, status: 'applied', via_teamit: pairedG.has(g.id), entry_id: pairedG.get(g.id) ?? null });
    }
    for (const e of teamit.filter((x) => x.day === day && !pairs.has(x.id))) {
      items.push({ kind: e.status === 'draft' ? 'draft' : e.status === 'failed' ? 'failed' : 'teamit', id: e.id, entry_id: e.id, ...publicEntry(e), note: e.description });
    }
    const dayBlocks = blocks.filter((b) => dayOf(b.started_at) === day);
    const counted = items.filter((i) => i.kind === 'gestion' || (i.kind === 'teamit' && ['applied', 'exported', 'running'].includes(i.status)));
    const imputed = counted.reduce((a, i) => a + i.minutes, 0);
    const draft = items.filter((i) => i.kind === 'draft').reduce((a, i) => a + i.minutes, 0);
    const target = targetOf(settings, day);
    const props = proposals(dayBlocks, day).filter((p) => !p.tiny).map((p) => ({ ...p, start_hm: hhmm(p.started_at), end_hm: hhmm(p.ended_at) }));
    const tracked = trackedSegments(dayBlocks);
    return {
      day, weekday: weekdayOf(day), name: dayName(day), future: day > today, today: day === today,
      target_min: target, imputed_min: imputed, draft_min: draft, ...gapOf(target, imputed, day, today),
      tracked_min: Math.round(dayBlocks.filter((b) => b.label !== PERSONAL).reduce((a, b) => a + Math.max(0, b.ended_at - b.started_at), 0) / 60_000),
      pending_min: tracked.reduce((a, s) => a + s.minutes, 0),
      items: items.sort((a, b) => (a.start_hm || '99') .localeCompare(b.start_hm || '99') || a.ticket_ref.localeCompare(b.ticket_ref)),
      tracked, proposals: props,
    };
  });
  // Resumen del rango: por cliente y por ticket (solo lo imputado, cada cosa una vez).
  const byClient = new Map(), byTicket = new Map();
  for (const d of days) {
    for (const i of d.items) {
      if (!(i.kind === 'gestion' || (i.kind === 'teamit' && ['applied', 'exported', 'running'].includes(i.status)))) continue;
      const c = i.client || 'Sin cliente';
      byClient.set(c, (byClient.get(c) ?? 0) + i.minutes);
      const k = i.ticket_ref || '—';
      const t = byTicket.get(k) ?? { ticket_ref: i.ticket_ref, ticket_title: i.ticket_title, client: i.client, minutes: 0 };
      t.minutes += i.minutes;
      if (!t.ticket_title && i.ticket_title) t.ticket_title = i.ticket_title;
      byTicket.set(k, t);
    }
  }
  const sum = (k) => days.reduce((a, d) => a + d[k], 0);
  return {
    from, to, today, days,
    totals: { imputed_min: sum('imputed_min'), target_min: days.filter((d) => !d.future).reduce((a, d) => a + d.target_min, 0), target_all_min: sum('target_min'), gap_min: sum('gap_min'), draft_min: sum('draft_min'), pending_min: sum('pending_min') },
    summary: {
      by_client: [...byClient].map(([client, minutes]) => ({ client, minutes })).sort((a, b) => b.minutes - a.minutes),
      by_ticket: [...byTicket.values()].sort((a, b) => b.minutes - a.minutes),
    },
    settings: { targets: settings.targets, weekend: settings.weekend, gestion_name: settings.gestion_name },
    sync: syncInfo(db, user, now),
    ticket_url: ticketUrlTemplate(db),
  };
}

/* ---------- borradores e imputaciones desde el calendario ---------- */

/** Valida lo que se quiere apuntar: día, franja, minutos, ticket. Calcula lo que falte (minutos de la franja, o el fin). */
export function cleanItem(raw = {}, { today } = {}) {
  const day = String(raw.day ?? '');
  if (!DAY_RE.test(day)) throw new TimeError('Falta el día (AAAA-MM-DD)', 400);
  if (today && (day > shiftDay(today, 7) || day < shiftDay(today, -90))) throw new TimeError('Solo se puede apuntar tiempo de los últimos 90 días', 400);
  const ref = clip(raw.ticket_ref, 12).replace(/^#/, '');
  if (ref && !REF_RE.test(ref)) throw new TimeError('El ticket debe ser su número (p. ej. 18602)', 400);
  let start = normHm(raw.start_hm), endHm = normHm(raw.end_hm);
  if (raw.start_hm && !start) throw new TimeError('La hora de inicio debe ser HH:MM', 400);
  if (raw.end_hm && !endHm) throw new TimeError('La hora de fin debe ser HH:MM', 400);
  let minutes = raw.minutes === undefined || raw.minutes === null || raw.minutes === '' ? NaN : Math.round(Number(raw.minutes));
  if (start && endHm) {
    if (minsOfHm(endHm) <= minsOfHm(start)) throw new TimeError('La hora de fin debe ser posterior a la de inicio', 400);
    if (!Number.isFinite(minutes)) minutes = minsOfHm(endHm) - minsOfHm(start);
  } else if (start && Number.isFinite(minutes) && minutes > 0) {
    endHm = minsOfHm(start) + minutes < 24 * 60 ? hmOfMins(minsOfHm(start) + minutes) : '';
  } else if (!start) endHm = '';
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 16 * 60) throw new TimeError('Los minutos deben estar entre 1 y 960', 400);
  return {
    day, ticket_ref: ref, ticket_title: clip(raw.ticket_title, 200), client: clip(raw.client, 80), minutes, start_hm: start, end_hm: start ? endHm : '',
    description: clip(raw.description ?? raw.note, 2000),
  };
}

/** Bloques suyos sin imputar que caen en la franja de un borrador (para no proponerlos otra vez). */
function blocksInWindow(db, user, it) {
  if (!it.start_hm || !it.end_hm) return [];
  const [s] = dayRange(it.day);
  const from = s + minsOfHm(it.start_hm) * 60_000, to = s + minsOfHm(it.end_hm) * 60_000;
  return db.prepare("SELECT * FROM time_blocks WHERE user_id = ? AND entry_id IS NULL AND label != ? AND started_at < ? AND ended_at > ? AND started_at >= ? ORDER BY started_at")
    .all(user.id, PERSONAL, to, from, from - 2 * 60_000)
    .filter((b) => !b.ticket_ref || !it.ticket_ref || b.ticket_ref === it.ticket_ref);
}

/**
 * Guarda borradores (nada va a Gestión). Si llevan bloques (los pide la persona o caen en su franja), se reservan para que
 * no se propongan otra vez. Devuelve los borradores creados.
 */
export function createDrafts(db, user, items, { origin = 'manual', now = Date.now(), claimWindow = true } = {}) {
  if (!Array.isArray(items) || !items.length) throw new TimeError('No hay nada que apuntar', 400);
  if (items.length > 50) throw new TimeError('Como mucho 50 de una vez', 400);
  const today = dayOf(now);
  const clean = items.map((raw) => ({ ...cleanItem(raw, { today }), block_ids: Array.isArray(raw.block_ids) ? [...new Set(raw.block_ids.filter((x) => typeof x === 'string'))].slice(0, 500) : [] }));
  const out = [];
  db.exec('BEGIN');
  try {
    for (const it of clean) {
      const id = randomUUID();
      let ids = it.block_ids;
      if (!ids.length && claimWindow) ids = blocksInWindow(db, user, it).map((b) => b.id);
      const own = ids.map((b) => db.prepare('SELECT * FROM time_blocks WHERE id = ? AND user_id = ? AND entry_id IS NULL').get(b, user.id)).filter(Boolean);
      const span = own.length ? [Math.min(...own.map((b) => b.started_at)), Math.max(...own.map((b) => b.ended_at))] : [null, null];
      db.prepare(
        `INSERT INTO time_entries (id, user_id, day, ticket_ref, ticket_title, client, minutes, description, started_at, ended_at, status, created_at, origin, start_hm, end_hm, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
      ).run(id, user.id, it.day, it.ticket_ref, it.ticket_title, it.client, it.minutes, it.description, span[0], span[1], now, origin, it.start_hm, it.end_hm, now);
      const upd = db.prepare('UPDATE time_blocks SET entry_id = ? WHERE id = ? AND user_id = ? AND entry_id IS NULL');
      for (const b of own) upd.run(id, b.id, user.id);
      out.push(publicEntry(db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id)));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return out;
}

/** Cambia un borrador (o una imputación que falló, para reintentarla). Lo imputado no se toca: Gestión no deja cambiarlo. */
export function updateDraft(db, user, id, patch = {}, { now = Date.now() } = {}) {
  const e = db.prepare('SELECT * FROM time_entries WHERE id = ? AND user_id = ?').get(id, user.id);
  if (!e) throw new TimeError('No encontrado', 404);
  if (!['draft', 'failed'].includes(e.status)) throw new TimeError(e.status === 'applied' ? 'Ya está imputado en Gestión: allí no se puede cambiar desde Teamit' : 'Se está imputando ahora mismo', 409);
  const merged = { day: e.day, ticket_ref: e.ticket_ref, ticket_title: e.ticket_title, client: e.client, minutes: e.minutes, start_hm: e.start_hm, end_hm: e.end_hm, description: e.description };
  for (const k of Object.keys(merged)) if (k in patch) merged[k] = patch[k];
  // Si cambia la franja y no se dicen los minutos, salen de la franja nueva.
  if (('start_hm' in patch || 'end_hm' in patch) && !('minutes' in patch) && normHm(merged.start_hm) && normHm(merged.end_hm)) merged.minutes = undefined;
  if ('start_hm' in patch && !normHm(patch.start_hm)) { merged.start_hm = ''; merged.end_hm = ''; }
  const it = cleanItem(merged, { today: dayOf(now) });
  db.prepare(`UPDATE time_entries SET day = ?, ticket_ref = ?, ticket_title = ?, client = ?, minutes = ?, start_hm = ?, end_hm = ?, description = ?, updated_at = ?
    WHERE id = ? AND user_id = ? AND status IN ('draft', 'failed')`).run(it.day, it.ticket_ref, it.ticket_title, it.client, it.minutes, it.start_hm, it.end_hm, it.description, now, id, user.id);
  // Lo que retoca antes de imputar: una señal para «Lo que sé de ti» (antes y después, corto).
  if (it.minutes !== e.minutes || it.description !== e.description || it.client !== e.client) {
    recordSignal(db, user, { domain: 'imputacion', kind: 'draft_edited', subject: it.client || e.client, ref: id,
      data: { before: { minutes: e.minutes, description: e.description.slice(0, 120), client: e.client }, after: { minutes: it.minutes, description: it.description.slice(0, 120), client: it.client } } });
  }
  return publicEntry(db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id));
}

/**
 * ¿Ya hay una imputación igual? Mismo día, ticket y minutos (y la misma hora de inicio si las dos la tienen), ya imputada o
 * imputándose desde Teamit, o en la copia de Gestión. Evita imputar dos veces lo mismo (doble clic, reintento, chat y calendario…).
 */
export function duplicateOf(db, user, e) {
  const sameStart = (x) => !x.start_hm || !e.start_hm || x.start_hm === e.start_hm;
  const t = db.prepare("SELECT * FROM time_entries WHERE user_id = ? AND id != ? AND day = ? AND ticket_ref = ? AND minutes = ? AND status IN ('applied', 'running')")
    .all(user.id, e.id ?? '', e.day, e.ticket_ref, e.minutes).find(sameStart);
  if (t) return { where: 'Teamit', status: t.status, id: t.id };
  const paired = new Set(db.prepare("SELECT id FROM time_entries WHERE user_id = ? AND day = ? AND ticket_ref = ? AND status = 'applied'").all(user.id, e.day, e.ticket_ref).map((x) => x.id));
  const g = db.prepare('SELECT * FROM time_gestion_entries WHERE user_id = ? AND day = ? AND ticket_ref = ? AND minutes = ?').all(user.id, e.day, e.ticket_ref, e.minutes).filter(sameStart);
  // Las de Gestión que ya son la copia de una imputación hecha desde Teamit cuentan como esa (ya se habría encontrado arriba).
  if (g.length > paired.size) return { where: 'Gestión', status: 'applied', id: g[0].id };
  return null;
}

/**
 * Imputa borradores (o reintenta los que fallaron), como la persona: su clic es la aprobación. Cada uno por separado y
 * reservado antes de llamar al conector (dos clics a la vez no imputan dos veces). Si hay una imputación igual, no se hace
 * salvo que se pida «Imputar igualmente» (force). Queda en el registro de auditoría.
 */
export async function imputeDrafts(db, user, body = {}, { caller, now = Date.now(), target: forced = null } = {}) {
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((x) => typeof x === 'string'))].slice(0, 100) : [];
  if (!ids.length) throw new TimeError('Indica qué imputar', 400);
  const rows = ids.map((id) => db.prepare('SELECT * FROM time_entries WHERE id = ? AND user_id = ?').get(id, user.id));
  if (rows.some((r) => !r)) throw new TimeError('No encontrado', 404);
  const { target, missing } = forced ? { target: forced, missing: null } : timeTarget(db);
  if (!target) throw Object.assign(new TimeError(missing.reason, 409), { missing });
  const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.connector_id);
  const spec = TIME_TOOLS.find((t) => t.tool === target.tool);
  const force = body.force === true;
  const results = [];
  for (const e of rows) {
    const base = { entry_id: e.id, ticket_ref: e.ticket_ref, minutes: e.minutes, day: e.day };
    if (!['draft', 'failed'].includes(e.status)) { results.push({ ...base, status: 'skipped', error: e.status === 'applied' ? 'Ya está imputado' : 'Se está imputando ahora mismo' }); continue; }
    if (!REF_RE.test(e.ticket_ref)) { results.push({ ...base, status: 'skipped', error: 'Falta el número del ticket' }); continue; }
    const dup = force ? null : duplicateOf(db, user, e);
    if (dup) { results.push({ ...base, status: 'skipped', duplicate: true, error: `Ya hay una imputación igual en ${dup.where} (#${e.ticket_ref}, ${fmtMinutes(e.minutes)}, ${e.day}). Si de verdad es otra, usa «Imputar igualmente».` }); continue; }
    const description = e.description || (e.ticket_title ? `Trabajo en: ${e.ticket_title}` : 'Trabajo en el ticket');
    const args = spec.args({ ticket_ref: e.ticket_ref, description, minutes: e.minutes, day: e.day, window: e.start_hm && e.end_hm ? [e.start_hm, e.end_hm] : null });
    const claim = db.prepare(`UPDATE time_entries SET status = 'running', connector_id = ?, connector_name = ?, tool = ?, arguments = ?, error = '', updated_at = ?
      WHERE id = ? AND user_id = ? AND status IN ('draft', 'failed')`).run(connector.id, connector.name, target.tool, JSON.stringify(args), now, e.id, user.id);
    if (Number(claim.changes) !== 1) { results.push({ ...base, status: 'skipped', error: 'Se está imputando ahora mismo' }); continue; }
    let status = 'applied', result = '', error = '';
    const t0 = Date.now();
    try {
      const r = await caller({ connector, tool: target.tool, args });
      result = clip(r.output, 2000);
      if (!r.ok) { status = 'failed'; error = clip(r.output, 300) || 'El conector devolvió un error'; }
      else if (r.exact === false) result = clip(`Aviso: el conector no usó exactamente los argumentos previstos (${JSON.stringify(r.args).slice(0, 300)}). ${result}`, 2000);
    } catch (err) {
      status = 'failed';
      error = clip(err.message, 300);
    }
    db.prepare('UPDATE time_entries SET status = ?, result = ?, error = ?, decided_at = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(status, result, error, Date.now(), Date.now(), e.id, user.id);
    logEvent(db, {
      actor: `user:${user.username}`, type: 'time_imputed', entity_type: 'time_entry', entity_id: e.id,
      detail: { ticket: e.ticket_ref, minutes: e.minutes, day: e.day, connector: connector.name, tool: target.tool, status, origin: e.origin, ms: Date.now() - t0 },
    });
    results.push({ ...base, status, error });
    if (status === 'applied') recordSignal(db, user, { domain: 'imputacion', kind: 'imputed', subject: e.client, ref: e.id, data: { minutes: e.minutes, description: e.description.slice(0, 200), origin: e.origin, edited: e.updated_at != null && e.updated_at > e.created_at } });
  }
  return { target, results, undo_note: `${target.system} no deja borrar ni cambiar una imputación desde Teamit: si te equivocas, corrígela en ${target.system}.` };
}

/* ---------- «Mis imputaciones»: la lista con filtros, y el CSV ---------- */

/** Todas sus imputaciones de un rango: de Gestión (copia) y de Teamit (borradores, imputadas, fallidas), sin repetir. */
export function listEntries(db, user, { from, to, client = '', ticket = '', source = '', status = '' } = {}) {
  validRange(from, to);
  const teamit = db.prepare(`SELECT * FROM time_entries WHERE user_id = ? AND day >= ? AND day <= ? AND status IN (${ACTIVE.map(() => '?').join(', ')})`).all(user.id, from, to, ...ACTIVE);
  const gestion = db.prepare('SELECT * FROM time_gestion_entries WHERE user_id = ? AND day >= ? AND day <= ?').all(user.id, from, to);
  const pairs = pairEntries(teamit, gestion);
  const pairedG = new Map([...pairs].map(([eid, g]) => [g.id, eid]));
  let rows = [
    ...gestion.map((g) => ({ id: `g:${g.id}`, source: 'gestion', via_teamit: pairedG.has(g.id), entry_id: pairedG.get(g.id) ?? null, day: g.day, start_hm: g.start_hm, end_hm: g.end_hm,
      ticket_ref: g.ticket_ref, ticket_title: g.ticket_title, client: g.client, minutes: g.minutes, note: g.note, status: 'applied', origin: pairedG.has(g.id) ? (teamit.find((e) => e.id === pairedG.get(g.id))?.origin ?? '') : '', error: '', remote: g.remote == null ? null : !!g.remote })),
    ...teamit.filter((e) => !pairs.has(e.id)).map((e) => ({ id: e.id, source: 'teamit', via_teamit: true, entry_id: e.id, day: e.day, start_hm: e.start_hm, end_hm: e.end_hm,
      ticket_ref: e.ticket_ref, ticket_title: e.ticket_title, client: e.client, minutes: e.minutes, note: e.description, status: e.status, origin: e.origin, error: e.error, remote: null })),
  ];
  const c = fold(client), t = String(ticket ?? '').replace(/^#/, '').trim();
  if (c) rows = rows.filter((r) => fold(r.client).includes(c));
  if (t) rows = rows.filter((r) => r.ticket_ref.includes(t) || fold(r.ticket_title).includes(fold(t)));
  if (source === 'gestion') rows = rows.filter((r) => r.source === 'gestion');
  if (source === 'teamit') rows = rows.filter((r) => r.via_teamit);
  if (status === 'imputed') rows = rows.filter((r) => ['applied', 'exported'].includes(r.status));
  else if (status) rows = rows.filter((r) => r.status === status);
  return rows.sort((a, b) => b.day.localeCompare(a.day) || (a.start_hm || '99').localeCompare(b.start_hm || '99') || a.ticket_ref.localeCompare(b.ticket_ref));
}

const csvCell = (v) => { const s = String(v ?? ''); return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const SOURCE_TEXT = { gestion: 'Gestión', teamit: 'Teamit' };
const STATUS_TEXT = { applied: 'Imputado', exported: 'Exportado', draft: 'Borrador', failed: 'Falló', running: 'Imputando' };

/** CSV (punto y coma y BOM, como lo abre Excel en español). */
export function entriesCsv(rows) {
  const out = [['fecha', 'dia', 'inicio', 'fin', 'ticket', 'asunto', 'cliente', 'minutos', 'horas', 'origen', 'estado', 'nota']];
  for (const r of rows) {
    out.push([r.day, dayName(r.day), r.start_hm, r.end_hm, r.ticket_ref, r.ticket_title, r.client, r.minutes, (r.minutes / 60).toFixed(2).replace('.', ','),
      r.source === 'gestion' && r.via_teamit ? 'Gestión (desde Teamit)' : SOURCE_TEXT[r.source] ?? r.source, STATUS_TEXT[r.status] ?? r.status, r.note]);
  }
  return '﻿' + out.map((r) => r.map(csvCell).join(';')).join('\r\n');
}

/* ---------- preguntas cortas: lo registrado sin ticket y los huecos ---------- */

const QUESTION_DAYS = 7;

/** Tramos de actividad sin ticket (15 minutos o más) de un día: lo que se pregunta. */
function unassignedRuns(blocks) {
  const runs = [];
  for (const b of [...blocks].sort((a, c) => a.started_at - c.started_at)) {
    if (b.entry_id || b.ticket_ref || b.label === PERSONAL) continue;
    const last = runs.at(-1);
    if (last && b.started_at - last.ended_at <= 10 * 60_000 && (last.client || '') === (b.client || '')) {
      last.ended_at = Math.max(last.ended_at, b.ended_at); last.ms += b.ended_at - b.started_at; last.blocks.push(b);
      continue;
    }
    runs.push({ started_at: b.started_at, ended_at: b.ended_at, ms: b.ended_at - b.started_at, client: b.client || '', blocks: [b] });
  }
  return runs.filter((r) => r.ms >= 15 * 60_000);
}

/**
 * La siguiente pregunta (una sola): primero lo registrado sin ticket («El martes de 10:00 a 11:30 estuviste en Outlook y Teams
 * sin ticket: ¿a qué lo imputo?»), luego los días que no llegan al objetivo. `skip`: las que la persona ha pasado en esta sesión.
 */
export function nextQuestion(db, user, { now = Date.now(), skip = [] } = {}) {
  const today = dayOf(now);
  const settings = getSettings(db, user.id);
  const skipped = new Set([...settings.dismissed_gaps, ...(Array.isArray(skip) ? skip : [])]);
  const from = shiftDay(today, -(QUESTION_DAYS - 1));
  const [start] = dayRange(from);
  const blocks = db.prepare('SELECT * FROM time_blocks WHERE user_id = ? AND started_at >= ? AND ended_at <= ? ORDER BY started_at').all(user.id, start, now);
  const questions = [];
  for (const day of daysBetween(from, today).reverse()) {
    for (const r of unassignedRuns(blocks.filter((b) => dayOf(b.started_at) === day)).reverse()) {
      const key = `b:${r.blocks[0].id}`;
      if (skipped.has(key)) continue;
      const apps = new Map();
      for (const b of r.blocks) apps.set(appOf(b.app), (apps.get(appOf(b.app)) ?? 0) + b.ended_at - b.started_at);
      const names = [...new Set([...apps].sort((a, b) => b[1] - a[1]).map(([a]) => appName(a)))].slice(0, 2);
      const where = names.length > 1 ? `${names[0]} y ${names[1]}` : names[0] ?? 'el equipo';
      const when = `${dayWord(day, today)} de ${hhmm(r.started_at)} a ${hhmm(r.ended_at)}`;
      const minutes = Math.round(r.ms / 60_000);
      const sugg = rankAlternatives(db, user, { now: r.ended_at, limit: 4 })
        .filter((t) => !r.client || !t.client || fold(t.client) === fold(r.client)).slice(0, 3);
      questions.push({
        key, kind: 'blocks', day, start_hm: hhmm(r.started_at), end_hm: hhmm(r.ended_at), minutes, client: r.client, block_ids: r.blocks.map((b) => b.id),
        text: `${when.charAt(0).toUpperCase()}${when.slice(1)} estuviste en ${where}${r.client ? ` con ${r.client}` : ''} sin ticket (${fmtMinutes(minutes)}): ¿a qué lo imputo?`,
        note: describe(r.blocks),
        options: sugg.map((t) => ({ ticket_ref: t.ticket_ref, ticket_title: t.ticket_title, client: t.client, label: `#${t.ticket_ref}${t.ticket_title ? ` · ${clip(t.ticket_title, 40)}` : ''}` })),
        can_create: true,
      });
    }
  }
  if (!questions.length) {
    // Días pasados de esta semana y la anterior que no llegan al objetivo (hoy, solo a partir de las 17:00).
    const late = new Date(now).getHours() >= 17;
    const cal = calendarView(db, user, { from, to: today, now });
    for (const d of [...cal.days].reverse()) {
      if (d.target_min <= 0 || (d.today && !late)) continue;
      const missing = d.target_min - d.imputed_min - d.draft_min;
      const key = `d:${d.day}`;
      if (missing < 30 || skipped.has(key)) continue;
      questions.push({
        key, kind: 'gap', day: d.day, minutes: missing, options: [],
        text: `${dayWord(d.day, today).replace(/^./, (c) => c.toUpperCase())} te faltan ${fmtMinutes(missing)} (llevas ${fmtMinutes(d.imputed_min + d.draft_min)} de ${fmtMinutes(d.target_min)}). ¿Qué más hiciste?`,
      });
    }
  }
  return { question: questions[0] ?? null, remaining: Math.max(0, questions.length - 1) };
}

/**
 * Respuesta a una pregunta: un ticket (los ratos se asignan, se aprende el título y queda un borrador con la nota), «No
 * imputar» (queda revisado) o «Personal». Para los huecos: «No hace falta» (no se vuelve a preguntar).
 */
export function answerQuestion(db, user, body = {}, { now = Date.now() } = {}) {
  const key = clip(body.key, 120);
  if (!/^[bd]:/.test(key)) throw new TimeError('Pregunta no válida', 400);
  const action = ['ticket', 'skip', 'personal'].includes(body.action) ? body.action : 'ticket';
  const remember = () => { const s = getSettings(db, user.id); saveSettings(db, user.id, { dismissed_gaps: [...s.dismissed_gaps, key] }); };
  if (key.startsWith('d:')) {
    if (action !== 'skip') throw new TimeError('Para un hueco, dime qué hiciste en «Ayúdame a imputar»', 400);
    remember();
    return { skipped: key };
  }
  const ids = Array.isArray(body.block_ids) ? [...new Set(body.block_ids.filter((x) => typeof x === 'string'))].slice(0, 500) : [];
  if (!ids.length) throw new TimeError('Indica qué ratos', 400);
  const rows = ids.map((id) => db.prepare('SELECT * FROM time_blocks WHERE id = ? AND user_id = ?').get(id, user.id));
  if (rows.some((r) => !r)) throw new TimeError('Bloque no encontrado', 404);
  if (rows.some((r) => r.entry_id)) throw new TimeError('Ese tiempo ya está revisado', 409);
  const day = dayOf(Math.min(...rows.map((r) => r.started_at)));
  if (action === 'skip') {
    skipItems(db, user, { items: [{ day, block_ids: ids, label: 'No imputar' }] });
    return { skipped: key };
  }
  if (action === 'personal') {
    assignBlocks(db, user, { block_ids: ids, label: PERSONAL, scope: 'none' }, { now });
    return { personal: key };
  }
  const ref = clip(body.ticket_ref, 12).replace(/^#/, '');
  if (!REF_RE.test(ref)) throw new TimeError('Elige un ticket (su número)', 400);
  assignBlocks(db, user, { block_ids: ids, ticket_ref: ref, ticket_title: body.ticket_title, client: body.client, scope: body.learn === false ? 'none' : 'title' }, { now });
  const started = Math.min(...rows.map((r) => r.started_at)), ended = Math.max(...rows.map((r) => r.ended_at));
  const measured = rows.reduce((a, r) => a + r.ended_at - r.started_at, 0) / 60_000;
  const minutes = Math.round(Number(body.minutes)) || roundMinutes(measured) || Math.max(1, Math.round(measured));
  const [draft] = createDrafts(db, user, [{
    day, ticket_ref: ref, ticket_title: body.ticket_title, client: body.client, minutes, start_hm: hhmm(started), end_hm: hhmm(ended),
    description: clip(body.note, 2000) || describe(rows), block_ids: ids,
  }], { origin: 'assistant', now });
  return { draft };
}

/** Las semanas que cubre un mes (para la vista de mes): del lunes de la primera al domingo de la última. */
export function monthRange(day) {
  const [y, m] = day.split('-').map(Number);
  const first = `${y}-${pad(m)}-01`;
  const last = dayOf(new Date(y, m, 0).getTime());
  return [weekOf(first)[0], weekOf(last)[6]];
}
