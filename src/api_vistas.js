// API de las vistas (pantallas hechas con piezas del catálogo; ver src/vista.js y desktop/ui/app/vista/):
//
//   GET    /api/vistas/manifest                 el catálogo que puede usar esta persona (piezas, acciones, proveedores)
//   POST   /api/vistas/validate {spec}          valida una vista: { ok, spec, issues } (el área de pruebas del «Catálogo»)
//   POST   /api/vistas/compose {intent, context}  compone una vista (modelo barato con tope, caché o la de reserva)
//   POST   /api/vistas/data {provider, params, type}  los datos de un proveedor, con la forma de la pieza que los pide
//   GET    /api/vistas/artifacts                «Mis artefactos» (solo los propios)
//   POST   /api/vistas/artifacts {kind, title, spec, pinned}
//   GET    /api/vistas/artifacts/:id            uno propio (404 si no existe o es de otra persona)
//   PATCH  /api/vistas/artifacts/:id {title, kind, pinned, spec}
//   DELETE /api/vistas/artifacts/:id
//   POST   /api/vistas/artifacts/:id/duplicate
//   GET    /api/vistas/usage                    (administradores) composiciones y gasto de los últimos 30 días
//   GET    /api/vistas/adaptive/:slot           la vista adaptativa de Hoy (hoy) o de la Bandeja (bandeja): la guardada si la
//                                               situación no ha cambiado de forma que importe y tiene menos de 30 min
//   POST   /api/vistas/adaptive/:slot/recompose «Recomponer»: vuelve a componer ya (con el cupo del día y el tope)
import { V, catalogSummary } from './vista.js';
import { fetchProvider, shapeFor, vistaCtxFor, VistaDataError } from './vista_providers.js';
import { composeVista, VistaError, VISTA_MAX_USD, VISTA_PER_DAY } from './vista_compose.js';
import { AdaptiveError, adaptiveVista } from './vista_adaptive.js';
import { ArtifactError, createArtifact, deleteArtifact, duplicateArtifact, getArtifact, listArtifacts, updateArtifact } from './vista_store.js';

export async function vistasApi({ db, runtime, req, res, user, parts, h, env = process.env }) {
  const [resource, kind, id, sub] = parts;
  if (resource !== 'vistas') return false;
  const send = (status, body) => { h.send(res, status, body); return true; };
  const ctx = vistaCtxFor(db, user);
  try {
    if (kind === 'manifest' && !id && req.method === 'GET') {
      // ctx: lo que necesita la pantalla para validar igual que aquí (hosts, si es administradora y sus proveedores).
      const providers = Object.fromEntries(Object.entries(ctx.providers || {}).filter(([, p]) => p.permission !== 'admin' || ctx.isAdmin));
      return send(200, { ...V.manifest(ctx), summary: catalogSummary(), max_usd: VISTA_MAX_USD, per_day: VISTA_PER_DAY, ctx: { hosts: ctx.hosts, isAdmin: ctx.isAdmin, providers } });
    }
    if (kind === 'validate' && !id && req.method === 'POST') {
      const body = await h.readJson(req);
      return send(200, V.validateVista(body?.spec, ctx));
    }
    if (kind === 'compose' && !id && req.method === 'POST') {
      const body = await h.readJson(req);
      return send(200, await composeVista(db, runtime, user, { intent: body?.intent, context: body?.context ?? null }, { env }));
    }
    if (kind === 'data' && !id && req.method === 'POST') {
      const body = await h.readJson(req);
      const type = String(body?.type || '');
      if (!V.COMPONENTS[type] || !V.COMPONENTS[type].bind) throw new VistaDataError('Esa pieza no enseña datos de un proveedor');
      const result = await fetchProvider(db, user, String(body?.provider || ''), body?.params || {});
      return send(200, { props: shapeFor(type, result) });
    }
    if (kind === 'adaptive' && id && !sub && req.method === 'GET') return send(200, await adaptiveVista(db, runtime, user, id, { env }));
    if (kind === 'adaptive' && id && sub === 'recompose' && req.method === 'POST') return send(200, await adaptiveVista(db, runtime, user, id, { env, force: true }));
    if (kind === 'usage' && !id && req.method === 'GET') {
      if (user.role !== 'admin') throw new h.HttpError(403, 'Solo para administradores');
      const since = Date.now() - 30 * 86400000;
      const rows = db.prepare('SELECT source, COUNT(*) AS n, SUM(cost_usd) AS cost, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens FROM vista_compose_log WHERE created_at >= ? GROUP BY source').all(since);
      return send(200, { since, by_source: rows });
    }
    if (kind === 'artifacts') {
      if (!id && req.method === 'GET') return send(200, { artifacts: listArtifacts(db, user, ctx), kinds: V.ARTIFACT_KINDS });
      if (!id && req.method === 'POST') { const body = await h.readJson(req); return send(201, createArtifact(db, user, body || {}, ctx)); }
      if (id && !sub && req.method === 'GET') return send(200, getArtifact(db, user, id, ctx));
      if (id && !sub && req.method === 'PATCH') { const body = await h.readJson(req); return send(200, updateArtifact(db, user, id, body || {}, ctx)); }
      if (id && !sub && req.method === 'DELETE') return send(200, deleteArtifact(db, user, id));
      if (id && sub === 'duplicate' && req.method === 'POST') return send(201, duplicateArtifact(db, user, id, ctx));
    }
  } catch (err) {
    if (err instanceof ArtifactError || err instanceof VistaError || err instanceof VistaDataError || err instanceof AdaptiveError) throw new h.HttpError(err.status, err.message);
    throw err;
  }
  return false;
}
