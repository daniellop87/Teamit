import { canViewReview, createReview, getReview, listReviews, reportMarkdown, runReview } from './review/engine.js';

/**
 * Rutas de evaluacion de disenos. Una evaluacion es visible para administradores, para su autor y para los miembros
 * del proyecto al que pertenece; para el resto responde como si no existiera (404). Devuelve true si atendio la peticion.
 */
export async function reviewsApi({ db, runtime, req, res, url, user, parts, env, h, access }) {
  const [resource, id, sub] = parts;
  if (resource !== 'reviews') return false;

  const visible = (reviewId) => {
    const review = getReview(db, reviewId);
    if (!review || !canViewReview(review, user, access)) throw new h.HttpError(404, 'Evaluación no encontrada');
    return review;
  };

  if (!id && req.method === 'GET') {
    const scope = access.admin ? null : { username: user.username, projects: access.sql('project_id') };
    h.send(res, 200, listReviews(db, scope));
    return true;
  }

  if (!id && req.method === 'POST') {
    const body = await h.readJson(req);
    if (body.project_id && !access.can(body.project_id)) throw new h.HttpError(404, 'Proyecto no encontrado');
    const reviewId = createReview(db, body, user.username);
    // Trabaja en segundo plano: la peticion responde ya y el panel consulta el estado.
    runReview(db, runtime, reviewId, env).catch((err) => console.error(err));
    h.send(res, 202, getReview(db, reviewId));
    return true;
  }

  if (id && !sub && req.method === 'GET') {
    h.send(res, 200, visible(id));
    return true;
  }

  if (id && sub === 'report.md' && req.method === 'GET') {
    const review = visible(id);
    res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'x-content-type-options': 'nosniff' });
    res.end(reportMarkdown(review));
    return true;
  }

  return false;
}
