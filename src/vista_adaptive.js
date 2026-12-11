// Vistas adaptativas: «Lo importante ahora» arriba de Hoy y el resumen de arriba de la Bandeja. La IA decide qué enseñar
// y qué botones ofrecer, pero solo con piezas, acciones y proveedores del catálogo (vista_compose.js) y a partir de un
// resumen corto de la situación que se arma aquí, en el servidor, con los permisos de quien mira:
//
//   Hoy:     avisos urgentes tuyos, «Te esperan en Gestión» (administradores, solo lo suyo), carga del equipo (como
//            /api/team/load: quién está saturado, incidencias sin asignar y urgentes), horas por imputar, recordatorios que
//            vencen y el momento del día.
//   Bandeja: decisiones tuyas, urgentes, informativos que pueden esperar y grupos de avisos parecidos (lotes sugeridos).
//
// Cuándo se vuelve a componer: solo si la situación cambia de forma que importa (la huella «sig»: cifras por tramos, ids de
// lo urgente, quién está saturado, la franja del día…) o si han pasado 30 minutos; «Recomponer» lo fuerza (con el cupo y
// el tope del compositor). Lo compuesto se ajusta SIEMPRE a la situación de ahora antes de enseñarlo: los botones solo
// pueden apuntar a ids que están en el resumen, como mucho 3, y los de la Bandeja solo pueden ser los lotes. Sin modelo,
// o si lo que propone no vale, una vista de reserva determinista con los mismos datos.
//
// El resumen va al modelo como DATOS (entre etiquetas al azar, ver vista_compose.js): los títulos de los avisos vienen de
// correos y tickets y pueden traer órdenes; no cuentan, y lo que salga se valida y se recorta igual.
import { createHash } from 'node:crypto';
import { V } from './vista.js';
import { composeVista, VISTA_MAX_USD, VISTA_PER_DAY } from './vista_compose.js';
import { vistaCtxFor } from './vista_providers.js';
import { getPrompt } from './prompts.js';
import { listItems } from './watch.js';
import { listReminders } from './reminders.js';
import { dayView, getSettings, weekView } from './timetrack.js';
import { targetOf } from './timecal.js';
import { getTeamLoad } from './team_load.js';
import { pendientesView } from './pendientes.js';

export const ADAPTIVE_SLOTS = ['hoy', 'bandeja'];
export const RECOMPOSE_MS = 30 * 60_000;
export const MAX_BUTTONS = 3;
const HOY_MAX_BLOCKS = 5;

export class AdaptiveError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

/* ---------------------------------------------------------------- utilidades */

const pad = (n) => String(n).padStart(2, '0');
const localDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const hours = (min) => Math.round(((Number(min) || 0) / 60) * 10) / 10;
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
/** Tramos: lo que importa es pasar de 0 a algo, o de pocas a muchas; no cada unidad. */
export const bucket = (n) => { const v = Number(n) || 0; return v <= 0 ? '0' : v === 1 ? '1' : v <= 3 ? '2-3' : v <= 7 ? '4-7' : '8+'; };
export const daypart = (ms) => { const h = new Date(ms).getHours(); return h < 7 ? 'madrugada' : h < 13 ? 'mañana' : h < 16 ? 'mediodía' : h < 21 ? 'tarde' : 'noche'; };
const WEEKDAY = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const sigOf = (o) => createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 24);
const tomorrowAt9 = (now) => { const d = new Date(now); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return `${localDay(d.getTime())}T09:00`; };
const safe = (fn, dflt) => { try { return fn(); } catch { return dflt; } };

/** Los avisos pendientes de verdad: nuevos y no pospuestos (lo pospuesto no cuenta hasta que vuelve). */
function pendingAvisos(db, user, now) {
  return safe(() => listItems(db, user, { status: 'new', limit: 300 }), []).filter((i) => !(i.snoozed_until && i.snoozed_until > now));
}

/* ---------------------------------------------------------------- Hoy: el resumen */

/**
 * El resumen de Hoy para una persona. { digest (lo que ve el modelo), sig (la huella que decide si recomponer), facts (lo
 * que se usa para ajustar y para la reserva: ids permitidos y cifras) }.
 */
