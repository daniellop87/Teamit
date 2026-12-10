// Chat en directo con el IT Manager: la respuesta llega a trozos, se puede parar y lo que se escribe mientras tanto
// espera en una cola. Se usa un Claude Code de mentira (helpers/fake-claude-stream.mjs): nunca se llama a Claude.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { claudeRuntime, claudeStreamReader, liveClaudeCount, mockRuntime } from '../src/runner.js';
import { MAX_QUEUE, recoverOrphanChats, streamVisible } from '../src/chat.js';
import { resetBilling } from '../src/billing.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const ENV_KEYS = ['TEAMIT_CLAUDE_BIN', 'TEAMIT_WORKDIR', 'TEAMIT_CLAUDE_DESKTOP_DIR', 'TEAMIT_CLAUDE_CODE_CONFIG', 'TEAMIT_MOCK_STREAM_MS'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let tmp, db, server, base, ana, ben, pidsDir;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  resetBilling();
  tmp = mkdtempSync(join(tmpdir(), 'teamit-live-'));
  const fake = join(tmp, 'fake-claude-stream.mjs');
  copyFileSync(join(import.meta.dirname, 'helpers', 'fake-claude-stream.mjs'), fake);
  mkdirSync(join(tmp, 'trabajo', '.teamit-review'), { recursive: true });
  mkdirSync(join(tmp, 'Claude'));
  process.env.TEAMIT_CLAUDE_BIN = fake;
  process.env.TEAMIT_WORKDIR = join(tmp, 'trabajo');
  process.env.TEAMIT_CLAUDE_DESKTOP_DIR = join(tmp, 'Claude');
  process.env.TEAMIT_CLAUDE_CODE_CONFIG = join(tmp, 'no-existe.json');
  pidsDir = join(tmp, 'trabajo', '.teamit-review', '.pids');

  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  for (const u of ['ana', 'ben']) await createUser(db, { username: u, password: PASS, role: 'member' });
  server = createApp({ db, runtime: claudeRuntime, settings: { runtime: 'claude' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  ana = await login('ana');
  ben = await login('ben');
});
after(async () => {
  server.worker?.shutdown(100); server.closeAllConnections(); server.close();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  resetBilling();
  // En Windows, un proceso recién cerrado con taskkill tarda un poco en soltar su carpeta de trabajo.
  for (let i = 0; i < 100 && liveClaudeCount() > 0; i++) await sleep(30);
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); } catch { /* carpeta temporal: no es parte de la prueba */ }
});

async function login(username) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  await call('POST', '/api/auth/login', { username, password: PASS });
  return { call };
}

