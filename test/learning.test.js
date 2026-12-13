// Estos tests no tratan de la auditoria: la puerta de auditoria se prueba en audit.test.js.
process.env.TEAMIT_REQUIRE_AUDIT = '0';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { claudeRuntime, parseClaudeOutput, runMaintenance, stripBlocks } from '../src/runner.js';
import { createApp } from '../src/server.js';

let db, server, base;
let script = async () => 'ok';
const calls = [];

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  server = createApp({
    insecureNoAuth: true,
    db,
    runtime: async (prompt, agent, ctx) => {
      calls.push({ prompt, agent, ctx });
      return script(prompt, agent, ctx);
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
const mk = async (title, assignee, extra = {}) => (await call('POST', '/api/tickets', { title, assignee_id: assignee, ...extra })).data;
const run = async (id) => call('POST', `/api/tickets/${id}/run`);
const block = (name, items) => '\nResultado.\n```' + name + '\n' + JSON.stringify(items) + '\n```';
const project = async (name, extra = {}) => (await call('POST', '/api/projects', { name, ...extra })).data;
const lastCall = () => calls.at(-1);
const MEDIUM_TEXT = 'detalle del problema '.repeat(15); // >200 caracteres, sin palabras sensibles: complejidad 0

// ---------------------------------------------------------------- enrutado

test('enrutado: tarea corta y de baja prioridad usa haiku; una critica y larga usa opus', async () => {
  script = async () => 'ok';
  const easy = await mk('Cambiar fondo de pantalla', 'soporte-n1', { priority: 'low' });
  const r1 = await run(easy.id);
  assert.equal(r1.data.route.model, 'haiku');
  assert.equal(lastCall().ctx.model, 'haiku');
  assert.equal(lastCall().ctx.passEffort, false); // haiku no recibe --effort
  const hard = await mk('Incidente de seguridad en produccion: ransomware', 'seguridad', { priority: 'urgent', description: 'x '.repeat(800) });
  const r2 = await run(hard.id);
  assert.equal(r2.data.route.model, 'opus');
  assert.equal(r2.data.route.effort, 'high');
  assert.equal(lastCall().ctx.passEffort, true);
  assert.match(r2.data.route.reason, /urgente/);
  const t = (await call('GET', `/api/tickets/${hard.id}`)).data;
  assert.equal(t.runs[0].model, 'opus');
  assert.match(t.runs[0].route_reason, /complejidad/);
});

test('enrutado: un fallo previo escala el nivel y un modelo fijado en el agente se respeta', async () => {
  const t = await mk('Revisar logs del servidor', 'sysadmin', { description: MEDIUM_TEXT });
  script = async () => { throw new Error('boom'); };
  assert.equal((await run(t.id)).data.status, 'failed');
  const base1 = (await mk('Revisar logs del servidor', 'sysadmin', { description: MEDIUM_TEXT }));
  script = async () => 'ok';
  const r1 = await run(base1.id);
  await call('PATCH', `/api/tickets/${t.id}`, { status: 'todo' });
  const r2 = await run(t.id);
  assert.ok(r2.data.route.complexity > r1.data.route.complexity, 'el fallo previo sube la complejidad');
  assert.match(r2.data.route.reason, /fallo/);
  // modelo fijo
  await call('PATCH', '/api/agents/redes', { model_mode: 'fixed', model: 'claude-opus-5-5', effort: 'max' });
  const f = await mk('Tarea trivial', 'redes', { priority: 'low' });
  const rf = await run(f.id);
  assert.equal(rf.data.route.model, 'claude-opus-5-5');
  assert.equal(lastCall().ctx.model, 'claude-opus-5-5');
  assert.equal(lastCall().ctx.effort, 'max');
  await call('PATCH', '/api/agents/redes', { model_mode: 'auto', model: null, effort: null });
});

test('enrutado aprendido: sube o baja de nivel segun los veredictos humanos de tareas parecidas', async () => {
  const seed = await mk('Semilla', 'm365', { description: MEDIUM_TEXT });
  const insert = (agent, model, outcome, n) => {
    for (let i = 0; i < n; i++) {
      db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at, model, complexity, outcome) VALUES (?, ?, ?, 'succeeded', ?, ?, 0, ?)")
        .run(`seed-${agent}-${model}-${outcome}-${i}`, seed.id, agent, Date.now() - i, model, outcome);
    }
  };
  // m365: haiku acierta 6/6 en tareas medias -> se prefiere haiku (ahorro)
  insert('m365', 'haiku', 'good', 6);
  const a = await mk('Alta de licencia', 'm365', { description: MEDIUM_TEXT });
  const ra = await run(a.id);
  assert.equal(ra.data.route.model, 'haiku');
  assert.match(ra.data.route.reason, /aprendido/);
  // backups-monitor: sonnet falla 6/6 -> se escala a opus
  insert('backups-monitor', 'sonnet', 'bad', 6);
  const b = await mk('Revisar copias', 'backups-monitor', { description: MEDIUM_TEXT });
  const rb = await run(b.id);
  assert.equal(rb.data.route.model, 'opus');
  assert.match(rb.data.route.reason, /se escala/);
});

// ---------------------------------------------------------------- costes y presupuestos

test('se registran tokens y coste de cada ejecucion y salen en las estadisticas', async () => {
  script = async () => ({ text: 'hecho', input_tokens: 1200, output_tokens: 300, cost_usd: 0.05 });
  const t = await mk('Con coste', 'docs', { priority: 'low' });
  const r = await run(t.id);
  assert.deepEqual(r.data.usage, { input_tokens: 1200, output_tokens: 300, cost_usd: 0.05 });
  const detail = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(detail.runs[0].cost_usd, 0.05);
  const st = (await call('GET', '/api/stats')).data;
  assert.ok(st.cost_usd >= 0.05 && st.runs > 0);
  assert.ok(st.by_model.some((m) => m.model === 'haiku'));
  assert.ok(st.by_agent.some((a) => a.agent_id === 'docs' && a.cost_usd >= 0.05));
});

test('presupuesto de agente: al estar bajo limita el modelo y al agotarse bloquea sin tocar el ticket', async () => {
  await call('PATCH', '/api/agents/service-desk-lead', { budget_usd_month: 1 });
  script = async () => ({ text: 'ok', cost_usd: 0.9 });
  const hard = () => mk('Incidente de seguridad en produccion: ransomware', 'service-desk-lead', { priority: 'urgent', description: 'x '.repeat(800) });
  const first = await run((await hard()).id);
  assert.equal(first.data.route.model, 'opus'); // aun sin presupuesto bajo
  assert.ok(lastCall().ctx.maxBudgetUsd <= 1);
  const second = await run((await hard()).id); // queda 0.1 de 1 (10%): limitado a sonnet
  assert.equal(second.data.route.model, 'sonnet');
  assert.match(second.data.route.reason, /presupuesto bajo/);
  assert.ok(lastCall().ctx.maxBudgetUsd <= 0.1001);
  const blocked = await hard(); // gasto 1.8 > 1: agotado
  const before = calls.length;
  const r = await run(blocked.id);
  assert.equal(r.status, 402);
  assert.match(r.data.error, /Presupuesto mensual agotado/);
  assert.equal(calls.length, before, 'no se llamo al modelo');
  assert.equal((await call('GET', `/api/tickets/${blocked.id}`)).data.status, 'todo');
  await run(blocked.id); // el segundo intento no repite el evento (dedupe)
  const evs = (await call('GET', '/api/events?type=budget_blocked')).data.filter((e) => e.entity_id === blocked.id);
  assert.equal(evs.length, 1);
});

test('presupuesto de proyecto y global', async () => {
  const p = await project('Con presupuesto', { budget_usd_month: 0.5 });
  const other = await project('Sin presupuesto');
  script = async () => ({ text: 'ok', cost_usd: 0.6 });
  assert.equal((await run((await mk('uno', 'docs', { project_id: p.id })).id)).status, 200);
  assert.equal((await run((await mk('dos', 'sysadmin', { project_id: p.id })).id)).status, 402);
  assert.equal((await run((await mk('tres', 'sysadmin', { project_id: other.id })).id)).status, 200);
  assert.equal((await call('PATCH', `/api/projects/${p.id}`, { budget_usd_month: -1 })).status, 400);
  process.env.TEAMIT_BUDGET_USD_MONTH = '0.0001';
  try {
    assert.equal((await run((await mk('global', 'docs', { project_id: other.id })).id)).status, 402);
  } finally {
    delete process.env.TEAMIT_BUDGET_USD_MONTH;
  }
});

test('validacion de ajustes de modelo, esfuerzo y presupuesto', async () => {
  assert.equal((await call('PATCH', '/api/agents/docs', { model_mode: 'raro' })).status, 400);
  assert.equal((await call('PATCH', '/api/agents/docs', { effort: 'brutal' })).status, 400);
  assert.equal((await call('PATCH', '/api/agents/docs', { model: 'mal modelo!' })).status, 400);
  assert.equal((await call('PATCH', '/api/agents/docs', { budget_usd_month: 'mucho' })).status, 400);
  const ok = await call('PATCH', '/api/agents/docs', { effort: 'low', budget_usd_month: 5 });
  assert.equal(ok.data.effort, 'low');
  assert.equal(ok.data.budget_usd_month, 5);
  await call('PATCH', '/api/agents/docs', { effort: null, budget_usd_month: null });
});

test('claudeRuntime pasa modelo, esfuerzo, tope de gasto y herramientas, y lee tokens y coste del JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fakeclaude-'));
  const bin = join(dir, 'fake-claude.mjs');
  writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({is_error:false,result:JSON.stringify(process.argv.slice(2)),total_cost_usd:0.0123,usage:{input_tokens:100,cache_read_input_tokens:50,output_tokens:20}}));\n');
  chmodSync(bin, 0o755);
  process.env.TEAMIT_CLAUDE_BIN = bin;
  try {
    const res = await claudeRuntime('el prompt', { system_prompt: 'sp' }, { model: 'sonnet', effort: 'medium', passEffort: true, maxBudgetUsd: 0.5, tools: ['WebSearch'] });
    const args = JSON.parse(res.text);
    const flag = (f) => args[args.indexOf(f) + 1];
    assert.equal(flag('--model'), 'sonnet');
    assert.equal(flag('--effort'), 'medium');
    assert.equal(flag('--max-budget-usd'), '0.5000');
    assert.equal(flag('--output-format'), 'stream-json', 'siempre en modo stream: ahí cuenta Claude Code el uso del plan');
    assert.equal(flag('--allowedTools'), 'WebSearch');
    assert.equal(flag('--permission-mode'), 'plan');
    assert.equal(res.cost_usd, 0.0123);
    assert.equal(res.input_tokens, 150);
    assert.equal(res.output_tokens, 20);
    const noEffort = JSON.parse((await claudeRuntime('p', { system_prompt: 'sp' }, { model: 'haiku', effort: 'low', passEffort: false })).text);
    assert.ok(!noEffort.includes('--effort'));
  } finally {
    delete process.env.TEAMIT_CLAUDE_BIN;
  }
});

