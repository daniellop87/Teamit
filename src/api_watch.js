import {
  WATCH_TEMPLATES, WatchError, acceptItem, backfillBriefs, countNew, createWatch, deleteWatch, dismissItem, getItem, listItems, listWatches, recentReminders, runWatchNow, snoozeItem, updateWatch,
} from './watch.js';
import { assignItem, assignOptions } from './watch_assign.js';
import { actOnItem } from './watch_act.js';
import { createConversation, sendMessage } from './chat.js';
import { connectorCaller } from './timetrack.js';
import { ActionError, applyAction, dismissAction, listActions, redirectAction } from './connector_actions.js';
import { usableConnectors } from './mcp/registry.js';
import { recheckOnOpen, recheckRunning, recheckStatus, recheckTools, recheckUser, restoreItem } from './watch_recheck.js';

/** Lo que necesita la comprobación de los avisos: el lector de conectores y, si hay modelo de verdad, el modelo. */
export function recheckDeps({ db, runtime, vault, settings, env = process.env, caller = null }) {
  const real = (settings?.runtime ?? 'mock') !== 'mock';
  return { tools: recheckTools({ db, vault, runtime, env, caller }), runtime: real ? runtime : null, env };
}
/** Al abrir la Bandeja, el Tablero u Hoy: comprueba los avisos en segundo plano si hace más de 10 minutos. */
export function openedScreen(args) {
  try { return recheckOnOpen(args.db, args.user, recheckDeps(args)); } catch { return false; }
}

/**
 * Vigilancias proactivas (/api/watch) y cambios propuestos por los agentes (/api/changes).
 * Las vigilancias las crean los administradores (usan los conectores de la empresa) y son privadas de quien las crea.
 * Devuelve true si atendió la petición.
 */
