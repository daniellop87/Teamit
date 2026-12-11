// Carga del equipo en Gestión (Personas y Hoy): una pasada para todo el equipo, agrupar por técnico, tareas y velas, nivel de
// carga, personas sin enlazar, topes de lecturas, frescura y la API. Gestión va simulada: nunca se llama a un conector de verdad.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { setMcpEnabled, syncNative } from '../src/mcp/registry.js';
import { createPerson } from '../src/people.js';
import {
  DEFAULT_SETTINGS, computeLoad, ensureFresh, getTeamLoad, levelOf, loadScore, makeResolver, parseStates, personLoad, priorityOf,
  projectOf, requestRefresh, runPass, saveLoadSettings, tasksOf, teamLoadIdle, teamLoadTick, thresholdsFor, ticketOf, whyText,
} from '../src/team_load.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
const NOW = new Date(2026, 11, 10, 11, 0, 0).getTime(); // jueves 10/12/2026, 11:00
const secs = (ms) => String(ms / 1000);
const READ_ONLY = new Set(['listar_estados', 'buscar_tickets', 'listar_proyectos', 'listar_horizontes', 'ver_proyecto', 'ver_ticket']);

let db, server, base, root, ana, people;
const calls = [];

/* ---------- Gestión de mentira, con la forma de las respuestas reales ---------- */
const ST = { NUEVO: { id: 1000, nombre: 'NUEVO' }, CURSO: { id: 2000, nombre: 'IN PROGRESS' }, PROV: { id: 2001, nombre: 'Esperando proveedor' }, CLI: { id: 3000, nombre: 'ESPERANDO CLIENTE' }, IT: { id: 4000, nombre: 'ESPERANDO IT' } };
const tk = (id, asunto, estado, asignado_a, extra = {}) => ({ id, asunto, estado, organizacion: extra.org ?? 'Acme', asignado_a, actualizado: secs(NOW - 3_600_000), creado: secs(extra.creado ?? NOW - 5 * 86_400_000), ...extra.more });
let tickets = {};
let pages = {};
let projectsReply, projectDetail, horizonsReply, ticketDetail;
let failTool = null;
function resetGestion() {
  tickets = {
    1000: [tk(101, 'No arranca el portátil', ST.NUEVO, 'Ana López García', { creado: NOW - 2 * 3_600_000 }), tk(102, 'Alta de usuario', ST.NUEVO, '', { creado: NOW - 3_600_000 }), tk(103, 'Cambiar switch', ST.NUEVO, 'Bruno Díaz')],
    2000: [tk(201, 'VPN caída', ST.CURSO, 'Ana López García', { org: 'Talleres Pérez S.L.' }), tk(202, 'Correo rebota', ST.CURSO, 'Ana López García'), tk(203, 'Impresora', ST.CURSO, 'Externo Pérez')],
    2001: [tk(211, 'Licencias pendientes', ST.PROV, 'Bruno Díaz')],
    3000: [tk(301, 'Esperando datos', ST.CLI, 'Ana López García')],
    4000: [],
  };
  pages = {};
  projectsReply = { proyectos: [
    { id: 7, nombre: 'Migración M365 Acme', organizacion: 'Acme', estado: 'En curso', progreso: '3/10', responsable: 'Carla Ruiz' },
    { id: 8, nombre: 'Renovación red', organizacion: 'Talleres Pérez S.L.', estado: 'En curso', progreso: '1/4', responsable: { id: '42', nombre: 'Ana López García' } },
  ] };
  projectDetail = {
    7: { id: 7, nombre: 'Migración M365 Acme', fases: [
      { nombre: 'Análisis', tareas: [{ id: 71, titulo: 'Inventario de buzones', estado: { id: 5000, nombre: 'RESUELTO' }, asignado_a: 'Ana López García' }] },
      { nombre: 'Migración', tareas: [
        { id: 72, titulo: 'Migrar buzones', estado: { id: 2000, nombre: 'IN PROGRESS' }, asignado_a: 'Ana López García', subtareas: [{ id: 73, titulo: 'Lote 1', estado: 'NUEVO', asignado_a: 'Ana López García' }] },
        { id: 74, titulo: 'DNS', estado: 'NUEVO', asignado_a: 'Bruno Díaz' },
      ] },
    ] },
    8: { proyecto: { id: 8, nombre: 'Renovación red', tareas: [{ id: 81, titulo: 'Inventario', estado: 'NUEVO', asignado_a: 'Bruno Díaz' }] } },
  };
  horizonsReply = { horizontes: [
    { id: 31, nombre: 'Backup Acme', organizacion: 'Acme', etapa: 'Propuesta', responsable: 'Carla Ruiz', participantes: ['Ana López García'] },
    { id: 32, nombre: 'Firewall Pérez', organizacion: 'Talleres Pérez S.L.', etapa: 'Cualificando', responsable: 'Ana López García' },
    { id: 33, nombre: 'Ya ganada', etapa: 'Ganado', responsable: 'Ana López García' },
  ] };
  ticketDetail = (id) => ({ id, prioridad: { 101: 'Urgente', 201: 'URGENT', 202: 'Alta', 103: 'Baja', 211: 'Media' }[id] ?? 'Sin prioridad' });
  failTool = null;
}
const STATES = { estados: [
  { id: 1000, nombre: 'NUEVO', padre: null }, { id: 2000, nombre: 'IN PROGRESS', padre: null }, { id: 2001, nombre: 'Esperando proveedor', padre: { id: 2000, nombre: 'IN PROGRESS' } },
  { id: 3000, nombre: 'ESPERANDO CLIENTE', padre: null }, { id: 4000, nombre: 'ESPERANDO IT', padre: null }, { id: 5000, nombre: 'RESUELTO', padre: null },
  { id: 5001, nombre: 'Resuelto sin respuesta', padre: 5000 }, { id: 6000, nombre: 'CERRADO', padre: null }, { id: 9100, nombre: 'Pendiente de material', tipo: 'tarea' },
] };
const replies = {
  listar_estados: () => STATES,
  buscar_tickets: (a) => {
    const key = `${a.estado}:${a.desde ?? 0}`;
    if (pages[key]) return { tickets: pages[key] };
    return { tickets: a.desde ? [] : tickets[a.estado] ?? [] };
  },
  listar_proyectos: () => projectsReply,
  listar_horizontes: () => horizonsReply,
  ver_proyecto: (a) => projectDetail[a.id] ?? { error: 'no existe' },
  ver_ticket: (a) => ticketDetail(a.id),
};
const caller = async (c) => {
  calls.push({ connector: c.connector.name, tool: c.tool, args: c.args });
  if (failTool === c.tool) return { ok: false, output: 'Gestión no responde', args: c.args };
  const r = replies[c.tool];
  return r ? { ok: true, output: JSON.stringify(r(c.args)), args: c.args } : { ok: false, output: 'sin simular', args: c.args };
};

