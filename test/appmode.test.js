import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import {
  PORT_BUSY_CODE, RESTART_CODE, applySettings, createClaudeProbe, effectiveSettings, readSettingsFile, superviseStdin, validateSettings, writeSettingsFile,
} from '../src/appmode.js';

// Teamit como aplicación instalada: se arranca el servidor DE VERDAD (src/index.js), como lo hace el lanzador de Windows.
const ROOT = join(import.meta.dirname, '..');
const FAKE_CLAUDE = join(import.meta.dirname, 'helpers', 'fake-claude.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'teamit-app-'));
const PASS = 'contrasena-larga-1';
const SETUP = 'codigo-de-instalacion-123456';
const LOCAL = 'codigo-de-la-bandeja-654321';
const running = new Set();
after(() => { for (const p of running) p.kill('SIGKILL'); rmSync(tmp, { recursive: true, force: true }); });

const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Arranca Teamit como lo arranca el lanzador: carpeta de datos propia, supervisado y con sus códigos de un solo uso. */
async function launch(home, port, env = {}) {
  const child = spawn(process.execPath, ['--no-warnings', join(ROOT, 'src', 'index.js')], {
    cwd: home,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      HOST: '127.0.0.1', PORT: String(port), TEAMIT_SUPERVISED: '1', TEAMIT_SETUP_TOKEN: SETUP, TEAMIT_LOCAL_TOKEN: LOCAL,
      TEAMIT_BACKUP_EVERY_HOURS: '0', TEAMIT_WATCH_DISABLED: '1', TEAMIT_REQUIRE_AUDIT: '0', ...env,
    },
  });
  running.add(child);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.on('exit', (code) => { running.delete(child); resolve(code); }));
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const ready = async () => {
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null) throw new Error(`Teamit salió con ${child.exitCode} antes de contestar:\n${out}`);
      try { const r = await fetch(`${base}/api/health`); if (r.ok) return r.json(); } catch { /* aún no escucha */ }
      await sleep(50);
    }
    throw new Error(`Teamit no contesta:\n${out}`);
  };
  return { child, call, ready, exited, log: () => out };
}

test('los ajustes se validan, se guardan en un fichero y una variable de entorno manda sobre el fichero', () => {
  assert.deepEqual(validateSettings({ runtime: 'claude', port: '3100', budget_usd_month: '', autorun: 0, otra: 1 }), { runtime: 'claude', port: 3100, budget_usd_month: null, autorun: false });
  assert.throws(() => validateSettings({ runtime: 'gpt' }), /demostración/);
  assert.throws(() => validateSettings({ port: 80 }), /entre 1024 y 65535/);
  assert.throws(() => validateSettings({ budget_usd_month: -1 }), /presupuesto/i);
  const file = join(tmp, 'unitario', 'ajustes.json');
  assert.deepEqual(readSettingsFile(file), {}, 'sin fichero no hay ajustes');
  writeSettingsFile(file, { runtime: 'claude', port: 3200, budget_usd_month: 40, autorun: false });
  assert.deepEqual(readSettingsFile(file), { runtime: 'claude', port: 3200, budget_usd_month: 40, autorun: false });

  const env = { PORT: '4000' };
  const r = applySettings(file, env);
  assert.deepEqual(r.locked, ['port'], 'el puerto viene del entorno: no se puede cambiar desde el panel');
  assert.deepEqual(env, { PORT: '4000', TEAMIT_RUNTIME: 'claude', TEAMIT_BUDGET_USD_MONTH: '40', TEAMIT_AUTORUN: '0' });
  assert.deepEqual(effectiveSettings(env), { runtime: 'claude', port: 4000, budget_usd_month: 40, autorun: false, billing: 'auto', default_model: null, chat_model: null });
  assert.deepEqual(effectiveSettings({}), { runtime: 'mock', port: 3000, budget_usd_month: null, autorun: true, billing: 'auto', default_model: null, chat_model: null });

  // Cómo se usa Claude: en automático no se fija nada (se le pregunta a Claude Code); elegido a mano, manda.
  assert.throws(() => validateSettings({ billing: 'gratis' }), /subscription/);
  writeSettingsFile(file, { billing: 'auto' });
  const e3 = {};
  applySettings(file, e3);
  assert.deepEqual(e3, {}, 'automático no fija la variable');
  writeSettingsFile(file, { billing: 'subscription' });
  applySettings(file, e3);
  assert.deepEqual(e3, { TEAMIT_BILLING: 'subscription' });
  assert.equal(effectiveSettings(e3).billing, 'subscription');

  writeFileSync(file, '﻿{ "runtime": "mock" }'); // Windows escribe a veces la marca de orden de bytes
  assert.deepEqual(readSettingsFile(file), { runtime: 'mock' });
  writeFileSync(file, '{ roto');
  assert.deepEqual(readSettingsFile(file), {}, 'un fichero dañado no impide arrancar');
  const e2 = {};
  assert.deepEqual(applySettings(file, e2).locked, []);
  assert.deepEqual(e2, {});
});

