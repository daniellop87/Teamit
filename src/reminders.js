import { randomUUID } from 'node:crypto';
import { RunError } from './errors.js';
import { logEvent } from './events.js';
import { REPEATS, describeDue, nextOccurrence, parseWhen } from './reminder_dates.js';

/**
 * Recordatorios: lo que una persona tiene que revisar o hacer, con fecha o sin ella.
 *
 *  - Son de esa persona y solo de ella: todas las consultas van por su user_id (ni un administrador ve los de otra).
 *  - Los crea ella (a mano, con una frase como «mañana a las 10 llamar a Vytrus», o diciéndole «recuérdame…» al IT Manager)
 *    o los sugiere Teamit al leer sus incidencias, su correo o sus vigilancias (ver reminder_detect.js). Una sugerencia no
 *    avisa de nada hasta que la persona la acepta, salvo que haya elegido «Apuntar solo» para ese origen.
 *  - Cuando llega la hora, avisa UNA vez por fecha (notified_at): sale en la Bandeja y en la mano del escritorio con su
 *    propio aspecto (campana, «Recordatorio»), nunca con la luz roja de lo urgente salvo que esté vencido y marcado como
 *    importante. Posponerlo cambia la fecha y vuelve a avisar en la nueva.
 *  - Los que se repiten (cada día, cada semana, cada mes, de lunes a viernes) pasan a la siguiente fecha al marcarlos hechos.
 *  - No crean incidencias: las incidencias solo se crean con el conector de Gestión, desde su sitio.
 */

export class ReminderError extends RunError {}

export const SOURCES = ['manual', 'ticket', 'email', 'connector', 'chat'];
export const STATUSES = ['suggested', 'active', 'done', 'dismissed'];
export const DETECT_SOURCES = ['ticket', 'email', 'connector'];
export const SOURCE_MODES = ['suggest', 'auto', 'off'];
export const TITLE_MAX = 200;
export const NOTE_MAX = 2000;
export const MAX_PER_USER = 2000;
export const MAX_SNOOZE_DAYS = 365;
const DAY = 86_400_000;

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, n);
const json = (s, f) => { try { return s ? JSON.parse(s) : f; } catch { return f; } };
const startOf = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const at9 = (ms) => { const d = new Date(ms); d.setHours(9, 0, 0, 0); return d.getTime(); };
const addDays = (ms, n) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };
const okLink = (s) => { const v = clip(s, 600); return /^(https:\/\/|#\/)/.test(v) ? v : ''; };

/** El grupo de la lista: vencidos, hoy, mañana, esta semana (hasta el domingo), más adelante o sin fecha. */
export function groupOf(r, now = Date.now()) {
  if (r.due_at == null) return 'none';
  const today = startOf(now);
  if (r.due_at < (r.all_day ? today : now)) return 'overdue';
  const d = Math.round((startOf(r.due_at) - today) / DAY);
  if (d <= 0) return 'today';
  if (d === 1) return 'tomorrow';
  const toSunday = (7 - new Date(now).getDay()) % 7;
  return d <= toSunday ? 'week' : 'later';
}
export const GROUPS = [['overdue', 'Vencidos'], ['today', 'Hoy'], ['tomorrow', 'Mañana'], ['week', 'Esta semana'], ['later', 'Más adelante'], ['none', 'Sin fecha']];

export function publicReminder(r, now = Date.now()) {
  if (!r) return null;
  return {
    id: r.id, title: r.title, note: r.note, due_at: r.due_at ?? null, all_day: !!r.all_day, repeat: r.repeat, important: !!r.important,
    source: r.source, source_key: r.source_key, source_ref: r.source_ref, source_label: r.source_label, source_link: r.source_link,
    reason: r.reason, status: r.status, created_by: r.created_by, notified_at: r.notified_at ?? null, snooze_count: r.snooze_count,
    done_at: r.done_at ?? null, created_at: r.created_at, updated_at: r.updated_at,
    when: describeDue(r.due_at, !!r.all_day, r.repeat, now), group: groupOf(r, now),
    overdue: r.status === 'active' && r.due_at != null && r.due_at < (r.all_day ? startOf(now) : now),
  };
}

function own(db, user, id) {
  const r = db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').get(String(id ?? ''), user.id);
  // De otra persona: como si no existiera.
  if (!r) throw new ReminderError('Recordatorio no encontrado', 404);
  return r;
}
const audit = (db, user, type, r, detail = {}) => logEvent(db, {
  actor: user ? `user:${user.username}` : 'system', type, entity_type: 'reminder', entity_id: r.id,
  // Son privados: al registro solo va de dónde sale, nunca el título ni la nota.
  detail: { source: r.source, ...detail },
});

function validTime(v, field = 'due_at') {
  if (v == null || v === '') return null;
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t) || t < Date.UTC(2000, 0, 1) || t > Date.now() + 20 * 365 * DAY) throw new ReminderError(`${field} no es una fecha válida`, 400);
  return Math.round(t);
}

