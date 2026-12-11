import { connectorCaller } from './timetrack.js';
import { incidentOptions } from './timenow.js';
import {
  INSIGHT_MONTHS, PeopleError, approveAssignment, createPerson, deletePerson, dismissAssignment, getPerson, importTechnicians,
  listAssignments, listPeople, listTechnicians, proposeAssignment, refreshInsights, suggest, suggestedSkills, updatePerson, workFor,
} from './people.js';

/**
 * /api/people/…: «Equipo humano». Leer el directorio y pedir sugerencias, cualquiera con sesión (sin las notas, que solo
 * ven los administradores). Editar, traer de Gestión, refrescar lo que dice Gestión y decir «sí» a una asignación: solo
 * administradores. Proponer una asignación no escribe nada en Gestión.
 *
 *   GET    /api/people                       personas (con «Lo que dice Gestión» y cómo están hoy)
 *   POST   /api/people                       alta
 *   GET    /api/people/:id                   una persona (+ habilidades que sugiere Gestión)
 *   PATCH  /api/people/:id                   editar
 *   DELETE /api/people/:id                   borrar
 *   POST   /api/people/:id/insights          vuelve a leer su historial de Gestión { months }
 *   GET    /api/people/:id/work              «cosas que puede hacer»: incidencias abiertas sin asignar que encajan
 *   GET    /api/people/technicians           técnicos de Gestión (listar_asignables), para enlazar a mano
 *   POST   /api/people/import                trae y enlaza los técnicos de Gestión
 *   GET    /api/people/categories            categorías de Gestión (empezar_aqui), para sugerir habilidades
 *   GET    /api/people/suggest?kind=&ref=    las 1–3 personas que mejor encajan (o POST con { kind, ref, title, client, group, categories })
 *   GET    /api/people/assignments           asignaciones propuestas y decididas
 *   POST   /api/people/assignments           { kind, ref, person_id, reason, title, score } → propuesta (no escribe en Gestión)
 *   POST   /api/people/assignments/:id/approve   el «sí»: asigna en Gestión
 *   POST   /api/people/assignments/:id/dismiss
 */
export async function peopleApi({ db, runtime, vault, req, res, url, user, parts, h, env = process.env, caller = null }) {
  const [resource, id, sub] = parts;
  if (resource !== 'people') return false;
  const admin = user.role === 'admin';
  const m = req.method;
  const send = (status, body) => (h.send(res, status, body), true);
  const call = caller ?? connectorCaller({ db, vault, runtime, env });
  const onlyAdmin = () => { if (!admin) throw new h.HttpError(403, 'Solo los administradores cambian el equipo humano'); };
  const actor = `user:${user.username}`;
  try {
    if (!id && m === 'GET') return send(200, listPeople(db, { admin, all: admin && url.searchParams.get('all') === '1' }));
    if (!id && m === 'POST') { onlyAdmin(); const pid = createPerson(db, await h.readJson(req), { actor }); return send(201, getPerson(db, pid, { admin })); }
    if (id === 'technicians' && m === 'GET') { onlyAdmin(); return send(200, { technicians: await listTechnicians(db, { caller: call }) }); }
    if (id === 'import' && m === 'POST') { onlyAdmin(); const b = await h.readJson(req); return send(200, await importTechnicians(db, { caller: call, actor, create: b.create !== false })); }
    if (id === 'categories' && m === 'GET') {
      onlyAdmin();
      const r = await incidentOptions(db, { caller: call });
      return send(200, { categories: r.options?.categories ?? [], groups: r.options?.groups ?? [], organizations: r.options?.organizations ?? [], missing: r.missing ?? null });
    }
    if (id === 'suggest' && (m === 'GET' || m === 'POST')) {
      const q = m === 'GET' ? Object.fromEntries(url.searchParams) : await h.readJson(req);
      return send(200, await suggest(db, q, { caller: call, user }));
    }
    if (id === 'assignments') {
      if (!sub && m === 'GET') return send(200, listAssignments(db, { status: url.searchParams.get('status') || null }));
      if (!sub && m === 'POST') return send(201, proposeAssignment(db, user, await h.readJson(req)));
      if (sub && parts[3] === 'approve' && m === 'POST') {
        if (!admin) throw new h.HttpError(403, 'Asignar en Gestión lo aprueba un administrador');
        return send(200, await approveAssignment(db, user, sub, { caller: call }));
      }
      if (sub && parts[3] === 'dismiss' && m === 'POST') {
        const a = db.prepare('SELECT created_by FROM team_assignments WHERE id = ?').get(sub);
        if (!a) throw new PeopleError('Asignación no encontrada', 404);
        if (!admin && a.created_by !== user.username) throw new h.HttpError(403, 'Solo quien la propuso o un administrador puede descartarla');
        return send(200, dismissAssignment(db, user, sub));
      }
      return false;
    }
    if (id && !sub && m === 'GET') { const p = getPerson(db, id, { admin }); return send(200, { ...p, suggested_skills: suggestedSkills(p) }); }
    if (id && !sub && m === 'PATCH') { onlyAdmin(); updatePerson(db, id, await h.readJson(req), { actor }); return send(200, getPerson(db, id, { admin })); }
    if (id && !sub && m === 'DELETE') { onlyAdmin(); deletePerson(db, id, { actor }); return send(200, { ok: true }); }
    if (id && sub === 'insights' && m === 'POST') {
      onlyAdmin();
      const b = await h.readJson(req);
      const months = Math.min(24, Math.max(1, Math.round(Number(b.months) || INSIGHT_MONTHS)));
      return send(200, await refreshInsights(db, id, { caller: call, months }));
    }
    if (id && sub === 'work' && m === 'GET') return send(200, await workFor(db, id, { caller: call }));
  } catch (err) {
    if (err instanceof PeopleError) return send(err.status, { error: err.message, ...(err.missing ? { missing: err.missing } : {}) });
    throw err;
  }
  return false;
}
