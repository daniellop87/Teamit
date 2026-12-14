// Avisos que hablan de lo mismo y de quién es cada uno: piezas sin efectos que usan la llegada de avisos (watch.js) y la
// limpieza de la Bandeja (inbox_cleanup.js).
import { watchKind } from './avisos_scope.js';

export const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
export const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
// Palabras que no distinguen un aviso de otro (salen en casi todos).
const GENERIC = new Set(('para pero como este esta estos estas desde donde cuando sobre entre hasta tiene tienen sin con los las del una unos unas que por '
  + 'tickets ticket tareas tarea proyecto proyectos cliente clientes nuevo nueva nuevos estado revisar revisa asignar responsable equipo dias '
  + 'semana hace ayer urgente urgentes pendiente pendientes falta faltan solo todo todos mas menos hora horas fecha '
  + 'high medium progress esperando major none priority prioridad nuevo aprobacion bloqueado bloqueada cierre cierra cierres').split(/\s+/));
const stem = (w) => w.replace(/(es|s)$/, '').slice(0, 5);
export const keyWords = (s, drop = []) => new Set(fold(s).split(/[^a-z0-9ñ]+/).filter((w) => w.length > 3 && !GENERIC.has(w) && !drop.includes(w)).map(stem));
export const SEV = { urgent: 0, normal: 1, info: 2 };

/** Cómo aparece la persona en sus sistemas: [nombre…] (vacío si no se sabe). */
export function selfNames(db, user) {
  const out = new Set();
  const uid = user.id ?? db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)?.id ?? null;
  try { for (const p of db.prepare('SELECT name, gestion_name FROM team_people WHERE user_id = ? AND active = 1').all(uid)) { if (p.name) out.add(p.name); if (p.gestion_name) out.add(p.gestion_name); } } catch { /* sin Personas */ }
  try { const me = json(db.prepare('SELECT me FROM gestion_pend_state WHERE user_id = ?').get(uid)?.me, {}); if (me.nombre) out.add(me.nombre); } catch { /* sin Gestión */ }
  try { const g = db.prepare('SELECT gestion_name FROM time_settings WHERE user_id = ?').get(uid)?.gestion_name; if (g) out.add(g); } catch { /* sin Mi tiempo */ }
  if (out.size) return [...out];
  // Sin nada de eso: el responsable que más se repite en sus vigilancias «Mis …» cuando el aviso es suyo (y con claridad).
  const counts = new Map();
  const rows = db.prepare("SELECT i.brief, w.name, w.kind FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.brief LIKE '%\"owner\"%' ORDER BY i.created_at DESC LIMIT 400").all(user.username);
  for (const r of rows) {
    if (watchKind({ name: r.name, kind: r.kind }) !== 'mine') continue;
    const b = json(r.brief, {});
    if (!(b.mine === true || b.owner_kind === 'user') || !b.owner || /,| y /.test(b.owner)) continue;
    const k = fold(b.owner);
    counts.set(k, { name: b.owner, n: (counts.get(k)?.n ?? 0) + 1 });
  }
  const [a, b] = [...counts.values()].sort((x, y) => y.n - x.n);
  return a && a.n >= 3 && (!b || a.n >= 2 * b.n) ? [a.name] : [];
}

const sameName = (a, b) => { const x = fold(a); const y = fold(b); return !!x && !!y && (x === y || x.split(' ').slice(0, 2).join(' ') === y.split(' ').slice(0, 2).join(' ')); };

/** Si el aviso dice «tuyo» pero su responsable es otra persona (y se sabe quién es la persona), lo corrige. */
export function correctOwner(brief, selves) {
  if (!brief?.owner || !selves?.length || !(brief.mine === true || brief.owner_kind === 'user')) return brief;
  const owners = String(brief.owner).split(/\s*(?:,|\by\b|&|\/)\s*/).filter(Boolean);
  if (owners.some((o) => selves.some((s) => sameName(o, s)))) return brief;
  return { ...brief, mine: false, owner_kind: 'other', owner_fixed: true };
}

/**
 * ¿Dos avisos hablan de lo mismo? Tienen que compartir de QUIÉN o DE QUÉ hablan (el cliente, una persona, un número de ticket
 * o proyecto: las palabras con mayúscula y los números largos) y, en total, al menos dos palabras clave. Si los dos dicen su
 * cliente, tiene que ser el mismo. Así «AGORA: 3 tareas paradas» y «21 tickets NUEVO AGORA… proyecto parado» son lo mismo, pero
 * «Garriga: 72 tareas sin clasificar» y «Daniel Díez: 38 tareas sin clasificar» no.
 */
export function sameSubject(a, b) {
  const ca = fold(a.client); const cb = fold(b.client);
  if (ca && cb && ca !== cb && !ca.includes(cb) && !cb.includes(ca)) return false;
  const EA = entities(a); const EB = entities(b);
  let shared = 0;
  for (const w of EA) if (EB.has(w)) shared += 1;
  if (!shared) return false;
  const A = keyWords(`${a.title} ${a.client ?? ''}`); const B = keyWords(`${b.title} ${b.client ?? ''}`);
  // Y además el mismo asunto: al menos una palabra en común que no sea el nombre de quién o de qué (no basta con ser del mismo cliente).
  let common = 0;
  let issue = 0;
  for (const w of A) if (B.has(w)) { common += 1; if (!EA.has(w) && !EB.has(w)) issue += 1; }
  return common >= 2 && issue >= 1;
}

/** De quién o de qué habla un aviso: su cliente, las palabras con mayúscula del título (nombres, clientes) y los números largos. */
function entities(x) {
  const out = new Set(keyWords(x.client ?? ''));
  for (const raw of String(x.title ?? '').split(/[^\p{L}\d]+/u)) {
    if (!raw) continue;
    const proper = /^\p{Lu}/u.test(raw) || /^\d{4,}$/.test(raw);
    if (!proper) continue;
    for (const w of keyWords(raw)) out.add(w);
  }
  return out;
}

/** Grupos de avisos abiertos que hablan de lo mismo: [[principal, …repetidos]] (solo los de más de uno). */
export function duplicateGroups(items) {
  const groups = [];
  for (const it of items) {
    // Se compara con el primero de cada grupo (sin encadenar: A~B y B~C no juntan A con C).
    const g = groups.find((x) => sameSubject(x[0], it));
    if (g) g.push(it); else groups.push([it]);
  }
  return groups.filter((g) => g.length > 1).map((g) => g.sort((x, y) => (SEV[x.severity] ?? 1) - (SEV[y.severity] ?? 1) || y.created_at - x.created_at));
}

/** Un aviso abierto que ya habla de lo mismo (para no crear otro al llegar). */
export function findSameOpen(db, username, cand, { exceptRun = null } = {}) {
  // Los de la misma revisión no cuentan: si el modelo da dos avisos parecidos en una vuelta, son dos cosas (uno por persona…).
  const rows = db.prepare(`SELECT i.id, i.title, i.brief, i.severity FROM watch_items i JOIN watches w ON w.id = i.watch_id
    WHERE w.created_by = ? AND i.status = 'new' AND (? IS NULL OR i.run_id IS NOT ?) ORDER BY i.created_at DESC LIMIT 300`).all(username, exceptRun, exceptRun);
  return rows.find((r) => { const b = json(r.brief, {}); return sameSubject({ title: r.title, client: b.client, ask: b.ask }, cand); }) ?? null;
}