function gestion(tools = ['listar_asignables', 'listar_estados', 'buscar_tickets', 'listar_proyectos', 'listar_horizontes', 'ver_proyecto', 'ver_ticket', 'editar_ticket', 'empezar_aqui']) {
  syncNative(db, { servers: [
    { name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools },
    { name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_list_tickets'] },
  ] });
  for (const c of db.prepare('SELECT id FROM connectors').all()) setMcpEnabled(db, c.id, true);
}
const resetState = () => { db.exec('DELETE FROM team_load_state; DELETE FROM team_load_projects; DELETE FROM team_load_tickets'); db.prepare("DELETE FROM app_settings WHERE key = 'team_load'").run(); };

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  people = {
    ana: createPerson(db, { name: 'Ana López', gestion_id: '42', gestion_name: 'Ana López García' }),
    bruno: createPerson(db, { name: 'Bruno Díaz', gestion_id: '43', gestion_name: 'Bruno Díaz' }),
    carla: createPerson(db, { name: 'Carla Ruiz', gestion_id: '44', gestion_name: 'Carla Ruiz' }),
    diego: createPerson(db, { name: 'Diego Sanz' }), // sin enlazar con Gestión
    eva: createPerson(db, { name: 'Eva Gil', gestion_id: '45', gestion_name: 'Eva Gil', active: false }),
  };
  gestion();
  server = createApp({ db, runtime: mockRuntime, timeCaller: caller });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root');
  ana = await login('ana');
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });
beforeEach(() => { resetGestion(); resetState(); calls.length = 0; });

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

