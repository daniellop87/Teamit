// Equipo humano: directorio, permisos, traer técnicos de Gestión, «lo que dice Gestión», puntuación, contexto de los agentes
// y asignaciones (solo con Gestión y solo tras el «sí»). Los conectores van simulados: nunca se llama a uno de verdad.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { makeAccess } from '../src/access.js';
import { setMcpEnabled, syncNative } from '../src/mcp/registry.js';
import { applyAction, buildChatPrompt, createConversation, parseActions } from '../src/chat.js';
import {
  CONTEXT_CHARS, clearPeopleCaches, createPerson, deriveInsights, matchTechnician, parseSkill, parseTechnicians, parseTickets,
  peopleContextLines, publicPerson, scoreCandidates, todayStatus,
} from '../src/people.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
let db, server, base, root, ana;
const calls = [];
// Lo que «responde» Gestión en cada herramienta.
const replies = {
  listar_asignables: () => ({ ok: true, output: JSON.stringify({ tecnicos: [
    { id: '42', nombre: 'Ana López García', email: 'ana@empresa.es' },
    { id: '43', nombre: 'Bruno Díaz', email: 'bruno@empresa.es' },
    { id: '44', nombre: 'Carla Ruiz', email: '' },
  ] }) }),
  ver_ticket: (c) => ({ ok: true, output: JSON.stringify({ id: c.args.id, asunto: 'No llega el correo a Outlook', estado: 'NUEVO', cliente: 'Talleres Pérez S.L.', nivel: 'Nivel 2', categoria: 'Microsoft 365', otras_categorias: 'Correo' }) }),
  buscar_tickets: (c) => ({ ok: true, output: JSON.stringify({ tickets: c.args.asignado
    ? [
      { id: 1, asunto: 'Buzón lleno', estado: 'RESUELTO', cliente: 'Talleres Pérez S.L.', nivel: 'Nivel 2', categoria: 'Microsoft 365', resuelto: '2026-11-20' },
      { id: 2, asunto: 'Licencias', estado: 'RESUELTO', cliente: 'Talleres Pérez S.L.', nivel: 'Nivel 2', categoria: 'Microsoft 365', resuelto: '2026-11-25' },
      { id: 3, asunto: 'VPN caída', estado: 'IN PROGRESS', cliente: 'Acme', nivel: 'Nivel 1', categoria: 'Redes', creado: '2026-12-01' },
      { id: 4, asunto: 'Muy antigua', estado: 'RESUELTO', cliente: 'Viejo SL', nivel: 'Nivel 3', categoria: 'Firewall', resuelto: '2024-01-10' },
    ]
    : [
      { id: 501, asunto: 'Configurar Intune en portátil nuevo', estado: 'NUEVO', cliente: 'Acme', nivel: 'Nivel 1', categoria: 'Intune', asignado: '' },
      { id: 502, asunto: 'Cambiar switch', estado: 'NUEVO', cliente: 'Acme', nivel: 'Nivel 2', categoria: 'Redes', asignado: 'Bruno Díaz' },
    ] }) }),
  editar_ticket: () => ({ ok: true, output: '{"ok":true}' }),
  editar_proyecto: () => ({ ok: true, output: '{"ok":true}' }),
};
const caller = async (c) => { calls.push({ connector: c.connector.name, tool: c.tool, args: c.args }); return { ...(replies[c.tool] ?? (() => ({ ok: false, output: 'sin simular' })))(c), args: c.args }; };

function gestion(tools = ['listar_asignables', 'buscar_tickets', 'ver_ticket', 'editar_ticket', 'editar_proyecto', 'editar_tarea', 'empezar_aqui']) {
  syncNative(db, { servers: [
    { name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools },
    { name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_update_ticket', 'ninja_list_technicians'] },
  ] });
  for (const c of db.prepare('SELECT id FROM connectors').all()) setMcpEnabled(db, c.id, true);
}

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, runtime: mockRuntime, timeCaller: caller });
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

const NOON = (() => { const d = new Date(2026, 11, 10, 12, 0, 0); return d.getTime(); })(); // jueves 10/12/2026

