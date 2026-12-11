import { recordSignal } from './userlearn.js';

/**
 * «¿Es mío?»: cada aviso es de la persona (mine) o del equipo (team). Solo lo suyo puede interrumpirla (tarjeta flotante,
 * tira, cuentas, notificaciones); lo del equipo queda en segundo plano (la sección «Del equipo» de la Bandeja y el
 * «Resumen del equipo» de cada mañana).
 *
 * La regla, en este orden (la primera que encaja):
 *   1. Asignado a la persona (mine true / owner_kind user)                        → mío
 *   2. Asignado a otra persona (mine false / owner_kind other)                    → del equipo
 *   3. Correo o mensaje de Teams dirigido a ella (Para, @mención, chat 1:1)        → mío      (to_me true)
 *   4. Una decisión que solo ella puede tomar                                     → mío      (needs_me true)
 *   5. Correo o mensaje que no va dirigido a ella (copia, lista)                   → del equipo (to_me false)
 *   6. Una observación sobre el equipo (carga de otros, lo parado de otros…)      → del equipo (about_team true)
 *   7. Sin dueño conocido: según la vigilancia: las «Mis …» → mío; las del equipo → del equipo.
 */

export const SCOPES = ['mine', 'team'];
export const LEVELS = ['mine', 'approval', 'all'];
export const DEFAULT_LEVEL = 'mine';
export const DEFAULT_DIGEST_TIME = '08:30';
export const NOISE_COUNT = 3;
export const NOISE_DAYS = 7;
const DAY = 86_400_000;

/** Las vigilancias de serie y de quién es lo que encuentran. */
export const TEMPLATE_KIND = { correo: 'mine', tickets: 'mine', reuniones: 'mine', tecnicos: 'team', proyectos: 'team' };
const TEMPLATE_NAMES = { 'mi correo': 'mine', 'mis tickets': 'mine', 'mis reuniones': 'mine', 'tickets de mi equipo': 'team', 'proyectos y tareas': 'team' };
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** De quién es lo que vigila una vigilancia: 'mine' («Mis …» y las personales) o 'team' (las del equipo). */
export function watchKind(w) {
  if (w && SCOPES.includes(w.kind)) return w.kind;
  const name = fold(w?.name);
  if (TEMPLATE_NAMES[name]) return TEMPLATE_NAMES[name];
  if (/^(mi|mis|my)\b/.test(name)) return 'mine';
  if (/\b(equipo|tecnicos|empleados|companeros|de todos|del resto|team|proyectos)\b/.test(name)) return 'team';
  return 'mine';
}

/** «Esta vigilancia me interrumpe»: lo elegido o, si no se ha tocado, lo de serie (encendido en las «Mis …»). */
export const watchInterrupts = (w) => (w?.interrupts === 0 || w?.interrupts === 1 ? w.interrupts === 1 : watchKind(w) === 'mine');

const isMsg = (b) => ['outlook', 'teams'].includes(b.source) || ['correo', 'mensaje'].includes(b.evidence?.kind);

/** La regla de arriba. Devuelve { scope, why } (why: el motivo, en castellano, para la pantalla). */
export function classify(brief, watch) {
  const b = brief && typeof brief === 'object' ? brief : {};
  if (b.mine === true || b.owner_kind === 'user') return { scope: 'mine', why: 'Asignado a ti' };
  if (b.mine === false || b.owner_kind === 'other') return { scope: 'team', why: b.owner ? `De ${b.owner}` : 'De otra persona' };
  if (isMsg(b) && b.to_me === true) return { scope: 'mine', why: 'Te escriben a ti' };
  if (b.needs_me === true) return { scope: 'mine', why: 'Solo lo puedes decidir tú' };
  if (isMsg(b) && b.to_me === false) return { scope: 'team', why: 'No va dirigido a ti' };
  if (b.about_team === true) return { scope: 'team', why: 'Sobre el equipo' };
  return watchKind(watch) === 'team'
    ? { scope: 'team', why: 'Vigilancia del equipo' }
    : { scope: 'mine', why: 'De tu vigilancia' };
}

const APPROVAL = /solicitud(es)? de cierre|piden? (el |su )?cierre|cierres? (pendientes? de|por) aprobar|pendientes? de (tu )?aprobaci[oó]n|necesitan? tu (visto bueno|aprobaci[oó]n|ok)|esperan? tu (visto bueno|aprobaci[oó]n)/i;
/** Lo del equipo que necesita la aprobación de la persona (p. ej. una solicitud de cierre). */
export function needsApproval(brief, title = '') {
  const b = brief && typeof brief === 'object' ? brief : {};
  if (b.approval === true) return true;
  if (b.approval === false) return false;
  return APPROVAL.test([title, b.ask, b.decide, b.tldr].filter(Boolean).join(' · '));
}

