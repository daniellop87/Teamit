import { TeamLoadError, ensureFresh, getLoadSettings, getTeamLoad, personLoad, requestRefresh, saveLoadSettings } from './team_load.js';

/**
 * /api/team/load…: la carga del equipo en Gestión (ver team_load.js). Solo lee Gestión, nunca escribe.
 *
 *   GET  /api/team/load                 resumen: totales (incidencias, urgentes, sin asignar, nuevas hoy, proyectos, velas)
 *                                       y cada persona con su nivel, sus cifras y el porqué. Cualquiera con sesión.
 *                                       ?open=1 (al abrir Personas u Hoy): si lo último tiene más de 5 min, se relee en segundo plano.
 *   GET  /api/team/load/:personId       sus incidencias, proyectos, tareas y velas, con enlace a Gestión. Mismos permisos
 *                                       que su ficha en Personas (las personas inactivas, solo administradores).
 *   POST /api/team/load/refresh         «Actualizar»: relee ya (como mucho una vez por minuto, con los topes). Cualquiera.
 *   GET  /api/team/load/settings        umbrales, topes y horario. Cualquiera los ve.
 *   PUT  /api/team/load/settings        los cambia un administrador.
 */
export async function teamApi({ db, runtime, vault, req, res, url, user, parts, h, env = process.env, caller = null }) {
  const [resource, id, sub] = parts;
  if (resource !== 'team' || id !== 'load') return false;
  const admin = user.role === 'admin';
  const m = req.method;
  const send = (status, body) => (h.send(res, status, body), true);
  const deps = { caller, runtime, vault, env };
  try {
    if (!sub && m === 'GET') {
      if (url.searchParams.get('open') === '1') ensureFresh(db, deps);
      return send(200, getTeamLoad(db));
    }
    if (sub === 'refresh' && m === 'POST' && !parts[3]) return send(202, requestRefresh(db, deps));
    if (sub === 'settings' && !parts[3]) {
      if (m === 'GET') return send(200, getLoadSettings(db));
      if (m === 'PUT' || m === 'PATCH') {
        if (!admin) throw new h.HttpError(403, 'Solo los administradores cambian los ajustes de la carga');
        return send(200, saveLoadSettings(db, await h.readJson(req), { actor: `user:${user.username}` }));
      }
    }
    if (sub && !parts[3] && m === 'GET' && sub !== 'settings' && sub !== 'refresh') return send(200, personLoad(db, sub, { admin }));
  } catch (err) {
    if (err instanceof TeamLoadError) return send(err.status, { error: err.message });
    throw err;
  }
  return false;
}