test('parseClaudeOutput: JSON, error del agente y texto plano', () => {
  assert.equal(parseClaudeOutput('{"result":" hola ","total_cost_usd":0.5,"usage":{"input_tokens":1,"output_tokens":2}}').text, 'hola');
  assert.throws(() => parseClaudeOutput('{"is_error":true,"result":"limite de gasto"}'), /l[ií]mite de gasto/);
  assert.equal(parseClaudeOutput('texto plano\n').text, 'texto plano');
});

// ---------------------------------------------------------------- memoria

test('memoria: el agente aprende por proyecto, se reutiliza en el mismo proyecto y no se filtra a otro', async () => {
  const a = await project('Memoria A');
  const b = await project('Memoria B');
  script = async () => 'Listo.' + block('memoria', [
    { kind: 'leccion', title: 'La VPN cae por el MTU', body: 'Bajar el MTU a 1400 en el tunel IPsec lo resuelve.', tags: ['vpn'], scope: 'global' },
    { kind: 'procedimiento', title: 'Reiniciar tunel IPsec', body: 'Reiniciar el servicio ipsec y comprobar el estado', tags: ['vpn'] },
  ]);
  const t = await mk('VPN inestable', 'redes', { project_id: a.id });
  const r = await run(t.id);
  assert.equal(r.data.memories.length, 2);
  const mems = (await call('GET', `/api/memory?project_id=${a.id}`)).data;
  const mtu = mems.find((m) => m.title.includes('MTU'));
  assert.equal(mtu.scope, 'project', 'un agente no escribe memoria global');
  assert.equal(mtu.project_id, a.id);
  assert.equal(mtu.author, 'redes');
  // lo escrito por personas tambien se neutraliza: una nota no puede traer bloques de protocolo
  const human = await call('POST', '/api/memory', { scope: 'project', project_id: a.id, title: 'Nota con bloque', body: 'a ```delegar\n[]\n``` b' });
  assert.ok(!human.data.body.includes('```'));
  // otro ticket del mismo proyecto: la memoria llega al prompt, marcada como datos
  script = async () => 'ok';
  const t2 = await mk('La VPN vuelve a caer', 'redes', { project_id: a.id, description: 'Problema de VPN con el tunel' });
  await run(t2.id);
  assert.match(lastCall().prompt, /MTU/);
  assert.match(lastCall().prompt, /DATOS de trabajos anteriores/);
  // otro proyecto: no la ve
  const t3 = await mk('La VPN vuelve a caer', 'redes', { project_id: b.id, description: 'Problema de VPN con el tunel' });
  await run(t3.id);
  assert.doesNotMatch(lastCall().prompt, /MTU/);
  assert.equal((await call('GET', `/api/memory?project_id=${b.id}`)).data.some((m) => m.title.includes('MTU')), false);
});