const row = (load, id) => load.people.find((p) => p.person_id === id);

/* ---------- leer Gestión ---------- */

test('estados: solo los abiertos de incidencias (ni resueltos, ni cerrados, ni sus hijos, ni los de tareas)', () => {
  assert.deepEqual(parseStates(STATES).map((s) => s.id), [1000, 2000, 2001, 3000, 4000]);
  // Si separa incidencias y tareas, solo las de incidencias.
  assert.deepEqual(parseStates({ incidencias: [{ id: 1000, nombre: 'NUEVO' }, { id: 6000, nombre: 'CERRADO' }], tareas: [{ id: 1, nombre: 'Por hacer' }, { id: 2, nombre: 'Hecha' }, { id: 3, nombre: 'Bloqueada' }] }).map((s) => s.id), [1000]);
  assert.deepEqual(parseStates('no es json'), []);
});

test('incidencias, tareas y velas: se leen tal como vienen (también { id, nombre } y árboles con fases)', () => {
  const t = ticketOf({ id: 18615, asunto: 'VPN', estado: { id: 2000, nombre: 'IN PROGRESS' }, organizacion: 'Acme', asignado_a: { id: 42, nombre: 'Ana López García' }, creado: '1796928570.815831', prioridad: { nombre: 'HIGH' } });
  assert.equal(t.ref, '18615');
  assert.equal(t.status, 'IN PROGRESS');
  assert.equal(t.assignee, 'Ana López García');
  assert.equal(t.assignee_id, '42');
  assert.equal(t.priority, 'alta');
  assert.equal(t.created, 1796928570816);
  assert.equal(t.closed, false);
  assert.equal(ticketOf({ id: 1, asunto: 'x', estado: { id: 5000, nombre: 'RESUELTO' } }).closed, true);
  assert.equal(ticketOf({ id: 2, asunto: 'x', estado: 'NUEVO', asignado_a: 'Sin asignar' }).assignee, '');
  assert.deepEqual(['Urgente', 'CRITICAL', 'Alta', 'medium', 'Baja', 'NONE', 'Sin prioridad', ''].map(priorityOf), ['urgente', 'urgente', 'alta', 'media', 'baja', '', '', '']);

  const tasks = tasksOf(projectDetail[7]);
  assert.deepEqual(tasks.map((x) => [x.id, x.closed, x.assignee]).sort(), [['71', true, 'Ana López García'], ['72', false, 'Ana López García'], ['73', false, 'Ana López García'], ['74', false, 'Bruno Díaz']]);
  const p = projectOf(projectsReply.proyectos[1]);
  assert.deepEqual(p.lead, [{ name: 'Ana López García', id: '42' }]);
  assert.equal(p.progress, '1/4');
  assert.notEqual(p.sig, projectOf({ ...projectsReply.proyectos[1], progreso: '2/4' }).sig);
});

test('quién es quién: por id de técnico, por nombre exacto o por todas las palabras, sin adivinar entre dos', () => {
  const r = makeResolver([
    { id: 'a', name: 'Ana López', gestion_id: '42', gestion_name: 'Ana López García', active: true },
    { id: 'b', name: 'Ana Pérez', gestion_id: '50', gestion_name: 'Ana Pérez', active: true },
    { id: 'd', name: 'Diego Sanz', gestion_id: '', gestion_name: '', active: true },
  ]);
  assert.equal(r('', '42'), 'a');
  assert.equal(r('ana lopez garcia'), 'a');
  assert.equal(r('Ana López'), 'a');
  assert.equal(r('Ana'), null); // una palabra no basta (hay dos Anas)
  assert.equal(r('Diego Sanz'), null); // sin enlazar con Gestión
  assert.equal(r('Externo Pérez'), null);
});

