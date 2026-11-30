import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createVault, makeRedactor } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createVmService, execArgv, VmError } from '../src/vms.js';
import { normalizePolicy, PolicyError } from '../src/vm-policy.js';
import { startFakeProxmox } from './helpers/fake-proxmox.mjs';

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
let db, vault, fake, svc, P, Q;
const TOKEN_SECRET = 'secreto-del-token-0000-1111';

const policy = (over = {}) => ({
  enabled: true, connection: 'pve', node: 'pve1', pool: 'teamit', bridge: 'vmbr9', vlan: 50,
  templates: [{ vmid: 9000, name: 'debian-12', os: 'linux', max_cores: 4, max_memory_mb: 4096 }, { vmid: 9100, name: 'win-2022', os: 'windows', max_cores: 4, max_memory_mb: 8192 }],
  quotas: { max_vms: 3, max_cores: 6, max_memory_mb: 8192, max_creates_per_run: 2, max_creates_per_day: 10, max_exec_per_run: 5 },
  ...over,
});
const setPolicy = (pid, p) => db.prepare('UPDATE projects SET vm_policy = ? WHERE id = ?').run(JSON.stringify(normalizePolicy(p)), pid);
const ctx = (pid, extra = {}) => ({ projectId: pid, runId: 'run-1', agentId: 'dev', mode: 'act', ...extra });

before(async () => {
  db = openDb(':memory:'); migrate(db); seedDefaultTeam(db);
  const vdb = openDb(':memory:'); migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  fake = await startFakeProxmox({ agentReadyMs: 20 });
  vault.create({ name: 'pve', type: 'proxmox', level: 'write', scope: 'global', params: { url: fake.url, token_id: fake.tokenId, node: 'pve1' }, fields: { secret: fake.secret } });
  const now = Date.now();
  for (const [id, n] of [['p1', 'Uno'], ['p2', 'Dos']]) db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(id, n, now);
  P = 'p1'; Q = 'p2';
  svc = createVmService({ db, vault, pollMs: 5, agentTimeoutMs: { linux: 2000, windows: 2000 }, redactFor: () => makeRedactor([{ name: 'tok', values: ['valor-super-secreto-123'] }]) });
});
after(() => fake.close());
beforeEach(() => {
  db.prepare('DELETE FROM vm_commands').run(); db.prepare('DELETE FROM vms').run();
  for (const [id, v] of [...fake.state.vms]) if (!v.template) { fake.state.vms.delete(id); fake.state.pools.get('teamit').delete(id); }
  fake.state.failures = {}; fake.state.forbidden.clear(); fake.reset();
  setPolicy(P, policy()); setPolicy(Q, policy());
});

test('politica: valida, normaliza y exige lo necesario al activarse', () => {
  assert.throws(() => normalizePolicy({ enabled: true }), PolicyError);
  assert.throws(() => normalizePolicy({ enabled: true, pool: 'x', bridge: 'vmbr1', templates: [] }), /plantilla/);
  assert.throws(() => normalizePolicy({ pool: 'a b' }), /pool/);
  assert.throws(() => normalizePolicy({ templates: [{ vmid: 9000, name: 'a', os: 'linux' }, { vmid: 9000, name: 'b', os: 'linux' }] }), /repetida/);
  assert.throws(() => normalizePolicy({ ttl_hours: { default: 10, max: 5 } }), /ttl/);
  const p = normalizePolicy(policy());
  assert.equal(p.templates[1].approval, 'required'); // Windows pide aprobacion por defecto
  assert.equal(p.templates[0].approval, 'auto');
  assert.equal(normalizePolicy({}).enabled, false);
});

test('desactivado por defecto: nada se crea', async () => {
  db.prepare("UPDATE projects SET vm_policy = '{}' WHERE id = ?").run(P);
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12' }), (e) => e.code === 'disabled');
  assert.equal(fake.state.calls.length, 0);
});

test('crea una maquina Linux: clona al pool, red aislada, etiqueta, arranca y espera al agente', async () => {
  const v = await svc.request(ctx(P), { template: 'debian-12', name: 'Pruebas', cores: 2, memory_mb: 2048, purpose: 'probar el instalador' });
  assert.equal(v.status, 'running');
  assert.match(v.ip, /^10\.50\./);
  assert.ok(v.expires_at > Date.now());
  const clone = fake.state.calls.find((c) => c.path.endsWith('/clone'));
  assert.equal(clone.body.pool, 'teamit');
  assert.ok(clone.body.newid >= 200);
  const cfg = fake.state.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/config')).body;
  assert.equal(cfg.net0, 'virtio,bridge=vmbr9,tag=50,firewall=1');
  assert.equal(cfg.cores, 2);
  assert.match(cfg.tags, /^teamit;/);
  assert.ok(fake.state.pools.get('teamit').has(clone.body.newid));
  assert.equal(fake.state.vms.get(clone.body.newid).status, 'running');
  // el token nunca llega al inventario ni a eventos
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM vms').all()).includes(TOKEN_SECRET));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM events').all()).includes(TOKEN_SECRET));
});

