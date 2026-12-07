import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { isInsecureTls } from './proxmox.js';
import { checkProxmox } from './vm-check.js';

/**
 * El laboratorio: lo que hace falta para que conectar Teamit con Proxmox sea cosa de unos clics y para que el equipo pueda
 * validar hipotesis con pruebas reales.
 *
 *  - probeTls / discoverProxmox: mirar que hay al otro lado ANTES de configurar nada (certificado, nodos, pools, redes, plantillas).
 *  - prepareScript: el guion que deja Proxmox listo (pool, usuario, token y permisos minimos). Lo ejecuta la persona, no Teamit.
 *  - createLabTests: la prueba completa (crear una maquina, ejecutar dentro, instantanea, destruir) con su progreso.
 *  - hipotesis: un ticket con metodo (hipotesis, prueba, evidencia, conclusion) y la lectura del veredicto del agente.
 */

export class LabError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ------------------------------------------------------------------ conexion

/** Direccion de Proxmox normalizada: siempre https, sin ruta, y con el puerto 8006 si no se indica otro. */
export function normalizeProxmoxUrl(raw) {
  let text = String(raw ?? '').trim();
  if (!text) throw new LabError('Falta la dirección de Proxmox');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let u;
  try { u = new URL(text); } catch { throw new LabError('La dirección de Proxmox no es válida. Ejemplo: https://192.168.1.10:8006'); }
  if (u.protocol !== 'https:') throw new LabError('Proxmox se usa por https (ejemplo: https://192.168.1.10:8006)');
  if (u.username || u.password) throw new LabError('La dirección no debe llevar usuario ni contraseña');
  // `new URL` borra el :443 por ser el de https: solo se pone 8006 cuando la persona no escribio ningun puerto.
  const wrotePort = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]+\]|[^/:]+):\d+/i.test(text);
  if (!u.port && !wrotePort) u.port = '8006';
  return `https://${u.host}`;
}

/**
 * Se asoma al certificado de Proxmox SIN enviar ninguna credencial. Devuelve su huella para que la persona la compare con la que
 * enseña Proxmox (Nodo > Certificados) y quede fijada: a partir de ahi, Teamit no habla con nadie que presente otra.
 */
export function probeTls(url, { timeoutMs = 8000 } = {}) {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    const s = tlsConnect({ host, port: Number(u.port || 443), servername: isIP(host) ? undefined : host, rejectUnauthorized: false });
    const end = (fn, v) => { s.destroy(); fn(v); };
    s.setTimeout(timeoutMs, () => end(reject, new LabError(`${u.host} no responde. Comprueba la dirección y el puerto (Proxmox usa el 8006) y que este equipo llega a esa red.`, 504)));
    s.once('secureConnect', () => {
      const c = s.getPeerCertificate() ?? {};
      const fingerprint = String(c.fingerprint256 ?? '').toUpperCase();
      if (!fingerprint) return end(reject, new LabError('El servidor no ha presentado un certificado', 502));
      const expires = c.valid_to ? new Date(c.valid_to) : null;
      return end(resolve, {
        fingerprint,
        trusted: s.authorized === true, // true si lo firma una autoridad reconocida; lo normal en Proxmox es que sea propio (false)
        subject: c.subject?.CN ?? null,
        issuer: c.issuer?.CN ?? c.issuer?.O ?? null,
        expires_at: expires && !Number.isNaN(expires.getTime()) ? expires.toISOString() : null,
      });
    });
    s.once('error', (e) => end(reject, e instanceof LabError ? e : new LabError(`No se pudo conectar con ${u.host} (${e.code ?? e.message}). Comprueba la dirección y el puerto (Proxmox usa el 8006).`, 502)));
  });
}

const BROAD = ['VM.Allocate', 'Sys.Modify', 'Permissions.Modify', 'Datastore.Allocate'];
const hasPriv = (perm, name) => !!perm && (perm[name] === 1 || perm[name] === true);

/**
 * Lo que este token ve en Proxmox: nodos, pools, almacenamientos, redes y plantillas. Con eso la pantalla ofrece listas para elegir
 * en lugar de pedir nombres de memoria. Solo lectura. Lo que el token no puede ver no aparece (y se explica en `notes`).
 */
