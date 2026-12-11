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
  DEFAULT_SETTINGS, computeLoad, ensureFresh, getTeamLoad, horizonOf, kindOf, levelOf, loadScore, makeResolver, parseStates, personLoad, priorityOf,
  projectOf, requestRefresh, runPass, saveLoadSettings, tasksOf, teamLoadIdle, teamLoadTick, thresholdsFor, ticketOf, ticketPriority, whyText,
} from '../src/team_load.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
const NOW = new Date(2026, 11, 10, 11, 0, 0).getTime(); // jueves 10/12/2026, 11:00
const secs = (ms) => String(ms / 1000);
const READ_ONLY = new Set(['listar_estados', 'buscar_tickets', 'listar_proyectos', 'listar_horizontes', 'ver_proyecto']);

let db, server, base, root, ana, people;
const calls = [];

/* ---------- Gestión de mentira, con la forma de las respuestas reales ---------- */
// buscar_tickets trae de todo: incidencias, proyectos y tareas de proyecto (tipo_actuacion «Proyecto») y velas («Horizonte»).
const ST = {
  NUEVO: { id: 1000, nombre: 'NUEVO' }, CURSO: { id: 2000, nombre: 'IN PROGRESS' }, CLI: { id: 3000, nombre: 'ESPERANDO CLIENTE' },
  PLAN: { id: 3001, nombre: 'PLANIFICADO' }, IT: { id: 4000, nombre: 'ESPERANDO IT' }, EXT: { id: 4001, nombre: 'ESPERANDO EXTERNO' },
};
const tk = (id, asunto, estado, asignado_a, extra = {}) => ({
  id, asunto, asignado_a, estado, organizacion: extra.org ?? 'Acme', organizacion_id: 12, prioridad: extra.prio ?? 'NONE', gravedad: extra.sev ?? null,
  tipo_actuacion: extra.tipo ?? 'Incidencia', tipo_ticket: 'Incidencia', creado: secs(extra.creado ?? NOW - 5 * 86_400_000), actualizado: secs(NOW - 3_600_000),
});
const task = (id, asunto, estado, asignado_a) => tk(id, asunto, estado, asignado_a, { tipo: 'Proyecto' });
let tickets = {};
let pages = {};
let projectsReply, projectDetail, horizonsReply;
let failTool = null;
let mangle = null; // (tool, texto) → texto: para simular respuestas recortadas o ilegibles
function resetGestion() {
  tickets = {
    1000: [
      tk(101, 'No arranca el portátil', ST.NUEVO, 'Ana López García', { creado: NOW - 2 * 3_600_000, prio: 'HIGH', sev: 'CRITICAL' }),
      tk(102, 'Alta de usuario', ST.NUEVO, '', { creado: NOW - 3_600_000, prio: 'MEDIUM' }),
      tk(103, 'Cambiar switch', ST.NUEVO, 'Bruno Díaz', { prio: 'LOW' }),
      tk(8, 'Renovación red', ST.NUEVO, 'Ana López García', { tipo: 'Proyecto', org: 'Talleres Pérez S.L.' }), // el proyecto 8
      task(74, 'DNS', ST.NUEVO, 'Bruno Díaz'), task(81, 'Inventario', ST.NUEVO, 'Bruno Díaz'),
    ],
    2000: [
      tk(201, 'VPN caída', ST.CURSO, 'Ana López García', { org: 'Talleres Pérez S.L.', prio: 'URGENT' }),
      tk(202, 'Correo rebota', ST.CURSO, 'Ana López García', { prio: 'HIGH' }),
      tk(203, 'Impresora', ST.CURSO, 'Externo Pérez'),
      tk(7, 'Migración M365 Acme', ST.CURSO, 'Carla Ruiz', { tipo: 'Proyecto' }), // el proyecto 7
      task(72, 'Migrar buzones', ST.CURSO, 'Ana López García'),
      tk(32, 'Firewall Pérez', ST.CURSO, 'Ana López García', { tipo: 'Horizonte' }), // una vela: no es una incidencia
    ],
    3000: [tk(301, 'Esperando datos', ST.CLI, 'Ana López García', { sev: 'MODERATE' })],
    3001: [task(73, 'Lote 1', ST.PLAN, 'Ana López García')],
    4000: [],
    4001: [tk(211, 'Licencias pendientes', ST.EXT, 'Bruno Díaz', { prio: 'MEDIUM', sev: 'MINOR' })],
  };
  pages = {};
  const proj = (id, asunto, asignado_a, equipo, estado, org, hechas, total) => ({
    id, asunto, asignado_a, equipo, estado, organizacion: org, prioridad: 'MEDIUM', progreso: total ? Math.round((100 * hechas) / total) : 0,
    tareas_hechas: hechas, tareas_total: total, horas_estimadas: 40, horas_imputadas: 12, etiquetas: [], vertical: 'Cloud', tipo_actuacion: 'Proyecto',
  });
  projectsReply = { proyectos: [
    proj(7, 'Migración M365 Acme', 'Carla Ruiz', ['Carla Ruiz'], ST.CURSO, 'Acme', 1, 4),
    proj(8, 'Renovación red', 'Ana López García', ['Ana López García', 'Bruno Díaz'], ST.NUEVO, 'Talleres Pérez S.L.', 0, 1),
  ], total: 2 };
  const pt = (id, asunto, asignado_a, estado, proyecto_id, fecha_cierre = null) => ({
    id, asunto, asignado_a, estado, prioridad: 'MEDIUM', fecha_inicio: '2026-12-01', fecha_cierre, horas_estimadas: 4, proyecto_id, posicion: id, tipo_actuacion: 'Proyecto',
  });
  projectDetail = {
    7: { id: 7, asunto: 'Migración M365 Acme', asignado_a: 'Carla Ruiz', tareas: [
      pt(71, 'Inventario de buzones', 'Ana López García', { id: 5000, nombre: 'RESUELTO' }, 7),
      pt(72, 'Migrar buzones', 'Ana López García', ST.CURSO, 7, '2026-12-20'),
      pt(73, 'Lote 1', 'Ana López García', ST.PLAN, 7),
      pt(74, 'DNS', 'Bruno Díaz', ST.NUEVO, 7),
    ] },
    8: { id: 8, asunto: 'Renovación red', asignado_a: 'Ana López García', tareas: [pt(81, 'Inventario', 'Bruno Díaz', ST.NUEVO, 8)] },
  };
  const hz = (id, asunto, etapa, asignado_a, comercial, arquitecto, avistador, org = 'Acme') => ({
    id, asunto, etapa, asignado_a, comercial, arquitecto, avistador, organizacion: org, probabilidad: 40, valor: 6000, fecha_seguimiento: '2026-12-15', proximo_paso: 'Llamar', area_negocio: 'Sistemas', tipo: 'Nuevo',
  });
  horizonsReply = { horizontes: [
    hz(31, 'Backup Acme', 'Propuesta', 'Carla Ruiz', 'Ana López García', null, 'Bruno Díaz'),
    hz(32, 'Firewall Pérez', 'Cualificando', 'Ana López García', 'Ana López García', 'Carla Ruiz', null, 'Talleres Pérez S.L.'),
    hz(33, 'Ya ganada', 'Ganado', 'Ana López García', null, null, null),
  ], total: 3 };
  failTool = null;
  mangle = null;
}
const STATES = { estados: [
  { id: '1000', nombre: 'NUEVO', padre: null }, { id: '2000', nombre: 'IN PROGRESS' }, { id: '3000', nombre: 'ESPERANDO CLIENTE' },
  { id: '3001', nombre: 'PLANIFICADO', padre: 3000 }, { id: '4000', nombre: 'ESPERANDO IT' }, { id: '4001', nombre: 'ESPERANDO EXTERNO', padre: 4000 },
  { id: '7000', nombre: 'Aprobado' }, { id: '8000', nombre: 'Rechazado' }, { id: '5000', nombre: 'RESUELTO' }, { id: '6000', nombre: 'CERRADO' },
  { id: '5001', nombre: 'Cerrado por el cliente', padre: 5000 },
] };
const replies = {
  listar_estados: () => STATES,
  buscar_tickets: (a) => {
    const key = `${a.estado}:${a.desde ?? 0}`;
    const list = pages[key] ?? (a.desde ? [] : tickets[a.estado] ?? []);
    return { desde: a.desde ?? 0, limite: a.limite, orden: 'actualizado', tickets: list, total_devueltos: list.length };
  },
  listar_proyectos: () => projectsReply,
  listar_horizontes: () => horizonsReply,
  ver_proyecto: (a) => projectDetail[a.id] ?? { error: 'no existe' },
};
const caller = async (c) => {
  calls.push({ connector: c.connector.name, tool: c.tool, args: c.args });
  if (failTool === c.tool) return { ok: false, output: 'Gestión no responde', args: c.args };
  const r = replies[c.tool];
  if (!r) return { ok: false, output: 'sin simular', args: c.args };
  const text = JSON.stringify(r(c.args));
  return { ok: true, output: mangle ? mangle(c.tool, text) : text, args: c.args };
};

