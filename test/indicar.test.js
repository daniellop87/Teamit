// «Indicar cómo hacerlo»: el caso de Agora. El Especialista Intune pedía acceso OAuth a Microsoft 365 para ver la
// inscripción de dispositivos, Autopilot, cumplimiento y licencias; la ruta buena es la CMDB y, si a la CMDB le falta algo,
// que se lo pida a la persona para añadirlo. Todo con conectores, vault y runtime de mentira: nunca se llama a nada real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { makeAccess } from '../src/access.js';
import { createWork } from '../src/work.js';
import { runTicket } from '../src/runner.js';
import { buildInbox } from '../src/inbox.js';
import { feedbackPromptLines, agentFeedback } from '../src/agent_feedback.js';
import { loadRequest, redirectRequest, requestOptions, sourcesFor, toolsFromText } from '../src/indicar.js';
import { listRoutes, matchRoute, revokeRoute, updateRoute } from '../src/rutas.js';
import { ingestToolRequests, markGapAdded, parseToolRequests, publicRequest, requestSpec } from '../src/hub_requests.js';
import { addNative, CMDB_TOOLS } from './helpers/native-connectors.mjs';

process.env.TEAMIT_REQUIRE_AUDIT = '0';

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  return db;
}
function user(db, username, role = 'member') {
  const id = randomUUID();
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, 'x', ?, ?)").run(id, username, role, Date.now());
  return { id, username, role };
}
function seed(db) {
  const now = Date.now();
  db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at, audit_status) VALUES ('clientes', 'Clientes', ?, 'waived')").run(now);
  const cmdb = addNative(db, 'Bandit CMDB', CMDB_TOOLS);
  const w = createWork(db, { projectId: 'clientes', name: 'Agora · Estudio migración a Entra ID', client: 'Agora', goal: 'Estudio de la migración de los equipos a Entra ID', createdBy: 'ana' });
  return { cmdb, w };
}
function addTicket(db, workId, { title = 'Confirmar inscripción de dispositivos y licencias M365 de AGORA', assignee = 'm365', status = 'in_progress' } = {}) {
  const id = randomUUID();
  const now = Date.now();
  db.prepare('INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, work_id, created_at, updated_at) VALUES (?, ?, \'\', ?, \'medium\', ?, \'clientes\', ?, ?, ?)').run(id, title, status, assignee, workId, now, now);
  return id;
}
/** Un vault de mentira con peticiones de credenciales (sin valores). */
function fakeVault() {
  const reqs = [];
  const v = {
    asked: 0, grants: [],
    list: () => [], usage: () => ({}), oauthAttention: () => [],
    requests: ({ status } = {}) => reqs.filter((q) => !status || q.status === status),
    request: (id) => reqs.find((q) => q.id === id) ?? null,
    createRequest: (o) => { v.asked += 1; const id = `req-${v.asked}`; reqs.push({ id, secret_id: null, secret_name: null, wanted: o.secret, agent_id: o.agent_id, project_id: o.project_id, ticket_id: o.ticket_id, reason: o.reason, status: 'pending', created_at: Date.now() }); return id; },
    decideRequest: (id, decision, o) => { const q = reqs.find((x) => x.id === id); if (decision === 'approve') v.grants.push(id); q.status = decision === 'approve' ? 'approved' : 'rejected'; q.note = o.note; return q; },
    forRun: async () => ({ used: [], errors: [], withheld: [], env: {}, dir: null, cleanup() {}, redact: (t) => t }),
  };
  return v;
}
const fakeWorker = () => { const w = { queued: [] }; w.enqueue = (tid) => { w.queued.push(tid); return { job: { id: `job-${w.queued.length}` }, existing: false }; }; return w; };
const call = (connector_name, tool) => ({ connector_name, tool, status: 'ok', write: false, arguments: '{}', preview: '{}' });

const AGORA_ASK = { secret: 'microsoft-365-oauth', reason: 'Acceso lectura Microsoft 365/Entra ID AGORA (admin centre o Graph): confirmar inscripción de dispositivos, perfiles Autopilot, políticas de cumplimiento y licenciamiento actuales; la CMDB no tiene estos datos' };

/* ---------------------------------------------------------------- redirigir */