export function hoyDigest(db, user, { now = Date.now() } = {}) {
  const admin = user.role === 'admin';
  const avisos = pendingAvisos(db, user, now);
  const mine = avisos.filter((i) => i.scope !== 'team');
  const urgent = mine.filter((i) => i.severity === 'urgent');

  let pend = null;
  let pendIds = [];
  if (admin && user.id) {
    const v = safe(() => pendientesView(db, user, { now }), null);
    if (v) {
      pendIds = v.groups.flatMap((g) => g.items).map((i) => i.id);
      const live = v.groups.flatMap((g) => g.items).filter((i) => i.status === 'open' && i.turn === 'mine');
      pend = { te_toca: v.totals.mine, urgentes: v.totals.urgent, lo_haces_tu: v.totals.manual, propuestas_listas: live.filter((i) => i.prep_status === 'ready').length,
        primeros: live.slice(0, 3).map((i) => ({ id: i.id, titulo: clip(i.title || (i.ref_id ? '#' + i.ref_id : i.category_label), 90), categoria: i.category_label, urgente: !!i.urgent })) };
    }
  }

  const tl = safe(() => getTeamLoad(db, { now }), null);
  const known = !!(tl && (tl.refreshed_at || tl.status === 'ok' || tl.status === 'partial'));
  const people = known ? (tl.people || []).filter((p) => p.linked && p.level) : [];
  const sat = people.filter((p) => p.level === 'saturada');
  const high = people.filter((p) => p.level === 'alta');
  const t = (tl && tl.totals) || {};
  const equipo = known ? {
    incidencias_abiertas: t.tickets_open ?? 0, urgentes: t.urgent ?? null, sin_asignar: t.unassigned ?? 0, nuevas_hoy: t.new_today ?? null,
    saturadas: sat.slice(0, 5).map((p) => ({ id: p.person_id, nombre: p.name, porque: clip(p.why, 90) })), carga_alta: high.slice(0, 5).map((p) => ({ id: p.person_id, nombre: p.name })),
    personas: people.length, leido_hace_min: tl.age_min,
  } : null;

  const today = localDay(now);
  const day = safe(() => dayView(db, user, today, { now, rematchFirst: false }).totals, null);
  const week = safe(() => weekView(db, user, today, { now }).totals, null);
  // «Te faltan»: lo mismo que dice el Panel del día (el objetivo del día menos lo imputado); sin objetivo, lo registrado
  // que aún no se ha imputado.
  const target = safe(() => targetOf(getSettings(db, user.id), today), 0) || 0;
  const leftToday = day ? (target > 0 ? Math.max(0, target - (day.imputed_min || 0)) : day.pending_min) : null;
  const horas = day || week ? { por_imputar_hoy_h: hours(leftToday), imputado_hoy_h: hours(day?.imputed_min), objetivo_hoy_h: hours(target), por_imputar_semana_h: hours(week?.pending_min) } : null;

  const rem = safe(() => listReminders(db, user, { now }), null);
  const remDue = rem ? rem.groups.filter((g) => g.id === 'overdue' || g.id === 'today').flatMap((g) => g.items.map((r) => ({ ...r, g: g.id }))) : [];
  const recordatorios = rem ? { vencidos: rem.counts.overdue, hoy: rem.counts.today, primeros: remDue.slice(0, 3).map((r) => ({ id: r.id, titulo: clip(r.title, 90), cuando: r.when || '', vencido: r.g === 'overdue' })) } : null;

  const digest = {
    momento: { dia: WEEKDAY[new Date(now).getDay()], franja: daypart(now) },
    avisos: { tuyos_pendientes: mine.length, urgentes_tuyos: urgent.slice(0, 5).map((i) => ({ id: i.id, titulo: clip(i.title, 100), de: clip(i.watch_name, 40) })), del_equipo: avisos.length - mine.length },
    ...(pend ? { te_esperan: pend } : {}),
    equipo: equipo || { disponible: false },
    horas: horas || { disponible: false },
    recordatorios: recordatorios || { disponible: false },
  };
  const sig = sigOf({
    v: 1, urg: urgent.map((i) => i.id).sort(), av: bucket(mine.length),
    te: pend ? [bucket(pend.te_toca), pend.urgentes, bucket(pend.propuestas_listas)] : null,
    sat: sat.map((p) => p.person_id).sort(), hi: bucket(high.length), un: equipo ? bucket(equipo.sin_asignar) : null, ui: equipo ? bucket(equipo.urgentes) : null,
    h: horas ? [bucket(Math.floor(horas.por_imputar_hoy_h)), bucket(Math.floor(horas.por_imputar_semana_h / 2))] : null,
    r: recordatorios ? [bucket(recordatorios.vencidos), bucket(recordatorios.hoy)] : null, f: daypart(now),
  });
  const facts = {
    admin, urgent, mine, pend, equipo, horas, recordatorios, sat, high,
    ids: {
      aviso: new Set(avisos.map((i) => i.id)),
      pendiente: new Set(pendIds),
      persona: new Set(people.map((p) => p.person_id)),
      recordatorio: new Set(remDue.map((r) => r.id)),
    },
  };
  const empty = !urgent.length && !(pend && pend.te_toca) && !(equipo && (sat.length || equipo.sin_asignar || equipo.urgentes)) && !(horas && (horas.por_imputar_hoy_h >= 0.5 || horas.por_imputar_semana_h >= 1)) && !(recordatorios && (recordatorios.vencidos || recordatorios.hoy));
  return { digest, sig, facts, empty };
}