function gestion(tools = ['listar_asignables', 'listar_estados', 'buscar_tickets', 'listar_proyectos', 'listar_horizontes', 'ver_proyecto', 'ver_ticket', 'editar_ticket', 'empezar_aqui']) {
  syncNative(db, { servers: [
    { name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools },
    { name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_list_tickets'] },
  ] });
  for (const c of db.prepare('SELECT id FROM connectors').all()) setMcpEnabled(db, c.id, true);
}
const resetState = () => { db.exec('DELETE FROM team_load_state; DELETE FROM team_load_projects'); db.prepare("DELETE FROM app_settings WHERE key = 'team_load'").run(); };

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

test('estados: los abiertos, con los hijos aparte (3001, 4001); ni resueltos, ni cerrados, ni los de aprobación', () => {
  assert.deepEqual(parseStates(STATES).map((s) => s.id), [1000, 2000, 3000, 3001, 4000, 4001]);
  // Si separa incidencias y tareas, solo las de incidencias.
  assert.deepEqual(parseStates({ incidencias: [{ id: 1000, nombre: 'NUEVO' }, { id: 6000, nombre: 'CERRADO' }], tareas: [{ id: 1, nombre: 'Por hacer' }, { id: 2, nombre: 'Hecha' }, { id: 3, nombre: 'Bloqueada' }] }).map((s) => s.id), [1000]);
  // Lo que cuelga de un estado de aprobación tampoco está abierto.
  assert.deepEqual(parseStates({ estados: [{ id: '7000', nombre: 'Aprobado' }, { id: '7001', nombre: 'Aprobado con reservas', padre: 7000 }, { id: '1000', nombre: 'NUEVO' }] }).map((s) => s.id), [1000]);
  assert.deepEqual(parseStates('no es json'), []);
});

test('buscar_tickets tal como viene: prioridad y gravedad de NinjaOne, tipo de actuación, fechas en segundos', () => {
  const t = ticketOf({ id: 18615, asunto: 'VPN', asignado_a: 'Wassim Zariouh', estado: { id: 2000, nombre: 'IN PROGRESS' }, organizacion: 'Acme', organizacion_id: 12,
    prioridad: 'LOW', gravedad: 'MAJOR', tipo_actuacion: 'Incidencia', tipo_ticket: 'Incidencia', creado: '1796985214.122546', actualizado: '1796990000.5' });
  assert.equal(t.ref, '18615');
  assert.equal(t.status, 'IN PROGRESS');
  assert.equal(t.assignee, 'Wassim Zariouh');
  assert.equal(t.assignee_id, '');
  assert.equal(t.priority, 'urgente'); // gravedad MAJOR
  assert.equal(t.priority_listed, true);
  assert.equal(t.kind, 'ticket');
  assert.equal(t.created, 1796985214123);
  assert.equal(t.closed, false);
  // URGENT, o gravedad CRITICAL o MAJOR → urgente; HIGH → alta; NONE → sin prioridad.
  assert.deepEqual([['URGENT', null], ['LOW', 'CRITICAL'], ['MEDIUM', 'MAJOR'], ['HIGH', 'MINOR'], ['MEDIUM', 'MODERATE'], ['LOW', null], ['NONE', null], [null, null]].map(([p, g]) => ticketPriority(p, g)),
    ['urgente', 'urgente', 'urgente', 'alta', 'media', 'baja', '', '']);
  assert.deepEqual(['Proyecto', 'Horizonte', 'Incidencia', 'Petición', null, ''].map(kindOf), ['project', 'horizon', 'ticket', 'ticket', null, null]);
  assert.equal(ticketOf({ id: 1, asunto: 'x', estado: { id: 5000, nombre: 'RESUELTO' } }).closed, true);
  assert.equal(ticketOf({ id: 3, asunto: 'x', estado: { id: 7000, nombre: 'Aprobado' } }).closed, true);
  assert.equal(ticketOf({ id: 2, asunto: 'x', estado: 'NUEVO', asignado_a: 'Sin asignar' }).assignee, '');
  // Sin prioridad ni gravedad en el listado: no se sabe (para «urgentes»).
  assert.equal(ticketOf({ id: 4, asunto: 'x', estado: 'NUEVO' }).priority_listed, false);
  assert.deepEqual(['Urgente', 'CRITICAL', 'Alta', 'medium', 'Baja', 'NONE', 'Sin prioridad', ''].map(priorityOf), ['urgente', 'urgente', 'alta', 'media', 'baja', '', '', '']);
});

test('proyectos, tareas y velas tal como vienen', () => {
  const p = projectOf(projectsReply.proyectos[1]);
  assert.equal(p.name, 'Renovación red');
  assert.deepEqual(p.lead, [{ name: 'Ana López García', id: '' }]);
  assert.deepEqual(p.members.map((x) => x.name), ['Ana López García', 'Bruno Díaz']);
  assert.equal(p.progress, '0/1');
  // Se relee con ver_proyecto si cambia su número de tareas, no por las horas imputadas.
  assert.equal(p.sig, projectOf({ ...projectsReply.proyectos[1], horas_imputadas: 30, progreso: 5 }).sig);
  assert.notEqual(p.sig, projectOf({ ...projectsReply.proyectos[1], tareas_total: 2 }).sig);
  // ver_proyecto: lista plana de tareas (y también árboles con fases, por si acaso).
  const flat = tasksOf(projectDetail[7]);
  assert.deepEqual(flat.map((x) => [x.id, x.closed, x.assignee]), [['71', true, 'Ana López García'], ['72', false, 'Ana López García'], ['73', false, 'Ana López García'], ['74', false, 'Bruno Díaz']]);
  assert.equal(flat[1].due, new Date(2026, 11, 20).getTime());
  const tree = tasksOf({ fases: [{ nombre: 'A', tareas: [{ id: 1, titulo: 'x', estado: 'NUEVO', asignado_a: 'Ana', subtareas: [{ id: 2, titulo: 'y', estado: 'NUEVO' }] }] }] });
  assert.deepEqual(tree.map((x) => x.id).sort(), ['1', '2']);
  // Vela: la lleva asignado_a; participan comercial y arquitecto; el avistador no cuenta.
  const v = horizonOf(horizonsReply.horizontes[0]);
  assert.deepEqual(v.owner.map((x) => x.name), ['Carla Ruiz']);
  assert.deepEqual(v.members.map((x) => x.name), ['Ana López García']);
  assert.equal(horizonOf(horizonsReply.horizontes[2]).closed, true);
});

test('quién es quién: por id de técnico, por nombre (sin acentos ni mayúsculas) o por todas las palabras, sin adivinar entre dos', () => {
  const r = makeResolver([
    { id: 'a', name: 'Ana López', gestion_id: '42', gestion_name: 'Ana López García', active: true },
    { id: 'b', name: 'Ana Pérez', gestion_id: '50', gestion_name: 'Ana Pérez', active: true },
    { id: 'd', name: 'Diego Sanz', gestion_id: '', gestion_name: '', active: true },
    { id: 'l', name: 'Daniel Lòpez', gestion_id: '', gestion_name: 'Daniel Lòpez', active: true },
    { id: 'w', name: 'Wassim', gestion_id: '77', gestion_name: '', active: true },
  ]);
  assert.equal(r('', '42'), 'a');
  assert.equal(r('ana lopez garcia'), 'a');
  assert.equal(r('Ana López'), 'a');
  assert.equal(r('Ana'), null); // una palabra no basta (hay dos Anas)
  assert.equal(r('Diego Sanz'), null); // sin enlazar con Gestión
  assert.equal(r('Externo Pérez'), null);
  // En Personas pone «Daniel Lòpez» y en Gestión «Daniel López»: ò, ó y o son lo mismo, y da igual la mayúscula.
  assert.equal(r('Daniel López'), 'l');
  assert.equal(r('DANIEL LOPEZ'), 'l');
  assert.equal(r('Wassim'), 'w'); // enlazado por id, también encaja por su nombre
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
  // Solo herramientas de lectura de Gestión, nunca de NinjaOne ni de escritura; y ya no hace falta ver_ticket.
  assert.ok(calls.every((c) => c.connector === 'Gestión BandIT' && READ_ONLY.has(c.tool)), JSON.stringify(calls));
  const searches = calls.filter((c) => c.tool === 'buscar_tickets').map((c) => c.args);
  assert.deepEqual(searches, ['1000', '2000', '3000', '3001', '4000', '4001'].map((estado) => ({ estado, limite: 500 })));
  assert.deepEqual(calls.filter((c) => c.tool === 'listar_proyectos').map((c) => c.args), [{}]);
  assert.deepEqual(calls.filter((c) => c.tool === 'listar_horizontes').map((c) => c.args), [{}]);
  assert.deepEqual(calls.filter((c) => c.tool === 'ver_proyecto').map((c) => c.args), [{ id: 7 }, { id: 8 }]);
  assert.equal(r.reads, 1 + 6 + 2 + 2);

  const load = getTeamLoad(db, { now: NOW });
  const a = row(load, people.ana), b = row(load, people.bruno), c = row(load, people.carla);
  assert.equal(a.counts.tickets, 4); // 101, 201, 202, 301 (no el proyecto 8, ni la tarea 72, ni la vela 32)
  assert.equal(b.counts.tickets, 2); // 103, 211
  assert.equal(c.counts.tickets, 0); // el proyecto 7 no es una incidencia
  assert.deepEqual(a.by_state.map((s) => [s.name, s.count]), [['IN PROGRESS', 2], ['NUEVO', 1], ['ESPERANDO CLIENTE', 1]]);
  // Las de técnicos que no están en Teamit se cuentan en el total y se dicen aparte, para enlazarlos.
  assert.deepEqual(load.unmatched, [{ name: 'Externo Pérez', tickets: 1 }]);
  assert.equal(load.totals.tickets_open, 8);
  assert.equal(load.totals.unassigned, 1);
});

test('tareas de proyecto (de buscar_tickets) y velas: se cuentan las abiertas de cada persona, y los proyectos donde está', async () => {
  await runPass(db, { caller, now: NOW });
  const load = getTeamLoad(db, { now: NOW });
  const a = row(load, people.ana), b = row(load, people.bruno), c = row(load, people.carla);
  assert.equal(a.counts.tasks, 2); // 72 y 73 (71 está resuelta: no sale en buscar_tickets)
  assert.equal(b.counts.tasks, 2); // 74 y 81
  assert.equal(a.counts.projects, 2); // tareas en el 7 y responsable del 8
  assert.equal(b.counts.projects, 2); // equipo del 8 y tarea en el 7
  assert.equal(c.counts.projects, 1); // responsable del 7
  assert.equal(a.counts.horizons, 2); // comercial de 31; responsable y comercial de 32 (una sola vez); 33 está ganada
  assert.equal(c.counts.horizons, 2); // responsable de 31, arquitecta de 32
  assert.equal(b.counts.horizons, 0); // avistador de 31: no cuenta
  assert.equal(load.totals.projects_active, 2);
  assert.equal(load.totals.horizons_open, 2);
  assert.equal(load.totals.tasks_open, 4);
  const detail = personLoad(db, people.ana, { now: NOW });
  assert.deepEqual(detail.projects.map((p) => [p.id, p.role, p.tasks_open]), [['8', 'responsable', 0], ['7', 'miembro', 2]]);
  assert.deepEqual(detail.tasks.map((t) => [t.id, t.project, t.status]), [['72', 'Migración M365 Acme', 'IN PROGRESS'], ['73', 'Migración M365 Acme', 'PLANIFICADO']]);
  assert.equal(detail.tasks[0].due, new Date(2026, 11, 20).getTime());
  assert.deepEqual(detail.horizons.map((v) => [v.id, v.role]).sort(), [['31', 'participa'], ['32', 'responsable']]);
  assert.deepEqual(detail.tickets.map((t) => t.ref).sort(), ['101', '201', '202', '301']);
  assert.equal(detail.tickets.find((t) => t.ref === '201').client, 'Talleres Pérez S.L.');
  // Una tarea que aún no está en ver_proyecto se cuenta igual (sin el nombre del proyecto).
  tickets[2000].push(task(75, 'Tarea nueva', ST.CURSO, 'Carla Ruiz'));
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 10 * 60_000 });
  const carla = personLoad(db, people.carla, { now: NOW + 10 * 60_000 });
  assert.deepEqual(carla.tasks.map((t) => [t.id, t.project]), [['75', '']]);
  assert.equal(calls.filter((x) => x.tool === 'ver_proyecto').length, 0); // el listado de proyectos aún no ha cambiado
});

