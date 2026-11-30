/**
 * Politica de maquinas virtuales de un proyecto. La fija un administrador; el intermediario la aplica en cada operacion.
 * El agente NUNCA elige donde se crea una maquina ni de que plantilla: solo pide dentro de lo que la politica permite.
 */

export class PolicyError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const bad = (m) => { throw new PolicyError(m); };
const intIn = (v, min, max, name, dflt) => {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) bad(`${name} debe ser un numero entero entre ${min} y ${max}`);
  return n;
};

export const DEFAULT_QUOTAS = { max_vms: 3, max_cores: 8, max_memory_mb: 16384, max_creates_per_run: 3, max_creates_per_day: 10, max_exec_per_run: 300 };

export function normalizePolicy(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = !!r.enabled;
  const p = {
    enabled,
    connection: String(r.connection ?? 'proxmox').toLowerCase(),
    node: r.node ? String(r.node) : null,
    pool: String(r.pool ?? ''),
    bridge: String(r.bridge ?? ''),
    vlan: r.vlan === null || r.vlan === undefined || r.vlan === '' ? null : intIn(r.vlan, 1, 4094, 'vlan'),
    storage: r.storage ? String(r.storage) : null,
    templates: [],
    quotas: { ...DEFAULT_QUOTAS },
    ttl_hours: { default: 8, max: 48 },
    allow_in_plan_mode: r.allow_in_plan_mode === undefined ? true : !!r.allow_in_plan_mode,
  };
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(p.connection)) bad('connection debe ser el nombre de una credencial del vault de tipo proxmox');
  if (p.node && !/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(p.node)) bad('node no valido');
  if (p.storage && !/^[A-Za-z0-9._-]{1,64}$/.test(p.storage)) bad('storage no valido');
  if (p.pool && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(p.pool)) bad('pool no valido (letras, numeros, guion y guion bajo)');
  if (p.bridge && !/^[A-Za-z0-9_.-]{1,15}$/.test(p.bridge)) bad('bridge no valido (nombre de la red virtual de Proxmox, hasta 15 caracteres)');

  const q = r.quotas ?? {};
  p.quotas = {
    max_vms: intIn(q.max_vms, 1, 50, 'quotas.max_vms', DEFAULT_QUOTAS.max_vms),
    max_cores: intIn(q.max_cores, 1, 256, 'quotas.max_cores', DEFAULT_QUOTAS.max_cores),
    max_memory_mb: intIn(q.max_memory_mb, 256, 2_097_152, 'quotas.max_memory_mb', DEFAULT_QUOTAS.max_memory_mb),
    max_creates_per_run: intIn(q.max_creates_per_run, 1, 20, 'quotas.max_creates_per_run', DEFAULT_QUOTAS.max_creates_per_run),
    max_creates_per_day: intIn(q.max_creates_per_day, 1, 200, 'quotas.max_creates_per_day', DEFAULT_QUOTAS.max_creates_per_day),
    max_exec_per_run: intIn(q.max_exec_per_run, 1, 5000, 'quotas.max_exec_per_run', DEFAULT_QUOTAS.max_exec_per_run),
  };
  const t = r.ttl_hours ?? {};
  p.ttl_hours = { default: intIn(t.default, 1, 720, 'ttl_hours.default', 8), max: intIn(t.max, 1, 720, 'ttl_hours.max', 48) };
  if (p.ttl_hours.default > p.ttl_hours.max) bad('ttl_hours.default no puede superar ttl_hours.max');

  const list = r.templates ?? [];
  if (!Array.isArray(list) || list.length > 20) bad('templates debe ser una lista de hasta 20 plantillas');
  const seenId = new Set();
  const seenName = new Set();
  for (const x of list) {
    const vmid = intIn(x?.vmid, 100, 999_999_999, 'template.vmid');
    const name = String(x?.name ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,59}$/.test(name)) bad(`Nombre de plantilla no valido: ${name || '(vacio)'}`);
    if (!['linux', 'windows'].includes(x?.os)) bad(`La plantilla ${name} necesita os: linux o windows`);
    if (seenId.has(vmid) || seenName.has(name.toLowerCase())) bad(`Plantilla repetida: ${name}`);
    seenId.add(vmid); seenName.add(name.toLowerCase());
    const approval = x.approval ?? (x.os === 'windows' ? 'required' : 'auto');
    if (!['auto', 'required'].includes(approval)) bad(`approval de ${name} debe ser auto o required`);
    const max_cores = intIn(x.max_cores, 1, 64, `${name}: max_cores`, 4);
    const max_memory_mb = intIn(x.max_memory_mb, 256, 524_288, `${name}: max_memory_mb`, 8192);
    p.templates.push({
      vmid, name, os: x.os, approval, max_cores, max_memory_mb,
      default_cores: Math.min(intIn(x.default_cores, 1, 64, `${name}: default_cores`, 2), max_cores),
      default_memory_mb: Math.min(intIn(x.default_memory_mb, 256, 524_288, `${name}: default_memory_mb`, 2048), max_memory_mb),
    });
  }
  if (enabled) {
    if (!p.pool) bad('Con las maquinas activadas hace falta un pool de Proxmox (donde viviran todas las maquinas de los agentes)');
    if (!p.bridge) bad('Con las maquinas activadas hace falta la red virtual (bridge) aislada donde se conectaran');
    if (!p.templates.length) bad('Con las maquinas activadas hace falta al menos una plantilla');
  }
  return p;
}

/** Politica guardada de un proyecto (JSON en projects.vm_policy); si esta vacia o dañada, desactivada. */
export function parsePolicy(text) {
  try {
    const raw = JSON.parse(text || '{}');
    return Object.keys(raw).length ? normalizePolicy(raw) : normalizePolicy({});
  } catch {
    return normalizePolicy({});
  }
}