export async function discoverProxmox(px, { node = null } = {}) {
  const notes = [];
  const soft = async (label, fn) => {
    try { return (await fn()) ?? []; } catch (e) { notes.push(`${label}: ${e.message}`); return []; }
  };
  const ver = await px.version();
  const nodes = (await px.nodes()).map((n) => ({ node: String(n.node), online: n.status === undefined || n.status === 'online' })).sort((a, b) => a.node.localeCompare(b.node));
  const chosen = (node && nodes.find((n) => n.node === node)) || nodes.find((n) => n.online) || nodes[0] || null;
  const out = { version: String(ver?.version ?? ''), nodes, node: chosen?.node ?? null, pools: [], storages: [], bridges: [], templates: [], notes, broad: [] };

  out.pools = (await soft('pools', () => px.call('GET', '/pools'))).map((p) => String(p.poolid ?? '')).filter(Boolean).sort();
  if (out.node) {
    out.storages = (await soft('almacenamiento', () => px.call('GET', `/nodes/${out.node}/storage`, { query: { content: 'images' } })))
      .filter((s) => s.storage && s.active !== 0 && s.enabled !== 0)
      .map((s) => ({ storage: String(s.storage), type: s.type ?? null, free_gb: Number.isFinite(Number(s.avail)) ? Math.round(Number(s.avail) / 2 ** 30) : null }))
      .sort((a, b) => a.storage.localeCompare(b.storage));
    out.bridges = (await soft('las redes (no es obligatorio: el nombre de la red se puede escribir a mano)', () => px.call('GET', `/nodes/${out.node}/network`)))
      .filter((n) => n.iface && ['bridge', 'OVSBridge', 'vnet'].includes(n.type ?? 'bridge'))
      // Un bridge con puerta de enlace es casi siempre la red principal del servidor: una maquina de pruebas ahi ve la red de la empresa.
      .map((n) => ({ iface: String(n.iface), comment: String(n.comments ?? '').trim().slice(0, 120), main_network: !!n.gateway }))
      .sort((a, b) => a.iface.localeCompare(b.iface));
    const vms = (await soft('plantillas', () => px.listVms(out.node))).filter((v) => v.template).sort((a, b) => Number(a.vmid) - Number(b.vmid)).slice(0, 40);
    for (const v of vms) {
      let cfg = null;
      try { cfg = await px.config(out.node, v.vmid); } catch { /* sin VM.Audit sobre esta plantilla: se ofrece igual, con menos detalle */ }
      const ostype = String(cfg?.ostype ?? '');
      const agent = String(cfg?.agent ?? '');
      out.templates.push({
        vmid: Number(v.vmid),
        name: String(v.name ?? `plantilla-${v.vmid}`),
        os: /^w/i.test(ostype) ? 'windows' : 'linux',
        os_known: !!ostype,
        // Sin el agente invitado de QEMU Teamit no puede ejecutar nada dentro de la maquina.
        agent: cfg ? /^1\b/.test(agent) || /enabled=1/.test(agent) : null,
        cores: Number(cfg?.cores) || null,
        memory_mb: Number(cfg?.memory) || null,
      });
    }
  }
  const root = await px.permissions('/').catch(() => null);
  out.broad = root ? BROAD.filter((p) => hasPriv(root, p)) : [];
  return out;
}

// ------------------------------------------------------------------ guion para preparar Proxmox

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/**
 * Guion de consola que deja Proxmox listo para Teamit: pool, usuario, rol con los permisos minimos y token con separacion de
 * privilegios. Es idempotente y solo da permisos sobre el pool, las plantillas, el almacenamiento y la red indicados (nunca sobre "/").
 * Lo ejecuta una persona como root en un nodo de Proxmox; Teamit no entra en el servidor.
 * Todo lo que llega aqui acaba en una consola de root: se valida con listas cerradas de caracteres.
 */