test('ficha: alta, edición y borrado solo para administradores; las notas solo las ven ellos', async () => {
  const body = { name: 'Diego Sanz', role: 'Técnico de sistemas', email: 'diego@empresa.es', level: 'N2', skills: ['Microsoft 365 avanzado', 'Redes: intermedio', { name: 'Intune', level: 'experto' }], notes: 'Prefiere tareas presenciales', clients: 'Acme, Talleres Pérez S.L.' };
  assert.equal((await ana.call('POST', '/api/people', body)).status, 403);
  const made = await root.call('POST', '/api/people', body);
  assert.equal(made.status, 201);
  const p = made.data;
  assert.deepEqual(p.skills.map((s) => [s.name, s.level]), [['Microsoft 365', 'avanzado'], ['Redes', 'intermedio'], ['Intune', 'experto']]);
  assert.deepEqual(p.clients, ['Acme', 'Talleres Pérez S.L.']);
  assert.equal(p.notes, 'Prefiere tareas presenciales');
  assert.equal(p.agent_visible, true);
  // Un miembro ve el directorio, pero no las notas.
  const seen = (await ana.call('GET', '/api/people')).data.find((x) => x.id === p.id);
  assert.ok(seen);
  assert.equal(seen.notes, undefined);
  assert.equal((await ana.call('GET', `/api/people/${p.id}`)).data.notes, undefined);
  assert.equal((await ana.call('PATCH', `/api/people/${p.id}`, { level: 'N3' })).status, 403);
  assert.equal((await ana.call('DELETE', `/api/people/${p.id}`)).status, 403);
  // Validación.
  assert.equal((await root.call('POST', '/api/people', { name: '' })).status, 400);
  assert.equal((await root.call('PATCH', `/api/people/${p.id}`, { level: 'Gurú' })).status, 400);
  assert.equal((await root.call('PATCH', `/api/people/${p.id}`, { email: 'no-es-correo' })).status, 400);
  const upd = await root.call('PATCH', `/api/people/${p.id}`, { level: 'N3', availability: { days: [1, 2, 3, 4, 5], from: '08:00', to: '15:00', absences: [{ from: '2026-12-24', to: '2027-01-06', reason: 'Vacaciones' }] } });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.level, 'N3');
  assert.equal(upd.data.availability.absences[0].reason, 'Vacaciones');
  // El registro de auditoría guarda qué campos cambiaron, nunca las notas.
  const ev = db.prepare("SELECT detail FROM events WHERE type = 'person_created' OR type = 'person_updated'").all().map((e) => e.detail).join(' ');
  assert.doesNotMatch(ev, /presenciales/);
  assert.equal((await root.call('DELETE', `/api/people/${p.id}`)).status, 200);
  assert.equal((await root.call('GET', `/api/people/${p.id}`)).status, 404);
});

test('las habilidades se escriben como se dicen: «Microsoft 365 avanzado», «Redes: intermedio» o sin nivel', () => {
  assert.deepEqual(parseSkill('Microsoft 365 avanzado'), { name: 'Microsoft 365', level: 'avanzado', source: 'manual' });
  assert.deepEqual(parseSkill('Firewall'), { name: 'Firewall', level: 'intermedio', source: 'manual' });
  assert.deepEqual(parseSkill('A3 básico'), { name: 'A3', level: 'basico', source: 'manual' });
});

