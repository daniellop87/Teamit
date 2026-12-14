import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { claudeRuntime } from '../src/runner.js';
import { createNotifier } from '../src/notify.js';
import { CONTAINER, agentEnv, assertMountPath, buildContainerArgs, cleanupSandboxes, egressAllowList, loadSandboxConfig, prependPath, remapEnv, runInSandbox, runSandboxCheck, sandboxPreflight } from '../src/sandbox.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const SECRET_VALUE = 'valor-secreto-que-no-debe-salir-9999';

const docker = () => loadSandboxConfig({ TEAMIT_SANDBOX: 'docker' });
const spec = (o = {}) => ({ name: 'teamit-abc', runId: 'run-1', workdir: '/srv/proyectos/cliente-a', writable: false, sockDir: '/tmp/teamit-egress-x', secretsDir: null, envNames: [], claudeArgs: ['-p', 'hola'], ...o });
const flagValue = (args, flag) => args[args.indexOf(flag) + 1];

// ================================================================ entorno minimo

const CONTAINERS = process.platform === 'win32' ? { skip: 'el aislamiento con contenedor (Docker/Podman) usa sockets Unix: solo en Linux y macOS' } : {};

test('el agente solo hereda una lista minima de variables: nunca TEAMIT_*, claves, contrasenas ni tokens del servidor', () => {
  const host = {
    PATH: '/usr/bin', HOME: '/home/u', LANG: 'es_ES.UTF-8', LC_ALL: 'C', TERM: 'xterm', ANTHROPIC_API_KEY: 'sk-ant-xxxxxxxx', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-xxxxx', HTTPS_PROXY: 'http://proxy:3128',
    TEAMIT_VAULT_KEY: SECRET_VALUE, TEAMIT_ADMIN_PASSWORD: SECRET_VALUE, TEAMIT_NOTIFY_WEBHOOK_URL: 'https://hooks.example.com/T/B/secreto', DATABASE_URL: 'postgres://u:p@h/db', AWS_SECRET_ACCESS_KEY: SECRET_VALUE, GITHUB_TOKEN: SECRET_VALUE, NPM_TOKEN: SECRET_VALUE, MI_VARIABLE: 'x',
  };
  const env = agentEnv(host);
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'HOME', 'HTTPS_PROXY', 'LANG', 'LC_ALL', 'PATH', 'TERM']);
  assert.ok(!JSON.stringify(env).includes(SECRET_VALUE));
  // lo que decide el vault para esta ejecucion si pasa, pero un secreto no puede colarse como TEAMIT_*
  const withVault = agentEnv(host, { GRAPH_TOKEN: 'token-de-esta-ejecucion', TEAMIT_VAULT_KEY: 'intento' });
  assert.equal(withVault.GRAPH_TOKEN, 'token-de-esta-ejecucion');
  assert.equal(withVault.TEAMIT_VAULT_KEY, undefined);
  assert.equal(agentEnv(host, {}, { pass: ['MI_VARIABLE'] }).MI_VARIABLE, 'x', 'solo con lista expresa');
  assert.equal(agentEnv(host, {}, { pass: ['TEAMIT_VAULT_KEY'] }).TEAMIT_VAULT_KEY, undefined, 'ni siquiera con lista expresa');
});

test('en Windows el agente recibe ademas lo que el sistema necesita para arrancar programas (la ruta se llama "Path"), y nada mas', () => {
  const host = {
    Path: 'C:\\Windows\\system32;C:\\Program Files\\Git\\cmd', PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp', USERPROFILE: 'C:\\Users\\u', APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ANTHROPIC_API_KEY: 'sk-ant-xxxxxxxx', claude_code_git_bash_path: 'C:\\Program Files\\Git\\bin\\bash.exe',
    Teamit_Vault_Key: SECRET_VALUE, TEAMIT_SETUP_TOKEN: SECRET_VALUE, AWS_SECRET_ACCESS_KEY: SECRET_VALUE, OneDrive: 'C:\\Users\\u\\OneDrive', MI_VARIABLE: 'x',
  };
  const env = agentEnv(host, { GRAPH_TOKEN: 'token-de-esta-ejecucion', teamit_x: 'intento' }, { platform: 'win32' });
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'APPDATA', 'ComSpec', 'GRAPH_TOKEN', 'LOCALAPPDATA', 'PATHEXT', 'Path', 'ProgramFiles', 'ProgramFiles(x86)', 'SystemRoot', 'TEMP', 'USERPROFILE', 'claude_code_git_bash_path'].sort());
  assert.ok(!JSON.stringify(env).includes(SECRET_VALUE), 'alli los nombres no distinguen mayusculas: Teamit_Vault_Key tampoco pasa');
  // fuera de Windows esos nombres no significan nada y no pasan
  assert.deepEqual(Object.keys(agentEnv(host, {}, { platform: 'linux' })), ['ANTHROPIC_API_KEY']);
  // la carpeta de `tvm` se pone delante respetando el nombre que ya tenga la variable
  assert.equal(prependPath({ ...env }, 'C:\\t\\bin', { platform: 'win32' }).Path, 'C:\\t\\bin;C:\\Windows\\system32;C:\\Program Files\\Git\\cmd');
  assert.deepEqual(prependPath({ PATH: '/usr/bin' }, '/t/bin', { platform: 'linux' }), { PATH: '/t/bin:/usr/bin' });
  assert.deepEqual(prependPath({}, '/t/bin', { platform: 'linux' }), { PATH: '/t/bin' });
});

