// La conversación del proyecto como un equipo que trabaja: quién contesta, relevos, nada de «no es lo mío», herramientas de
// consulta en el turno, tareas desde el chat y un español natural. Sin modelo real: el runtime es falso.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createWork } from '../src/work.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { registerMcp } from '../src/mcp/registry.js';
import { remoteSpec } from '../src/mcp/remote.js';
import { AUDIT_PRESET, TENANT_WRITES } from '../src/mcp/audit_tools.js';
import { AUDIT_NEEDS, setupAuditConnector } from '../src/auditoria_m365.js';
import { PROMPTS, getPrompt } from '../src/prompts.js';
import { refreshStaleDefaults, recordVersion } from '../src/prompt_store.js';
import { LEGACY_DEFAULTS } from '../src/prompt_legacy.js';
import { getSettings, restrictMcp, saveSettings } from '../src/agent_settings.js';
import { MAX_REPLIES, MAX_RESPONDERS, agentConnectors, chatTeam, isDeflection, postMessage, routeMessage, settled, taskOf } from '../src/work_chat.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const KEY = 'bmcp_prueba_equipo_0001';
const VALUES = { MCP_BEARER: KEY, MCP_HEADER_CF_ACCESS_CLIENT_ID: 'cf-id-prueba-0001', MCP_HEADER_CF_ACCESS_CLIENT_SECRET: 'cf-secret-prueba-0001' };
const READS = ['estado_tenant', 'ver_hallazgos', 'ver_area'];
const ADMIN = { id: 'u1', username: 'ana', role: 'admin' };

let db, vault, server, audit;
const spy = { reply: () => 'Hecho.', calls: [], enqueued: [] };
const runtime = async (prompt, agent, ctx) => {
  spy.calls.push({ agent: agent.id, prompt: String(prompt), mcp: ctx.mcp ?? null });
  return spy.reply(agent.id, String(prompt));
};
runtime.nativeMcp = () => true;
const worker = { enqueue: (id) => { spy.enqueued.push(id); return { job: { id }, existing: false }; } };
const ctx = () => ({ db, runtime, worker, vault });

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
      const ok = (result) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })); };
      if (msg.method === 'initialize') return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'panel-falso', version: '1' } });
      if (msg.method === 'tools/list') return ok({ tools: [...READS, ...TENANT_WRITES].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) });
      return ok({ content: [{ type: 'text', text: '{}' }] });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  db.prepare("INSERT OR IGNORE INTO agents (id, name, title, department, manager_id, system_prompt, created_at) VALUES ('arquitecto', 'Arquitecto', 'Arquitecto de soluciones', 'infraestructura', 'it-manager', 'Diseñas soluciones.', 0)").run();
  const vdb = openDb(':memory:');
  migrate(vdb, fileURLToPath(new URL('../src/vault/migrations', import.meta.url)));
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  // El conector de auditorías, compartido («para todos»), como en la instalación.
  const c = registerMcp(db, { name: 'Auditorías M365 (Bandit)', spec: remoteSpec(`http://127.0.0.1:${server.address().port}/mcp`), needs: AUDIT_NEEDS, preset: AUDIT_PRESET, source: 'preset', source_id: AUDIT_PRESET, scope: 'shared' });
  const s = await setupAuditConnector(db, vault, { connectorId: c.id, values: VALUES, actor: 'test' });
  assert.equal(s.enabled, true, JSON.stringify(s.discovery));
  audit = c;
});
after(async () => { await settled(); await new Promise((r) => server.close(r)); });

let seq = 0;
function work(name = 'Agora · identidades') {
  const w = createWork(db, { projectId: 'general', name: `${name} ${++seq}`, client: 'Agora', goal: 'Migrar identidades a Entra ID', createdBy: 'ana' });
  const t = (title, assignee) => db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, work_id, created_at, updated_at) VALUES (?, ?, '', 'done', 'medium', ?, 'general', ?, ?, ?)")
    .run(randomUUID(), title, assignee, w.id, Date.now(), Date.now());
  t('Recopilar inventario de Directorio Activo de AGORA', 'sysadmin');
  t('Evaluar estado de Entra ID y licencias de Microsoft 365', 'm365');
  t('Análisis de riesgos de identidad: MFA y acceso condicional', 'seguridad');
  t('Diseñar el flujo de migración de identidades', 'arquitecto');
  return db.prepare('SELECT * FROM work_projects WHERE id = ?').get(w.id);
}
const agentMsgs = (w) => db.prepare("SELECT * FROM work_messages WHERE work_id = ? AND author_kind = 'agent' ORDER BY created_at, rowid").all(w.id);
const say = async (w, body) => { const r = postMessage(ctx(), w, { user: ADMIN, body }); await settled(w.id); return r; };

test('con @: contesta SOLO el agente nombrado; nadie añade «complementa»', async () => {
  const w = work();
  spy.reply = (id) => `Soy ${id}: lo reviso con el conector y os cuento.`;
  const r = await say(w, '@arquitecto ¿puedes probar el conector de auditoría y me dices?');
  assert.deepEqual(r.route.responders, ['arquitecto']);
  assert.deepEqual(r.route.complements, []);
  assert.deepEqual(agentMsgs(w).map((m) => m.author), ['arquitecto']);
});

