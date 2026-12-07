import { startTickets } from './dispatch.js';
import { logEvent } from './events.js';
import { LabError, createHypothesis, discoverProxmox, listHypotheses, normalizeProxmoxUrl, prepareScript, probeTls } from './lab.js';
import { createProxmox, isInsecureTls } from './proxmox.js';
import { parsePolicy } from './vm-policy.js';

/**
 * El laboratorio (conectar Proxmox sin escribir JSON y validar hipotesis con pruebas reales):
 *   POST /api/lab/proxmox/probe        mira el certificado de una direccion SIN enviar credenciales (administradores)
 *   POST /api/lab/proxmox/discover     que ve un token: nodos, pools, almacenamientos, redes y plantillas (administradores)
 *   POST /api/lab/proxmox/connect      guarda la conexion en el vault como credencial interna (administradores)
 *   POST /api/lab/proxmox/script       guion para preparar Proxmox: pool, usuario, token y permisos minimos (administradores)
 *   GET  /api/projects/:id/lab/test    estado de la ultima prueba completa
 *   POST /api/projects/:id/lab/test    crea, usa y destruye una maquina de verdad para comprobar que todo funciona (administradores)
 *   GET  /api/projects/:id/lab/hypotheses     hipotesis del proyecto con su conclusion
 *   POST /api/projects/:id/lab/hypotheses     pide validar una hipotesis: crea el ticket y pone al agente a trabajar
 */