test('indicar cómo hacerlo: cierra la petición sin conceder, devuelve la tarea con la indicación y lo cuenta en el proyecto', async () => {
  const db = freshDb();
  const { w } = seed(db);
  const admin = user(db, 'dani', 'admin');
  const tid = addTicket(db, w.id);
  const vault = fakeVault();
  const qid = vault.createRequest({ agent_id: 'm365', project_id: 'clientes', ticket_id: tid, ...AGORA_ASK });
  const worker = fakeWorker();
  const opts = requestOptions(db, { vault }, admin, makeAccess(db, admin), 'secret', qid);
  assert.equal(opts.agent.id, 'm365');
  assert.equal(opts.topic.id, 'm365');
  const cmdbPick = opts.sources.find((s) => s.id === 'cmdb');
  assert.equal(cmdbPick.pick, 'Usa la CMDB');
  assert.ok(cmdbPick.suggested.includes('cmdb_api_endpoints'), 'para M365 sugiere la API de la CMDB');

  const r = await redirectRequest(db, { vault, worker }, admin, makeAccess(db, admin), 'secret', qid, {
    instruction: 'Usa la CMDB: los datos de M365, Entra e Intune están en su API', remember: false,
  });
  assert.equal(vault.request(qid).status, 'rejected', 'cerrada');
  assert.match(vault.request(qid).note, /^Redirigida: Usa la CMDB/);
  assert.equal(vault.grants.length, 0, 'no se concede nada ni se crea credencial');
  assert.equal(r.route, null);
  assert.deepEqual(worker.queued, [tid], 'la tarea vuelve a la cola');
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(tid).status, 'todo');
  const c = db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'humano'").get(tid).body;
  assert.match(c, /dani no te concede lo que pedías \(acceso a microsoft-365-oauth\)/);
  assert.match(c, /Usa la CMDB/);
  assert.match(c, /Bandit CMDB/, 'las herramientas que nombra la indicación');
  const feed = db.prepare("SELECT title, body FROM work_notes WHERE work_id = ? AND kind = 'coordinacion'").all(w.id);
  assert.ok(feed.some((n) => /dani indica a Especialista|dani indica a /.test(n.title) && /Usa la CMDB/.test(n.body)));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM request_redirects WHERE kind = 'secret' AND ref_id = ?").get(qid).n, 1);
  await assert.rejects(redirectRequest(db, { vault, worker }, admin, makeAccess(db, admin), 'secret', qid, { instruction: 'otra vez' }), /ya está decidido/);
});

test('las peticiones antiguas (de antes de 0.3.49) también tienen «Indicar cómo hacerlo» y no se cierran solas; el agente sale como «Agente»', () => {
  const db = freshDb();
  const { w } = seed(db);
  const admin = user(db, 'dani', 'admin');
  const tid = addTicket(db, w.id);
  const vault = fakeVault();
  const qid = vault.createRequest({ agent_id: 'm365', project_id: 'clientes', ticket_id: tid, ...AGORA_ASK });
  vault.request(qid).created_at = Date.now() - 86_400_000; // ayer
  const box = buildInbox(db, admin, makeAccess(db, admin), Date.now(), { vault });
  const it = box.items.find((x) => x.kind === 'access');
  assert.ok(it, 'sigue en la Bandeja');
  assert.equal(vault.request(qid).status, 'pending');
  const how = it.actions.find((a) => a.id === 'howto');
  assert.deepEqual(how.howto, { kind: 'secret', id: qid });
  assert.equal(how.path, `#/indicar/secret/${qid}`);
  assert.equal(it.who.kind, 'agent', 'quien pide es un agente');
  assert.equal(it.who.name, db.prepare("SELECT name FROM agents WHERE id = 'm365'").get().name);
  // Y en la pantalla: el agente es «Agente» (facets.agent), nunca «Persona».
  const ctx = vm.createContext({ window: {}, document: {}, setTimeout, console });
  for (const f of ['../desktop/ui/inbox.js', '../desktop/ui/app/bandeja_vistas.js']) vm.runInContext(readFileSync(new URL(f, import.meta.url), 'utf8'), ctx, { filename: f });
  const f = ctx.window.BandejaVistas.facets(it, { now: Date.now() });
  assert.equal(f.agent, true);
  const src = readFileSync(new URL('../desktop/ui/app/bandeja_a.js', import.meta.url), 'utf8');
  assert.match(src, /'Agente'/);
  assert.match(src, /isAgentWho/);
  // Las preguntas, los planes, los cambios y las máquinas también lo llevan.
  db.prepare("INSERT INTO messages (id, ticket_id, from_agent, to_agent, kind, body, status, wait, created_at) VALUES ('m1', ?, 'm365', NULL, 'pregunta', '¿Me das acceso al tenant de Agora?', 'pending', 1, ?)").run(tid, Date.now());
  const q = buildInbox(db, admin, makeAccess(db, admin), Date.now(), { vault }).items.find((x) => x.kind === 'question');
  assert.ok(q.actions.some((a) => a.id === 'howto' && a.howto.kind === 'question'));
});

