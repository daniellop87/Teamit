import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createVault, makeRedactor } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createVmService } from '../src/vms.js';
import { createBroker } from '../src/vm-broker.js';
import { normalizePolicy } from '../src/vm-policy.js';
import { startFakeProxmox } from './helpers/fake-proxmox.mjs';

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const TVM = fileURLToPath(new URL('../bin/tvm.mjs', import.meta.url));
let db, fake, svc, broker, dir, sock, otherBroker, otherSock;

const tvm = (args, env = {}) => new Promise((resolve) => execFile(process.execPath, [TVM, ...args], { env: { PATH: process.env.PATH, TVM_SOCK: sock, TVM_TOKEN: broker.token, ...env }, cwd: dir }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));

before(async () => {
  db = openDb(':memory:'); migrate(db); seedDefaultTeam(db);
  const vdb = openDb(':memory:'); migrate(vdb, MIGRATIONS);
  const vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  fake = await startFakeProxmox({ agentReadyMs: 10 });
  vault.create({ name: 'pve', type: 'proxmox', level: 'write', scope: 'global', params: { url: fake.url, token_id: fake.tokenId, node: 'pve1' }, fields: { secret: fake.secret } });
  const pol = normalizePolicy({ enabled: true, connection: 'pve', node: 'pve1', pool: 'teamit', bridge: 'vmbr9', templates: [{ vmid: 9000, name: 'debian-12', os: 'linux' }, { vmid: 9100, name: 'win-2022', os: 'windows' }] });
  for (const id of ['p1', 'p2']) db.prepare('INSERT INTO projects (id, name, created_at, vm_policy) VALUES (?, ?, ?, ?)').run(id, id, Date.now(), JSON.stringify(pol));
  svc = createVmService({ db, vault, pollMs: 5, agentTimeoutMs: { linux: 2000, windows: 2000 }, redactFor: () => makeRedactor([{ name: 'tok', values: ['valor-super-secreto-123'] }]) });
  dir = mkdtempSync(join(tmpdir(), 'tvm-'));
  sock = join(dir, 'broker.sock');
  broker = createBroker({ vms: svc, ctx: { projectId: 'p1', runId: 'r1', agentId: 'dev', mode: 'act' } });
  await broker.listen(sock);
  otherSock = join(dir, 'other.sock');
  otherBroker = createBroker({ vms: svc, ctx: { projectId: 'p2', runId: 'r2', agentId: 'dev', mode: 'act' } });
  await otherBroker.listen(otherSock);
});
after(async () => { await broker.close(); await otherBroker.close(); await fake.close(); rmSync(dir, { recursive: true, force: true }); });

const raw = (path, { token, method = 'GET', body } = {}) => new Promise((resolve, reject) => {
  const req = request({ socketPath: sock, path, method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString() })); });
  req.on('error', reject); if (body) req.write(body); req.end();
});

test('el socket es solo del propietario y exige el token', async () => {
  assert.equal(statSync(sock).mode & 0o777, 0o600);
  assert.equal((await raw('/v1/vms')).status, 401);
  assert.equal((await raw('/v1/vms', { token: 'otro-token' })).status, 401);
  assert.equal((await raw('/v1/vms', { token: broker.token })).status, 200);
  assert.equal((await raw('/v1/vms', { token: broker.token, method: 'POST', body: '{no json' })).status, 400);
  assert.equal((await raw('/v1/nada', { token: broker.token })).status, 404);
  assert.equal((await raw('/v1/vms', { token: broker.token, method: 'POST', body: '[1]' })).status, 400);
});

