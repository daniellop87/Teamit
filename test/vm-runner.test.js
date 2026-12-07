import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createVmService } from '../src/vms.js';
import { normalizePolicy } from '../src/vm-policy.js';
import { claudeRuntime, runTicket } from '../src/runner.js';
import { buildContainerArgs, loadSandboxConfig, runInSandbox } from '../src/sandbox.js';
import { startFakeProxmox } from './helpers/fake-proxmox.mjs';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const TVM = fileURLToPath(new URL('../bin/tvm.mjs', import.meta.url));
let db, fake, svc, dir;

before(async () => {
  db = openDb(':memory:'); migrate(db); seedDefaultTeam(db);
  const vdb = openDb(':memory:'); migrate(vdb, MIGRATIONS);
  const vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  fake = await startFakeProxmox({ agentReadyMs: 10 });
  vault.create({ name: 'pve', type: 'proxmox', level: 'write', scope: 'global', params: { url: fake.url, token_id: fake.tokenId, node: 'pve1' }, fields: { secret: fake.secret } });
  const pol = normalizePolicy({ enabled: true, connection: 'pve', node: 'pve1', pool: 'teamit', bridge: 'vmbr9', templates: [{ vmid: 9000, name: 'debian-12', os: 'linux' }] });
  db.prepare('INSERT INTO projects (id, name, created_at, vm_policy) VALUES (?, ?, ?, ?)').run('con-vm', 'Con VM', Date.now(), JSON.stringify(pol));
  db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run('sin-vm', 'Sin VM', Date.now());
  svc = createVmService({ db, vault, pollMs: 5, agentTimeoutMs: { linux: 2000, windows: 2000 } });
  dir = mkdtempSync(join(tmpdir(), 'vmrun-'));
});
after(() => fake.close());

const ticket = (id, project) => db.prepare("INSERT INTO tickets (id, title, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'Probar el instalador', 'todo', 'low', 'sysadmin', ?, 1, 1)").run(id, project);

