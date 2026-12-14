import { logEvent } from './events.js';
import { createProxmox, isInsecureTls } from './proxmox.js';
import { checkProxmox } from './vm-check.js';
import { normalizePolicy, parsePolicy } from './vm-policy.js';
import { describeVmRow } from './permission_requests.js';

/**
 * Rutas de las maquinas virtuales de los agentes:
 *   GET  /api/vms?project_id=&status=      maquinas (solo de los proyectos a los que se tiene acceso)
 *   GET  /api/vms/pending                  peticiones que esperan aprobacion
 *   GET  /api/vms/:id                      una maquina con sus ultimos comandos
 *   POST /api/vms/:id/approve | reject | destroy | extend      (administrador o responsable del proyecto)
 *   GET  /api/projects/:id/vm-policy       politica del proyecto
 *   PUT  /api/projects/:id/vm-policy       fijar la politica (solo administradores)
 *   POST /api/projects/:id/vm-policy/test  comprobar la conexion con Proxmox y la politica (solo administradores)
 */
export async function vmsApi({ db, vault, vms, req, res, user, parts, url, h, access }) {
  const [resource, id, sub, sub2] = parts;
  const actor = `user:${user.username}`;
  const off = () => { throw new h.HttpError(409, 'Las máquinas virtuales no están activas en este servidor (hace falta el vault)'); };

  if (resource === 'projects' && id && sub === 'vm-policy') {
    if (!vms || !vault) off();
    if (!access.can(id) && !access.admin) throw new h.HttpError(404, 'Proyecto no encontrado');
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id)) throw new h.HttpError(404, 'Proyecto no encontrado');
    if (!sub2 && req.method === 'GET') { h.send(res, 200, { policy: parsePolicy(db.prepare('SELECT vm_policy FROM projects WHERE id = ?').get(id).vm_policy), connections: vault.list().filter((s) => s.type === 'proxmox').map((s) => ({ name: s.name, enabled: !!s.enabled })) }); return true; }
    if (!access.admin) throw new h.HttpError(403, 'Solo los administradores cambian la política de máquinas');
    if (!sub2 && req.method === 'PUT') {
      const body = await h.readJson(req);
      let policy;
      try { policy = normalizePolicy(body); } catch (e) { throw new h.HttpError(400, e.message); }
      if (policy.enabled) {
        const c = vault.list().find((s) => s.name === policy.connection);
        if (!c || c.type !== 'proxmox') throw new h.HttpError(400, `La credencial "${policy.connection}" no existe o no es de tipo proxmox`);
      }
      const before = parsePolicy(db.prepare('SELECT vm_policy FROM projects WHERE id = ?').get(id).vm_policy);
      db.prepare('UPDATE projects SET vm_policy = ? WHERE id = ?').run(JSON.stringify(policy), id);
      logEvent(db, { actor, type: 'vm_policy_changed', entity_type: 'project', entity_id: id, project_id: id, detail: { enabled: policy.enabled, was_enabled: before.enabled, connection: policy.connection, templates: policy.templates.map((t) => t.name), quotas: policy.quotas } });
      h.send(res, 200, { policy });
      return true;
    }
    if (sub2 === 'test' && req.method === 'POST') {
      const body = await h.readJson(req);
      let policy;
      try { policy = normalizePolicy({ ...parsePolicy(db.prepare('SELECT vm_policy FROM projects WHERE id = ?').get(id).vm_policy), ...body }); } catch (e) { throw new h.HttpError(400, e.message); }
      let px;
      try {
        const { params, fields } = vault.internal(policy.connection, { purpose: 'test', actor });
        px = createProxmox({ url: params.url, tokenId: params.token_id, secret: fields.secret, fingerprint: params.fingerprint ?? null, insecureTls: isInsecureTls(params.insecure_tls) });
        h.send(res, 200, await checkProxmox({ px, policy, node: policy.node ?? params.node }));
      } catch (e) {
        h.send(res, 200, { ok: false, results: [{ name: 'credencial', ok: false, level: 'fail', detail: e.message }] });
      }
      return true;
    }
    return false;
  }

  if (resource !== 'vms') return false;
  if (!vms) off();
  const view = (v) => ({
    ...v, project: db.prepare('SELECT name FROM projects WHERE id = ?').get(v.project_id)?.name ?? v.project_id,
    ...(v.status === 'pending_approval' ? { perm: describeVmRow(db, db.prepare('SELECT * FROM vms WHERE id = ?').get(v.id), access) } : {}), // qué se pide y qué se puede recordar
  });

  if (!id && req.method === 'GET') {
    const scope = access.sql('project_id');
    const where = [scope.clause]; const args = [...scope.args];
    if (url.searchParams.get('project_id')) { where.push('project_id = ?'); args.push(url.searchParams.get('project_id')); }
    const st = url.searchParams.get('status');
    if (st) { where.push('status = ?'); args.push(st); } else where.push("status NOT IN ('destroyed', 'rejected')");
    h.send(res, 200, db.prepare(`SELECT * FROM vms WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`).all(...args).map((r) => view(vms.view(r))));
    return true;
  }
  if (id === 'pending' && req.method === 'GET') { h.send(res, 200, vms.pending(access.ids).map(view)); return true; }

  const row = db.prepare('SELECT * FROM vms WHERE id = ?').get(id);
  if (!row) throw new h.HttpError(404, 'No encontrado');
  if (!access.can(row.project_id)) throw new h.HttpError(404, 'No encontrado');
  if (!sub && req.method === 'GET') { h.send(res, 200, view(vms.get(row.project_id, row.id))); return true; }
  if (req.method === 'POST' && ['approve', 'reject', 'destroy', 'extend'].includes(sub)) {
    if (!access.isManager(row.project_id)) throw new h.HttpError(403, 'Solo los administradores y responsables del proyecto deciden sobre las máquinas');
    const body = await h.readJson(req);
    const c = { projectId: row.project_id };
    if (sub === 'approve') { h.send(res, 200, view(await vms.decide(row.id, true, actor))); return true; }
    if (sub === 'reject') { h.send(res, 200, view(await vms.decide(row.id, false, actor, { reason: body.reason }))); return true; }
    if (sub === 'extend') { h.send(res, 200, view(vms.extend(c, row.id, body.hours))); return true; }
    h.send(res, 200, view(await vms.destroy(c, row.id, { reason: `destruida por ${user.username}`, actor }))); return true;
  }
  return false;
}