test('un agente real (proceso hijo) no ve el entorno del servidor, pero si su autenticacion y las credenciales de la ejecucion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'envbin-'));
  const bin = join(dir, 'fake-claude.mjs');
  writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({result: JSON.stringify(process.env)}));\n');
  chmodSync(bin, 0o755);
  Object.assign(process.env, { TEAMIT_CLAUDE_BIN: bin, TEAMIT_VAULT_KEY: SECRET_VALUE, TEAMIT_ADMIN_PASSWORD: SECRET_VALUE, SERVICIO_TOKEN: SECRET_VALUE, ANTHROPIC_API_KEY: 'sk-ant-visible-para-el-agente', TEAMIT_SANDBOX: 'none' });
  try {
    const res = await claudeRuntime('p', { system_prompt: 's' }, { env: { GRAPH_TOKEN: 'token-de-esta-ejecucion' }, permissionMode: 'plan' });
    const seen = JSON.parse(res.text);
    assert.equal(res.sandbox, 'none');
    assert.equal(seen.ANTHROPIC_API_KEY, 'sk-ant-visible-para-el-agente');
    assert.equal(seen.GRAPH_TOKEN, 'token-de-esta-ejecucion');
    assert.ok(Object.keys(seen).some((k) => k.toUpperCase() === 'PATH' && seen[k]), 'la ruta de programas (en Windows se llama "Path")');
    assert.ok(!JSON.stringify(seen).includes(SECRET_VALUE), 'ni la clave del vault, ni la contrasena del administrador, ni otros tokens del servidor');
    assert.ok(!Object.keys(seen).some((k) => k.startsWith('TEAMIT_')));
  } finally {
    for (const k of ['TEAMIT_CLAUDE_BIN', 'TEAMIT_VAULT_KEY', 'TEAMIT_ADMIN_PASSWORD', 'SERVICIO_TOKEN', 'ANTHROPIC_API_KEY', 'TEAMIT_SANDBOX']) delete process.env[k];
  }
});

// ================================================================ configuracion y politica

test('configuracion: valores por defecto seguros y validacion de todo lo que acaba en la linea de comandos', () => {
  const d = loadSandboxConfig({});
  assert.equal(d.mode, 'none');
  const c = loadSandboxConfig({ TEAMIT_SANDBOX: 'Docker' });
  assert.deepEqual([c.mode, c.engine, c.network, c.memory, c.cpus, c.pids, c.image], ['docker', 'docker', 'proxy', '2g', '2', 256, 'teamit-agent:latest']);
  assert.match(c.user, /^\d+:\d+$/);
  assert.equal(loadSandboxConfig({ TEAMIT_SANDBOX: 'podman' }).engine, 'podman');
  assert.deepEqual(loadSandboxConfig({ TEAMIT_SANDBOX: 'docker', TEAMIT_SANDBOX_ALLOW_HOSTS: 'a.example.com, *.b.com ,', TEAMIT_SANDBOX_PASS_ENV: 'X_UNO,X_DOS' }).extraAllow, ['a.example.com', '*.b.com']);
  const bad = (env, re) => assert.throws(() => loadSandboxConfig({ TEAMIT_SANDBOX: 'docker', ...env }), re);
  bad({ TEAMIT_SANDBOX: 'lxc' }, /none, docker o podman/);
  bad({ TEAMIT_SANDBOX_IMAGE: 'imagen; rm -rf /' }, /imagen valido/);
  bad({ TEAMIT_SANDBOX_IMAGE: '--privileged' }, /imagen valido/);
  bad({ TEAMIT_SANDBOX_MEMORY: '2g --privileged' }, /MEMORY/);
  bad({ TEAMIT_SANDBOX_CPUS: 'mucho' }, /CPUS/);
  bad({ TEAMIT_SANDBOX_PIDS: '9999999' }, /PIDS/);
  bad({ TEAMIT_SANDBOX_USER: 'root' }, /uid:gid/);
  bad({ TEAMIT_SANDBOX_NETWORK: 'host' }, /proxy \(por defecto\), none u open/);
  bad({ TEAMIT_SANDBOX_CLAUDE_BIN: 'claude; id' }, /CLAUDE_BIN/);
});

test('politica: las acciones aprobadas solo corren aisladas, salvo permiso expreso; el modo plan siempre puede', () => {
  const none = loadSandboxConfig({});
  assert.throws(() => sandboxPreflight(none, { permissionMode: 'acceptEdits' }), /solo se ejecutan aisladas/);
  assert.throws(() => sandboxPreflight(none, { permissionMode: 'bypassPermissions' }), /TEAMIT_SANDBOX=docker/);
  assert.doesNotThrow(() => sandboxPreflight(none, { permissionMode: 'plan' }));
  assert.doesNotThrow(() => sandboxPreflight(none, {}));
  assert.doesNotThrow(() => sandboxPreflight(loadSandboxConfig({ TEAMIT_ALLOW_UNSANDBOXED_ACTIONS: '1' }), { permissionMode: 'acceptEdits' }));
  assert.doesNotThrow(() => sandboxPreflight(docker(), { permissionMode: 'acceptEdits' }));
  assert.equal(typeof claudeRuntime.preflight, 'function');
});