test('con @ a quien aún no está en el proyecto: contesta él (no el coordinador) y pasa a ser del equipo', async () => {
  const w = work();
  spy.reply = (id) => `Soy ${id}: miro los controladores de dominio.`;
  const r = await say(w, '@Redes ¿puedes revisar la VPN de la sede?');
  assert.deepEqual(r.route.responders, ['redes']);
  assert.deepEqual(agentMsgs(w).map((m) => m.author), ['redes']);
  assert.ok(chatTeam(db, w.id).some((a) => a.id === 'redes'));
});

test('sin @: contesta UNO (el que mejor encaja) y como mucho dos; un «no es lo mío» no se publica y contesta el siguiente', async () => {
  const w = work();
  const r = routeMessage(db, w.id, '¿Cómo está el riesgo de MFA y el acceso condicional de identidad?', { previous: '' });
  assert.equal(r.responders.length, 1);
  assert.equal(r.responders[0], 'seguridad', 'quien tiene la tarea de riesgos de identidad');
  assert.ok(r.responders.length + r.complements.length <= MAX_RESPONDERS);
  assert.equal(MAX_RESPONDERS, 2);

  spy.reply = (id) => (id === 'seguridad' ? 'No conector auditorías M365 mío usar. Esto lo tiene Arquitecto.' : `Lo he revisado: el MFA está activo para administradores (${id}).`);
  await say(w, '¿Cómo está el riesgo de MFA y el acceso condicional de identidad?');
  const msgs = agentMsgs(w);
  assert.ok(msgs.length >= 1 && msgs.length <= MAX_RESPONDERS, `respuestas: ${msgs.length}`);
  assert.ok(!msgs.some((m) => m.author === 'seguridad'), 'el «no es lo mío» se borra');
  assert.ok(msgs.every((m) => !isDeflection(m.body)));
  assert.ok(msgs.every((m) => m.status === 'ok'));
});

test('relevo: si quien contesta se lo pasa por su nombre, ese compañero recoge el testigo (una vez, sin cadenas)', async () => {
  const w = work();
  spy.reply = (id) => (id === 'm365'
    ? 'Me falta permiso para lanzar una auditoría nueva. @arquitecto, ¿lo miras tú? Tienes el conector.'
    : id === 'arquitecto' ? 'Gracias por el relevo. He mirado el estado del tenant: hay 3 políticas de acceso condicional activas. @sysadmin echa un ojo.' : `Respuesta de ${id}.`);
  await say(w, '@m365 ¿me miras las políticas en el conector de auditorías?');
  const msgs = agentMsgs(w);
  assert.deepEqual(msgs.map((m) => m.author), ['m365', 'arquitecto'], 'quien recoge el relevo no llama a nadie más');
  const relevo = JSON.parse(msgs[1].meta);
  assert.equal(relevo.mode, 'relevo');
  assert.equal(relevo.from, 'm365');
  assert.ok(msgs.length <= MAX_REPLIES);
  assert.match(spy.calls.filter((c) => c.agent === 'arquitecto').at(-1).prompt, /Tu compañero Admin M365 te ha pasado/);
});

test('el agente usa sus herramientas de consulta en el turno; el conector global llega a TODOS los agentes, sin cambios en el tenant', async () => {
  const w = work();
  for (const a of chatTeam(db, w.id)) {
    const conns = agentConnectors(db, w.id, a.id);
    assert.ok(conns.some((c) => c.id === audit.id), `${a.id} ve el conector de auditorías`);
  }
  spy.calls.length = 0;
  spy.reply = () => 'He consultado el estado del tenant: todo en orden.';
  await say(w, '@seguridad mira las políticas en el conector de auditorías');
  const call = spy.calls.find((c) => c.agent === 'seguridad');
  assert.ok(call.mcp, 'la llamada lleva herramientas');
  const names = call.mcp.allowedTools.join(' ');
  for (const n of READS) assert.match(names, new RegExp(n));
  for (const n of TENANT_WRITES) assert.doesNotMatch(names, new RegExp(`__${n}\\b`), `${n} nunca va directo`);
  assert.match(call.prompt, /Sistemas reales de la empresa que puedes usar/);
  assert.match(call.prompt, /Auditorías M365/);
  assert.doesNotMatch(call.prompt, /No uses herramientas/);
});

test('del chat a una tarea: «TAREA: …» crea la tarea en el proyecto, asignada a quien la pide, en cola y enlazada', async () => {
  const w = work();
  spy.enqueued.length = 0;
  spy.reply = () => 'Me pongo con ello y os cuento.\nTAREA: Revisar políticas de acceso condicional de AGORA — comparar las políticas del tenant con el diseño';
  await say(w, '@seguridad revisa todas las políticas de acceso condicional y prepárame un resumen');
  const [m] = agentMsgs(w);
  const meta = JSON.parse(m.meta);
  assert.ok(meta.task, 'la respuesta enlaza la tarea');
  assert.ok(!m.body.includes('TAREA:'));
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(meta.task.id);
  assert.equal(t.work_id, w.id);
  assert.equal(t.assignee_id, 'seguridad');
  assert.equal(t.title, 'Revisar políticas de acceso condicional de AGORA');
  assert.deepEqual(spy.enqueued, [t.id]);
  assert.equal(meta.task.queued, true);
});