test('si buscar_tickets no dice el tipo, las tareas salen de ver_proyecto (lo último leído)', () => {
  const people2 = [{ id: 'a', name: 'Ana López', gestion_id: '42', gestion_name: 'Ana López García', active: true }];
  const load = computeLoad({
    people: people2,
    sources: { tickets: { items: [ticketOf({ id: 1, asunto: 'x', estado: { id: 1000, nombre: 'NUEVO' }, asignado_a: 'Ana López García' })] }, projects: { items: [projectOf({ id: 7, asunto: 'P', asignado_a: 'Carla' })] } },
    tasks: new Map([['7', { tasks: tasksOf(projectDetail[7]) }]]),
    now: NOW,
  });
  assert.equal(load.totals.tickets_open, 1);
  assert.equal(load.totals.tasks_open, 3);
  assert.equal(load.people[0].counts.tasks, 2);
});

test('prioridad: viene en el listado (no se pide ver_ticket); urgentes y nivel con ella', async () => {
  await runPass(db, { caller, now: NOW });
  assert.equal(calls.filter((c) => c.tool === 'ver_ticket').length, 0);
  const load = getTeamLoad(db, { now: NOW });
  assert.equal(load.totals.urgent, 2); // 101 (gravedad CRITICAL) y 201 (URGENT)
  assert.equal(load.totals.high, 1); // 202
  assert.equal(load.totals.priority_known, 8);
  const a = row(load, people.ana);
  assert.equal(a.counts.urgent, 2);
  assert.deepEqual(a.by_priority, { urgente: 2, alta: 1, media: 0, baja: 0, '': 1 });
  // Ana: 3+3+2+1 (incidencias) + 2·0,75 (tareas) + 2 (velas) + 2·0,5 (proyectos) = 13,5.
  assert.equal(a.score, 13.5);
  assert.match(a.why, /^(Baja|Media|Alta|Saturada): 4 incidencias \(2 urgentes\), 2 tareas, 2 velas, 2 proyectos$/);
});