/* ---------------------------------------------------------------- recordar */

test('recordar crea la ruta y entra solo en el prompt del agente indicado; con «todos los agentes», en todos', async () => {
  const db = freshDb();
  const { w, cmdb } = seed(db);
  const admin = user(db, 'dani', 'admin');
  const vault = fakeVault();
  const worker = fakeWorker();
  const t1 = addTicket(db, w.id);
  const q1 = vault.createRequest({ agent_id: 'm365', project_id: 'clientes', ticket_id: t1, ...AGORA_ASK });
  const r = await redirectRequest(db, { vault, worker }, admin, makeAccess(db, admin), 'secret', q1, {
    instruction: 'Usa la CMDB', tools: [{ source: 'cmdb', connector_id: cmdb.id, connector: 'Bandit CMDB', tool: 'cmdb_api_endpoints' }, { source: 'cmdb', connector_id: cmdb.id, connector: 'Bandit CMDB', tool: 'cmdb_api_request' }],
    remember: true, agent_scope: 'agent', kind_scope: 'topic', ask_missing: true,
  });
  assert.ok(r.route);
  assert.equal(r.route.topic, 'm365');
  assert.equal(r.route.agent_id, 'm365');
  assert.equal(r.route.sentence, 'Para datos de Microsoft 365 / Entra ID / Intune: Usa la CMDB (cmdb_api_endpoints / cmdb_api_request). No pidas acceso ni credenciales para esto.');
  const mine = feedbackPromptLines(db, 'm365').join('\n');
  assert.match(mine, /CÓMO CONSEGUIR LOS DATOS/);
  assert.match(mine, /Usa la CMDB \(cmdb_api_endpoints \/ cmdb_api_request\)/);
  assert.match(mine, /"bloquea": true/, 'con «si falta, pídemelo», el formato para pedirlo');
  assert.doesNotMatch(feedbackPromptLines(db, 'seguridad').join('\n'), /CÓMO CONSEGUIR LOS DATOS/, 'otro agente no la recibe');
  // En su ficha («Lo que ha aprendido de vosotros») y en la lista de «Permisos recordados».
  assert.equal(agentFeedback(db, 'm365', admin).rutas.length, 1);
  assert.equal(agentFeedback(db, 'seguridad', admin).rutas.length, 0);
  assert.equal(listRoutes(db, admin).length, 1);

  // Para todos los agentes (solo un administrador).
  const t2 = addTicket(db, w.id, { assignee: 'seguridad', title: 'Revisar acceso condicional de Agora' });
  const q2 = vault.createRequest({ agent_id: 'seguridad', project_id: 'clientes', ticket_id: t2, secret: 'microsoft-365-oauth', reason: 'leer el acceso condicional del tenant' });
  const member = user(db, 'ana');
  db.prepare("INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('clientes', ?, 'manager', ?)").run(member.id, Date.now());
  await assert.rejects(redirectRequest(db, { vault, worker }, member, makeAccess(db, member), 'secret', q2, { instruction: 'Usa la CMDB', agent_scope: 'all' }), /administradores/);
  await redirectRequest(db, { vault, worker }, admin, makeAccess(db, admin), 'secret', q2, { instruction: 'Para todo lo de M365, la CMDB', agent_scope: 'all' });
  for (const a of ['seguridad', 'sysadmin', 'm365']) assert.match(feedbackPromptLines(db, a).join('\n'), /Para todo lo de M365, la CMDB/, a);
  assert.match(feedbackPromptLines(db, 'sysadmin').join('\n'), /para todos los agentes/);
  // Editable y retirable.
  const edited = updateRoute(db, admin, r.route.id, { instruction: 'Usa la CMDB y su API' });
  assert.equal(edited.instruction, 'Usa la CMDB y su API');
  revokeRoute(db, admin, r.route.id);
  assert.doesNotMatch(feedbackPromptLines(db, 'm365').join('\n'), /Usa la CMDB y su API/);
  assert.throws(() => updateRoute(db, member, r.route.id, { instruction: 'x y z' }), /Solo la cambia/);
});