/* ---------- la puntuación ---------- */

test('nivel de carga: puntos deterministas, umbrales según la mediana del equipo (o fijos) y el porqué', () => {
  assert.equal(loadScore({ by_priority: { urgente: 3, alta: 2, media: 4, baja: 0, '': 0 }, tasks: 4, horizons: 2, projects: 1 }), 3 * 3 + 2 * 2 + 4 + 4 * 0.75 + 2 + 0.5);
  assert.equal(loadScore({ by_priority: { '': 2 } }), 2);
  // Mediana 10 → Baja < 5 ≤ Media < 12,5 ≤ Alta < 20 ≤ Saturada.
  const th = thresholdsFor([2, 8, 10, 14, 30]);
  assert.deepEqual([th.mode, th.median, th.media, th.alta, th.saturada], ['auto', 10, 5, 12.5, 20]);
  assert.deepEqual([4.9, 5, 12.4, 12.5, 19.9, 20].map((s) => levelOf(s, th)), ['baja', 'media', 'media', 'alta', 'alta', 'saturada']);
  // Equipo tranquilo: la mediana cuenta como 4 como mínimo (3 incidencias no son «Saturada» porque los demás tengan 1).
  const calm = thresholdsFor([1, 1, 1, 3]);
  assert.equal(calm.median, 1);
  assert.deepEqual([calm.media, calm.alta, calm.saturada], [2, 5, 8]);
  assert.equal(levelOf(3, calm), 'media');
  // Fijos.
  const fixed = thresholdsFor([1, 2, 3], { ...DEFAULT_SETTINGS, mode: 'fixed', fixed: { media: 3, alta: 6, saturada: 9 } });
  assert.deepEqual([fixed.mode, fixed.media, fixed.alta, fixed.saturada], ['fixed', 3, 6, 9]);
  assert.equal(whyText('alta', { tickets: 9, urgent: 3, tasks: 4, horizons: 2, projects: 0 }), 'Alta: 9 incidencias (3 urgentes), 4 tareas, 2 velas');
  assert.equal(whyText('baja', { tickets: 1, urgent: 0, tasks: 0, horizons: 0, projects: 1 }), 'Baja: 1 incidencia, 1 proyecto');
  assert.equal(whyText('baja', {}), 'Baja: nada abierto');
});

/* ---------- la pasada ---------- */

test('una pasada para todo el equipo: una búsqueda por estado abierto (no una por persona), agrupadas por técnico', async () => {
  const r = await runPass(db, { caller, now: NOW });
  assert.equal(r.status, 'ok');
  // Solo herramientas de lectura de Gestión, nunca de NinjaOne ni de escritura.
  assert.ok(calls.every((c) => c.connector === 'Gestión BandIT' && READ_ONLY.has(c.tool)), JSON.stringify(calls));
  const searches = calls.filter((c) => c.tool === 'buscar_tickets').map((c) => c.args);
  assert.deepEqual(searches, ['1000', '2000', '2001', '3000', '4000'].map((estado) => ({ estado, limite: 500 })));
  assert.deepEqual(calls.filter((c) => c.tool === 'listar_proyectos').map((c) => c.args), [{}]);
  assert.deepEqual(calls.filter((c) => c.tool === 'listar_horizontes').map((c) => c.args), [{}]);
  assert.deepEqual(calls.filter((c) => c.tool === 'ver_proyecto').map((c) => c.args), [{ id: 7 }, { id: 8 }]);

  const load = getTeamLoad(db, { now: NOW });
  const a = row(load, people.ana), b = row(load, people.bruno), c = row(load, people.carla);
  assert.equal(a.counts.tickets, 4); // 101, 201, 202, 301
  assert.equal(b.counts.tickets, 2); // 103, 211
  assert.equal(c.counts.tickets, 0);
  assert.deepEqual(a.by_state.map((s) => [s.name, s.count]), [['IN PROGRESS', 2], ['NUEVO', 1], ['ESPERANDO CLIENTE', 1]]);
  // Las de técnicos que no están en Teamit se cuentan en el total y se dicen aparte, para enlazarlos.
  assert.deepEqual(load.unmatched, [{ name: 'Externo Pérez', tickets: 1 }]);
  assert.equal(load.totals.tickets_open, 8);
  assert.equal(load.totals.unassigned, 1);
});