test('lecturas: cada pasada busca por estado; los listados cada 30 min (o al forzar); ver_proyecto solo si cambian sus tareas', async () => {
  await runPass(db, { caller, now: NOW });
  const lists = () => calls.filter((c) => c.tool === 'listar_proyectos' || c.tool === 'listar_horizontes').length;
  const count = (tool) => calls.filter((c) => c.tool === tool).length;
  calls.length = 0;
  const second = await runPass(db, { caller, now: NOW + 10 * 60_000 });
  assert.equal(second.reads, 6); // pasada normal: una búsqueda por estado abierto
  assert.equal(lists(), 0);
  assert.equal(count('ver_proyecto'), 0);
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 20 * 60_000, force: true });
  assert.equal(lists(), 2);
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 40 * 60_000 });
  assert.equal(lists(), 0);
  // A los 30 min se releen los listados; el proyecto 7 tiene una tarea más: se vuelve a leer (el 8, no).
  projectsReply.proyectos[0].tareas_total = 5;
  projectsReply.proyectos[0].horas_imputadas = 20;
  projectsReply.proyectos[1].horas_imputadas = 99;
  calls.length = 0;
  const later = await runPass(db, { caller, now: NOW + 51 * 60_000 });
  assert.equal(lists(), 2);
  assert.deepEqual(calls.filter((c) => c.tool === 'ver_proyecto').map((c) => c.args), [{ id: 7 }]);
  assert.equal(later.reads, 6 + 2 + 1);
  assert.equal(getTeamLoad(db, { now: NOW + 51 * 60_000 }).totals.projects_active, 2);
  // A las 24 h se releen todos (por si acaso).
  calls.length = 0;
  await runPass(db, { caller, now: NOW + 25 * 3_600_000 });
  assert.equal(count('ver_proyecto'), 2);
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