/* ---------------------------------------------------------------- hacerla cumplir */

test('con la ruta recordada, la siguiente petición del mismo tipo vuelve al agente con la ruta y no llega a la Bandeja', async () => {
  const db = freshDb();
  const { w, cmdb } = seed(db);
  const admin = user(db, 'dani', 'admin');
  const vault = fakeVault();
  const t1 = addTicket(db, w.id);
  const q1 = vault.createRequest({ agent_id: 'm365', project_id: 'clientes', ticket_id: t1, ...AGORA_ASK });
  await redirectRequest(db, { vault, worker: fakeWorker() }, admin, makeAccess(db, admin), 'secret', q1, {
    instruction: 'Usa la CMDB', tools: [{ source: 'cmdb', connector_id: cmdb.id, connector: 'Bandit CMDB', tool: 'cmdb_api_request' }], remember: true,
  });
  const asked = vault.asked;
  // Otra tarea, otra petición de acceso OAuth a M365. Usó cloud_services y cmdb_api_endpoints («primero las herramientas»
  // ya no la frenaría), pero no la herramienta indicada (cmdb_api_request).
  const t2 = addTicket(db, w.id, { title: 'Perfiles Autopilot y cumplimiento de AGORA', status: 'todo' });
  const prompts = [];
  const runtime = async (prompt) => {
    prompts.push(prompt);
    return { text: `Faltan datos.\n\`\`\`acceso\n${JSON.stringify([AGORA_ASK])}\n\`\`\``, tool_calls: [call('Bandit CMDB', 'list_customers'), call('Bandit CMDB', 'cloud_services'), call('Bandit CMDB', 'cmdb_api_endpoints')] };
  };
  runtime.nativeMcp = () => true;
  const r = await runTicket(db, runtime, t2, { vault });
  assert.match(prompts[0], /CÓMO CONSEGUIR LOS DATOS/, 'la ruta está en su prompt');
  assert.equal(vault.asked, asked, 'no se crea la petición de credencial');
  assert.equal(r.bounced, 1);
  const note = db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'Teamit' ORDER BY created_at DESC").get(t2).body;
  assert.match(note, /ya te dijo cómo hacerlo/);
  assert.match(note, /Para datos de Microsoft 365 \/ Entra ID \/ Intune: Usa la CMDB \(cmdb_api_request\)/);
  const box = buildInbox(db, admin, makeAccess(db, admin), Date.now(), { vault });
  assert.equal(box.items.filter((x) => x.kind === 'access').length, 0, 'nada en la Bandeja');
  const feed = db.prepare("SELECT title FROM work_notes WHERE work_id = ? AND kind = 'coordinacion'").all(w.id);
  assert.ok(feed.some((n) => /devuelta a .* con la ruta indicada/.test(n.title)));
  assert.equal(db.prepare('SELECT uses FROM access_routes').get().uses, 1);

  // Ya usó la herramienta indicada y vuelve a pedir acceso: con «si falta, pídemelo», vuelve con eso.
  const t3 = addTicket(db, w.id, { title: 'Licencias M365 de AGORA', status: 'todo' });
  const runtime2 = async () => ({ text: `\`\`\`acceso\n${JSON.stringify([AGORA_ASK])}\n\`\`\``, tool_calls: ['list_customers', 'cloud_services', 'cmdb_api_endpoints', 'cmdb_api_request'].map((t) => call('Bandit CMDB', t)) });
  runtime2.nativeMcp = () => true;
  await runTicket(db, runtime2, t3, { vault });
  assert.equal(vault.asked, asked);
  assert.match(db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'Teamit' ORDER BY created_at DESC").get(t3).body, /Ya has usado esa herramienta: si no tiene el dato, no pidas acceso/);
  // De otro tipo (no es M365) no le afecta.
  assert.equal(matchRoute(db, { agentId: 'm365', text: 'acceso RDP al controlador de dominio' }), null);
});

test('sin ruta recordada (y habiendo usado las herramientas), la petición llega a la persona como siempre', async () => {
  const db = freshDb();
  const { w } = seed(db);
  const admin = user(db, 'dani', 'admin');
  const vault = fakeVault();
  const tid = addTicket(db, w.id, { status: 'todo' });
  const runtime = async () => ({ text: `\`\`\`acceso\n${JSON.stringify([AGORA_ASK])}\n\`\`\``, tool_calls: ['list_customers', 'cloud_services', 'cmdb_api_endpoints', 'cmdb_api_request'].map((t) => call('Bandit CMDB', t)) });
  runtime.nativeMcp = () => true;
  const r = await runTicket(db, runtime, tid, { vault });
  assert.equal(r.bounced, 0);
  assert.equal(vault.asked, 1);
  const it = buildInbox(db, admin, makeAccess(db, admin), Date.now(), { vault }).items.find((x) => x.kind === 'access');
  assert.ok(it, 'llega a la Bandeja');
  assert.ok(it.actions.some((a) => a.id === 'howto'));
});

/* ---------------------------------------------------------------- falta en la herramienta */

test('«falta en la herramienta»: un solo elemento con lo que se probó, las peticiones iguales se juntan y «Ya está añadido» devuelve las tareas', () => {
  const db = freshDb();
  const { w } = seed(db);
  const admin = user(db, 'dani', 'admin');
  const t1 = addTicket(db, w.id);
  const t2 = addTicket(db, w.id, { assignee: 'seguridad', title: 'Cumplimiento de dispositivos de AGORA' });
  const out = (probado) => `La CMDB no tiene esos datos.\n\`\`\`mejora_herramienta\n${JSON.stringify([{ conector: 'cmdb', bloquea: true, tipo: 'campo', falta: 'estado de inscripción Intune, perfiles Autopilot, políticas de cumplimiento, licencias', para: 'Agora', probado, por_que: 'sin esos datos no puedo confirmar la inscripción de los equipos' }])}\n\`\`\``;
  const parsed = parseToolRequests(out(['cloud_services', 'cmdb_api_endpoints «intune»']));
  assert.equal(parsed[0].blocking, true);
  assert.equal(parsed[0].subject, 'Agora');
  ingestToolRequests(db, out(['cloud_services', 'cmdb_api_endpoints «intune»']), { agent_id: 'm365', ticket_id: t1, project_id: 'clientes' });
  ingestToolRequests(db, out(['cmdb_api_request GET /api/v1/customers/agora/m365/devices']), { agent_id: 'seguridad', ticket_id: t2, project_id: 'clientes' });
  const rows = db.prepare('SELECT * FROM tool_requests').all();
  assert.equal(rows.length, 1, 'juntas');
  assert.equal(rows[0].occurrences, 2, 'con su cuenta');
  const p = publicRequest(db, rows[0]);
  assert.equal(p.headline, 'A la CMDB le falta: estado de inscripción Intune, perfiles Autopilot, políticas de cumplimiento, licencias para Agora');
  assert.equal(p.waiting.length, 2);
  assert.deepEqual(p.tried, ['cloud_services', 'cmdb_api_endpoints «intune»', 'cmdb_api_request GET /api/v1/customers/agora/m365/devices']);
  assert.match(requestSpec(db, rows[0].id).text, /Lo que se probó:\n- cloud_services/);

  const box = buildInbox(db, admin, makeAccess(db, admin), Date.now(), {});
  const gaps = box.items.filter((x) => x.kind === 'tool_gap');
  assert.equal(gaps.length, 1, 'un solo elemento');
  const g = gaps[0];
  assert.equal(g.title, p.headline);
  assert.ok(!g.quiet && g.interrupt, 'necesita a la persona: interrumpe');
  assert.ok(g.facts.some((f) => f.value === '2 veces'));
  assert.match(g.body, /Lo que se probó/);
  assert.deepEqual(g.actions.map((a) => a.id), ['added', 'howto', 'copy']);
  assert.ok(!box.items.some((x) => x.kind === 'mejoras_hub'), 'no se repite en el resumen tranquilo de mejoras');
  // Un miembro sin ser responsable no lo ve.
  const nobody = user(db, 'luis');
  assert.equal(buildInbox(db, nobody, makeAccess(db, nobody), Date.now(), {}).items.filter((x) => x.kind === 'tool_gap').length, 0);

  const worker = fakeWorker();
  const done = markGapAdded(db, rows[0].id, admin, { worker });
  assert.equal(done.request.status, 'hecha');
  assert.deepEqual(new Set(worker.queued), new Set([t1, t2]), 'las dos tareas vuelven a la cola');
  for (const t of [t1, t2]) {
    assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t).status, 'todo');
    assert.match(db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'humano'").get(t).body, /ya está añadido en Bandit CMDB/);
  }
  assert.equal(buildInbox(db, admin, makeAccess(db, admin), Date.now(), {}).items.filter((x) => x.kind === 'tool_gap').length, 0);
});

