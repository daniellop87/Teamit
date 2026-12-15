import { WorkError, listWork, updateWork, workDetail, workDocument } from './work.js';
import { ConnectorsError, setWorkConnectors, workConnectorsView } from './work_connectors.js';
import { acceptTask, answerItem, canAct, decideItem, moveTask, recordQuestionAnswer, returnTask, workCockpit } from './work_cockpit.js';
import { listMessages, postMessage, postPrivate, privateThreads, chatTeam } from './work_chat.js';
import { linksText, workLinks } from './work_links.js';
import { CHANNEL_INFO } from './design_hub.js';
import { answerQuestion } from './messaging.js';
import { applyGestionPlan, discardGestionPlan, pipelineView, startDelivery } from './work_pipeline.js';
import { fixNeed } from './work_needs.js';
import { addStep, applyTemplate, confirmStep, decideProposal, deleteStep, flowView, launchFlow, reorderSteps, stepsFromText, updateStep } from './work_flow.js';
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
 *   GET    /api/work/:id/chat?with=<agente>    la conversación del equipo o, con «with», la privada de quien pregunta con ese agente.
 *   GET    /api/work/:id/delivery              el flujo de entrega (etapas, evidencia y plan en Gestión);
 *          POST .../delivery/start|relaunch     ponerlo en marcha o relanzarlo desde la etapa 1;
 *          POST .../delivery/plan/:p/confirm|discard  crear en Gestión el plan (con la cuenta de quien confirma) o descartarlo.
 *   GET    /api/work/:id/flow                  el flujo de trabajo: pasos, su estado y comprobación, propuestas y plantillas.
 *   POST   /api/work/:id/flow/template|text|reorder|launch · /flow/steps (POST, PATCH/DELETE /:step, POST /:step/confirm)
 *          /flow/proposals/:p/accept|reject      cambiar el flujo, del texto a pasos, aceptar mejoras y «Relanzar según el flujo».
 *   POST   /api/work/:id/needs/:need/fix       arreglar lo que le falta (activar un conector, dejar las consultas del hub como consulta).
 * Un miembro solo llega a los encargos de sus proyectos (lo demás responde 404, como el resto de Teamit).
 */
