// API del hub de diseño y de las mejoras que el equipo pide para él.
//   GET  /api/design-hub                 si está conectado, sus canales y lo último que dijo estado_canales (cualquiera)
//   POST /api/design-hub/refresh         vuelve a preguntar al hub (solo consultas)                       (administradores)
//   POST /api/design-hub/reads           deja como consulta sus herramientas de solo lectura               (administradores)
//   POST /api/design-hub/allow/:destino  añade el hub a la lista restringida de herramientas de un agente  (administradores)
//   GET  /api/tool-requests              las mejoras pedidas                                               (administradores)
//   PATCH /api/tool-requests/:id         { status: nueva|aceptada|descartada|hecha }                       (administradores)
//   GET  /api/tool-requests/:id/spec     «Copiar como petición»                                            (administradores)
//   POST /api/tool-requests/seen         el elemento de la Bandeja, visto                                  (administradores)
//   GET  /api/infra-sources              qué fuentes de infraestructura hay y cuáles se pueden usar         (cualquiera)
import { DESIGN_AGENTS, allowHubReads, findDesignHub, hubAllowedBy, hubOverview, hubToolKeys, refreshHubStatus } from './design_hub.js';
import { listToolRequests, markRequestsSeen, requestSpec, setRequestStatus } from './hub_requests.js';
import { getSettings, saveSettings } from './agent_settings.js';
import { infraOverview } from './infra_sources.js';

/** Quién diseña y si sus ajustes de Cerebro le dejan usar el hub (para la pantalla Diseños y el mapa). */
export function hubAgents(db) {
  const hub = findDesignHub(db);
  return DESIGN_AGENTS.map((id) => {
    const target = id === 'it-manager' ? 'chat' : id;
    const a = db.prepare('SELECT id, name FROM agents WHERE id = ? AND retired_at IS NULL').get(id);
    if (!a) return null;
    const skill = db.prepare("SELECT mode FROM agent_skill_docs WHERE agent_id = ? AND skill_id = 'hab-hub-diseno'").get(id);
    return { id, name: id === 'it-manager' ? 'IT Manager (chat)' : a.name, target, skill: skill?.mode ?? null, ...hubAllowedBy(db, hub, getSettings(db, target)) };
  }).filter(Boolean);
}

export async function designHubApi({ db, vault, req, res, user, parts, h }) {
  const [resource, id, sub] = parts;
  if (resource !== 'design-hub' && resource !== 'tool-requests' && resource !== 'infra-sources') return false;
  const admin = user?.role === 'admin';
  if (resource === 'infra-sources') {
    if (id || req.method !== 'GET') throw new h.HttpError(404, 'Ruta no encontrada');
    const o = infraOverview(db);
    if (admin) o.requests = db.prepare("SELECT COUNT(*) AS n FROM tool_requests WHERE status = 'nueva' AND hub = 'infra'").get().n;
    h.send(res, 200, o);
    return true;
  }
  const needAdmin = () => { if (!admin) throw new h.HttpError(403, 'Solo para administradores'); };
  const run = async (fn) => {
    try { return await fn(); } catch (err) {
      if (err instanceof h.HttpError) throw err;
      if (typeof err?.status === 'number' && err.status >= 400 && err.status < 600) throw new h.HttpError(err.status, err.message);
      throw err;
    }
  };
  const m = req.method;

  if (resource === 'design-hub') {
    if (!id && m === 'GET') {
      const o = hubOverview(db);
      if (admin) {
        o.agents = hubAgents(db);
        o.requests = db.prepare("SELECT COUNT(*) AS n FROM tool_requests WHERE status = 'nueva'").get().n;
      }
      h.send(res, 200, o);
      return true;
    }
    if (id === 'refresh' && m === 'POST') {
      needAdmin();
      await run(() => refreshHubStatus(db, vault, { actor: `user:${user.username}` }));
      h.send(res, 200, { ...hubOverview(db), agents: hubAgents(db) });
      return true;
    }
    if (id === 'reads' && m === 'POST') {
      needAdmin();
      const r = await run(() => allowHubReads(db, { actor: `user:${user.username}` }));
      h.send(res, 200, { ...r, ...hubOverview(db), agents: hubAgents(db) });
      return true;
    }
    if (id === 'allow' && sub && m === 'POST') {
      needAdmin();
      const hub = findDesignHub(db);
      if (!hub) throw new h.HttpError(404, 'No hay hub de diseño en Integraciones');
      const cur = getSettings(db, sub);
      if (Array.isArray(cur.tools)) {
        const tools = [...new Set([...cur.tools, ...hubToolKeys(db, hub)])];
        await run(() => saveSettings(db, sub, { model: cur.model, effort: cur.effort, max_usd: cur.max_usd, tools }, { author: user.username, user: user.username, via: 'ui' }, { note: 'Con las herramientas del hub de diseño' }));
      }
      h.send(res, 200, { agents: hubAgents(db) });
      return true;
    }
    throw new h.HttpError(404, 'Ruta no encontrada');
  }

  needAdmin();
  if (id === 'seen' && m === 'POST') { h.send(res, 200, markRequestsSeen(db, user)); return true; }
  if (!id && m === 'GET') { h.send(res, 200, { requests: listToolRequests(db) }); return true; }
  if (id && sub === 'spec' && m === 'GET') { h.send(res, 200, await run(() => requestSpec(db, id))); return true; }
  if (id && !sub && m === 'PATCH') {
    const b = (await h.readJson(req)) ?? {};
    h.send(res, 200, await run(() => setRequestStatus(db, id, String(b.status ?? ''), user.username)));
    return true;
  }
  throw new h.HttpError(404, 'Ruta no encontrada');
}