export async function watchApi({ db, runtime, vault, settings, worker = null, req, res, url, user, parts, env, h, access, caller = null }) {
  const [resource, id, sub, subId] = parts;
  if (resource !== 'watch' && resource !== 'changes') return false;
  const send = (status, body) => h.send(res, status, body);

  try {
    if (resource === 'changes') {
      if (!id && req.method === 'GET') {
        send(200, listActions(db, access, { status: url.searchParams.get('status') || null, sourceId: url.searchParams.get('ticket_id') || null }));
        return true;
      }
      if (id && req.method === 'POST' && (sub === 'apply' || sub === 'dismiss')) {
        const done = sub === 'apply' ? await applyAction(db, vault, id, user, access) : dismissAction(db, id, user, access);
        // Hecho el cambio, la tarea que lo propuso sigue con su resultado (si ya no le queda nada pendiente).
        if (sub === 'apply' && worker && done.source_type === 'ticket') {
          const t = db.prepare('SELECT status, assignee_id FROM tickets WHERE id = ?').get(done.source_id);
          const pending = db.prepare("SELECT 1 AS x FROM connector_actions WHERE source_type = 'ticket' AND source_id = ? AND status = 'proposed'").get(done.source_id)
            ?? db.prepare("SELECT 1 AS x FROM approvals WHERE ticket_id = ? AND status = 'pending'").get(done.source_id);
          if (t && t.status !== 'done' && t.assignee_id && !pending) { try { worker.enqueue(done.source_id, `user:${user.username}`); } catch { /* queda en su estado */ } }
        }
        send(200, done);
        return true;
      }
      // «Pedir otra cosa»: { text } con lo que la persona quiere en su lugar. Vuelve al agente que lo propuso.
      if (id && req.method === 'POST' && sub === 'redirect') {
        const body = await h.readJson(req);
        send(200, redirectAction(db, id, user, access, body.text, { worker }));
        return true;
      }
      return false;
    }

    if (!id && req.method === 'GET') {
      // Los avisos antiguos sin resumen corto lo reciben en segundo plano; la pantalla lo muestra al refrescar.
      if ((settings?.runtime ?? 'mock') !== 'mock') backfillBriefs(db, runtime, user, { env }).catch(() => {});
      // La Bandeja y el Tablero piden esto al abrirse: los avisos pendientes se vuelven a comprobar si hace más de 10 min.
      openedScreen({ db, runtime, vault, settings, env, user, caller });
      send(200, {
        watches: listWatches(db, user),
        items: listItems(db, user, { limit: 150 }),
        resolved: listItems(db, user, { status: 'resolved', limit: 30 }),
        recheck: recheckStatus(db, user),
        new_count: countNew(db, user),
        templates: WATCH_TEMPLATES,
        can_manage: access.admin,
        demo: (settings?.runtime ?? 'mock') === 'mock',
        connectors: access.admin ? usableConnectors(db, 'general').length : 0,
      });
      return true;
    }
    if (id === 'count' && req.method === 'GET') {
      send(200, { new: countNew(db, user), reminders: recentReminders(db, user), changes: listActions(db, access, { status: 'proposed' }).length });
      return true;
    }
    // «Comprobar ahora» de toda la Bandeja: en segundo plano (puede tardar); la pantalla vuelve a pedir la lista.
    if (id === 'recheck' && !sub && req.method === 'POST') {
      if (recheckRunning(user.username)) throw new WatchError('Ya se están comprobando tus avisos', 409);
      recheckUser(db, user, recheckDeps({ db, runtime, vault, settings, env, caller })).catch((e) => console.error('Avisos: no se han podido comprobar', e.message));
      send(202, { started: true, recheck: recheckStatus(db, user) });
      return true;
    }
    // «Comprobar ahora» de un aviso: espera a la respuesta y devuelve el aviso como queda.
    if (id === 'items' && sub && subId === 'recheck' && req.method === 'POST') {
      getItem(db, sub, user); // 404 si no es suyo
      const result = await recheckUser(db, user, { ...recheckDeps({ db, runtime, vault, settings, env, caller }), ids: [sub] });
      send(200, { item: getItem(db, sub, user), result });
      return true;
    }
    // «Deshacer» de un aviso que se retiró solo: vuelve a pendientes.
    if (id === 'items' && sub && subId === 'restore' && req.method === 'POST') {
      send(200, restoreItem(db, sub, user));
      return true;
    }
    // Un aviso con su «por qué» y la revisión que lo vio.
    if (id === 'items' && sub && !subId && req.method === 'GET') {
      send(200, getItem(db, sub, user));
      return true;
    }
    // «Asignar a una persona»: GET da las sugerencias; POST { person_id, mode: incident|remind, fields, confirm }.
    if (id === 'items' && sub && subId === 'assign' && req.method === 'GET') {
      send(200, assignOptions(db, sub, user, { access }));
      return true;
    }
    if (id === 'items' && sub && subId === 'assign' && req.method === 'POST') {
      const body = await h.readJson(req);
      send(200, await assignItem(db, sub, user, body, { access, caller: caller ?? connectorCaller({ db, vault, runtime, env }) }));
      return true;
    }
    // Un botón o la respuesta de una pregunta de la tarjeta: { key, text?, confirm? } (watch_act.js). Lo que escribe en
    // Gestión, sin confirm, solo devuelve el resumen.
    if (id === 'items' && sub && subId === 'act' && req.method === 'POST') {
      const body = await h.readJson(req);
      const ask = ({ text, context }) => {
        const conversationId = createConversation(db, { projectId: null, createdBy: user.username });
        try { sendMessage(db, runtime, conversationId, text, env, vault, { context, proposeOnly: true }); } catch (err) { throw new WatchError(err.message, err.status ?? 409); }
        return { conversation_id: conversationId };
      };
      send(200, await actOnItem(db, sub, user, body, { access, worker, ask, caller: caller ?? connectorCaller({ db, vault, runtime, env }) }));
      return true;
    }
    // En lote (lo que ofrece el resumen de la Bandeja): { action: snooze|dismiss, ids, until? }. Es el mismo posponer o
    // descartar de uno en uno, con sus comprobaciones (cada aviso, solo si es tuyo y sigue pendiente). Como mucho 50.
    if (id === 'items' && sub === 'batch' && !subId && req.method === 'POST') {
      const b = await h.readJson(req);
      const action = String(b?.action ?? '');
      if (!['snooze', 'dismiss'].includes(action)) throw new h.HttpError(400, 'Acción no válida (snooze o dismiss)');
      const ids = [...new Set((Array.isArray(b?.ids) ? b.ids : []).map((x) => String(x ?? '')).filter(Boolean))];
      if (!ids.length) throw new h.HttpError(400, 'Faltan los avisos');
      if (ids.length > 50) throw new h.HttpError(400, 'Como mucho 50 avisos de una vez');
      if (action === 'snooze' && b?.until == null) throw new h.HttpError(400, 'Falta hasta cuándo');
      const done = [], failed = [];
      for (const x of ids) {
        try { action === 'snooze' ? snoozeItem(db, x, user, b.until) : dismissItem(db, x, user); done.push(x); }
        catch (err) { failed.push({ id: x, error: err.message }); }
      }
      if (!done.length) throw new h.HttpError(failed.some((f) => /No encontrado|no existe/i.test(f.error)) ? 404 : 409, failed[0]?.error || 'No se ha podido');
      send(200, { action, done: done.length, failed });
      return true;
    }
    if (id === 'items' && sub && subId === 'snooze' && req.method === 'POST') {
      const b = await h.readJson(req);
      send(200, snoozeItem(db, sub, user, b.until ?? null));
      return true;
    }
    if (id === 'items' && sub && req.method === 'POST' && (subId === 'accept' || subId === 'dismiss')) {
      send(200, subId === 'accept' ? acceptItem(db, sub, user, access, { worker }) : dismissItem(db, sub, user));
      return true;
    }
    if (!id && req.method === 'POST') {
      if (!access.admin) throw new h.HttpError(403, 'Solo los administradores crean vigilancias');
      send(201, createWatch(db, await h.readJson(req), user));
      return true;
    }
    if (id && !sub && req.method === 'PUT') {
      send(200, updateWatch(db, id, await h.readJson(req), user));
      return true;
    }
    if (id && !sub && req.method === 'DELETE') {
      send(200, deleteWatch(db, id, user));
      return true;
    }
    if (id && sub === 'run' && req.method === 'POST') {
      send(202, runWatchNow(db, runtime, vault, id, user, { env }));
      return true;
    }
  } catch (err) {
    if (err instanceof WatchError || err instanceof ActionError) throw new h.HttpError(err.status ?? 400, err.message);
    throw err;
  }
  return false;
}