export async function workApi({ db, req, res, url, user, parts, h, access, runtime = null, vault = null }) {
  const [resource, id, sub, sub2] = parts;
  if (resource !== 'work' && resource !== 'feedback') return false;
  const m = req.method;
  const send = (status, body) => (h.send(res, status, body), true);
  /** El panel de control: conectores, conversación, contestar lo pendiente, tablero y enlaces. Leer, cualquiera del proyecto; actuar, quien lo pidió o un administrador. */
  async function cockpitRoutes({ id, sub, sub2 }) {
    const work = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(id);
    if (!work || !access.can(work.project_id)) throw new WorkError('Proyecto no encontrado', 404);
    const act = () => { if (!canAct(user, work)) throw new WorkError('Solo quien pidió el proyecto o un administrador lo cambia', 403); };
    const ctx = { db, runtime, worker: h.jobs, vault };
    const [, , , , sub3] = parts;
    if (sub === 'links' && m === 'GET') {
      const links = workLinks(db, id, { channelLabel: Object.fromEntries(Object.entries(CHANNEL_INFO).map(([k, v]) => [k, v.label])) });
      return send(200, { links, text: linksText(links) });
    }
    if (sub === 'connectors') {
      if (m === 'GET') return send(200, workConnectorsView(db, id));
      if (m === 'PUT') {
        act();
        const body = await h.readJson(req);
        setWorkConnectors(db, id, body.connectors ?? null);
        return send(200, workConnectorsView(db, id));
      }
    }
    if (sub === 'chat') {
      // ?with=<agente>: la conversación privada de quien pregunta con ese agente (nadie más la ve, tampoco un administrador).
      const priv = url.searchParams.get('with') || null;
      if (m === 'GET') return send(200, { messages: listMessages(db, id, { since: Number(url.searchParams.get('since') ?? 0) || 0, user, privateWith: priv }), team: chatTeam(db, id), private: privateThreads(db, id, user), with: priv, can_post: canAct(user, work) });
      if (m === 'POST') {
        act();
        const b = await h.readJson(req);
        if (b.private_agent) return send(201, postPrivate(ctx, work, { user, agentId: String(b.private_agent), body: b.body }));
        return send(201, postMessage(ctx, work, { user, body: b.body, replyTo: b.reply_to ?? null, as: b.as ?? null, itemId: b.item_id ?? null }));
      }
    }
    if (sub === 'items' && sub2 && m === 'POST') {
      act();
      const b = await h.readJson(req);
      if (sub3 === 'decide') return send(200, decideItem(db, h.jobs, work, sub2, { option: Number.isInteger(b.option) ? b.option : null, custom: b.custom, note: b.note }, { user }));
      if (sub3 === 'answer') {
        const r = answerItem(db, h.jobs, work, sub2, { mode: b.mode, text: b.text, to: b.to }, { user });
        if (r.mode === 'derivar') {
          const posted = postMessage(ctx, work, { user, body: `@${r.agent.id} sobre «${r.note.title}»${r.note.body ? ` (${r.note.body})` : ''}: ¿tú sabes algo de esto o dónde encontrarlo?`, as: 'none' });
          return send(200, { mode: 'derivar', agent: r.agent.id, message: posted.message });
        }
        return send(200, { mode: r.mode, delivered: r.delivered });
      }
    }
    if (sub === 'questions' && sub2 && sub3 === 'answer' && m === 'POST') {
      act();
      const b = await h.readJson(req);
      const q = db.prepare("SELECT m.* FROM messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.id = ? AND m.kind = 'pregunta' AND t.work_id = ?").get(sub2, id);
      if (!q) throw new WorkError('Pregunta no encontrada', 404);
      const r = answerQuestion(db, sub2, { answer: b.answer, by: user.username });
      if (r.error) throw new WorkError(r.error, r.status);
      recordQuestionAnswer(db, h.jobs, work, { question: q, answer: r.question.answer, by: user.username });
      if (r.resumed) { try { h.jobs?.enqueue(r.ticketId, `user:${user.username}`); } catch { /* ya en cola */ } }
      return send(200, { resumed: r.resumed });
    }
    if (sub === 'tasks' && sub2 && m === 'POST') {
      act();
      const b = await h.readJson(req);
      const c = { user, comment: b.comment, force: !!b.force, reason: b.reason ?? '' };
      if (sub3 === 'accept') return send(200, acceptTask(db, h.jobs, work, sub2, c));
      if (sub3 === 'return') return send(200, returnTask(db, h.jobs, work, sub2, { comment: b.comment }, { user }));
      if (sub3 === 'move') return send(200, moveTask(db, h.jobs, work, sub2, b.column, c));
    }
    // Flujo de trabajo: verlo cualquiera del proyecto; cambiarlo y lanzarlo, quien lo pidió o un administrador.
    // El flujo de entrega: etapas con su evidencia, el plan en Gestión (se confirma o se descarta) y «Relanzar con el flujo de entrega».
    if (sub === 'delivery') {
      if (m === 'GET' && !sub2) return send(200, { pipeline: pipelineView(db, id), can_act: canAct(user, work) });
      if (m === 'POST' && (sub2 === 'start' || sub2 === 'relaunch')) {
        act();
        const r = startDelivery(db, ctx.worker, id, { by: `user:${user.username}`, relaunch: sub2 === 'relaunch' || !!pipelineView(db, id) });
        return send(200, r);
      }
      if (m === 'POST' && sub2 === 'plan') {
        act();
        const [, , , , planId, verb] = parts;
        if (verb === 'confirm') return send(200, await applyGestionPlan(db, vault, id, planId, user));
        if (verb === 'discard') return send(200, { pipeline: discardGestionPlan(db, id, planId, user) });
      }
    }
    if (sub === 'flow') {
      const [, , , , p4, p5] = parts;
      if (m === 'GET' && !sub2) return send(200, flowView(db, id));
      if (m !== 'GET') act();
      const by = user.username;
      const b = m === 'DELETE' ? {} : await h.readJson(req);
      if (m === 'POST' && sub2 === 'template') return send(200, applyTemplate(db, id, b.template_id, { by }));
      if (m === 'POST' && sub2 === 'text') return send(200, stepsFromText(db, id, b.text, { by, replace: !!b.replace }));
      if (m === 'POST' && sub2 === 'reorder') return send(200, reorderSteps(db, id, b.ids, { by }));
      if (m === 'POST' && sub2 === 'launch') return send(200, launchFlow(db, h.jobs, id, { by }));
      if (sub2 === 'steps') {
        if (m === 'POST' && !p4) return send(201, addStep(db, id, b, { by }));
        if (m === 'PATCH' && p4) return send(200, updateStep(db, id, p4, b, { by }));
        if (m === 'DELETE' && p4) return send(200, deleteStep(db, id, p4, { by }));
        if (m === 'POST' && p4 && p5 === 'confirm') return send(200, confirmStep(db, id, p4, { by, note: b.note }));
      }
      if (m === 'POST' && sub2 === 'proposals' && p4 && (p5 === 'accept' || p5 === 'reject')) return send(200, decideProposal(db, id, p4, p5 === 'accept', { by }));
      return false;
    }
    // Arreglo de un clic de lo que le falta al proyecto (un conector apagado, consultas del hub por aprobar).
    if (sub === 'needs' && sub2 && sub3 === 'fix' && m === 'POST') { act(); return send(200, fixNeed(db, work, decodeURIComponent(sub2), { user })); }
    return false;
  }
  try {
    if (resource === 'work') {
      if (!id && m === 'GET') {
        const pid = url.searchParams.get('project_id');
        if (pid && !access.can(pid)) throw new h.HttpError(404, 'Proyecto no encontrado');
        return send(200, listWork(db, access, { projectId: pid, archived: url.searchParams.get('archived') === '1' }));
      }
      if (id && !sub && m === 'GET') {
        const d = workDetail(db, id, { user, access });
        return send(200, { ...d, ...workCockpit(db, d), channels: Object.fromEntries(Object.entries(CHANNEL_INFO).map(([k, v]) => [k, v.label])) });
      }
      if (id && sub && ['connectors', 'chat', 'items', 'questions', 'tasks', 'links', 'needs', 'flow', 'delivery'].includes(sub)) return await cockpitRoutes({ id, sub, sub2, parts });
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
    if (err instanceof WorkError || err instanceof FeedbackError || err instanceof ConnectorsError) return send(err.status, { error: err.message });
    throw err;
  }
  return false;
}