test('«No se puede, alternativa…»: descarta el hueco y devuelve a los agentes que esperaban la alternativa (y la recuerda)', async () => {
  const db = freshDb();
  const { w } = seed(db);
  const admin = user(db, 'dani', 'admin');
  const t1 = addTicket(db, w.id);
  ingestToolRequests(db, '```mejora_herramienta\n[{"conector":"cmdb","bloquea":true,"falta":"perfiles Autopilot de Agora","por_que":"no puedo cerrar el estudio"}]\n```', { agent_id: 'm365', ticket_id: t1, project_id: 'clientes' });
  const id = db.prepare('SELECT id FROM tool_requests').get().id;
  const worker = fakeWorker();
  const r = await redirectRequest(db, { worker }, admin, makeAccess(db, admin), 'gap', id, { instruction: 'Pídeselo al cliente en la reunión del jueves y déjalo como pendiente', remember: false });
  assert.equal(db.prepare('SELECT status FROM tool_requests WHERE id = ?').get(id).status, 'descartada');
  assert.deepEqual(worker.queued, [t1]);
  assert.match(db.prepare("SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = 'humano'").get(t1).body, /Pídeselo al cliente/);
  assert.equal(r.tickets.length, 1);
});

/* ---------------------------------------------------------------- permisos */

