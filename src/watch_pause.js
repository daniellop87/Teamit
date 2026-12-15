// Una vez al actualizar (app_settings «watch_pause_v1»): todas las vigilancias pasan a «Apagado» mientras se ajustan. Gastaban
// mucho (cientos de revisiones y avisos en pocos días) sin ayudar. Se puede deshacer desde IT Manager › Qué vigilo: cualquier
// otro modo la vuelve a encender. Se guarda qué estaba encendido y cómo, para que se vea y se pueda volver atrás.
import { logEvent } from './events.js';

export const WATCH_PAUSE_KEY = 'watch_pause_v1';
export const WATCH_PAUSE_NOTICE = 'Las vigilancias están apagadas mientras ajustamos; enciéndelas cuando quieras.';

const parse = (s, fb) => { try { return JSON.parse(s) ?? fb; } catch { return fb; } };

/** Apaga todas las vigilancias una sola vez. Devuelve { paused: [ids], at } o null si ya se hizo. */
export function pauseWatchesOnce(db, { now = Date.now(), actor = 'system:actualizacion' } = {}) {
  try {
    if (db.prepare('SELECT 1 AS x FROM app_settings WHERE key = ?').get(WATCH_PAUSE_KEY)) return null;
  } catch { return null; }
  const rows = db.prepare('SELECT id, name, created_by, enabled, mode FROM watches').all();
  const was = rows.filter((w) => w.enabled === 1 || w.enabled === true).map((w) => ({ id: w.id, name: w.name, owner: w.created_by, mode: w.mode ?? null }));
  db.exec('BEGIN');
  try {
    db.prepare("UPDATE watches SET mode = 'off', enabled = 0, updated_at = ?").run(now);
    db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING')
      .run(WATCH_PAUSE_KEY, JSON.stringify({ at: now, paused: was }), now, actor);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  logEvent(db, { actor, type: 'watches_paused', entity_type: 'settings', entity_id: WATCH_PAUSE_KEY, detail: { paused: was.length } });
  return { paused: was.map((w) => w.id), at: now };
}

/** Lo que enseña «Qué vigilo»: si siguen apagadas por la pausa (alguna de las que se apagaron sigue apagada) y desde cuándo. */
export function watchPauseState(db, user = null) {
  let row = null;
  try { row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WATCH_PAUSE_KEY); } catch { return null; }
  if (!row) return null;
  const v = parse(row.value, {});
  const mine = (v.paused ?? []).filter((w) => !user || w.owner === user.username);
  if (!mine.length) return null;
  const still = mine.filter((w) => db.prepare('SELECT enabled FROM watches WHERE id = ?').get(w.id)?.enabled === 0);
  if (!still.length) return null;
  return { at: v.at ?? null, paused: still.length, total: mine.length, notice: WATCH_PAUSE_NOTICE };
}
