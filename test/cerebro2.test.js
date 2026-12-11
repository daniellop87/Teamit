// «Cerebro» 2: habilidades bajo demanda (leer_habilidad), borradores con Activar/Deshacer, casos de prueba, ensayos sin
// herramientas (con coste confirmado y topes), etiqueta de versiones y métricas, ajustes por agente, mapa de agentes y
// las herramientas MCP nuevas. Ningún modelo de verdad: runtimes falsos que apuntan lo que reciben.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime, runTicket } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { PROMPTS, defaultText, getPrompt, promptScope } from '../src/prompts.js';
import { attachSkill, createSkillDoc, withSkillDocs, SKILL_TOOL } from '../src/skill_docs.js';
import { skillsForRun } from '../src/skill_tool.js';
import { SERVER_PATH } from '../src/mcp/skills_server.js';
import { activateVersion, saveDraft, undoActivation } from '../src/cerebro_drafts.js';
import { applyToPlan, callOptions, getSettings, restrictCatalog, restrictMcp, saveSettings } from '../src/agent_settings.js';
import { callAgent } from '../src/agentcall.js';
import { runWatch } from '../src/watch.js';
import { caseFromWatchItem, caseFromRun, prepareEnsayo, startEnsayo, getEnsayo, versionMetrics, listCases } from '../src/cerebro_evals.js';
import { agentMap, fullPrompt, CONDITIONAL_BLOCKS } from '../src/cerebro_map.js';
import { createMcpToken } from '../src/cerebro.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const ADMIN = { author: 'root', user: 'root', via: 'ui' };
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
const events = (type) => db.prepare('SELECT actor, type, entity_id, detail FROM events WHERE type = ? ORDER BY rowid').all(type);
let nTicket = 0;
const newTicket = (agentId) => {
  const id = `t2-${++nTicket}`;
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'Revisar copias', 'job fallido', 'todo', 'medium', ?, 'general', 1, 1)").run(id, agentId);
  return id;
};

/** Habla con el servidor de habilidades de verdad (un proceso, como lo arranca Claude Code). */
function askSkillsServer(configFile, messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH, configFile], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))));
    for (const m of messages) child.stdin.write(`${JSON.stringify(m)}\n`);
    child.stdin.end();
  });
}

test('habilidades bajo demanda: solo el índice en el prompt, leer_habilidad da las del agente (las demás «no disponible») y cada lectura queda apuntada', async () => {
  const veeam = createSkillDoc(db, { title: 'Copias Veeam', when_to_use: 'Cuando falle un job de copias', body: 'PASO SECRETO: revisa el repositorio.' }, ADMIN);
  const other = createSkillDoc(db, { title: 'Firewall', when_to_use: 'Reglas', body: 'Cuerpo del firewall' }, ADMIN);
  attachSkill(db, 'backups-monitor', veeam.id, ADMIN);
  attachSkill(db, 'redes', other.id, ADMIN);

  // Un runtime con conectores nativos (como Claude Code): recibe leer_habilidad y el índice, y lee la habilidad.
  const seen = {};
  const runtime = async (prompt, agent, ctx) => {
    seen.system = agent.system_prompt;
    seen.mcp = ctx.mcp;
    const cfgFile = JSON.parse(ctx.mcp.config).mcpServers.teamit_habilidades.args[1];
    seen.replies = await askSkillsServer(cfgFile, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'leer_habilidad', arguments: { nombre: 'copias veeam' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'leer_habilidad', arguments: { nombre: 'Firewall' } } },
    ]);
    return 'Hecho.';
  };
  runtime.nativeMcp = () => true;
  const tid = newTicket('backups-monitor');
  await runTicket(db, runtime, tid);
  assert.ok(seen.system.includes('- Copias Veeam: Cuando falle un job de copias'));
  assert.ok(!seen.system.includes('PASO SECRETO'), 'el cuerpo no va en el prompt');
  assert.ok(seen.mcp.allowedTools.includes(SKILL_TOOL));
  assert.ok(seen.mcp.est_tokens > 0 && seen.mcp.est_tokens < 300, 'cuenta en el presupuesto como una consulta barata');
  const [, list, read, denied] = seen.replies;
  assert.deepEqual(list.result.tools.map((t) => t.name), ['leer_habilidad']);
  assert.equal(list.result.tools[0].annotations.readOnlyHint, true);
  assert.match(read.result.content[0].text, /PASO SECRETO/);
  assert.equal(denied.result.isError, true);
  assert.match(denied.result.content[0].text, /no disponible/i);
  const reads = db.prepare('SELECT * FROM skill_reads ORDER BY created_at').all();
  assert.equal(reads.length, 2);
  const ok = reads.find((r) => r.found === 1);
  assert.equal(ok.skill_id, veeam.id);
  assert.equal(ok.agent_id, 'backups-monitor');
  assert.equal(ok.run_kind, 'ticket');
  assert.ok(ok.version_id, 'con la versión que leyó');
  const run = db.prepare('SELECT id, versions FROM runs WHERE ticket_id = ?').get(tid);
  assert.equal(ok.run_id, run.id);
  assert.equal(JSON.parse(run.versions).s[veeam.id], ok.version_id, 'la ejecución queda etiquetada con la versión leída');
  // El directorio temporal se borra al acabar.
  const cfgDir = JSON.parse(seen.mcp.config).mcpServers.teamit_habilidades.args[1];
  assert.equal(existsSync(cfgDir), false);
});