/**
 * ¿Puede interrumpir? Lo tuyo, siempre (salvo que hayas apagado a mano su vigilancia). Lo del equipo: con «Solo lo mío»,
 * nunca; con «Lo mío y lo que necesita mi aprobación», lo que pide tu aprobación; con «Todo», eso y todo lo de las
 * vigilancias que interrumpen (las «Mis …» de serie; las del equipo, si las enciendes).
 */
export function interrupts({ scope, approval = false, watch = null, level = DEFAULT_LEVEL }) {
  if (watch && watch.interrupts === 0) return false;
  if (scope !== 'team') return true;
  if (level === 'all') return watchInterrupts(watch) || !!approval;
  if (level === 'approval') return !!approval;
  return false;
}

/** Los campos de «¿es mío?» que escribe el modelo (además de owner/mine/owner_kind). Lo que no viene, no se pone. */
export function scopeFields(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of ['to_me', 'needs_me', 'approval', 'about_team']) {
    if (raw[k] === true || raw[k] === 'true') out[k] = true;
    else if (raw[k] === false || raw[k] === 'false') out[k] = false;
  }
  return out;
}

/** Lo que se le pide al modelo para que «¿es mío?» salga bien (la revisión y el resumen de los avisos antiguos). */
export const SCOPE_RULES = [
  'De quién es cada aviso decide si interrumpe a la persona o se queda en segundo plano, así que ponlo SIEMPRE que lo sepas: antes de entregar, comprueba una vez quién es la persona (en Gestión, quien_soy; en el correo y Teams, la cuenta conectada) y compara.',
  'Un aviso por persona: no mezcles en el mismo aviso cosas de varios técnicos. Si de verdad es del equipo entero (carga de trabajo, varios técnicos a la vez), pon "about_team": true.',
  '"to_me": en correos y mensajes de Teams, true si va dirigido a la persona (está en Para, la mencionan con @ o es un chat 1:1) y espera su respuesta; false si solo va en copia, a una lista o no espera nada de ella.',
  '"needs_me": true solo si es una decisión que únicamente puede tomar la persona y que pidió que le avisaras.',
  '"approval": true si es algo del equipo que necesita su aprobación (p. ej. una solicitud de cierre que debe aprobar).',
];

// ------------------------------------------------------------------ guardar la clasificación

const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

/** Vuelve a clasificar un aviso con lo que dice ahora y lo guarda. Devuelve el ámbito. */
export function rescope(db, id) {
  const r = db.prepare('SELECT i.id, i.brief, i.scope, i.scope_why, w.name, w.kind FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE i.id = ?').get(id);
  if (!r) return null;
  const c = classify(json(r.brief, {}), { name: r.name, kind: r.kind });
  if (c.scope !== r.scope || c.why !== r.scope_why) db.prepare('UPDATE watch_items SET scope = ?, scope_why = ? WHERE id = ?').run(c.scope, c.why, id);
  return c.scope;
}

/** Al arrancar: los avisos sin clasificar (de antes de esto) se clasifican con la misma regla. Devuelve cuántos. */
export function backfillScopes(db, { limit = 20_000 } = {}) {
  const rows = db.prepare('SELECT i.id, i.brief, w.name, w.kind FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE i.scope IS NULL LIMIT ?').all(limit);
  const save = db.prepare('UPDATE watch_items SET scope = ?, scope_why = ? WHERE id = ? AND scope IS NULL');
  for (const r of rows) {
    const c = classify(json(r.brief, {}), { name: r.name, kind: r.kind });
    save.run(c.scope, c.why, r.id);
  }
  return rows.length;
}

/** El ámbito de un aviso ya leído (el guardado o, si aún no lo tiene, el calculado). */
export const scopeOf = (i) => (SCOPES.includes(i.scope) ? i.scope : classify(i.brief, { name: i.watch_name, kind: i.watch_kind }).scope);

// ------------------------------------------------------------------ ajustes de la persona

const userId = (db, user) => user?.id ?? db.prepare('SELECT id FROM users WHERE username = ?').get(user?.username ?? '')?.id ?? null;

