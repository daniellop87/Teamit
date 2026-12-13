import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { mockRuntime, parseClaudeStream, startHeartbeat } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { callAgent } from '../src/agentcall.js';
import { resetBilling } from '../src/billing.js';
import { startWatcher } from '../src/watch.js';
import { startRecheck } from '../src/watch_recheck.js';
import { startPendientes } from '../src/pendientes.js';
import { startTeamLoad } from '../src/team_load.js';
import {
  AuthExpiredError, AuthPausedError, aiPaused, checkRuntimeAuth, classifyAuthError, guardRuntime, noteRuntimeAuthExpired, noteRuntimeAuthOk,
  resetProbeClock, resetRuntimeAuth, runtimeAuth,
} from '../src/claude_auth.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
// Un «token» falso dentro del error: nunca debe acabar en el registro ni en una respuesta.
const FAKE_TOKEN = 'sk-ant-oat01-FALSO-NO-ES-UN-TOKEN';
const EXACT = 'Failed to authenticate: OAuth session expired and could not be refreshed';
const RUNTIME_ERRORS = [
  EXACT,
  'Failed to authenticate: this login reached its time limit',
  'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
  'invalid_grant: refresh token revoked',
  'Not logged in · Please run /login',
  'Invalid API key · Please run /login',
  'Login expired · Please run /login',
  'Failed to authenticate: OAuth token revoked',
  'Claude Code no tiene la sesión iniciada en este equipo o ha caducado: pulsa «Volver a conectar con Claude»',
];

let logs = [];
beforeEach(() => { logs = []; resetRuntimeAuth({ log: (l) => logs.push(l) }); resetBilling(); resetProbeClock(); });

/* ---------- clasificar ---------- */

test('reconoce cada forma de «la sesión de Claude ha caducado» y la separa de la de un conector', () => {
  for (const e of RUNTIME_ERRORS) {
    const c = classifyAuthError(new Error(e));
    assert.equal(c?.kind, 'auth_expired', e);
    assert.equal(c.scope, 'runtime', e);
  }
  assert.equal(classifyAuthError(EXACT).type, 'oauth_expired');
  // Un conector (servidor MCP) que pide volver a entrar: es de ese conector, no de la cuenta de Claude.
  const mcp = classifyAuthError('MCP server "gestion" needs you to sign in again (run /mcp to re-authenticate)');
  assert.deepEqual([mcp.scope, mcp.connector.name], ['connector', 'gestion']);
  // Lo que falla dentro de un conector es de ese conector aunque diga 401.
  const c401 = classifyAuthError('HTTP 401 Unauthorized', { source: 'connector', connector: { id: 'x', name: 'CMDB' } });
  assert.deepEqual([c401.scope, c401.connector.name], ['connector', 'CMDB']);
  // Fallos pasajeros al renovar (otro proceso, disco lleno) o que no tienen nada que ver: no piden volver a entrar.
  assert.equal(classifyAuthError('Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh'), null);
  assert.equal(classifyAuthError('Prompt is too long'), null);
  assert.equal(classifyAuthError('Claude Code no terminó en 10 minutos'), null);
  assert.equal(classifyAuthError(''), null);
});

test('el resultado de Claude Code con la sesión caducada se convierte en el aviso para volver a conectar', () => {
  const out = `${JSON.stringify({ type: 'system', subtype: 'init' })}\n${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: EXACT })}\n`;
  assert.throws(() => parseClaudeStream(out), (e) => /Volver a conectar con Claude/.test(e.message) && classifyAuthError(e)?.scope === 'runtime');
});

/* ---------- el runtime, protegido ---------- */

test('runtime protegido: la sesión caducada se dice una vez, sin el texto de Claude Code, y lo de segundo plano no arranca', async () => {
  let calls = 0;
  let fail = `${EXACT} (${FAKE_TOKEN})`;
  const rt = guardRuntime(async () => { calls++; if (fail) throw new Error(fail); return { text: 'ok' }; });
  await assert.rejects(rt('hola', { id: 'a' }, { interactive: true }), (e) => e instanceof AuthExpiredError && e.kind === 'auth_expired' && e.scope === 'runtime' && !e.message.includes('OAuth'));
  assert.equal(runtimeAuth().status, 'expired');
  assert.ok(aiPaused());
  // Otra llamada interactiva que falla: no se vuelve a escribir en el registro.
  await assert.rejects(rt('hola', { id: 'a' }, { interactive: true }), AuthExpiredError);
  // Veinte llamadas de segundo plano: ninguna llega a Claude Code ni deja una línea más.
  for (let i = 0; i < 20; i++) await assert.rejects(rt('vigila', { id: 'a' }, {}), (e) => e instanceof AuthPausedError && e.quiet);
  assert.equal(calls, 2);
  assert.equal(logs.length, 1, logs.join('\n'));
  assert.match(logs[0], /\[auth_expired:runtime:oauth_expired\]/);
  // Al volver a conectar, la siguiente llamada (de una persona) responde y se reanuda todo.
  fail = null;
  assert.deepEqual(await rt('hola', { id: 'a' }, { interactive: true }), { text: 'ok' });
  assert.equal(runtimeAuth().status, 'ok');
  assert.ok(!aiPaused());
  assert.equal(logs.length, 2);
  assert.match(logs[1], /sesion recuperada/);
  for (const l of logs) assert.ok(!l.includes(FAKE_TOKEN) && !l.includes('OAuth session'), 'el registro no lleva el texto del error');
});