test('habilidades: sin herramientas solo llegan las «siempre» (completas); skillsForRun solo lleva las del agente', async () => {
  const s = createSkillDoc(db, { title: 'Siempre a mano', when_to_use: 'Siempre', body: 'CUERPO SIEMPRE' }, ADMIN);
  attachSkill(db, 'sysadmin', s.id, ADMIN, { mode: 'siempre' });
  const agent = db.prepare("SELECT * FROM agents WHERE id = 'sysadmin'").get();
  assert.ok(withSkillDocs(db, agent).system_prompt.includes('CUERPO SIEMPRE'));
  assert.ok(withSkillDocs(db, agent, { tools: true }).system_prompt.includes('CUERPO SIEMPRE'));
  assert.equal(skillsForRun(db, agent, { runKind: 'ticket', runId: 'x' }), null, 'sin «bajo demanda» no hace falta la herramienta');
  const mine = skillsForRun(db, { id: 'backups-monitor' }, { runKind: 'ticket', runId: 'y' });
  assert.deepEqual(mine.skills.map((x) => x.title), ['Copias Veeam']);
  const cfg = JSON.parse(readFileSync(JSON.parse(JSON.stringify(mine.server)).args[1], 'utf8'));
  assert.ok(cfg.skills.every((x) => x.title !== 'Firewall'));
  mine.cleanup();
});