/** Lo que llega de la pantalla (o del detector), validado. partial: solo lo que venga. */
function fields(body = {}, { partial = false } = {}) {
  const out = {};
  if (!partial || body.title !== undefined) {
    const t = clip(body.title, TITLE_MAX + 1);
    if (!t) throw new ReminderError('Escribe qué tienes que recordar', 400);
    if (t.length > TITLE_MAX) throw new ReminderError(`El título no puede pasar de ${TITLE_MAX} caracteres`, 400);
    out.title = t;
  }
  if (!partial || body.note !== undefined) out.note = clip(body.note, NOTE_MAX);
  if (!partial || body.due_at !== undefined) out.due_at = validTime(body.due_at);
  if (!partial || body.all_day !== undefined) out.all_day = body.all_day ? 1 : 0;
  if (!partial || body.repeat !== undefined) {
    const rp = body.repeat ?? 'none';
    if (!REPEATS.includes(rp)) throw new ReminderError('Repetición no válida', 400);
    out.repeat = rp;
  }
  if (!partial || body.important !== undefined) out.important = body.important ? 1 : 0;
  if (out.repeat && out.repeat !== 'none' && out.due_at === null && !partial) throw new ReminderError('Para repetirlo hace falta una fecha', 400);
  return out;
}

/**
 * Crea un recordatorio. opts.source (manual por defecto), opts.status (active o suggested), opts.created_by (user o agent).
 * Con source_key, si ya existe uno de ese origen para esa persona, no se repite: devuelve { reminder, duplicate: true }.
 */