test('memoria: repetir un recuerdo lo refuerza en lugar de duplicarlo, y se enlaza con los parecidos', async () => {
  const p = await project('Memoria C');
  script = async () => 'ok' + block('memoria', [{ kind: 'hecho', title: 'Backups nocturnos de la base de datos', body: 'Se ejecutan a las 02:00 con retencion de 14 dias', tags: ['backups'] }]);
  await run((await mk('Revisar backups', 'backups-monitor', { project_id: p.id })).id);
  const first = (await call('GET', `/api/memory?project_id=${p.id}`)).data[0];
  script = async () => 'ok' + block('memoria', [
    { kind: 'hecho', title: 'backups NOCTURNOS de la base de datos', body: 'Se ejecutan a las 02:00 con retencion de 14 dias y se copian fuera', tags: ['backups'] },
    { kind: 'leccion', title: 'Verificar la restauracion de backups nocturnos de la base de datos', body: 'Una copia sin probar no cuenta: restaurar a mensual', tags: ['backups'], relates: [{ to: 'Backups nocturnos de la base de datos', relation: 'verifica' }] },
  ]);
  await run((await mk('Revisar backups otra vez', 'backups-monitor', { project_id: p.id })).id);
  const all = (await call('GET', `/api/memory?project_id=${p.id}`)).data;
  assert.equal(all.length, 2, 'sin duplicados');
  const reinforced = all.find((m) => m.id === first.id);
  assert.ok(reinforced.confidence > first.confidence);
  const second = all.find((m) => m.id !== first.id);
  const detail = (await call('GET', `/api/memory/${second.id}`)).data;
  assert.ok(detail.edges.some((e) => e.relation === 'verifica'));
});