test('tvm: plantillas, crear, listar, exec (codigo de salida y flujos), ficheros, snapshots y destruir', async () => {
  const t = await tvm(['templates']);
  assert.equal(t.code, 0);
  assert.deepEqual(JSON.parse(t.stdout).templates.map((x) => x.name), ['debian-12', 'win-2022']);

  const c = await tvm(['create', 'debian-12', '--name', 'lab', '--cores', '2', '--memory', '1024', '--ttl', '4', '--purpose', 'probar']);
  assert.equal(c.code, 0, c.stderr);
  const vm = JSON.parse(c.stdout);
  assert.equal(vm.status, 'running');
  assert.equal(vm.cores, 2);

  assert.equal(JSON.parse((await tvm(['list'])).stdout).vms.length, 1);

  const e = await tvm(['exec', 'lab', '--', 'echo', 'hola mundo']);
  assert.equal(e.code, 0);
  assert.equal(e.stdout.trim(), 'hola mundo');
  const bad = await tvm(['exec', 'lab', '--', 'exit 7']);
  assert.equal(bad.code, 7);
  const err = await tvm(['exec', 'lab', '--', 'esto falla']);
  assert.equal(err.code, 2);
  assert.match(err.stderr, /algo fallo/);
  writeFileSync(join(dir, 's.sh'), 'echo desde-script\n');
  const sc = await tvm(['exec', 'lab', '--script', 's.sh']);
  assert.match(sc.stdout, /desde-script/);

  writeFileSync(join(dir, 'in.txt'), 'hola fichero');
  assert.equal((await tvm(['put', 'lab', '/tmp/x.txt', 'in.txt'])).code, 0);
  const g = await tvm(['get', 'lab', '/tmp/x.txt']);
  assert.equal(g.stdout, 'hola fichero');
  assert.equal((await tvm(['get', 'lab', '/tmp/x.txt', 'out.txt'])).code, 0);
  assert.equal(readFileSync(join(dir, 'out.txt'), 'utf8'), 'hola fichero');

  assert.equal((await tvm(['snapshot', 'lab', 'base'])).code, 0);
  assert.equal(JSON.parse((await tvm(['rollback', 'lab', 'base'])).stdout).status, 'running');
  assert.equal(JSON.parse((await tvm(['extend', 'lab', '1'])).stdout).status, 'running');
  assert.equal(JSON.parse((await tvm(['show', 'lab'])).stdout).commands.length >= 4, true);
  assert.equal(JSON.parse((await tvm(['stop', 'lab'])).stdout).status, 'stopped');
  assert.equal(JSON.parse((await tvm(['start', 'lab'])).stdout).status, 'running');
  assert.equal(JSON.parse((await tvm(['destroy', 'lab'])).stdout).status, 'destroyed');
});

test('tvm: los errores de politica salen con codigo distinto de cero y un motivo claro', async () => {
  const a = await tvm(['create', 'kali']);
  assert.equal(a.code, 4);
  assert.match(a.stderr, /Plantilla no permitida/);
  const b = await tvm(['create', 'debian-12', '--cores', '99']);
  assert.equal(b.code, 4);
  const w = await tvm(['create', 'win-2022', '--name', 'w']);
  assert.equal(JSON.parse(w.stdout).status, 'pending_approval');
  const noEnv = await tvm(['list'], { TVM_SOCK: '', TVM_TOKEN: '' });
  assert.notEqual(noEnv.code, 0);
  assert.match(noEnv.stderr, /no hay m[aá]quinas disponibles/);
  assert.notEqual((await tvm(['exec'])).code, 0);
  assert.notEqual((await tvm(['create', 'debian-12', '--raro', 'x'])).code, 0);
});

test('un agente con el socket de otro proyecto no ve las maquinas del primero', async () => {
  await tvm(['create', 'debian-12', '--name', 'mia']);
  const other = (path, method = 'GET', body) => new Promise((resolve, reject) => {
    const req = request({ socketPath: otherSock, path, method, headers: { authorization: `Bearer ${otherBroker.token}`, 'content-type': 'application/json' } }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(c).toString()) })); });
    req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end();
  });
  assert.deepEqual((await other('/v1/vms')).body.vms, []);
  assert.equal((await other('/v1/vms/mia')).status, 404);
  assert.equal((await other('/v1/vms/mia/exec', 'POST', { command: 'echo x' })).status, 404);
  assert.equal((await other('/v1/vms/mia', 'DELETE')).status, 404);
  // el token de un broker no vale en el otro
  assert.equal((await raw('/v1/vms', { token: otherBroker.token })).status, 401);
});

test('los errores internos no filtran detalles', async () => {
  fake.state.failures.start = 'fallo interno de proxmox';
  const r = await tvm(['create', 'debian-12', '--name', 'rota']);
  assert.notEqual(r.code, 0);
  assert.ok(!r.stderr.includes(fake.secret));
  fake.state.failures = {};
});