test('solo quien pidió el proyecto, su responsable o un administrador lo indican; las credenciales, solo administradores', async () => {
  const db = freshDb();
  const { w } = seed(db);
  const tid = addTicket(db, w.id);
  const vault = fakeVault();
  const qid = vault.createRequest({ agent_id: 'm365', project_id: 'clientes', ticket_id: tid, ...AGORA_ASK });
  db.prepare("INSERT INTO messages (id, ticket_id, from_agent, to_agent, kind, body, status, wait, created_at) VALUES ('m1', ?, 'm365', NULL, 'pregunta', '¿Me das acceso de lectura al Entra admin center de Agora?', 'pending', 1, ?)").run(tid, Date.now());
  const member = user(db, 'luis');
  db.prepare("INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('clientes', ?, 'member', ?)").run(member.id, Date.now());
  const manager = user(db, 'marta');
  db.prepare("INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('clientes', ?, 'manager', ?)").run(manager.id, Date.now());
  const owner = user(db, 'ana'); // pidió el proyecto de trabajo
  assert.throws(() => loadRequest(db, { vault }, member, makeAccess(db, member), 'question', 'm1'), (e) => e.status === 403);
  assert.throws(() => loadRequest(db, { vault }, manager, makeAccess(db, manager), 'secret', qid), (e) => e.status === 403, 'las credenciales, solo administradores');
  assert.ok(loadRequest(db, { vault }, manager, makeAccess(db, manager), 'question', 'm1'));
  assert.ok(loadRequest(db, { vault }, owner, makeAccess(db, owner), 'question', 'm1'));
  const worker = fakeWorker();
  await redirectRequest(db, { vault, worker }, owner, makeAccess(db, owner), 'question', 'm1', { instruction: 'Mira la CMDB, no el portal', remember: true });
  const m = db.prepare("SELECT status, answer FROM messages WHERE id = 'm1'").get();
  assert.equal(m.status, 'answered');
  assert.match(m.answer, /^Indicación: Mira la CMDB/);
  assert.deepEqual(worker.queued, [tid]);
  assert.equal(listRoutes(db, owner)[0].agent_id, 'm365');
  // Sin herramientas elegidas, se sacan de la indicación («la CMDB»).
  const tools = toolsFromText(sourcesFor(db, { projectId: 'clientes' }), 'Mira la CMDB, no el portal');
  assert.equal(tools[0].source, 'cmdb');
});