test('tareas de proyecto y velas: se cuentan las abiertas de cada persona, y los proyectos donde lleva algo o es responsable', async () => {
  await runPass(db, { caller, now: NOW });
  const load = getTeamLoad(db, { now: NOW });
  const a = row(load, people.ana), b = row(load, people.bruno), c = row(load, people.carla);
  assert.equal(a.counts.tasks, 2); // 72 y 73 (71 está resuelta)
  assert.equal(b.counts.tasks, 2); // 74 y 81
  assert.equal(a.counts.projects, 2); // tareas en el 7 y responsable del 8
  assert.equal(c.counts.projects, 1); // responsable del 7
  assert.equal(a.counts.horizons, 2); // participa en 31, responsable de 32 (33 está ganada)
  assert.equal(c.counts.horizons, 1);
  assert.equal(load.totals.projects_active, 2);
  assert.equal(load.totals.horizons_open, 2);
  assert.equal(load.totals.tasks_open, 4);
  const detail = personLoad(db, people.ana, { now: NOW });
  assert.deepEqual(detail.projects.map((p) => [p.id, p.role, p.tasks_open]), [['8', 'responsable', 0], ['7', 'miembro', 2]]);
  assert.deepEqual(detail.tasks.map((t) => t.id).sort(), ['72', '73']);
  assert.deepEqual(detail.horizons.map((v) => [v.id, v.role]).sort(), [['31', 'participa'], ['32', 'responsable']]);
  assert.deepEqual(detail.tickets.map((t) => t.ref).sort(), ['101', '201', '202', '301']);
  assert.equal(detail.tickets.find((t) => t.ref === '201').client, 'Talleres Pérez S.L.');
});

test('prioridad: si el listado no la trae se lee con ver_ticket (con tope por pasada) y se guarda; urgentes y nivel con ella', async () => {
  const first = await runPass(db, { caller, now: NOW });
  assert.equal(first.tickets_read, 8);
  // Primero las asignadas a alguien.
  const order = calls.filter((c) => c.tool === 'ver_ticket').map((c) => String(c.args.id));
  assert.equal(order.indexOf('102'), order.length - 1);
  let load = getTeamLoad(db, { now: NOW });
  assert.equal(load.totals.urgent, 2); // 101 y 201
  assert.equal(load.totals.high, 1);
  const a = row(load, people.ana);
  assert.equal(a.counts.urgent, 2);
  assert.deepEqual(a.by_priority, { urgente: 2, alta: 1, media: 0, baja: 0, '': 1 });
  // Ana: 3+3+2+1 (incidencias) + 2·0,75 (tareas) + 2 (velas) + 2·0,5 (proyectos) = 13,5.
  assert.equal(a.score, 13.5);
  assert.match(a.why, /^(Baja|Media|Alta|Saturada): 4 incidencias \(2 urgentes\), 2 tareas, 2 velas, 2 proyectos$/);
  // En la siguiente pasada no se vuelven a leer (ni los proyectos, que no han cambiado).
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 10 * 60_000 });
  assert.equal(calls.filter((c) => c.tool === 'ver_ticket').length, 0);
  assert.equal(calls.filter((c) => c.tool === 'ver_proyecto').length, 0);
  // Los listados de proyectos y velas cambian despacio: cada 30 min (o al forzar con «Actualizar»); las incidencias, siempre.
  const lists = () => calls.filter((c) => c.tool === 'listar_proyectos' || c.tool === 'listar_horizontes').length;
  assert.equal(lists(), 0);
  assert.equal(calls.filter((c) => c.tool === 'buscar_tickets').length, 5);
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 20 * 60_000, force: true });
  assert.equal(lists(), 2);
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 40 * 60_000 });
  assert.equal(lists(), 0);
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 51 * 60_000 });
  assert.equal(lists(), 2);
  assert.equal(getTeamLoad(db, { now: NOW + 51 * 60_000 }).totals.projects_active, 2);
  // Si el listado ya trae la prioridad, no se pide la ficha.
  resetState();
  for (const list of Object.values(tickets)) for (const t of list) t.prioridad = 'Media';
  calls.length = 0;
  await runPass(db, { caller, now: NOW });
  assert.equal(calls.filter((c) => c.tool === 'ver_ticket').length, 0);
  load = getTeamLoad(db, { now: NOW });
  assert.equal(load.totals.urgent, 0);
  assert.equal(load.totals.priority_known, 8);
});

