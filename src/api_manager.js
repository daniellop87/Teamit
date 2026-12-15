import {
  LABELS, ManagerError, briefing, briefingNow, correctItem, doItem, doMany, editItem, goodLog, ignoreMany, graduateRule, ignoreItem, listLog, listRules,
  managerSettings, openProposals, readMany, saveManagerSettings, seeBriefing, setWatchMode, undoLog, updateRule, useManagerWorker, watchView,
} from './manager.js';
import { connectorCaller } from './timetrack.js';
import { WatchError } from './watch.js';
import { watchPauseState } from './watch_pause.js';

/**
 * «El Manager digiere» (/api/manager). Todo es de quien pregunta: nadie ve ni toca lo de otra persona.
 *   GET  /api/manager                          ajustes, «Qué vigilo» (vigilancias con su modo y lo de la semana), reglas y etiquetas
 *   PUT  /api/manager/settings                 { max_interrupts?, briefing_times?, calm?, training? }
 *   PUT  /api/manager/watches/:id              { mode?, client?, training? }
 *   GET  /api/manager/briefing                 el parte de ahora (o lo que haría, si aún no toca)
 *   POST /api/manager/briefing/now             prepara el parte ahora
 *   POST /api/manager/briefing/:id/seen        «Visto»
 *   GET  /api/manager/proposals                lo que haría con lo pendiente
 *   POST /api/manager/items/:id/do             «Hazlo» { always?, confirm? } (lo de Gestión, sin confirm, devuelve el resumen)
 *   POST /api/manager/items/:id/correct        «Así no» { action, agent?, text, scope: case|client|always, run?, confirm? }
 *   POST /api/manager/items/:id/ignore         «Ignorar»
 *   POST /api/manager/items/:id/edit           «Editar» { text }: el texto para Gestión o el encargo (no hace nada; «Hazlo» lo usa)
 *   POST /api/manager/do                       «Hazlo con las marcadas» { ids, confirm }
 *   POST /api/manager/ignore | /read           «Ignorar las marcadas» / «Leído» en bloque { ids }
 *   GET  /api/manager/log?kind=                «Lo que ha hecho el Manager»
 *   POST /api/manager/log/:id/good | /undo     «Bien hecho» / «Deshacer»
 *   GET  /api/manager/rules                    «Lo que ha aprendido»
 *   PUT  /api/manager/rules/:id                { action?, agent?, explanation?, state? }
 *   POST /api/manager/rules/:id/graduate       { yes }: «¿Lo hago solo a partir de ahora?»
 */
export async function managerApi({ db, runtime, vault, worker = null, req, res, url, user, parts, env, h, access, caller = null }) {
  const [resource, what, id, sub] = parts;
  if (resource !== 'manager') return false;
  if (worker) useManagerWorker(worker);
  const send = (status, body) => h.send(res, status, body);
  const me = user.id ? user : { ...user, id: db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)?.id };
  const deps = () => ({ access, worker, caller: caller ?? connectorCaller({ db, vault, runtime, env }) });
  const body = async () => (req.method === 'GET' ? {} : await h.readJson(req));
  try {
    if (!what && req.method === 'GET') {
      const watches = db.prepare('SELECT * FROM watches WHERE created_by = ? ORDER BY created_at').all(me.username).map((w) => watchView(db, w));
      const agents = db.prepare("SELECT id, name FROM agents WHERE retired_at IS NULL AND kind != 'sub' ORDER BY name").all();
      send(200, { settings: managerSettings(db, me), watches, rules: listRules(db, me), labels: LABELS, agents, watch_pause: watchPauseState(db, me) });
      return true;
    }
    if (what === 'settings' && !id && req.method === 'PUT') { send(200, { settings: saveManagerSettings(db, me, await body()) }); return true; }
    if (what === 'watches' && id && !sub && req.method === 'PUT') { send(200, setWatchMode(db, me, id, await body())); return true; }
    if (what === 'briefing' && !id && req.method === 'GET') { send(200, { briefing: briefing(db, me, { force: true }) }); return true; }
    if (what === 'briefing' && id === 'now' && req.method === 'POST') { send(200, { briefing: briefingNow(db, me) }); return true; }
    if (what === 'briefing' && id && sub === 'seen' && req.method === 'POST') { send(200, seeBriefing(db, me, id)); return true; }
    if (what === 'proposals' && !id && req.method === 'GET') { send(200, { proposals: openProposals(db, me) }); return true; }
    if (what === 'items' && id && req.method === 'POST') {
      const b = await body();
      if (sub === 'do') { send(200, await doItem(db, me, id, { always: b.always === true, confirm: b.confirm === true }, deps())); return true; }
      if (sub === 'correct') { send(200, await correctItem(db, me, id, b, deps())); return true; }
      if (sub === 'ignore') { send(200, ignoreItem(db, me, id)); return true; }
      if (sub === 'edit') { send(200, editItem(db, me, id, { text: b.text })); return true; }
    }
    if (what === 'do' && !id && req.method === 'POST') {
      const b = await body();
      send(200, await doMany(db, me, b.ids, { confirm: b.confirm === true }, deps()));
      return true;
    }
    if ((what === 'ignore' || what === 'read') && !id && req.method === 'POST') {
      const b = await body();
      send(200, what === 'ignore' ? ignoreMany(db, me, b.ids) : readMany(db, me, b.ids));
      return true;
    }
    if (what === 'log' && !id && req.method === 'GET') { send(200, { log: listLog(db, me, { kind: url?.searchParams?.get('kind') || null }) }); return true; }
    if (what === 'log' && id && sub === 'good' && req.method === 'POST') { send(200, goodLog(db, me, id)); return true; }
    if (what === 'log' && id && sub === 'undo' && req.method === 'POST') { send(200, undoLog(db, me, id, { worker })); return true; }
    if (what === 'rules' && !id && req.method === 'GET') { send(200, { rules: listRules(db, me, { all: url?.searchParams?.get('all') === '1' }) }); return true; }
    if (what === 'rules' && id && !sub && req.method === 'PUT') { send(200, { rule: updateRule(db, me, id, await body()) }); return true; }
    if (what === 'rules' && id && sub === 'graduate' && req.method === 'POST') { const b = await body(); send(200, { rule: graduateRule(db, me, id, b.yes === true) }); return true; }
  } catch (err) {
    if (err instanceof ManagerError || err instanceof WatchError || err.status) throw new h.HttpError(err.status ?? 400, err.message);
    throw err;
  }
  return false;
}