// ================================================================ comando del contenedor

test('el comando del contenedor: sin privilegios, sin red, solo lectura, con limites, y SIN valores de credenciales en la linea de comandos', () => {
  const cfg = docker();
  const args = buildContainerArgs(cfg, spec({ envNames: ['GRAPH_TOKEN', 'ANTHROPIC_API_KEY'], secretsDir: '/tmp/teamit-secretos-abc' }));
  assert.equal(args[0], 'run');
  for (const flag of ['--rm', '--init', '--read-only']) assert.ok(args.includes(flag), flag);
  assert.equal(flagValue(args, '--cap-drop'), 'ALL');
  assert.equal(flagValue(args, '--security-opt'), 'no-new-privileges');
  assert.equal(flagValue(args, '--network'), 'none');
  assert.equal(flagValue(args, '--ipc'), 'none');
  assert.equal(flagValue(args, '--user'), cfg.user);
  assert.equal(flagValue(args, '--memory'), '2g');
  assert.equal(flagValue(args, '--memory-swap'), '2g', 'sin swap');
  assert.equal(flagValue(args, '--pids-limit'), '256');
  assert.equal(flagValue(args, '--cpus'), '2');
  assert.equal(flagValue(args, '--workdir'), '/work');
  assert.ok(!args.includes('--privileged') && !args.some((a) => /docker\.sock/.test(a)) && !args.includes('--pid') && !args.includes('--userns=host'));
  assert.ok(args.some((a) => /^\/tmp:rw,nosuid,nodev,size=\d+m$/.test(a)));
  assert.ok(args.some((a) => a.startsWith(`${CONTAINER.home}:rw,nosuid,nodev`) && /uid=\d+,gid=\d+,mode=0700/.test(a)));
  // montajes: proyecto de solo lectura, socket del proxy, credenciales de solo lectura
  assert.ok(args.includes('/srv/proyectos/cliente-a:/work:ro'));
  assert.ok(args.includes('/tmp/teamit-egress-x:/run/teamit'));
  assert.ok(args.includes('/tmp/teamit-secretos-abc:/run/teamit-secrets:ro'));
  assert.equal(args.filter((a) => a === '-v').length, 3);
  // variables: nombres sin valor para lo variable (el valor viaja en el entorno del cliente) y proxy fijo
  for (const name of ['GRAPH_TOKEN', 'ANTHROPIC_API_KEY']) assert.equal(args[args.indexOf(name) - 1], '-e', `${name} se pasa sin valor`);
  assert.ok(!args.some((a) => /^GRAPH_TOKEN=|^ANTHROPIC_API_KEY=/.test(a)));
  assert.ok(args.includes(`HTTPS_PROXY=${CONTAINER.proxy}`) && args.includes('DISABLE_TELEMETRY=1') && args.includes('HOME=/home/agent'));
  // la imagen y despues el comando
  const i = args.indexOf(cfg.image);
  assert.deepEqual(args.slice(i), [cfg.image, 'claude', '-p', 'hola']);
  assert.ok(args.includes('teamit.run=run-1'));
});

test('con un plan aprobado la carpeta del proyecto es de escritura; podman no recibe opciones solo de docker; red none u open', () => {
  assert.ok(buildContainerArgs(docker(), spec({ writable: true })).includes('/srv/proyectos/cliente-a:/work:rw'));
  const pod = buildContainerArgs(loadSandboxConfig({ TEAMIT_SANDBOX: 'podman' }), spec());
  assert.ok(!pod.includes('--ipc'));
  const none = buildContainerArgs(loadSandboxConfig({ TEAMIT_SANDBOX: 'docker', TEAMIT_SANDBOX_NETWORK: 'none' }), spec());
  assert.equal(flagValue(none, '--network'), 'none');
  assert.ok(!none.some((a) => a.startsWith('HTTPS_PROXY=')), 'sin red no hay proxy');
  assert.ok(!none.includes('/tmp/teamit-egress-x:/run/teamit'));
  const open = buildContainerArgs(loadSandboxConfig({ TEAMIT_SANDBOX: 'docker', TEAMIT_SANDBOX_NETWORK: 'open' }), spec());
  assert.ok(!open.includes('--network'), 'open: red por defecto (inseguro, solo para depurar)');
  const custom = buildContainerArgs(loadSandboxConfig({ TEAMIT_SANDBOX: 'docker', TEAMIT_SANDBOX_MEMORY: '512m', TEAMIT_SANDBOX_CPUS: '0.5', TEAMIT_SANDBOX_PIDS: '64', TEAMIT_SANDBOX_USER: '1000:1000' }), spec());
  assert.deepEqual([flagValue(custom, '--memory'), flagValue(custom, '--cpus'), flagValue(custom, '--pids-limit'), flagValue(custom, '--user')], ['512m', '0.5', '64', '1000:1000']);
});

