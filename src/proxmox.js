import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

/**
 * Cliente minimo de la API de Proxmox VE (sin dependencias). Solo lo que Teamit necesita para que los agentes trabajen en maquinas
 * virtuales a traves del intermediario: clonar plantillas, configurar, arrancar, ejecutar comandos con el agente invitado de QEMU,
 * instantaneas y destruir.
 *
 * Seguridad:
 *  - Autenticacion con un token de API (`PVEAPIToken=usuario@dominio!nombre=secreto`), con los permisos que le des en Proxmox.
 *  - Certificado: lo normal es que Proxmox use uno propio, asi que se puede FIJAR su huella SHA-256. La huella se comprueba en el
 *    apretón de manos TLS ANTES de enviar el token, y la peticion viaja por ese mismo socket verificado (Node no llama a
 *    checkServerIdentity con certificados autofirmados, por eso no se usa).
 *  - El token no aparece en errores ni en registros.
 */

export class ProxmoxError extends Error {
  constructor(message, status = 502, code = 'proxmox') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_BYTES = 8 * 1024 * 1024;
const int = (v, name) => { const n = Number(v); if (!Number.isInteger(n) || n < 100 || n > 999_999_999) throw new ProxmoxError(`${name} no válido`, 400, 'bad_arg'); return n; };
const seg = (v, name) => { if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(v))) throw new ProxmoxError(`${name} no valido`, 400, 'bad_arg'); return String(v); };

/** Handshake TLS con huella fijada: devuelve un socket YA verificado (o falla sin haber enviado nada). */
function connectPinned(u, fingerprint, timeoutMs) {
  return new Promise((resolve, reject) => {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const s = tlsConnect({ host, port: Number(u.port || 443), servername: isIP(host) ? undefined : host, rejectUnauthorized: false });
    s.setTimeout(timeoutMs, () => s.destroy(new ProxmoxError('Tiempo agotado al conectar con Proxmox', 504, 'timeout')));
    s.once('secureConnect', () => {
      const got = String(s.getPeerCertificate()?.fingerprint256 ?? '').toUpperCase();
      if (got !== fingerprint) {
        s.destroy();
        reject(new ProxmoxError('La huella del certificado de Proxmox no coincide con la configurada: no se envia nada. Si has renovado el certificado, actualiza la huella; si no, alguien podria estar interceptando la conexión.', 495, 'fingerprint'));
        return;
      }
      s.setTimeout(0);
      resolve(s);
    });
    s.once('error', (e) => reject(e instanceof ProxmoxError ? e : new ProxmoxError(`No se pudo conectar con Proxmox (${e.code ?? e.message})`, 502, 'connect')));
  });
}

/** El ajuste `insecure_tls` del vault se guarda como texto: solo "true" (o true) desactiva la comprobacion del certificado. */
export const isInsecureTls = (v) => v === true || v === 'true';