export function prepareScript({ pool = 'teamit', user = 'teamit', token = 'agentes', storage = '', bridge = '', templates = [] } = {}) {
  const check = (v, label, re = NAME) => { if (!re.test(String(v))) throw new LabError(`${label} no válido: usa solo letras, números, guion y guion bajo`); return String(v); };
  check(pool, 'El pool');
  check(user, 'El usuario');
  check(token, 'El nombre del token');
  if (storage) check(storage, 'El almacenamiento', /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
  if (bridge) check(bridge, 'La red', /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/);
  const ids = [...new Set((Array.isArray(templates) ? templates : []).map((t) => Number(t)))];
  if (ids.length > 20 || ids.some((n) => !Number.isInteger(n) || n < 100 || n > 999_999_999)) throw new LabError('Los identificadores de plantilla deben ser números de Proxmox (100 o más), como mucho 20');

  return `#!/bin/sh
# Prepara Proxmox VE para Teamit. Generado por Teamit: LEELO antes de ejecutarlo.
#
# Ejecutalo como root en la consola de un nodo de Proxmox (Nodo > Shell). Se puede repetir sin problema.
# Que hace:
#   1. Crea el pool "${pool}" (ahi viviran las maquinas de prueba; Teamit solo toca lo que hay dentro).
#   2. Crea el usuario ${user}@pve (sin contrasena: solo se usa su token) y el rol TeamitLab con los permisos justos.
#   3. Da esos permisos SOLO sobre el pool${ids.length ? ', las plantillas' : ''}${storage ? ', el almacenamiento' : ''}${bridge ? ' y la red' : ''} indicados. Nunca sobre "/".
#   4. Crea el token ${user}@pve!${token} y ensena su secreto UNA vez: copialo en Teamit.
# Que NO hace: no crea redes ni plantillas ni toca tus maquinas.
set -eu

POOL='${pool}'
USUARIO='${user}@pve'
TOKEN='${token}'
ROL='TeamitLab'
ALMACENAMIENTO='${storage}'
RED='${bridge}'
PLANTILLAS='${ids.join(' ')}'

command -v pveum >/dev/null 2>&1 || { echo "Esto se ejecuta en un nodo de Proxmox VE (no encuentro pveum)." >&2; exit 1; }

pveum pool add "$POOL" --comment "Maquinas de prueba de Teamit" 2>/dev/null || echo "El pool $POOL ya existe."
pveum user add "$USUARIO" --comment "Teamit (laboratorio)" 2>/dev/null || echo "El usuario $USUARIO ya existe."

# El permiso para hablar con el agente invitado cambio de nombre: Proxmox 9 usa VM.GuestAgent.Unrestricted; Proxmox 8, VM.Monitor.
BASE='VM.Allocate,VM.Audit,VM.Config.CPU,VM.Config.Memory,VM.Config.Network,VM.Config.Options,VM.PowerMgmt,VM.Snapshot,Pool.Audit'
pveum role add "$ROL" --privs "$BASE,VM.GuestAgent.Unrestricted" 2>/dev/null \\
  || pveum role modify "$ROL" --privs "$BASE,VM.GuestAgent.Unrestricted" 2>/dev/null \\
  || pveum role add "$ROL" --privs "$BASE,VM.Monitor" 2>/dev/null \\
  || pveum role modify "$ROL" --privs "$BASE,VM.Monitor"

# Un token con separacion de privilegios solo puede lo que pueden A LA VEZ el y su usuario: los permisos se dan a los dos.
TOKEN_ID="$USUARIO!$TOKEN"
SECRETO=''
if pveum user token list "$USUARIO" --output-format json 2>/dev/null | grep -q "\\"tokenid\\" *: *\\"$TOKEN\\""; then
  echo "El token $TOKEN_ID ya existe (su secreto solo se enseno al crearlo)."
else
  SECRETO=$(pveum user token add "$USUARIO" "$TOKEN" --privsep 1 --comment "Teamit" --output-format json | sed -n 's/.*"value" *: *"\\([^"]*\\)".*/\\1/p')
fi

permiso() { pveum acl modify "$1" --roles "$2" --users "$USUARIO" --tokens "$TOKEN_ID"; }
permiso "/pool/$POOL" "$ROL"
for ID in $PLANTILLAS; do permiso "/vms/$ID" PVETemplateUser; done
[ -z "$ALMACENAMIENTO" ] || permiso "/storage/$ALMACENAMIENTO" PVEDatastoreUser
# Desde Proxmox 8 hace falta permiso para conectar maquinas a una red; en versiones anteriores esta ruta no existe y no pasa nada.
[ -z "$RED" ] || permiso "/sdn/zones/localnetwork/$RED" PVESDNUser 2>/dev/null || echo "Aviso: no se pudo dar permiso sobre la red $RED (normal en Proxmox 7)."

HUELLA=$(openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true)

echo
echo "Hecho. Datos para Teamit (Laboratorio > Conectar con Proxmox):"
echo "  Direccion:       https://$(hostname -f 2>/dev/null || hostname):8006"
echo "  Id del token:    $TOKEN_ID"
if [ -n "$SECRETO" ]; then
  echo "  Secreto:         $SECRETO"
  echo "                   (copialo ahora: Proxmox no lo vuelve a ensenar)"
else
  echo "  Secreto:         el que guardaste al crear el token. Si lo has perdido, borra el token y repite:"
  echo "                   pveum user token remove '$USUARIO' '$TOKEN'"
fi
[ -z "$HUELLA" ] || echo "  Huella (SHA-256): $HUELLA"
`;
}

// ------------------------------------------------------------------ prueba completa

/**
 * Pruebas completas del laboratorio, una por proyecto a la vez: comprobaciones de solo lectura y, si pasan, crear una maquina de
 * verdad, ejecutar un comando dentro, hacer y deshacer una instantanea y destruirla. El progreso se consulta mientras corre.
 */
export function createLabTests({ db, vault, vms, createClient, now = () => Date.now() }) {
  const byProject = new Map();
  const view = (t) => (t ? { id: t.id, running: t.running, ok: t.ok, started_at: t.started_at, finished_at: t.finished_at, template: t.template, steps: t.steps.map((s) => ({ ...s })) } : null);

  async function run(t, { projectId, policy, actor, templateName }) {
    const step = (name, level, detail = '') => { t.steps.push({ name, ok: level !== 'fail', level, detail: String(detail ?? '').slice(0, 500) }); };
    let vm = null;
    const ctx = { projectId, runId: `prueba-${t.id}`, agentId: 'laboratorio', mode: 'act' };
    try {
      const { params, fields } = vault.internal(policy.connection, { purpose: 'lab-test', actor });
      const px = createClient({ url: params.url, tokenId: params.token_id, secret: fields.secret, fingerprint: params.fingerprint ?? null, insecureTls: isInsecureTls(params.insecure_tls) });
      const check = await checkProxmox({ px, policy, node: policy.node ?? params.node });
      for (const r of check.results) step(r.name, r.level, r.detail);
      if (!check.ok) return false;

      const tpl = (templateName && policy.templates.find((x) => x.name === templateName))
        || policy.templates.find((x) => x.os === 'linux' && x.approval === 'auto') || policy.templates.find((x) => x.approval === 'auto') || policy.templates[0];
      t.template = tpl.name;
      t.steps.push({ name: `crear una máquina desde ${tpl.name}`, ok: true, level: 'running', detail: 'clonando y esperando a que arranque (puede tardar unos minutos)…' });
      const pending = t.steps.at(-1);
      vm = await vms.request(ctx, { template: tpl.name, name: `prueba-${t.id.slice(0, 8)}`, ttl_hours: 1, purpose: 'prueba completa del laboratorio' });
      // La pide un administrador desde la pantalla: si la plantilla exige aprobacion, la suya vale.
      if (vm.status === 'pending_approval') vm = await vms.decide(vm.id, true, actor);
      if (vm.status !== 'running') { Object.assign(pending, { ok: false, level: 'fail', detail: `la máquina ha quedado en estado ${vm.status}${vm.last_error ? `: ${vm.last_error}` : ''}` }); return false; }
      Object.assign(pending, { level: 'ok', detail: `encendida${vm.ip ? `, IP ${vm.ip}` : ''}` });

      const out = await vms.exec(ctx, vm.id, tpl.os === 'windows' ? 'hostname' : 'echo teamit-ok; uname -sr', { timeoutSec: 90 });
      step('ejecutar un comando dentro (agente invitado)', out.exit_code === 0 ? 'ok' : 'fail', out.exit_code === 0 ? String(out.stdout ?? '').trim().split('\n').slice(0, 2).join(' · ').slice(0, 160) : `código ${out.exit_code}: ${String(out.stderr ?? '').trim().slice(0, 200)}`);
      if (out.exit_code !== 0) return false;

      await vms.snapshot(ctx, vm.id, 'prueba', 'instantánea de la prueba del laboratorio');
      await vms.rollback(ctx, vm.id, 'prueba');
      step('instantánea y vuelta atrás', 'ok', 'los agentes pueden repetir un experimento desde el mismo punto');
      return true;
    } catch (e) {
      const running = t.steps.find((s) => s.level === 'running');
      if (running) Object.assign(running, { ok: false, level: 'fail', detail: e.message });
      else step('prueba', 'fail', e.message);
      return false;
    } finally {
      if (vm) {
        try {
          await vms.destroy(ctx, vm.id, { reason: 'prueba del laboratorio terminada', actor });
          step('destruir la máquina de prueba', 'ok');
        } catch (e) {
          step('destruir la máquina de prueba', 'fail', `${e.message}. Bórrala a mano en Proxmox.`);
          t.cleanupFailed = true;
        }
      }
    }
  }

  return {
    get: (projectId) => view(byProject.get(projectId)),
    start({ projectId, policy, actor, templateName = null }) {
      const cur = byProject.get(projectId);
      if (cur?.running) throw new LabError('Ya hay una prueba en marcha en este proyecto', 409);
      if (!policy.enabled) throw new LabError('Guarda y activa primero la política de máquinas de este proyecto', 409);
      if (templateName && !policy.templates.some((x) => x.name === templateName)) throw new LabError('Esa plantilla no está en la política', 400);
      const t = { id: randomUUID(), running: true, ok: null, started_at: now(), finished_at: null, template: null, steps: [], cleanupFailed: false };
      byProject.set(projectId, t);
      t.done = run(t, { projectId, policy, actor, templateName })
        .then((ok) => { t.ok = ok && !t.cleanupFailed; })
        .catch(() => { t.ok = false; })
        .finally(() => { t.running = false; t.finished_at = now(); });
      return view(t);
    },
    /** Para las pruebas automaticas: espera a que termine la prueba en curso. */
    wait: async (projectId) => { await byProject.get(projectId)?.done; return view(byProject.get(projectId)); },
  };
}

// ------------------------------------------------------------------ hipotesis

export const HYPOTHESIS_METHOD = [
  'MÉTODO PARA VALIDAR HIPÓTESIS. Cuando haya que comprobar, reproducir o validar algo (o tengas una duda que una prueba pueda resolver), no opines: pruébalo en una máquina.',
  '1) Escribe la hipótesis y qué resultado la confirmaría y cuál la refutaría, ANTES de probar. 2) Crea la máquina mínima necesaria (varias si hay que comparar), prepara el escenario y haz `tvm snapshot` antes de cada cambio para poder repetirlo. 3) Ejecuta la prueba y guarda la evidencia literal: el comando, su código de salida y la parte relevante de la salida. 4) Destruye lo que hayas creado.',
  'Termina tu informe con estas cuatro líneas por cada hipótesis, tal cual:',
  'HIPÓTESIS: <lo que se quería comprobar>',
  'PRUEBA: <qué hiciste, en qué máquinas>',
  'EVIDENCIA: <comando, código de salida y salida relevante>',
  'CONCLUSIÓN: CONFIRMADA | REFUTADA | NO CONCLUYENTE — <por qué>',
  'Si no has podido probarlo (falta una plantilla, la política lo deniega, la máquina no arranca), la conclusión es NO CONCLUYENTE con el motivo. Nunca des por probado algo que no has ejecutado.',
];

const VERDICTS = [[/^CONFIRMADA?\b/i, 'confirmed'], [/^REFUTADA?\b/i, 'refuted'], [/^NO\s+CONCLUYENTE\b/i, 'inconclusive']];

/** Lee la conclusion de un informe. Vale la ULTIMA que aparezca; si el agente copio la plantilla con las tres opciones, no hay veredicto. */
export function parseVerdict(text) {
  let found = null;
  for (const m of String(text ?? '').matchAll(/^[\s>*_#-]*CONCLUSI[OÓ]N\**\s*:\s*\**\s*(.+)$/gim)) {
    const rest = m[1].trim();
    if (/\|/.test(rest.slice(0, 60))) continue; // "CONFIRMADA | REFUTADA | NO CONCLUYENTE": es la plantilla, no una respuesta
    const hit = VERDICTS.find(([re]) => re.test(rest));
    if (hit) found = { verdict: hit[1], reason: rest.replace(hit[0], '').replace(/^[\s*_.:—–-]+/, '').slice(0, 400) };
  }
  if (!found) return null;
  const line = (label) => { const all = [...String(text).matchAll(new RegExp(`^[\\s>*_#-]*${label}\\**\\s*:\\s*\\**\\s*(.+)$`, 'gim'))]; return all.length ? all.at(-1)[1].trim().slice(0, 600) : null; };
  return { ...found, test: line('PRUEBA'), evidence: line('EVIDENCIA') };
}

/** Crea el ticket de validacion de una hipotesis y la deja registrada. Devuelve { id, ticket_id }. */
export function createHypothesis(db, { projectId, statement, expected = '', assigneeId, createdBy, now = Date.now() }) {
  const text = String(statement ?? '').trim().replace(/\s+/g, ' ');
  if (text.length < 8) throw new LabError('Escribe la hipótesis con un poco más de detalle');
  if (text.length > 600) throw new LabError('La hipótesis es demasiado larga (600 caracteres como máximo)');
  const exp = String(expected ?? '').trim().replace(/\s+/g, ' ').slice(0, 600);
  const agent = db.prepare("SELECT id FROM agents WHERE id = ? AND retired_at IS NULL AND kind != 'sub'").get(String(assigneeId ?? ''));
  if (!agent) throw new LabError('Ese agente no existe');
  if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) throw new LabError('Proyecto no encontrado', 404);
  const id = randomUUID();
  const ticketId = randomUUID();
  const description = [
    'Valida esta hipótesis con una prueba real en una máquina virtual del laboratorio (orden `tvm`). No vale una opinión: hace falta evidencia.',
    '',
    `HIPÓTESIS: ${text}`,
    ...(exp ? [`QUÉ SE ESPERA VER SI ES CIERTA: ${exp}`] : []),
    '',
    ...HYPOTHESIS_METHOD.slice(1),
  ].join('\n');
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ticketId, `Validar: ${text.length > 90 ? `${text.slice(0, 89)}…` : text}`, description, 'todo', 'medium', agent.id, projectId, now, now);
    db.prepare('INSERT INTO hypotheses (id, project_id, ticket_id, statement, expected, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, projectId, ticketId, text, exp, createdBy, now);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { id, ticket_id: ticketId };
}

/** Hipotesis de un proyecto con el estado de su ticket y, si el agente ya ha informado, su conclusion. */
export function listHypotheses(db, projectId, { limit = 30 } = {}) {
  const rows = db.prepare(
    `SELECT h.*, t.status AS ticket_status, t.assignee_id FROM hypotheses h JOIN tickets t ON t.id = h.ticket_id
     WHERE h.project_id = ? ORDER BY h.created_at DESC LIMIT ?`,
  ).all(projectId, limit);
  const comments = db.prepare("SELECT body, author, created_at FROM ticket_comments WHERE ticket_id = ? AND author NOT IN ('humano', 'sistema') ORDER BY created_at DESC LIMIT 8");
  return rows.map((h) => {
    let result = null;
    for (const c of comments.all(h.ticket_id)) {
      const v = parseVerdict(c.body);
      if (v) { result = { ...v, by: c.author, at: c.created_at }; break; }
    }
    return { id: h.id, ticket_id: h.ticket_id, statement: h.statement, expected: h.expected, created_by: h.created_by, created_at: h.created_at, ticket_status: h.ticket_status, assignee_id: h.assignee_id, result };
  });
}