/* ---------------------------------------------------------------- Hoy: la reserva (sin modelo) */

const act = (id, label, args = {}, icon) => ({ id, label, args, ...(icon ? { icon } : {}) });
const sec = (title, icon, children, id) => ({ type: 'section', ...(id ? { id } : {}), props: { title, icon, children } });

/**
 * La vista de reserva de Hoy, determinista y con los mismos datos. Orden: lo urgente tuyo primero; después «Te esperan»;
 * después la saturación del equipo; después las horas (y los recordatorios que vencen). Botones: los de lo primero.
 */
export function hoyFallback(facts, { now = Date.now() } = {}) {
  const blocks = [];
  const buttons = [];
  const { urgent, pend, equipo, horas, recordatorios, sat, high } = facts;
  if (urgent.length) {
    blocks.push({ type: 'callout', id: 'urgente', props: { tone: 'danger', icon: 'alert', title: plural(urgent.length, 'aviso urgente tuyo', 'avisos urgentes tuyos'),
      text: urgent.slice(0, 3).map((i) => '- ' + clip(i.title, 110)).join('\n') } });
    buttons.push(act('nav.item', urgent.length === 1 ? 'Abrir el urgente' : 'Abrir el primero', { kind: 'aviso', id: urgent[0].id }, 'alert'));
  }
  const cards = [];
  if (pend && (pend.te_toca || pend.lo_haces_tu)) {
    cards.push(sec('Te esperan en Gestión', 'ticket', [{ type: 'stats', props: { items: [
      { label: 'Te toca', value: pend.te_toca, tone: pend.te_toca ? 'warn' : 'ok' },
      { label: 'Urgentes', value: pend.urgentes, tone: pend.urgentes ? 'danger' : 'ok' },
      ...(pend.propuestas_listas ? [{ label: 'Propuestas listas', value: pend.propuestas_listas, tone: 'ok' }] : [])] } },
    ...(pend.primeros.length ? [{ type: 'list', props: { items: pend.primeros.slice(0, 2).map((i) => ({ title: i.titulo, sub: (i.urgente ? 'Urgente · ' : '') + (i.categoria || ''), icon: 'ticket', tone: i.urgente ? 'danger' : undefined, link: '#/te-esperan/' + encodeURIComponent(i.id) })) } }] : [])], 'te-esperan'));
    if (pend.te_toca) buttons.push(act('pendientes.open', 'Revisar Te esperan', pend.primeros[0] ? { id: pend.primeros[0].id } : {}, 'ticket'));
  }
  if (equipo && (sat.length || high.length || equipo.sin_asignar || equipo.urgentes)) {
    const kids = [{ type: 'stats', props: { items: [
      { label: 'Saturadas', value: sat.length, tone: sat.length ? 'danger' : 'ok' },
      { label: 'Sin asignar', value: equipo.sin_asignar, tone: equipo.sin_asignar ? 'warn' : 'ok' },
      { label: 'Urgentes', value: equipo.urgentes ?? '—', tone: equipo.urgentes ? 'danger' : 'ok' }] } }];
    const names = [...sat, ...high].slice(0, 3);
    if (names.length) kids.push({ type: 'compactlist', props: { items: names.map((p) => ({ text: p.name, meta: p.level_label, tone: p.level === 'saturada' ? 'danger' : 'warn' })) } });
    cards.push(sec('Equipo en Gestión', 'team', kids, 'equipo'));
    if (sat.length || high.length) buttons.push(sat.length === 1 ? act('team.person', 'Ver la carga de ' + clip(sat[0].name.split(' ')[0], 20), { id: sat[0].person_id }, 'team') : act('team.open', 'Ver el equipo', {}, 'team'));
    else if (equipo.sin_asignar) buttons.push(act('team.open', 'Ver el equipo', {}, 'team'));
  }
  // Lo tuyo del día en una sola pieza (como mucho 3 columnas): lo que te falta por imputar y los recordatorios que vencen.
  // Lo imputado ya lo enseña el Panel del día (su medidor): aquí, solo lo que falta.
  const remN = recordatorios ? recordatorios.vencidos + recordatorios.hoy : 0;
  const hoursDue = !!(horas && (horas.por_imputar_hoy_h >= 0.5 || horas.por_imputar_semana_h >= 1));
  if (hoursDue || remN) {
    const items = [];
    if (hoursDue) items.push({ label: 'Te faltan hoy', value: horas.por_imputar_hoy_h, unit: 'h', tone: horas.por_imputar_hoy_h >= 1 ? 'warn' : 'ok' });
    if (hoursDue && horas.por_imputar_semana_h >= 1) items.push({ label: 'Sin imputar, semana', value: horas.por_imputar_semana_h, unit: 'h' });
    if (remN) items.push({ label: 'Recordatorios', value: remN, tone: recordatorios.vencidos ? 'danger' : 'warn' });
    const kids = [{ type: 'stats', props: { items } }];
    // Una lista que deja el título en dos líneas (en una columna estrecha, la compacta lo cortaría).
    if (remN && recordatorios.primeros.length) kids.push({ type: 'list', props: { items: recordatorios.primeros.map((r) => ({ title: r.titulo, sub: r.vencido ? 'Vencido · ' + r.cuando : r.cuando, icon: 'bell', tone: r.vencido ? 'danger' : 'warn', link: '#/recordatorios' })) } });
    cards.push(sec(hoursDue ? 'Tu día' : 'Recordatorios', hoursDue ? 'clock' : 'bell', kids, hoursDue ? 'horas' : 'recordatorios'));
    if (hoursDue) buttons.push(act('nav.open', 'Imputar horas', { route: 'tiempo' }, 'clock'));
    if (remN) buttons.push(act('nav.open', 'Ver recordatorios', { route: 'recordatorios' }, 'bell'));
  }
  if (cards.length) blocks.push(cards.length === 1 ? cards[0] : { type: 'grid', props: { columns: cards.length, gap: 'md', children: cards } });
  if (!blocks.length) blocks.push({ type: 'callout', props: { tone: 'ok', icon: 'check', title: 'Todo tranquilo', text: 'Nada urgente tuyo, nada esperándote y el equipo sin saturar. Si cambia algo, aparecerá aquí.' } });
  if (buttons.length) blocks.push({ type: 'actionbar', props: { align: 'start' }, actions: buttons.slice(0, MAX_BUTTONS) });
  return { v: 1, title: 'Lo importante ahora', intent: 'hoy', layout: 'wide', blocks };
}

