import {
  ChatError, applyAction, canUseConversation, clearNow, compactNow, contextReport, createConversation, deleteConversation, dismissAction, editQueued,
  getConversation, listConversations, redirectAction, removeQueued, resumeQueue, retryLast, sendMessage, sendQueuedNow, setConversationModel, stopTurn, waitLive, MANAGER_ID,
} from './chat.js';
import { MODEL_CHOICES } from './chat_context.js';
import { autoWrite, usableConnectors } from './mcp/registry.js';
import { billingView } from './billing.js';
import { runtimeAuth } from './claude_auth.js';

/**
 * Rutas del chat con el IT Manager. Cada conversación es privada de quien la crea (los demás reciben 404).
 * Devuelve true si atendió la petición.
 */
export async function chatApi({ db, runtime, vault, settings, worker = null, req, res, url, user, parts, env, h, access, caller = null }) {
  const [resource, id, sub, subId, verb] = parts;
  if (resource !== 'chat') return false;

  const own = (conversationId) => {
    const data = getConversation(db, conversationId);
    if (!data || !canUseConversation(data.conversation, user)) throw new h.HttpError(404, 'Conversación no encontrada');
    return data;
  };

  // Datos para pintar el chat: con quién se habla y si los agentes son reales o de demostración.
  if (id === 'info' && req.method === 'GET') {
    const manager = db.prepare('SELECT id, name, title FROM agents WHERE id = ? AND retired_at IS NULL').get(MANAGER_ID);
    // A qué sistemas puede consultar el IT Manager en el proyecto indicado (solo si la persona tiene acceso a él).
    const pid = url.searchParams.get('project_id') || 'general';
    const connectors = access.can(pid) ? usableConnectors(db, pid).map((c) => ({ slug: c.slug, name: c.name })) : [];
    const real = (settings?.runtime ?? 'mock') === 'claude';
    // Si Claude Code dijo que no tiene sesión, el chat lo avisa con un botón para entrar (en vez de fallar en cada mensaje).
    // También si una llamada dijo que la sesión ha caducado (aunque `claude auth status` siga viendo credenciales).
    const loginNeeded = real && (billingView(env).auth?.logged_in === false || runtimeAuth().status === 'expired');
    // /model: con agentes reales se puede elegir el modelo de cada conversación (en demostración no cambia nada).
    h.send(res, 200, { manager: manager ?? null, demo: !real, login_needed: loginNeeded, connectors, auto_write: connectors.length > 0 && autoWrite(db), models: MODEL_CHOICES, models_enabled: real });
    return true;
  }

  if (!id && req.method === 'GET') {
    h.send(res, 200, listConversations(db, user.username));
    return true;
  }

  if (!id && req.method === 'POST') {
    const body = await h.readJson(req);
    const projectId = body.project_id ? String(body.project_id) : null;
    if (projectId && !access.can(projectId)) throw new h.HttpError(404, 'Proyecto no encontrado');
    const conversationId = createConversation(db, { projectId, createdBy: user.username });
    h.send(res, 201, getConversation(db, conversationId));
    return true;
  }

  // Aprobar o descartar lo que propone el IT Manager
  if (id === 'actions' && sub && req.method === 'POST' && (subId === 'apply' || subId === 'dismiss')) {
    const action = subId === 'apply'
      ? await applyAction(db, runtime, sub, user, access, env, vault, { worker, caller })
      : dismissAction(db, sub, user);
    h.send(res, 200, action);
    return true;
  }
  // «Pedir otra cosa» sobre un cambio propuesto: { text }. La conversación sigue con esa indicación.
  if (id === 'actions' && sub && subId === 'redirect' && req.method === 'POST') {
    const body = await h.readJson(req);
    h.send(res, 200, redirectAction(db, runtime, sub, user, access, body.text, env, vault));
    return true;
  }

  if (id && id !== 'actions' && !sub && req.method === 'GET') {
    h.send(res, 200, own(id));
    return true;
  }

  // Si el IT Manager está respondiendo, el mensaje va a la cola (queued) y se envía solo cuando le toque.
  if (id && id !== 'actions' && sub === 'messages' && req.method === 'POST') {
    own(id);
    const body = await h.readJson(req);
    // «Modo conversación» (voice: true): nunca va a la cola (se habla por turnos) y en ese turno no se escribe ni se
    // confirma nada; la respuesta lleva lo que se dice en voz alta (spoken).
    const voice = body.voice === true;
    const { queued } = sendMessage(db, runtime, id, body.body, env, vault, voice ? { voice: true, queueIfBusy: false } : {});
    h.send(res, 202, { ...getConversation(db, id), queued });
    return true;
  }

  // La respuesta en directo: espera larga (?since=<seq>&wait=<ms>) que vuelve en cuanto hay algo nuevo.
  if (id && id !== 'actions' && sub === 'live' && !subId && req.method === 'GET') {
    own(id);
    const since = Number(url.searchParams.get('since')) || 0;
    const wait = Math.max(0, Math.min(Number(url.searchParams.get('wait')) || 0, 20_000));
    const view = await waitLive(db, id, since, wait, (stop) => req.on('close', stop));
    if (!res.writableEnded && !res.destroyed) h.send(res, 200, view);
    return true;
  }

  // «Reintentar»: vuelve a responder a la última pregunta (la respuesta fallida se quita; la pregunta no se repite).
  if (id && id !== 'actions' && sub === 'retry' && !subId && req.method === 'POST') {
    own(id);
    retryLast(db, runtime, id, env, vault);
    h.send(res, 202, getConversation(db, id));
    return true;
  }

  // «Parar»: corta la respuesta en curso (se queda lo escrito, marcado como interrumpido) y deja la cola en pausa.
  if (id && id !== 'actions' && sub === 'stop' && !subId && req.method === 'POST') {
    own(id);
    const stopped = stopTurn(db, id);
    h.send(res, 200, { stopped });
    return true;
  }
  if (id && id !== 'actions' && sub === 'resume' && !subId && req.method === 'POST') {
    own(id);
    h.send(res, 200, resumeQueue(db, runtime, id, env, vault));
    return true;
  }

  // La cola: cambiar el texto, quitar o «Enviar ahora» (para la respuesta en curso y envía ese).
  if (id && id !== 'actions' && sub === 'queue' && subId) {
    own(id);
    if (!verb && req.method === 'PATCH') {
      const body = await h.readJson(req);
      h.send(res, 200, { queue: editQueued(db, id, subId, body.body) });
      return true;
    }
    if (!verb && req.method === 'DELETE') {
      h.send(res, 200, { queue: removeQueued(db, id, subId) });
      return true;
    }
    if (verb === 'now' && req.method === 'POST') {
      h.send(res, 200, sendQueuedNow(db, runtime, id, subId, env, vault));
      return true;
    }
  }

  // Órdenes del chat, como en Claude Code: /compact [instrucciones], /clear, /context (y /cost), /model.
  if (id && id !== 'actions' && sub === 'compact' && !subId && req.method === 'POST') {
    own(id);
    const body = await h.readJson(req);
    const r = await compactNow(db, runtime, id, typeof body.instructions === 'string' ? body.instructions : '', env);
    h.send(res, 200, { ...r, ...getConversation(db, id) });
    return true;
  }
  if (id && id !== 'actions' && sub === 'clear' && !subId && req.method === 'POST') {
    own(id);
    clearNow(db, id);
    h.send(res, 200, getConversation(db, id));
    return true;
  }
  if (id && id !== 'actions' && sub === 'context' && !subId && req.method === 'GET') {
    own(id);
    h.send(res, 200, contextReport(db, id, env));
    return true;
  }
  if (id && id !== 'actions' && sub === 'model' && !subId && req.method === 'PUT') {
    own(id);
    const body = await h.readJson(req);
    h.send(res, 200, setConversationModel(db, id, body.model));
    return true;
  }

  if (id && id !== 'actions' && !sub && req.method === 'DELETE') {
    own(id);
    if (getConversation(db, id).conversation.status === 'thinking') throw new ChatError('El IT Manager está respondiendo; espera a que termine', 409);
    deleteConversation(db, id);
    h.send(res, 200, { deleted: id });
    return true;
  }

  return false;
}