test('el lanzador manda por la entrada estándar, y si desaparece Teamit se apaga', () => {
  const seen = [];
  const stdin = new PassThrough();
  superviseStdin(stdin, (c) => seen.push(c));
  stdin.write('hola\nrein'); stdin.write('iciar\r\n  SALIR  \n');
  stdin.end();
  return new Promise((resolve) => setImmediate(() => { assert.deepEqual(seen, ['restart', 'quit', 'quit']); resolve(); }));
});

test('se sabe si Claude Code está instalado, sin preguntar cada vez', async () => {
  let calls = 0;
  const ok = createClaudeProbe({ command: () => ({ file: 'claude.exe', args: [] }), exec: (f, a, o, cb) => { calls += 1; cb(null, '2.1.0 (Claude Code)\n'); } });
  assert.deepEqual(await ok(), { found: true, path: 'claude.exe', version: '2.1.0 (Claude Code)' });
  await ok();
  assert.equal(calls, 1, 'la respuesta se guarda un rato');
  await ok({ fresh: true });
  assert.equal(calls, 2);
  const missing = createClaudeProbe({ command: () => ({ file: 'claude', args: [] }), exec: (f, a, o, cb) => cb(Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })) });
  assert.deepEqual(await missing(), { found: false, path: 'claude', error: 'No está instalado (o no está en el PATH)' });
});