test('callAgent: lo que no es interactivo no llama al modelo mientras la sesión esté caducada', async () => {
  const db = openDb(':memory:');
  migrate(db); seedDefaultTeam(db);
  const agent = db.prepare("SELECT * FROM agents WHERE id = 'it-manager'").get();
  let calls = 0;
  const runtime = async () => { calls++; return 'ok'; };
  noteRuntimeAuthExpired('oauth_expired');
  await assert.rejects(callAgent({ db, runtime, agent, text: 'resume', runId: 'x' }), AuthPausedError);
  assert.equal(calls, 0);
  assert.equal(await callAgent({ db, runtime, agent, text: 'hola', runId: 'y', interactive: true }), 'ok');
  assert.equal(calls, 1);
});

test('los planificadores en segundo plano esperan sin intentarlo mientras la sesión esté caducada', async () => {
  let touched = 0;
  // Una base falsa: cualquier vuelta de un planificador la toca. En pausa, nadie la toca.
  const fake = { prepare: () => { touched++; return { all: () => [], get: () => undefined, run: () => ({ changes: 0 }) }; }, exec: () => { touched++; } };
  noteRuntimeAuthExpired('oauth_expired');
  const worker = { enqueue: () => { touched++; return { existing: false }; } };
  const stops = [
    startHeartbeat(fake, worker, 5),
    startWatcher(fake, async () => 'x', null, { intervalMs: 5 }),
    startRecheck(fake, {}, { intervalMs: 5 }),
    startPendientes(fake, { runtime: async () => 'x', caller: null, intervalMs: 5 }),
    startTeamLoad(fake, {}, { tickMs: 5 }),
  ];
  try {
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(touched, 0, 'nada arranca con la sesión caducada');
    noteRuntimeAuthOk();
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(touched > 0, 'al volver a conectar, se reanudan solos');
  } finally { for (const s of stops) s(); }
  assert.equal(logs.filter((l) => l.includes('auth_expired')).length, 1);
});

test('comprobación barata: «claude auth status» sin sesión la marca caducada; con sesión caducada solo vale si se volvió a entrar', async () => {
  let t = 1_000_000;
  const now = () => t;
  let probes = 0;
  const probe = (r) => async () => { probes++; return r; };
  assert.equal((await checkRuntimeAuth({ probe: probe({ ok: true, logged_in: false }), now })).status, 'expired');
  // Rate limit: dentro del minuto no se vuelve a preguntar.
  t += 10_000;
  await checkRuntimeAuth({ probe: probe({ ok: true, logged_in: true }), now });
  assert.equal(probes, 1);
  // Dice que hay credenciales, pero son las de antes (el fichero no ha cambiado): sigue caducada.
  t += 61_000;
  const since = runtimeAuth().since;
  assert.equal((await checkRuntimeAuth({ probe: probe({ ok: true, logged_in: true }), changedAt: () => since - 5, now })).status, 'expired');
  // Se volvió a entrar (el fichero de la sesión se reescribió después de caducar): de nuevo bien.
  t += 61_000;
  assert.equal((await checkRuntimeAuth({ probe: probe({ ok: true, logged_in: true }), changedAt: () => since + 5, now })).status, 'ok');
});

/* ---------- el chat ---------- */