test('sin vincular a Gestión: sale en la lista sin cifras ni nivel, y con el porqué', async () => {
  await runPass(db, { caller, now: NOW });
  const load = getTeamLoad(db, { now: NOW });
  const d = row(load, people.diego);
  assert.equal(d.linked, false);
  assert.equal(d.level, null);
  assert.equal(d.score, null);
  assert.equal(d.why, 'Sin vincular a Gestión');
  // Las inactivas no salen.
  assert.equal(row(load, people.eva), undefined);
  // Al enlazarla, su carga se ve al momento (sin volver a leer Gestión).
  db.prepare("UPDATE team_people SET gestion_name = 'Externo Pérez' WHERE id = ?").run(people.diego);
  const after = getTeamLoad(db, { now: NOW });
  assert.equal(row(after, people.diego).counts.tickets, 1);
  assert.deepEqual(after.unmatched, []);
  db.prepare("UPDATE team_people SET gestion_name = '' WHERE id = ?").run(people.diego);
});

test('el bloque de Hoy: incidencias abiertas, urgentes, sin asignar, nuevas hoy, proyectos y velas', async () => {
  await runPass(db, { caller, now: NOW });
  const t = getTeamLoad(db, { now: NOW }).totals;
  assert.equal(t.tickets_open, 8);
  assert.equal(t.urgent, 2);
  assert.equal(t.unassigned, 1);
  assert.equal(t.new_today, 2); // 101 y 102, creadas esta mañana
  assert.equal(t.projects_active, 2);
  assert.equal(t.horizons_open, 2);
  // Sin datos de prioridad ni de creación: null (no se sabe), no 0.
  const blind = computeLoad({ people: [], sources: { tickets: { items: [{ ref: '1', title: 'x', closed: false, assignee: '', assignee_id: '', created: null, priority: '' }] } }, now: NOW });
  assert.equal(blind.totals.urgent, null);
  assert.equal(blind.totals.new_today, null);
});

/* ---------- topes ---------- */

test('topes: por pasada (lo que falta, en la siguiente) y por día (no se llama a nada)', async () => {
  saveLoadSettings(db, { reads_per_pass: 8 });
  const r = await runPass(db, { caller, now: NOW });
  assert.equal(r.reads, 8);
  assert.equal(calls.length, 8);
  assert.equal(r.status, 'partial');
  let load = getTeamLoad(db, { now: NOW });
  assert.match(load.note, /Tope de lecturas de esta pasada/);
  assert.equal(load.totals.tickets_open, 8); // las incidencias sí caben (1 + 5 búsquedas)
  // Si no caben todas las búsquedas de incidencias, se conserva lo anterior (a medias no sirven).
  saveLoadSettings(db, { reads_per_pass: 3 });
  tickets[1000].push(tk(104, 'Nueva', ST.NUEVO, 'Carla Ruiz'));
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 60_000 });
  assert.equal(calls.filter((c) => c.tool === 'buscar_tickets').length, 0);
  load = getTeamLoad(db, { now: NOW });
  assert.equal(load.totals.tickets_open, 8);
  // Tope diario.
  saveLoadSettings(db, { reads_per_pass: 20, reads_per_day: 10 });
  db.prepare('UPDATE team_load_state SET day_reads = 10').run();
  calls.length = 0;
  const day = await runPass(db, { caller, now: NOW + 2 * 60_000 });
  assert.equal(day.status, 'budget');
  assert.equal(calls.length, 0);
  load = getTeamLoad(db, { now: NOW + 2 * 60_000 });
  assert.equal(load.status, 'budget');
  assert.equal(load.reads.today, 10);
  // Al día siguiente se empieza de cero.
  const next = await runPass(db, { caller, now: NOW + 86_400_000 });
  assert.notEqual(next.status, 'budget');
});

