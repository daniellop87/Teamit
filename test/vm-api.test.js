import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createVault, openVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createVmService } from '../src/vms.js';
import { createApp } from '../src/server.js';
import { createNotifier } from '../src/notify.js';
import { startFakeProxmox } from './helpers/fake-proxmox.mjs';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PASS = 'contrasena-larga-1';
let db, vault, svc, fake, server, base, root, mgr, plain, P, Q, sent;

const POLICY = { enabled: true, connection: 'pve', node: 'pve1', pool: 'teamit', bridge: 'vmbr9', vlan: 50, templates: [{ vmid: 9000, name: 'debian-12', os: 'linux' }, { vmid: 9100, name: 'win-2022', os: 'windows' }] };

async function login(u) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null, text };
  };
  await call('POST', '/api/auth/login', { username: u, password: PASS });
  return { call };
}

before(async () => {
  db = openDb(':memory:'); migrate(db); seedDefaultTeam(db);
  const vdb = openDb(':memory:'); migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  fake = await startFakeProxmox({ agentReadyMs: 10 });
  vault.create({ name: 'pve', type: 'proxmox', level: 'write', scope: 'global', params: { url: fake.url, token_id: fake.tokenId, node: 'pve1' }, fields: { secret: fake.secret } });
  svc = createVmService({ db, vault, pollMs: 5, agentTimeoutMs: { linux: 2000, windows: 2000 } });
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  await createUser(db, { username: 'beto', password: PASS, role: 'member' });
  sent = [];
  const notifier = createNotifier(db, { url: 'https://hooks.example.com/x', fetchImpl: async (_u, o) => { sent.push(JSON.parse(o.body).text); return { ok: true }; } });
  server = createApp({ db, vault, vms: svc, notifier, runtime: async () => 'ok' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); mgr = await login('ana'); plain = await login('beto');
  P = (await root.call('POST', '/api/projects', { name: 'Con VM' })).data;
  Q = (await root.call('POST', '/api/projects', { name: 'Otro' })).data;
  await root.call('PUT', `/api/projects/${P.id}/members`, { members: [{ username: 'ana', role: 'manager' }, { username: 'beto', role: 'member' }] });
});
after(async () => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); await fake.close(); });

let n = 0;
const ctx = (pid) => ({ projectId: pid, runId: `r-api-${++n}`, agentId: 'sysadmin', mode: 'act' });

test('la politica solo la fija un administrador y se valida', async () => {
  assert.equal((await mgr.call('PUT', `/api/projects/${P.id}/vm-policy`, POLICY)).status, 403);
  assert.equal((await plain.call('PUT', `/api/projects/${P.id}/vm-policy`, POLICY)).status, 403);
  assert.equal((await root.call('PUT', `/api/projects/${P.id}/vm-policy`, { enabled: true })).status, 400);
  assert.equal((await root.call('PUT', `/api/projects/${P.id}/vm-policy`, { ...POLICY, connection: 'no-existe' })).status, 400);
  const ok = await root.call('PUT', `/api/projects/${P.id}/vm-policy`, POLICY);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.policy.templates[1].approval, 'required');
  assert.ok(db.prepare("SELECT 1 FROM events WHERE type = 'vm_policy_changed' AND actor = 'user:root'").get());
  // un miembro la ve; quien no es del proyecto, no
  assert.equal((await plain.call('GET', `/api/projects/${P.id}/vm-policy`)).data.policy.pool, 'teamit');
  assert.equal((await plain.call('GET', `/api/projects/${Q.id}/vm-policy`)).status, 404);
  assert.equal((await root.call('GET', `/api/projects/${Q.id}/vm-policy`)).data.policy.enabled, false);
});

test('probar la conexion: todo bien con el Proxmox de pruebas, y falla con motivo cuando faltan permisos o plantillas', async () => {
  const good = (await root.call('POST', `/api/projects/${P.id}/vm-policy/test`, {})).data;
  assert.equal(good.ok, true, JSON.stringify(good.results));
  assert.ok(good.results.some((r) => /Proxmox VE/.test(r.detail)));
  assert.equal((await mgr.call('POST', `/api/projects/${P.id}/vm-policy/test`, {})).status, 403);
  delete fake.state.permissions['/pool/teamit']['VM.Snapshot'];
  const bad = (await root.call('POST', `/api/projects/${P.id}/vm-policy/test`, {})).data;
  assert.equal(bad.ok, false);
  assert.match(bad.results.find((r) => !r.ok).detail, /VM\.Snapshot/);
  fake.state.permissions['/pool/teamit']['VM.Snapshot'] = 1;
  const missing = (await root.call('POST', `/api/projects/${P.id}/vm-policy/test`, { templates: [{ vmid: 7777, name: 'fantasma', os: 'linux' }] })).data;
  assert.equal(missing.ok, false);
  // permisos globales: aviso, no fallo
  fake.state.permissions['/'] = { 'VM.Allocate': 1 };
  const broad = (await root.call('POST', `/api/projects/${P.id}/vm-policy/test`, {})).data;
  assert.equal(broad.ok, true);
  assert.equal(broad.results.find((r) => r.level === 'warn').name, 'el token no tiene permisos globales');
  fake.state.permissions['/'] = {};
  assert.ok(!JSON.stringify(good).includes(fake.secret));
});