export function createReminder(db, user, body = {}, { now = Date.now(), source = 'manual', status = 'active', createdBy = 'user', quiet = false } = {}) {
  if (!user?.id) throw new ReminderError('No has iniciado sesión', 401);
  if (!SOURCES.includes(source)) throw new ReminderError('Origen no válido', 400);
  if (!['active', 'suggested'].includes(status)) throw new ReminderError('Estado no válido', 400);
  const f = fields(body);
  const key = clip(body.source_key, 200);
  if (key) {
    const dup = db.prepare('SELECT * FROM reminders WHERE user_id = ? AND source = ? AND source_key = ?').get(user.id, source, key);
    if (dup) return { reminder: publicReminder(dup, now), duplicate: true };
  }
  if (Number(db.prepare('SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?').get(user.id).n) >= MAX_PER_USER) {
    throw new ReminderError(`Como mucho ${MAX_PER_USER} recordatorios: borra los que ya no necesites`, 409);
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO reminders (id, user_id, title, note, due_at, all_day, repeat, important, source, source_key, source_ref, source_label, source_link,
       reason, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, user.id, f.title, f.note, f.due_at, f.all_day, f.repeat, f.important, source, key, clip(body.source_ref, 120), clip(body.source_label, 120),
    okLink(body.source_link), clip(body.reason, 300), status, createdBy === 'agent' ? 'agent' : 'user', now, now);
  const r = db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
  if (!quiet) audit(db, user, status === 'suggested' ? 'reminder_suggested' : 'reminder_created', r, { by: r.created_by });
  return { reminder: publicReminder(r, now), duplicate: false };
}

export function updateReminder(db, user, id, body = {}, { now = Date.now() } = {}) {
  const r = own(db, user, id);
  const f = fields(body, { partial: true });
  const next = { ...r, ...f };
  if (next.repeat !== 'none' && next.due_at == null) throw new ReminderError('Para repetirlo hace falta una fecha', 400);
  // Otra fecha: vuelve a avisar cuando llegue.
  const notified = f.due_at !== undefined && f.due_at !== r.due_at ? null : r.notified_at;
  const status = body.status === 'active' && ['done', 'dismissed'].includes(r.status) ? 'active' : r.status;
  db.prepare('UPDATE reminders SET title = ?, note = ?, due_at = ?, all_day = ?, repeat = ?, important = ?, notified_at = ?, status = ?, done_at = ?, updated_at = ? WHERE id = ?')
    .run(next.title, next.note, next.due_at, next.all_day, next.repeat, next.important, notified, status, status === 'active' ? null : r.done_at, now, r.id);
  const out = db.prepare('SELECT * FROM reminders WHERE id = ?').get(r.id);
  audit(db, user, 'reminder_updated', out, { fields: Object.keys(f) });
  return publicReminder(out, now);
}

export function deleteReminder(db, user, id) {
  const r = own(db, user, id);
  // Lo detectado se queda descartado (para no volver a sugerirlo); lo demás se borra.
  if (r.source_key) db.prepare("UPDATE reminders SET status = 'dismissed', updated_at = ? WHERE id = ?").run(Date.now(), r.id);
  else db.prepare('DELETE FROM reminders WHERE id = ?').run(r.id);
  audit(db, user, 'reminder_deleted', r);
  return { deleted: r.id };
}

/** Hecho. Si se repite, pasa a la siguiente fecha (y vuelve a avisar entonces). */
export function completeReminder(db, user, id, { now = Date.now() } = {}) {
  const r = own(db, user, id);
  if (r.status !== 'active') throw new ReminderError(r.status === 'suggested' ? 'Primero acepta la sugerencia' : 'Este recordatorio ya no está pendiente', 409);
  const next = r.repeat !== 'none' ? nextOccurrence(r.due_at, r.repeat, Math.max(now, r.due_at ?? now)) : null;
  if (next != null) db.prepare('UPDATE reminders SET due_at = ?, notified_at = NULL, snooze_count = 0, updated_at = ? WHERE id = ?').run(next, now, r.id);
  else db.prepare("UPDATE reminders SET status = 'done', done_at = ?, updated_at = ? WHERE id = ?").run(now, now, r.id);
  const out = db.prepare('SELECT * FROM reminders WHERE id = ?').get(r.id);
  audit(db, user, 'reminder_done', out, next != null ? { next: new Date(next).toISOString() } : {});
  return publicReminder(out, now);
}

/** Cuándo vuelve con cada atajo de «Posponer». */
export function snoozeTarget(preset, now = Date.now()) {
  if (preset === '1h') return now + 3_600_000;
  if (preset === '3h') return now + 3 * 3_600_000;
  if (preset === 'tomorrow') return at9(addDays(now, 1));
  if (preset === 'monday') { const d = new Date(now); return at9(addDays(now, ((8 - d.getDay()) % 7) || 7)); }
  if (preset === 'week') return at9(addDays(now, 7));
  return null;
}
export const SNOOZE_PRESETS = [['1h', '1 hora'], ['tomorrow', 'Mañana 9:00'], ['monday', 'El lunes']];

/** «Posponer»: { preset: 1h | 3h | tomorrow | monday | week } o { until }. Cambia la fecha y vuelve a avisar en la nueva. */
export function snoozeReminder(db, user, id, body = {}, { now = Date.now() } = {}) {
  const r = own(db, user, id);
  if (r.status !== 'active') throw new ReminderError('Solo se pospone lo pendiente', 409);
  const t = body.preset ? snoozeTarget(body.preset, now) : validTime(body.until, 'until');
  if (t == null) throw new ReminderError('Elige cuándo te lo recuerdo', 400);
  if (t <= now + 30_000) throw new ReminderError('Elige un momento futuro', 400);
  if (t > now + MAX_SNOOZE_DAYS * DAY) throw new ReminderError('Como mucho se pospone un año', 400);
  db.prepare('UPDATE reminders SET due_at = ?, all_day = 0, notified_at = NULL, snooze_count = snooze_count + 1, updated_at = ? WHERE id = ?').run(t, now, r.id);
  const out = db.prepare('SELECT * FROM reminders WHERE id = ?').get(r.id);
  audit(db, user, 'reminder_snoozed', out, { until: new Date(t).toISOString() });
  return publicReminder(out, now);
}

/** Aceptar una sugerencia (se puede retocar la fecha o el título a la vez). */
export function acceptReminder(db, user, id, body = {}, { now = Date.now() } = {}) {
  const r = own(db, user, id);
  if (r.status !== 'suggested') throw new ReminderError('Esta sugerencia ya está decidida', 409);
  const f = fields(body, { partial: true });
  const n = { ...r, ...f };
  db.prepare("UPDATE reminders SET status = 'active', title = ?, note = ?, due_at = ?, all_day = ?, repeat = ?, important = ?, updated_at = ? WHERE id = ?")
    .run(n.title, n.note, n.due_at, n.all_day, n.repeat, n.important, now, r.id);
  const out = db.prepare('SELECT * FROM reminders WHERE id = ?').get(r.id);
  audit(db, user, 'reminder_accepted', out);
  return publicReminder(out, now);
}

export function dismissReminder(db, user, id, { now = Date.now() } = {}) {
  const r = own(db, user, id);
  if (!['suggested', 'active'].includes(r.status)) throw new ReminderError('Ya está decidido', 409);
  db.prepare("UPDATE reminders SET status = 'dismissed', updated_at = ? WHERE id = ?").run(now, r.id);
  const out = db.prepare('SELECT * FROM reminders WHERE id = ?').get(r.id);
  audit(db, user, 'reminder_dismissed', out);
  return publicReminder(out, now);
}

/** La lista de la sección: pendientes agrupados, sugerencias y lo hecho hace poco. */
export function listReminders(db, user, { now = Date.now() } = {}) {
  const rows = db.prepare(
    `SELECT * FROM reminders WHERE user_id = ? AND (status IN ('active', 'suggested') OR (status = 'done' AND done_at > ?))
     ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END, due_at, created_at LIMIT 1000`,
  ).all(user.id, now - 7 * DAY).map((r) => publicReminder(r, now));
  const active = rows.filter((r) => r.status === 'active');
  const groups = GROUPS.map(([id, label]) => ({ id, label, items: active.filter((r) => r.group === id) }));
  return {
    groups, suggestions: rows.filter((r) => r.status === 'suggested'), done: rows.filter((r) => r.status === 'done').sort((a, b) => b.done_at - a.done_at),
    counts: { active: active.length, overdue: groups[0].items.length, today: groups[1].items.length, suggested: rows.filter((r) => r.status === 'suggested').length },
    at: now,
  };
}

/**
 * Para el calendario: lo pendiente entre `from` y `to` (ms), con las repeticiones desplegadas (como mucho 400).
 * Cada elemento: { ...recordatorio, occurrence_at, repeated: true si es una repetición futura }.
 */
export function calendarRange(db, user, from, to, { now = Date.now() } = {}) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new ReminderError('Rango de fechas no válido', 400);
  if (to - from > 62 * DAY) throw new ReminderError('Como mucho dos meses de una vez', 400);
  const rows = db.prepare("SELECT * FROM reminders WHERE user_id = ? AND status IN ('active', 'done') AND due_at IS NOT NULL AND due_at < ? AND (due_at >= ? OR (status = 'active' AND repeat <> 'none'))")
    .all(user.id, to, from);
  const out = [];
  for (const r of rows) {
    const p = publicReminder(r, now);
    if (r.status === 'done') { if (r.due_at >= from) out.push({ ...p, occurrence_at: r.due_at, repeated: false }); continue; }
    let t = r.due_at;
    if (t < from) t = nextOccurrence(t, r.repeat, from - 1);
    let first = true;
    while (t != null && t < to && out.length < 400) {
      if (t >= from) out.push({ ...p, occurrence_at: t, repeated: !(first && t === r.due_at) });
      first = false;
      if (r.repeat === 'none') break;
      t = nextOccurrence(t, r.repeat, t);
    }
  }
  out.sort((a, b) => a.occurrence_at - b.occurrence_at);
  return { from, to, items: out };
}