test('borradores: no se usan hasta «Activar» (auditado) y la activación se deshace', async () => {
  const id = 'watch.review.intro';
  const factory = defaultText(id);
  const text = `${factory}\nBORRADOR NUEVO.`;
  const d = saveDraft(db, 'prompt', id, text, ADMIN, { note: 'probar' });
  assert.ok(d.draft.id);
  assert.match(d.diff, /BORRADOR NUEVO/);
  assert.ok(!getPrompt(db, id, { persona: 'root' }).includes('BORRADOR NUEVO'), 'el borrador no se usa');
  // Un ámbito con overrides sí lo ve (así se ensaya sin activarlo).
  const sc = promptScope({ overrides: { [id]: text } });
  assert.ok(sc.run(() => getPrompt(db, id, { persona: 'root' })).includes('BORRADOR NUEVO'));
  assert.deepEqual(sc.used, [id]);
  const a = activateVersion(db, 'prompt', id, d.draft.id, ADMIN);
  assert.equal(a.previous, null);
  assert.ok(getPrompt(db, id, { persona: 'root' }).includes('BORRADOR NUEVO'));
  assert.equal(events('cerebro_version_activated').at(-1).entity_id, id);
  undoActivation(db, 'prompt', id, ADMIN);
  assert.equal(getPrompt(db, id, { persona: 'root' }), factory.replaceAll('{{persona}}', 'root'));
  assert.equal(events('cerebro_activation_undone').length, 1);

  // Instrucciones de un agente: tampoco cambian hasta activar.
  const before = db.prepare("SELECT system_prompt FROM agents WHERE id = 'docs'").get().system_prompt;
  const ad = saveDraft(db, 'agent', 'docs', 'Tu rol: Documentación. BORRADOR.', ADMIN);
  assert.equal(db.prepare("SELECT system_prompt FROM agents WHERE id = 'docs'").get().system_prompt, before);
  activateVersion(db, 'agent', 'docs', ad.draft.id, ADMIN);
  assert.ok(db.prepare("SELECT system_prompt FROM agents WHERE id = 'docs'").get().system_prompt.endsWith('BORRADOR.'));
  undoActivation(db, 'agent', 'docs', ADMIN);
  assert.equal(db.prepare("SELECT system_prompt FROM agents WHERE id = 'docs'").get().system_prompt, before);
  // Los bloqueados no admiten borradores.
  assert.throws(() => saveDraft(db, 'prompt', 'tickets.credenciales', 'x', ADMIN), (e) => e.status === 403);
});

test('ajustes por agente: por defecto nada cambia; modelo, esfuerzo y tope se aplican en tickets, callAgent y vigilancias', async () => {
  // Por defecto: el mismo plan y las mismas opciones.
  const plan = { tier: 'sonnet', model: 'sonnet', effort: 'medium', passEffort: true, maxBudgetUsd: 1, reason: 'r' };
  assert.equal(applyToPlan(plan, getSettings(db, 'sysadmin')), plan);
  assert.deepEqual(callOptions(getSettings(db, 'chat'), { model: null, maxUsd: 3 }), { model: null, maxUsd: 3 });
  assert.throws(() => saveSettings(db, 'sysadmin', { model: 'haiku', effort: 'high' }, ADMIN), /esfuerzo/);
  assert.throws(() => saveSettings(db, 'sysadmin', { max_usd: 50 }, ADMIN), /tope global/);
  saveSettings(db, 'sysadmin', { model: 'opus', effort: 'high', max_usd: 0.3 }, ADMIN, { env: {} });
  assert.equal(events('cerebro_settings_saved').length, 1);

  let ctx = null;
  const rt = async (p, a, c) => { ctx = c; return 'Hecho.'; };
  await runTicket(db, rt, newTicket('sysadmin'));
  assert.equal(ctx.model, 'opus');
  assert.equal(ctx.effort, 'high');
  assert.equal(ctx.passEffort, true);
  assert.ok(ctx.maxBudgetUsd <= 0.3);

  // callAgent: los ajustes del agente; quien llama con un modelo concreto manda.
  const agent = db.prepare("SELECT * FROM agents WHERE id = 'sysadmin'").get();
  await callAgent({ db, runtime: rt, agent, text: 'x', runId: 'c1', maxUsd: 1, env: {} });
  assert.equal(ctx.model, 'opus');
  assert.equal(ctx.effort, 'high');
  assert.ok(ctx.maxBudgetUsd <= 0.3);
  await callAgent({ db, runtime: rt, agent, text: 'x', runId: 'c2', maxUsd: 1, model: 'haiku', env: {} });
  assert.equal(ctx.model, 'haiku');
  assert.equal(ctx.effort, undefined, 'haiku no lleva esfuerzo');
  // Otro agente sin ajustes: como siempre.
  await callAgent({ db, runtime: rt, agent: db.prepare("SELECT * FROM agents WHERE id = 'redes'").get(), text: 'x', runId: 'c3', maxUsd: 1, env: {} });
  assert.equal(ctx.effort, undefined);
  assert.equal(ctx.maxBudgetUsd, 1);

  // Vigilancias: el modelo de los ajustes en vez de sonnet.
  saveSettings(db, 'vigilancias', { model: 'haiku', max_usd: 0.4 }, ADMIN, { env: {} });
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('w-set', 'Ajustes', 'Revisa', 30, 1, 'root', 1, 1)").run();
  await runWatch(db, async (p, a, c) => { ctx = c; return '```avisos\n[]\n```'; }, null, 'w-set', { env: {} });
  assert.equal(ctx.model, 'haiku');
  assert.ok(ctx.maxBudgetUsd <= 0.4);
  saveSettings(db, 'vigilancias', {}, ADMIN, { env: {} });
});

