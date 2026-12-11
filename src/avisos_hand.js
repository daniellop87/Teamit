import { avisoSettings, saveAvisoSettings } from './avisos_scope.js';
import { localDay } from './team_digest.js';

/**
 * La tarjeta flotante de Teamit de escritorio («IT Manager ha visto algo»), más tranquila: como mucho sube una vez cada
 * 20 minutos con lo que se haya juntado; solo se salta la espera lo urgente de verdad y tuyo (vence hoy o ya ha vencido),
 * una reunión que empieza ya o un recordatorio que toca. Lo que no sube sigue contado en la tira.
 *
 * El escritorio pide /api/inbox?hand=1: cada elemento trae pop (súbelo ahora) y pierce (se salta la espera). Lo que ya
 * subió se apunta (aviso_hand) y no vuelve a subir mientras siga pendiente.
 */

export const POPUP_GAP_MS = 20 * 60_000;

/** Lo que puede subir: no es solo informativo, no está en silencio y puede interrumpir. */
export const canPop = (i) => i.severity !== 'info' && !i.quiet && i.interrupt !== false && i.scope !== 'team';

/** ¿Urgente de verdad y tuyo? Vence hoy o ya venció; o una reunión que empieza ya; o un recordatorio que toca. */
export function pierces(i, now = Date.now()) {
  if (i.scope === 'team' || i.quiet) return false;
  if (i.kind === 'meeting') return !!i.soon;
  if (i.kind === 'reminder') return true;
  return typeof i.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(i.due) && i.due <= localDay(now);
}

/**
 * Decide qué sube ahora y lo apunta. Marca cada elemento con pop y pierce. La primera vez (escritorio recién estrenado)
 * lo que ya había se da por visto y solo sube lo urgente.
 */
export function handPlan(db, user, items, now = Date.now()) {
  const s = avisoSettings(db, user);
  const cands = items.filter(canPop);
  const live = new Set(cands.map((i) => i.key));
  const popped = new Set(db.prepare('SELECT item_key FROM aviso_hand WHERE user_id = ?').all(user.id).map((r) => r.item_key));
  // Lo resuelto o pospuesto sale de lo apuntado: si vuelve (un recordatorio), vuelve a subir.
  for (const k of popped) if (!live.has(k)) { db.prepare('DELETE FROM aviso_hand WHERE user_id = ? AND item_key = ?').run(user.id, k); popped.delete(k); }
  const fresh = cands.filter((i) => !popped.has(i.key));
  const urgent = fresh.filter((i) => pierces(i, now));
  const first = s.hand_started_at == null;
  const open = !first && (s.last_popup_at == null || now - s.last_popup_at >= POPUP_GAP_MS);
  const pop = open ? fresh : urgent;
  // Lo que no sube ahora espera (sin apuntarse); salvo la primera vez, que lo de antes se da por visto.
  const mark = first ? fresh : pop;
  const ins = db.prepare('INSERT INTO aviso_hand (user_id, item_key, popped_at) VALUES (?, ?, ?) ON CONFLICT (user_id, item_key) DO NOTHING');
  for (const i of mark) ins.run(user.id, i.key, now);
  if (first || pop.length) saveAvisoSettings(db, user, { ...(first ? { hand_started_at: now } : {}), ...(pop.length ? { last_popup_at: now } : {}) }, now);
  const up = new Set(pop.map((i) => i.key));
  for (const i of items) {
    i.pop = up.has(i.key);
    i.pierce = pierces(i, now);
  }
  return { pop: [...up], waiting: first ? 0 : fresh.length - pop.length, next_at: pop.length ? now + POPUP_GAP_MS : s.last_popup_at ? s.last_popup_at + POPUP_GAP_MS : null };
}