/* ---------- ajustes ---------- */

const DEFAULT_SOURCES = { ticket: 'suggest', email: 'suggest', connector: 'suggest' };
export function getSettings(db, user, now = Date.now()) {
  let s = db.prepare('SELECT * FROM reminder_settings WHERE user_id = ?').get(user.id);
  if (!s) {
    db.prepare('INSERT INTO reminder_settings (user_id, sources, updated_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO NOTHING').run(user.id, JSON.stringify(DEFAULT_SOURCES), now);
    s = db.prepare('SELECT * FROM reminder_settings WHERE user_id = ?').get(user.id);
  }
  return {
    sources: { ...DEFAULT_SOURCES, ...json(s.sources, {}) }, waiting_days: s.waiting_days, soon_days: s.soon_days, every_min: s.every_min,
    self_name: s.self_name, last_detect_at: s.last_detect_at ?? null, last_status: s.last_status, last_error: s.last_error,
    spent_day: s.spent_day, spent_usd: s.spent_usd, spent_calls: s.spent_calls,
  };
}

export function saveSettings(db, user, body = {}, now = Date.now()) {
  const cur = getSettings(db, user, now);
  const sources = { ...cur.sources };
  for (const k of DETECT_SOURCES) if (body.sources && body.sources[k] !== undefined) {
    if (!SOURCE_MODES.includes(body.sources[k])) throw new ReminderError('Para cada origen: suggest, auto u off', 400);
    sources[k] = body.sources[k];
  }
  const int = (v, min, max, name) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new ReminderError(`${name} debe estar entre ${min} y ${max}`, 400);
    return n;
  };
  const waiting = int(body.waiting_days, 1, 60, 'Los días esperando al cliente') ?? cur.waiting_days;
  const soon = int(body.soon_days, 0, 30, 'Los días de antelación') ?? cur.soon_days;
  const every = int(body.every_min, 15, 24 * 60, 'Cada cuántos minutos') ?? cur.every_min;
  db.prepare('UPDATE reminder_settings SET sources = ?, waiting_days = ?, soon_days = ?, every_min = ?, updated_at = ? WHERE user_id = ?')
    .run(JSON.stringify(sources), waiting, soon, every, now, user.id);
  logEvent(db, { actor: `user:${user.username}`, type: 'reminder_settings', entity_type: 'reminder_settings', entity_id: user.id, detail: { sources } });
  return getSettings(db, user, now);
}