test('el agente no puede salirse de la politica: plantilla, tamaño y ttl', async () => {
  await assert.rejects(svc.request(ctx(P), { template: 'kali' }), (e) => e.code === 'template');
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12', cores: 16 }), (e) => e.code === 'size');
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12', memory_mb: 99999 }), (e) => e.code === 'size');
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12', ttl_hours: 500 }), (e) => e.code === 'ttl');
  await assert.rejects(svc.request(ctx(P), { template: '../../etc', cores: 1 }), (e) => e.code === 'template');
  assert.equal(fake.state.calls.filter((c) => c.method === 'POST').length, 0);
});

test('cuotas: numero de maquinas, CPU, memoria, por ejecucion', async () => {
  setPolicy(P, policy({ quotas: { max_vms: 3, max_cores: 6, max_memory_mb: 5000, max_creates_per_run: 2, max_creates_per_day: 10, max_exec_per_run: 5 } }));
  await svc.request(ctx(P), { template: 'debian-12', name: 'a', cores: 4, memory_mb: 4096 });
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12', name: 'b', cores: 4, memory_mb: 512 }), /CPU/);
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12', name: 'b', cores: 1, memory_mb: 1024 }), /memoria/);
  await svc.request(ctx(P), { template: 'debian-12', name: 'b', cores: 1, memory_mb: 512 });
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12', name: 'c', cores: 1, memory_mb: 256 }), /ya ha pedido 2/); // max_creates_per_run = 2
  await assert.rejects(svc.request(ctx(P, { runId: 'otra' }), { template: 'debian-12', name: 'a' }), (e) => e.code === 'name');
});

test('Windows exige aprobacion: queda pendiente, no toca Proxmox y al aprobar se crea', async () => {
  const v = await svc.request(ctx(P), { template: 'win-2022', name: 'win', purpose: 'probar el instalador MSI' });
  assert.equal(v.status, 'pending_approval');
  assert.equal(fake.state.calls.length, 0);
  assert.equal(svc.pending().length, 1);
  const done = await svc.decide(v.id, true, 'root');
  assert.equal(done.status, 'running');
  assert.equal(db.prepare('SELECT decided_by FROM vms WHERE id = ?').get(v.id).decided_by, 'root');
  await assert.rejects(svc.decide(v.id, true, 'root'), (e) => e.code === 'state');
});

test('rechazar no crea nada; y aprobar revalida con la politica actual', async () => {
  const a = await svc.request(ctx(P), { template: 'win-2022', name: 'w1' });
  const r = await svc.decide(a.id, false, 'root', { reason: 'no hace falta' });
  assert.equal(r.status, 'rejected');
  const b = await svc.request(ctx(P), { template: 'win-2022', name: 'w2' });
  setPolicy(P, policy({ templates: [{ vmid: 9000, name: 'debian-12', os: 'linux' }] }));
  await assert.rejects(svc.decide(b.id, true, 'root'), (e) => e.code === 'policy');
  assert.equal(fake.state.calls.filter((c) => c.path.endsWith('/clone')).length, 0);
});

test('modo plan: se puede prohibir por proyecto', async () => {
  setPolicy(P, policy({ allow_in_plan_mode: false }));
  await assert.rejects(svc.request(ctx(P, { mode: 'plan' }), { template: 'debian-12' }), (e) => e.code === 'plan_mode');
  assert.equal((await svc.request(ctx(P, { mode: 'act' }), { template: 'debian-12' })).status, 'running');
});

test('aislamiento entre proyectos: otro proyecto no ve, ejecuta ni destruye la maquina', async () => {
  const v = await svc.request(ctx(P), { template: 'debian-12', name: 'priv' });
  await assert.rejects(svc.exec(ctx(Q), v.id, 'echo hola'), (e) => e.status === 404);
  await assert.rejects(svc.destroy(ctx(Q), v.id), (e) => e.status === 404);
  await assert.rejects(svc.readFile(ctx(Q), 'priv', '/etc/passwd'), (e) => e.status === 404);
  assert.deepEqual(svc.list(Q), []);
});