const newConv = async () => (await ana.call('POST', '/api/chat', {})).data.conversation.id;
const say = (id, body) => ana.call('POST', `/api/chat/${id}/messages`, { body });
const get = async (id) => (await ana.call('GET', `/api/chat/${id}`)).data;
/** Espera a que la conversación esté libre y sin nada en cola. */
async function settled(id, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const d = await get(id);
    if (d.conversation.status === 'idle' && (!d.queue.length || d.queue_paused)) return d;
    await sleep(25);
  }
  throw new Error('la conversación no terminó');
}
/** Sigue /live como lo hacen las pantallas hasta que se cumpla `until`; devuelve todo lo que vio. */
async function follow(id, until, ms = 15_000) {
  const seen = [];
  let since = 0;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await ana.call('GET', `/api/chat/${id}/live?since=${since}&wait=5000`);
    assert.equal(r.status, 200);
    since = r.data.seq;
    seen.push(r.data);
    if (until(r.data, seen)) return seen;
  }
  throw new Error('no llegó lo esperado en directo');
}
const pids = () => (existsSync(join(pidsDir, 'pids.txt')) ? readFileSync(join(pidsDir, 'pids.txt'), 'utf8').trim().split('\n').map((l) => l.split(' ')) : []);
// Un proceso ya terminado que nadie ha recogido (zombi, en Linux) sigue respondiendo a kill(pid, 0): cuenta como cerrado.
const zombie = (pid) => { try { return /^\S+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
const alive = (pid) => { try { process.kill(Number(pid), 0); return !zombie(pid); } catch { return false; } };
async function gone(pid, ms = 20000) { // con toda la batería de pruebas a la vez, taskkill puede tardar
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await sleep(50); }
  return false;
}
const userBodies = (d) => d.messages.filter((m) => m.role === 'user').map((m) => m.body);

/* ---------- Lo que se enseña mientras se escribe ---------- */

test('streamVisible: nunca enseña los bloques de acciones, consultas ni memoria, y solo crece', () => {
  assert.equal(streamVisible('  Hola'), 'Hola');
  assert.equal(streamVisible('Hola\n\n```acciones\n[{"type":'), 'Hola\n\n');
  assert.equal(streamVisible('Hola\n\n```acciones\n[]\n```\nAdiós'), 'Hola\n\n\nAdiós');
  assert.equal(streamVisible('Hola\n``'), 'Hola\n', 'una línea que podría abrir un bloque espera');
  assert.equal(streamVisible('Hola\n```bash\nls\n```\nfin'), 'Hola\n```bash\nls\n```\nfin', 'el resto de bloques de código sí se ven');
  const full = 'Mira:\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```bash\nls -la\n```\nListo.\n```consultas\n[{"connector":"x","tool":"y"}]\n```';
  let prev = '';
  for (let i = 1; i <= full.length; i++) {
    const v = streamVisible(full.slice(0, i));
    assert.ok(v.startsWith(prev), `retrocede en ${i}: ${JSON.stringify(prev)} → ${JSON.stringify(v)}`);
    prev = v;
  }
  assert.ok(!prev.includes('consultas'));
});

test('claudeStreamReader: trozos en orden aunque las líneas lleguen partidas, y un mensaje nuevo empieza de cero', () => {
  const events = [];
  const feed = claudeStreamReader((e) => events.push(e), { index: new Map([['mcp__g__crear', { connector_id: 'c1', connector_name: 'Gestión', tool: 'crear', write: true }]]) });
  const lines = [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'a' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Ho' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'la' } } },
    { type: 'assistant', message: { id: 'a', content: [{ type: 'text', text: 'Hola' }, { type: 'tool_use', id: 't1', name: 'mcp__g__crear', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'assistant', message: { id: 'b', content: [{ type: 'text', text: 'Hecho' }] } },
  ].map((o) => JSON.stringify(o) + '\n').join('');
  for (let i = 0; i < lines.length; i += 7) feed(lines.slice(i, i + 7)); // trozos que cortan las líneas por la mitad
  assert.deepEqual(events.map((e) => e.type), ['reset', 'text', 'text', 'tool', 'tool_result', 'reset', 'text']);
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'HolaHecho', 'el mensaje entero que ya llegó a trozos no se repite');
  assert.equal(events[3].connector_name, 'Gestión');
  assert.equal(events[3].write, true);
});

/* ---------- En directo ---------- */

test('la respuesta llega a trozos, en orden, y lo guardado es exactamente lo que se vio', async () => {
  const id = await newConv();
  const sent = await say(id, 'Hola LENTO');
  assert.equal(sent.status, 202);
  assert.equal(sent.data.queued, null);
  const seen = await follow(id, (v) => v.status === 'idle');
  const texts = seen.filter((v) => v.status === 'thinking' && v.text).map((v) => v.text);
  assert.ok(texts.length >= 3, `llegó en varios trozos (${texts.length})`);
  // Antes de la herramienta escribió «Voy a mirar.»; la respuesta empieza de cero después y desde ahí solo crece, en orden.
  const answerTexts = texts.slice(texts.findIndex((t) => t.startsWith('Respuesta')));
  assert.ok(answerTexts.length >= 3 && answerTexts.every((t) => t.startsWith('Respuesta')));
  for (let i = 1; i < answerTexts.length; i++) assert.ok(answerTexts[i].startsWith(answerTexts[i - 1]), 'cada trozo sigue al anterior');
  assert.ok(seen.some((v) => /Consultando cmdb/.test(v.activity)), 'dice qué está haciendo en una línea');
  assert.ok(!texts.some((t) => t.includes('acciones')), 'el bloque de acciones no se ve nunca');
  assert.ok(!answerTexts.some((t) => t.includes('Voy a mirar.')), 'lo de antes de la herramienta no forma parte de la respuesta');
  const d = await get(id);
  const answer = d.messages.at(-1);
  assert.equal(answer.role, 'assistant');
  assert.equal(answer.interrupted, false);
  assert.equal(answer.body, 'Respuesta a «Hola LENTO»: todo **bien**.\n\n- uno\n- dos');
  assert.equal(answer.body, texts.at(-1).trim(), 'lo último que se vio en directo es lo que queda guardado');
  assert.equal(readFileSync(join(pidsDir, 'partial.txt'), 'utf8').trim().split('\n').at(-1), 'si', 'se pide a Claude Code la respuesta a trozos');
  assert.equal(d.live.text, '', 'al terminar no queda nada en directo');
});

test('«Parar» cierra el proceso y lo que arrancó, guarda lo escrito como interrumpido y la conversación sigue', async () => {
  const id = await newConv();
  await say(id, 'Mira esto CUELGATE');
  await follow(id, (v) => v.text.includes('con calma'));
  // El proceso hijo (como un conector) también está vivo.
  for (let i = 0; i < 100 && !pids().some((p) => p[0] === 'hijo'); i++) await sleep(30);
  const [claudePid] = pids().filter((p) => p[0] === 'claude').map((p) => p[1]).slice(-1);
  const [childPid] = pids().filter((p) => p[0] === 'hijo').map((p) => p[1]).slice(-1);
  assert.ok(alive(claudePid) && alive(childPid));

  assert.equal((await ana.call('POST', `/api/chat/${id}/stop`)).data.stopped, true);
  const d = await settled(id);
  const answer = d.messages.at(-1);
  assert.equal(answer.interrupted, true);
  assert.equal(answer.body, 'Empiezo a mirarlo con calma');
  assert.equal(answer.is_error, false);
  assert.equal(d.actions.length, 0, 'nada propuesto a medias');
  assert.ok(await gone(claudePid), 'Claude Code ya no está');
  assert.ok(await gone(childPid), 'ni lo que arrancó (en Windows, el árbol entero)');
  for (let i = 0; i < 100 && liveClaudeCount() > 0; i++) await sleep(30);
  assert.equal(liveClaudeCount(), 0);
  assert.equal((await ana.call('POST', `/api/chat/${id}/stop`)).data.stopped, false, 'parar dos veces no rompe nada');

  // Se puede seguir hablando, y el IT Manager sabe que la respuesta anterior se cortó.
  await say(id, 'Sigue');
  const after = await settled(id);
  assert.equal(after.messages.at(-1).body, 'Respuesta a «Sigue»: todo **bien**.\n\n- uno\n- dos');
});

test('si se para mientras cambia algo en un sistema, queda dicho y anotado', async () => {
  const id = await newConv();
  await say(id, 'Hazlo CAMBIO');
  await follow(id, (v) => /Haciendo un cambio|Consultando/.test(v.activity) && v.text.includes('Lo cambio'));
  await ana.call('POST', `/api/chat/${id}/stop`);
  const d = await settled(id);
  const answer = d.messages.at(-1);
  assert.equal(answer.interrupted, true);
  assert.match(answer.body, /^Lo cambio ahora\./);
  const call = d.tool_calls.find((t) => t.tool === 'crear_ticket');
  assert.ok(call, 'la herramienta que llegó a usar queda anotada');
  assert.equal(call.status, 'error');
  assert.match(call.error, /antes de terminar/);
  assert.equal(call.message_id, answer.id);
});

test('lo que se escribe mientras responde va a la cola (en orden), se envía solo y nunca hay dos respuestas a la vez', async () => {
  const id = await newConv();
  // Lo que se paró en las pruebas anteriores ya terminó de cerrarse (se cierra en segundo plano).
  for (let i = 0; i < 200 && liveClaudeCount() > 0; i++) await sleep(30);
  assert.equal(liveClaudeCount(), 0);
  let most = 0;
  const watch = setInterval(() => { most = Math.max(most, liveClaudeCount()); }, 5);
  try {
    // Dos ventanas a la vez (la barra flotante y la pantalla): solo una respuesta, la otra a la cola.
    const [a, b] = await Promise.all([say(id, 'Primero LENTO'), say(id, 'Segundo LENTO')]);
    assert.deepEqual([a.status, b.status], [202, 202]);
    assert.equal([a, b].filter((r) => r.data.queued).length, 1);
    const c = await say(id, 'Tercero');
    assert.equal(c.data.queued.body, 'Tercero');
    const d = await settled(id, 20_000);
    assert.deepEqual(userBodies(d).sort(), ['Primero LENTO', 'Segundo LENTO', 'Tercero'].sort());
    assert.equal(userBodies(d).at(-1), 'Tercero', 'la cola sale en orden');
    assert.deepEqual(d.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    assert.equal(d.queue.length, 0);
  } finally { clearInterval(watch); }
  assert.equal(most, 1, 'como mucho un Claude Code a la vez en la conversación');
});

test('la cola se edita y se vacía; «Enviar ahora» para la respuesta y envía ese mensaje antes que los demás', async () => {
  const id = await newConv();
  await say(id, 'Largo CUELGATE');
  await follow(id, (v) => v.text.includes('con calma'));
  const q1 = (await say(id, 'Uno')).data.queued;
  const q2 = (await say(id, 'Dos')).data.queued;
  const q3 = (await say(id, 'Tres')).data.queued;
  assert.equal((await ana.call('PATCH', `/api/chat/${id}/queue/${q1.id}`, { body: 'Uno corregido' })).status, 200);
  assert.equal((await ana.call('PATCH', `/api/chat/${id}/queue/${q1.id}`, { body: '  ' })).status, 400);
  assert.deepEqual((await ana.call('DELETE', `/api/chat/${id}/queue/${q2.id}`)).data.queue.map((q) => q.body), ['Uno corregido', 'Tres']);
  assert.equal((await ana.call('DELETE', `/api/chat/${id}/queue/${q2.id}`)).status, 404);
  assert.equal((await ben.call('DELETE', `/api/chat/${id}/queue/${q1.id}`)).status, 404, 'la cola es de quien tiene la conversación');

  const now = await ana.call('POST', `/api/chat/${id}/queue/${q3.id}/now`);
  assert.equal(now.status, 200);
  const d = await settled(id, 20_000);
  assert.deepEqual(userBodies(d), ['Largo CUELGATE', 'Tres', 'Uno corregido']);
  assert.equal(d.messages[1].interrupted, true, 'la respuesta en curso se paró');
  assert.equal(d.queue_paused, false);
});

test('«Parar» deja la cola en pausa; escribir otra cosa o reanudar la envía en orden', async () => {
  const id = await newConv();
  await say(id, 'Otra CUELGATE');
  await follow(id, (v) => v.text.includes('con calma'));
  await say(id, 'Pendiente');
  await ana.call('POST', `/api/chat/${id}/stop`);
  let d = await settled(id);
  assert.equal(d.queue_paused, true);
  assert.deepEqual(d.queue.map((q) => q.body), ['Pendiente']);
  assert.deepEqual(userBodies(d), ['Otra CUELGATE'], 'lo de la cola no se envía solo tras parar');

  const next = await say(id, 'Nuevo');
  assert.equal(next.data.queued.body, 'Nuevo', 'va detrás de lo que ya esperaba');
  d = await settled(id, 20_000);
  assert.deepEqual(userBodies(d), ['Otra CUELGATE', 'Pendiente', 'Nuevo']);

  // Reanudar a mano
  await say(id, 'Y otra CUELGATE');
  await follow(id, (v) => v.text.includes('con calma'));
  await say(id, 'Al final');
  await ana.call('POST', `/api/chat/${id}/stop`);
  await settled(id);
  assert.equal((await ana.call('POST', `/api/chat/${id}/resume`)).status, 200);
  d = await settled(id, 20_000);
  assert.equal(userBodies(d).at(-1), 'Al final');
  assert.equal(d.queue_paused, false);
});

test('la cola tiene un tope, y tras un reinicio queda en pausa', async () => {
  const id = await newConv();
  await say(id, 'Tope CUELGATE');
  await follow(id, (v) => v.text.includes('con calma'));
  for (let i = 0; i < MAX_QUEUE; i++) assert.equal((await say(id, `m${i}`)).status, 202);
  assert.equal((await say(id, 'uno más')).status, 429);
  await ana.call('POST', `/api/chat/${id}/stop`);
  await settled(id);
  db.prepare('UPDATE chat_conversations SET queue_paused = 0 WHERE id = ?').run(id);
  recoverOrphanChats(db);
  assert.equal((await get(id)).queue_paused, true);
  for (const q of (await get(id)).queue) await ana.call('DELETE', `/api/chat/${id}/queue/${q.id}`);
});

test('/live espera hasta que hay algo nuevo y no deja ver conversaciones ajenas', async () => {
  const id = await newConv();
  assert.equal((await ben.call('GET', `/api/chat/${id}/live`)).status, 404);
  assert.equal((await ben.call('POST', `/api/chat/${id}/stop`)).status, 404);
  const first = (await ana.call('GET', `/api/chat/${id}/live`)).data;
  const t0 = Date.now();
  const waited = ana.call('GET', `/api/chat/${id}/live?since=${first.seq}&wait=3000`);
  await sleep(150);
  await say(id, 'Hola');
  const r = await waited;
  assert.ok(Date.now() - t0 < 2500, 'vuelve en cuanto cambia algo');
  assert.ok(r.data.seq > first.seq);
  await settled(id);
  const t1 = Date.now();
  const idle = (await ana.call('GET', `/api/chat/${id}/live?since=${(await get(id)).live.seq}&wait=300`)).data;
  assert.ok(Date.now() - t1 >= 250, 'sin cambios espera lo pedido');
  assert.equal(idle.status, 'idle');
});

test('modo demostración: la respuesta de ejemplo también llega a trozos y se puede parar', async () => {
  process.env.TEAMIT_MOCK_STREAM_MS = '40';
  const demo = createApp({ db, runtime: mockRuntime, settings: { runtime: 'mock' }, insecureNoAuth: true });
  await new Promise((r) => demo.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${demo.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return res.json();
  };
  try {
    const id = (await call('POST', '/api/chat', {})).conversation.id;
    await call('POST', `/api/chat/${id}/messages`, { body: 'quiero planificar un proyecto' });
    let v = { seq: 0, text: '' };
    for (let i = 0; i < 50 && v.text.length < 30; i++) v = await call('GET', `/api/chat/${id}/live?since=${v.seq}&wait=2000`);
    assert.ok(v.text.length >= 30 && v.status === 'thinking');
    await call('POST', `/api/chat/${id}/stop`);
    let d;
    for (let i = 0; i < 100; i++) { d = await call('GET', `/api/chat/${id}`); if (d.conversation.status === 'idle') break; await sleep(20); }
    assert.equal(d.messages.at(-1).interrupted, true);
    assert.ok(d.messages.at(-1).body.length >= 30);
    assert.equal(d.actions.length, 0, 'el plan de ejemplo no se propone si se paró antes');
  } finally {
    delete process.env.TEAMIT_MOCK_STREAM_MS;
    demo.worker?.shutdown(100); demo.closeAllConnections(); demo.close();
  }
});

test('fuera de Windows, «Parar» busca con ps los hijos y nietos de Claude Code', async () => {
  const { descendants } = await import('../src/runner.js');
  const ps = () => ({ status: 0, stdout: '  10     1\n  20    10\n  30    20\n  40    10\n  50     1\n' });
  assert.deepEqual(descendants(10, { run: ps }).sort(), [20, 30, 40]);
  assert.deepEqual(descendants(10, { run: () => ({ status: 1, stdout: '' }) }), []);
});