export function avisoSettings(db, user) {
  const id = userId(db, user);
  const r = id ? db.prepare('SELECT * FROM aviso_settings WHERE user_id = ?').get(id) : null;
  return {
    level: LEVELS.includes(r?.level) ? r.level : DEFAULT_LEVEL,
    digest_time: r?.digest_time || DEFAULT_DIGEST_TIME,
    last_popup_at: r?.last_popup_at ?? null,
    hand_started_at: r?.hand_started_at ?? null,
    offers: json(r?.offers, {}) || {},
  };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export class SettingsError extends Error { constructor(m) { super(m); this.status = 400; } }

/** Cambia los ajustes (solo los que vienen). Valida todo. */
export function saveAvisoSettings(db, user, patch = {}, now = Date.now()) {
  const id = userId(db, user);
  if (!id) throw new SettingsError('Usuario no encontrado');
  const cur = avisoSettings(db, { id });
  const next = { ...cur };
  if (patch.level !== undefined) {
    if (!LEVELS.includes(patch.level)) throw new SettingsError('level debe ser mine, approval o all');
    next.level = patch.level;
  }
  if (patch.digest_time !== undefined) {
    if (typeof patch.digest_time !== 'string' || !HHMM.test(patch.digest_time)) throw new SettingsError('La hora del resumen va como HH:MM (p. ej. 08:30)');
    next.digest_time = patch.digest_time;
  }
  for (const k of ['last_popup_at', 'hand_started_at']) if (patch[k] !== undefined) next[k] = patch[k];
  if (patch.offers !== undefined) next.offers = patch.offers;
  db.prepare(`INSERT INTO aviso_settings (user_id, level, digest_time, last_popup_at, hand_started_at, offers, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET level = excluded.level, digest_time = excluded.digest_time, last_popup_at = excluded.last_popup_at,
      hand_started_at = excluded.hand_started_at, offers = excluded.offers, updated_at = excluded.updated_at`)
    .run(id, next.level, next.digest_time, next.last_popup_at, next.hand_started_at, JSON.stringify(next.offers ?? {}), now);
  return next;
}

export const publicSettings = (s) => ({ level: s.level, digest_time: s.digest_time });

// ------------------------------------------------------------------ aprender del ruido

/**
 * Tras descartar o posponer un aviso del equipo: si van NOISE_COUNT o más de la misma vigilancia en NOISE_DAYS días, se
 * apunta una señal (team_noise) una vez por semana y vigilancia. La Bandeja ofrece entonces, una sola vez, que esa
 * vigilancia deje de interrumpir (si la persona no está ya en «Solo lo mío»).
 */
export function noteTeamNoise(db, user, watchId, now = Date.now()) {
  const id = userId(db, user);
  if (!id || !watchId) return false;
  const since = now - NOISE_DAYS * DAY;
  const n = Number(db.prepare(`SELECT COUNT(*) AS n FROM user_signals WHERE user_id = ? AND domain = 'avisos' AND kind IN ('dismiss', 'snooze')
    AND created_at >= ? AND json_extract(data, '$.watch_id') = ? AND json_extract(data, '$.scope') = 'team'`).get(id, since, watchId).n);
  if (n < NOISE_COUNT) return false;
  if (db.prepare("SELECT 1 AS x FROM user_signals WHERE user_id = ? AND domain = 'avisos' AND kind = 'team_noise' AND ref = ? AND created_at >= ?").get(id, watchId, since)) return false;
  const w = db.prepare('SELECT name FROM watches WHERE id = ?').get(watchId);
  recordSignal(db, { id, username: user.username }, { domain: 'avisos', kind: 'team_noise', rule: 'equipo', ref: watchId, subject: w?.name ?? '', data: { watch_id: watchId, count: n } }, { now, learn: false });
  return true;
}

/** La oferta pendiente para la cabecera de la Bandeja (o null). */
export function noiseOffer(db, user, now = Date.now()) {
  const id = userId(db, user);
  if (!id) return null;
  const s = avisoSettings(db, { id });
  if (s.level === 'mine') return null;
  const rows = db.prepare(`SELECT s.ref, s.data, w.id, w.name, w.kind, w.interrupts FROM user_signals s JOIN watches w ON w.id = s.ref
    WHERE s.user_id = ? AND s.domain = 'avisos' AND s.kind = 'team_noise' AND s.created_at >= ? AND w.created_by = ? ORDER BY s.created_at DESC`)
    .all(id, now - NOISE_DAYS * DAY, user.username);
  for (const r of rows) {
    if (s.offers[r.id] || !watchInterrupts(r)) continue;
    return { watch_id: r.id, watch_name: r.name, count: Number(json(r.data, {}).count) || NOISE_COUNT };
  }
  return null;
}

/** Respuesta a la oferta: accept → la vigilancia deja de interrumpir. En los dos casos no se vuelve a ofrecer. */
export function answerOffer(db, user, watchId, accept, now = Date.now()) {
  const w = db.prepare('SELECT id, created_by FROM watches WHERE id = ?').get(watchId);
  if (!w || w.created_by !== user.username) { const e = new SettingsError('Vigilancia no encontrada'); e.status = 404; throw e; }
  const s = avisoSettings(db, user);
  saveAvisoSettings(db, user, { offers: { ...s.offers, [watchId]: accept ? 'off' : 'kept' } }, now);
  if (accept) db.prepare('UPDATE watches SET interrupts = 0, updated_at = ? WHERE id = ?').run(now, watchId);
  return { watch_id: watchId, interrupts: !accept };
}