test('el bloque de Hoy: incidencias abiertas (sin proyectos, tareas ni velas), urgentes, sin asignar, nuevas hoy, proyectos y velas', async () => {
  await runPass(db, { caller, now: NOW });
  const load = getTeamLoad(db, { now: NOW });
  const t = load.totals;
  // buscar_tickets devolvió 15 cosas abiertas: 8 incidencias, 2 proyectos, 4 tareas y 1 vela.
  assert.equal(load.sources.tickets.count, 15);
  assert.equal(t.tickets_open, 8);
  assert.equal(t.urgent, 2);
  assert.equal(t.unassigned, 1);
  assert.equal(t.new_today, 2); // 101 y 102, creadas esta mañana
  assert.equal(t.projects_active, 2);
  assert.equal(t.tasks_open, 4);
  assert.equal(t.horizons_open, 2);
  // Sin datos de prioridad ni de creación: null (no se sabe), no 0.
  const blind = computeLoad({ people: [], sources: { tickets: { items: [{ ref: '1', title: 'x', closed: false, assignee: '', assignee_id: '', created: null, priority: '', priority_listed: false }] } }, now: NOW });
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
  assert.equal(load.totals.tickets_open, 8); // las incidencias sí caben (1 + 6 búsquedas)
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

test('una respuesta recortada o ilegible no cuenta como cero: falla esa parte y se queda lo anterior', async () => {
  await runPass(db, { caller, now: NOW });
  // Como llega de un conector importado cuando no cabe: cortada y con la marca de recorte.
  mangle = (tool, text) => (tool === 'buscar_tickets' ? `${text.slice(0, 300)}\n[...recortado: ${text.length} caracteres en total]` : text);
  let r = await runPass(db, { caller, now: NOW + 10 * 60_000 });
  assert.equal(r.status, 'error');
  let load = getTeamLoad(db, { now: NOW + 10 * 60_000 });
  assert.equal(load.totals.tickets_open, 8);
  assert.match(load.sources.tickets.error, /recortada/);
  mangle = (tool, text) => (tool === 'buscar_tickets' ? 'Error interno del servidor' : text);
  r = await runPass(db, { caller, now: NOW + 20 * 60_000 });
  load = getTeamLoad(db, { now: NOW + 20 * 60_000 });
  assert.equal(load.totals.tickets_open, 8);
  assert.match(load.sources.tickets.error, /No se ha entendido/);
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