/* ---------- avisar cuando llega la hora ---------- */

/**
 * Los recordatorios cuya hora ha llegado y aún no han avisado: se marcan (una sola vez por fecha) y se registra
 * «reminder_due». La Bandeja y la mano del escritorio los enseñan a partir de entonces. Devuelve los ids que avisan ahora.
 */
export function notifyDue(db, now = Date.now()) {
  const due = db.prepare(
    "SELECT r.*, u.username FROM reminders r JOIN users u ON u.id = r.user_id WHERE r.status = 'active' AND r.due_at IS NOT NULL AND r.due_at <= ? AND r.notified_at IS NULL LIMIT 500",
  ).all(now);
  const mark = db.prepare('UPDATE reminders SET notified_at = ? WHERE id = ? AND notified_at IS NULL');
  const fired = [];
  for (const r of due) {
    if (Number(mark.run(now, r.id).changes) !== 1) continue;
    fired.push(r.id);
    logEvent(db, { actor: 'system', type: 'reminder_due', entity_type: 'reminder', entity_id: r.id, detail: { source: r.source, user: r.username } });
  }
  return fired;
}

/** El aspecto propio de un recordatorio en la Bandeja y en la mano: campana, «Recordatorio», Hecho · Posponer · Abrir. */
export function reminderInboxItems(db, user, now = Date.now()) {
  if (!user?.id) return [];
  const rows = db.prepare("SELECT * FROM reminders WHERE user_id = ? AND status = 'active' AND due_at IS NOT NULL AND due_at <= ? AND notified_at IS NOT NULL ORDER BY due_at LIMIT 30")
    .all(user.id, now);
  const items = rows.map((r) => {
    const p = publicReminder(r, now);
    const late = r.due_at < now - 3_600_000 && (!r.all_day || r.due_at < startOf(now));
    return {
      key: `reminder:${r.id}:${r.due_at}`, kind: 'reminder', id: r.id, reminder_card: true,
      // Lo de siempre es tranquilo; solo lo importante que ya ha vencido enciende lo urgente.
      severity: r.important && late ? 'urgent' : 'normal',
      who: { id: 'reminder', name: 'Recordatorio', title: '' }, title: r.title, body: r.note,
      tldr: p.when + (r.repeat !== 'none' ? '' : late ? ' · vencido' : ''), source_label: r.source_label, source: '',
      ask: r.reason || '', link: `#/recordatorios/${r.id}`, created_at: r.due_at, due_at: r.due_at, important: !!r.important,
      ...(r.source_link ? { source_link: r.source_link } : {}),
      actions: [
        { id: 'complete', label: 'Hecho', method: 'POST', path: `/api/reminders/${r.id}/done`, body: {}, primary: true },
        { id: 'postpone', label: 'Posponer', method: 'POST', path: `/api/reminders/${r.id}/snooze`, body: { preset: '1h' }, choicesLabel: '¿Cuándo te lo recuerdo?',
          choices: SNOOZE_PRESETS.map(([preset, label]) => ({ label, body: { preset } })) },
        { id: 'open', label: 'Abrir', method: 'OPEN', path: `#/recordatorios/${r.id}` },
      ],
    };
  });
  // Las sugerencias no interrumpen: una línea informativa con cuántas hay.
  const n = Number(db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE user_id = ? AND status = 'suggested'").get(user.id).n);
  if (n) {
    items.push({
      key: `reminder-suggest:${n}`, kind: 'reminder', id: 'suggestions', severity: 'info', reminder_card: true,
      who: { id: 'reminder', name: 'Recordatorio', title: '' }, title: n === 1 ? 'Teamit te sugiere un recordatorio' : `Teamit te sugiere ${n} recordatorios`,
      ask: 'Acéptalos con un clic o descártalos', body: '', link: '#/recordatorios', created_at: now,
      actions: [{ id: 'open', label: 'Revisar', method: 'OPEN', path: '#/recordatorios', primary: true }],
    });
  }
  return items;
}

/* ---------- «recuérdame…» en el chat ---------- */

// «Recuérdame qué dijimos» es una pregunta, no un recordatorio.
const ASKS = /^(?:recu[eé]rdame|recordarme)\s+(?:qu[eé]|cu[aá]l(?:es)?|c[oó]mo|qui[eé]n(?:es)?|d[oó]nde|cu[aá]ndo|cu[aá]nto|por\s*qu[eé]|lo\s+que|el\s+nombre|la\s+contrase)/i;
const INTENT = /^\s*(?:(?:oye|por\s+favor|porfa|teamit|it\s+manager)[,\s]+)*(?:recu[eé]rdame|recordarme|ap[uú]ntame\s+(?:un\s+)?recordatorio|crea(?:me)?\s+un\s+recordatorio|pon(?:me)?\s+un\s+recordatorio)\b/i;

/** ¿Es «recuérdame…»? Devuelve lo que se apuntaría ({ title, due_at, all_day, repeat }) o null. */
export function reminderIntent(text, now = Date.now()) {
  const t = String(text ?? '').trim();
  if (!INTENT.test(t) || t.length > 600) return null;
  const body = t.replace(/^\s*(?:(?:oye|por\s+favor|porfa|teamit|it\s+manager)[,\s]+)*/i, '');
  if (ASKS.test(body) || /\?\s*$/.test(t)) return null;
  const p = parseWhen(body.replace(/^(?:ap[uú]ntame|crea(?:me)?|pon(?:me)?)\s+(?:un\s+)?recordatorio\s*(?:para|de|:)?\s*/i, 'recuérdame '), now);
  if (!p.title) return null;
  return { title: p.title.slice(0, TITLE_MAX), due_at: p.due_at, all_day: p.all_day, repeat: p.due_at == null ? 'none' : p.repeat };
}

/**
 * El gancho del chat: si la persona le dice «recuérdame…» al IT Manager, se apunta en Recordatorios sin pasar por el modelo
 * y se contesta en la conversación con la fecha entendida. Devuelve el recordatorio o null (el chat sigue como siempre).
 */
export function chatReminder(db, conv, text, now = Date.now()) {
  const want = reminderIntent(text, now);
  if (!want || !conv?.created_by) return null;
  const user = db.prepare('SELECT id, username FROM users WHERE username = ?').get(conv.created_by);
  if (!user) return null;
  const { reminder } = createReminder(db, user, { ...want, source_ref: conv.id, source_label: 'Chat con el IT Manager', source_link: `#/conversacion/${conv.id}` }, { now, source: 'chat' });
  const reply = `Apuntado en Recordatorios: **${reminder.title}**. ${reminder.due_at == null ? 'Sin fecha: no te avisaré a ninguna hora, lo tienes en la lista.' : `Te aviso ${lowerFirst(reminder.when)}.`} Puedes cambiarlo o posponerlo en [Recordatorios](#/recordatorios/${reminder.id}).`;
  const ins = db.prepare('INSERT INTO chat_messages (id, conversation_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)');
  ins.run(randomUUID(), conv.id, 'user', String(text).slice(0, 8000), now);
  ins.run(randomUUID(), conv.id, 'assistant', reply, now + 1);
  const title = conv.title === 'Nueva conversación' ? (String(text).length > 60 ? `${String(text).slice(0, 57)}…` : String(text)) : conv.title;
  db.prepare("UPDATE chat_conversations SET title = ?, status = 'idle', updated_at = ? WHERE id = ?").run(title, now + 1, conv.id);
  return reminder;
}
const lowerFirst = (s) => (/^(Hoy|Mañana|Ayer)/.test(s) ? s[0].toLowerCase() + s.slice(1) : `el ${s[0].toLowerCase()}${s.slice(1)}`);
