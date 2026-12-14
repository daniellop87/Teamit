// Proyectos de trabajo (src/work.js) y reconocimientos a los agentes (src/agent_feedback.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { mockRuntime, runTicket } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { backfillWork, detectClient, extractNotes, workDetail, workName, workState } from '../src/work.js';
import { feedbackPromptLines, giveFeedback } from '../src/agent_feedback.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const block = (list) => '```acciones\n' + JSON.stringify(list) + '\n```';
const PANEL = '```panel\n' + JSON.stringify({ componentes: [
  { tipo: 'resumen', texto: 'Inventario AD de AGORA armado con CMDB y BookStack; roles FSMO sin confirmar.' },
  { tipo: 'estado', nivel: 'aviso', titulo: 'Posible DC con FSMO sin backup', motivo: 'W2012R2AGORADC inactivo hace 2 meses' },
  { tipo: 'checklist', titulo: 'Huecos', items: [{ texto: 'Confirmar FSMO', hecho: false }, { texto: 'Leer CMDB', hecho: true }] },
  { tipo: 'riesgos', items: [{ texto: 'DC 2012 R2 fuera de soporte', nivel: 'alto' }, { texto: 'Fuentes contradictorias', nivel: 'medio' }] },
] }) + '\n```';
const MEMORIA = '```memoria\n' + JSON.stringify([{ kind: 'hecho', title: 'AGORA: conflicto FSMO', body: 'CMDB y BookStack no coinciden', tags: ['agora'] }, { kind: 'decision', title: 'Destino híbrido', body: 'Se decide Entra Connect' }]) + '\n```';
const REPORT = `## Inventario de Directorio Activo — AGORA\n\n${'Texto del informe con datos. '.repeat(30)}\n\n${PANEL}\n\n${MEMORIA}`;