test('español natural: ningún texto de los agentes pide un estilo telegráfico, y lo guardado tal cual el texto antiguo se pone al día', () => {
  const TERSE = /caveman|cavern|telegr[aá]fic[oa] y|sin art[ií]culos|de forma concisa|habla(r)? comprimido/i;
  for (const e of PROMPTS.values()) assert.doesNotMatch(e.text.replace(/sin estilo telegráfico|breve no significa telegráfico/gi, ''), TERSE, e.id);
  assert.match(getPrompt(db, 'agentes.preambulo'), /español natural y correcto, con frases completas/);
  assert.match(getPrompt(db, 'equipo.actitud'), /Me pongo con ello/);
  for (const id of ['proyecto.chat.responder', 'proyecto.chat.complemento', 'proyecto.chat.privado']) assert.doesNotMatch(getPrompt(db, id), /No uses herramientas/, id);
  // Una versión guardada que es el texto de fábrica antiguo deja de regir; una editada por una persona se respeta.
  recordVersion(db, 'proyecto.chat.responder', LEGACY_DEFAULTS['proyecto.chat.responder'][0], { author: 'root' });
  const edited = `${LEGACY_DEFAULTS['proyecto.chat.complemento'][0]}\nY sé amable.`;
  recordVersion(db, 'proyecto.chat.complemento', edited, { author: 'root' });
  assert.deepEqual(refreshStaleDefaults(db), ['proyecto.chat.responder']);
  assert.match(getPrompt(db, 'proyecto.chat.responder', { agente: 'A', proyecto: 'P', persona: 'p', dirigido: 'x', palabras: '1' }), /HAZLO ahora/);
  assert.equal(getPrompt(db, 'proyecto.chat.complemento'), edited);
});

test('piezas: «no es lo mío», relevo y tarea', () => {
  assert.equal(isDeflection('No eso lo tiene Arquitecto, aún no reportó uso. Yo no toco herramientas en esta conversación.'), true);
  assert.equal(isDeflection('No tengo conector auditorías M365 yo.'), true);
  assert.equal(isDeflection('No tengo ese conector; @arquitecto, ¿lo miras tú?', { handoff: true }), false);
  assert.equal(isDeflection('He revisado las 12 políticas: 3 no exigen MFA a los administradores.'), false);
  assert.deepEqual(taskOf('Vale.\nTAREA: Revisar X — mirar Y').task, { title: 'Revisar X', description: 'mirar Y' });
  assert.equal(taskOf('Sin tarea').task, null);
});

test('lista de herramientas guardada en Cerebro: solo manda sobre los conectores que conocía; los que llegan después entran', async () => {
  const has = (agentId) => agentConnectors(db, null, agentId, 'general').some((c) => c.id === audit.id);
  const hasMcp = (agentId) => restrictMcp({ servers: [{ id: audit.id, slug: 'a', tools: [{ name: READS[0] }] }], index: new Map([[`mcp__a__${READS[0]}`, { connector_id: audit.id, tool: READS[0] }]]), allowedTools: [`mcp__a__${READS[0]}`], config: '{"mcpServers":{"a":{}}}' }, getSettings(db, agentId)).allowedTools.length > 0;
  // Guardada antes de que existiera el conector (con los conectores que conocía): el conector nuevo llega con su política.
  recordVersion(db, 'settings.soporte-n1', JSON.stringify({ model: 'default', effort: 'default', tools: [], known: ['conector-viejo'], max_usd: null }), { author: 'test' });
  assert.ok(has('soporte-n1'));
  assert.ok(hasMcp('soporte-n1'));
  // Listas de antes de este cambio (sin «known»): cuenta la fecha; lo creado después de guardarla entra.
  const vid = recordVersion(db, 'settings.soporte-n2', JSON.stringify({ model: 'default', effort: 'default', tools: [], max_usd: null }), { author: 'test' });
  db.prepare('UPDATE prompt_versions SET created_at = 1 WHERE id = ?').run(vid);
  assert.ok(has('soporte-n2'));
  // Guardada con el conector ya disponible y sin marcar ninguna de sus herramientas: exclusión explícita, se respeta.
  saveSettings(db, 'docs', { tools: [] }, { author: 'test' });
  assert.ok(getSettings(db, 'docs').known.includes(audit.id));
  assert.ok(!has('docs'));
  assert.ok(!hasMcp('docs'));
  // Y si marca una, solo esa.
  saveSettings(db, 'docs', { tools: [`${audit.id}:${READS[1]}`] }, { author: 'test' });
  assert.deepEqual(agentConnectors(db, null, 'docs', 'general').find((c) => c.id === audit.id).tools, [READS[1]]);
});