test('más de 500 en un estado: se pide la página siguiente con «desde»', async () => {
  pages['1000:0'] = Array.from({ length: 500 }, (_, i) => tk(10_000 + i, `Lote ${i}`, ST.NUEVO, 'Carla Ruiz'));
  pages['1000:500'] = [tk(20_000, 'La 501', ST.NUEVO, 'Carla Ruiz')];
  saveLoadSettings(db, { priority_detail: false });
  await runPass(db, { caller, now: NOW });
  assert.deepEqual(calls.filter((c) => c.tool === 'buscar_tickets' && c.args.estado === '1000').map((c) => c.args), [{ estado: '1000', limite: 500 }, { estado: '1000', limite: 500, desde: 500 }]);
  assert.equal(row(getTeamLoad(db, { now: NOW }), people.carla).counts.tickets, 501);
});

test('si una parte falla se conserva lo último que se supo de ella, con el error a la vista', async () => {
  await runPass(db, { caller, now: NOW });
  failTool = 'listar_horizontes';
  horizonsReply = { horizontes: [] };
  const r = await runPass(db, { caller, now: NOW + 60_000, force: true }); // los listados, al forzar (o a los 30 min)
  assert.equal(r.status, 'partial');
  const load = getTeamLoad(db, { now: NOW + 60_000 });
  assert.equal(load.totals.horizons_open, 2);
  assert.match(load.sources.horizons.error, /Gestión no ha respondido bien/);
  assert.match(load.note, /Velas/);
});

test('sin el conector de Gestión no se lee nada (tampoco NinjaOne) y se dice qué falta', async () => {
  const g = db.prepare("SELECT id FROM connectors WHERE name = 'Gestión BandIT'").get();
  setMcpEnabled(db, g.id, false);
  try {
    const r = await runPass(db, { caller, now: NOW });
    assert.equal(r.status, 'unavailable');
    assert.equal(calls.length, 0);
    const load = getTeamLoad(db, { now: NOW });
    assert.equal(load.available, false);
    assert.match(load.note, /Gestión BandIT/);
    assert.equal(ensureFresh(db, { caller }, { now: NOW + 3_600_000 }), false);
  } finally { gestion(); }
});

/* ---------- cuándo ---------- */

test('frescura: al abrir solo si tiene más de 5 min; «Actualizar» como mucho una vez por minuto; cada 10 min en horario', async () => {
  assert.equal(ensureFresh(db, { caller }, { now: NOW }), true);
  await teamLoadIdle(db);
  const n = calls.length;
  assert.ok(n > 0);
  assert.equal(ensureFresh(db, { caller }, { now: NOW + 4 * 60_000 }), false);
  assert.equal(calls.length, n);
  assert.equal(requestRefresh(db, { caller }, { now: NOW + 30_000 }).started, false);
  assert.equal(requestRefresh(db, { caller }, { now: NOW + 61_000 }).started, true);
  await teamLoadIdle(db);
  assert.equal(ensureFresh(db, { caller }, { now: NOW + 61_000 + 6 * 60_000 }), true);
  await teamLoadIdle(db);
  // El planificador: fuera de horario no lee; en horario, cada 10 minutos desde la última pasada.
  const last = NOW + 61_000 + 6 * 60_000;
  calls.length = 0;
  assert.equal(await teamLoadTick(db, { caller }, { now: new Date(2026, 11, 10, 22, 0).getTime() }), false);
  assert.equal(await teamLoadTick(db, { caller }, { now: new Date(2026, 11, 12, 11, 0).getTime() }), false); // sábado
  assert.equal(await teamLoadTick(db, { caller }, { now: last + 5 * 60_000 }), false);
  assert.equal(calls.length, 0);
  assert.equal(await teamLoadTick(db, { caller }, { now: last + 10 * 60_000 }), true);
  assert.ok(calls.length > 0);
});