test('herramientas permitidas: solo quitan; leer_habilidad no se toca y los cambios siguen siendo propuestas con aprobación', () => {
  const mcp = {
    config: JSON.stringify({ mcpServers: { g: { command: 'x' }, teamit_habilidades: { command: 'y' } } }), allowedTools: ['mcp__g__ver', 'mcp__g__crear', SKILL_TOOL],
    index: new Map([['mcp__g__ver', { connector_id: 'c1', tool: 'ver', write: false }], ['mcp__g__crear', { connector_id: 'c1', tool: 'crear', write: true }], [SKILL_TOOL, { connector_id: 'teamit-habilidades', tool: 'leer_habilidad' }]]),
    servers: [{ id: 'c1', slug: 'g', tools: [{ name: 'ver', write: false }, { name: 'crear', write: true }] }], writes: true, est_tokens: 100, cleanup: () => {},
  };
  assert.equal(restrictMcp(mcp, { tools: null }), mcp);
  const r = restrictMcp(mcp, { tools: ['c1:ver'] });
  assert.deepEqual(r.allowedTools, ['mcp__g__ver', SKILL_TOOL]);
  assert.equal(r.writes, false);
  assert.ok(!r.index.has('mcp__g__crear'));
  const none = restrictMcp(mcp, { tools: [] });
  assert.deepEqual(none.allowedTools, [SKILL_TOOL]);
  // Protocolo de consultas: las consultas fuera de la lista se quitan; lo que necesita aprobación se sigue pudiendo proponer.
  const cat = [{ id: 'c1', tools: [{ name: 'ver', policy: 'allow' }, { name: 'crear', policy: 'approve' }] }];
  assert.deepEqual(restrictCatalog(cat, { tools: [] })[0].tools.map((t) => t.name), ['crear']);
  // Una herramienta que no existe no se acepta.
  assert.throws(() => saveSettings(db, 'sysadmin', { tools: ['nope:nada'] }, ADMIN), /No existe/);
});

