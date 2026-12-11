import { createConversation, sendMessage } from './chat.js';
import { connectorCaller } from './timetrack.js';
import {
  PendError, askText, doItem, editProposal, getItem, getState, isSyncing, markManual, pendientesView, prepareItem, reopenItem, syncUser, wantPrep,
} from './pendientes.js';

/**
 * «Te esperan en Gestión» (/api/pendientes). Solo administradores (usan el conector de Gestión de la empresa con su
 * cuenta) y cada uno solo lo suyo: lo de otra persona responde 404.
 *   GET  /api/pendientes[?sync=1]          la pantalla; con sync=1 sincroniza en segundo plano si hace más de 2 minutos
 *   POST /api/pendientes/sync              sincroniza ahora (solo lectura) y devuelve la pantalla
 *   GET  /api/pendientes/items/:id         un elemento
 *   POST /api/pendientes/items/:id/prepare prepara (o vuelve a preparar) la propuesta ahora
 *   POST /api/pendientes/items/:id/edit    «Cambiar»: { option, values, text } (solo valores válidos)
 *   POST /api/pendientes/items/:id/do      «Hacer esto»: sin confirm, el resumen exacto; con { confirm: true, token }, lo hace
 *   POST /api/pendientes/items/:id/ask     «Preguntar al IT Manager»: abre una conversación con el elemento como contexto
 *   POST /api/pendientes/items/:id/manual  «Lo hago yo en Gestión» ({ undo: true } lo deshace)
 */
const SYNC_ON_OPEN_MS = 2 * 60_000;

export async function pendientesApi({ db, runtime, vault, req, res, url, user, parts, env = process.env, h, access, caller = null }) {
  const [resource, what, id, sub] = parts;
  if (resource !== 'pendientes') return false;
  if (!access?.admin) throw new h.HttpError(403, '«Te esperan en Gestión» es para administradores');
  const send = (status, body) => h.send(res, status, body);
  const me = user.id ? user : { ...user, id: db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)?.id };
  if (!me.id) throw new h.HttpError(403, 'Sin usuario');
  const call = caller ?? connectorCaller({ db, vault, runtime, env });
  const demo = runtime?.name === 'mockRuntime';
  const view = () => pendientesView(db, me, { env, demo });
  const resync = () => { if (!isSyncing(me.id)) syncUser(db, me, { caller: call, env }).catch(() => {}); };
  try {
    if (!what && req.method === 'GET') {
      if (url.searchParams.get('sync') === '1') {
        const s = getState(db, me.id);
        if (!s.last_sync_at || Date.now() - s.last_sync_at > SYNC_ON_OPEN_MS) resync();
      }
      send(200, view());
      return true;
    }
    if (what === 'sync' && !id && req.method === 'POST') {
      const r = await syncUser(db, me, { caller: call, env });
      send(200, { sync: { status: r.status, error: r.error ?? '', counts: r.counts ?? null }, ...view() });
      return true;
    }
    if (what !== 'items' || !id) return false;
    if (!sub && req.method === 'GET') {
      send(200, getItem(db, me, id, { env }));
      return true;
    }
    if (req.method !== 'POST') return false;
    const body = await h.readJson(req);
    if (sub === 'prepare') {
      wantPrep(db, me, id);
      send(200, await prepareItem(db, me, id, { runtime, caller: call, env }));
      return true;
    }
    if (sub === 'edit') {
      send(200, editProposal(db, me, id, body ?? {}));
      return true;
    }
    if (sub === 'do') {
      send(200, await doItem(db, me, id, { confirm: body?.confirm === true, token: String(body?.token ?? ''), caller: call, onDone: resync }));
      return true;
    }
    if (sub === 'manual') {
      send(200, body?.undo === true ? reopenItem(db, me, id) : markManual(db, me, id));
      return true;
    }
    if (sub === 'ask') {
      const { text, context } = askText(getItem(db, me, id, { env }));
      const conversationId = createConversation(db, { projectId: null, createdBy: me.username });
      try { sendMessage(db, runtime, conversationId, text, env, vault, { context, proposeOnly: true }); } catch (err) { throw new PendError(err.message, err.status ?? 409); }
      send(200, { conversation_id: conversationId });
      return true;
    }
  } catch (err) {
    if (err instanceof PendError || err.status) throw new h.HttpError(err.status ?? 400, err.message);
    throw err;
  }
  return false;
}
