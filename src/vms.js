import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { createProxmox, isInsecureTls, ProxmoxError } from './proxmox.js';
import { parsePolicy } from './vm-policy.js';
import { decide as decidePermission, noteUse as noteRuleUse } from './permissions.js';
import { vmRequest } from './permission_requests.js';

/**
 * Servicio de maquinas virtuales de los agentes. El agente NUNCA tiene el token de Proxmox: pide cosas a este servicio y el servicio
 * aplica la politica del proyecto (plantillas, tamaños, red, cuotas, aprobacion, caducidad) y lo deja todo registrado.
 */

export class VmError extends Error {
  constructor(message, status = 400, code = 'vm') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const ACTIVE = ['pending_approval', 'creating', 'running', 'stopped', 'destroying'];
const LIVE = ['creating', 'running', 'stopped'];
const OUT_CAP = 64 * 1024;
const MAX_PUT = 40 * 1024;
const slug = (s, max = 20) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max) || 'vm';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Linux: shell POSIX. Windows: PowerShell con el script codificado (evita problemas de comillas). */
export function execArgv(os, command) {
  if (os === 'windows') return ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(String(command), 'utf16le').toString('base64')];
  return ['/bin/sh', '-c', String(command)];
}

export function createVmService({ db, vault, redactFor = null, now = () => Date.now(), pollMs = 300, agentTimeoutMs = { linux: 120_000, windows: 600_000 }, clientFactory = null, taskTimeoutMs = 300_000 }) {
  const clients = new Map();
  const locks = new Map(); // vm.id -> promesa en curso (serializa operaciones de ciclo de vida)

  const redactOf = (ctx) => ctx.redact ?? redactFor?.(ctx) ?? ((t) => t);
  const policyOf = (projectId) => parsePolicy(db.prepare('SELECT vm_policy FROM projects WHERE id = ?').get(projectId)?.vm_policy);
  const row = (id) => db.prepare('SELECT * FROM vms WHERE id = ?').get(id);
  const view = (v) => v && ({ id: v.id, name: v.name, template: v.template_name, os: v.os, cores: v.cores, memory_mb: v.memory_mb, status: v.status, ip: v.ip, purpose: v.purpose, created_at: v.created_at, expires_at: v.expires_at, vmid: v.vmid, last_error: v.last_error, project_id: v.project_id });
  const log = (type, v, actor, detail = {}) => logEvent(db, { actor, type, entity_type: 'vm', entity_id: v.id, project_id: v.project_id, detail: { name: v.name, ...detail } });
  const update = (id, patch) => {
    const keys = Object.keys(patch);
    db.prepare(`UPDATE vms SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
  };

  /** Cliente de Proxmox de una conexion: el token sale del vault (uso interno, registrado) en cada operacion de ciclo de vida. */
  function client(connection, purpose) {
    if (clientFactory) return clientFactory(connection);
    const { params, fields } = vault.internal(connection, { purpose });
    return createProxmox({ url: params.url, tokenId: params.token_id, secret: fields.secret, fingerprint: params.fingerprint ?? null, insecureTls: isInsecureTls(params.insecure_tls) });
  }
  const nodeOf = (connection, policy) => {
    if (policy.node) return policy.node;
    const { params } = vault.internal(connection, { purpose: 'node' });
    if (!params.node) throw new VmError('Falta el nodo de Proxmox: indicalo en la política o en la credencial', 400);
    return params.node;
  };

  function serial(id, fn) {
    const prev = locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(id, next);
    next.finally(() => { if (locks.get(id) === next) locks.delete(id); }).catch(() => {});
    return next;
  }

  // ------------------------------------------------------------------ consulta

  function catalog(projectId) {
    const p = policyOf(projectId);
    return {
      enabled: p.enabled,
      templates: p.templates.map((t) => ({ name: t.name, os: t.os, approval: t.approval, max_cores: t.max_cores, max_memory_mb: t.max_memory_mb, default_cores: t.default_cores, default_memory_mb: t.default_memory_mb })),
      quotas: p.quotas,
      ttl_hours: p.ttl_hours,
    };
  }

  const list = (projectId, { all = false } = {}) => db.prepare(`SELECT * FROM vms WHERE project_id = ? ${all ? '' : `AND status IN (${ACTIVE.map(() => '?').join(',')})`} ORDER BY created_at DESC LIMIT 200`).all(projectId, ...(all ? [] : ACTIVE)).map(view);

  /** Una maquina SOLO es accesible desde el proyecto al que pertenece. */
  function owned(projectId, id) {
    const v = row(id);
    if (!v || v.project_id !== projectId) throw new VmError('No existe esa máquina en este proyecto', 404, 'not_found');
    return v;
  }
  const resolve = (projectId, ref) => {
    const v = row(ref) ?? db.prepare('SELECT * FROM vms WHERE project_id = ? AND name = ? AND status IN (?, ?, ?) ORDER BY created_at DESC').get(projectId, ref, ...LIVE);
    if (!v || v.project_id !== projectId) throw new VmError('No existe esa máquina en este proyecto', 404, 'not_found');
    return v;
  };

  // ------------------------------------------------------------------ peticion y creacion

  function checkQuotas(policy, projectId, runId, add) {
    const qt = policy.quotas;
    const live = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(cores),0) c, COALESCE(SUM(memory_mb),0) m FROM vms WHERE project_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`).get(projectId, ...ACTIVE);
    if (live.n + 1 > qt.max_vms) throw new VmError(`Límite de máquinas del proyecto alcanzado (${qt.max_vms}). Destruye alguna antes.`, 429, 'quota');
    if (live.c + add.cores > qt.max_cores) throw new VmError(`Límite de CPU del proyecto: ${live.c} en uso + ${add.cores} pedidas > ${qt.max_cores}`, 429, 'quota');
    if (live.m + add.memory_mb > qt.max_memory_mb) throw new VmError(`Límite de memoria del proyecto: ${live.m} MB en uso + ${add.memory_mb} MB pedidos > ${qt.max_memory_mb} MB`, 429, 'quota');
    if (runId) {
      const n = db.prepare('SELECT COUNT(*) n FROM vms WHERE run_id = ?').get(runId).n;
      if (n >= qt.max_creates_per_run) throw new VmError(`Esta ejecución ya ha pedido ${n} máquinas (máximo ${qt.max_creates_per_run})`, 429, 'quota');
    }
    const day = db.prepare('SELECT COUNT(*) n FROM vms WHERE project_id = ? AND created_at > ?').get(projectId, now() - 86_400_000).n;
    if (day >= qt.max_creates_per_day) throw new VmError(`Límite diario de máquinas creadas (${qt.max_creates_per_day})`, 429, 'quota');
  }

  /**
   * Un agente pide una maquina. Devuelve la maquina (creandose) o, si la plantilla exige aprobacion, en 'pending_approval'.
   * ctx = { projectId, runId, ticketId, agentId, mode }
   */
  async function request(ctx, r = {}) {
    const policy = policyOf(ctx.projectId);
    if (!policy.enabled) throw new VmError('Las máquinas virtuales no están activadas en este proyecto', 403, 'disabled');
    if (ctx.mode === 'plan' && !policy.allow_in_plan_mode) throw new VmError('Este proyecto no permite crear máquinas en modo plan', 403, 'plan_mode');
    const tpl = policy.templates.find((t) => t.name === r.template || String(t.vmid) === String(r.template));
    if (!tpl) throw new VmError(`Plantilla no permitida: ${r.template ?? '(ninguna)'}. Disponibles: ${policy.templates.map((t) => t.name).join(', ')}`, 403, 'template');
    const cores = r.cores === undefined ? tpl.default_cores : Number(r.cores);
    const memory_mb = r.memory_mb === undefined ? tpl.default_memory_mb : Number(r.memory_mb);
    if (!Number.isInteger(cores) || cores < 1 || cores > tpl.max_cores) throw new VmError(`cores debe estar entre 1 y ${tpl.max_cores} para ${tpl.name}`, 403, 'size');
    if (!Number.isInteger(memory_mb) || memory_mb < 256 || memory_mb > tpl.max_memory_mb) throw new VmError(`memory_mb debe estar entre 256 y ${tpl.max_memory_mb} para ${tpl.name}`, 403, 'size');
    const ttl = r.ttl_hours === undefined ? policy.ttl_hours.default : Number(r.ttl_hours);
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > policy.ttl_hours.max) throw new VmError(`ttl_hours debe estar entre 1 y ${policy.ttl_hours.max}`, 403, 'ttl');
    const purpose = String(r.purpose ?? '').slice(0, 300);
    const base = slug(r.name ?? tpl.name, 24);
    const name = `${base}`;
    if (db.prepare(`SELECT 1 FROM vms WHERE project_id = ? AND name = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`).get(ctx.projectId, name, ...ACTIVE)) throw new VmError(`Ya hay una maquina llamada ${name} en este proyecto`, 409, 'name');
    checkQuotas(policy, ctx.projectId, ctx.runId, { cores, memory_mb });

    // Reglas recordadas: un «no, nunca» frena la petición; un «permitir siempre» salta la aprobación (la política y las cuotas ya se comprobaron arriba).
    const verdict = decidePermission(db, vmRequest(db, { projectId: ctx.projectId, agentId: ctx.agentId, template: tpl.name }));
    if (verdict.decision === 'deny') {
      noteRuleUse(db, verdict.rule, { entityType: 'project', entityId: ctx.projectId, projectId: ctx.projectId, agentId: ctx.agentId, what: `máquina ${tpl.name}` });
      throw new VmError(`NO AUTORIZADO: una regla recordada prohíbe a este agente pedir máquinas de la plantilla ${tpl.name}. No lo vuelvas a intentar: explica en tu informe qué querías probar.`, 403, 'rule');
    }
    const id = randomUUID();
    const byRule = verdict.decision === 'allow' ? verdict.rule : null;
    const needsApproval = tpl.approval === 'required' && !byRule;
    db.prepare(`INSERT INTO vms (id, project_id, ticket_id, run_id, agent_id, connection, node, name, template_vmid, template_name, os, cores, memory_mb, status, purpose, request, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, ctx.projectId, ctx.ticketId ?? null, ctx.runId ?? null, ctx.agentId ?? null, policy.connection, policy.node, name, tpl.vmid, tpl.name, tpl.os, cores, memory_mb,
        needsApproval ? 'pending_approval' : 'creating', purpose, JSON.stringify({ ttl_hours: ttl }), now());
    const v = row(id);
    if (needsApproval) {
      log('vm_requested', v, ctx.agentId ?? 'agent', { template: tpl.name, os: tpl.os, cores, memory_mb, purpose, approval: true });
      return { ...view(v), message: 'La plantilla exige aprobacion: queda pendiente hasta que una persona la apruebe. No esperes: sigue con otra cosa y se creara cuando se apruebe.' };
    }
    log('vm_requested', v, ctx.agentId ?? 'agent', { template: tpl.name, os: tpl.os, cores, memory_mb, purpose, ...(byRule && tpl.approval === 'required' ? { by_rule: byRule.id } : {}) });
    if (byRule && tpl.approval === 'required') {
      update(id, { decided_by: `regla:${byRule.id}`, decided_at: now() });
      noteRuleUse(db, byRule, { entityType: 'vm', entityId: id, projectId: ctx.projectId, agentId: ctx.agentId, what: `máquina ${tpl.name}` });
    }
    await provision(id, ctx.agentId ?? 'agent');
    return view(row(id));
  }

  async function provision(id, actor) {
    return serial(id, async () => {
      let v = row(id);
      if (!v || !['creating', 'pending_approval'].includes(v.status)) return;
      const policy = policyOf(v.project_id);
      const ttl = JSON.parse(v.request || '{}').ttl_hours ?? policy.ttl_hours.default;
      update(id, { status: 'creating' });
      let px; let node; let vmid = null;
      try {
        if (!policy.enabled) throw new VmError('Las máquinas virtuales se han desactivado en el proyecto', 403, 'disabled');
        px = client(v.connection, 'create');
        node = nodeOf(v.connection, policy);
        vmid = await px.nextId();
        update(id, { vmid, node });
        const pname = `tm-${slug(v.project_id, 8)}-${v.name}`.slice(0, 60);
        await px.waitTask(node, await px.clone(node, v.template_vmid, { newid: vmid, name: pname, pool: policy.pool, storage: policy.storage }), { timeoutMs: taskTimeoutMs });
        const net = `virtio,bridge=${policy.bridge}${policy.vlan ? `,tag=${policy.vlan}` : ''},firewall=1`;
        await px.setConfig(node, vmid, { cores: v.cores, memory: v.memory_mb, net0: net, agent: 'enabled=1', tags: `teamit;${slug(v.project_id, 12)}`, description: `Teamit · proyecto ${v.project_id} · ${v.purpose}`.slice(0, 200), onboot: 0 });
        await px.waitTask(node, await px.start(node, vmid), { timeoutMs: taskTimeoutMs });
        const limit = now() + (agentTimeoutMs[v.os] ?? 120_000);
        for (;;) {
          try { await px.agentPing(node, vmid); break; } catch (e) {
            if (e.code === 'auth' || e.code === 'forbidden') throw e;
            if (now() > limit) throw new VmError('La máquina arranco pero el agente invitado de QEMU no responde: la plantilla debe tener qemu-guest-agent instalado y activo', 504, 'agent');
            await sleep(pollMs);
          }
        }
        let ip = null;
        try {
          const res = await px.agentNetwork(node, vmid);
          for (const i of res?.result ?? res ?? []) for (const a of i['ip-addresses'] ?? []) if (a['ip-address-type'] === 'ipv4' && !a['ip-address'].startsWith('127.') && !a['ip-address'].startsWith('169.254.')) ip ??= a['ip-address'];
        } catch { /* la IP es informativa */ }
        update(id, { status: 'running', ip, ready_at: now(), expires_at: now() + ttl * 3_600_000, last_error: null });
        log('vm_created', row(id), actor, { vmid, node, ip });
      } catch (err) {
        const msg = String(err.message ?? err).slice(0, 400);
        update(id, { status: 'failed', last_error: msg });
        log('vm_failed', row(id), actor, { error: msg });
        if (px && vmid) { // no dejar maquinas a medias consumiendo recursos
          try { await px.stop(node, vmid).then((u) => px.waitTask(node, u)).catch(() => {}); await px.waitTask(node, await px.destroy(node, vmid)); } catch { /* lo recogera el barrendero */ }
        }
        throw err instanceof VmError || err instanceof ProxmoxError ? err : new VmError(msg, 502);
      }
    });
  }

  // ------------------------------------------------------------------ aprobacion

  async function decide(id, approve, actor, { reason = '' } = {}) {
    const v = row(id);
    if (!v) throw new VmError('No existe esa petición', 404, 'not_found');
    if (v.status !== 'pending_approval') throw new VmError('Esa petición ya no esta pendiente', 409, 'state');
    if (!approve) {
      update(id, { status: 'rejected', decided_by: actor, decided_at: now(), last_error: String(reason).slice(0, 200) || null });
      log('vm_rejected', v, actor, { reason });
      return view(row(id));
    }
    // Se vuelve a validar contra la politica ACTUAL: pudo cambiar desde la peticion.
    const policy = policyOf(v.project_id);
    const tpl = policy.templates.find((t) => t.vmid === v.template_vmid);
    if (!policy.enabled || !tpl || v.cores > tpl.max_cores || v.memory_mb > tpl.max_memory_mb) throw new VmError('La política ha cambiado y esta petición ya no es valida: rechazala y que el agente la repita', 409, 'policy');
    const others = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(cores),0) c, COALESCE(SUM(memory_mb),0) m FROM vms WHERE project_id = ? AND status IN ('creating','running','stopped','destroying')`).get(v.project_id);
    if (others.n + 1 > policy.quotas.max_vms || others.c + v.cores > policy.quotas.max_cores || others.m + v.memory_mb > policy.quotas.max_memory_mb) throw new VmError('Con las máquinas actuales se superarian las cuotas del proyecto', 429, 'quota');
    update(id, { status: 'creating', decided_by: actor, decided_at: now() });
    log('vm_approved', v, actor);
    await provision(id, actor).catch(() => {});
    return view(row(id));
  }

  // ------------------------------------------------------------------ operaciones sobre una maquina

  const running = (v) => { if (v.status !== 'running') throw new VmError(`La máquina ${v.name} esta ${v.status}`, 409, 'state'); };

  function record(v, ctx, kind, command, extra = {}) {
    const red = redactOf(ctx);
    const id = randomUUID();
    db.prepare('INSERT INTO vm_commands (id, vm_id, run_id, agent_id, at, kind, command, exit_code, stdout_bytes, stderr_bytes, duration_ms, output_head, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, v.id, ctx.runId ?? null, ctx.agentId ?? null, now(), kind, red(command).slice(0, 4000), extra.exit_code ?? null, extra.stdout_bytes ?? 0, extra.stderr_bytes ?? 0, extra.duration_ms ?? null, red(extra.head ?? '').slice(0, 500), extra.error ? red(extra.error).slice(0, 300) : null);
  }

  /** Ejecuta un comando dentro de la maquina con el agente invitado. Devuelve { exit_code, stdout, stderr, truncated }. */
  async function exec(ctx, ref, command, { timeoutSec = 120, input = null } = {}) {
    const v = resolve(ctx.projectId, ref);
    running(v);
    const policy = policyOf(ctx.projectId);
    if (!policy.enabled) throw new VmError('Las máquinas virtuales están desactivadas en este proyecto', 403, 'disabled');
    if (typeof command !== 'string' || !command.trim() || command.length > 100_000) throw new VmError('command debe ser un texto no vacío (máximo 100 KB)', 400);
    if (ctx.runId) {
      const n = db.prepare("SELECT COUNT(*) n FROM vm_commands WHERE run_id = ? AND kind = 'exec'").get(ctx.runId).n;
      if (n >= policy.quotas.max_exec_per_run) throw new VmError(`Esta ejecución ya ha lanzado ${n} comandos (máximo ${policy.quotas.max_exec_per_run})`, 429, 'quota');
    }
    const timeout = Math.min(Math.max(Number(timeoutSec) || 120, 1), 1800);
    const px = client(v.connection, 'exec');
    const t0 = now();
    try {
      const { pid } = await px.agentExec(v.node, v.vmid, execArgv(v.os, command), input ?? undefined);
      let st;
      for (;;) {
        st = await px.agentExecStatus(v.node, v.vmid, pid);
        if (st?.exited) break;
        if (now() - t0 > timeout * 1000) throw new VmError(`El comando no termino en ${timeout}s (sigue ejecutandose en la máquina)`, 504, 'timeout');
        await sleep(Math.min(pollMs, 1000));
      }
      const red = redactOf(ctx);
      const out = String(st['out-data'] ?? '');
      const err = String(st['err-data'] ?? '');
      const truncated = !!(st['out-truncated'] || st['err-truncated'] || out.length > OUT_CAP || err.length > OUT_CAP);
      const res = { exit_code: st.exitcode ?? (st.signal ? 128 + Number(st.signal) : 0), stdout: red(out.slice(0, OUT_CAP)), stderr: red(err.slice(0, OUT_CAP)), truncated };
      record(v, ctx, 'exec', command, { exit_code: res.exit_code, stdout_bytes: out.length, stderr_bytes: err.length, duration_ms: now() - t0, head: res.stdout || res.stderr });
      return res;
    } catch (e) {
      record(v, ctx, 'exec', command, { error: e.message, duration_ms: now() - t0 });
      throw e;
    }
  }

  async function writeFile(ctx, ref, path, content) {
    const v = resolve(ctx.projectId, ref);
    running(v);
    if (typeof path !== 'string' || !path || path.length > 500 || /[\0\r\n]/.test(path)) throw new VmError('Ruta no valida', 400);
    if (typeof content !== 'string') throw new VmError('El contenido debe ser texto', 400);
    // La API de Proxmox limita file-write (60 KiB en el esquema, ~40-45 KB en la practica): mas grande, que lo trocee el agente con exec.
    if (Buffer.byteLength(content) > MAX_PUT) throw new VmError(`Proxmox solo admite ficheros de hasta ${MAX_PUT / 1024} KB con tvm put. Para algo mayor, divide el fichero en trozos y juntalos con tvm exec (p. ej. cat parte* > destino)`, 413, 'too_big');
    const px = client(v.connection, 'file');
    const t0 = now();
    try {
      await px.agentWriteFile(v.node, v.vmid, path, content);
      record(v, ctx, 'file_write', path, { stdout_bytes: content.length, duration_ms: now() - t0 });
      return { path, bytes: Buffer.byteLength(content) };
    } catch (e) { record(v, ctx, 'file_write', path, { error: e.message }); throw e; }
  }

  async function readFile(ctx, ref, path) {
    const v = resolve(ctx.projectId, ref);
    running(v);
    if (typeof path !== 'string' || !path || path.length > 500 || /[\0\r\n]/.test(path)) throw new VmError('Ruta no valida', 400);
    const px = client(v.connection, 'file');
    try {
      const r = await px.agentReadFile(v.node, v.vmid, path);
      const red = redactOf(ctx);
      const content = String(r?.content ?? '');
      record(v, ctx, 'file_read', path, { stdout_bytes: content.length });
      return { path, content: red(content.slice(0, OUT_CAP)), truncated: !!r?.truncated || content.length > OUT_CAP };
    } catch (e) { record(v, ctx, 'file_read', path, { error: e.message }); throw e; }
  }

  async function snapshot(ctx, ref, name, description = '') {
    const v = resolve(ctx.projectId, ref);
    if (!['running', 'stopped'].includes(v.status)) throw new VmError(`La máquina ${v.name} esta ${v.status}`, 409, 'state');
    const px = client(v.connection, 'snapshot');
    await px.waitTask(v.node, await px.snapshot(v.node, v.vmid, name, String(description).slice(0, 200)), { timeoutMs: taskTimeoutMs });
    log('vm_snapshot', v, ctx.agentId ?? 'agent', { snapshot: name });
    return { snapshot: name };
  }

  async function rollback(ctx, ref, name) {
    return serial(resolve(ctx.projectId, ref).id, async () => {
      const v = resolve(ctx.projectId, ref);
      if (!['running', 'stopped'].includes(v.status)) throw new VmError(`La máquina ${v.name} esta ${v.status}`, 409, 'state');
      const px = client(v.connection, 'rollback');
      await px.waitTask(v.node, await px.rollback(v.node, v.vmid, name), { timeoutMs: taskTimeoutMs });
      await px.waitTask(v.node, await px.start(v.node, v.vmid), { timeoutMs: taskTimeoutMs });
      update(v.id, { status: 'running' });
      log('vm_rollback', v, ctx.agentId ?? 'agent', { snapshot: name });
      return view(row(v.id));
    });
  }

  async function power(ctx, ref, action) {
    return serial(resolve(ctx.projectId, ref).id, async () => {
      const v = resolve(ctx.projectId, ref);
      const px = client(v.connection, action);
      if (action === 'start') {
        if (v.status !== 'stopped') throw new VmError(`La máquina ${v.name} esta ${v.status}`, 409, 'state');
        await px.waitTask(v.node, await px.start(v.node, v.vmid), { timeoutMs: taskTimeoutMs });
        update(v.id, { status: 'running' });
      } else {
        if (v.status !== 'running') throw new VmError(`La máquina ${v.name} esta ${v.status}`, 409, 'state');
        await px.waitTask(v.node, await px.stop(v.node, v.vmid), { timeoutMs: taskTimeoutMs });
        update(v.id, { status: 'stopped' });
      }
      log(`vm_${action}`, v, ctx.agentId ?? 'agent');
      return view(row(v.id));
    });
  }

  function extend(ctx, ref, hours) {
    const v = resolve(ctx.projectId, ref);
    if (!LIVE.includes(v.status)) throw new VmError(`La máquina ${v.name} esta ${v.status}`, 409, 'state');
    const policy = policyOf(ctx.projectId);
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0) throw new VmError('hours debe ser un número positivo', 400);
    const max = now() + policy.ttl_hours.max * 3_600_000;
    const next = Math.min((v.expires_at ?? now()) + h * 3_600_000, max);
    update(v.id, { expires_at: next });
    log('vm_extended', v, ctx.agentId ?? 'agent', { expires_at: next, capped: next === max });
    return view(row(v.id));
  }

  /** Destruye la maquina (parandola antes). Solo toca maquinas del inventario que ademas estan en el pool de Teamit. */
  async function destroy(ctx, ref, { reason = 'peticion del agente', actor } = {}) {
    const first = resolve(ctx.projectId, ref);
    return serial(first.id, async () => {
      const v = row(first.id);
      if (['destroyed', 'rejected'].includes(v.status)) return view(v);
      if (v.status === 'pending_approval') { update(v.id, { status: 'rejected', decided_by: actor ?? ctx.agentId ?? 'agent', decided_at: now(), last_error: 'cancelada por quien la pidio' }); return view(row(v.id)); }
      update(v.id, { status: 'destroying' });
      try {
        if (v.vmid) {
          const px = client(v.connection, 'destroy');
          const node = v.node;
          // Seguridad: solo se destruye lo que Teamit creo y esta en su pool.
          const pool = policyOf(v.project_id).pool;
          const members = (await px.pool(pool))?.members ?? [];
          if (members.some((m) => Number(m.vmid) === v.vmid)) {
            const cur = await px.status(node, v.vmid).catch(() => null);
            if (cur && cur.status === 'running') await px.waitTask(node, await px.stop(node, v.vmid), { timeoutMs: taskTimeoutMs });
            if (cur) await px.waitTask(node, await px.destroy(node, v.vmid), { timeoutMs: taskTimeoutMs });
          } else if (await px.status(node, v.vmid).then(() => true, () => false)) {
            throw new VmError(`La máquina ${v.vmid} ya no esta en el pool ${pool}: no se destruye por seguridad. Revisalo en Proxmox.`, 409, 'not_in_pool');
          }
        }
        update(v.id, { status: 'destroyed', destroyed_at: now(), destroy_reason: String(reason).slice(0, 120), ip: null });
        log('vm_destroyed', v, actor ?? ctx.agentId ?? 'agent', { reason });
        return view(row(v.id));
      } catch (e) {
        update(v.id, { status: v.status === 'destroying' ? 'stopped' : v.status, last_error: String(e.message).slice(0, 300) });
        throw e;
      }
    });
  }

  /** Barrendero: destruye las maquinas caducadas, las que se quedaron a medias y las de proyectos con las maquinas desactivadas. */
  async function reap() {
    const t = now();
    const out = { destroyed: 0, errors: 0 };
    const due = db.prepare(`SELECT * FROM vms WHERE (status IN ('running','stopped') AND expires_at IS NOT NULL AND expires_at < ?) OR (status = 'creating' AND created_at < ?) OR status = 'destroying' OR (status = 'failed' AND vmid IS NOT NULL AND destroyed_at IS NULL AND created_at < ?)`).all(t, t - 15 * 60_000, t - 5 * 60_000);
    for (const v of due) {
      try {
        const reason = v.status === 'failed' ? 'limpieza de una creacion fallida' : v.status === 'creating' ? 'creacion atascada' : 'caducada';
        await destroy({ projectId: v.project_id }, v.id, { reason, actor: 'system:reaper' });
        if (v.status === 'failed') update(v.id, { status: 'failed', destroyed_at: now() });
        out.destroyed += 1;
      } catch { out.errors += 1; }
    }
    return out;
  }

  /** Tras un reinicio del servidor: lo que estaba 'creating' (sin proceso que lo termine) pasa al barrendero. */
  function recover() {
    return db.prepare("UPDATE vms SET created_at = MIN(created_at, ?) WHERE status = 'creating'").run(now() - 16 * 60_000).changes;
  }

  const get = (projectId, ref) => { const v = resolve(projectId, ref); return { ...view(v), commands: db.prepare('SELECT at, kind, command, exit_code, duration_ms, error FROM vm_commands WHERE vm_id = ? ORDER BY at DESC LIMIT 30').all(v.id) }; };
  const pending = (projectIds = null) => db.prepare(`SELECT * FROM vms WHERE status = 'pending_approval' ${projectIds ? `AND project_id IN (${projectIds.map(() => '?').join(',') || "''"})` : ''} ORDER BY created_at`).all(...(projectIds ?? [])).map(view);

  return { policyOf, catalog, list, get, request, decide, exec, writeFile, readFile, snapshot, rollback, start: (c, r) => power(c, r, 'start'), stop: (c, r) => power(c, r, 'stop'), extend, destroy, reap, recover, pending, view, row };
}