test('vigilancias: captura, etiqueta de versiones, caso de prueba, ensayo sin herramientas con coste confirmado y topes, y métricas por versión', async () => {
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('w-ev', 'Mi correo', 'Revisa mi correo', 30, 1, 'root', 1, 1)").run();
  const aviso = (key) => `\`\`\`avisos\n${JSON.stringify([{ source_key: key, severity: 'normal', title: 'Marta no entra a la carpeta', summary: 'Pide acceso', research: 'Miré el correo', proposal: '1. Dar acceso', tickets: [] }])}\n\`\`\``;
  const watchRt = async () => ({ text: aviso('m-1'), cost_usd: 0, tool_calls: [{ connector_name: 'Correo', tool: 'buscar', arguments: '{"q":"carpeta"}', status: 'ok', preview: 'Marta…', output: 'De: Marta. No puedo entrar a la carpeta Compras.' }] });
  await runWatch(db, watchRt, null, 'w-ev', { env: {} });
  const item = db.prepare("SELECT * FROM watch_items WHERE watch_id = 'w-ev'").get();
  const tag = JSON.parse(item.versions);
  assert.equal(tag.p['watch.review.intro'], 'f', 'el aviso lleva las versiones con las que se hizo');
  assert.equal(tag.i, 'f');
  const runTag = JSON.parse(db.prepare('SELECT versions FROM watch_runs WHERE id = ?').get(item.run_id).versions);
  assert.deepEqual(runTag, tag);
  db.prepare("UPDATE watch_items SET status = 'accepted' WHERE id = ?").run(item.id);

  // Caso: el prompt, los bloques, lo que devolvieron las herramientas y la respuesta original.
  const c = caseFromWatchItem(db, item.id, ADMIN);
  assert.equal(c.kind, 'watch');
  assert.equal(c.tools, 1);
  assert.equal(c.tools_complete, true);
  assert.ok(c.blocks.includes('watch.review.intro'));
  assert.equal(c.expected.decision.status, 'accepted');
  assert.equal(listCases(db).some((x) => x.id === c.id), true);

  // Borrador y ensayo.
  const id = 'watch.review.intro';
  const draft = saveDraft(db, 'prompt', id, `${defaultText(id)}\nSOLO LO URGENTE.`, ADMIN);
  const prep = prepareEnsayo(db, { kind: 'prompt', id, judge: true }, ADMIN);
  assert.equal(prep.cases.length, 1);
  assert.ok(prep.est_usd > 0 && prep.allowed);
  const calls = [];
  const fake = async (prompt, agent, ctx) => { calls.push({ prompt, ctx }); return { text: prompt.startsWith('[[JUEZ]]') ? '```veredicto\n{"mejor": "B", "por_que": "Más corto."}\n```' : aviso('m-1'), cost_usd: 0.01 }; };
  assert.throws(() => startEnsayo(db, fake, { kind: 'prompt', id, judge: true }, ADMIN), /Confirma el coste/);
  const started = startEnsayo(db, fake, { kind: 'prompt', id, judge: true, confirmUsd: prep.est_usd }, ADMIN, { env: {} });
  await started.done;
  const e = getEnsayo(db, started.id);
  assert.equal(e.status, 'done');
  assert.equal(calls.length, 3, 'A, B y el juez');
  for (const k of calls) {
    assert.deepEqual(k.ctx.tools, []);
    assert.equal(k.ctx.builtinTools, 'none');
    assert.equal(k.ctx.mcp, undefined, 'nunca conectores en un ensayo');
  }
  const [a, b, j] = calls;
  assert.ok(a.prompt.includes('<datos_herramientas>') && a.prompt.includes('No puedo entrar a la carpeta Compras'));
  assert.ok(!a.prompt.includes('SOLO LO URGENTE') && b.prompt.includes('SOLO LO URGENTE'));
  assert.equal(a.ctx.model, b.ctx.model, 'el mismo modelo para los dos');
  assert.match(j.ctx.model, /haiku/);
  const row = e.results[0];
  assert.equal(row.a.checks.items, 1);
  assert.equal(row.b.checks.still_created, true);
  assert.equal(row.b.checks.fields_pct, 100);
  assert.equal(row.judge.better, 'B');
  assert.ok(Math.abs(e.cost_usd - 0.03) < 1e-9, 'el coste queda apuntado');
  assert.equal(draft.draft.id, e.draft_id);
  assert.ok(!getPrompt(db, id, { persona: 'root' }).includes('SOLO LO URGENTE'), 'ensayar no activa nada');

  // Topes: por ensayo y por administrador y día.
  db.prepare("INSERT INTO cerebro_ensayos (id, target, draft_id, status, est_usd, cost_usd, created_by, created_at) VALUES ('old', 'prompt:x', 'd', 'done', 0, 1.99, 'root', ?)").run(Date.now());
  const capped = prepareEnsayo(db, { kind: 'prompt', id }, ADMIN);
  assert.equal(capped.allowed, false);
  assert.match(capped.why_not, /por día/);
  assert.throws(() => startEnsayo(db, fake, { kind: 'prompt', id, confirmUsd: 1 }, ADMIN), /por día/);
  db.prepare("DELETE FROM cerebro_ensayos WHERE id = 'old'").run();
  db.prepare("UPDATE cerebro_cases SET prompt = prompt || ? WHERE id = ?").run('x'.repeat(400_000), c.id);
  const big = prepareEnsayo(db, { kind: 'prompt', id }, ADMIN);
  assert.equal(big.allowed, false);
  assert.match(big.why_not, /por ensayo/);

  // Métricas por versión: activar el borrador y otra revisión con la nueva versión.
  activateVersion(db, 'prompt', id, draft.draft.id, ADMIN);
  await runWatch(db, async () => ({ text: aviso('m-2'), cost_usd: 0 }), null, 'w-ev', { env: {} });
  const item2 = db.prepare("SELECT * FROM watch_items WHERE watch_id = 'w-ev' AND source_key = 'm-2'").get();
  assert.equal(JSON.parse(item2.versions).p[id], draft.draft.id);
  db.prepare("UPDATE watch_items SET status = 'dismissed' WHERE id = ?").run(item2.id);
  const m = versionMetrics(db, 'prompt', id);
  const f = m.versions.find((v) => v.version === 'f');
  const nv = m.versions.find((v) => v.version === draft.draft.id);
  assert.equal(f.avisos.n, 1);
  assert.equal(f.avisos.accepted, 1);
  assert.equal(nv.avisos.n, 1);
  assert.equal(nv.avisos.dismissed, 1);
  assert.ok(nv.avisos.from && nv.avisos.to);
  assert.equal(m.compare.before.version, 'f');
  assert.equal(m.compare.after.version, draft.draft.id);
  undoActivation(db, 'prompt', id, ADMIN);
});