test('primer arranque: la cuenta se crea desde el navegador con el código del lanzador, una sola vez', async () => {
  const home = join(tmp, 'primera'); const port = await freePort();
  const { mkdirSync } = await import('node:fs'); mkdirSync(home);
  const app = await launch(home, port);
  try {
    const health = await app.ready();
    assert.deepEqual([health.ok, health.app, health.setup], [true, 'teamit', true]);
    assert.match(health.version, /^\d+\.\d+\.\d+/);
    assert.ok(!/Contrasena \(guardala/.test(app.log()), 'no se inventa una contraseña en la consola: la elige la persona');
    assert.deepEqual((await app.call('GET', '/api/setup')).data, { needed: true });
    assert.equal((await app.call('GET', '/api/auth/me')).status, 401);

    const bad = await app.call('POST', '/api/setup', { token: 'otro-codigo-cualquiera-0000', username: 'dani', password: PASS });
    assert.equal(bad.status, 403);
    assert.match(bad.data.error, /código de instalación no es válido/);
    assert.equal((await app.call('POST', '/api/setup', { token: SETUP, username: 'dani', password: 'corta' })).status, 400, 'la contraseña se valida como siempre');
    const done = await app.call('POST', '/api/setup', { token: SETUP, username: 'dani', password: PASS });
    assert.equal(done.status, 201);
    assert.deepEqual([done.data.user.username, done.data.user.role], ['dani', 'admin']);
    assert.equal((await app.call('GET', '/api/auth/me')).data.user.username, 'dani', 'queda con la sesión iniciada');
    assert.equal((await app.call('POST', '/api/setup', { token: SETUP, username: 'otro', password: PASS })).status, 409, 'el código ya no sirve');
    assert.deepEqual((await app.call('GET', '/api/setup')).data, { needed: false });
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json())).setup, undefined);

    // El icono junto al reloj pregunta cuántas cosas esperan: solo con su código, y solo números.
    assert.equal((await app.call('GET', '/api/local/summary')).status, 404);
    assert.equal((await app.call('GET', '/api/local/summary', undefined, { 'x-teamit-local': 'no-es-el-codigo-00000000000' })).status, 404);
    assert.deepEqual((await app.call('GET', '/api/local/summary', undefined, { 'x-teamit-local': LOCAL })).data, { notices: 0, urgent: 0, approvals: 0, changes: 0, vms: 0, setup: false });

    // Teamit de escritorio entra con el código local, como la última persona que entró. Sin código, con otro o desde una página web (Origin), no.
    const desk = (headers) => fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers }).then(async (r) => (r.status === 200 ? (await r.json()).user.username : r.status));
    assert.equal(await desk({}), 401);
    assert.equal(await desk({ 'x-teamit-desktop': 'no-es-el-codigo-00000000000' }), 401);
    assert.equal(await desk({ 'x-teamit-desktop': LOCAL, origin: 'http://otra-web.example' }), 401);
    assert.equal(await desk({ 'x-teamit-desktop': LOCAL }), 'dani');

    // Los ficheros de la aplicación se sirven con su tipo (la ventana de Windows usa el manifiesto y el icono).
    for (const [path, type] of [['/manifest.webmanifest', 'application/manifest+json'], ['/icon.svg', 'image/svg+xml'], ['/icon-192.png', 'image/png'], ['/favicon.ico', 'image/x-icon']]) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`);
      assert.deepEqual([r.status, r.headers.get('content-type')], [200, type], path);
    }
    const manifest = JSON.parse(readFileSync(join(ROOT, 'public', 'manifest.webmanifest'), 'utf8'));
    for (const i of manifest.icons) assert.ok(existsSync(join(ROOT, 'public', i.src)), `falta ${i.src}`);

    // Ajustes desde el panel: se guardan y Teamit sale con el código de reinicio para que el lanzador lo vuelva a arrancar.
    const sys = (await app.call('GET', '/api/system')).data;
    assert.deepEqual([sys.supervised, sys.can_save, sys.locked, sys.settings.runtime, sys.settings.budget_usd_month, sys.settings.autorun], [true, true, ['port'], 'mock', null, true]);
    assert.equal((await app.call('PUT', '/api/system/settings', { port: 4000 })).status, 409, 'lo fijado al arrancar no se cambia desde el panel');
    assert.equal((await app.call('PUT', '/api/system/settings', { budget_usd_month: -5 })).status, 400);
    const saved = await app.call('PUT', '/api/system/settings', { budget_usd_month: 25, autorun: false });
    assert.deepEqual([saved.status, saved.data.restarting, saved.data.saved], [200, true, { budget_usd_month: 25, autorun: false }]);
    assert.equal(await app.exited, RESTART_CODE);
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'data', 'ajustes.json'), 'utf8')), { budget_usd_month: 25, autorun: false });
  } finally { app.child.kill('SIGKILL'); }

  // El lanzador lo vuelve a arrancar: los ajustes están en vigor y la cuenta sigue ahí.
  const again = await launch(home, port, { TEAMIT_CLAUDE_BIN: join(tmp, 'no-existe', 'claude.exe') });
  try {
    assert.equal((await again.ready()).setup, undefined);
    assert.ok(!/Trabajo automatico activado/.test(again.log()), 'el trabajo automático quedó desactivado');
    assert.equal((await again.call('POST', '/api/auth/login', { username: 'dani', password: PASS })).status, 200);
    const sys = (await again.call('GET', '/api/system')).data;
    assert.deepEqual([sys.settings.budget_usd_month, sys.settings.autorun, sys.claude.found], [25, false, false]);
    const noClaude = await again.call('PUT', '/api/system/settings', { runtime: 'claude' });
    assert.equal(noClaude.status, 409);
    assert.match(noClaude.data.error, /No encuentro Claude Code/);
    // El botón «Comprobar que funciona» lo dice claro, sin romper nada.
    const failedCheck = await again.call('POST', '/api/system/check');
    assert.deepEqual([failedCheck.status, failedCheck.data.ok], [200, false]);
    assert.match(failedCheck.data.error, /Claude Code/);
    // El lanzador pide cerrar: apagado ordenado, sin código de error.
    again.child.stdin.write('salir\n');
    assert.equal(await again.exited, 0);
  } finally { again.child.kill('SIGKILL'); }

  // Con Claude Code instalado se pueden activar los agentes reales; y si el lanzador muere, Teamit no se queda huérfano.
  const real = await launch(home, port, { TEAMIT_CLAUDE_BIN: FAKE_CLAUDE });
  try {
    await real.ready();
    await real.call('POST', '/api/auth/login', { username: 'dani', password: PASS });
    assert.equal((await real.call('GET', '/api/system')).data.claude.version, '9.9.9 (Claude Code de pruebas)');
    assert.equal((await real.call('PUT', '/api/system/settings', { runtime: 'claude' })).data.restarting, true);
    assert.equal(await real.exited, RESTART_CODE);
  } finally { real.child.kill('SIGKILL'); }
  const last = await launch(home, port, { TEAMIT_CLAUDE_BIN: FAKE_CLAUDE });
  try {
    await last.ready();
    await last.call('POST', '/api/auth/login', { username: 'dani', password: PASS });
    assert.equal((await last.call('GET', '/api/system')).data.settings.runtime, 'claude');
    assert.match(last.log(), /runtime: claude/);
    // Comprobación de punta a punta: Claude Code arranca como un agente y responde.
    const check = await last.call('POST', '/api/system/check');
    assert.deepEqual([check.status, check.data.ok], [200, true]);
    assert.ok(check.data.answer && check.data.billing);
    // Otra copia en el mismo puerto: sale con un código propio para que el lanzador lo explique en vez de reintentar sin fin.
    const dup = await launch(join(tmp, 'primera'), port, { TEAMIT_DB: join(tmp, 'otra', 'teamit.db') });
    assert.equal(await dup.exited, PORT_BUSY_CODE);
    assert.match(dup.log(), /ya lo usa otro programa/);
    last.child.stdin.end();
    assert.equal(await last.exited, 0, 'se cierra la entrada (el lanzador ha muerto): Teamit se apaga solo');
  } finally { last.child.kill('SIGKILL'); }
});

test('sin lanzador (instalación de servidor) todo sigue como antes: no hay alta por navegador ni ajustes desde el panel', async () => {
  const db = openDb(':memory:');
  migrate(db); seedDefaultTeam(db);
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  const server = createApp({ db, runtime: async () => 'ok' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = async (username) => {
    const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PASS }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (x) => ({ status: x.status, data: await x.json() }));
  };
  try {
    assert.deepEqual(await fetch(`${base}/api/setup`).then((r) => r.json()), { needed: false });
    assert.equal((await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: '', username: 'x', password: PASS }) })).status, 409);
    assert.equal((await fetch(`${base}/api/local/summary`, { headers: { 'x-teamit-local': '' } })).status, 404);
    const root = await session('root');
    const sys = (await root('GET', '/api/system')).data;
    assert.deepEqual([sys.supervised, sys.can_save, sys.claude], [false, false, null]);
    assert.equal((await root('PUT', '/api/system/settings', { runtime: 'claude' })).status, 409);
    assert.equal((await root('POST', '/api/system/restart')).status, 409);
    const ana = await session('ana');
    assert.equal((await ana('GET', '/api/system')).status, 403, 'los ajustes de la instalación son cosa de administradores');
  } finally { server.worker.shutdown(100); server.closeAllConnections(); server.close(); }
});

test('«Iniciar sesión en Claude»: solo administradores, abre la ventana una vez y el chat avisa mientras no haya sesión', async () => {
  const { noteAuthStatus, resetBilling } = await import('../src/billing.js');
  const db = openDb(':memory:');
  migrate(db); seedDefaultTeam(db);
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  let opened = 0;
  const server = createApp({ db, runtime: async () => 'ok', settings: { runtime: 'claude' }, app: { startClaudeLogin: () => { opened++; return { ok: true, manual: 'claude auth login' }; } } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = async (username) => {
    const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PASS }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie, origin: base }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (x) => ({ status: x.status, data: await x.json() }));
  };
  try {
    resetBilling();
    noteAuthStatus({ loggedIn: false, authMethod: 'none' });
    const root = await session('root');
    const ana = await session('ana');
    assert.equal((await ana('POST', '/api/system/claude-login')).status, 403);
    assert.equal((await root('GET', '/api/chat/info')).data.login_needed, true, 'el chat avisa con el botón');
    const r = await root('POST', '/api/system/claude-login');
    assert.deepEqual([r.status, r.data.started, opened], [202, true, 1]);
    assert.equal((await root('POST', '/api/system/claude-login')).status, 409, 'no se abren ventanas en cadena');
    assert.equal(opened, 1);
    noteAuthStatus({ loggedIn: true, authMethod: 'claude.ai' });
    assert.equal((await root('GET', '/api/chat/info')).data.login_needed, false);
  } finally { resetBilling(); server.worker.shutdown(100); server.closeAllConnections(); server.close(); }
});