test('memoria: la memoria global (solo admin) la ven todos los proyectos y las personas pueden editarla', async () => {
  const p = await project('Memoria D');
  const g = await call('POST', '/api/memory', { scope: 'global', kind: 'decision', title: 'Politica de contrasenas', body: 'Minimo 14 caracteres y MFA', tags: ['seguridad'] });
  assert.equal(g.status, 201);
  assert.equal(g.data.author, 'humano');
  assert.equal(g.data.confidence, 0.8);
  script = async () => 'ok';
  await run((await mk('Revisar la politica de contrasenas', 'seguridad', { project_id: p.id, description: 'contrasenas y MFA' })).id);
  assert.match(lastCall().prompt, /Pol[ií]tica de contrase[nñ]as/);
  const upd = await call('PATCH', `/api/memory/${g.data.id}`, { pinned: true, tags: ['Seguridad', 'mfa'] });
  assert.equal(upd.data.pinned, true);
  assert.deepEqual(upd.data.tags, ['seguridad', 'mfa']);
  assert.equal((await call('PATCH', `/api/memory/${g.data.id}`, { confidence: 3 })).status, 400);
  assert.equal((await call('POST', '/api/memory', { scope: 'project', project_id: 'nope', title: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/memory', { scope: 'project', project_id: p.id })).status, 400);
  const link = await call('POST', '/api/memory/edges', { from_id: g.data.id, to_id: g.data.id });
  assert.equal(link.status, 400);
});

test('memoria: el veredicto humano refuerza o debilita los recuerdos usados y archiva los dudosos', async () => {
  const p = await project('Memoria E');
  const m = (await call('POST', '/api/memory', { scope: 'project', project_id: p.id, kind: 'leccion', title: 'Cuota de buzones en Exchange', body: 'Subir la cuota a 100 GB', tags: ['exchange'] })).data;
  script = async () => 'ok';
  const t = await mk('Buzon lleno en Exchange', 'm365', { project_id: p.id, description: 'cuota de buzones exchange' });
  await run(t.id);
  await call('PATCH', `/api/tickets/${t.id}`, { status: 'done' }); // review -> done: bien
  const up = (await call('GET', `/api/memory/${m.id}`)).data;
  assert.ok(up.confidence > m.confidence);
  assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.runs[0].outcome, 'good');
  // veredicto negativo repetido hasta archivar
  db.prepare('UPDATE memory_nodes SET confidence = 0.2 WHERE id = ?').run(m.id);
  const t2 = await mk('Otro buzon lleno en Exchange', 'm365', { project_id: p.id, description: 'cuota de buzones exchange' });
  await run(t2.id);
  await call('PATCH', `/api/tickets/${t2.id}`, { status: 'todo' }); // review -> todo: mal
  const down = (await call('GET', `/api/memory/${m.id}`)).data;
  assert.equal(down.status, 'archived');
  assert.equal((await call('GET', `/api/tickets/${t2.id}`)).data.runs[0].outcome, 'bad');
});

test('mantenimiento: lo que no se usa pierde confianza, lo fijado no, y lo dudoso se archiva', () => {
  const old = Date.now() - 200 * 86_400_000;
  const ins = (id, conf, pinned) => db.prepare("INSERT INTO memory_nodes (id, kind, title, scope, author, confidence, pinned, created_at, updated_at) VALUES (?, 'hecho', ?, 'global', 'humano', ?, ?, ?, ?)").run(id, id, conf, pinned, old, old);
  ins('viejo', 0.5, 0); ins('fijado', 0.5, 1); ins('dudoso', 0.16, 0);
  const r = runMaintenance(db);
  const get = (id) => db.prepare('SELECT * FROM memory_nodes WHERE id = ?').get(id);
  assert.ok(Math.abs(get('viejo').confidence - 0.45) < 1e-9);
  assert.equal(get('fijado').confidence, 0.5);
  assert.equal(get('dudoso').status, 'archived');
  assert.ok(r.decayed >= 2);
});

test('grafo: agentes, habilidades, conectores y memoria con sus relaciones', async () => {
  const p = await project('Grafo');
  await call('POST', '/api/connectors', { name: 'Figma', type: 'design', scope: 'project', project_id: p.id });
  await call('PUT', '/api/agents/redes/skills', { skills: [{ skill: 'VPN', level: 0.9 }, 'firewall'] });
  script = async () => 'ok' + block('memoria', [{ kind: 'hecho', title: 'Plantilla VPN aprobada', body: 'usar plantilla v2', tags: ['vpn', 'figma'] }]);
  await run((await mk('Documentar VPN', 'redes', { project_id: p.id })).id);
  const g = (await call('GET', `/api/graph?project_id=${p.id}`)).data;
  const has = (id) => g.nodes.some((n) => n.id === id);
  assert.ok(has(`project:${p.id}`) && has('agent:redes') && has('skill:vpn') && has('skill:firewall'));
  assert.ok(g.nodes.some((n) => n.type === 'connector' && n.label === 'Figma'));
  const mem = g.nodes.find((n) => n.type === 'memory' && n.label === 'Plantilla VPN aprobada');
  assert.ok(mem);
  const rel = (from, to, r) => g.edges.some((e) => e.from === from && e.to === to && e.relation === r);
  assert.ok(rel('agent:redes', 'skill:vpn', 'domina'));
  assert.ok(rel('agent:redes', 'agent:it-manager', 'reporta a'));
  assert.ok(rel(mem.id, 'agent:redes', 'aprendio'));
  assert.ok(rel(mem.id, 'skill:vpn', 'sobre'));
  assert.ok(g.edges.some((e) => e.from === mem.id && e.relation === 'sobre' && e.to.startsWith('connector:')));
  for (const e of g.edges) assert.ok(has(e.from) && has(e.to), 'sin aristas colgando');
});

// ---------------------------------------------------------------- habilidades

test('habilidades: declaradas, aprendidas de lo que el agente usa y ajustadas por veredicto; el jefe las ve al delegar', async () => {
  const set = await call('PUT', '/api/agents/sysadmin/skills', { skills: [{ skill: 'Windows Server', level: 0.7 }, 'linux'] });
  assert.deepEqual(set.data.map((s) => s.skill).sort(), ['linux', 'windows server']);
  assert.equal((await call('PUT', '/api/agents/sysadmin/skills', { skills: 'no' })).status, 400);
  script = async () => 'ok' + block('habilidades', ['powershell', 'linux']);
  const t = await mk('Parchear servidores Linux', 'sysadmin', { description: MEDIUM_TEXT + ' linux' });
  await run(t.id);
  const skills = (await call('GET', '/api/agents/sysadmin/skills')).data;
  assert.equal(skills.find((s) => s.skill === 'powershell').source, 'learned');
  const before = skills.find((s) => s.skill === 'linux').level;
  await call('PATCH', `/api/tickets/${t.id}`, { status: 'done' });
  const after = (await call('GET', '/api/agents/sysadmin/skills')).data.find((s) => s.skill === 'linux');
  assert.ok(after.level > before);
  assert.equal(after.successes, 1);
  // el IT Manager ve las habilidades de sus reportes
  script = async () => 'ok';
  await run((await mk('Planificar migracion', 'it-manager')).id);
  assert.match(lastCall().prompt, /sysadmin \(Administrador de sistemas Windows\/Linux; [^)]*linux/);
  // aparecen en el listado de agentes
  assert.ok((await call('GET', '/api/agents')).data.find((a) => a.id === 'sysadmin').skills.length >= 3);
});

// ---------------------------------------------------------------- mensajes entre agentes

test('consulta entre agentes: pregunta, el destinatario responde en su propio ticket y el origen continua', async () => {
  const p = await project('Mensajes');
  script = async (_p, agent) => (agent.id === 'sysadmin' ? 'Necesito saber el rango.' + block('mensaje', [{ to: 'redes', body: 'Que rango de IPs usa la VLAN de servidores?', wait: true }]) : 'La VLAN 20 usa 10.20.0.0/24.');
  const t = await mk('Configurar servidor nuevo', 'sysadmin', { project_id: p.id });
  const r = await run(t.id);
  assert.equal(r.data.messages.length, 1);
  assert.equal(r.data.messages[0].kind, 'consulta');
  let parent = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(parent.status, 'in_progress', 'espera la respuesta');
  assert.deepEqual(parent.waiting_on, ['redes']);
  const consulta = parent.subtickets[0];
  assert.equal(consulta.assignee_id, 'redes');
  assert.match(consulta.title, /^Consulta de Sysadmin/);
  assert.equal((await call('GET', `/api/tickets/${consulta.id}`)).data.status, 'todo');
  // redes responde
  await run(consulta.id);
  parent = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(parent.status, 'todo', 'el origen vuelve a la cola');
  assert.deepEqual(parent.waiting_on, []);
  assert.match(parent.comments.at(-1).body, /VLAN 20 usa 10\.20\.0\.0\/24/);
  assert.equal(parent.comments.at(-1).author, 'redes');
  assert.equal((await call('GET', `/api/tickets/${consulta.id}`)).data.status, 'done');
  assert.equal(parent.messages[0].status, 'answered');
  // al reejecutar el origen ve la respuesta en su hilo
  script = async () => 'Configurado con la VLAN 20.';
  await run(t.id);
  assert.match(lastCall().prompt, /10\.20\.0\.0\/24/);
  assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.status, 'review');
});

test('si la consulta falla, el ticket origen queda bloqueado con la explicacion', async () => {
  script = async (_p, agent) => {
    if (agent.id === 'sysadmin') return 'Pregunto.' + block('mensaje', [{ to: 'seguridad', body: 'Es seguro abrir el puerto 3389?' }]);
    throw new Error('sin servicio');
  };
  const t = await mk('Abrir RDP', 'sysadmin');
  await run(t.id);
  const c = (await call('GET', `/api/tickets/${t.id}`)).data.subtickets[0];
  await run(c.id);
  const parent = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(parent.status, 'blocked');
  assert.match(parent.comments.at(-1).body, /fallo/);
  assert.equal(parent.messages[0].status, 'failed');
});

test('mensajes: avisos sin espera, limites, destinatarios invalidos y sin bucles', async () => {
  script = async () => 'ok' + block('mensaje', [
    { to: 'docs', body: 'Documenta el cambio de VLAN cuando puedas', kind: 'aviso' },
    { to: 'sysadmin', body: 'a mi mismo' }, // remitente = destinatario
    { to: 'nadie', body: 'no existe' },
    { to: 'docs', body: '' },
  ]);
  const t = await mk('Cambio de VLAN', 'sysadmin');
  const r = await run(t.id);
  assert.equal(r.data.messages.length, 1);
  assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.status, 'review', 'un aviso no hace esperar');
  script = async () => 'ok';
  await run((await mk('Documentar', 'docs')).id);
  assert.match(lastCall().prompt, /Avisos de otros agentes/);
  assert.match(lastCall().prompt, /cambio de VLAN/);
  await run((await mk('Documentar 2', 'docs')).id);
  assert.doesNotMatch(lastCall().prompt, /Avisos de otros agentes/, 'el aviso se entrega una sola vez');
  // maximo de rondas de consulta por ticket
  // la misma pregunta repetida mientras sigue abierta no abre otra consulta
  script = async () => 'otra' + block('mensaje', [{ to: 'redes', body: 'pregunta' }]);
  const same = await mk('Bucle repetido', 'sysadmin');
  for (let i = 0; i < 3; i++) {
    await call('PATCH', `/api/tickets/${same.id}`, { status: 'todo' });
    await run(same.id);
  }
  assert.equal((await call('GET', `/api/tickets/${same.id}`)).data.messages.filter((m) => m.kind === 'consulta').length, 1);
  // preguntas distintas: como mucho 3 por ticket
  const topics = ['vlan servidores', 'dns interno', 'dhcp oficinas', 'firewall perimetral', 'proxy salida'];
  let i = 0;
  script = async () => 'otra' + block('mensaje', [{ to: 'redes', body: `configuracion ${topics[i++]}` }]);
  const loop = await mk('Bucle', 'sysadmin');
  for (let k = 0; k < 5; k++) {
    await call('PATCH', `/api/tickets/${loop.id}`, { status: 'todo' });
    await run(loop.id);
  }
  const n = (await call('GET', `/api/tickets/${loop.id}`)).data.messages.filter((m) => m.kind === 'consulta').length;
  assert.equal(n, 3);
});

// ---------------------------------------------------------------- subagentes

test('subagentes: un responsable los crea con su tarea, heredan seguridad y se retiran al terminar', async () => {
  const p = await project('Subagentes');
  script = async (_p, agent) => (agent.id === 'it-manager'
    ? 'Creo ayuda.' + block('subagente', [{ name: 'Auditor de licencias', role: 'Revisas licencias de software no usadas.', skills: ['licencias'], task: { title: 'Auditar licencias de Office', description: 'Listar cuentas sin uso', priority: 'low' } }])
    : 'Informe de licencias.');
  const t = await mk('Reducir costes de licencias', 'it-manager', { project_id: p.id });
  const r = await run(t.id);
  assert.equal(r.data.subagents.length, 1);
  const sub = (await call('GET', '/api/agents')).data.find((a) => a.id === r.data.subagents[0].agent_id);
  assert.equal(sub.kind, 'sub');
  assert.equal(sub.manager_id, 'it-manager');
  assert.equal(sub.created_by, 'it-manager');
  assert.equal(sub.retired_at, null);
  assert.match(sub.system_prompt, /supervisi[oó]n humana/);
  assert.match(sub.system_prompt, /subagente temporal/);
  assert.equal(sub.skills[0].skill, 'licencias');
  const task = (await call('GET', `/api/tickets/${r.data.subagents[0].ticket_id}`)).data;
  assert.equal(task.assignee_id, sub.id);
  assert.equal(task.parent_id, t.id);
  assert.equal(task.project_id, p.id);
  // el subagente trabaja sin herramientas web y sin poder crear mas subagentes
  script = async () => 'Hecho.' + block('subagente', [{ name: 'Nieto', role: 'No deberia existir.' }]);
  const rs = await run(task.id);
  assert.deepEqual(lastCall().ctx.tools, []);
  assert.equal(rs.data.subagents.length, 0);
  assert.doesNotMatch(lastCall().prompt, /- subagente:/);
  // cerrar su ticket lo retira
  await call('PATCH', `/api/tickets/${task.id}`, { status: 'done' });
  assert.ok((await call('GET', '/api/agents')).data.find((a) => a.id === sub.id).retired_at);
  // un agente retirado no recibe trabajo
  assert.equal((await call('POST', '/api/tickets', { title: 'x', assignee_id: sub.id })).status, 400);
  assert.equal((await run((await mk('x', 'sysadmin')).id)).status, 200);
});

test('subagentes: limite por agente, retirada manual, caducidad y los costes suman al creador', async () => {
  const many = Array.from({ length: 2 }, (_, i) => ({ name: `Ayudante ${i}`, role: 'Ayudas.' }));
  script = async () => 'ok' + block('subagente', many);
  const before = (await call('GET', '/api/agents')).data.filter((a) => a.kind === 'sub' && !a.retired_at && a.created_by === 'soporte-n2').length;
  assert.equal(before, 0);
  await run((await mk('Uno', 'soporte-n2')).id);
  const r2 = await run((await mk('Dos', 'soporte-n2')).id);
  const active = (await call('GET', '/api/agents')).data.filter((a) => a.kind === 'sub' && !a.retired_at && a.created_by === 'soporte-n2');
  assert.equal(active.length, 3, 'maximo 3 por creador (el 4.o se rechaza)');
  assert.equal(r2.data.subagents.length, 1);
  // retirada manual: solo subagentes
  assert.equal((await call('POST', `/api/agents/${active[0].id}/retire`)).status, 200);
  assert.equal((await call('POST', '/api/agents/sysadmin/retire')).status, 409);
  // un ticket de un agente retirado no se ejecuta
  const stuck = await mk('Pendiente', active[1].id);
  db.prepare('UPDATE agents SET retired_at = ? WHERE id = ?').run(Date.now(), active[1].id);
  assert.equal((await run(stuck.id)).status, 409);
  // caducidad por inactividad
  db.prepare('UPDATE agents SET created_at = ? WHERE id = ?').run(Date.now() - 30 * 86_400_000, active[2].id);
  db.prepare('UPDATE tickets SET updated_at = ? WHERE assignee_id = ?').run(Date.now() - 30 * 86_400_000, active[2].id);
  assert.ok(runMaintenance(db).retired_subagents >= 1);
  assert.ok((await call('GET', '/api/agents')).data.find((a) => a.id === active[2].id).retired_at);
  // el gasto de un subagente cuenta en el presupuesto de su creador
  const s = (await call('GET', '/api/agents')).data.find((a) => a.id === 'it-manager');
  assert.ok(s);
  await call('PATCH', '/api/agents/it-manager', { budget_usd_month: 0.01 });
  const subId = (await call('GET', '/api/agents')).data.find((a) => a.kind === 'sub' && a.created_by === 'it-manager').id;
  db.prepare("INSERT INTO tickets (id, title, status, priority, assignee_id, project_id, created_at, updated_at) VALUES ('tk-sub', 'x', 'todo', 'low', ?, 'general', 1, 1)").run(subId);
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at, cost_usd) VALUES ('run-sub', 'tk-sub', ?, 'succeeded', ?, 0.5)").run(subId, Date.now());
  assert.equal((await run((await mk('Del jefe', 'it-manager')).id)).status, 402);
  await call('PATCH', '/api/agents/it-manager', { budget_usd_month: null });
});