test('tickets: la ejecución queda etiquetada y capturada (prompt y lo que devolvieron las herramientas), y se guarda como caso', async () => {
  const tid = newTicket('redes');
  await runTicket(db, async () => ({ text: 'Hecho.', tool_calls: [{ connector_name: 'Gestión', tool: 'ver_ticket', arguments: '{}', status: 'ok', preview: 'x', output: 'Ticket 18615: abierto' }] }), tid);
  const run = db.prepare('SELECT * FROM runs WHERE ticket_id = ?').get(tid);
  const tag = JSON.parse(run.versions);
  assert.equal(tag.p['tickets.protocolo'] ?? tag.p[Object.keys(tag.p)[0]], 'f');
  assert.equal(tag.i, 'f');
  const cap = db.prepare("SELECT * FROM run_captures WHERE run_kind = 'ticket' AND run_id = ?").get(run.id);
  assert.ok(cap.prompt.includes('Revisar copias'));
  assert.match(cap.tools, /Ticket 18615: abierto/);
  const c = caseFromRun(db, run.id, ADMIN);
  assert.equal(c.kind, 'ticket');
  assert.equal(c.tools, 1);
});

test('mapa: cada agente con los bloques que de verdad usa, «Lo usan» y todo bloque usado o explicado', async () => {
  const m = await agentMap(db, () => ({}), { fresh: true });
  const watch = m.entries.find((e) => e.id === 'vigilancias');
  assert.ok(watch.blocks.some((b) => b.id === 'watch.review.intro'));
  assert.ok(watch.blocks.some((b) => b.locked), 'con los bloqueados');
  assert.ok(m.used_by['watch.review.intro'].some((x) => x.id === 'vigilancias'));
  const sys = m.entries.find((e) => e.id === 'agente:sysadmin');
  assert.ok(sys.blocks.some((b) => b.id === 'agentes.preambulo'), 'el preámbulo que va guardado en el agente');
  assert.ok(m.entries.some((e) => e.id === 'chat') && m.entries.some((e) => e.id === 'recordatorios') && m.entries.some((e) => e.id === 'mi-tiempo'));
  for (const u of m.unused) assert.ok(CONDITIONAL_BLOCKS[u.id], `el bloque ${u.id} no lo usa nadie y no está explicado en CONDITIONAL_BLOCKS`);
  for (const id of Object.keys(CONDITIONAL_BLOCKS)) assert.ok(PROMPTS.has(id), `CONDITIONAL_BLOCKS nombra un bloque que no existe: ${id}`);
  const full = await fullPrompt(db, 'vigilancias');
  assert.ok(full.prompt_segments.some((s) => s.id === 'watch.review.intro' && full.prompt.slice(s.start, s.end).length > 10));
});