test('exec en Linux y en Windows (PowerShell codificado), con salida, codigo de salida y registro', async () => {
  const l = await svc.request(ctx(P), { template: 'debian-12', name: 'lin' });
  const r = await svc.exec(ctx(P), l.id, 'echo hola');
  assert.deepEqual([r.exit_code, r.stdout], [0, 'hola\n']);
  assert.equal(fake.state.lastExec.command[0], '/bin/sh');
  assert.equal((await svc.exec(ctx(P), 'lin', 'exit 3')).exit_code, 3);
  const f = await svc.exec(ctx(P), 'lin', 'comando que falla');
  assert.equal(f.exit_code, 2); assert.match(f.stderr, /algo fallo/);

  const w = await svc.request(ctx(P), { template: 'win-2022', name: 'win' });
  await svc.decide(w.id, true, 'root');
  const rw = await svc.exec(ctx(P, { runId: 'run-w' }), 'win', 'Write-Output "hola win"');
  assert.equal(rw.stdout.trim(), 'hola win');
  assert.equal(fake.state.lastExec.command[0], 'powershell.exe');
  assert.ok(fake.state.lastExec.command.includes('-EncodedCommand'));

  const log = svc.get(P, 'lin').commands;
  assert.equal(log.length, 3);
});

test('las credenciales se tapan en la salida y en el registro de comandos', async () => {
  const l = await svc.request(ctx(P), { template: 'debian-12', name: 'sec' });
  const r = await svc.exec(ctx(P), l.id, 'echo valor-super-secreto-123');
  assert.ok(!r.stdout.includes('valor-super-secreto-123'));
  assert.match(r.stdout, /\[secreto:tok\]/);
  const rows = JSON.stringify(db.prepare('SELECT * FROM vm_commands').all());
  assert.ok(!rows.includes('valor-super-secreto-123'));
});

test('salida enorme: se recorta; limite de comandos por ejecucion; timeout', async () => {
  const l = await svc.request(ctx(P), { template: 'debian-12', name: 'big' });
  const r = await svc.exec(ctx(P), l.id, 'bigout');
  assert.equal(r.truncated, true);
  assert.ok(r.stdout.length <= 64 * 1024);
  await svc.exec(ctx(P), l.id, 'echo 1'); await svc.exec(ctx(P), l.id, 'echo 2'); await svc.exec(ctx(P), l.id, 'echo 3'); await svc.exec(ctx(P), l.id, 'echo 4');
  await assert.rejects(svc.exec(ctx(P), l.id, 'echo 5'), (e) => e.code === 'quota');
  await assert.rejects(svc.exec(ctx(P, { runId: 'r2' }), l.id, 'sleep 100', { timeoutSec: 1 }), (e) => e.code === 'timeout');
  assert.ok(db.prepare("SELECT 1 FROM vm_commands WHERE error IS NOT NULL").get());
});

test('ficheros, instantaneas y vuelta atras', async () => {
  const l = await svc.request(ctx(P), { template: 'debian-12', name: 'f' });
  await svc.writeFile(ctx(P), l.id, '/tmp/a.txt', 'contenido');
  assert.equal((await svc.readFile(ctx(P), l.id, '/tmp/a.txt')).content, 'contenido');
  await assert.rejects(svc.readFile(ctx(P), l.id, '/no/existe'), /No such file/);
  await svc.snapshot(ctx(P), l.id, 'antes');
  const v = await svc.rollback(ctx(P), l.id, 'antes');
  assert.equal(v.status, 'running');
  await assert.rejects(svc.snapshot(ctx(P), l.id, '../mal'), /no valido/);
});

test('parar, arrancar, ampliar (con tope) y destruir; el estado de Proxmox cuadra', async () => {
  const l = await svc.request(ctx(P), { template: 'debian-12', name: 'ciclo', ttl_hours: 2 });
  assert.equal((await svc.stop(ctx(P), l.id)).status, 'stopped');
  await assert.rejects(svc.exec(ctx(P), l.id, 'echo x'), (e) => e.code === 'state');
  assert.equal((await svc.start(ctx(P), l.id)).status, 'running');
  const e1 = svc.extend(ctx(P), l.id, 1);
  assert.ok(e1.expires_at > l.expires_at);
  const e2 = svc.extend(ctx(P), l.id, 9999);
  assert.ok(e2.expires_at <= Date.now() + 48 * 3_600_000 + 1000);
  const d = await svc.destroy(ctx(P), l.id);
  assert.equal(d.status, 'destroyed');
  assert.ok(![...fake.state.vms.values()].some((x) => x.name.startsWith('tm-p1-ciclo')));
  assert.equal(svc.list(P).length, 0);
  assert.equal(svc.list(P, { all: true }).length, 1);
});

test('no destruye lo que no esta en el pool de Teamit', async () => {
  const l = await svc.request(ctx(P), { template: 'debian-12', name: 'ajena' });
  const vmid = db.prepare('SELECT vmid FROM vms WHERE id = ?').get(l.id).vmid;
  fake.state.pools.get('teamit').delete(vmid); // alguien la saco del pool
  await assert.rejects(svc.destroy(ctx(P), l.id), (e) => e.code === 'not_in_pool');
  assert.ok(fake.state.vms.has(vmid));
  assert.ok(!fake.state.calls.some((c) => c.method === 'DELETE'));
});