let db, base, server, root, ana, ben, A;
const spy = { reply: null, prompts: [] };
const runtime = async (prompt, agent, ctx) => {
  if (String(prompt).startsWith('[[CHAT]]')) return spy.reply ?? mockRuntime(prompt, agent, ctx);
  spy.prompts.push({ agent: agent.id, prompt });
  if (agent.id === 'sysadmin' && !/Consulta de/.test(prompt) && !spy.asked) {
    spy.asked = true;
    return `${REPORT}\n\n\`\`\`mensaje\n${JSON.stringify([{ to: 'soporte-n2', body: 'Ejecuta netdom query fsmo en SRVDCAG01', kind: 'consulta', wait: true }])}\n\`\`\``;
  }
  return REPORT;
};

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
const until = async (fn, ms = 6000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return false;
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member'], ['carla', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, runtime, settings: { runtime: 'mock' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); ana = await login('ana'); ben = await login('ben');
  A = (await root.call('POST', '/api/projects', { name: 'Clientes' })).data;
  await root.call('POST', `/api/projects/${A.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }, { username: 'ben', role: 'member' }] });
});
after(() => { server.worker?.shutdown(100); server.closeAllConnections(); server.close(); });

/* ---------- piezas puras ---------- */

test('cliente y nombre: la palabra en mayúsculas que se repite en las tareas (no una sigla técnica)', () => {
  const titles = ['Estudio migración identidades AGORA a Entra ID', 'Recopilar inventario AD actual de AGORA', 'Evaluar estado Entra ID y requisitos MFA AGORA', 'Inventario dispositivos Intune AGORA'];
  assert.equal(detectClient(titles), 'Agora');
  assert.equal(detectClient(['Revisar MFA y VPN', 'Copias del NAS']), '');
  assert.equal(workName({ title: titles[0], client: 'Agora' }), 'Agora · Estudio migración identidades a Entra ID');
  assert.equal(workName({ title: 'Plan de copias', client: '' }), 'Plan de copias');
});

test('reflexiones y hallazgos: sale de lo que el agente entrega (panel y memoria), nunca de su razonamiento', () => {
  const notes = extractNotes(REPORT);
  const kinds = notes.map((n) => n.kind);
  assert.ok(kinds.includes('resumen') && kinds.includes('hallazgo') && kinds.includes('riesgo') && kinds.includes('pendiente') && kinds.includes('decision'));
  assert.equal(notes.find((n) => n.kind === 'riesgo' && n.level === 'alto').title, 'DC 2012 R2 fuera de soporte');
  assert.match(notes.find((n) => n.kind === 'pendiente').body, /Confirmar FSMO/);
  assert.doesNotMatch(notes.find((n) => n.kind === 'pendiente').body, /Leer CMDB/, 'lo hecho no queda pendiente');
  // Sin panel ni memoria: el primer párrafo con contenido, como resumen.
  const plain = extractNotes('## Título\n\nHe revisado los backups de las dos sedes y todos terminan bien desde el lunes.\n\nMás texto.');
  assert.equal(plain.length, 1);
  assert.equal(plain[0].kind, 'resumen');
  assert.match(plain[0].body, /backups de las dos sedes/);
});

test('estado del encargo: planificando, en marcha, bloqueado, te espera, en revisión y terminado', () => {
  const t = (status, extra = {}) => ({ status, ...extra });
  assert.equal(workState({ tickets: [] }).state, 'planning');
  assert.equal(workState({ tickets: [t('todo'), t('todo')] }).state, 'planning');
  assert.equal(workState({ tickets: [t('todo', { running: true }), t('todo')] }).state, 'in_progress');
  assert.equal(workState({ tickets: [t('todo', { ran: true }), t('todo')] }).state, 'in_progress', 'ya hay trabajo hecho');
  assert.equal(workState({ tickets: [t('blocked'), t('in_progress')] }).state, 'blocked');
  assert.equal(workState({ tickets: [t('blocked'), t('todo')], questions: 1 }).state, 'waiting', 'lo que necesita a la persona va primero');
  assert.equal(workState({ tickets: [t('review'), t('done')] }).state, 'review');
  const done = workState({ tickets: [t('done'), t('done')] });
  assert.equal(done.state, 'done');
  assert.equal(done.progress, 100);
  const mid = workState({ tickets: [t('done'), t('review'), t('in_progress'), t('todo')] });
  assert.equal(mid.progress, Math.round(((1 + 0.6 + 0.5) / 4) * 100), "en revisión no es hecha");
  assert.equal(mid.counts.total, 4);
});

/* ---------- del chat al proyecto ---------- */

let work = null;
test('aprobar un plan de equipo del chat crea el proyecto de trabajo y engancha tareas, consultas y hallazgos', async () => {
  spy.reply = 'Monto el equipo.\n\n' + block([{ type: 'create_tickets', title: 'Estudio migración identidades AGORA a Entra ID', tickets: [
    { title: 'Recopilar inventario AD actual de AGORA', description: 'Inventario', assignee_id: 'sysadmin', priority: 'high' },
    { title: 'Evaluar estado Entra ID AGORA', description: 'Tenant', assignee_id: 'm365', priority: 'high' },
    { title: 'Análisis riesgos identidad AGORA', description: 'Riesgos', assignee_id: 'seguridad', priority: 'high' },
  ] }]);
  const conv = (await ana.call('POST', '/api/chat', { project_id: A.id })).data.conversation;
  await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: 'monta el equipo necesario para hacer el estudio y diseño de migración de los equipos a entra id de Agora' });
  const c = await idle(ana, conv.id);
  const done = await ana.call('POST', `/api/chat/actions/${c.actions[0].id}/apply`);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const r = done.data.result;
  assert.ok(r.work_id, 'el resultado lleva el proyecto («Ver proyecto»)');
  work = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(r.work_id);
  assert.equal(work.name, 'Agora · Estudio migración identidades a Entra ID');
  assert.equal(work.client, 'Agora');
  assert.equal(work.project_id, A.id);
  assert.equal(work.created_by, 'ana');
  assert.match(work.goal, /monta el equipo necesario/);
  assert.ok(r.ticket_ids.every((id) => db.prepare('SELECT work_id FROM tickets WHERE id = ?').get(id).work_id === work.id));

  // El equipo trabaja: la consulta del Sysadmin a Soporte N2 también es del proyecto, y lo que entregan pasa a hallazgos.
  assert.ok(await until(() => db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status = 'succeeded'").get().n >= 3), 'trabajaron las tres tareas');
  assert.ok(await until(() => db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE work_id = ? AND parent_id IS NOT NULL AND title LIKE 'Consulta de%'").get(work.id).n === 1), 'la consulta cuelga del proyecto');
  // Soporte N2 responde la consulta (el latido no corre en las pruebas): su ejecución también cuenta en el proyecto.
  const consulta = db.prepare("SELECT id FROM tickets WHERE work_id = ? AND title LIKE 'Consulta de%'").get(work.id).id;
  await runTicket(db, runtime, consulta);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM work_notes WHERE work_id = ? AND agent_id = 'soporte-n2'").get(work.id).n > 0);
  const d = (await ana.call('GET', `/api/work/${work.id}`)).data;
  assert.equal(d.name, work.name);
  assert.equal(d.tasks.length, 4);
  assert.equal(d.tasks.find((t) => t.kind === 'consulta').asked_by, 'Sysadmin');
  assert.ok(d.team.find((m) => m.id === 'it-manager' && m.lead), 'el IT Manager coordina');
  assert.ok(['sysadmin', 'm365', 'seguridad', 'soporte-n2'].every((id) => d.team.some((m) => m.id === id)));
  assert.ok(d.insights.some((n) => n.kind === 'riesgo' && n.level === 'alto' && n.agent));
  assert.ok(d.deliverables.some((x) => x.kind === 'documento' && x.title === 'Inventario de Directorio Activo — AGORA'));
  assert.ok(['in_progress', 'review', 'waiting', 'done'].includes(d.state));
  assert.ok(d.feed.some((x) => x.kind === 'consulta'));
  assert.equal(d.can_feedback, true);
  const doc = (await ana.call('GET', `/api/work/${work.id}/docs/${d.deliverables.find((x) => x.kind === 'documento').run_id}`)).data;
  assert.doesNotMatch(doc.body, /```(panel|memoria|mensaje)/, 'el documento va sin los bloques del protocolo');

  const list = (await ana.call('GET', `/api/work?project_id=${A.id}`)).data;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, work.id);
  assert.ok(typeof list[0].progress === 'number' && list[0].label);

  // Otro plan en la misma conversación se suma al mismo proyecto (aunque sea una sola tarea).
  spy.reply = 'Una más.\n\n' + block([{ type: 'create_tickets', title: 'Revisar dispositivos', tickets: [{ title: 'Inventario Intune AGORA', description: 'x', assignee_id: 'redes', priority: 'medium' }] }]);
  await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: 'añade también el inventario de dispositivos, por favor' });
  const c2 = await idle(ana, conv.id);
  const more = await ana.call('POST', `/api/chat/actions/${c2.actions.find((a) => a.status === 'proposed').id}/apply`);
  assert.equal(more.data.result.work_id, work.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_projects').get().n, 1);
});