export function createProxmox({ url, tokenId, secret, fingerprint = null, insecureTls = false, timeoutMs = 20_000 }) {
  const base = new URL(url);
  const auth = `PVEAPIToken=${tokenId}=${secret}`;
  const pin = fingerprint ? String(fingerprint).toUpperCase() : null;

  async function call(method, path, { query, body, timeout = timeoutMs } = {}) {
    const qs = query ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))}` : '';
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = { authorization: auth, accept: 'application/json', ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) };
    const opts = { method, host: base.hostname.replace(/^\[|\]$/g, ''), port: base.port || (base.protocol === 'https:' ? 443 : 80), path: `/api2/json${path}${qs}`, headers, timeout };
    // Con `createConnection` no puede haber `agent: false`: Node usaria otra conexion en lugar del socket que ya se verifico.
    if (!(base.protocol === 'https:' && pin)) opts.agent = false;
    if (base.protocol === 'https:') {
      if (pin) { const sock = await connectPinned(base, pin, timeout); opts.createConnection = () => sock; } else opts.rejectUnauthorized = !insecureTls;
    }
    return new Promise((resolve, reject) => {
      const req = (base.protocol === 'https:' ? httpsRequest : httpRequest)(opts, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => { size += c.length; if (size > MAX_BYTES) { req.destroy(new ProxmoxError('Respuesta de Proxmox demasiado grande', 502, 'too_big')); return; } chunks.push(c); });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* no JSON */ }
          if (res.statusCode >= 400) {
            const detail = [json?.message, json?.errors ? Object.entries(json.errors).map(([k, v]) => `${k}: ${v}`).join('; ') : ''].filter(Boolean).join(' · ');
            const msg = String(res.statusMessage ?? '').replace(/[^\x20-\x7e]/g, '');
            reject(new ProxmoxError(`Proxmox respondio ${res.statusCode}${msg ? ` ${msg}` : ''}${detail ? ` (${detail.slice(0, 300)})` : ''}`, res.statusCode === 401 || res.statusCode === 403 ? res.statusCode : 502, res.statusCode === 401 ? 'auth' : res.statusCode === 403 ? 'forbidden' : 'api'));
            return;
          }
          resolve(json && 'data' in json ? json.data : json);
        });
      });
      req.on('timeout', () => req.destroy(new ProxmoxError('Tiempo agotado esperando a Proxmox', 504, 'timeout')));
      req.on('error', (e) => reject(e instanceof ProxmoxError ? e : new ProxmoxError(`No se pudo hablar con Proxmox (${e.code ?? e.message})`, 502, 'connect')));
      if (payload) req.write(payload);
      req.end();
    });
  }

  const vm = (node, vmid) => `/nodes/${seg(node, 'nodo')}/qemu/${int(vmid, 'vmid')}`;

  const api = {
    call,
    version: () => call('GET', '/version'),
    nodes: () => call('GET', '/nodes'),
    permissions: (path) => call('GET', '/access/permissions', { query: path ? { path } : undefined }),
    nextId: async () => Number(await call('GET', '/cluster/nextid')),
    pool: (pool) => call('GET', `/pools/${seg(pool, 'pool')}`),
    listVms: (node) => call('GET', `/nodes/${seg(node, 'nodo')}/qemu`),
    status: (node, vmid) => call('GET', `${vm(node, vmid)}/status/current`),
    config: (node, vmid) => call('GET', `${vm(node, vmid)}/config`),
    clone: (node, vmid, p) => call('POST', `${vm(node, vmid)}/clone`, { body: { newid: int(p.newid, 'newid'), name: p.name, pool: p.pool, full: p.full === false ? 0 : 1, ...(p.storage ? { storage: p.storage } : {}), ...(p.target ? { target: p.target } : {}) } }),
    setConfig: (node, vmid, cfg) => call('PUT', `${vm(node, vmid)}/config`, { body: cfg }),
    start: (node, vmid) => call('POST', `${vm(node, vmid)}/status/start`),
    shutdown: (node, vmid) => call('POST', `${vm(node, vmid)}/status/shutdown`, { body: { timeout: 30 } }),
    stop: (node, vmid) => call('POST', `${vm(node, vmid)}/status/stop`),
    reboot: (node, vmid) => call('POST', `${vm(node, vmid)}/status/reboot`),
    destroy: (node, vmid) => call('DELETE', vm(node, vmid), { query: { purge: 1, 'destroy-unreferenced-disks': 1 } }),
    snapshots: (node, vmid) => call('GET', `${vm(node, vmid)}/snapshot`),
    snapshot: (node, vmid, name, description = '') => call('POST', `${vm(node, vmid)}/snapshot`, { body: { snapname: seg(name, 'nombre de la instantanea'), description, vmstate: 0 } }),
    rollback: (node, vmid, name) => call('POST', `${vm(node, vmid)}/snapshot/${seg(name, 'nombre de la instantanea')}/rollback`),
    deleteSnapshot: (node, vmid, name) => call('DELETE', `${vm(node, vmid)}/snapshot/${seg(name, 'nombre de la instantanea')}`),
    agentPing: (node, vmid) => call('POST', `${vm(node, vmid)}/agent/ping`),
    agentNetwork: (node, vmid) => call('GET', `${vm(node, vmid)}/agent/network-get-interfaces`),
    agentExec: (node, vmid, command, inputData) => call('POST', `${vm(node, vmid)}/agent/exec`, { body: { command, ...(inputData ? { 'input-data': inputData } : {}) } }),
    agentExecStatus: (node, vmid, pid) => call('GET', `${vm(node, vmid)}/agent/exec-status`, { query: { pid: Number(pid) } }),
    agentWriteFile: (node, vmid, file, content) => call('POST', `${vm(node, vmid)}/agent/file-write`, { body: { file, content } }),
    agentReadFile: (node, vmid, file) => call('GET', `${vm(node, vmid)}/agent/file-read`, { query: { file } }),

    /** Espera a que termine una tarea de Proxmox (UPID). Lanza si termina con error. */
    async waitTask(node, upid, { timeoutMs: limit = 120_000, pollMs = 500 } = {}) {
      if (typeof upid !== 'string' || !upid.startsWith('UPID:')) return; // algunas operaciones son sincronas y no devuelven tarea
      const end = Date.now() + limit;
      for (;;) {
        const t = await call('GET', `/nodes/${seg(node, 'nodo')}/tasks/${encodeURIComponent(upid)}/status`);
        if (t?.status === 'stopped') {
          if (t.exitstatus && t.exitstatus !== 'OK') throw new ProxmoxError(`La tarea de Proxmox fallo: ${String(t.exitstatus).slice(0, 300)}`, 502, 'task');
          return;
        }
        if (Date.now() > end) throw new ProxmoxError('La tarea de Proxmox no termino a tiempo', 504, 'timeout');
        await new Promise((r) => setTimeout(r, pollMs));
      }
    },
  };
  // Todos los metodos devuelven una promesa: un argumento no valido es un rechazo, no una excepcion sincrona.
  for (const k of Object.keys(api)) { const f = api[k]; api[k] = async (...a) => f(...a); }
  return api;
}
