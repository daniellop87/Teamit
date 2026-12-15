import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { contextUsage, mockRuntime } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { TOO_LONG_MESSAGE } from '../src/chat.js';
import { KEEP_RECENT, needsCompaction } from '../src/chat_context.js';
import { syncNative } from '../src/mcp/registry.js';
import { nativeMcp, nativePromptLines, PROMPT_TOOLS_CHARS } from '../src/mcp/native.js';
import { isTooLong, pickConnectors, toolBudget, toolSearchEnv } from '../src/toolbudget.js';

// Contexto del chat: herramientas que no caben, resumen automático, medidor y órdenes (/compact, /clear, /context, /model, /cost).

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const TOO_LONG = 'Prompt is too long · the request is ~349743 tokens (limit 200000) but this conversation is only ~35640 tokens — the rest is system prompt, tool definitions, and attachment content.';
let db, base, server, ana, ben;

// Runtime de pruebas: graba cada llamada; `script` decide qué devuelve cada llamada del chat.
const spy = { chat: [], compact: [], script: null, compactReply: 'RESUMEN: se decidió migrar Intune de Agora; ticket #4521 abierto para Lucía.', native: false };
const runtime = async (prompt, agent, ctx) => {
  if (prompt.startsWith('[[COMPACT]]')) { spy.compact.push({ prompt, ctx }); return spy.compactReply; }
  if (prompt.startsWith('[[CHAT]]')) {
    const n = spy.chat.push({ prompt, ctx, mcp: ctx.mcp ? { servers: ctx.mcp.servers.map((s) => s.name), strict: ctx.mcp.strict, tools: ctx.mcp.allowedTools.length } : null });
    if (spy.script) return spy.script(n, prompt, ctx);
    return 'Respuesta de prueba.';
  }
  return mockRuntime(prompt, agent, ctx);
};
runtime.nativeMcp = () => spy.native;
const reset = (patch = {}) => Object.assign(spy, { chat: [], compact: [], script: null, native: false, ...patch });

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, runtime, settings: { runtime: 'mock' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  ana = await login('ana'); ben = await login('ben');
});
after(() => { server.worker?.shutdown(100); server.closeAllConnections(); server.close(); });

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
const idle = async (who, id) => {
  for (let i = 0; i < 300; i++) {
    const { data } = await who.call('GET', `/api/chat/${id}`);
    if (data.conversation.status === 'idle') return data;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('el IT Manager no terminó de responder');
};
const newConv = async (who) => (await who.call('POST', '/api/chat', {})).data.conversation.id;
const say = async (who, id, text) => {
  const sent = await who.call('POST', `/api/chat/${id}/messages`, { body: text });
  assert.equal(sent.status, 202, JSON.stringify(sent.data));
  return idle(who, id);
};

/* ---------- Herramientas que no caben ---------- */

// Un catálogo como el de verdad: el Diseñador de Migración con ~400 herramientas grandes, Gestión, Holded, CMDB…
function hugeCatalog() {
  const big = 'Descripción larga de la herramienta con muchos parámetros y ejemplos. '.repeat(12);
  const tools = (prefixes, n) => Array.from({ length: n }, (_, i) => ({ name: `${prefixes[i % prefixes.length]}_${i}`, description: big, input_schema: { type: 'object', properties: { proyecto: { type: 'string' } } } }));
  const est = (ts) => ts.reduce((n, t) => n + Math.ceil((t.name.length + t.description.length + 60) / 3.5), 0);
  const mk = (id, name, description, ts) => ({ id, name, slug: id, description, tools: ts, est_tokens: est(ts) });
  return [
    mk('disenador', 'Diseñador de Migración IT', 'Diseños de migración de clientes', tools(['intune_leer_proyecto', 'correo_set_buzones', 'redes_set_vlans', 'tenants_set_plan', 'backup_set_plan'], 400)),
    mk('gestion', 'Gestión BandIT', 'Incidencias, proyectos y tareas', tools(['crear_ticket', 'ver_ticket', 'listar_proyectos'], 60)),
    mk('holded', 'Holded', 'Facturación', tools(['holded_list_documents', 'holded_get_contact'], 40)),
    mk('cmdb', 'Bandit CMDB', 'Inventario de clientes', tools(['search_cis', 'get_ci'], 60)),
    mk('ninja', 'NinjaOne', 'Dispositivos', tools(['ninja_list_devices'], 30)),
    mk('learning', 'Bandit Learning', 'Formación', tools(['learn_formaciones'], 90)),
  ];
}

test('un catálogo enorme no da un conjunto de herramientas por encima del presupuesto: solo lo que encaja con el mensaje y Gestión', () => {
  const servers = hugeCatalog();
  const total = servers.reduce((n, s) => n + s.est_tokens, 0);
  assert.ok(total > 4 * toolBudget({}), `el catálogo de prueba es enorme (${total} tokens)`);
  const only = pickConnectors(db, servers, { text: 'revisa el diseño de intune de agora', budget: toolBudget({}) });
  assert.ok(only.has('gestion'), 'Gestión siempre entra');
  assert.ok(only.has('disenador'), 'el sistema del que se habla («intune») entra');
  assert.ok(!only.has('holded') && !only.has('learning'), 'lo que no tiene nada que ver, no');
  // Con un mensaje que nombra varios sistemas, se llena hasta el presupuesto y no más (salvo el primero, que siempre entra).
  const small = pickConnectors(db, servers, { text: 'mira la CMDB, NinjaOne y Holded', budget: 8000 });
  const used = servers.filter((s) => small.has(s.id) && s.id !== 'gestion').reduce((n, s) => n + s.est_tokens, 0);
  assert.ok(small.has('gestion'));
  assert.ok(used <= 8000 + Math.max(...servers.filter((s) => small.has(s.id)).map((s) => s.est_tokens)), 'no se pasa del presupuesto');
  // La conversación anterior también cuenta: «¿y lo de antes?» sigue con el sistema del que se hablaba.
  const follow = pickConnectors(db, servers, { text: '¿y lo de antes?', history: [{ body: 'revisa la CMDB del cliente' }], budget: toolBudget({}) });
  assert.ok(follow.has('cmdb'));
});

test('la lista de herramientas del prompt tiene un tope: lo que encaja primero, del resto solo el sistema y cómo buscarlas', () => {
  const servers = hugeCatalog().map((s) => ({ ...s, account: false, tools: s.tools.map((t) => ({ name: t.name, full: `mcp__${s.slug}__${t.name}`, description: t.description.slice(0, 200), write: false })) }));
  const lines = nativePromptLines({ servers, writes: false }, { first: ['gestion', 'disenador'] });
  const chars = lines.join('\n').length;
  assert.ok(chars < PROMPT_TOOLS_CHARS + 4000, `cabe en el prompt (${chars} caracteres)`);
  assert.ok(lines.some((l) => l.includes('mcp__gestion__crear_ticket_0')), 'lo primero va con detalle');
  assert.ok(lines.some((l) => /Holded.*herramientas, nombres mcp__holded__…; búscalas/.test(l)), 'del resto, el sistema y cómo encontrar sus herramientas');
  assert.ok(lines.some((l) => l.includes('ToolSearch')));
});

test('Claude Code difiere las definiciones de los conectores: el chat lleva ToolSearch y la búsqueda de herramientas encendida', async () => {
  assert.deepEqual(toolSearchEnv({}), { ENABLE_TOOL_SEARCH: 'true' });
  assert.deepEqual(toolSearchEnv({ ANTHROPIC_BASE_URL: 'https://proxy.example' }), {}, 'con un proxy propio decide Claude Code');
  assert.deepEqual(toolSearchEnv({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }), { ENABLE_TOOL_SEARCH: 'true' }, 'la API de Anthropic no es un proxy');
  assert.deepEqual(toolSearchEnv({ TEAMIT_TOOL_SEARCH: 'auto:5' }), { ENABLE_TOOL_SEARCH: 'auto:5' });
  assert.ok(isTooLong(new Error(TOO_LONG)) && !isTooLong(new Error('fallo de red')));
  // La salida de Claude Code dice cuánto ocupó la última petición y la ventana del modelo.
  const out = [
    { type: 'system', subtype: 'init', model: 'claude-opus', tools: ['ToolSearch', 'mcp__a__x', 'mcp__a__y'] },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hola' }], usage: { input_tokens: 10, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 2_000, output_tokens: 5 } } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'adiós' }], usage: { input_tokens: 40, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 3_950, output_tokens: 5 } } },
    { type: 'result', is_error: false, result: 'adiós', modelUsage: { 'claude-opus': { contextWindow: 200_000 } } },
  ].map((l) => JSON.stringify(l)).join('\n');
  assert.deepEqual(contextUsage(out), { tokens: 83_990, input_tokens: 40, cache_read: 80_000, cache_write: 3_950, window: 200_000, model: 'claude-opus', tools: 3, mcp_tools: 2 });
  assert.equal(contextUsage('texto'), null);
});

/* ---------- Resumen automático ---------- */

test('el resumen automático salta al 70 % de la ventana, deja los mensajes recientes tal cual y el siguiente prompt lleva el resumen', async () => {
  reset();
  let tokens = 10_000;
  spy.script = (n) => ({ text: `Respuesta ${n}.`, context: { tokens, window: 200_000, model: 'claude-test' } });
  const id = await newConv(ana);
  for (let i = 1; i <= 3; i++) await say(ana, id, `mensaje ${i} sobre el ticket #4521`);
  assert.equal(spy.compact.length, 0, 'por debajo del umbral no se resume');
  tokens = 150_000; // 75 %: la próxima vez hay que resumir
  await say(ana, id, 'mensaje 4');
  assert.equal(spy.compact.length, 0, 'aún hay pocos mensajes (los últimos siempre van tal cual)');
  const d = await say(ana, id, 'mensaje 5, sigue con lo de Lucía');
  assert.equal(spy.compact.length, 1, 'pasado el 70 % se resume antes de responder');
  assert.match(spy.compact[0].prompt, /mensaje 1 sobre el ticket #4521/, 'se resume lo antiguo');
  assert.equal(spy.compact[0].ctx.model, 'haiku', 'con un modelo barato…');
  assert.ok(spy.compact[0].ctx.maxBudgetUsd <= 0.1, '…y con tope de gasto');
  const last = spy.chat.at(-1).prompt;
  assert.match(last, /Resumen de la parte anterior de esta conversación/);
  assert.ok(last.includes(spy.compactReply), 'el resumen va en el prompt');
  assert.ok(!last.includes('Persona: mensaje 1 sobre el ticket'), 'lo resumido no va tal cual');
  assert.ok(last.includes('Persona: mensaje 4'), `los últimos ${KEEP_RECENT} mensajes van tal cual`);
  // Los mensajes originales no se pierden y la conversación enseña dónde se resumió.
  assert.equal(d.messages.length, 10);
  assert.equal(d.markers.length, 1);
  assert.equal(d.markers[0].kind, 'compact');
  assert.equal(d.markers[0].detail.reason, 'contexto');
  assert.equal(d.markers[0].detail.auto, true);
  assert.equal(d.conversation.summarized, true);
  assert.equal(d.conversation.summary, undefined, 'el resumen en bruto no sale en la conversación');
});

test('una conversación larga se resume en vez de cortarse sin avisar', () => {
  const msgs = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', body: `m${i}`, created_at: i }));
  assert.equal(needsCompaction({ context: '{}' }, msgs), 'largo');
  assert.equal(needsCompaction({ context: '{}' }, msgs.slice(0, KEEP_RECENT)), null, 'con pocos mensajes, nada que resumir');
});

/* ---------- Medidor de contexto ---------- */

test('el medidor de contexto sale del uso real de la llamada, con su desglose, y avisa desde el 80 %', async () => {
  reset();
  spy.script = () => ({ text: 'Hecho.', context: { tokens: 84_000, window: 200_000, model: 'claude-test', tools: 12, mcp_tools: 10 } });
  const id = await newConv(ana);
  const d = await say(ana, id, 'hola');
  assert.equal(d.context.percent, 42, 'Contexto: 42 %');
  assert.equal(d.context.tokens, 84_000);
  assert.equal(d.context.window, 200_000);
  assert.equal(d.context.estimated, false, 'son tokens reales, no una estimación');
  assert.equal(d.context.warn, false);
  const b = d.context.breakdown;
  assert.ok(b.system > 0 && b.conversation > 0 && b.tools > 0);
  assert.equal(b.system + b.conversation + b.tools, 84_000, 'el desglose suma el total');
  spy.script = () => ({ text: 'Hecho.', context: { tokens: 170_000, window: 200_000 } });
  const w = await say(ana, id, 'otra');
  assert.equal(w.context.percent, 85);
  assert.equal(w.context.warn, true, 'a partir del 80 %, en ámbar');
  // /context y /cost
  const r = await ana.call('GET', `/api/chat/${id}/context`);
  assert.equal(r.status, 200);
  assert.equal(r.data.context.percent, 85);
  assert.equal(r.data.cost.calls, 2);
});

/* ---------- Órdenes /compact, /clear, /model ---------- */

test('/compact resume ya (con un foco), /clear empieza un contexto nuevo y /model elige el modelo; nada se borra', async () => {
  reset();
  const id = await newConv(ana);
  for (const t of ['primero: Intune de Agora', 'segundo: el ticket #77', 'tercero']) await say(ana, id, t);
  const c = await ana.call('POST', `/api/chat/${id}/compact`, { instructions: 'céntrate en Intune' });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.equal(c.data.compacted, true);
  assert.equal(c.data.folded, 4, 'todo menos el último intercambio');
  assert.match(spy.compact[0].prompt, /se centre en: céntrate en Intune/);
  assert.equal(c.data.markers.at(-1).kind, 'compact');
  assert.equal(c.data.markers.at(-1).detail.auto, false);
  await say(ana, id, 'cuarto');
  assert.ok(spy.chat.at(-1).prompt.includes(spy.compactReply));
  assert.ok(!spy.chat.at(-1).prompt.includes('Persona: primero: Intune de Agora'));

  const m = await ana.call('PUT', `/api/chat/${id}/model`, { model: 'sonnet' });
  assert.deepEqual(m.data, { model: 'sonnet' });
  assert.equal((await ana.call('PUT', `/api/chat/${id}/model`, { model: 'gpt-4' })).status, 400);
  await say(ana, id, 'quinto');
  assert.equal(spy.chat.at(-1).ctx.model, 'sonnet', 'la conversación usa el modelo elegido');

  const cl = await ana.call('POST', `/api/chat/${id}/clear`);
  assert.equal(cl.status, 200);
  assert.equal(cl.data.markers.at(-1).kind, 'clear');
  assert.equal(cl.data.messages.length, 10, 'lo anterior se sigue viendo');
  await say(ana, id, 'sexto, empezamos de cero');
  const p = spy.chat.at(-1).prompt;
  assert.match(p, /\(conversación nueva\)/);
  assert.ok(!p.includes(spy.compactReply) && !p.includes('quinto'), 'el IT Manager no ve nada de antes del /clear');
  // Nada que resumir justo después de /clear.
  const again = await ana.call('POST', `/api/chat/${id}/compact`, {});
  assert.equal(again.data.compacted, false);
});

test('nadie puede resumir, limpiar, cambiar el modelo ni ver el contexto de la conversación de otra persona', async () => {
  reset();
  const id = await newConv(ana);
  await say(ana, id, 'privado');
  for (const [method, path, body] of [['POST', 'compact', {}], ['POST', 'clear', undefined], ['GET', 'context', undefined], ['PUT', 'model', { model: 'opus' }]]) {
    const r = await ben.call(method, `/api/chat/${id}/${path}`, body);
    assert.equal(r.status, 404, `${method} ${path}`);
  }
  const d = await idle(ana, id);
  assert.equal(d.markers.length, 0);
  assert.equal(d.conversation.model, null);
});

/* ---------- «Prompt is too long» ---------- */

test('si no cabe, se resume, se dejan solo los conectores necesarios y se reintenta una vez sin enseñar el error', async () => {
  // Conectores de la cuenta de Claude Code: el Diseñador con 400 herramientas, Gestión y Holded.
  const many = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}_${i}`);
  syncNative(db, { servers: [
    { name: 'claude_ai_Disenador', title: 'Diseñador de Migración IT', status: 'connected', tools: [...many('intune_leer_proyecto', 200), ...many('correo_set_buzones', 200)] },
    // Gestión: sus escrituras nunca llegan al agente (las confirma una persona); entra por sus lecturas.
    { name: 'claude_ai_Gestion', title: 'Gestión BandIT', status: 'connected', tools: [...many('crear_ticket', 40), 'listar_proyectos', 'ver_ticket'] },
    { name: 'claude_ai_Holded', title: 'Holded', status: 'connected', tools: many('holded_list_documents', 40) },
  ] }, 'test');
  db.prepare("UPDATE connectors SET enabled = 1 WHERE type = 'mcp'").run();
  db.prepare("UPDATE mcp_tools SET policy = 'allow', decided = 1").run();
  const full = await nativeMcp({ db, projectId: 'general', write: false });
  assert.equal(full.servers.length, 3);
  full.cleanup();

  reset({ native: true });
  spy.script = () => 'ok';
  const id = await newConv(ana);
  for (const t of ['hola', 'qué tal']) await say(ana, id, t);
  spy.chat = [];
  spy.script = (n) => { if (n === 1) throw new Error(TOO_LONG); return 'Aquí tienes el diseño de Intune.'; };
  const d = await say(ana, id, 'revisa el diseño de intune de agora');
  assert.equal(spy.chat.length, 2, 'se reintenta una vez');
  assert.deepEqual(spy.chat[0].mcp.servers.sort(), ['Diseñador de Migración IT', 'Gestión BandIT', 'Holded']);
  assert.deepEqual(spy.chat[1].mcp.servers.sort(), ['Diseñador de Migración IT', 'Gestión BandIT'], 'solo lo que hace falta, y Gestión');
  assert.ok(spy.compact.length >= 1, 'antes de reintentar se resume la conversación');
  assert.ok(spy.chat[1].prompt.includes(spy.compactReply));
  const answer = d.messages.at(-1);
  assert.equal(answer.body, 'Aquí tienes el diseño de Intune.');
  assert.equal(answer.is_error, false);
  assert.ok(!d.messages.some((m) => /Prompt is too long/.test(m.body)), 'el error en bruto no se ve nunca');
  assert.equal(d.markers.at(-1).detail.reason, 'demasiado_largo');
});

test('si aun así no cabe, la persona ve un mensaje claro en español con qué hacer', async () => {
  reset({ native: true });
  spy.script = () => { throw new Error(TOO_LONG); };
  const id = await newConv(ana);
  const d = await say(ana, id, 'revisa el diseño de intune de agora');
  assert.equal(spy.chat.length, 2, 'un solo reintento');
  const answer = d.messages.at(-1);
  assert.equal(answer.is_error, true);
  assert.equal(answer.body, TOO_LONG_MESSAGE);
  assert.match(answer.body, /\/compact/);
  assert.ok(!/Prompt is too long|tokens/.test(answer.body));
  db.prepare("DELETE FROM connectors WHERE type = 'mcp'").run();
});