test('rutas y nombres que acaban en el comando se validan: nada de coma, dos puntos, saltos de linea, .. ni nombres de variable raros', () => {
  for (const bad of ['relativa/ruta', '/srv/a,b', '/srv/a:b', '/srv/a\nb', '/srv/../etc', '/srv/a"b', '/srv/$(id)', '/srv/a;b', '']) assert.throws(() => assertMountPath(bad), /Ruta no admitida/, JSON.stringify(bad));
  assert.equal(assertMountPath('/srv/Mi Proyecto/cliente-1_a.b'), '/srv/Mi Proyecto/cliente-1_a.b');
  assert.throws(() => buildContainerArgs(docker(), spec({ workdir: '/srv/a:/etc:rw' })), /Ruta no admitida/);
  assert.throws(() => buildContainerArgs(docker(), spec({ envNames: ['MAL=valor'] })), /Nombre de variable no v[aá]lido/);
  assert.throws(() => buildContainerArgs(docker(), spec({ envNames: ['--privileged'] })), /Nombre de variable no v[aá]lido/);
});

test('el cliente REAL de Docker acepta estos argumentos: si falla es por no haber demonio, no por una opcion mal escrita', { skip: !existsSync('/usr/bin/docker') && !existsSync('/usr/local/bin/docker') }, () => {
  const args = buildContainerArgs(docker(), spec({ writable: true, envNames: ['GRAPH_TOKEN'], secretsDir: '/tmp/teamit-secretos-abc' }));
  let stderr = '';
  try {
    execFileSync('docker', args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: 'tcp://127.0.0.1:1', GRAPH_TOKEN: 'x' }, stdio: 'pipe', timeout: 30_000 });
  } catch (e) { stderr = String(e.stderr); }
  assert.match(stderr, /Cannot connect to the Docker daemon|connection refused|error during connect/i, stderr.slice(0, 300));
  assert.doesNotMatch(stderr, /unknown flag|unknown shorthand|invalid argument|invalid value|flag needs an argument|requires at least|invalid reference format|invalid mount|invalid spec/i, 'ninguna opcion rechazada por el cliente');
});

test('las rutas de las credenciales (ficheros temporales del servidor) se traducen a las que ve el contenedor, tambien dentro de los argumentos de SSH', () => {
  const env = remapEnv({ SSH_SEDE_PRIVATE_KEY: '/tmp/teamit-secretos-abc/ssh_sede_private_key', SSH_SEDE_SSH_ARGS: '-i /tmp/teamit-secretos-abc/ssh_sede_private_key -F /tmp/teamit-secretos-abc/ssh_sede_ssh_config -p 22 u@h', OTRO: 'sin-rutas' }, '/tmp/teamit-secretos-abc');
  assert.equal(env.SSH_SEDE_PRIVATE_KEY, '/run/teamit-secrets/ssh_sede_private_key');
  assert.equal(env.SSH_SEDE_SSH_ARGS, '-i /run/teamit-secrets/ssh_sede_private_key -F /run/teamit-secrets/ssh_sede_ssh_config -p 22 u@h');
  assert.equal(env.OTRO, 'sin-rutas');
  assert.deepEqual(remapEnv({ A: 'x' }, null), { A: 'x' });
});

test('destinos autorizados a una ejecucion: el modelo, sus conectores, sus credenciales, las fuentes del experto y lo que el proyecto permita', () => {
  const list = egressAllowList({
    env: { TEAMIT_SANDBOX_ALLOW_HOSTS: 'registry.npmjs.org, *.pypi.org' },
    project: { egress_allow: JSON.stringify(['api.interno.example.com', 'srv.example.com:8443', 'malo malo', 'api.anthropic.com']) },
    connectors: [{ config: { url: 'https://wiki.example.com/api', nota: 'no es url', webhook: 'http://hook.example.com:9000/x' } }],
    used: [{ hosts: ['10.0.0.5:22', 'panel.example.com'] }, { hosts: [] }],
    agent: { kind: 'expert', sources: JSON.stringify([{ url: 'https://www.postgresql.org/docs/' }, { url: 'https://wiki.postgresql.org/' }]) },
  });
  assert.deepEqual(list.sort(), ['*.pypi.org', 'api.anthropic.com', 'api.interno.example.com', 'hook.example.com:9000', 'panel.example.com', 'registry.npmjs.org', 'srv.example.com:8443', 'wiki.example.com', 'wiki.postgresql.org', 'www.postgresql.org', '10.0.0.5:22'].sort());
  assert.deepEqual(egressAllowList({ env: {} }), ['api.anthropic.com'], 'el minimo: el modelo');
});

// ================================================================ ejecucion con un docker simulado