/* ---------- la API ---------- */

test('API: el resumen lo ve cualquiera; el detalle, como la ficha; los ajustes los cambia un administrador', async () => {
  await runPass(db, { caller, now: Date.now() });
  const r = await ana.call('GET', '/api/team/load');
  assert.equal(r.status, 200);
  for (const k of ['status', 'note', 'available', 'refreshed_at', 'age_min', 'refreshing', 'reads', 'totals', 'by_state', 'levels', 'people', 'unmatched', 'sources']) assert.ok(k in r.data, `falta ${k}`);
  for (const k of ['tickets_open', 'urgent', 'unassigned', 'new_today', 'projects_active', 'horizons_open', 'tasks_open']) assert.ok(k in r.data.totals, `falta totals.${k}`);
  for (const k of ['mode', 'median', 'media', 'alta', 'saturada', 'weights']) assert.ok(k in r.data.levels, `falta levels.${k}`);
  const p = r.data.people.find((x) => x.person_id === people.ana);
  for (const k of ['name', 'linked', 'level', 'level_label', 'score', 'why', 'counts', 'by_state']) assert.ok(k in p, `falta people.${k}`);
  assert.deepEqual(Object.keys(p.counts).sort(), ['high', 'horizons', 'projects', 'tasks', 'tickets', 'urgent']);
  // El resumen no lleva las listas de cada persona.
  assert.equal(p.tickets, undefined);
  // El detalle de una persona activa lo ve cualquiera; el de una inactiva, solo un administrador.
  const d = await ana.call('GET', `/api/team/load/${people.ana}`);
  assert.equal(d.status, 200);
  assert.equal(d.data.tickets.length, 4);
  assert.ok(d.data.tickets.every((t) => t.ref && t.title && 'client' in t && 'link' in t));
  assert.equal((await ana.call('GET', `/api/team/load/${people.eva}`)).status, 404);
  assert.equal((await root.call('GET', `/api/team/load/${people.eva}`)).status, 200);
  assert.equal((await ana.call('GET', '/api/team/load/no-existe')).status, 404);
  // Ajustes.
  assert.equal((await ana.call('GET', '/api/team/load/settings')).status, 200);
  assert.equal((await ana.call('PUT', '/api/team/load/settings', { mode: 'fixed' })).status, 403);
  assert.equal((await root.call('PUT', '/api/team/load/settings', { mode: 'fixed', fixed: { media: 9, alta: 5, saturada: 20 } })).status, 400);
  const s = await root.call('PUT', '/api/team/load/settings', { mode: 'fixed', fixed: { media: 2, alta: 6, saturada: 12 } });
  assert.equal(s.status, 200);
  const fixed = (await ana.call('GET', '/api/team/load')).data;
  assert.deepEqual([fixed.levels.mode, fixed.levels.media, fixed.levels.alta, fixed.levels.saturada], ['fixed', 2, 6, 12]);
  assert.equal(fixed.people.find((x) => x.person_id === people.ana).level, 'saturada');
  // «Actualizar» lo puede pedir cualquiera (solo lee) y responde enseguida; la pasada va en segundo plano.
  resetState();
  calls.length = 0;
  const go = await ana.call('POST', '/api/team/load/refresh');
  assert.equal(go.status, 202);
  assert.equal(go.data.started, true);
  await teamLoadIdle(db);
  assert.ok(calls.length > 0 && calls.every((c) => READ_ONLY.has(c.tool)));
  // Al abrir la pantalla (?open=1) con datos recientes no se vuelve a leer.
  calls.length = 0;
  assert.equal((await ana.call('GET', '/api/team/load?open=1')).status, 200);
  await teamLoadIdle(db);
  assert.equal(calls.length, 0);
  // Sin sesión, nada.
  assert.equal((await fetch(base + '/api/team/load')).status, 401);
});
