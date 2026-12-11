// «Cerebro»: la API (solo administradores), las instrucciones de los agentes, las habilidades, «Mejorar con Claude» y el
// servidor MCP para Claude (/mcp/cerebro).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam, PREAMBLE } from '../src/seed.js';
import { mockRuntime, runTicket } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { defaultText } from '../src/prompts.js';
import { handleCerebroMcp } from '../src/cerebro_mcp.js';
import { improveText } from '../src/cerebro.js';
import { SKILL_MAX_BODY, withSkillDocs } from '../src/skill_docs.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
let db, server, base, root, ana;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  ensureReviewTeam(db);
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  server = createApp({ db, runtime: mockRuntime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root');
  ana = await login('ana');
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });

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

const cerebroEvents = () => db.prepare("SELECT actor, type, entity_id, detail FROM events WHERE type LIKE 'cerebro\\_%' ESCAPE '\\' ORDER BY rowid").all();

async function mcp(token, body, { headers = {} } = {}) {
  const res = await fetch(`${base}/mcp/cerebro`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}
const call = (token, name, args, id = 9) => mcp(token, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('solo administradores: un miembro recibe 403 en todo Cerebro', async () => {
  for (const [m, p, b] of [['GET', '/api/cerebro'], ['GET', '/api/cerebro/prompts/chat.estilo'], ['PUT', '/api/cerebro/prompts/chat.estilo', { text: 'x' }],
    ['POST', '/api/cerebro/skills', { title: 'x', body: 'y' }], ['POST', '/api/cerebro/mcp/token'], ['POST', '/api/cerebro/improve', { kind: 'prompt', id: 'chat.estilo', text: 'x' }]]) {
    const r = await ana.call(m, p, b);
    assert.equal(r.status, 403, `${m} ${p}`);
  }
  const r = await root.call('GET', '/api/cerebro');
  assert.equal(r.status, 200);
  assert.ok(r.data.prompts.length >= 60 && r.data.agents.length >= 10);
});

test('API: guardar, validar, bloqueados y restaurar (con auditoría)', async () => {
  const id = 'chat.estilo';
  const orig = defaultText(id);
  const bad = await root.call('PUT', '/api/cerebro/prompts/watch.review.intro', { text: 'sin variable', note: 'x' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /persona/);
  const locked = await root.call('PUT', '/api/cerebro/prompts/tickets.credenciales', { text: 'otra cosa', note: 'x' });
  assert.equal(locked.status, 403);
  assert.match(locked.data.error, /bloqueado/);
  const lockedRestore = await root.call('POST', '/api/cerebro/prompts/chat.acciones/restore', {});
  assert.equal(lockedRestore.status, 403);

  const ok = await root.call('PUT', `/api/cerebro/prompts/${id}`, { text: `${orig}\nSé muy breve.`, note: 'prueba' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.customized, true);
  const test1 = await root.call('POST', `/api/cerebro/prompts/${id}/test`, {});
  assert.ok(test1.data.rendered.endsWith('Sé muy breve.'));
  const back = await root.call('POST', `/api/cerebro/prompts/${id}/restore`, {});
  assert.equal(back.data.customized, false);
  assert.equal(back.data.active, orig);
  const ev = cerebroEvents().filter((e) => e.entity_id === id);
  assert.deepEqual(ev.map((e) => [e.actor, e.type]), [['user:root', 'cerebro_prompt_saved'], ['user:root', 'cerebro_prompt_restored']]);
});

test('instrucciones de un agente: se editan sin tocar el preámbulo, con historia, y se restauran', async () => {
  const before = db.prepare("SELECT system_prompt FROM agents WHERE id = 'sysadmin'").get().system_prompt;
  const d0 = (await root.call('GET', '/api/cerebro/agents/sysadmin')).data;
  assert.equal(d0.editable, true);
  assert.ok(d0.instructions.startsWith('Tu rol: '));
  const bad = await root.call('PUT', '/api/cerebro/agents/sysadmin', { text: `${PREAMBLE}\nhola`, note: 'x' });
  assert.equal(bad.status, 400);
  const r = await root.call('PUT', '/api/cerebro/agents/sysadmin', { text: 'Tu rol: Sysadmin. Prioriza Windows Server y documenta cada cambio.', note: 'más concreto' });
  assert.equal(r.status, 200);
  const sp = db.prepare("SELECT system_prompt FROM agents WHERE id = 'sysadmin'").get().system_prompt;
  assert.equal(sp, `${PREAMBLE}\n\nTu rol: Sysadmin. Prioriza Windows Server y documenta cada cambio.`);
  assert.equal(r.data.history.length, 2); // la original y la nueva
  const back = await root.call('POST', '/api/cerebro/agents/sysadmin/restore', {});
  assert.equal(back.status, 200);
  assert.equal(db.prepare("SELECT system_prompt FROM agents WHERE id = 'sysadmin'").get().system_prompt, before);
  const ev = cerebroEvents().filter((e) => e.entity_id === 'sysadmin').map((e) => e.type);
  assert.deepEqual(ev, ['cerebro_agent_saved', 'cerebro_agent_saved']);
});

test('habilidades: crear, asignar (máximo 30), índice bajo demanda o completas «siempre», versiones y quitar', async () => {
  const big = await root.call('POST', '/api/cerebro/skills', { title: 'Grande', body: 'x'.repeat(SKILL_MAX_BODY + 1) });
  assert.equal(big.status, 400);
  const s = (await root.call('POST', '/api/cerebro/skills', { title: 'Copias Veeam', when_to_use: 'Cuando el ticket hable de copias', body: '1. Mira el último job.\n2. Revisa el repositorio.' })).data;
  assert.ok(s.id);
  const att = await root.call('POST', '/api/cerebro/agents/backups-monitor/skills', { skill_id: s.id });
  assert.equal(att.status, 200);
  assert.equal(att.data.skills.length, 1);

  assert.equal(att.data.skills[0].mode, 'demanda');
  // Bajo demanda: con herramientas, solo una línea del índice (el cuerpo lo lee con leer_habilidad); sin herramientas, nada.
  const agent = db.prepare("SELECT * FROM agents WHERE id = 'backups-monitor'").get();
  const idx = withSkillDocs(db, agent, { tools: true });
  assert.ok(idx.system_prompt.startsWith(agent.system_prompt));
  assert.ok(idx.system_prompt.includes('- Copias Veeam: Cuando el ticket hable de copias'));
  assert.ok(idx.system_prompt.includes('mcp__teamit_habilidades__leer_habilidad'));
  assert.ok(!idx.system_prompt.includes('Revisa el repositorio'), 'el cuerpo no va en las instrucciones');
  assert.equal(withSkillDocs(db, agent).system_prompt, agent.system_prompt, 'sin herramientas, las «bajo demanda» no llegan');
  assert.equal(withSkillDocs(db, db.prepare("SELECT * FROM agents WHERE id = 'redes'").get()).system_prompt, db.prepare("SELECT system_prompt FROM agents WHERE id = 'redes'").get().system_prompt);
  // «Siempre»: completa, también donde no hay herramientas (el runtime de pruebas no tiene conectores nativos).
  const mode = await root.call('PUT', `/api/cerebro/agents/backups-monitor/skills/${s.id}`, { mode: 'siempre' });
  assert.equal(mode.data.skills[0].mode, 'siempre');
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES ('t-sk', 'Revisar copias', 'job fallido', 'todo', 'medium', 'backups-monitor', 'general', 1, 1)").run();
  let seen = '';
  await runTicket(db, async (prompt, a) => { seen = a.system_prompt; return 'Hecho.'; }, 't-sk');
  assert.ok(seen.includes('## Copias Veeam') && seen.includes('Cuándo usarla: Cuando el ticket hable de copias'), 'la habilidad «siempre» va completa');
  await root.call('PUT', `/api/cerebro/agents/backups-monitor/skills/${s.id}`, { mode: 'demanda' });

  for (let i = 0; i < 29; i++) {
    const x = (await root.call('POST', '/api/cerebro/skills', { title: `Hab ${i}`, body: 'b' })).data;
    assert.equal((await root.call('POST', '/api/cerebro/agents/backups-monitor/skills', { skill_id: x.id })).status, 200);
  }
  const extra = (await root.call('POST', '/api/cerebro/skills', { title: 'La 31', body: 'b' })).data;
  const over = await root.call('POST', '/api/cerebro/agents/backups-monitor/skills', { skill_id: extra.id });
  assert.equal(over.status, 409);
  assert.equal((await root.call('POST', '/api/cerebro/skills', { title: 'Larga', body: 'x'.repeat(19_999) })).status, 201, 'hasta 20.000 caracteres');

  const ed = await root.call('PUT', `/api/cerebro/skills/${s.id}`, { body: 'Otra guía', note: 'simplificada' });
  assert.equal(ed.data.body, 'Otra guía');
  const first = ed.data.history.find((v) => v.note === 'Creada');
  const rs = await root.call('POST', `/api/cerebro/skills/${s.id}/restore`, { version_id: first.id });
  assert.ok(rs.data.body.startsWith('1. Mira el último job.'));
  const del = await root.call('DELETE', `/api/cerebro/agents/backups-monitor/skills/${s.id}`);
  assert.equal(del.data.skills.length, 29);
  const types = new Set(cerebroEvents().map((e) => e.type));
  for (const t of ['cerebro_skill_created', 'cerebro_skill_attached', 'cerebro_skill_saved', 'cerebro_skill_detached']) assert.ok(types.has(t), t);
});

test('«Mejorar con Claude»: sonnet con tope de 0,20 USD (ajustable), devuelve una propuesta y NUNCA la guarda', async () => {
  const calls = [];
  const runtime = async (text, agent, opts) => {
    calls.push(opts);
    return { text: '```propuesta\n{"texto": "Eres el IT Manager para {{persona}}. Revisa sin que te pregunten.", "explicacion": "Más corto."}\n```', cost_usd: 0.001 };
  };
  const before = db.prepare('SELECT COUNT(*) AS n FROM prompt_versions').get().n;
  const r = await improveText(db, runtime, { kind: 'prompt', id: 'watch.review.intro', text: defaultText('watch.review.intro'), goal: 'más corto' }, { env: {} });
  assert.equal(r.saved, false);
  assert.match(r.proposal, /\{\{persona\}\}/);
  assert.deepEqual(r.problems, []);
  assert.match(calls[0].model, /sonnet/);
  assert.ok(calls[0].maxBudgetUsd <= 0.2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_versions').get().n, before);
  // Si la propuesta pierde una variable, se avisa.
  const lose = async () => ({ text: '```propuesta\n{"texto": "Sin variable", "explicacion": "x"}\n```' });
  const r2 = await improveText(db, lose, { kind: 'prompt', id: 'watch.review.intro', text: defaultText('watch.review.intro') }, { env: {} });
  assert.match(r2.problems[0], /persona/);
  await assert.rejects(improveText(db, runtime, { kind: 'prompt', id: 'tickets.credenciales', text: 'x' }, { env: {} }), (e) => e.status === 403);
});

test('MCP: sin código, con código malo o desde fuera de este equipo, se rechaza', async () => {
  assert.equal((await mcp(null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 401);
  assert.equal((await mcp('tmc_codigo-que-no-existe-0000000000', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 401);
  const t = (await root.call('POST', '/api/cerebro/mcp/token')).data.token;
  assert.equal((await mcp(t, { jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: 'https://evil.example' } })).status, 403);
  // Una petición que llega de otra máquina (se simula la dirección remota).
  let status = 0;
  const res = { writeHead: (s) => { status = s; }, end: () => {} };
  const req = { socket: { remoteAddress: '192.168.1.20' }, headers: { authorization: `Bearer ${t}` }, method: 'POST' };
  await handleCerebroMcp(db, req, res, new URL('http://x/mcp/cerebro'));
  assert.equal(status, 403);
  // Si el dueño deja de ser administrador, el código deja de valer.
  db.prepare("UPDATE users SET role = 'member' WHERE username = 'root'").run();
  assert.equal((await mcp(t, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  db.prepare("UPDATE users SET role = 'admin' WHERE username = 'root'").run();
  // Al regenerar, el anterior deja de valer.
  const t2 = (await root.call('POST', '/api/cerebro/mcp/token')).data.token;
  assert.equal((await mcp(t, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await mcp(t2, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  // El código nunca queda en la auditoría.
  const all = JSON.stringify(db.prepare('SELECT * FROM events').all());
  assert.ok(!all.includes(t) && !all.includes(t2));
  const st = (await root.call('GET', '/api/cerebro/mcp')).data;
  assert.equal(st.active, true);
  assert.ok(!('token' in st));
  assert.match(st.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/cerebro$/);
});

test('MCP: initialize, lista de herramientas y una edición de ida y vuelta (versionada, auditada, deshacible)', async () => {
  const t = (await root.call('POST', '/api/cerebro/mcp/token')).data.token;
  const init = await mcp(t, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'prueba', version: '1' } } });
  assert.equal(init.status, 200);
  assert.equal(init.data.result.protocolVersion, '2025-06-18');
  assert.equal(init.data.result.serverInfo.name, 'teamit-cerebro');
  assert.equal((await mcp(t, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const list = await mcp(t, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = list.data.result.tools.map((x) => x.name);
  assert.deepEqual(names.sort(), ['activar_version', 'asignar_habilidad', 'crear_habilidad', 'editar_ajustes_agente', 'editar_habilidad', 'editar_instrucciones_agente', 'editar_prompt', 'guardar_borrador', 'listar_agentes', 'listar_casos', 'listar_habilidades', 'listar_prompts', 'probar_prompt', 'quitar_habilidad', 'restaurar_prompt', 'ver_agente', 'ver_catalogo', 'ver_habilidad', 'ver_historial', 'ver_mapa_agente', 'ver_metricas', 'ver_prompt', 'ver_prompt_completo'].sort());
  for (const tool of list.data.result.tools.filter((x) => /^(editar|restaurar|asignar|quitar)/.test(x.name))) assert.match(tool.description, /al momento|AL MOMENTO/i, tool.name);

  const v = await call(t, 'ver_prompt', { id: 'paneles.componentes' });
  const seen = JSON.parse(v.data.result.content[0].text);
  assert.equal(seen.bloqueado, false);
  const e = await call(t, 'editar_prompt', { id: 'paneles.componentes', texto: `${seen.texto_activo}\nUsa como mucho 6 componentes.`, nota: 'paneles más cortos' });
  const out = JSON.parse(e.data.result.content[0].text);
  assert.equal(e.data.result.isError, false);
  assert.match(out.diff, /\+ Usa como mucho 6 componentes\./);
  const api = (await root.call('GET', '/api/cerebro/prompts/paneles.componentes')).data;
  assert.equal(api.history[0].author, 'Claude (MCP)');
  assert.ok(api.active.endsWith('Usa como mucho 6 componentes.'));
  const ev = cerebroEvents().filter((x) => x.entity_id === 'paneles.componentes');
  assert.equal(ev.at(-1).actor, 'mcp:claude');
  assert.equal(JSON.parse(ev.at(-1).detail).on_behalf_of, 'root');
  // Bloqueado: también por MCP.
  const lk = await call(t, 'editar_prompt', { id: 'tickets.credenciales', texto: 'x', nota: 'x' });
  assert.equal(lk.data.result.isError, true);
  assert.match(lk.data.result.content[0].text, /bloqueado/);
  // Se deshace desde la pantalla.
  const undo = await root.call('POST', '/api/cerebro/prompts/paneles.componentes/restore', {});
  assert.equal(undo.data.active, defaultText('paneles.componentes'));
  // Habilidades y agentes por MCP.
  const c = JSON.parse((await call(t, 'crear_habilidad', { titulo: 'Desde Claude', contenido: 'Pasos.' })).data.result.content[0].text);
  const a = await call(t, 'asignar_habilidad', { agente: 'redes', habilidad: c.id });
  assert.equal(a.data.result.isError, false);
  const ag = JSON.parse((await call(t, 'ver_agente', { id: 'redes' })).data.result.content[0].text);
  assert.deepEqual(ag.habilidades.map((x) => x.id), [c.id]);
  const unknown = await mcp(t, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'borrar_todo', arguments: {} } });
  assert.equal(unknown.data.error.code, -32602);
  assert.equal((await fetch(`${base}/mcp/cerebro`, { headers: { authorization: `Bearer ${t}` } })).status, 405);
});
