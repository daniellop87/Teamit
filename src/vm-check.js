/**
 * Comprobaciones de la conexion con Proxmox y de la politica de un proyecto. Solo lectura. Las usan la pantalla de configuracion
 * ("Probar conexion") y `node src/cli.js proxmox-check`, para que un fallo de permisos salga ANTES de que un agente lo encuentre.
 */
const CLONE = ['VM.Allocate', 'VM.Config.CPU', 'VM.Config.Memory', 'VM.Config.Network', 'VM.Config.Options', 'VM.PowerMgmt', 'VM.Snapshot', 'Pool.Audit'];
const hasPriv = (perm, name) => !!perm && (perm[name] === 1 || perm[name] === true);

export async function checkProxmox({ px, policy, node }) {
  const results = [];
  const add = (name, ok, detail = '', level = ok ? 'ok' : 'fail') => results.push({ name, ok: level !== 'fail', level, detail });
  const safe = async (name, fn, failHelp) => { try { return await fn(); } catch (e) { add(name, false, `${e.message}${failHelp ? ` — ${failHelp}` : ''}`); return undefined; } };

  const ver = await safe('conexion y token', () => px.version(), 'revisa la URL, el id del token, su secreto y la huella del certificado');
  if (!ver) return { ok: false, results };
  add('conexion y token', true, `Proxmox VE ${ver.version}`);

  const nodes = await safe('nodo', () => px.nodes());
  const n = node ?? policy.node;
  if (nodes) add('nodo', !!n && nodes.some((x) => x.node === n), n ? (nodes.some((x) => x.node === n) ? n : `El nodo ${n} no existe (hay: ${nodes.map((x) => x.node).join(', ')})`) : 'Falta indicar el nodo');
  if (!n || !policy.pool) return { ok: results.every((r) => r.ok), results };

  const pool = await safe('pool', () => px.pool(policy.pool), `crea el pool "${policy.pool}" en Proxmox (Datacenter > Permisos > Pools)`);
  if (pool) add('pool', true, `${policy.pool} (${(pool.members ?? []).length} elementos)`);

  const perm = await safe('permisos en el pool', () => px.permissions(`/pool/${policy.pool}`));
  if (perm) {
    const missing = CLONE.filter((p) => !hasPriv(perm, p));
    const agentOk = hasPriv(perm, 'VM.GuestAgent.Unrestricted') || hasPriv(perm, 'VM.Monitor');
    if (!agentOk) missing.push('VM.GuestAgent.Unrestricted (o VM.Monitor en Proxmox 8)');
    add('permisos en el pool', !missing.length, missing.length ? `Faltan: ${missing.join(', ')}. Asignalos al token sobre /pool/${policy.pool}` : 'completos');
  }

  for (const t of policy.templates) {
    const tp = await safe(`plantilla ${t.name}`, () => px.permissions(`/vms/${t.vmid}`));
    if (tp) add(`permiso para clonar ${t.name}`, hasPriv(tp, 'VM.Clone'), hasPriv(tp, 'VM.Clone') ? `VM.Clone sobre /vms/${t.vmid}` : `Falta VM.Clone sobre /vms/${t.vmid}`);
  }
  if (policy.storage) {
    const sp = await safe('almacenamiento', () => px.permissions(`/storage/${policy.storage}`));
    if (sp) add('permiso en el almacenamiento', hasPriv(sp, 'Datastore.AllocateSpace'), hasPriv(sp, 'Datastore.AllocateSpace') ? policy.storage : `Falta Datastore.AllocateSpace sobre /storage/${policy.storage}`);
  }

  const vms = await safe('plantillas', () => px.listVms(n));
  if (vms) {
    for (const t of policy.templates) {
      const v = vms.find((x) => Number(x.vmid) === t.vmid);
      add(`plantilla ${t.name} (${t.vmid})`, !!v && !!v.template, !v ? 'No existe' : v.template ? 'es una plantilla' : 'existe pero NO esta marcada como plantilla (clic derecho > Convertir en plantilla)');
    }
  }
  const nets = await safe('red', () => px.call('GET', `/nodes/${n}/network`), 'el token necesita Sys.Audit para comprobarla; no es obligatorio');
  if (nets) add('red aislada (bridge)', nets.some((x) => x.iface === policy.bridge), nets.some((x) => x.iface === policy.bridge) ? `${policy.bridge}${policy.vlan ? ` VLAN ${policy.vlan}` : ''}` : `No existe el bridge ${policy.bridge} en ${n}`);

  // Un token con permisos globales es un riesgo: este token solo deberia poder tocar el pool y las plantillas.
  const root = await px.permissions('/').catch(() => null);
  const broad = root ? ['VM.Allocate', 'Sys.Modify', 'Permissions.Modify'].filter((p) => hasPriv(root, p)) : [];
  add('el token no tiene permisos globales', !broad.length, broad.length ? `Tiene ${broad.join(', ')} sobre "/": un agente podria afectar a TODAS las maquinas. Restringe los permisos al pool` : 'solo permisos acotados', broad.length ? 'warn' : 'ok');
  return { ok: results.every((r) => r.ok), results };
}