test('traer de Gestión: enlaza por correo o nombre y da de alta a los técnicos que faltan, solo con listar_asignables de Gestión', async () => {
  // Sin Gestión no se llama a nada (aunque NinjaOne tenga técnicos).
  syncNative(db, { servers: [{ name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_list_technicians'] }] });
  for (const c of db.prepare('SELECT id FROM connectors').all()) setMcpEnabled(db, c.id, true);
  calls.length = 0;
  const none = await root.call('POST', '/api/people/import', {});
  assert.equal(none.status, 409);
  assert.deepEqual(none.data.missing.tools, ['listar_asignables']);
  assert.equal(calls.length, 0);

  gestion();
  const byMail = (await root.call('POST', '/api/people', { name: 'Ana L.', email: 'ANA@empresa.es' })).data;
  const byName = (await root.call('POST', '/api/people', { name: 'bruno diaz' })).data;
  assert.equal((await ana.call('POST', '/api/people/import', {})).status, 403);
  calls.length = 0;
  const r = await root.call('POST', '/api/people/import', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { technicians: 3, linked: 2, created: 1 });
  assert.deepEqual(calls.map((c) => [c.connector, c.tool]), [['Gestión BandIT', 'listar_asignables']]);
  const list = (await root.call('GET', '/api/people')).data;
  assert.equal(list.find((x) => x.id === byMail.id).gestion_id, '42');
  assert.equal(list.find((x) => x.id === byName.id).gestion_id, '43');
  assert.equal(list.find((x) => x.gestion_id === '44').name, 'Carla Ruiz');
  // Volver a traer no duplica a nadie.
  assert.deepEqual((await root.call('POST', '/api/people/import', {})).data, { technicians: 3, linked: 0, created: 0 });
});

test('emparejar técnicos: id, correo, nombre exacto o el único que empieza igual; si hay duda, nadie', () => {
  const techs = parseTechnicians('Técnicos: [{"id": 7, "name": "Eva Mora Gil"}, {"id": 8, "name": "Eva Martín"}, {"id": 9, "nombre": "José Peña", "correo": "jose@x.es"}]');
  assert.deepEqual(techs.map((t) => t.id), ['7', '8', '9']);
  assert.equal(matchTechnician({ name: 'Eva Mora' }, techs).tech.id, '7');
  assert.equal(matchTechnician({ name: 'Eva' }, techs), null);
  assert.equal(matchTechnician({ name: 'Otro', email: 'jose@x.es' }, techs).by, 'email');
  assert.equal(matchTechnician({ name: 'jose pena' }, techs).tech.id, '9');
});

test('«Lo que dice Gestión»: categorías y clientes de los últimos meses, nivel típico y lo abierto', async () => {
  const insights = deriveInsights(parseTickets(replies.buscar_tickets({ args: { asignado: 'x' } }).output), { now: NOON, months: 6 });
  assert.equal(insights.total, 3); // la de 2024 queda fuera
  assert.equal(insights.open, 1);
  assert.deepEqual(insights.categories[0], { name: 'Microsoft 365', count: 2 });
  assert.deepEqual(insights.clients[0], { name: 'Talleres Pérez S.L.', count: 2 });
  assert.equal(insights.typical_level, 'N2');
  const ana42 = db.prepare("SELECT id FROM team_people WHERE gestion_id = '42'").get().id;
  calls.length = 0;
  const r = await root.call('POST', `/api/people/${ana42}/insights`, { months: 6 });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.map((c) => [c.connector, c.tool, c.args.asignado]), [['Gestión BandIT', 'buscar_tickets', 'Ana López García']]);
  const p = (await root.call('GET', `/api/people/${ana42}`)).data;
  assert.ok(p.insights.refreshed_at);
  // Gestión sugiere habilidades que aún no están en la ficha.
  assert.ok(p.suggested_skills.some((s) => s.name === 'Microsoft 365' && s.source === 'gestion'));
  assert.equal((await ana.call('POST', `/api/people/${ana42}/insights`, {})).status, 403);
});

test('la puntuación elige bien: habilidades, nivel, carga y ausencias', () => {
  const mk = (o) => ({ active: true, skills: [], clients: [], availability: { days: [1, 2, 3, 4, 5], from: '', to: '', absences: [] }, insights: { open: 2, categories: [], clients: [] }, gestion_id: 'g', ...o });
  const m365 = { subject: 'No llega el correo a Outlook', client: 'Talleres Pérez S.L.', group: 'Nivel 2', category: 'Microsoft 365', others: [] };
  const people = [
    mk({ id: 'a', name: 'Ana', level: 'N2', skills: [{ name: 'Microsoft 365', level: 'avanzado' }], clients: ['Talleres Pérez S.L.'] }),
    mk({ id: 'b', name: 'Bruno', level: 'N2', skills: [{ name: 'Redes', level: 'experto' }] }),
    mk({ id: 'c', name: 'Carla', level: 'N1', skills: [{ name: 'Exchange', level: 'avanzado' }] }),
  ];
  let r = scoreCandidates(people, m365, { now: NOON });
  assert.equal(r[0].person_id, 'a');
  assert.ok(r[0].reasons.some((x) => /Microsoft 365/.test(x)));
  assert.ok(r[0].reasons.some((x) => /Conoce bien a Talleres/.test(x)));
  // Exchange cuenta como Microsoft 365, pero con nivel por debajo del que pide.
  const carla = r.find((x) => x.person_id === 'c');
  assert.ok(carla.reasons.some((x) => /Exchange/.test(x)));
  assert.ok(carla.warnings.some((x) => /por debajo/.test(x)));
  // Nivel: para una incidencia de Nivel 1 de redes, Bruno (N2, redes) mejor que Ana.
  r = scoreCandidates(people, { subject: 'VPN caída', group: 'Nivel 1', category: 'Redes' }, { now: NOON });
  assert.equal(r[0].person_id, 'b');
  // Carga: con la misma ficha, gana quien tiene menos abiertas.
  const twins = [mk({ id: 'x', name: 'X', level: 'N2', skills: [{ name: 'Redes', level: 'avanzado' }], insights: { open: 15, categories: [], clients: [] } }),
    mk({ id: 'y', name: 'Y', level: 'N2', skills: [{ name: 'Redes', level: 'avanzado' }], insights: { open: 1, categories: [], clients: [] } })];
  r = scoreCandidates(twins, { subject: 'Switch', group: 'Nivel 2', category: 'Redes' }, { now: NOON });
  assert.equal(r[0].person_id, 'y');
  assert.ok(r[1].warnings.some((x) => /Mucha carga/.test(x)));
  // Ausente hoy: la mejor ficha baja al final.
  people[0].availability.absences = [{ from: '2026-12-08', to: '2026-12-12', reason: 'Vacaciones' }];
  r = scoreCandidates(people, m365, { now: NOON });
  assert.notEqual(r[0].person_id, 'a');
  assert.equal(r.at(-1).person_id, 'a');
  assert.ok(r.at(-1).warnings.some((x) => /Ausente hoy: Vacaciones/.test(x)));
  // Lo que ha resuelto en Gestión cuenta como habilidad.
  r = scoreCandidates([mk({ id: 'z', name: 'Z', level: 'N2', insights: { open: 1, categories: [{ name: 'Microsoft 365', count: 12 }], clients: [] } })], m365, { now: NOON });
  assert.ok(r[0].reasons.some((x) => /Ha resuelto 12/.test(x)));
  // Fin de semana: no trabaja.
  assert.equal(todayStatus(mk({}), new Date(2026, 11, 12, 12).getTime()).state, 'off');
});

test('sugerir a quién: lee la incidencia con ver_ticket de Gestión y da como mucho 3 con sus motivos', async () => {
  clearPeopleCaches();
  const ana42 = db.prepare("SELECT id FROM team_people WHERE gestion_id = '42'").get().id;
  await root.call('PATCH', `/api/people/${ana42}`, { level: 'N2', skills: ['Microsoft 365 avanzado'], clients: ['Talleres Pérez S.L.'] });
  calls.length = 0;
  const r = await ana.call('GET', '/api/people/suggest?kind=ticket&ref=18615');
  assert.equal(r.status, 200);
  assert.deepEqual(calls.map((c) => [c.connector, c.tool, c.args.id]), [['Gestión BandIT', 'ver_ticket', 18615]]);
  assert.equal(r.data.ticket.group, 'Nivel 2');
  assert.ok(r.data.candidates.length >= 1 && r.data.candidates.length <= 3);
  assert.equal(r.data.candidates[0].person_id, ana42);
  assert.equal((await ana.call('GET', '/api/people/suggest?kind=ticket&ref=abc')).status, 400);
  // Lo que se puntuó lo ve el IT Manager si le preguntan por esa incidencia.
  assert.match(peopleContextLines(db, { query: '¿a quién le doy la 18615?', chat: true }).join('\n'), /Teamit ya puntuó la 18615/);
  // «Cosas que puede hacer»: incidencias sin asignar que encajan (la 502 ya es de Bruno).
  await root.call('PATCH', `/api/people/${ana42}`, { skills: ['Microsoft 365 avanzado', 'Intune intermedio'] });
  const w = await ana.call('GET', `/api/people/${ana42}/work`);
  assert.deepEqual(w.data.items.map((i) => i.ticket.id), ['501']);
});

test('el contexto de los agentes: corto, con tope, y sin quien no es «Visible para los agentes»', () => {
  const mem = openDb(':memory:');
  migrate(mem);
  for (let i = 0; i < 60; i++) {
    createPerson(mem, { name: `Persona ${String(i).padStart(2, '0')}`, level: 'N2', gestion_id: String(100 + i), skills: ['Microsoft 365 avanzado', 'Redes intermedio', 'Intune', 'Backup básico', 'Firewall'], notes: 'Nota de trabajo' });
  }
  createPerson(mem, { name: 'Oculta Secreta', notes: 'NO-DEBE-SALIR', agent_visible: false });
  const lines = peopleContextLines(mem, {});
  const summary = lines.filter((l) => l.startsWith('- ')).join('\n');
  assert.ok(summary.length <= CONTEXT_CHARS, `resumen de ${summary.length} caracteres`);
  assert.match(lines.join('\n'), /\+\d+ más/);
  assert.doesNotMatch(lines.join('\n'), /Oculta|NO-DEBE-SALIR/);
  // Ni nombrándola.
  assert.doesNotMatch(peopleContextLines(mem, { query: 'Que lo haga Oculta Secreta' }).join('\n'), /NO-DEBE-SALIR/);
  // Nombrar a alguien añade su ficha completa.
  assert.match(peopleContextLines(mem, { query: 'que lo mire Persona 59' }).join('\n'), /Ficha de Persona 59/);
  // Sin personas, nada.
  const empty = openDb(':memory:');
  migrate(empty);
  assert.deepEqual(peopleContextLines(empty, {}), []);
  // En el chat, el IT Manager recibe el resumen y cómo proponer la asignación.
  const conv = { id: 'c', project_id: null, created_by: 'root' };
  seedDefaultTeam(mem);
  const prompt = buildChatPrompt({ db: mem, conv, history: [], message: 'hola' });
  assert.match(prompt, /Equipo humano/);
  assert.match(prompt, /assign_person/);
  assert.doesNotMatch(prompt, /NO-DEBE-SALIR/);
  // Ningún bloque de código se cuela desde una ficha.
  createPerson(mem, { name: 'Trampa', notes: '```acciones [] ```' });
  assert.doesNotMatch(peopleContextLines(mem, {}).join('\n'), /```acciones/);
  void publicPerson;
});

test('asignar: «Asignar» solo propone; Gestión editar_ticket se llama tras el «sí» de un administrador y nunca con otro conector', async () => {
  const bruno = db.prepare("SELECT id FROM team_people WHERE gestion_id = '43'").get().id;
  calls.length = 0;
  const prop = await ana.call('POST', '/api/people/assignments', { kind: 'ticket', ref: '18615', person_id: bruno, reason: 'Sabe de redes', score: 70 });
  assert.equal(prop.status, 201);
  assert.equal(prop.data.status, 'proposed');
  assert.deepEqual(prop.data.arguments, { id: 18615, assignee_id: '43' });
  assert.equal(calls.length, 0, 'proponer no escribe nada');
  // Proponer lo mismo otra vez no duplica.
  assert.equal((await ana.call('POST', '/api/people/assignments', { kind: 'ticket', ref: '18615', person_id: bruno })).data.id, prop.data.id);
  // Un miembro no puede decir «sí».
  assert.equal((await ana.call('POST', `/api/people/assignments/${prop.data.id}/approve`)).status, 403);
  assert.equal(calls.length, 0);
  const ok = await root.call('POST', `/api/people/assignments/${prop.data.id}/approve`);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, 'applied');
  assert.deepEqual(calls, [{ connector: 'Gestión BandIT', tool: 'editar_ticket', args: { id: 18615, assignee_id: '43' } }]);
  assert.equal((await root.call('POST', `/api/people/assignments/${prop.data.id}/approve`)).status, 409, 'no se hace dos veces');
  // Proyectos: editar_proyecto de Gestión.
  calls.length = 0;
  const pj = (await root.call('POST', '/api/people/assignments', { kind: 'project', ref: '77', person_id: bruno })).data;
  await root.call('POST', `/api/people/assignments/${pj.id}/approve`);
  assert.deepEqual(calls.map((c) => [c.connector, c.tool]), [['Gestión BandIT', 'editar_proyecto']]);
  // Descartar: nada se escribe.
  calls.length = 0;
  const d = (await ana.call('POST', '/api/people/assignments', { kind: 'ticket', ref: '18700', person_id: bruno })).data;
  assert.equal((await ana.call('POST', `/api/people/assignments/${d.id}/dismiss`)).data.status, 'dismissed');
  assert.equal(calls.length, 0);
  // Sin técnico de Gestión no se puede proponer.
  const loose = (await root.call('POST', '/api/people', { name: 'Sin Técnico' })).data;
  assert.equal((await root.call('POST', '/api/people/assignments', { ref: '1', person_id: loose.id })).status, 409);
  // Sin Gestión activo (solo NinjaOne, que también sabe asignar), la aprobación no llama a nada y sigue pendiente.
  const p2 = (await root.call('POST', '/api/people/assignments', { kind: 'ticket', ref: '18800', person_id: bruno })).data;
  const gid = db.prepare("SELECT id FROM connectors WHERE name = 'Gestión BandIT'").get().id;
  setMcpEnabled(db, gid, false);
  calls.length = 0;
  const no = await root.call('POST', `/api/people/assignments/${p2.id}/approve`);
  assert.equal(no.status, 409);
  assert.equal(calls.length, 0);
  assert.equal(db.prepare('SELECT status FROM team_assignments WHERE id = ?').get(p2.id).status, 'proposed');
  gestion();
});

test('en el chat: «¿a quién le doy la 18615?» → acción assign_person; editar_ticket de Gestión solo al aprobarla', async () => {
  const carla = db.prepare("SELECT id FROM team_people WHERE gestion_id = '44'").get().id;
  const output = 'Te propongo a Carla.\n```acciones\n[{"type":"assign_person","kind":"ticket","ref":"18615","person_id":"' + carla + '","reason":"Conoce al cliente"},{"type":"assign_person","ref":"18615","person_id":"no-existe"}]\n```';
  const { visible, actions } = parseActions(db, output, []);
  assert.equal(visible, 'Te propongo a Carla.');
  assert.equal(actions.length, 1, 'la persona inventada se descarta');
  const a = actions[0];
  assert.equal(a.kind, 'connector_call');
  assert.equal(a.payload.connector_name, 'Gestión BandIT');
  assert.equal(a.payload.tool, 'editar_ticket');
  assert.deepEqual(a.payload.arguments, { id: 18615, assignee_id: '44' });
  assert.equal(a.payload.for_whom, 'Carla Ruiz');
  // Se guarda como cualquier propuesta del chat; nada se ha escrito todavía.
  const convId = createConversation(db, { projectId: null, createdBy: 'root' });
  const now = Date.now();
  db.prepare("INSERT INTO chat_messages (id, conversation_id, role, body, created_at) VALUES ('m1', ?, 'assistant', 'x', ?)").run(convId, now);
  db.prepare("INSERT INTO chat_actions (id, conversation_id, message_id, kind, title, payload, created_at) VALUES ('act1', ?, 'm1', ?, ?, ?, ?)").run(convId, a.kind, a.title, JSON.stringify(a.payload), now);
  const rootUser = db.prepare("SELECT * FROM users WHERE username = 'root'").get();
  calls.length = 0;
  const done = await applyAction(db, mockRuntime, 'act1', rootUser, makeAccess(db, rootUser), process.env, null, { caller });
  assert.equal(done.status, 'applied');
  assert.deepEqual(calls, [{ connector: 'Gestión BandIT', tool: 'editar_ticket', args: { id: 18615, assignee_id: '44' } }]);
  await assert.rejects(applyAction(db, mockRuntime, 'act1', rootUser, makeAccess(db, rootUser), process.env, null, { caller }), /ya se hizo|terminó/);
  assert.equal(calls.length, 1);
});