export async function labApi({ db, vault, vms, labTests, worker, req, res, user, parts, h, access, createClient = createProxmox, probe = probeTls }) {
  const [resource, id, sub, sub2] = parts;
  const actor = `user:${user.username}`;
  const guard = async (fn) => {
    try { return await fn(); } catch (e) {
      if (e instanceof LabError) throw new h.HttpError(e.status, e.message);
      throw e;
    }
  };
  const needVault = () => { if (!vault || !vms) throw new h.HttpError(409, 'Las máquinas virtuales no están activas en este servidor (hace falta el vault)'); };

  if (resource === 'lab' && id === 'proxmox' && req.method === 'POST' && !sub2) {
    if (!access.admin) throw new h.HttpError(403, 'Solo los administradores configuran la conexión con Proxmox');
    const body = await h.readJson(req);

    if (sub === 'script') {
      h.send(res, 200, { script: await guard(() => prepareScript({ pool: body.pool || 'teamit', user: body.user || 'teamit', token: body.token || 'agentes', storage: body.storage || '', bridge: body.bridge || '', templates: body.templates ?? [] })) });
      return true;
    }
    if (sub === 'probe') {
      const url = await guard(() => normalizeProxmoxUrl(body.url));
      h.send(res, 200, { url, ...(await guard(() => probe(url))) });
      return true;
    }
    if (sub === 'discover' || sub === 'connect') {
      needVault();
      // O una conexion ya guardada (por su nombre), o los datos de una nueva. El secreto nunca vuelve en la respuesta.
      let conn;
      if (sub === 'discover' && body.connection) {
        try {
          const { params, fields } = vault.internal(String(body.connection), { purpose: 'lab-discover', actor });
          conn = { url: params.url, token_id: params.token_id, secret: fields.secret, fingerprint: params.fingerprint ?? null, insecure_tls: isInsecureTls(params.insecure_tls), node: params.node ?? null };
        } catch (e) { throw new h.HttpError(e.status ?? 400, e.message); }
      } else {
        const tokenId = String(body.token_id ?? '').trim();
        const secret = String(body.secret ?? '').trim();
        if (!/^[^\s!@]+@[A-Za-z0-9_.-]+![A-Za-z0-9_.-]+$/.test(tokenId)) throw new h.HttpError(400, 'El id del token tiene la forma usuario@dominio!nombre (por ejemplo teamit@pve!agentes)');
        if (secret.length < 8) throw new h.HttpError(400, 'Falta el secreto del token (Proxmox lo enseña una sola vez, al crearlo)');
        const fingerprint = String(body.fingerprint ?? '').trim().toUpperCase() || null;
        if (fingerprint && !/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)) throw new h.HttpError(400, 'La huella del certificado no tiene el formato esperado');
        conn = { url: await guard(() => normalizeProxmoxUrl(body.url)), token_id: tokenId, secret, fingerprint, insecure_tls: false, node: body.node ? String(body.node) : null };
        // Sin huella fijada solo se acepta un certificado firmado por una autoridad reconocida: nunca se desactiva la comprobacion.
      }
      const px = createClient({ url: conn.url, tokenId: conn.token_id, secret: conn.secret, fingerprint: conn.fingerprint, insecureTls: conn.insecure_tls });
      let found;
      try { found = await discoverProxmox(px, { node: body.node ? String(body.node) : conn.node }); } catch (e) {
        const hint = e.status === 401 ? ' Revisa el id del token y su secreto.' : '';
        throw new h.HttpError(e.status === 401 || e.status === 403 ? 400 : 502, `${e.message}.${hint}`.replace(/\.\./g, '.'));
      }
      if (sub === 'discover') { h.send(res, 200, found); return true; }

      const name = String(body.name ?? 'proxmox').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(name)) throw new h.HttpError(400, 'El nombre de la conexión solo admite minúsculas, números, punto, guion y guion bajo');
      const params = { url: conn.url, token_id: conn.token_id, ...(conn.fingerprint ? { fingerprint: conn.fingerprint } : {}), ...(found.node ? { node: found.node } : {}) };
      const existing = vault.list().find((s) => s.name === name);
      const input = { type: 'proxmox', level: 'write', scope: 'global', description: 'Conexión con Proxmox para las máquinas del laboratorio (uso interno de Teamit: nunca se entrega a los agentes)', params, fields: { secret: conn.secret } };
      try {
        if (existing) {
          if (existing.type !== 'proxmox') throw new h.HttpError(409, `Ya hay una credencial llamada "${name}" de otro tipo: elige otro nombre`);
          // Se sustituye entera (no se mezcla un secreto nuevo con una direccion o una huella antiguas), y la nueva se guarda
          // ANTES de borrar la anterior: si algo falla, la conexion que habia sigue ahi.
          const fresh = vault.create({ ...input, name: `${name.slice(0, 40)}-nueva-${Date.now().toString(36)}` }, actor);
          vault.remove(existing.id, actor);
          vault.update(fresh, { name }, actor);
        } else vault.create({ ...input, name }, actor);
      } catch (e) {
        if (e instanceof h.HttpError) throw e;
        throw new h.HttpError(e.status ?? 400, e.message);
      }
      logEvent(db, { actor, type: 'lab_connected', detail: { connection: name, url: conn.url, node: found.node, pinned: !!conn.fingerprint, replaced: !!existing } });
      h.send(res, existing ? 200 : 201, { connection: name, replaced: !!existing, ...found });
      return true;
    }
    return false;
  }

  if (resource === 'projects' && id && sub === 'lab') {
    if (!access.can(id)) throw new h.HttpError(404, 'Proyecto no encontrado');
    const project = db.prepare('SELECT id, vm_policy FROM projects WHERE id = ?').get(id);
    if (!project) throw new h.HttpError(404, 'Proyecto no encontrado');

    if (sub2 === 'test') {
      needVault();
      if (req.method === 'GET') { h.send(res, 200, { test: labTests.get(id) }); return true; }
      if (req.method === 'POST') {
        if (!access.admin) throw new h.HttpError(403, 'Solo los administradores lanzan la prueba completa');
        const body = await h.readJson(req);
        const test = await guard(() => labTests.start({ projectId: id, policy: parsePolicy(project.vm_policy), actor, templateName: body.template ? String(body.template) : null }));
        logEvent(db, { actor, type: 'lab_test_started', entity_type: 'project', entity_id: id, project_id: id });
        h.send(res, 202, { test });
        return true;
      }
    }

    if (sub2 === 'hypotheses') {
      if (req.method === 'GET') { h.send(res, 200, { enabled: parsePolicy(project.vm_policy).enabled, hypotheses: listHypotheses(db, id) }); return true; }
      if (req.method === 'POST') {
        if (!parsePolicy(project.vm_policy).enabled) throw new h.HttpError(409, 'Este proyecto no tiene el laboratorio activado: sin máquinas no se puede probar nada');
        const body = await h.readJson(req);
        const made = await guard(() => createHypothesis(db, { projectId: id, statement: body.statement, expected: body.expected, assigneeId: body.assignee_id ?? 'sysadmin', createdBy: user.username }));
        logEvent(db, { actor, type: 'hypothesis_created', entity_type: 'ticket', entity_id: made.ticket_id, project_id: id });
        res.auditEntity = made.ticket_id;
        const started = startTickets(db, worker, [made.ticket_id]);
        h.send(res, 201, { ...made, started: started.started > 0, waiting: started.waiting[0]?.reason ?? null });
        return true;
      }
    }
    return false;
  }
  return false;
}
