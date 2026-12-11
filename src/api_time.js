import {
  DAY_RE, TimeError, assignBlocks, classifyUnknown, connectorCaller, dayOf, dayView, deleteRule, exportItems, forgetDay, getSettings,
  impute, ingestSamples, listRules, saveSettings, skipItems, timeTarget, undoEntry, weekOf, weekView,
} from './timetrack.js';
import { learnedActionTypes } from './userlearn.js';
import { createIncident, incidentOptions, nowView, searchTickets, setNow, updateIncident } from './timenow.js';
import {
  answerQuestion, calendarView, createDrafts, entriesCsv, imputeDrafts, listEntries, maybeSyncInBackground, nextQuestion, shiftDay, syncGestion,
  syncInfo, ticketUrlTemplate, updateDraft, validRange,
} from './timecal.js';
import { assist, suggestNote } from './timeassist.js';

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
 *
 * Calendario de imputaciones (lo imputado en Gestión, lo de Teamit, la actividad sin imputar y los huecos):
 *   GET    /api/time/calendar?from=&to=      los días del rango (como mucho 62); lee Gestión en segundo plano cada 30 min
 *   POST   /api/time/gestion/sync            { from, to }: «Actualizar desde Gestión»
 *   GET    /api/time/entries?from=&to=&client=&ticket=&source=gestion|teamit&status=draft|imputed|failed[&format=csv]
 *   POST   /api/time/entries                 { day, start_hm, end_hm, minutes, ticket_ref, description, impute }: borrador (y, con impute, imputarlo)
 *   PATCH  /api/time/entries/:id             cambiar un borrador o una imputación fallida
 *   POST   /api/time/entries/impute          { ids, force }: imputar borradores o reintentar los fallidos
 *   POST   /api/time/assist                  { text }: «Ayúdame a imputar» (deja borradores; no imputa)
 *   GET    /api/time/questions?skip=         la siguiente pregunta corta (ratos sin ticket, días que no llegan al objetivo)
 *   POST   /api/time/questions               { key, action: ticket|skip|personal, block_ids, ticket_ref, note }
 *   POST   /api/time/note                    { day, start_hm, end_hm, words }: una nota a partir de los títulos y tus palabras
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
  // Con el tipo de actuación que suele usar con cada cliente («Lo que sé de ti»), para proponerlo de entrada.
  if (id === 'incident' && sub === 'options' && m === 'GET') return send(200, { ...await incidentOptions(db, { caller: call, refresh: url.searchParams.get('refresh') === '1' }), learned_action_types: learnedActionTypes(db, user) }), true;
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
  if (id === 'entries' && sub && sub !== 'impute' && m === 'DELETE') return send(200, undoEntry(db, user, sub)), true;
  if (id === 'settings' && m === 'GET') return send(200, { ...getSettings(db, user.id), rules: listRules(db, user), ...timeTarget(db) }), true;
  if (id === 'settings' && m === 'PUT') {
    const body = await h.readJson(req);
    const { ignore, nudge_at, nudges, targets, weekend, gestion_name } = body;
    return send(200, saveSettings(db, user.id, Object.fromEntries(Object.entries({ ignore, nudge_at, nudges, targets, weekend, gestion_name }).filter(([, v]) => v !== undefined)))), true;
  }

  /* ---------- calendario de imputaciones ---------- */
  const rangeParams = () => {
    const from = url.searchParams.get('from') || weekOf(today)[0];
    const to = url.searchParams.get('to') || shiftDay(from, 6);
    return validRange(from, to);
  };
  if (id === 'calendar' && m === 'GET') {
    const [from, to] = rangeParams();
    const view = calendarView(db, user, { from, to, now });
    // La copia de Gestión, en segundo plano si tiene más de 30 minutos (como mucho una vez cada 30 minutos).
    const started = maybeSyncInBackground(db, user, { caller: call, from, to, now, env });
    return send(200, { ...view, sync: { ...view.sync, running: view.sync.running || started }, ...timeTarget(db) }), true;
  }
  if (id === 'gestion' && sub === 'sync' && m === 'POST') {
    const body = await h.readJson(req);
    const from = DAY_RE.test(String(body.from)) ? body.from : weekOf(today)[0];
    const to = DAY_RE.test(String(body.to)) ? body.to : shiftDay(from, 6);
    validRange(from, to);
    const r = await syncGestion(db, user, { caller: call, from, to, now });
    return send(200, { ...r, sync: syncInfo(db, user, now) }), true;
  }
  if (id === 'entries' && !sub && m === 'GET') {
    const [from, to] = rangeParams();
    const q = (k) => url.searchParams.get(k) ?? '';
    const rows = listEntries(db, user, { from, to, client: q('client'), ticket: q('ticket'), source: q('source'), status: q('status') });
    if (q('format') === 'csv') return send(200, { csv: entriesCsv(rows), rows: rows.length }), true;
    return send(200, { from, to, entries: rows, sync: syncInfo(db, user, now), ticket_url: ticketUrlTemplate(db), ...timeTarget(db) }), true;
  }
  if (id === 'entries' && !sub && m === 'POST') {
    // Apuntar desde el calendario: queda como borrador; con impute: true se imputa ya (el clic en «Imputar» es la aprobación).
    const body = await h.readJson(req);
    const drafts = createDrafts(db, user, Array.isArray(body.items) ? body.items : [body], { origin: 'manual', now, claimWindow: body.claim !== false });
    if (!body.impute) return send(201, { drafts }), true;
    try {
      return send(200, { drafts, ...(await imputeDrafts(db, user, { ids: drafts.map((d) => d.id), force: body.force === true }, { caller: call, now })) }), true;
    } catch (err) {
      if (err.missing) return send(409, { error: err.message, missing: err.missing, drafts }), true;
      throw err;
    }
  }
  if (id === 'entries' && sub === 'impute' && m === 'POST') {
    try {
      return send(200, await imputeDrafts(db, user, await h.readJson(req), { caller: call, now })), true;
    } catch (err) {
      if (err.missing) return send(409, { error: err.message, missing: err.missing }), true;
      throw err;
    }
  }
  if (id === 'entries' && sub && m === 'PATCH') return send(200, updateDraft(db, user, sub, await h.readJson(req), { now })), true;
  if (id === 'assist' && m === 'POST') return send(200, await assist(db, user, await h.readJson(req), { runtime, env, caller: call, now })), true;
  if (id === 'questions' && m === 'GET') return send(200, nextQuestion(db, user, { now, skip: (url.searchParams.get('skip') ?? '').split(',').filter(Boolean).slice(0, 100) })), true;
  if (id === 'questions' && m === 'POST') return send(200, answerQuestion(db, user, await h.readJson(req), { now })), true;
  if (id === 'note' && m === 'POST') {
    const body = await h.readJson(req);
    if (!DAY_RE.test(String(body.day))) throw new TimeError('Falta el día (AAAA-MM-DD)', 400);
    return send(200, suggestNote(db, user, body)), true;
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