test('una tarea suelta en una conversación sin encargo no crea proyecto', async () => {
  spy.reply = 'Hecho.\n\n' + block([{ type: 'create_tickets', title: 'Una cosa', tickets: [{ title: 'Revisar la impresora', description: 'x', assignee_id: 'soporte-n1', priority: 'low' }] }]);
  const conv = (await ana.call('POST', '/api/chat', { project_id: A.id })).data.conversation;
  await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: 'la impresora de la segunda planta no imprime en color' });
  const c = await idle(ana, conv.id);
  const done = await ana.call('POST', `/api/chat/actions/${c.actions[0].id}/apply`);
  assert.equal(done.data.result.work_id, undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_projects').get().n, 1);
});

/* ---------- reconocer y ajustar ---------- */

test('permisos: solo quien pidió el encargo o un administrador reconocen o ajustan; quien no lo ve, ni lo encuentra', async () => {
  const carla = await login('carla');
  assert.equal((await carla.call('GET', `/api/work/${work.id}`)).status, 404, 'sin acceso al proyecto, no existe');
  assert.equal((await carla.call('POST', `/api/work/${work.id}/feedback`, { agent_id: 'sysadmin', kind: 'gracias' })).status, 404);
  assert.equal((await ben.call('GET', `/api/work/${work.id}`)).status, 200, 'otro miembro lo ve');
  assert.equal((await ben.call('GET', `/api/work/${work.id}`)).data.can_feedback, false);
  const no = await ben.call('POST', `/api/work/${work.id}/feedback`, { agent_id: 'sysadmin', kind: 'gracias' });
  assert.equal(no.status, 403);
  assert.equal((await ben.call('POST', '/api/feedback', { agent_id: 'sysadmin', kind: 'gracias' })).status, 403, 'fuera de un encargo, solo administradores');
  assert.equal((await ben.call('PATCH', `/api/work/${work.id}`, { name: 'Otro' })).status, 403);
  const admin = await root.call('POST', `/api/work/${work.id}/feedback`, { agent_id: 'm365', kind: 'sigue_asi', note: 'Cita siempre el tenant y la fecha de lo que consultas' });
  assert.equal(admin.status, 201);
  assert.equal((await ben.call('DELETE', `/api/feedback/${admin.data.id}`)).status, 403, 'lo borra quien lo dijo o un administrador');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_feedback').get().n, 1);
});

