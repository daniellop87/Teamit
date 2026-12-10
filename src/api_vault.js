import { VaultError } from './vault/vault.js';
import { describedRequests, describedSecrets } from './vault_view.js';

/**
 * API del vault (solo administradores). Ningun endpoint devuelve valores salvo `reveal`, que esta desactivado por
 * defecto, exige motivo y queda en el registro. El vault no conoce la base principal: aqui se comprueba que el
 * proyecto, el conector y los agentes a los que se refiere un secreto existen.
 */
export async function vaultApi({ db, vault, connect = null, req, res, url, user, parts, h }) {
  const [resource, area, id, action] = parts;
  if (resource !== 'vault') return false;
  if (!vault) throw new h.HttpError(409, 'El vault de secretos no esta activo en este servidor');
  const actor = `user:${user.username}`;
  const q = (n) => url.searchParams.get(n);

  const checkRefs = (b) => {
    const pid = b.project_id;
    if ((b.scope === 'project' || pid) && b.scope !== 'global' && pid && !db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(pid)) throw new VaultError('project_id no existe');
    if (b.connector_id) {
      const c = db.prepare('SELECT * FROM connectors WHERE id = ?').get(b.connector_id);
      if (!c) throw new VaultError('connector_id no existe');
      if (c.scope === 'project' && pid && c.project_id !== pid) throw new VaultError('Ese conector pertenece a otro proyecto');
    }
    for (const a of b.agent_ids ?? []) if (!db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(a)) throw new VaultError(`El agente ${a} no existe`);
  };

  if (area === 'status' && req.method === 'GET') { h.send(res, 200, vault.status()); return true; }
  if (area === 'audit' && req.method === 'GET') {
    h.send(res, 200, vault.auditLog({ secret_id: q('secret_id') ?? undefined, action: q('action') ?? undefined, limit: Number(q('limit') ?? 100) || 100 }));
    return true;
  }

  if (area === 'secrets') {
    // Con nombre de persona, estado y quien la usa (?plain=1: tal cual, sin nada mas).
    if (!id && req.method === 'GET') { h.send(res, 200, q('plain') === '1' ? vault.list({ project_id: q('project_id') ?? undefined }) : describedSecrets(db, vault, { project_id: q('project_id') ?? undefined })); return true; }
    if (!id && req.method === 'POST') {
      const b = await h.readJson(req);
      checkRefs(b);
      const sid = vault.create(b, actor);
      h.send(res, 201, vault.get(sid));
      return true;
    }
    if (id && !action && req.method === 'GET') { h.send(res, 200, { ...vault.get(id), versions: vault.versions(id) }); return true; }
    if (id && !action && req.method === 'PATCH') {
      const b = await h.readJson(req);
      checkRefs({ ...vault.get(id), ...b });
      h.send(res, 200, vault.update(id, b, actor));
      return true;
    }
    if (id && !action && req.method === 'DELETE') { vault.remove(id, actor); h.send(res, 200, { deleted: id }); return true; }
    if (id && action === 'value' && req.method === 'PUT') {
      const b = await h.readJson(req);
      const version = vault.setValue(id, b.fields ?? {}, { actor, reason: b.reason ?? '', replace: !!b.replace });
      h.send(res, 200, { ...vault.get(id), version });
      return true;
    }
    if (id && action === 'rollback' && req.method === 'POST') {
      const b = await h.readJson(req);
      vault.rollback(id, Number(b.version), actor);
      h.send(res, 200, vault.get(id));
      return true;
    }
    // Probar la credencial (valida la clave SSH, hace una peticion de prueba o pide un token). No devuelve secretos.
    if (id && action === 'test' && req.method === 'POST') { h.send(res, 200, await vault.test(id, actor)); return true; }
    // OAuth con consentimiento: devuelve la direccion a la que debe ir el administrador para autorizar.
    if (id && action === 'oauth' && parts[4] === 'start' && req.method === 'POST') {
      // En el propio equipo (Teamit de escritorio) la vuelta puede ser a http://localhost: los proveedores lo admiten.
      const host = String(req.headers.host ?? '');
      const base = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) && !req.socket?.encrypted ? 'http://' + host : '';
      h.send(res, 200, vault.oauthStart(id, actor, { base }));
      return true;
    }
    // Inicio de sesion con codigo de dispositivo: empezar (codigo y direccion para la persona) y preguntar si ya ha entrado.
    if (id && action === 'oauth' && parts[4] === 'device' && !parts[5] && req.method === 'POST') { h.send(res, 200, await vault.oauthDeviceStart(id, actor)); return true; }
    if (id && action === 'oauth' && parts[4] === 'device' && parts[5] === 'poll' && req.method === 'POST') {
      const b = await h.readJson(req);
      h.send(res, 200, await vault.oauthDevicePoll(b.flow_id));
      return true;
    }
    if (id && action === 'reveal' && req.method === 'POST') {
      const b = await h.readJson(req);
      h.send(res, 200, { fields: vault.reveal(id, actor, b.reason) });
      return true;
    }
  }

  // «Conectar Microsoft 365» con un clic: Teamit crea la aplicación, da los permisos, guarda la credencial y crea el conector.
  //   GET  vault/connect                 proveedores que sabe conectar solo (pasos y permisos a elegir)
  //   POST vault/connect                 {provider, presets, write, audience, request_id?, duration?} -> primer código
  //   GET  vault/connect/<id>            cómo va · POST vault/connect/<id>/poll  un paso de la espera
  //   POST vault/connect/<id>/continue   seguir cuando un administrador ya ha aprobado (o pedir otro código)
  //   DELETE vault/connect/<id>          cancelar (se tira todo lo que había en memoria)
  if (area === 'connect') {
    if (!connect) throw new h.HttpError(409, 'Conectar con un clic no está disponible en este servidor');
    if (!id && req.method === 'GET') { h.send(res, 200, { providers: connect.providers() }); return true; }
    if (!id && req.method === 'POST') {
      const b = await h.readJson(req);
      h.send(res, 200, await connect.start(String(b.provider ?? ''), b, actor));
      return true;
    }
    if (id && !action && req.method === 'GET') { h.send(res, 200, connect.get(id, actor)); return true; }
    if (id && action === 'poll' && req.method === 'POST') { h.send(res, 200, await connect.poll(id, actor)); return true; }
    if (id && action === 'continue' && req.method === 'POST') { h.send(res, 200, await connect.continue(id, actor)); return true; }
    if (id && !action && req.method === 'DELETE') { h.send(res, 200, connect.cancel(id, actor)); return true; }
  }

  if (area === 'requests') {
    if (!id && req.method === 'GET') { h.send(res, 200, describedRequests(db, vault, { status: q('status') ?? undefined })); return true; }
    if (id && ['approve', 'reject'].includes(action) && req.method === 'POST') {
      const b = await h.readJson(req);
      h.send(res, 200, vault.decideRequest(id, action, { actor, hours: b.hours, duration: b.duration, secret_id: b.secret_id, note: b.note }));
      return true;
    }
  }
  if (area === 'grants') {
    if (!id && req.method === 'GET') { h.send(res, 200, vault.grants()); return true; }
    if (id && req.method === 'DELETE') { vault.revokeGrant(id, actor); h.send(res, 200, { revoked: id }); return true; }
  }
  return false;
}