let db, base, server, root, ana, A;
const spy = { fail: null, reply: null, toolCalls: null, calls: 0 };
const runtime = async (prompt, agent, ctx) => {
  if (prompt.startsWith('[[CHAT]]')) {
    spy.calls++;
    if (spy.fail) throw new Error(spy.fail);
    const text = spy.reply ?? (await mockRuntime(prompt, agent, ctx));
    return spy.toolCalls ? { text, tool_calls: spy.toolCalls } : text;
  }
  return mockRuntime(prompt, agent, ctx);
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  server = createApp({ db, runtime: guardRuntime(runtime), settings: { runtime: 'claude' }, app: { probeAuth: async () => ({ ok: true, logged_in: true }) } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); ana = await login('ana');
  A = (await root.call('POST', '/api/projects', { name: 'Cliente A' })).data;
  await root.call('POST', `/api/projects/${A.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }] });
});
after(() => { server.worker?.shutdown(100); server.closeAllConnections(); server.close(); });

async function login(username) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null), raw: '' };
  };
  await call('POST', '/api/auth/login', { username, password: PASS });
  return { call };
}
const idle = async (who, id) => {
  for (let i = 0; i < 200; i++) {
    const { data } = await who.call('GET', `/api/chat/${id}`);
    if (data.conversation.status === 'idle') return data;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('el IT Manager no terminó de responder');
};
const talk = async (who, text) => {
  const conv = (await who.call('POST', '/api/chat', { project_id: A.id })).data.conversation;
  assert.equal((await who.call('POST', `/api/chat/${conv.id}/messages`, { body: text })).status, 202);
  return { id: conv.id, ...(await idle(who, conv.id)) };
};

test('chat: con la sesión de Claude caducada guarda y devuelve kind auth_expired con «Volver a conectar con Claude», para cada forma del error', async () => {
  for (const e of RUNTIME_ERRORS) {
    resetRuntimeAuth({ log: (l) => logs.push(l) });
    Object.assign(spy, { fail: `${e} ${FAKE_TOKEN}`, reply: null, toolCalls: null });
    const c = await talk(ana, 'Hola, ¿qué tal van los backups?');
    const last = c.messages.at(-1);
    assert.equal(last.is_error, true, e);
    assert.equal(last.kind, 'auth_expired', e);
    assert.equal(last.meta.scope, 'runtime');
    assert.equal(last.meta.title, 'La sesión de Claude ha caducado');
    assert.equal(last.meta.action.label, 'Volver a conectar con Claude');
    assert.equal(last.meta.retry.label, 'Reintentar');
    assert.doesNotMatch(last.body, /No he podido responder|OAuth|Failed to authenticate/);
    assert.ok(!JSON.stringify(c).includes(FAKE_TOKEN), 'la respuesta no lleva el texto (ni un posible token) del error');
    assert.equal(runtimeAuth().status, 'expired');
  }
  for (const l of logs) assert.ok(!l.includes(FAKE_TOKEN));
  // El estado de la sesión: cualquiera lo ve; solo el administrador puede arreglarlo.
  const st = (await ana.call('GET', '/api/system/claude-auth')).data;
  assert.deepEqual([st.status, st.paused, st.can_fix], ['expired', true, false]);
  assert.equal((await root.call('GET', '/api/system/claude-auth')).data.can_fix, true);
  assert.equal((await root.call('GET', '/api/chat/info')).data.login_needed, true, 'el chat lo avisa también arriba');
});

test('chat: tras volver a conectar, «Reintentar» responde a la misma pregunta sin repetirla', async () => {
  resetRuntimeAuth({ log: (l) => logs.push(l) });
  Object.assign(spy, { fail: EXACT, reply: null, toolCalls: null });
  const c = await talk(ana, '¿Cómo va el servidor de ficheros?');
  assert.equal(c.messages.at(-1).kind, 'auth_expired');
  // Volver a conectar (la persona entra en Claude); el reintento automático pide responder otra vez.
  Object.assign(spy, { fail: null, reply: 'El servidor de ficheros va bien.' });
  const r = await ana.call('POST', `/api/chat/${c.id}/retry`);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const d = await idle(ana, c.id);
  assert.deepEqual(d.messages.map((m) => [m.role, !!m.is_error]), [['user', false], ['assistant', false]]);
  assert.equal(d.messages[1].body, 'El servidor de ficheros va bien.');
  assert.equal(runtimeAuth().status, 'ok', 'al responder, la sesión vuelve a estar bien');
  assert.equal((await ana.call('POST', `/api/chat/${c.id}/retry`)).status, 409, 'si ya tiene respuesta no se reintenta');
});

test('chat: si caduca la conexión de un conector, la respuesta sigue y trae «Volver a conectar <conector>»', async () => {
  resetRuntimeAuth({ log: (l) => logs.push(l) });
  Object.assign(spy, {
    fail: null, reply: 'No he podido leer Gestión, pero con lo demás te cuento: todo en orden.',
    toolCalls: [{ name: 'mcp__gestion__buscar', connector_id: 'gestion-x', connector_name: 'Gestión BandIT', tool: 'buscar_tickets', write: false, arguments: '{}', status: 'error', auth_failed: true, preview: `HTTP 401 Unauthorized ${FAKE_TOKEN}` }],
  });
  const c = await talk(ana, '¿Qué tickets tengo abiertos?');
  const last = c.messages.at(-1);
  assert.equal(last.is_error, false, 'la respuesta no falla entera');
  assert.match(last.body, /todo en orden/);
  assert.equal(last.kind, 'auth_expired');
  assert.equal(last.meta.scope, 'connector');
  assert.equal(last.meta.connectors[0].title, 'La conexión con Gestión BandIT ha caducado');
  assert.equal(last.meta.connectors[0].action.label, 'Volver a conectar Gestión BandIT');
  assert.match(last.meta.connectors[0].action.href, /^#\/(integraciones|credenciales\/entrar)\//);
  assert.equal(runtimeAuth().status, 'ok', 'la sesión de Claude no se da por caducada por un conector');
  assert.ok(!aiPaused());
  assert.ok(!JSON.stringify(last).includes(FAKE_TOKEN));
  assert.equal(logs.filter((l) => l.includes('auth_expired:connector')).length, 1);
  for (const l of logs) assert.ok(!l.includes(FAKE_TOKEN));
});