test('flujo de aprobacion por la API, con permisos y aviso', async () => {
  const v = await svc.request(ctx(P.id), { template: 'win-2022', name: 'windows-lab', purpose: 'probar el MSI' });
  assert.equal(v.status, 'pending_approval');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(sent.some((t) => /Windows/.test(t) && /Espera tu aprobaci[oó]n/.test(t)), sent.join('|'));
  const pend = (await mgr.call('GET', '/api/vms/pending')).data;
  assert.equal(pend.length, 1);
  assert.equal((await plain.call('POST', `/api/vms/${v.id}/approve`, {})).status, 403, 'un miembro normal no aprueba');
  assert.equal((await plain.call('GET', `/api/vms/${v.id}`)).status, 200);
  const ap = await mgr.call('POST', `/api/vms/${v.id}/approve`, {});
  assert.equal(ap.status, 200);
  assert.equal(ap.data.status, 'running');
  assert.equal(db.prepare('SELECT decided_by FROM vms WHERE id = ?').get(v.id).decided_by, 'user:ana');
  assert.equal((await mgr.call('POST', `/api/vms/${v.id}/approve`, {})).status, 409);
  const r = await svc.request(ctx(P.id), { template: 'win-2022', name: 'otra-win' });
  assert.equal((await mgr.call('POST', `/api/vms/${r.id}/reject`, { reason: 'no hace falta' })).data.status, 'rejected');
});

test('aislamiento por proyecto en la API: quien no esta en el proyecto no ve las maquinas', async () => {
  const lin = await svc.request(ctx(P.id), { template: 'debian-12', name: 'visible' });
  const mine = (await plain.call('GET', '/api/vms')).data;
  assert.ok(mine.some((x) => x.id === lin.id));
  assert.ok(mine.every((x) => x.project_id === P.id));
  assert.equal((await mgr.call('GET', `/api/vms?project_id=${Q.id}`)).status, 404);
  // una cuenta sin proyectos no ve nada
  await createUser(db, { username: 'carla', password: PASS, role: 'member' });
  const carla = await login('carla');
  assert.deepEqual((await carla.call('GET', '/api/vms')).data, []);
  assert.equal((await carla.call('GET', `/api/vms/${lin.id}`)).status, 404);
  assert.equal((await carla.call('POST', `/api/vms/${lin.id}/destroy`, {})).status, 404);
  assert.equal((await root.call('GET', '/api/vms')).data.length >= 2, true);
});

test('un responsable puede ampliar y destruir; el historial de comandos se ve en el detalle', async () => {
  const v = await svc.request(ctx(P.id), { template: 'debian-12', name: 'gestionada', ttl_hours: 1 });
  await svc.exec(ctx(P.id), v.id, 'echo hola');
  const d = (await plain.call('GET', `/api/vms/${v.id}`)).data;
  assert.equal(d.commands.length, 1);
  assert.equal(d.project, 'Con VM');
  assert.equal((await plain.call('POST', `/api/vms/${v.id}/extend`, { hours: 2 })).status, 403);
  const ex = (await mgr.call('POST', `/api/vms/${v.id}/extend`, { hours: 2 })).data;
  assert.ok(ex.expires_at > v.expires_at);
  assert.equal((await mgr.call('POST', `/api/vms/${v.id}/destroy`, {})).data.status, 'destroyed');
  assert.equal(db.prepare('SELECT destroy_reason FROM vms WHERE id = ?').get(v.id).destroy_reason, 'destruida por ana');
});

test('un fallo al crear avisa por el webhook', async () => {
  fake.state.failures.start = 'sin memoria en el nodo';
  await assert.rejects(svc.request(ctx(P.id), { template: 'debian-12', name: 'fallida' }));
  fake.state.failures = {};
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(sent.some((t) => /No se pudo crear una m[aá]quina/.test(t) && /sin memoria/.test(t)));
});

test('npm run proxmox:check (CLI) contra el Proxmox de pruebas, con --create-test', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pxcli-'));
  const dbPath = join(dir, 'teamit.db');
  const d = openDb(dbPath); migrate(d); seedDefaultTeam(d);
  d.prepare('INSERT INTO projects (id, name, created_at, vm_policy) VALUES (?, ?, ?, ?)').run('cli-p', 'Proyecto CLI', Date.now(), JSON.stringify(POLICY));
  d.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run('cli-off', 'Apagado', Date.now());
  d.close?.();
  const v = openVault({ dir: join(dir, 'vault'), env: {} });
  v.create({ name: 'pve', type: 'proxmox', level: 'write', scope: 'global', params: { url: fake.url, token_id: fake.tokenId, node: 'pve1' }, fields: { secret: fake.secret } });
  v.close();
  const run = (args) => new Promise((resolve) => execFile(process.execPath, ['--no-warnings', CLI, ...args], { env: { PATH: process.env.PATH, TEAMIT_DB: dbPath }, encoding: 'utf8' }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, out: stdout + stderr })));
  const basic = await run(['proxmox-check', 'cli-p']);
  assert.equal(basic.code, 0, basic.out);
  assert.match(basic.out, /OK +conexi[oó]n y token/);
  assert.match(basic.out, /Todo en orden/);
  fake.reset();
  const full = await run(['proxmox-check', 'Proyecto CLI', '--create-test']);
  assert.equal(full.code, 0, full.out);
  assert.match(full.out, /crear una m[aá]quina desde debian-12/);
  assert.match(full.out, /ejecutar un comando dentro/);
  assert.match(full.out, /destruir la m[aá]quina de prueba/);
  assert.ok(![...fake.state.vms.values()].some((x) => /^tm-cli-p-prueba/.test(x.name)), 'no queda ninguna maquina de prueba');
  const off = await run(['proxmox-check', 'cli-off']);
  assert.notEqual(off.code, 0);
  assert.match(off.out, /no tiene las m[aá]quinas activadas/);
  assert.ok(!(basic.out + full.out).includes(fake.secret));
});
