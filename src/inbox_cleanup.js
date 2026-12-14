// «Revisar y limpiar» la Bandeja: que el equipo quite trabajo a la persona en vez de dárselo.
//
//  - De quién es: un aviso que el modelo marcó «tuyo» pero cuyo responsable es OTRA persona (Sara, Víctor…) pasa a «del
//    equipo» (no interrumpe). Para saber quién es la persona: su ficha de Personas enlazada, lo que dijo quien_soy en Gestión, el
//    nombre de Gestión de Mi tiempo y, si nada de eso está, el responsable que más se repite en sus vigilancias «Mis …».
//  - Repetidos: avisos abiertos que hablan de lo mismo (mismo cliente, mismas palabras clave), aunque vengan de vigilancias o
//    revisiones distintas, se juntan en uno (se queda el más grave y reciente; los demás se retiran con «Repetido de …»).
//    Lo mismo al llegar: un aviso nuevo igual a uno abierto refresca ese en vez de crear otro (watch.js).
//  - Obsoletos: avisos cuya comprobación ya dijo que se resolvió; preguntas de un proyecto que el equipo ya contestó en una
//    consulta terminada; planes que esperan permiso de una tarea ya cerrada.
//
// Nunca aprueba nada ni decide por la persona: solo retira (se puede deshacer en la Bandeja, «Retirados») o cierra lo que ya no
// tiene sentido. Lo que queda se devuelve ordenado por importancia. Se puede pedir a mano (POST /api/inbox/cleanup, con
// dry=1 para ver qué haría) y se pasa una vez sola al actualizar.
import { logEvent } from './events.js';
import { classify, rescope } from './avisos_scope.js';
import { retireItem } from './watch_recheck.js';
import { SEV, correctOwner, duplicateGroups, json, keyWords, selfNames } from './avisos_same.js';
import { retriageApply, retriagePlan } from './manager.js';

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };

const openItems = (db, user) => db.prepare(`SELECT i.*, w.name AS watch_name, w.kind AS watch_kind FROM watch_items i JOIN watches w ON w.id = i.watch_id
  WHERE w.created_by = ? AND i.status = 'new' ORDER BY i.created_at DESC LIMIT 1000`).all(user.username)
  .map((r) => { const b = json(r.brief, {}); return { ...r, b, client: b.client ?? '', ask: b.ask ?? '', keep: !!json(r.check_snapshot, {}).keep }; });

/**
 * Revisa y limpia. Devuelve { dry, closed: [{ kind, id, title, reason }], rescoped: [{ id, title, owner }], remaining: [{ … }] }.
 * Con dry = true no cambia nada (para enseñarlo antes).
 */
