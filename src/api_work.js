import { WorkError, listWork, updateWork, workDetail, workDocument } from './work.js';
import { FeedbackError, agentFeedback, deleteFeedback, giveFeedback, updateFeedback } from './agent_feedback.js';

/**
 * Proyectos de trabajo (work.js) y reconocimientos a los agentes (agent_feedback.js).
 *
 *   GET    /api/work?project_id=&archived=1   los encargos visibles (del proyecto indicado), con estado y progreso.
 *   GET    /api/work/:id                       el detalle: cabecera, equipo, tareas, reflexiones y hallazgos, entregables y actividad.
 *   GET    /api/work/:id/feed?since=ms         solo la actividad (lo más nuevo primero; con since, lo posterior).
 *   GET    /api/work/:id/docs/:runId           el documento que entregó un agente (su resultado, sin los bloques del protocolo).
 *   PATCH  /api/work/:id                       nombre, cliente, objetivo o archivado. Quien lo pidió o un administrador.
 *   POST   /api/work/:id/feedback              «gracias», «sigue así» o «ajustar» a un agente del encargo. Quien lo pidió o un administrador.
 *   GET    /api/feedback?agent_id=             lo aprendido de un agente (su ficha en Equipo). Cualquiera con sesión.
 *   POST   /api/feedback                       lo mismo fuera de un encargo (desde su ficha). Administradores.
 *   PATCH  /api/feedback/:id  · DELETE         cambiarlo u olvidarlo. Quien lo dijo o un administrador.
 * Un miembro solo llega a los encargos de sus proyectos (lo demás responde 404, como el resto de Teamit).
 */
export async function workApi({ db, req, res, url, user, parts, h, access }) {
  const [resource, id, sub, sub2] = parts;
  if (resource !== 'work' && resource !== 'feedback') return false;
  const m = req.method;
  const send = (status, body) => (h.send(res, status, body), true);
  try {
    if (resource === 'work') {
      if (!id && m === 'GET') {
        const pid = url.searchParams.get('project_id');
        if (pid && !access.can(pid)) throw new h.HttpError(404, 'Proyecto no encontrado');
        return send(200, listWork(db, access, { projectId: pid, archived: url.searchParams.get('archived') === '1' }));
      }
      if (id && !sub && m === 'GET') return send(200, workDetail(db, id, { user, access }));
      if (id && !sub && m === 'PATCH') {
        updateWork(db, id, await h.readJson(req), { user, access });
        return send(200, workDetail(db, id, { user, access }));
      }
      if (id && sub === 'feed' && !sub2 && m === 'GET') {
        const since = Number(url.searchParams.get('since') ?? 0) || 0;
        const d = workDetail(db, id, { user, access });
        return send(200, { state: d.state, label: d.label, progress: d.progress, last_activity: d.last_activity, items: d.feed.filter((x) => x.at > since) });
      }
      if (id && sub === 'docs' && sub2 && m === 'GET') return send(200, workDocument(db, id, sub2, access));
      if (id && sub === 'feedback' && !sub2 && m === 'POST') {
        workDetail(db, id, { access }); // existe y se ve
        const body = await h.readJson(req);
        return send(201, giveFeedback(db, user, { ...body, work_id: id }));
      }
      return false;
    }
    // /api/feedback
    if (!id && m === 'GET') {
      const agentId = url.searchParams.get('agent_id');
      if (!agentId) throw new h.HttpError(400, 'Falta agent_id');
      return send(200, agentFeedback(db, agentId, user));
    }
    if (!id && m === 'POST') {
      const body = await h.readJson(req);
      if (body.work_id) {
        workDetail(db, body.work_id, { access });
      } else if (user.role !== 'admin') throw new h.HttpError(403, 'Solo los administradores reconocen o ajustan a un agente fuera de un encargo');
      return send(201, giveFeedback(db, user, body));
    }
    if (id && !sub && m === 'PATCH') return send(200, updateFeedback(db, user, id, await h.readJson(req)));
    if (id && !sub && m === 'DELETE') return send(200, deleteFeedback(db, user, id));
  } catch (err) {
    if (err instanceof WorkError || err instanceof FeedbackError) return send(err.status, { error: err.message });
    throw err;
  }
  return false;
}