test('fallo al crear: se limpia lo que quedo a medias y se informa', async () => {
  fake.state.failures.start = 'no hay recursos suficientes';
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12', name: 'mal' }), /no hay recursos/);
  const v = db.prepare('SELECT * FROM vms').get();
  assert.equal(v.status, 'failed');
  assert.match(v.last_error, /recursos/);
  assert.ok(!fake.state.vms.has(v.vmid), 'la maquina a medias se borra de Proxmox');
  fake.state.failures = {};
  assert.equal((await svc.request(ctx(P), { template: 'debian-12', name: 'mal' })).status, 'running'); // el nombre vuelve a estar libre
});

test('sin agente invitado: error claro y limpieza', async () => {
  const slow = await startFakeProxmox({ agentReadyMs: 60_000 });
  vault.create({ name: 'lenta', type: 'proxmox', level: 'write', scope: 'global', params: { url: slow.url, token_id: slow.tokenId, node: 'pve1' }, fields: { secret: slow.secret } });
  const s = createVmService({ db, vault, pollMs: 5, agentTimeoutMs: { linux: 150, windows: 150 } });
  setPolicy(P, policy({ connection: 'lenta' }));
  await assert.rejects(s.request(ctx(P), { template: 'debian-12', name: 'x' }), /qemu-guest-agent/);
  assert.equal(slow.state.vms.size, 2); // solo las plantillas
  await slow.close();
});

test('permisos insuficientes en Proxmox: error legible, nada queda en el inventario como activo', async () => {
  fake.state.forbidden.add('clone');
  await assert.rejects(svc.request(ctx(P), { template: 'debian-12', name: 'p' }), (e) => e.status === 403 && /Permission check failed/.test(e.message));
  assert.equal(db.prepare("SELECT status FROM vms").get().status, 'failed');
});

test('barrendero: destruye las caducadas y las atascadas; recover() las encola tras un reinicio', async () => {
  const a = await svc.request(ctx(P), { template: 'debian-12', name: 'vieja' });
  const b = await svc.request(ctx(P), { template: 'debian-12', name: 'joven' });
  db.prepare('UPDATE vms SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, a.id);
  const out = await svc.reap();
  assert.equal(out.destroyed, 1);
  assert.equal(db.prepare('SELECT status FROM vms WHERE id = ?').get(a.id).status, 'destroyed');
  assert.equal(db.prepare('SELECT status FROM vms WHERE id = ?').get(b.id).status, 'running');
  assert.ok(db.prepare("SELECT 1 FROM events WHERE type = 'vm_destroyed' AND actor = 'system:reaper'").get());
  db.prepare("INSERT INTO vms (id, project_id, connection, name, template_vmid, template_name, os, cores, memory_mb, status, created_at) VALUES ('x', ?, 'pve', 'colgada', 9000, 'debian-12', 'linux', 1, 512, 'creating', ?)").run(P, Date.now());
  assert.equal(svc.recover(), 1);
  assert.equal((await svc.reap()).destroyed, 1);
});

test('uso del token registrado en el vault como uso interno; la credencial interna nunca se entrega a un agente', async () => {
  await svc.request(ctx(P), { template: 'debian-12', name: 'aud' });
  assert.ok(vault.auditLog({ action: 'internal_use' }).length >= 1);
  const r = vault.resolveForRun({ projectId: P, agentId: 'dev', mode: 'act', connectorIds: [], ticketId: 't', runId: 'r' });
  assert.ok(!JSON.stringify(r.env).includes(fake.secret));
  assert.ok(!r.used.some((u) => u.name === 'pve'));
});

test('execArgv', () => {
  assert.deepEqual(execArgv('linux', 'ls -la'), ['/bin/sh', '-c', 'ls -la']);
  const w = execArgv('windows', 'Get-Date');
  assert.equal(Buffer.from(w.at(-1), 'base64').toString('utf16le'), 'Get-Date');
});

test('tvm put: limite de tamaño de la API de Proxmox, con mensaje util', async () => {
  const l = await svc.request(ctx(P), { template: 'debian-12', name: 'grande' });
  await assert.rejects(svc.writeFile(ctx(P), l.id, '/tmp/x', 'a'.repeat(41 * 1024)), (e) => e.code === 'too_big' && /trozos/.test(e.message));
  assert.equal((await svc.writeFile(ctx(P), l.id, '/tmp/x', 'a'.repeat(40 * 1024))).bytes, 40 * 1024);
});