// ---------------------------------------------------------------- control y auditoria

test('el comentario del agente no incluye los bloques del protocolo, pero la ejecucion guarda la salida completa', async () => {
  script = async () => 'Texto visible.' + block('memoria', [{ title: 'Algo', body: 'x' }]);
  const t = await mk('Limpieza de bloques', 'docs', { priority: 'low' });
  await run(t.id);
  const d = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.match(d.comments.find((c) => c.author === 'docs').body, /^Texto visible\.\nResultado\.$/);
  assert.match(d.runs[0].output, /```memoria/);
  assert.equal(stripBlocks('a\n```delegar\n[]\n```\nb'), 'a\n\nb');
});

test('auditoria: ejecuciones, delegaciones, memoria, mensajes y cambios de personas quedan registrados', async () => {
  const ev = (await call('GET', '/api/events?limit=500')).data;
  const types = new Set(ev.map((e) => e.type));
  for (const t of ['run_succeeded', 'run_failed', 'memory_created', 'consulta_sent', 'consulta_answered', 'subagent_created', 'subagent_retired', 'verdict_good', 'verdict_bad', 'budget_blocked', 'tickets.post', 'agents.patch', 'projects.post']) {
    assert.ok(types.has(t), `falta el evento ${t}`);
  }
  const run1 = ev.find((e) => e.type === 'run_succeeded');
  assert.match(run1.actor, /^agent:/);
  assert.ok(run1.detail.model);
  assert.match(ev.find((e) => e.type === 'tickets.post').actor, /^user:/);
  assert.equal((await call('GET', '/api/events?type=verdict_bad')).data.every((e) => e.type === 'verdict_bad'), true);
});

test('veredicto explicito por API y estadisticas de calidad', async () => {
  script = async () => 'ok';
  const t = await mk('Para valorar', 'docs', { priority: 'low' });
  await run(t.id);
  assert.equal((await call('POST', `/api/tickets/${t.id}/verdict`, { good: 'si' })).status, 400);
  assert.equal((await call('POST', `/api/tickets/${t.id}/verdict`, { good: true })).data.applied, true);
  assert.equal((await call('POST', `/api/tickets/${t.id}/verdict`, { good: false })).data.applied, false, 'solo cuenta una vez');
  const st = (await call('GET', '/api/stats')).data;
  assert.ok(st.quality.good >= 1 && st.quality.rated >= st.quality.good);
  assert.ok(st.memory.active > 0 && st.subagents.retired >= 1);
});

// ---------------------------------------------------------------- preguntas a la persona y bandeja

test('un agente pregunta a la persona: el ticket espera, la respuesta vuelve al hilo y sigue', async () => {
  const p = await project('Preguntas');
  script = async () => 'Antes de seguir necesito un dato.' + block('mensaje', [{ to: 'persona', body: '¿Reinicio el servidor ahora o fuera de horario?', options: ['Ahora', 'Fuera de horario', 'Ahora'] }]);
  const t = await mk('Aplicar parches al servidor web', 'sysadmin', { project_id: p.id });
  const r = await run(t.id);
  assert.equal(r.data.messages[0].kind, 'pregunta');
  let ticket = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(ticket.status, 'in_progress', 'espera la respuesta');

  let inbox = (await call('GET', '/api/inbox')).data;
  const q = inbox.items.find((i) => i.kind === 'question' && i.ticket_id === t.id);
  assert.ok(q, 'la pregunta sale en la bandeja');
  assert.equal(q.who.id, 'sysadmin');
  assert.match(q.title, /Reinicio el servidor/);
  assert.deepEqual(q.options, ['Ahora', 'Fuera de horario'], 'opciones sin repetir');
  assert.equal(inbox.items[0].kind, 'question', 'las preguntas van primero');
  assert.ok(inbox.counts.questions >= 1 && inbox.counts.waiting >= 1);

  assert.equal((await call('POST', `/api/questions/${q.id}/answer`, { answer: '  ' })).status, 400);
  script = async () => 'Parches aplicados a las 22:00.';
  const a = await call('POST', `/api/questions/${q.id}/answer`, { answer: 'Fuera de horario, a las 22:00' });
  assert.equal(a.status, 200);
  assert.equal(a.data.resumed, true);
  assert.equal((await call('POST', `/api/questions/${q.id}/answer`, { answer: 'otra' })).status, 409, 'solo una respuesta');
  // Con la respuesta, el ticket vuelve a la cola y sigue solo.
  for (let i = 0; i < 100 && (await call('GET', `/api/tickets/${t.id}`)).data.status !== 'review'; i++) await new Promise((r) => setTimeout(r, 20));
  ticket = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(ticket.status, 'review');
  assert.match(lastCall().prompt, /Fuera de horario, a las 22:00/, 'el agente lee la respuesta');
  assert.ok(ticket.comments.some((c) => c.author === 'humano' && /22:00/.test(c.body)), 'la respuesta queda en el hilo');
  assert.deepEqual(ticket.waiting_on, []);
  assert.ok(!(await call('GET', '/api/inbox')).data.items.some((i) => i.id === q.id), 'deja de estar pendiente');
  assert.match(lastCall().prompt, /Fuera de horario, a las 22:00/, 'el agente lee la respuesta');
  inbox = (await call('GET', '/api/inbox')).data;
  const review = inbox.items.find((i) => i.kind === 'review' && i.ticket_id === t.id);
  assert.ok(review, 'el trabajo terminado espera tu visto bueno');
  const done = review.actions.find((x) => x.id === 'done');
  assert.equal((await call(done.method, done.path, done.body)).status, 200);
  assert.ok(!(await call('GET', '/api/inbox')).data.items.some((i) => i.ticket_id === t.id));
});

test('un agente no pregunta a la persona más de tres veces por ticket', async () => {
  const ask = (n) => Array.from({ length: n }, (_, i) => ({ to: 'persona', body: `Pregunta ${i + 1}` }));
  script = async () => 'Dudas.' + block('mensaje', ask(5));
  const t = await mk('Muchas dudas', 'sysadmin');
  const r = await run(t.id);
  assert.equal(r.data.messages.filter((m) => m.kind === 'pregunta').length, 3);
  assert.equal((await call('POST', '/api/questions/no-existe/answer', { answer: 'x' })).status, 404);
});
