import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';

/**
 * Proxmox VE simulado y con estado, para las pruebas. Implementa solo los endpoints que usa Teamit, con la forma de respuesta de la
 * API real ({data: ...}, tareas con UPID, agente invitado, pools...). Permite inyectar fallos y registra todas las peticiones.
 */
export async function startFakeProxmox({
  tokenId = 'teamit@pve!agentes', secret = 'secreto-del-token-0000-1111', node = 'pve1', pool = 'teamit',
  templates = [{ vmid: 9000, name: 'debian-12', os: 'linux' }, { vmid: 9100, name: 'win-2022', os: 'windows' }],
  tls = null, agentReadyMs = 30, version = '8.2.4',
} = {}) {
  const state = {
    node, pool, calls: [], failures: {}, forbidden: new Set(), nextId: 200, tasks: new Map(), vms: new Map(), pools: new Map([[pool, new Set()]]),
    permissions: { [`/pool/${pool}`]: { 'VM.Allocate': 1, 'VM.Clone': 1, 'VM.Config.CPU': 1, 'VM.Config.Memory': 1, 'VM.Config.Network': 1, 'VM.Config.Options': 1, 'VM.PowerMgmt': 1, 'VM.Snapshot': 1, 'VM.Monitor': 1, 'VM.GuestAgent.Unrestricted': 1, 'Pool.Audit': 1 } },
    execDelayPolls: 1, bigOutput: false,
  };
  for (const t of templates) state.permissions[`/vms/${t.vmid}`] = { 'VM.Clone': 1, 'VM.Audit': 1 };
  state.permissions['/storage/local-lvm'] = { 'Datastore.AllocateSpace': 1, 'Datastore.Audit': 1 };
  state.permissions['/'] = {};
  state.bridges = ['vmbr0', 'vmbr9'];
  for (const t of templates) {
    state.vms.set(t.vmid, { vmid: t.vmid, node, name: t.name, template: 1, os: t.os, status: 'stopped', pool: null, snapshots: new Map(), files: new Map(), tags: '', config: { cores: 2, memory: 2048, agent: 'enabled=1', net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0', scsi0: 'local-lvm:base-' + t.vmid + '-disk-0,size=20G', ostype: t.os === 'windows' ? 'win11' : 'l26' }, readyAt: 0 });
  }
  const upid = (type, id) => `UPID:${node}:0000${String(state.tasks.size).padStart(4, '0')}:00000000:65000000:${type}:${id}:teamit@pve!agentes:`;
  const newTask = (type, id, exitstatus = 'OK') => { const u = upid(type, id); state.tasks.set(u, { status: 'stopped', exitstatus }); return u; };
  const ok = (res, data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data })); };
  const fail = (res, status, message, errors) => { res.writeHead(status, String(message).replace(/[^\x20-\x7e]/g, ' '), { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: null, ...(errors ? { errors } : {}), message })); };

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; } catch { /* sin cuerpo */ }
    const path = url.pathname.replace(/^\/api2\/json/, '');
    state.calls.push({ method: req.method, path, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization ?? null });
    if (req.headers.authorization !== `PVEAPIToken=${tokenId}=${secret}`) return fail(res, 401, 'authentication failure');
    const key = `${req.method} ${path.replace(/\/\d{3,}(?=\/|$)/g, '/:vmid')}`;
    const opName = (() => { const m = /\/(clone|config|start|stop|shutdown|reboot|snapshot|rollback|agent\/exec|agent\/ping|agent\/file-write|agent\/file-read|agent\/network-get-interfaces)(\/|$)/.exec(path); return req.method === 'DELETE' && /\/qemu\/\d+$/.test(path) ? 'destroy' : m?.[1]; })();
    if (opName && state.forbidden.has(opName)) return fail(res, 403, `Permission check failed (/vms/x, ${opName})`);
    if (opName && state.failures[opName]) return fail(res, 500, state.failures[opName]);
    let m;
    if (req.method === 'GET' && path === '/version') return ok(res, { version, release: version.split('.').slice(0, 2).join('.'), repoid: 'abc' });
    if (req.method === 'GET' && path === '/cluster/nextid') return ok(res, String(state.nextId));
    // vmbr0 es la red principal del servidor (tiene puerta de enlace); las demas, redes de laboratorio sin salida.
    if ((m = /^\/nodes\/([^/]+)\/network$/.exec(path)) && req.method === 'GET') return state.forbidden.has('network') ? fail(res, 403, 'Permission check failed (/nodes/x, Sys.Audit)') : ok(res, [...state.bridges.map((iface) => ({ iface, type: 'bridge', ...(iface === 'vmbr0' ? { address: '192.168.1.10', gateway: '192.168.1.1', comments: 'LAN' } : {}) })), { iface: 'eno1', type: 'eth' }]);
    if (req.method === 'GET' && path === '/pools') return ok(res, [...state.pools.keys()].map((poolid) => ({ poolid })));
    if ((m = /^\/nodes\/([^/]+)\/storage$/.exec(path)) && req.method === 'GET') return ok(res, [{ storage: 'local-lvm', type: 'lvmthin', active: 1, enabled: 1, avail: 120 * 2 ** 30, content: 'images,rootdir' }, { storage: 'apagado', type: 'dir', active: 0, enabled: 1, avail: 0, content: 'images' }]);
    if (req.method === 'GET' && path === '/nodes') return ok(res, [{ node, status: 'online' }]);
    if (req.method === 'GET' && path === '/access/permissions') return ok(res, url.searchParams.get('path') ? (state.permissions[url.searchParams.get('path')] ?? {}) : state.permissions);
    if ((m = /^\/pools\/([^/]+)$/.exec(path)) && req.method === 'GET') {
      const members = state.pools.get(m[1]);
      if (!members) return fail(res, 500, `pool '${m[1]}' does not exist`);
      return ok(res, { members: [...members].map((id) => { const v = state.vms.get(id); return { type: 'qemu', vmid: id, node: v.node, name: v.name, template: v.template, status: v.status }; }) });
    }
    if ((m = /^\/nodes\/([^/]+)\/qemu$/.exec(path)) && req.method === 'GET') return ok(res, [...state.vms.values()].map((v) => ({ vmid: v.vmid, name: v.name, status: v.status, template: v.template, tags: v.tags })));
    if ((m = /^\/nodes\/([^/]+)\/tasks\/([^/]+)\/status$/.exec(path))) {
      const t = state.tasks.get(decodeURIComponent(m[2]));
      return t ? ok(res, { status: t.status, exitstatus: t.exitstatus, upid: decodeURIComponent(m[2]) }) : fail(res, 500, 'no such task');
    }
    if ((m = /^\/nodes\/([^/]+)\/qemu\/(\d+)(?:\/(.*))?$/.exec(path))) {
      const vmid = Number(m[2]);
      const sub = m[3] ?? '';
      const v = state.vms.get(vmid);
      if (req.method === 'POST' && sub === 'clone') {
        if (!v || !v.template) return fail(res, 500, `unable to clone: VM ${vmid} is not a template`);
        const newid = Number(body.newid);
        if (state.vms.has(newid)) return fail(res, 500, `VM ${newid} already exists`);
        if (state.failures.cloneTask) { state.nextId += 0; return ok(res, newTask('qmclone', vmid, state.failures.cloneTask)); }
        state.vms.set(newid, { vmid: newid, node, name: body.name ?? `VM ${newid}`, template: 0, os: v.os, status: 'stopped', pool: body.pool ?? null, snapshots: new Map(), files: new Map(), tags: '', config: { ...v.config }, readyAt: 0 });
        if (body.pool) { if (!state.pools.has(body.pool)) return fail(res, 500, `pool '${body.pool}' does not exist`); state.pools.get(body.pool).add(newid); }
        state.nextId = Math.max(state.nextId, newid + 1);
        return ok(res, newTask('qmclone', newid));
      }
      if (!v) return fail(res, 500, `Configuration file 'nodes/${node}/qemu-server/${vmid}.conf' does not exist`);
      if (req.method === 'GET' && sub === 'config') return ok(res, { ...v.config, name: v.name, tags: v.tags, template: v.template ? 1 : undefined, description: v.description ?? '' });
      if (req.method === 'PUT' && sub === 'config') {
        if (v.status === 'running' && state.failures.configRunning) return fail(res, 500, 'cannot change while running');
        for (const [k, val] of Object.entries(body)) { if (k === 'tags') v.tags = String(val); else if (k === 'description') v.description = String(val); else if (k === 'name') v.name = String(val); else v.config[k] = val; }
        return ok(res, null);
      }
      if (req.method === 'GET' && sub === 'status/current') return ok(res, { vmid, name: v.name, status: v.status, qmpstatus: v.status, template: v.template ? 1 : undefined, tags: v.tags });
      if (req.method === 'POST' && sub === 'status/start') { v.status = 'running'; v.readyAt = Date.now() + agentReadyMs; return ok(res, newTask('qmstart', vmid)); }
      if (req.method === 'POST' && (sub === 'status/stop' || sub === 'status/shutdown')) { v.status = 'stopped'; return ok(res, newTask('qmstop', vmid)); }
      if (req.method === 'POST' && sub === 'status/reboot') { v.readyAt = Date.now() + agentReadyMs; return ok(res, newTask('qmreboot', vmid)); }
      if (req.method === 'DELETE' && sub === '') {
        if (v.status === 'running') return fail(res, 500, `VM ${vmid} is running - destroy failed`);
        state.vms.delete(vmid);
        for (const s of state.pools.values()) s.delete(vmid);
        return ok(res, newTask('qmdestroy', vmid));
      }
      if (req.method === 'GET' && sub === 'snapshot') return ok(res, [...v.snapshots.keys()].map((n) => ({ name: n, description: v.snapshots.get(n).description })).concat([{ name: 'current' }]));
      if (req.method === 'POST' && sub === 'snapshot') { if (v.snapshots.has(body.snapname)) return fail(res, 500, 'snapshot name already exists'); v.snapshots.set(body.snapname, { description: body.description ?? '', config: { ...v.config } }); return ok(res, newTask('qmsnapshot', vmid)); }
      if ((m = /^snapshot\/([^/]+)\/rollback$/.exec(sub)) && req.method === 'POST') { const s = v.snapshots.get(m[1]); if (!s) return fail(res, 500, 'snapshot does not exist'); v.config = { ...s.config }; v.status = 'stopped'; return ok(res, newTask('qmrollback', vmid)); }
      if ((m = /^snapshot\/([^/]+)$/.exec(sub)) && req.method === 'DELETE') { v.snapshots.delete(m[1]); return ok(res, newTask('qmdelsnapshot', vmid)); }
      // ---- agente invitado de QEMU
      if (sub.startsWith('agent/')) {
        if (v.status !== 'running') return fail(res, 500, `VM ${vmid} not running`);
        if (Date.now() < v.readyAt) return fail(res, 500, 'QEMU guest agent is not running');
        if (sub === 'agent/ping') return ok(res, null);
        if (sub === 'agent/network-get-interfaces') return ok(res, { result: [{ name: 'lo', 'hardware-address': '00:00:00:00:00:00', 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': '127.0.0.1', prefix: 8 }] }, { name: 'eth0', 'hardware-address': 'bc:24:11:aa:bb:cc', 'ip-addresses': [{ 'ip-address-type': 'ipv6', 'ip-address': 'fe80::1', prefix: 64 }, { 'ip-address-type': 'ipv4', 'ip-address': `10.50.0.${vmid % 250}`, prefix: 24 }] }] });
        if (req.method === 'POST' && sub === 'agent/exec') {
          const cmd = body.command;
          if (!Array.isArray(cmd) || cmd.some((x) => typeof x !== 'string')) return fail(res, 400, 'command must be an array of strings', { command: 'type check failed' });
          v.pidSeq = (v.pidSeq ?? 1000) + 1;
          v.execs ??= new Map();
          let text = cmd.join(' ');
          if (v.os === 'windows' && cmd.includes('-EncodedCommand')) text = Buffer.from(cmd[cmd.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
          else if (cmd[0] === '/bin/sh' && cmd[1] === '-c') text = cmd[2];
          v.execs.set(v.pidSeq, { text, polls: 0, input: body['input-data'] });
          state.lastExec = { vmid, command: cmd, text, input: body['input-data'] };
          return ok(res, { pid: v.pidSeq });
        }
        if (req.method === 'GET' && sub === 'agent/exec-status') {
          const e = v.execs?.get(Number(url.searchParams.get('pid')));
          if (!e) return fail(res, 500, 'no such pid');
          e.polls += 1;
          if (e.polls <= state.execDelayPolls) return ok(res, { exited: 0 });
          let out = ''; let err = ''; let code = 0;
          const t = e.text.trim();
          if (/^sleep\b/.test(t)) return ok(res, { exited: 0 });
          if (state.bigOutput || /\bbigout\b/.test(t)) out = 'x'.repeat(400_000);
          else if (/^(echo|Write-Output)\s+/.test(t)) out = t.replace(/^(echo|Write-Output)\s+/, '').replace(/^["']|["']$/g, '') + '\n';
          else if (/^(hostname)$/.test(t)) out = `${v.name}\n`;
          else if (/^uname/.test(t)) out = 'Linux debian 6.1.0 x86_64 GNU/Linux\n';
          else if (/^exit\s+(\d+)/.test(t)) code = Number(/^exit\s+(\d+)/.exec(t)[1]);
          else if (/\bfalla\b/.test(t)) { err = 'error: algo fallo\n'; code = 2; }
          else if (/^cat\b/.test(t) && e.input) out = e.input;
          else out = `ejecutado: ${t}\n`;
          return ok(res, { exited: 1, exitcode: code, 'out-data': out.slice(0, 16 * 1024 * 30), 'err-data': err, ...(out.length > 16 * 1024 * 30 ? { 'out-truncated': true } : {}) });
        }
        if (req.method === 'POST' && sub === 'agent/file-write') { v.files.set(body.file, String(body.content ?? '')); return ok(res, null); }
        if (req.method === 'GET' && sub === 'agent/file-read') { const f = v.files.get(url.searchParams.get('file')); return f === undefined ? fail(res, 500, 'No such file or directory') : ok(res, { content: f, truncated: false }); }
      }
    }
    fail(res, 501, `fake-proxmox: no implementado ${key}`);
  };

  const server = tls ? httpsServer({ key: tls.key, cert: tls.cert }, handler) : httpServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    state, tokenId, secret, node, pool,
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
    port,
    reset: () => { state.calls.length = 0; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
    // atajos para las pruebas
    addVm: (vm) => { state.vms.set(vm.vmid, { snapshots: new Map(), files: new Map(), template: 0, status: 'running', config: {}, tags: '', readyAt: 0, node, ...vm }); },
  };
}
