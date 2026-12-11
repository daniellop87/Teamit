import {
  acceptProposal, answerDuda, applyTeamItem, correctItem, discardProposal, forgetItem, learningView, saveLearningSettings,
} from './aprendizaje.js';

/**
 * «Diario de aprendizaje» (src/aprendizaje.js): solo lo de quien pregunta. Lo de otra persona no existe (404), tampoco para
 * un administrador.
 *
 *   GET    /api/me/aprendizaje                          diario, dudas, propuestas, «Esta semana», ajustes y gasto por día
 *   PUT    /api/me/aprendizaje/ajustes                  { enabled, at_time: 'HH:MM', daily_cap_usd }
 *   POST   /api/me/aprendizaje/items/:id/forget         «Olvidar» (deshace lo que hizo)
 *   PATCH  /api/me/aprendizaje/items/:id                { text }: «Corregir»
 *   POST   /api/me/aprendizaje/items/:id/apply-team     administradores: pasar una lección del equipo a la memoria del equipo
 *   POST   /api/me/aprendizaje/dudas/:id/answer         { answer } o { option }: responder (también «No lo sé / da igual»)
 *   POST   /api/me/aprendizaje/propuestas/:id/accept    administradores: pasa a BORRADOR de Cerebro (nunca se activa sola)
 *   POST   /api/me/aprendizaje/propuestas/:id/discard   descartar
 */
export async function aprendizajeApi({ db, req, res, user, parts, h }) {
  const [resource, what, kind, id, sub] = parts;
  if (resource !== 'me' || what !== 'aprendizaje') return false;
  if (!user?.id) throw new h.HttpError(401, 'No has iniciado sesión');
  const send = (status, body) => { h.send(res, status, body); return true; };
  const m = req.method;
  const wrap = async (fn) => {
    try { return await fn(); } catch (err) { throw new h.HttpError(err.status ?? 400, err.message); }
  };
  if (!kind && m === 'GET') return send(200, learningView(db, user));
  if (kind === 'ajustes' && !id && m === 'PUT') { const body = await h.readJson(req); return send(200, await wrap(() => saveLearningSettings(db, user, body))); }
  if (kind === 'items' && id) {
    if (!sub && m === 'PATCH') { const body = await h.readJson(req); return send(200, await wrap(() => correctItem(db, user, id, body))); }
    if (sub === 'forget' && m === 'POST') return send(200, await wrap(() => forgetItem(db, user, id)));
    if (sub === 'apply-team' && m === 'POST') return send(200, await wrap(() => applyTeamItem(db, user, id)));
  }
  if (kind === 'dudas' && id && sub === 'answer' && m === 'POST') {
    const body = await h.readJson(req);
    return send(200, await wrap(() => answerDuda(db, user, id, { answer: body?.answer ?? body?.text ?? '', option: body?.option ?? null })));
  }
  if (kind === 'propuestas' && id && m === 'POST') {
    if (sub === 'accept') return send(200, await wrap(() => acceptProposal(db, user, id)));
    if (sub === 'discard') return send(200, await wrap(() => discardProposal(db, user, id)));
  }
  throw new h.HttpError(404, 'Ruta no encontrada');
}
