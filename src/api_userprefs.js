import { deletePref, editPref, forgetAll, listPrefs, markSeen, setPrefStatus, signalSummary } from './userlearn.js';

/**
 * «Lo que sé de ti»: las preferencias de quien pregunta, y solo las suyas (ni un administrador ve las de otra persona: para
 * él, como para cualquiera, una ajena no existe).
 *
 *   GET    /api/me/prefs                 lista (por ámbito, con su evidencia), avisos sin ver y el resumen de señales
 *   PATCH  /api/me/prefs/:id             { text }: cambiar lo que dice
 *   POST   /api/me/prefs/:id/pause       dejar de aplicarla un tiempo
 *   POST   /api/me/prefs/:id/resume      volver a aplicarla
 *   POST   /api/me/prefs/:id/seen        «Entendido» en el aviso «He aprendido»
 *   POST   /api/me/prefs/:id/undo        «Deshacer» en el aviso: se olvida
 *   DELETE /api/me/prefs/:id             borrarla
 *   POST   /api/me/prefs/forget-all      { confirm: "OLVIDAR" }: todas sus preferencias y señales
 *   GET    /api/me/signals               solo recuentos
 */
export async function userPrefsApi({ db, req, res, user, parts, h }) {
  const [resource, what, id, sub] = parts;
  if (resource !== 'me' || !['prefs', 'signals'].includes(what)) return false;
  if (!user?.id) throw new h.HttpError(401, 'No has iniciado sesión');
  const send = (status, body) => { h.send(res, status, body); return true; };
  const m = req.method;
  const wrap = (fn) => {
    try { return fn(); } catch (err) { throw new h.HttpError(err.status ?? 400, err.message); }
  };

  if (what === 'signals') {
    if (m === 'GET' && !id) return send(200, signalSummary(db, user));
    throw new h.HttpError(404, 'Ruta no encontrada');
  }
  if (!id && m === 'GET') return send(200, listPrefs(db, user));
  if (id === 'forget-all' && !sub && m === 'POST') {
    const body = await h.readJson(req);
    if (body?.confirm !== 'OLVIDAR') throw new h.HttpError(400, 'Para olvidarlo todo, confirma con «OLVIDAR»');
    return send(200, forgetAll(db, user));
  }
  if (id && !sub && m === 'PATCH') { const body = await h.readJson(req); return send(200, wrap(() => editPref(db, user, id, body))); }
  if (id && !sub && m === 'DELETE') return send(200, wrap(() => deletePref(db, user, id)));
  if (id && m === 'POST' && sub === 'pause') return send(200, wrap(() => setPrefStatus(db, user, id, 'paused')));
  if (id && m === 'POST' && sub === 'resume') return send(200, wrap(() => setPrefStatus(db, user, id, 'active')));
  if (id && m === 'POST' && sub === 'seen') return send(200, wrap(() => markSeen(db, user, id)));
  if (id && m === 'POST' && sub === 'undo') return send(200, wrap(() => deletePref(db, user, id)));
  throw new h.HttpError(404, 'Ruta no encontrada');
}