test('API y MCP: solo administradores; herramientas nuevas con bloqueos, validación y autor «Claude (MCP)»', async () => {
  for (const [mth, p, b] of [['GET', '/api/cerebro/map'], ['GET', '/api/cerebro/settings/chat'], ['PUT', '/api/cerebro/drafts/prompt/chat.estilo', { text: 'x' }],
    ['POST', '/api/cerebro/activate/prompt/chat.estilo', { version_id: 'x' }], ['GET', '/api/cerebro/cases'], ['POST', '/api/cerebro/ensayos/estimate', {}], ['GET', '/api/cerebro/metrics/prompt/chat.estilo']]) {
    assert.equal((await ana.call(mth, p, b)).status, 403, `${mth} ${p}`);
  }
  const est = await root.call('POST', '/api/cerebro/ensayos/estimate', { kind: 'prompt', id: 'chat.estilo' });
  assert.equal(est.status, 409, 'sin borrador no hay ensayo');
  const sv = await root.call('PUT', '/api/cerebro/settings/chat', { model: 'sonnet' });
  assert.equal(sv.status, 200);
  assert.equal(sv.data.settings.model, 'sonnet');
  await root.call('PUT', '/api/cerebro/settings/chat', {});
  const fullTicket = await root.call('GET', `/api/cerebro/map/${encodeURIComponent('agente:sysadmin')}/full`);
  assert.equal(fullTicket.status, 200, 'las entradas con «:» llegan codificadas y se decodifican');
  assert.ok(fullTicket.data.system_segments.some((s) => s.kind === 'instrucciones'));

  const token = createMcpToken(db, { user: 'root', author: 'root' });
  const mcp = async (name, args) => {
    const res = await fetch(`${base}/mcp/cerebro`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return (await res.json()).result;
  };
  const list = await fetch(`${base}/mcp/cerebro`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then((r) => r.json());
  for (const n of ['activar_version', 'editar_ajustes_agente']) assert.match(list.result.tools.find((t) => t.name === n).description, /«sí»/);
  const locked = await mcp('guardar_borrador', { tipo: 'prompt', id: 'tickets.credenciales', texto: 'x', nota: 'y' });
  assert.equal(locked.isError, true);
  const d = await mcp('guardar_borrador', { tipo: 'prompt', id: 'chat.estilo', texto: `${defaultText('chat.estilo')}\nMCP.`, nota: 'prueba' });
  assert.equal(d.isError, false);
  const draftId = d.structuredContent.borrador;
  assert.equal(db.prepare('SELECT author FROM prompt_versions WHERE id = ?').get(draftId).author, 'Claude (MCP)');
  const act = await mcp('activar_version', { tipo: 'prompt', id: 'chat.estilo', version_id: draftId });
  assert.equal(act.isError, false);
  assert.equal(events('cerebro_version_activated').at(-1).actor, 'mcp:claude');
  undoActivation(db, 'prompt', 'chat.estilo', ADMIN);
  const bad = await mcp('editar_ajustes_agente', { id: 'sysadmin', modelo: 'gpt', nota: 'x' });
  assert.equal(bad.isError, true);
  const okS = await mcp('editar_ajustes_agente', { id: 'chat', modelo: 'haiku', nota: 'barato' });
  assert.equal(okS.isError, false);
  assert.equal(getSettings(db, 'chat').model, 'haiku');
  const map = await mcp('ver_mapa_agente', { id: 'chat' });
  assert.equal(map.isError, false);
  assert.ok(map.structuredContent.bloques.length > 5);
  const met = await mcp('ver_metricas', { tipo: 'prompt', id: 'watch.review.intro' });
  assert.equal(met.isError, false);
  const casos = await mcp('listar_casos', {});
  assert.equal(casos.isError, false);
});