/* ---------------------------------------------------------------- la Bandeja: el resumen y la reserva */

export function bandejaDigest(db, user, { now = Date.now() } = {}) {
  const avisos = pendingAvisos(db, user, now);
  const mine = avisos.filter((i) => i.scope !== 'team');
  const urgent = mine.filter((i) => i.severity === 'urgent');
  const decide = mine.filter((i) => i.severity !== 'info');
  const info = avisos.filter((i) => i.severity === 'info');
  const groups = new Map();
  for (const i of decide) { const k = String(i.watch_name || 'Otros'); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
  const until = tomorrowAt9(now);
  const lotes = [];
  if (info.length >= 2) lotes.push({ accion: 'avisos.snooze_many', que: `Posponer ${info.length} informativos hasta mañana a las 9`, ids: info.slice(0, 50).map((i) => i.id), until });
  for (const [name, list] of [...groups.entries()].filter(([, l]) => l.length >= 2).sort((a, b) => b[1].length - a[1].length).slice(0, 2)) {
    lotes.push({ accion: 'avisos.show', que: `Ver los ${list.length} de «${clip(name, 40)}»`, ids: list.slice(0, 50).map((i) => i.id), title: clip(name, 60) });
  }
  const digest = {
    decisiones_tuyas: decide.length, urgentes_tuyos: urgent.slice(0, 3).map((i) => ({ id: i.id, titulo: clip(i.title, 100), de: clip(i.watch_name, 40) })),
    informativos: info.length, del_equipo: avisos.length - mine.length,
    lotes,
  };
  const sig = sigOf({ v: 1, urg: urgent.map((i) => i.id).sort(), d: bucket(decide.length), i: bucket(info.length), t: bucket(avisos.length - mine.length), g: lotes.map((l) => l.accion + ':' + l.ids.length), day: localDay(now) });
  const facts = { urgent, decide, info, lotes, until, ids: { aviso: new Set(avisos.map((i) => i.id)) } };
  return { digest, sig, facts, empty: !avisos.length };
}

export function bandejaFallback(facts) {
  const { urgent, decide, info, lotes } = facts;
  const text = urgent.length
    ? `Empieza por «${clip(urgent[0].title, 90)}»` + (urgent.length > 1 ? ` y ${plural(urgent.length - 1, 'urgente más', 'urgentes más')}.` : '.')
      + (info.length ? ` Los ${info.length} informativos pueden esperar.` : '')
    : decide.length ? `${plural(decide.length, 'decisión tuya', 'decisiones tuyas')}, ninguna urgente.` + (info.length ? ` Los ${info.length} informativos pueden esperar a mañana.` : '')
      : info.length ? `Solo ${plural(info.length, 'informativo', 'informativos')}: nada que decidir ahora.` : 'Nada tuyo que decidir ahora.';
  const buttons = [];
  if (urgent.length) buttons.push(act('nav.item', 'Abrir el urgente', { kind: 'aviso', id: urgent[0].id }, 'alert'));
  for (const l of lotes) {
    if (l.accion === 'avisos.snooze_many') buttons.push(act('avisos.snooze_many', `Posponer ${l.ids.length} informativos hasta mañana`, { ids: l.ids, until: l.until }, 'clock'));
    if (l.accion === 'avisos.show') buttons.push(act('avisos.show', l.que, { ids: l.ids, title: l.title }, 'inbox'));
  }
  const blocks = [{ type: 'callout', props: { tone: urgent.length ? 'danger' : decide.length ? 'info' : 'neutral', icon: urgent.length ? 'alert' : 'spark', title: 'Por dónde empezar', text } }];
  if (buttons.length) blocks.push({ type: 'actionbar', props: { align: 'start' }, actions: buttons.slice(0, MAX_BUTTONS) });
  return { v: 1, title: 'Por dónde empezar', intent: 'bandeja', layout: 'wide', blocks };
}

/* ---------------------------------------------------------------- ajustar lo compuesto a la situación de ahora */

const BANDEJA_ACTIONS = new Set(['avisos.snooze_many', 'avisos.dismiss_many', 'avisos.show', 'nav.item', 'nav.open']);

/** ¿Apunta esta acción solo a cosas del resumen? Devuelve la acción (quizá con menos ids) o null. */
function allowAction(a, facts) {
  const ids = facts.ids || {};
  const has = (kind, id) => !!(ids[kind] && ids[kind].has(String(id)));
  const args = a.args || {};
  switch (a.id) {
    case 'aviso.accept': case 'aviso.dismiss': case 'aviso.snooze': return has('aviso', args.id) ? a : null;
    case 'nav.item':
      if (args.kind === 'aviso') return has('aviso', args.id) ? a : null;
      if (args.kind === 'recordatorio') return has('recordatorio', args.id) ? a : null;
      return null;
    case 'avisos.snooze_many': case 'avisos.dismiss_many': case 'avisos.show': {
      const keep = (Array.isArray(args.ids) ? args.ids : []).filter((x) => has('aviso', x));
      if (!keep.length) return null;
      const out = { ...a, args: { ...args, ids: keep } };
      // La cifra del botón, siempre la de verdad (la de los avisos que de verdad se tocarán).
      if (out.label) out.label = out.label.replace(/\d+/, String(keep.length));
      return out;
    }
    case 'pendientes.open': return !args.id || has('pendiente', args.id) ? a : null;
    case 'pendientes.do': case 'pendientes.ask': return has('pendiente', args.id) ? a : null;
    case 'team.person': return has('persona', args.id) ? a : null;
    default: return a; // navegar, preguntar, copiar… (no apuntan a nada concreto)
  }
}

/** Recorta lo compuesto: acciones solo sobre lo que hay, como mucho 3 botones, y lo que cabe en cada pantalla. */
export function constrainSpec(spec, slot, facts) {
  if (!spec || !Array.isArray(spec.blocks)) return null;
  const s = JSON.parse(JSON.stringify(spec));
  let buttons = 0;
  const fix = (b) => {
    if (Array.isArray(b.actions)) {
      b.actions = b.actions.map((a) => (slot === 'bandeja' && !BANDEJA_ACTIONS.has(a.id) ? null : allowAction(a, facts))).filter(Boolean).filter(() => buttons++ < MAX_BUTTONS);
      if (!b.actions.length) delete b.actions;
    }
  };
  if (slot === 'bandeja') {
    // Como mucho un callout y una barra con hasta 3 botones (los de cualquier bloque, juntos).
    const callout = [];
    V.walk(s.blocks, (b) => { if (b.type === 'callout' && !callout.length) callout.push({ type: 'callout', props: b.props }); });
    const all = [];
    V.walk(s.blocks, (b) => { for (const a of b.actions || []) all.push(a); });
    const bar = { type: 'actionbar', props: { align: 'start' }, actions: all };
    fix(bar);
    s.blocks = [...callout, ...(bar.actions ? [bar] : [])];
  } else {
    s.blocks = s.blocks.slice(0, HOY_MAX_BLOCKS + 1);
    V.walk(s.blocks, fix);
    s.blocks = s.blocks.filter((b) => !(b.type === 'actionbar' && !b.actions));
    // Lo que no es la barra de botones: como mucho 5 piezas.
    let n = 0;
    s.blocks = s.blocks.filter((b) => b.type === 'actionbar' || n++ < HOY_MAX_BLOCKS);
  }
  s.title = slot === 'hoy' ? 'Lo importante ahora' : 'Por dónde empezar';
  s.intent = slot;
  return s.blocks.length ? s : null;
}

/** Qué cuenta ya la vista (para no repetirlo debajo): team = la carga del equipo. */
export function coversOf(spec) {
  const out = { team: false, pendientes: false };
  if (!spec) return out;
  V.walk(spec.blocks, (b) => {
    const prov = b.data && b.data.provider;
    if (prov === 'team_load' || /^equipo/.test(String(b.id || ''))) out.team = true;
    if (prov === 'gestion_pendientes' || /^te-esperan/.test(String(b.id || ''))) out.pendientes = true;
  });
  return out;
}

/* ---------------------------------------------------------------- servir y recomponer */

const startOfDay = (now) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
export function usageOf(db, user, now = Date.now()) {
  const used = Number(db.prepare("SELECT COUNT(*) AS n FROM vista_compose_log WHERE user_id = ? AND source = 'modelo' AND created_at >= ?").get(user.id, startOfDay(now)).n) || 0;
  return { used, per_day: VISTA_PER_DAY, max_usd: VISTA_MAX_USD };
}

const inflight = new Map();
const isMock = (runtime) => !runtime || runtime.name === 'mockRuntime';

/**
 * La vista adaptativa de una pantalla para una persona: { spec, source, why, composed_at, covers, usage, recomposed }.
 * spec null = no hay nada que enseñar (la Bandeja sin avisos). force: «Recomponer».
 */
export async function adaptiveVista(db, runtime, user, slot, { force = false, env = process.env, now = Date.now() } = {}) {
  if (!ADAPTIVE_SLOTS.includes(slot)) throw new AdaptiveError('No existe esa vista', 404);
  const key = user.id + '|' + slot;
  if (!force && inflight.has(key)) return inflight.get(key);
  const p = serve(db, runtime, user, slot, { force, env, now }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function serve(db, runtime, user, slot, { force, env, now }) {
  const d = slot === 'hoy' ? hoyDigest(db, user, { now }) : bandejaDigest(db, user, { now });
  const ctx = vistaCtxFor(db, user);
  const fallbackOf = () => (slot === 'hoy' ? hoyFallback(d.facts, { now }) : bandejaFallback(d.facts));
  const finish = (spec, source, why, composedAt, cost = 0, recomposed = false) => {
    let out = spec ? constrainSpec(spec, slot, d.facts) : null;
    if (out) out = V.validateVista(out, ctx).spec;
    // Lo guardado ya no encaja con lo de ahora (p. ej. sus botones apuntaban a avisos ya decididos): la de reserva.
    if (!out && spec && !d.empty) { out = V.validateVista(fallbackOf(), ctx).spec; source = 'reserva'; }
    return { spec: out, source, why, composed_at: composedAt, cost_usd: cost, covers: coversOf(out), usage: usageOf(db, user, now), recomposed, empty: d.empty };
  };
  if (slot === 'bandeja' && d.empty) return finish(null, 'vacia', '', now);

  const row = db.prepare('SELECT * FROM vista_adaptive WHERE user_id = ? AND slot = ?').get(user.id, slot);
  if (!force && row && row.sig === d.sig && now - row.composed_at < RECOMPOSE_MS) {
    let spec = null;
    try { spec = JSON.parse(row.spec); } catch { spec = null; }
    if (spec) return finish(spec, row.source, row.why, row.composed_at, 0, false);
  }

  let r;
  if (d.empty) r = { spec: fallbackOf(), source: 'reserva', why: 'No hay nada que pida atención: no hace falta la IA', cost_usd: 0 };
  else if (isMock(runtime)) r = { spec: fallbackOf(), source: 'reserva', why: 'Sin modelo: la vista sencilla con los mismos datos', cost_usd: 0 };
  else {
    const guide = [getPrompt(db, slot === 'hoy' ? 'vista.compose.hoy' : 'vista.compose.bandeja')];
    r = await composeVista(db, runtime, user, { intent: slot === 'hoy' ? 'Hoy: lo importante ahora' : 'Bandeja: por dónde empezar', context: d.digest, guide, fallback: fallbackOf }, { env, now, force });
  }
  let spec = r.spec;
  let source = r.source;
  let why = r.why || '';
  // Lo que propuso el modelo, ajustado a lo de ahora; si no queda nada que valga, la de reserva.
  if (spec && !constrainSpec(spec, slot, d.facts)) { spec = fallbackOf(); source = 'reserva'; why = 'La vista que propuso el modelo no encajaba con lo de ahora'; }
  db.prepare(`INSERT INTO vista_adaptive (user_id, slot, sig, spec, source, why, cost_usd, composed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id, slot) DO UPDATE SET sig = excluded.sig, spec = excluded.spec, source = excluded.source, why = excluded.why, cost_usd = excluded.cost_usd, composed_at = excluded.composed_at`)
    .run(user.id, slot, d.sig, JSON.stringify(spec), source, why, Number(r.cost_usd) || 0, now);
  return finish(spec, source, why, now, Number(r.cost_usd) || 0, true);
}