test('dar las gracias y ajustar: se guarda, el agente lo agradece en la actividad (no en la Bandeja) y entra en su prompt', async () => {
  const d = (await ana.call('GET', `/api/work/${work.id}`)).data;
  const task = d.tasks.find((t) => t.assignee_id === 'sysadmin' && t.kind === 'tarea');
  const ok = await ana.call('POST', `/api/work/${work.id}/feedback`, { agent_id: 'sysadmin', kind: 'gracias', note: 'Contrastar CMDB con BookStack y marcar las contradicciones', target_kind: 'ticket', target_id: task.id });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.target_title, task.title);
  const risk = d.insights.find((n) => n.kind === 'riesgo' && n.agent_id === 'sysadmin');
  assert.equal((await ana.call('POST', `/api/work/${work.id}/feedback`, { agent_id: 'sysadmin', kind: 'sigue_asi', target_kind: 'note', target_id: risk.id })).status, 201);
  assert.equal((await ana.call('POST', `/api/work/${work.id}/feedback`, { agent_id: 'sysadmin', kind: 'ajuste', note: '' })).status, 400, 'un ajuste dice qué cambiar');
  const adj = await ana.call('POST', `/api/work/${work.id}/feedback`, { agent_id: 'sysadmin', kind: 'ajuste', note: 'Pon los riesgos al principio del informe, antes del inventario' });
  assert.equal(adj.status, 201);

  const after = (await ana.call('GET', `/api/work/${work.id}`)).data;
  assert.ok(after.feed.some((x) => x.kind === 'acuse' && x.agent_id === 'sysadmin' && /Contrastar CMDB/.test(x.text)), 'el agente lo agradece en la actividad');
  assert.ok(after.feed.some((x) => x.kind === 'acuse' && /A partir de ahora: Pon los riesgos/.test(x.text)));
  assert.equal(after.tasks.find((t) => t.id === task.id).liked, true);
  assert.equal(after.insights.find((n) => n.id === risk.id).liked, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM learning_items WHERE type = 'nota' AND key LIKE 'feedback:%'").get().n, 4, 'queda en el diario, sin avisos');

  // La ficha del agente: reconocimientos, lo que le gusta y ajustes, con cuándo.
  const prof = (await ben.call('GET', '/api/feedback?agent_id=sysadmin')).data;
  assert.equal(prof.reconocimientos.length, 1);
  assert.equal(prof.gusta.length, 1);
  assert.equal(prof.ajustes.length, 1);
  assert.ok(prof.ajustes[0].created_at);
  assert.equal(prof.ajustes[0].can_edit, false, 'ben no lo dijo');

  // Entra en sus próximas ejecuciones por el bloque de Cerebro.
  const lines = feedbackPromptLines(db, 'sysadmin').join('\n');
  assert.match(lines, /Lo que ana valora de tu trabajo/);
  assert.match(lines, /Contrastar CMDB con BookStack/);
  assert.match(lines, /Ajustes que te ha pedido ana/);
  assert.match(lines, /Pon los riesgos al principio/);
  assert.deepEqual(feedbackPromptLines(db, 'redes'), [], 'a quien nadie le ha dicho nada, nada');
  const tid = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'Nueva revisión', '', 'todo', 'low', 'sysadmin', ?, 1, 1)").run(tid, A.id);
  spy.prompts = [];
  await until(() => !db.prepare("SELECT 1 AS x FROM runs WHERE agent_id = 'sysadmin' AND status = 'running'").get());
  await runTicket(db, runtime, tid);
  const p = spy.prompts.find((x) => x.agent === 'sysadmin').prompt;
  assert.match(p, /Pon los riesgos al principio del informe/);
  assert.match(p, /Contrastar CMDB con BookStack/);

  // Editarlo y olvidarlo: lo olvidado ya no entra.
  assert.equal((await ana.call('PATCH', `/api/feedback/${adj.data.id}`, { note: 'Resume los riesgos en tres líneas al principio' })).status, 200);
  assert.match(feedbackPromptLines(db, 'sysadmin').join('\n'), /tres líneas/);
  assert.equal((await ana.call('DELETE', `/api/feedback/${adj.data.id}`)).status, 200);
  assert.doesNotMatch(feedbackPromptLines(db, 'sysadmin').join('\n'), /tres líneas/);
});