export function cleanupInbox(db, user, { dry = false, now = Date.now(), by = 'limpieza', admin = user.role === 'admin', manager = false } = {}) {
  const closed = [];
  const rescoped = [];
  const items = openItems(db, user);

  // 1. De quién es.
  const selves = selfNames(db, user);
  for (const it of items) {
    const fixed = correctOwner(it.b, selves);
    if (fixed === it.b) continue;
    rescoped.push({ id: it.id, title: it.title, owner: it.b.owner });
    if (!dry) { db.prepare('UPDATE watch_items SET brief = ? WHERE id = ?').run(JSON.stringify(fixed), it.id); it.scope = rescope(db, it.id); } else it.scope = classify(fixed, { name: it.watch_name, kind: it.watch_kind }).scope;
    it.b = fixed;
  }

  // 2. Obsoletos: la comprobación ya vio que se resolvió.
  const gone = new Set();
  for (const it of items) {
    // Lo que la persona recuperó de «Retirados» (keep) no se vuelve a retirar.
    if (it.keep || !['gone', 'resolved', 'closed'].includes(String(it.check_state ?? ''))) continue;
    gone.add(it.id);
    closed.push({ kind: 'aviso', id: it.id, title: it.title, reason: 'Ya está resuelto en su origen' });
    if (!dry) retireItem(db, user, it, { reason: 'Ya está resuelto en su origen', by: 'recheck', note: by, now });
  }

  // 3. Repetidos.
  for (const [main, ...dups] of duplicateGroups(items.filter((x) => !gone.has(x.id)))) {
    for (const d of dups) {
      if (d.keep) continue;
      const reason = `Repetido: lo mismo que «${clip(main.title, 90)}»`;
      closed.push({ kind: 'aviso', id: d.id, title: d.title, reason, keep: main.id });
      if (!dry) retireItem(db, user, d, { reason, by: 'recheck', note: by, now });
    }
  }

  // 4. Preguntas de un proyecto que el equipo ya contestó (una consulta terminada sobre lo mismo) y planes de tareas cerradas.
  const works = db.prepare("SELECT id, name FROM work_projects WHERE archived_at IS NULL AND (created_by = ? OR ? = 1)").all(user.username, admin ? 1 : 0);
  for (const w of works) {
    const answered = db.prepare("SELECT title, description FROM tickets WHERE work_id = ? AND status = 'done' AND title LIKE 'Consulta de %'").all(w.id);
    for (const n of db.prepare("SELECT id, title, body FROM work_notes WHERE work_id = ? AND status = 'open' AND kind IN ('pregunta', 'faltante')").all(w.id)) {
      const A = keyWords(`${n.title} ${n.body}`);
      const hit = answered.find((t) => { const B = keyWords(`${t.title} ${t.description ?? ''}`); let c = 0; for (const x of A) if (B.has(x)) c += 1; return c >= 3; });
      if (!hit) continue;
      const reason = `Lo contestó el equipo: «${clip(hit.title, 90)}»`;
      closed.push({ kind: 'pregunta', id: n.id, title: n.title, reason, work: w.name });
      if (!dry) db.prepare("UPDATE work_notes SET status = 'resolved', resolved_by = ?, resolved_at = ?, resolution = ? WHERE id = ? AND status = 'open'").run(`teamit:${by}`, now, JSON.stringify({ mode: 'equipo', text: reason }), n.id);
    }
  }
  // Planes de tareas ya cerradas: se cancelan (nunca se aprueban). Solo un administrador (son de todos los proyectos).
  if (admin) for (const a of db.prepare("SELECT ap.id, t.title FROM approvals ap JOIN tickets t ON t.id = ap.ticket_id WHERE ap.status = 'pending' AND t.status IN ('done', 'cancelled')").all()) {
    closed.push({ kind: 'plan', id: a.id, title: a.title, reason: 'La tarea ya está cerrada' });
    if (!dry) db.prepare("UPDATE approvals SET status = 'cancelled', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").run(now, `teamit:${by}`, a.id);
  }

  if (!dry && (closed.length || rescoped.length)) logEvent(db, { actor: `user:${user.username}`, type: 'inbox_cleanup', entity_type: 'user', entity_id: user.username, detail: { closed: closed.length, rescoped: rescoped.length, by } });

  // Lo que queda (avisos abiertos que son de la persona), lo más importante primero.
  const closedIds = new Set(closed.map((c) => c.id));
  const remaining = items.filter((x) => !closedIds.has(x.id) && x.scope !== 'team' && !(x.b.mine === false || x.b.owner_kind === 'other'))
    .map((x) => ({ id: x.id, title: x.title, severity: x.severity, client: x.client, due: x.b.due ?? null, ask: x.ask, watch: x.watch_name }))
    .sort((a, b) => (SEV[a.severity] ?? 1) - (SEV[b.severity] ?? 1) || String(a.due ?? '9999').localeCompare(String(b.due ?? '9999')));
  // 5. «El Manager digiere»: lo que queda sin pensar, el Manager lo piensa (qué haría con cada uno). En «Modo aprendizaje» no
  //    ejecuta nada: todo pasa al «Parte del día» como propuesta. Con dry, solo cuenta qué haría.
  //    Solo desde «Revisar y limpiar» (manager: true), nunca en la limpieza al actualizar: primero se ve qué haría.
  let plan = null;
  if (manager) {
    try { plan = dry ? retriagePlan(db, user, { now }) : retriageApply(db, user, { now }); } catch (err) { plan = { error: err.message }; }
  }
  return { dry, closed, rescoped, remaining, selves, manager: plan };
}

/** Una vez al actualizar: la limpieza para cada persona con vigilancias (se apunta en app_settings para no repetirla). */
export function cleanupOnUpgrade(db, { version = 'chat-equipo-vivo-1', now = Date.now() } = {}) {
  const key = `inbox_cleanup:${version}`;
  try { if (db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(key)) return null; } catch { return null; }
  const out = {};
  for (const u of db.prepare('SELECT id, username, role FROM users WHERE disabled = 0').all()) {
    try { const r = cleanupInbox(db, u, { now, by: 'limpieza al actualizar' }); out[u.username] = { closed: r.closed.length, rescoped: r.rescoped.length }; } catch { /* una persona no frena a las demás */ }
  }
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)').run(key, JSON.stringify(out), now, 'system');
  return out;
}

