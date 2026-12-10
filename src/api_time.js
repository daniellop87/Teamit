import {
  DAY_RE, TimeError, assignBlocks, classifyUnknown, connectorCaller, dayOf, dayView, deleteRule, exportItems, forgetDay, getSettings,
  impute, ingestSamples, listRules, saveSettings, skipItems, timeTarget, undoEntry, weekOf, weekView,
} from './timetrack.js';
import { createIncident, incidentOptions, nowView, searchTickets, setNow, updateIncident } from './timenow.js';

/**
 * /api/time/…: «Mi tiempo». Todo va por el usuario de la sesión (o el de Teamit de escritorio): no hay ninguna ruta para ver
 * los datos de otra persona, tampoco para administradores.
 *
 *   POST   /api/time/samples            el escritorio manda un lote de muestras { samples: [{at, app, title, idle_ms, locked}], interval_ms }
 *   GET    /api/time/day?date=          el día: bloques, propuestas, imputaciones y totales (+ target: con qué se imputa)
 *   GET    /api/time/week?date=         la semana (lunes a domingo)
 *   POST   /api/time/assign             { block_ids, ticket_ref, ticket_title, client, label, scope: title|app|none }
 *   POST   /api/time/impute             { items: [{ day, ticket_ref, minutes, description, block_ids, ... }] }
 *   POST   /api/time/export             lo mismo, sin conector: devuelve { csv } y lo marca como exportado
 *   POST   /api/time/skip               «No imputar» (queda revisado)
 *   DELETE /api/time/entries/:id        deshace una exportación, un «no imputar» o un fallo
 *   DELETE /api/time/day?date=          borra los bloques sin imputar de ese día
 *   GET/PUT /api/time/settings          lo que no se registra, la hora del recordatorio, las reglas aprendidas
 *   DELETE /api/time/rules/:id          olvida una regla aprendida
 *   POST   /api/time/nudge/dismiss      { kind: day|week, day }
 *   GET    /api/time/now                lo que estás haciendo ahora (suposición, alternativas, qué hacer con la incidencia)
 *   POST   /api/time/now                { block_ids, action: confirm|assign|personal, ticket_ref, client, label, minutes }
 *   GET    /api/time/tickets?q=         buscar entre los tickets conocidos (un número escrito vale tal cual)
 *   GET    /api/time/incident/options   valores válidos de Gestión para crear una incidencia (empezar_aqui)
 *   POST   /api/time/incident           { action: create|update, ... }: solo con Gestión, tras revisarlo la persona
 */
export async function timeApi({ db, runtime, vault, req, res, url, user, parts, h, env = process.env, caller = null, clock = null }) {
  const [resource, id, sub] = parts;
  if (resource !== 'time') return false;
  if (!user?.id) throw new h.HttpError(401, 'No has iniciado sesión');
  const now = clock ? clock() : Date.now(); // los tests fijan el reloj
  const today = dayOf(now);
  const dateParam = () => {
    const d = url.searchParams.get('date') || today;
    if (!DAY_RE.test(d)) throw new TimeError('La fecha debe ser AAAA-MM-DD', 400);
    return d;
  };
  const send = (status, body) => h.send(res, status, body);
  const call = caller ?? connectorCaller({ db, vault, runtime, env });
  const m = req.method;

  if (id === 'samples' && m === 'POST') return send(200, ingestSamples(db, user, await h.readJson(req), { now })), true;
  if (id === 'now' && m === 'GET') return send(200, nowView(db, user, { now })), true;
  if (id === 'now' && m === 'POST') return send(200, setNow(db, user, await h.readJson(req), { now })), true;
  if (id === 'tickets' && m === 'GET') return send(200, { tickets: searchTickets(db, user, url.searchParams.get('q') ?? '', { now }) }), true;
  if (id === 'incident' && sub === 'options' && m === 'GET') return send(200, await incidentOptions(db, { caller: call, refresh: url.searchParams.get('refresh') === '1' })), true;
  if (id === 'incident' && !sub && m === 'POST') {
    const body = await h.readJson(req);
    try {
      const out = body.action === 'create' ? await createIncident(db, user, body, { caller: call, now }) : await updateIncident(db, user, body, { caller: call, now });
      return send(200, out), true;
    } catch (err) {
      if (err.missing) return send(409, { error: err.message, missing: err.missing }), true;
      throw err;
    }
  }
  if (id === 'day' && m === 'GET') {
    const day = dateParam();
    const view = dayView(db, user, day, { now });
    // Lo que las reglas no saben lo intenta un modelo barato en segundo plano; se verá al volver a cargar.
    if (view.totals.unknown_min >= 2) classifyUnknown(db, runtime, user, day, { env }).catch(() => {});
    return send(200, { ...view, ...timeTarget(db), settings: { nudge_at: getSettings(db, user.id).nudge_at } }), true;
  }
  if (id === 'day' && m === 'DELETE') return send(200, forgetDay(db, user, dateParam())), true;
  if (id === 'week' && m === 'GET') {
    const day = dateParam();
    return send(200, { ...weekView(db, user, day), days_list: weekOf(day), ...timeTarget(db) }), true;
  }
  if (id === 'assign' && m === 'POST') return send(200, assignBlocks(db, user, await h.readJson(req))), true;
  if (id === 'impute' && m === 'POST') {
    try {
      return send(200, await impute(db, user, await h.readJson(req), { caller: call })), true;
    } catch (err) {
      if (err.missing) return send(409, { error: err.message, missing: err.missing }), true;
      throw err;
    }
  }
  if (id === 'export' && m === 'POST') return send(200, exportItems(db, user, await h.readJson(req))), true;
  if (id === 'skip' && m === 'POST') return send(200, skipItems(db, user, await h.readJson(req))), true;
  if (id === 'entries' && sub && m === 'DELETE') return send(200, undoEntry(db, user, sub)), true;
  if (id === 'settings' && m === 'GET') return send(200, { ...getSettings(db, user.id), rules: listRules(db, user), ...timeTarget(db) }), true;
  if (id === 'settings' && m === 'PUT') {
    const body = await h.readJson(req);
    const { ignore, nudge_at, nudges } = body;
    return send(200, saveSettings(db, user.id, Object.fromEntries(Object.entries({ ignore, nudge_at, nudges }).filter(([, v]) => v !== undefined)))), true;
  }
  if (id === 'rules' && sub && m === 'DELETE') { deleteRule(db, user, sub); return send(200, { deleted: sub }), true; }
  if (id === 'nudge' && sub === 'dismiss' && m === 'POST') {
    const body = await h.readJson(req);
    const day = DAY_RE.test(String(body.day)) ? body.day : today;
    saveSettings(db, user.id, body.kind === 'week' ? { dismissed_week: weekOf(day)[0] } : { dismissed_day: day });
    return send(200, { ok: true }), true;
  }
  throw new h.HttpError(404, 'Ruta no encontrada');
}
