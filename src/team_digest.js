import { randomUUID } from 'node:crypto';
import { avisoSettings } from './avisos_scope.js';

/**
 * «Resumen del equipo»: una vez al día (a la hora que elija la persona, 08:30 de serie), solo los días laborables y solo
 * si algo ha cambiado en lo del equipo desde el anterior. Es suyo, de prioridad baja: no sube en la tarjeta flotante,
 * solo cuenta. Se escribe sin modelo, con los datos: quién tiene qué, qué está atascado y qué se ha resuelto.
 */

const DAY = 86_400_000;
export const STUCK_MS = 2 * DAY;
const SEV = { urgent: 0, normal: 1, info: 2 };
const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const pad = (n) => String(n).padStart(2, '0');
/** El día local AAAA-MM-DD (el resumen va con la hora de la persona, la del servidor). */
export const localDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const shortDate = (t) => { const d = new Date(t); return `${d.getDate()}/${d.getMonth() + 1}`; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const titles = (list, n) => list.slice(0, n).map((i) => `«${i.title.length > 60 ? i.title.slice(0, 59) + '…' : i.title}»`).join(', ') + (list.length > n ? ` y ${list.length - n} más` : '');

/** La persona de un aviso del equipo: su responsable; si no lo tiene, «En copia» (correos), «Sin asignar» o «Todo el equipo». */
export function personOf(brief) {
  const b = brief && typeof brief === 'object' ? brief : {};
  if (typeof b.owner === 'string' && b.owner.trim()) return b.owner.trim().slice(0, 60);
  if (b.to_me === false) return 'En copia';
  return b.owner_kind === 'none' ? 'Sin asignar' : 'Todo el equipo';
}

/** Agrupa avisos del equipo por persona: la que más tiene primero; dentro, lo más importante primero. */
export function groupByPerson(items, { personKey = (i) => i.person, rank = (i) => SEV[i.severity] ?? 1 } = {}) {
  const per = new Map();
  for (const i of items) {
    const k = personKey(i);
    if (!per.has(k)) per.set(k, []);
    per.get(k).push(i);
  }
  return [...per.entries()].map(([name, list]) => {
    list.sort((a, b) => rank(a) - rank(b) || (a.created_at ?? 0) - (b.created_at ?? 0));
    return { name, count: list.length, urgent: list.filter((i) => i.severity === 'urgent').length, top: list[0], items: list };
  }).sort((a, b) => b.urgent - a.urgent || b.count - a.count || a.name.localeCompare(b.name, 'es'));
}

/** Lo del equipo de una persona (sus vigilancias), con su responsable. */
function teamRows(db, username) {
  return db.prepare(`SELECT i.id, i.title, i.severity, i.status, i.brief, i.created_at, i.decided_at, i.resolved_at, i.snoozed_until
    FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.scope = 'team'`).all(username)
    .map((r) => ({ ...r, person: personOf(json(r.brief, {})) }));
}

/** El contenido del resumen (determinista: los mismos datos dan el mismo texto). null si nada ha cambiado. */
export function buildDigest(db, user, { now = Date.now(), since = null } = {}) {
  const from = since ?? now - DAY;
  const rows = teamRows(db, user.username);
  const fresh = rows.filter((r) => r.created_at > from);
  const done = rows.filter((r) => r.status !== 'new' && Math.max(r.resolved_at ?? 0, r.decided_at ?? 0) > from);
  if (!fresh.length && !done.length) return null;
  const pending = rows.filter((r) => r.status === 'new');
  const groups = groupByPerson(pending);
  const stuck = pending.filter((r) => r.severity === 'urgent' || r.created_at < now - STUCK_MS)
    .sort((a, b) => (SEV[a.severity] ?? 1) - (SEV[b.severity] ?? 1) || a.created_at - b.created_at);
  const lines = [`Desde el ${shortDate(from)}: ${plural(fresh.length, 'cosa nueva', 'cosas nuevas')} y ${plural(done.length, 'resuelta', 'resueltas')} en el equipo.`];
  for (const g of groups.slice(0, 4)) lines.push(`${g.name}: ${plural(g.count, 'cosa', 'cosas')} · ${g.top.title}`);
  if (groups.length > 4) lines.push(`Y ${plural(groups.length - 4, 'persona más', 'personas más')} con cosas pendientes.`);
  if (stuck.length) lines.push(`Atascado: ${titles(stuck, 2)}.`);
  if (done.length) lines.push(`Resuelto: ${titles(done.sort((a, b) => a.created_at - b.created_at), 3)}.`);
  return {
    since_at: from, lines,
    people: groups.map((g) => ({ name: g.name, count: g.count, urgent: g.urgent, top: { id: g.top.id, title: g.top.title, severity: g.top.severity } })),
  };
}

const minutes = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };

/**
 * Crea el resumen de hoy de una persona si toca: día laborable, ya es su hora, no hay otro hoy y algo ha cambiado.
 * Devuelve el resumen creado o null.
 */
export function digestFor(db, user, now = Date.now()) {
  const d = new Date(now);
  if (d.getDay() === 0 || d.getDay() === 6) return null;
  const s = avisoSettings(db, user);
  if (d.getHours() * 60 + d.getMinutes() < minutes(s.digest_time)) return null;
  const day = localDay(now);
  if (db.prepare('SELECT 1 AS x FROM team_digests WHERE user_id = ? AND day = ?').get(user.id, day)) return null;
  const last = db.prepare('SELECT created_at FROM team_digests WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(user.id);
  const content = buildDigest(db, user, { now, since: last?.created_at ?? null });
  if (!content) return null;
  const id = randomUUID();
  const r = db.prepare(`INSERT INTO team_digests (id, user_id, day, since_at, lines, people, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'new', ?)
    ON CONFLICT (user_id, day) DO NOTHING`).run(id, user.id, day, content.since_at, JSON.stringify(content.lines), JSON.stringify(content.people), now);
  if (Number(r.changes) !== 1) return null;
  // Solo se enseña el último: los anteriores sin ver quedan como vistos.
  db.prepare("UPDATE team_digests SET status = 'seen', seen_at = ? WHERE user_id = ? AND id != ? AND status = 'new'").run(now, user.id, id);
  return { id, day, ...content };
}

/** Planificador (cada minuto, con las vigilancias): el resumen de cada persona que tiene vigilancias. */
export function digestTick(db, now = Date.now()) {
  const users = db.prepare('SELECT DISTINCT u.id, u.username FROM users u JOIN watches w ON w.created_by = u.username WHERE u.disabled = 0').all();
  let n = 0;
  for (const u of users) { try { if (digestFor(db, u, now)) n += 1; } catch { /* uno que falla no para a los demás */ } }
  return n;
}

/** El resumen pendiente de ver de una persona (o null). */
export function pendingDigest(db, user) {
  const r = db.prepare("SELECT * FROM team_digests WHERE user_id = ? AND status = 'new' ORDER BY created_at DESC LIMIT 1").get(user.id);
  return r ? { id: r.id, day: r.day, since_at: r.since_at, created_at: r.created_at, lines: json(r.lines, []), people: json(r.people, []) } : null;
}

/** «Visto»: el resumen sale de lo pendiente. Solo el suyo. */
export function seeDigest(db, user, id, now = Date.now()) {
  const r = db.prepare("UPDATE team_digests SET status = 'seen', seen_at = ? WHERE id = ? AND user_id = ? AND status = 'new'").run(now, id, user.id);
  if (Number(r.changes) !== 1 && !db.prepare('SELECT 1 AS x FROM team_digests WHERE id = ? AND user_id = ?').get(id, user.id)) {
    const e = new Error('Resumen no encontrado'); e.status = 404; throw e;
  }
  return { id, status: 'seen' };
}