let fakeDir, fakeBin, echoPort, echoServer;
const echoConns = new Set();
before(async () => {
  echoServer = netServer((c) => { echoConns.add(c); c.on('close', () => echoConns.delete(c)); c.on('data', (d) => c.write(d)); c.on('error', () => {}); });
  await new Promise((r) => echoServer.listen(0, '127.0.0.1', r));
  echoPort = echoServer.address().port;
  fakeDir = mkdtempSync(join(tmpdir(), 'fakedocker-'));
  fakeBin = join(fakeDir, 'docker.mjs');
  writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
const dir = dirname(new URL(import.meta.url).pathname);
const argv = process.argv.slice(2);
const scenario = existsSync(join(dir, 'scenario.json')) ? JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')) : {};
const pick = (names) => Object.fromEntries(names.filter((n) => process.env[n] !== undefined).map((n) => [n, process.env[n]]));
const sub = argv[0];
const sockMount = argv.find((a) => a.endsWith(':/run/teamit'));
const log = { argv, env: pick(['ANTHROPIC_API_KEY', 'GRAPH_TOKEN', 'TEAMIT_VAULT_KEY', 'DOCKER_HOST', 'SECRETO_DEL_SERVIDOR']), sockExists: sockMount ? existsSync(join(sockMount.split(':')[0], 'egress.sock')) : null };
const done = (code) => { appendFileSync(join(dir, 'calls.log'), JSON.stringify(log) + '\\n'); process.exit(code); };
if (sub === 'info') { if (scenario.engineDown) { console.error('Cannot connect to the Docker daemon'); done(1); } console.log('29.0'); done(0); }
if (sub === 'image') done(scenario.noImage ? 1 : 0);
if (sub === 'ps') { console.log(scenario.stale ?? ''); done(0); }
if (sub === 'rm' || sub === 'kill') done(0);
if (sub !== 'run') done(2);
const script = argv.join(' ');
const viaSocket = (opts) => new Promise((resolve) => {
  if (!sockMount) return resolve(null);
  const socketPath = join(sockMount.split(':')[0], 'egress.sock');
  const req = request({ socketPath, ...opts });
  req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
  req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
  req.on('error', () => resolve('error'));
  req.end();
});
for (const step of scenario.proxy ?? []) log['proxy:' + step.path] = await viaSocket(step.type === 'connect' ? { method: 'CONNECT', path: step.path } : { method: 'GET', path: step.path, headers: { host: new URL(step.path).host } });
if (scenario.autoCheck) { // lo que haria el script de sandbox-check dentro del contenedor
  const port = /127\\.0\\.0\\.1:(\\d+)\\//.exec(script)?.[1];
  await viaSocket({ method: 'GET', path: 'http://127.0.0.1:' + port + '/', headers: { host: '127.0.0.1:' + port } });
  await viaSocket({ method: 'GET', path: 'http://destino-no-autorizado.example.com/', headers: { host: 'destino-no-autorizado.example.com' } });
  await viaSocket({ method: 'GET', path: 'http://169.254.169.254/latest/meta-data/', headers: { host: '169.254.169.254' } });
}
if (scenario.sleepMs) await new Promise((r) => setTimeout(r, scenario.sleepMs));
if (scenario.stderr) console.error(scenario.stderr);
const writable = argv.some((a) => a.endsWith(':/work:rw'));
const out = writable ? (scenario.actOutput ?? scenario.output) : scenario.output;
if (out !== undefined) console.log(out);
done(scenario.exitCode ?? 0);
`);
  chmodSync(fakeBin, 0o755);
});
after(async () => { for (const c of echoConns) c.destroy(); await new Promise((r) => echoServer.close(r)); });

const scenario = (o) => writeFileSync(join(fakeDir, 'scenario.json'), JSON.stringify(o));
const calls = () => (existsSync(join(fakeDir, 'calls.log')) ? readFileSync(join(fakeDir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const resetCalls = () => writeFileSync(join(fakeDir, 'calls.log'), '');
const fakeCfg = (env = {}) => ({ ...loadSandboxConfig({ TEAMIT_SANDBOX: 'docker', ...env }), engine: fakeBin });
const workdir = () => { const d = mkdtempSync(join(tmpdir(), 'proyecto-')); return d; };

test('ejecucion aislada de extremo a extremo: el contenedor usa el socket del proxy, solo pasa lo autorizado, se cuenta todo y se limpia', CONTAINERS, async () => {
  resetCalls();
  scenario({ output: '{"result":"hecho"}', proxy: [{ type: 'connect', path: `127.0.0.1:${echoPort}` }, { type: 'connect', path: 'malo.example.com:443' }, { type: 'get', path: 'http://metadatos.example.com/' }] });
  const wd = workdir();
  const env = { ANTHROPIC_API_KEY: 'sk-ant-del-modelo', TEAMIT_VAULT_KEY: SECRET_VALUE, SECRETO_DEL_SERVIDOR: SECRET_VALUE, PATH: process.env.PATH };
  const r = await runInSandbox(fakeCfg(), { runId: 'run-e2e-123', workdir: wd, writable: false, env: { GRAPH_TOKEN: 'token-de-la-ejecucion' }, egressAllow: [`127.0.0.1:${echoPort}`, 'api.anthropic.com'], claudeArgs: ['-p', 'hola'], hostEnv: env });
  assert.equal(r.stdout.trim(), '{"result":"hecho"}');
  const run = calls().find((c) => c.argv[0] === 'run');
  assert.equal(run.sockExists, true, 'el socket del proxy existia durante la ejecucion');
  assert.equal(run[`proxy:127.0.0.1:${echoPort}`], 200, 'lo autorizado pasa');
  assert.equal(run['proxy:malo.example.com:443'], 403, 'lo demas, no');
  assert.equal(run['proxy:http://metadatos.example.com/'], 403);
  assert.deepEqual(r.egress.allowed.map((a) => a.host), [`127.0.0.1:${echoPort}`]);
  assert.deepEqual(r.egress.denied.map((d) => d.host).sort(), ['malo.example.com:443', 'metadatos.example.com:80']);
  // el cliente de docker recibe SOLO lo necesario como entorno; nada del servidor
  assert.equal(run.env.GRAPH_TOKEN, 'token-de-la-ejecucion');
  assert.equal(run.env.ANTHROPIC_API_KEY, 'sk-ant-del-modelo');
  assert.equal(run.env.TEAMIT_VAULT_KEY, undefined);
  assert.equal(run.env.SECRETO_DEL_SERVIDOR, undefined);
  assert.ok(!JSON.stringify(run.argv).includes('token-de-la-ejecucion') && !JSON.stringify(run.argv).includes('sk-ant-del-modelo'), 'los valores nunca van en la linea de comandos');
  assert.ok(run.argv.includes(`${wd}:/work:ro`));
  // limpieza: se pide borrar el contenedor y desaparecen el socket y su carpeta
  assert.ok(calls().some((c) => c.argv[0] === 'rm' && c.argv[1] === '-f' && c.argv[2].startsWith('teamit-rune2e123-')), 'docker rm -f al terminar');
  const sockDir = run.argv.find((a) => a.endsWith(':/run/teamit')).split(':')[0];
  assert.equal(existsSync(sockDir), false);
});

test('con plan aprobado la carpeta se monta de escritura; sin red no hay proxy; y un destino vacio de lista deniega todo', CONTAINERS, async () => {
  resetCalls();
  scenario({ output: 'x', proxy: [{ type: 'connect', path: `127.0.0.1:${echoPort}` }] });
  const wd = workdir();
  const act = await runInSandbox(fakeCfg(), { runId: 'r2', workdir: wd, writable: true, env: {}, egressAllow: [], claudeArgs: ['-p', 'x'] });
  assert.ok(calls().find((c) => c.argv[0] === 'run').argv.includes(`${wd}:/work:rw`));
  assert.equal(calls().find((c) => c.argv[0] === 'run')[`proxy:127.0.0.1:${echoPort}`], 403, 'lista vacia: se deniega todo');
  assert.equal(act.egress.allowed.length, 0);
  resetCalls();
  const none = await runInSandbox(fakeCfg({ TEAMIT_SANDBOX_NETWORK: 'none' }), { runId: 'r3', workdir: wd, writable: false, env: {}, egressAllow: ['x.example.com'], claudeArgs: ['-p', 'x'] });
  assert.equal(none.egress, null);
  assert.equal(calls().find((c) => c.argv[0] === 'run').sockExists, null, 'sin red no se monta ningun socket');
  await assert.rejects(runInSandbox(fakeCfg(), { runId: 'r4', workdir: '/no/existe/nunca', writable: false, env: {}, claudeArgs: [] }), /carpeta de trabajo del proyecto no existe/);
});

test('si el contenedor falla, se cancela o se pasa de tiempo: el contenedor se borra igualmente y el error lleva lo que intento salir', CONTAINERS, async () => {
  const wd = workdir();
  resetCalls();
  scenario({ exitCode: 3, stderr: 'fallo interno', proxy: [{ type: 'connect', path: 'exfiltrar.example.com:443' }] });
  const err = await runInSandbox(fakeCfg(), { runId: 'r5', workdir: wd, writable: false, env: {}, egressAllow: [], claudeArgs: ['-p', 'x'] }).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.deepEqual(err.egress.denied.map((d) => d.host), ['exfiltrar.example.com:443'], 'el intento de salida queda registrado aunque la ejecucion falle');
  assert.ok(calls().some((c) => c.argv[0] === 'rm'));
  // cancelacion
  resetCalls();
  scenario({ sleepMs: 10_000 });
  const ctl = new AbortController();
  const p = runInSandbox(fakeCfg(), { runId: 'r6', workdir: wd, writable: false, env: {}, egressAllow: [], claudeArgs: ['-p', 'x'], signal: ctl.signal }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 600));
  ctl.abort('cancelada');
  const aborted = await p;
  assert.ok(aborted instanceof Error);
  assert.ok(calls().some((c) => c.argv[0] === 'rm' && c.argv[2].startsWith('teamit-r6-')), 'se borra el contenedor al cancelar');
  // tiempo
  resetCalls();
  const timed = await runInSandbox(fakeCfg(), { runId: 'r7', workdir: wd, writable: false, env: {}, egressAllow: [], claudeArgs: ['-p', 'x'], timeoutMs: 400 }).catch((e) => e);
  assert.ok(timed instanceof Error);
  assert.ok(calls().some((c) => c.argv[0] === 'rm' && c.argv[2].startsWith('teamit-r7-')));
});

test('claudeRuntime con aislamiento: devuelve el resultado del modelo, el modo y lo que paso por el proxy; lo aprobado escribe, lo demas solo lee', CONTAINERS, async () => {
  const wd = workdir();
  mkdirSync(join(wd, 'sub'));
  scenario({ output: JSON.stringify({ result: 'plan listo', total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5 } }), proxy: [{ type: 'connect', path: 'otro.example.com:443' }] });
  resetCalls();
  const project = { workdir: null };
  process.env.TEAMIT_WORKDIR = wd;
  try {
    const plan = await claudeRuntime('el prompt', { system_prompt: 'sp' }, { sandbox: fakeCfg(), permissionMode: 'plan', model: 'sonnet', effort: 'low', passEffort: true, maxBudgetUsd: 0.5, project, runId: 'run-claude-1', env: { GRAPH_TOKEN: 'x-token-largo' }, egressAllow: ['api.anthropic.com'] });
    assert.equal(plan.text, 'plan listo');
    assert.equal(plan.sandbox, 'docker');
    assert.equal(plan.cost_usd, 0.02);
    assert.deepEqual(plan.egress.denied.map((d) => d.host), ['otro.example.com:443']);
    const run = calls().find((c) => c.argv[0] === 'run');
    assert.ok(run.argv.includes(`${wd}:/work:ro`));
    const cmd = run.argv.slice(run.argv.indexOf('teamit-agent:latest'));
    assert.deepEqual(cmd.slice(0, 3), ['teamit-agent:latest', 'claude', '-p']);
    assert.equal(cmd[cmd.indexOf('--permission-mode') + 1], 'plan');
    assert.equal(cmd[cmd.indexOf('--model') + 1], 'sonnet');
    resetCalls();
    await claudeRuntime('el prompt', { system_prompt: 'sp' }, { sandbox: fakeCfg(), permissionMode: 'acceptEdits', project, runId: 'run-claude-2', env: {} });
    const act = calls().find((c) => c.argv[0] === 'run');
    assert.ok(act.argv.includes(`${wd}:/work:rw`), 'solo con permisos de actuacion se puede escribir');
    assert.equal(act.argv[act.argv.indexOf('--permission-mode', act.argv.indexOf('teamit-agent:latest')) + 1], 'acceptEdits');
  } finally { delete process.env.TEAMIT_WORKDIR; }
});

test('autotest sandbox-check: pasa si el contenedor cumple, falla (y lo dice) si algo no se cumple, y avisa si falta el motor o la imagen', CONTAINERS, async () => {
  const good = ['no_es_root', 'sin_capacidades', 'sin_entorno_del_servidor', 'sin_socket_de_docker', 'sistema_de_ficheros_de_solo_lectura', 'tmp_escribible', 'carpeta_del_proyecto_de_solo_lectura', 'sin_red_directa', 'sin_dns_directo', 'proxy_deja_pasar_lo_autorizado', 'proxy_bloquea_lo_demas', 'proxy_bloquea_metadatos_de_nube'];
  const lines = (fail = []) => good.map((n) => `CHECK ${n} ${fail.includes(n) ? 'fail' : 'ok'}`).join('\n');
  scenario({ autoCheck: true, output: lines(), actOutput: 'CHECK carpeta_escribible_con_plan_aprobado ok' });
  const ok = await runSandboxCheck(fakeCfg());
  assert.equal(ok.ok, true, JSON.stringify(ok.results.filter((r) => !r.ok)));
  assert.ok(ok.results.some((r) => r.name === 'carpeta_escribible_con_plan_aprobado' && r.ok));
  assert.ok(ok.results.some((r) => r.name === 'el proxy registra lo que deniega' && r.ok), 'el proxy anoto el destino no autorizado de verdad');
  scenario({ autoCheck: true, output: lines(['sin_red_directa', 'no_es_root']), actOutput: 'CHECK carpeta_escribible_con_plan_aprobado ok' });
  const bad = await runSandboxCheck(fakeCfg());
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.results.filter((r) => !r.ok).map((r) => r.name).sort(), ['no_es_root', 'sin_red_directa']);
  scenario({ autoCheck: true, output: 'basura sin comprobaciones', actOutput: '' });
  const empty = await runSandboxCheck(fakeCfg());
  assert.equal(empty.ok, false);
  assert.ok(empty.results.some((r) => r.name === 'el contenedor se ejecuta' && !r.ok));
  scenario({ engineDown: true });
  const down = await runSandboxCheck(fakeCfg());
  assert.deepEqual(down.results.map((r) => [r.name, r.ok]), [['el motor responde', false]]);
  scenario({ noImage: true });
  const noImg = await runSandboxCheck(fakeCfg());
  assert.match(noImg.results.at(-1).detail, /sandbox:build/);
  assert.equal((await runSandboxCheck(loadSandboxConfig({}))).ok, false, 'sin aislamiento activado no hay nada que comprobar');
});

test('al arrancar se eliminan los contenedores de Teamit que hubieran quedado de una ejecucion anterior', CONTAINERS, async () => {
  resetCalls();
  scenario({ stale: 'abc123\ndef456\n' });
  assert.equal(await cleanupSandboxes(fakeCfg()), 2);
  const rm = calls().find((c) => c.argv[0] === 'rm');
  assert.deepEqual(rm.argv, ['rm', '-f', 'abc123', 'def456']);
  assert.ok(calls().find((c) => c.argv[0] === 'ps').argv.includes('label=teamit=1'));
  resetCalls();
  scenario({ stale: '' });
  assert.equal(await cleanupSandboxes(fakeCfg()), 0);
  assert.equal(await cleanupSandboxes(loadSandboxConfig({})), 0);
});

// ================================================================ integracion con las ejecuciones

let db, server, base;
before(() => { db = openDb(':memory:'); migrate(db); seedDefaultTeam(db); });
after(() => { server?.worker.shutdown(100); server?.closeAllConnections(); server?.close(); });

async function boot(runtime) {
  server = createApp({ insecureNoAuth: true, db, runtime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

test('la aprobacion NO se gasta si no hay aislamiento suficiente: se rechaza antes y se puede reintentar al arreglarlo', async () => {
  let ready = false;
  const seen = [];
  // Un plan con órdenes de consola (necesita la fase «acción»): sin aislamiento no se ejecuta, y la aprobación espera.
  const runtime = async (_p, _a, ctx) => { seen.push(ctx); return 'Plan:\n1. Cambiar la configuracion\n```bash\nsed -i s/a/b/ app.conf\n```'; };
  runtime.preflight = ({ permissionMode }) => { if (permissionMode !== 'plan' && !ready) throw new Error('Las acciones aprobadas solo se ejecutan aisladas'); };
  await boot(runtime);
  const p = (await call('POST', '/api/projects', { name: 'Con acciones' })).data;
  await call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Proyecto de pruebas sin auditoria' });
  await call('PATCH', `/api/projects/${p.id}`, { allow_actions: true });
  const t = (await call('POST', '/api/tickets', { title: 'Cambiar config', project_id: p.id, assignee_id: 'docs', priority: 'low' })).data;
  ready = true; // el plan se propuso cuando el aislamiento funcionaba…
  assert.equal((await call('POST', `/api/tickets/${t.id}/run`)).status, 200); // plan: siempre se puede
  ready = false; // …y luego dejó de funcionar
  const approval = (await call('GET', `/api/tickets/${t.id}`)).data.approval;
  assert.equal((await call('POST', `/api/approvals/${approval.id}/approve`, { run: false })).status, 200);
  const blocked = await call('POST', `/api/tickets/${t.id}/run`);
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /solo se ejecutan aisladas/);
  assert.equal((await call('GET', `/api/approvals/${approval.id}`)).data.status, 'approved', 'la aprobacion sigue vigente');
  assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.runs.filter((r) => r.mode === 'act').length, 0, 'no se creo ninguna ejecucion de accion');
  ready = true; // se activa el aislamiento
  assert.equal((await call('POST', `/api/tickets/${t.id}/run`)).status, 200);
  assert.equal((await call('GET', `/api/approvals/${approval.id}`)).data.status, 'consumed');
  assert.equal(seen.at(-1).permissionMode, 'acceptEdits');
});

test('lo que el proxy registro se guarda en la ejecucion, y un intento denegado genera el evento y el aviso', async () => {
  const runtime = async () => ({ text: 'ok', sandbox: 'docker', egress: { allowed: [{ host: 'api.anthropic.com:443', conns: 2, bytes_up: 10, bytes_down: 20 }], denied: [{ host: 'exfiltrar.example.com:443', attempts: 3 }], total_bytes: 30 } });
  server.worker.shutdown(50); server.closeAllConnections(); server.close();
  await boot(runtime);
  const sent = [];
  const n = createNotifier(db, { url: 'https://hooks.example.com/x', events: ['egress_denied'], fetchImpl: async (u, i) => { sent.push(JSON.parse(i.body).text); return { ok: true, status: 200 }; } });
  const t = (await call('POST', '/api/tickets', { title: 'Intenta salir', assignee_id: 'sysadmin', priority: 'low' })).data;
  await call('POST', `/api/tickets/${t.id}/run`);
  const run = (await call('GET', `/api/tickets/${t.id}`)).data.runs[0];
  assert.equal(run.sandbox, 'docker');
  assert.deepEqual(JSON.parse(run.egress).denied, [{ host: 'exfiltrar.example.com:443', attempts: 3 }]);
  const ev = (await call('GET', '/api/events?type=egress_denied')).data.find((e) => e.entity_id === t.id);
  assert.deepEqual(ev.detail.hosts, ['exfiltrar.example.com:443']);
  await new Promise((r) => setTimeout(r, 30));
  n.stop();
  assert.match(sent[0], /intento conectarse a destinos NO autorizados en "General": exfiltrar\.example\.com:443/);
  assert.match(sent[0], /instrucciones inyectadas/);
});

test('destinos de red del proyecto: se validan, solo los cambia un administrador y llegan al agente aislado', async () => {
  const seen = [];
  server.worker.shutdown(50); server.closeAllConnections(); server.close();
  await boot(async (_p, _a, ctx) => { seen.push(ctx); return 'ok'; });
  const p = (await call('POST', '/api/projects', { name: 'Con destinos' })).data;
  await call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Proyecto de pruebas sin auditoria' });
  assert.deepEqual(p.egress_allow, []);
  const up = await call('PATCH', `/api/projects/${p.id}`, { egress_allow: ['registry.npmjs.org', '*.pypi.org', 'srv.example.com:8443', 'registry.npmjs.org'] });
  assert.deepEqual(up.data.egress_allow, ['registry.npmjs.org', '*.pypi.org', 'srv.example.com:8443'], 'sin repetidos');
  for (const bad of [['mal destino'], ['http://x.com'], ['*x.com'], 'texto', Array.from({ length: 51 }, (_, i) => `h${i}.example.com`)]) {
    assert.equal((await call('PATCH', `/api/projects/${p.id}`, { egress_allow: bad })).status, 400);
  }
  const t = (await call('POST', '/api/tickets', { title: 'Con red', project_id: p.id, assignee_id: 'docs', priority: 'low' })).data;
  await call('POST', `/api/tickets/${t.id}/run`);
  assert.deepEqual([...seen.at(-1).egressAllow].sort(), ['*.pypi.org', 'api.anthropic.com', 'registry.npmjs.org', 'srv.example.com:8443']);
  assert.equal(seen.at(-1).runId.length > 10, true);
  assert.equal(seen.at(-1).sandbox.mode, 'none');
});