/* ---------- relleno de lo que ya había ---------- */

test('relleno: el plan de equipo ya aprobado (como el de Agora) pasa a tener su proyecto, con consultas y hallazgos, una sola vez', () => {
  const x = openDb(':memory:');
  migrate(x);
  seedDefaultTeam(x);
  const now = 1_797_161_000_000;
  x.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'admin', 'x', 'admin', 1)").run();
  x.prepare("INSERT INTO chat_conversations (id, title, project_id, created_by, status, created_at, updated_at) VALUES ('c1', 'monta el equipo', 'general', 'admin', 'idle', ?, ?)").run(now, now);
  const msg = (id, role, body, at) => x.prepare('INSERT INTO chat_messages (id, conversation_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)').run(id, 'c1', role, body, at);
  msg('m1', 'user', 'monta el equipo necesario para hacer el estudio y diseño de migración de los equipos a entra id de Agora, estos tienen ahora mismo un directorio activo', now);
  msg('m2', 'assistant', 'Propongo…', now + 1);
  msg('m3', 'user', 'adelante', now + 2);
  msg('m4', 'assistant', 'Hecho', now + 3);
  const ids = ['t1', 't2', 't3'];
  const titles = ['Recopilar inventario AD actual de AGORA', 'Evaluar estado Entra ID y requisitos autenticación AGORA', 'Diseñar flujo migración identidades AGORA'];
  ids.forEach((id, i) => x.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at, origin) VALUES (?, ?, '', 'todo', 'high', ?, 'general', ?, ?, 'chat')").run(id, titles[i], ['sysadmin', 'm365', 'redes'][i], now + 10, now + 10));
  x.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, parent_id, project_id, created_at, updated_at) VALUES ('t4', 'Consulta de Sysadmin: netdom', '', 'done', 'high', 'soporte-n2', 't1', 'general', ?, ?)").run(now + 20, now + 20);
  x.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, parent_id, project_id, created_at, updated_at) VALUES ('t5', 'Consulta de Soporte N2: netdom', '', 'in_progress', 'high', 'sysadmin', 't4', 'general', ?, ?)").run(now + 30, now + 30);
  x.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, output, started_at, finished_at) VALUES ('r1', 't1', 'sysadmin', 'succeeded', ?, ?, ?)").run(REPORT, now + 11, now + 15);
  x.prepare(`INSERT INTO chat_actions (id, conversation_id, message_id, kind, title, payload, status, result, error, created_at, decided_at, decided_by, note)
    VALUES ('a1', 'c1', 'm4', 'create_tickets', 'Estudio migración identidades AGORA a Entra ID', '{"tickets":[]}', 'applied', ?, '', ?, ?, 'admin', '')`).run(JSON.stringify({ ticket_ids: ids, project_id: 'general', started: 3 }), now + 3, now + 9);
  // Y una tarea suelta de otra conversación, que no es trabajo de equipo.
  x.prepare("INSERT INTO chat_conversations (id, title, project_id, created_by, status, created_at, updated_at) VALUES ('c2', 'impresora', 'general', 'admin', 'idle', ?, ?)").run(now, now);
  x.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at, origin) VALUES ('s1', 'Impresora', '', 'todo', 'low', 'soporte-n1', 'general', ?, ?, 'chat')").run(now, now);
  x.prepare(`INSERT INTO chat_actions (id, conversation_id, message_id, kind, title, payload, status, result, error, created_at, note)
    VALUES ('a2', 'c2', 'm1', 'create_tickets', 'Impresora', '{"tickets":[]}', 'applied', '{"ticket_ids":["s1"]}', '', ?, '')`).run(now);

  assert.equal(backfillWork(x, { now }), 1);
  const w = x.prepare('SELECT * FROM work_projects').get();
  assert.equal(w.name, 'Agora · Estudio migración identidades a Entra ID');
  assert.equal(w.client, 'Agora');
  assert.equal(w.origin, 'backfill');
  assert.equal(w.created_by, 'admin');
  assert.match(w.goal, /^monta el equipo necesario/, 'el objetivo es lo que pidió, no el «adelante»');
  assert.deepEqual(x.prepare('SELECT id FROM tickets WHERE work_id = ? ORDER BY id').all(w.id).map((r) => r.id), ['t1', 't2', 't3', 't4', 't5'], 'con las consultas encadenadas');
  assert.equal(x.prepare("SELECT work_id FROM tickets WHERE id = 's1'").get().work_id, null);
  assert.equal(JSON.parse(x.prepare("SELECT result FROM chat_actions WHERE id = 'a1'").get().result).work_id, w.id, 'el chat ya enseña «Ver proyecto»');
  assert.ok(x.prepare("SELECT COUNT(*) AS n FROM work_notes WHERE work_id = ? AND kind = 'riesgo'").get(w.id).n >= 2);
  const d = workDetail(x, w.id, { user: { username: 'admin', role: 'admin' } });
  assert.equal(d.state, 'in_progress');
  assert.equal(d.tasks.find((t) => t.id === 't5').kind, 'consulta');
  assert.ok(d.next_step);
  assert.equal(backfillWork(x, { now }), 0, 'una sola vez');
  assert.equal(backfillWork(x, { now, force: true }), 0, 'aunque se fuerce, no duplica');
  assert.equal(x.prepare('SELECT COUNT(*) AS n FROM work_projects').get().n, 1);
});

test('giveFeedback directo: el tipo y el agente se validan', () => {
  const admin = { id: null, username: 'root', role: 'admin' };
  assert.throws(() => giveFeedback(db, admin, { agent_id: 'sysadmin', kind: 'otra' }), /gracias/);
  assert.throws(() => giveFeedback(db, admin, { agent_id: 'no-existe', kind: 'gracias' }), /Agente no encontrado/);
  const f = giveFeedback(db, admin, { agent_id: 'redes', kind: 'gracias' });
  assert.equal(f.work_id, null);
  assert.match(feedbackPromptLines(db, 'redes').join('\n'), /Te ha dado las gracias una vez/);
});