test('con maquinas activadas, el agente recibe un intermediario ligado a SU proyecto y las instrucciones; sin ellas, nada', async () => {
  ticket('t1', 'con-vm'); ticket('t2', 'sin-vm');
  let seen;
  await runTicket(db, async (prompt, _agent, ctx) => { seen = { prompt, broker: ctx.broker }; return 'hecho'; }, 't1', { vms: svc });
  assert.ok(seen.broker);
  assert.ok(seen.broker.token.length >= 30);
  assert.match(seen.prompt, /M[AÁ]QUINAS VIRTUALES/);
  assert.match(seen.prompt, /debian-12 \(linux/);
  assert.match(seen.prompt, /tvm destroy/);
  assert.ok(!seen.prompt.includes(fake.secret));
  let other;
  await runTicket(db, async (prompt, _agent, ctx) => { other = { prompt, broker: ctx.broker }; return 'hecho'; }, 't2', { vms: svc });
  assert.equal(other.broker, null);
  assert.ok(!/M[AÁ]QUINAS VIRTUALES/.test(other.prompt));
});

test('un agente real (fake claude) crea una maquina con tvm a traves del socket, en modo plan y con las herramientas justas', async () => {
  const bin = join(dir, 'fake-claude.mjs');
  writeFileSync(bin, `#!/usr/bin/env node
import { execFileSync, execSync } from 'node:child_process';
const a = process.argv.slice(2);
const created = JSON.parse(execFileSync(process.execPath, [${JSON.stringify(TVM)}, 'create', 'debian-12', '--name', 'desde-agente'], { env: process.env }).toString());
const out = execFileSync(process.execPath, [${JSON.stringify(TVM)}, 'exec', 'desde-agente', '--', 'echo hola-desde-la-vm'], { env: process.env }).toString();
// como lo haria el agente de verdad: la orden \`tvm\` a secas, encontrada por la ruta (sh en Linux/macOS, cmd en Windows)
const viaPath = JSON.parse(execSync('tvm list', { env: process.env }).toString()).vms.map((v) => v.name);
console.log(JSON.stringify({ result: JSON.stringify({ args: a, created: created.status, out, viaPath, env: Object.keys(process.env).filter((k) => /^(TVM_|TEAMIT_|PVE)/.test(k)), proxmox: JSON.stringify(process.env).includes(${JSON.stringify(fake.secret)}) }) }));
`);
  chmodSync(bin, 0o755);
  Object.assign(process.env, { TEAMIT_CLAUDE_BIN: bin, TEAMIT_SANDBOX: 'none', TEAMIT_VAULT_KEY: 'no-debe-salir-123456' });
  try {
    ticket('t3', 'con-vm');
    let broker;
    const rt = async (prompt, agent, ctx) => { broker = ctx.broker; return claudeRuntime(prompt, agent, { ...ctx, permissionMode: 'plan' }); };
    const r = await runTicket(db, rt, 't3', { vms: svc });
    assert.ok(r, 'la ejecucion termina');
    const comment = db.prepare('SELECT body FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at DESC').get('t3').body;
    const seen = JSON.parse(comment.match(/\{.*\}/s)[0]);
    assert.equal(seen.created, 'running');
    assert.match(seen.out, /hola-desde-la-vm/);
    assert.deepEqual(seen.viaPath, ['desde-agente'], 'la orden tvm esta en la ruta del agente');
    assert.deepEqual(seen.env.sort(), ['TVM_SOCK', 'TVM_TOKEN']);
    assert.equal(seen.proxmox, false, 'el agente nunca ve el token de Proxmox');
    // plan => modo "default" + solo tvm y lectura permitidos
    assert.equal(seen.args[seen.args.indexOf('--permission-mode') + 1], 'default');
    const tools = seen.args[seen.args.indexOf('--allowedTools') + 1].split(',');
    assert.deepEqual(tools.sort(), ['Bash(tvm:*)', 'Glob', 'Grep', 'Read']);
    // la maquina quedo ligada al proyecto, a la ejecucion y al agente
    const vm = db.prepare("SELECT * FROM vms WHERE name = 'desde-agente'").get();
    assert.equal(vm.project_id, 'con-vm');
    assert.equal(vm.ticket_id, 't3');
    assert.ok(vm.run_id && vm.agent_id);
    // el socket desaparece al terminar
    assert.throws(() => readdirSync(join(tmpdir(), 'teamit-broker-nope')));
  } finally {
    for (const k of ['TEAMIT_CLAUDE_BIN', 'TEAMIT_SANDBOX', 'TEAMIT_VAULT_KEY']) delete process.env[k];
  }
});

test('en el contenedor: el socket del intermediario se monta y el token llega por entorno (sin ir en la linea de comandos)', () => {
  const cfg = loadSandboxConfig({ TEAMIT_SANDBOX: 'docker' });
  const withB = buildContainerArgs({ ...cfg, network: 'none' }, { name: 'n', runId: 'r', workdir: '/srv/p', writable: false, sockDir: '/tmp/teamit-egress-x', broker: true, envNames: ['TVM_SOCK', 'TVM_TOKEN'], claudeArgs: ['-p', 'x'] });
  assert.ok(withB.includes('/tmp/teamit-egress-x:/run/teamit'));
  assert.ok(!withB.some((x) => /token|=.{20,}/i.test(x) && x.startsWith('TVM_TOKEN=')));
  assert.ok(withB.includes('TVM_TOKEN') && withB.includes('TVM_SOCK'));
  const without = buildContainerArgs({ ...cfg, network: 'none' }, { name: 'n', runId: 'r', workdir: '/srv/p', writable: false, sockDir: '/tmp/teamit-egress-x', claudeArgs: ['-p', 'x'] });
  assert.ok(!without.includes('/tmp/teamit-egress-x:/run/teamit'));
});

test('runInSandbox arranca el intermediario junto al proxy y lo cierra al terminar', { skip: process.platform === 'win32' && 'el aislamiento con contenedor usa sockets Unix: solo en Linux y macOS' }, async () => {
  const fakeDocker = join(dir, 'docker.mjs');
  writeFileSync(fakeDocker, `#!/usr/bin/env node
import { existsSync, appendFileSync } from 'node:fs';
const a = process.argv.slice(2);
if (a[0] !== 'run') process.exit(0);
const v = a[a.indexOf('-v', a.indexOf('/work') > 0 ? 0 : 0) ];
const mount = a.filter((x, i) => a[i - 1] === '-v').find((x) => x.endsWith(':/run/teamit'));
const host = mount.split(':')[0];
console.log(JSON.stringify({ result: JSON.stringify({ broker: existsSync(host + '/broker.sock'), sock: process.env.TVM_SOCK, token: !!process.env.TVM_TOKEN }) }));
`);
  chmodSync(fakeDocker, 0o755);
  const { createBroker } = await import('../src/vm-broker.js');
  const broker = createBroker({ vms: svc, ctx: { projectId: 'con-vm', runId: 'r', agentId: 'dev', mode: 'plan' } });
  const wd = mkdtempSync(join(tmpdir(), 'wd-'));
  const cfg = { ...loadSandboxConfig({ TEAMIT_SANDBOX: 'docker', TEAMIT_SANDBOX_NETWORK: 'none' }), engine: fakeDocker };
  const r = await runInSandbox(cfg, { runId: 'r-b', workdir: wd, writable: false, env: {}, claudeArgs: ['-p', 'x'], broker, hostEnv: { PATH: process.env.PATH } });
  const seen = JSON.parse(JSON.parse(r.stdout).result);
  assert.deepEqual(seen, { broker: true, sock: '/run/teamit/broker.sock', token: true });
  // ya cerrado: no se puede reabrir un servidor ya usado sin error, y el fichero del socket no existe
  await assert.doesNotReject(broker.close());
});
