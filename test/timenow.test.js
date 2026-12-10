// «Ahora»: lo que Teamit cree que estás haciendo, confirmarlo o corregirlo con un clic, el tiempo que dices que llevas y, desde
// ahí, actualizar la incidencia o crear una (solo con Gestión y tras revisarlo). Los conectores van simulados.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { setMcpEnabled, syncNative } from '../src/mcp/registry.js';
import { clearOptionsCache, parseOptions, rankAlternatives, ticketIdOf } from '../src/timenow.js';
import { dayOf } from '../src/timetrack.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
const MIN = 60_000;
let db, server, base, ana, ben, users;
const calls = [];
let reply = () => ({ ok: true, output: 'OK' });

// Un reloj propio: el servidor de la prueba lo usa como «ahora» y avanza con cada ventana.
let clock = (() => { const d = new Date(); d.setHours(9, 0, 0, 0); return d.getTime(); })();
const DAY = dayOf(clock);
/** Muestras cada 15 s de una ventana durante `minutes` minutos a partir de ahora; el reloj avanza hasta el final. */
const recent = (app, title, minutes) => {
  const n = Math.round(minutes * 4);
  const out = Array.from({ length: n }, (_, i) => ({ at: clock + i * 15_000, app, title, idle_ms: 0 }));
  clock += n * 15_000;
  return out;
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  users = Object.fromEntries(db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u]));
  server = createApp({ db, runtime: mockRuntime, timeClock: () => clock, timeCaller: async (c) => { calls.push(c); return { ...reply(c), args: c.args }; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  ana = await login('ana');
  ben = await login('ben');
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

test('las alternativas: primero los tickets de hoy con más tiempo, luego lo reciente; los números vistos en títulos y lo imputado estos días también cuentan', () => {
  const mem = openDb(':memory:');
  migrate(mem);
  mem.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'tec', 'x', 'member', 0)").run();
  const u = { id: 'u1', username: 'tec' };
  const now = (() => { const d = new Date(); d.setHours(15, 0, 0, 0); return d.getTime(); })();
  const ins = mem.prepare("INSERT INTO time_blocks (id, user_id, started_at, ended_at, app, title, family, ticket_ref, ticket_title, client, match_source, created_at) VALUES (?, 'u1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)");
  ins.run('a', now - 5 * 60 * MIN, now - 4 * 60 * MIN, 'chrome', '#100 Servidor caído', 'chrome|#100', '100', 'Servidor caído', 'Acme', 'title'); // 60 min, hace 4 h
  ins.run('b', now - 20 * MIN, now - 10 * MIN, 'chrome', 'Ticket 200 VPN', 'chrome|200', '200', 'VPN', '', 'title'); // 10 min, ahora
  ins.run('c', now - 3 * 60 * MIN, now - 179 * MIN, 'outlook', 'RE: incidencia 400 impresora', 'outlook|re', '', '', '', ''); // visto en un título
  mem.prepare("INSERT INTO time_entries (id, user_id, day, ticket_ref, ticket_title, minutes, status, created_at) VALUES ('e1', 'u1', ?, '300', 'Copias', 30, 'applied', ?)").run(dayOf(now), now - 3 * 86400e3);
  ins.run('old', now - 3 * 86400e3, now - 3 * 86400e3 + 30 * MIN, 'chrome', '#999', 'chrome|999', '999', '', '', 'title'); // otro día: no cuenta como «hoy»
  const alt = rankAlternatives(mem, u, { now });
  assert.deepEqual(alt.map((a) => a.ticket_ref), ['100', '200', '400', '300']);
  assert.equal(alt[0].why, 'Hoy');
  assert.equal(alt[0].client, 'Acme');
  assert.equal(alt[2].why, 'Visto hoy');
  assert.equal(alt[3].why, 'Reciente');
  // Lo que ya se supone no se repite como alternativa.
  assert.ok(!rankAlternatives(mem, u, { now, exclude: '100' }).some((a) => a.ticket_ref === '100'));
});

test('lo de ahora: la suposición, «?» si lleva un rato sin confirmar, y confirmar la deja decidida (y aprendida)', async () => {
  await ana.call('POST', '/api/time/samples', { samples: recent('chrome.exe', '#18602 Impresora de recepción no imprime - Gestión BandIT - Google Chrome', 6) });
  const n = (await ana.call('GET', '/api/time/now')).data;
  assert.equal(n.current.guess.ticket_ref, '18602');
  assert.equal(n.current.text, '#18602 · Impresora de recepción no imprime');
  assert.equal(n.current.confirmed, false);
  assert.equal(n.current.ask, true, 'más de 2 minutos sin confirmar');
  assert.ok(n.current.minutes >= 5 && n.current.minutes <= 7);
  assert.equal(n.suggestion, null, 'sin confirmar no se propone nada');
  const c = (await ana.call('POST', '/api/time/now', { block_ids: n.current.block_ids, action: 'confirm' })).data;
  assert.equal(c.current.confirmed, true);
  assert.equal(c.current.ask, false);
  const b = db.prepare('SELECT match_source FROM time_blocks WHERE id = ?').get(n.current.block_id);
  assert.equal(b.match_source, 'user');
  // Con ticket: se propone actualizar la incidencia, con una nota de lo hecho.
  assert.equal(c.suggestion.kind, 'update');
  assert.equal(c.suggestion.ticket_ref, '18602');
  assert.match(c.suggestion.note, /Impresora de recepción/);
});

test('el tiempo que dices que llevas cambia lo que se propone imputar (sin tocarlo, se queda lo medido)', async () => {
  const n = (await ana.call('GET', '/api/time/now')).data;
  const measured = n.current.measured_min;
  const r = (await ana.call('POST', '/api/time/now', { block_ids: n.current.block_ids, action: 'confirm', minutes: 60 })).data;
  assert.equal(r.current.minutes, 60);
  assert.equal(r.current.measured_min, measured);
  assert.equal(r.suggestion.minutes, 60);
  const day = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  assert.equal(day.proposals.find((p) => p.ticket_ref === '18602').minutes, 60);
  // Menos de lo medido también vale; 0 lo deja sin proponer.
  await ana.call('POST', '/api/time/now', { block_ids: n.current.block_ids, action: 'confirm', minutes: 0 });
  assert.ok(!(await ana.call('GET', `/api/time/day?date=${DAY}`)).data.proposals.some((p) => p.ticket_ref === '18602' && !p.tiny));
  await ana.call('POST', '/api/time/now', { block_ids: n.current.block_ids, action: 'confirm', minutes: 30 });
  assert.equal((await ana.call('POST', '/api/time/now', { block_ids: n.current.block_ids, minutes: 2000 })).status, 400);
});

test('corregir lo de ahora crea una regla: la próxima vez ese título va solo a ese ticket; «Nada / personal» lo saca de todo', async () => {
  await ana.call('POST', '/api/time/samples', { samples: recent('putty.exe', 'root@fw-norte: ~', 4) });
  const n = (await ana.call('GET', '/api/time/now')).data;
  assert.equal(n.current.guess, null);
  assert.equal(n.current.text, '');
  assert.equal(n.current.ask, true);
  assert.equal((await ana.call('POST', '/api/time/now', { block_ids: n.current.block_ids, action: 'confirm' })).status, 400, 'no hay nada que confirmar');
  const r = (await ana.call('POST', '/api/time/now', { block_ids: n.current.block_ids, action: 'assign', ticket_ref: '#18611', client: 'Hostelería Norte' })).data;
  assert.equal(r.current.guess.ticket_ref, '18611');
  assert.equal(r.current.confirmed, true);
  const rules = (await ana.call('GET', '/api/time/settings')).data.rules;
  assert.ok(rules.some((x) => x.ticket_ref === '18611' && x.kind === 'family'));
  // Personal: ni cuenta como pendiente ni se propone.
  await ana.call('POST', '/api/time/samples', { samples: recent('chrome.exe', 'El tiempo en Madrid - Google Chrome', 3) });
  const p = (await ana.call('GET', '/api/time/now')).data;
  const done = (await ana.call('POST', '/api/time/now', { block_ids: p.current.block_ids, action: 'personal' })).data;
  assert.equal(done.current.personal, true);
  assert.equal(done.current.text, 'Nada / personal');
  assert.equal(done.suggestion, null);
  const day = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  assert.ok(!day.proposals.some((x) => x.block_ids.includes(p.current.block_id)));
  assert.ok(day.totals.personal_min >= 2);
});

test('otra persona no puede ver ni confirmar lo de ahora de nadie', async () => {
  const mine = (await ana.call('GET', '/api/time/now')).data;
  assert.ok(mine.current);
  assert.equal((await ben.call('GET', '/api/time/now')).data.current, null);
  assert.equal((await ben.call('POST', '/api/time/now', { block_ids: mine.current.block_ids, action: 'confirm' })).status, 404);
  assert.equal((await ben.call('POST', '/api/time/now', { block_ids: mine.current.block_ids, action: 'assign', ticket_ref: '1' })).status, 404);
  assert.deepEqual((await ben.call('GET', '/api/time/tickets?q=18602')).data.tickets.map((t) => t.why), ['Escrito por ti'], 'no ve los tickets de ana, solo lo que escribe');
  assert.ok((await ana.call('GET', '/api/time/tickets?q=impresora')).data.tickets.some((t) => t.ticket_ref === '18602'));
  assert.equal((await ben.call('POST', '/api/time/incident', { action: 'update', ticket_ref: '18602', note: 'x', block_ids: mine.current.block_ids })).status, 404);
  assert.equal((await fetch(`${base}/api/time/now`)).status, 401);
});

test('crear incidencia se propone solo si no hay ticket y se sabe el cliente (o lo dijo la persona)', async () => {
  // Cliente conocido, sin ticket.
  await ana.call('POST', '/api/time/samples', { samples: recent('excel.exe', 'Inventario Talleres Pérez.xlsx - Excel', 20) });
  let n = (await ana.call('GET', '/api/time/now')).data;
  n = (await ana.call('POST', '/api/time/now', { block_ids: n.current.block_ids, action: 'assign', client: 'Talleres Pérez S.L.' })).data;
  assert.equal(n.suggestion.kind, 'create');
  assert.equal(n.suggestion.client, 'Talleres Pérez S.L.');
  assert.match(n.suggestion.subject, /Inventario Talleres Pérez/);
  assert.match(n.suggestion.description, /Tiempo dedicado: 20 min/);
  // En la revisión del día, la misma propuesta.
  const day = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  assert.equal(day.proposals.find((p) => p.client === 'Talleres Pérez S.L.').suggest, 'create');
  assert.equal(day.proposals.find((p) => p.ticket_ref === '18602').suggest, null, 'con ticket, no');
  assert.ok(day.totals.no_ticket >= 1);
  // Sin cliente ni nada dicho por la persona: nada que crear.
  await ana.call('POST', '/api/time/samples', { samples: recent('notepad.exe', 'Sin título - Bloc de notas', 3) });
  n = (await ana.call('GET', '/api/time/now')).data;
  assert.equal(n.suggestion, null);
});

function gestion(tools = ['comentar_ticket', 'crear_ticket', 'empezar_aqui']) {
  syncNative(db, { servers: [
    { name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools },
    { name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_create_ticket', 'ninja_add_time_entry'] },
  ] });
  for (const c of db.prepare('SELECT id FROM connectors').all()) setMcpEnabled(db, c.id, true);
}

test('crear la incidencia va a crear_ticket de Gestión con lo que la persona ha revisado, nunca a otro conector', async () => {
  const fields = { subject: 'Inventario de equipos', organization: 'Talleres Pérez S.L.', group: 'Nivel 1', category_main: 'Inventario', action_type: 'Remoto', description: 'Revisión del inventario.' };
  const n = (await ana.call('GET', '/api/time/now')).data;
  const blocks = db.prepare("SELECT id FROM time_blocks WHERE client = 'Talleres Pérez S.L.'").all().map((r) => r.id);
  // Solo NinjaOne activo: no se crea nada (aunque tenga ninja_create_ticket).
  syncNative(db, { servers: [{ name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_create_ticket', 'ninja_add_time_entry'] }] });
  for (const c of db.prepare('SELECT id FROM connectors').all()) setMcpEnabled(db, c.id, true);
  calls.length = 0;
  const none = await ana.call('POST', '/api/time/incident', { action: 'create', fields, block_ids: blocks });
  assert.equal(none.status, 409);
  assert.deepEqual(none.data.missing.tools, ['crear_ticket']);
  assert.equal(calls.length, 0);

  gestion();
  // Lo obligatorio se pide siempre.
  assert.match((await ana.call('POST', '/api/time/incident', { action: 'create', fields: { ...fields, action_type: '' } })).data.error, /Tipo de actuación/);
  // Los valores de los desplegables salen de Gestión (empezar_aqui) y se respetan.
  clearOptionsCache();
  reply = (c) => (c.tool === 'empezar_aqui' ? { ok: true, output: JSON.stringify({ organizations: ['Talleres Pérez S.L.', 'Hostelería Norte'], groups: ['Nivel 1', 'Nivel 2'], categories: ['Inventario'], action_types: ['Remoto', 'Presencial'] }) } : { ok: true, output: '{"id": 18700, "ok": true}' });
  const opts = (await ana.call('GET', '/api/time/incident/options')).data.options;
  assert.deepEqual(opts.groups, ['Nivel 1', 'Nivel 2']);
  assert.equal(calls.at(-1).tool, 'empezar_aqui');
  assert.match(calls.at(-1).connector.name, /Gestión/);
  assert.match((await ana.call('POST', '/api/time/incident', { action: 'create', fields: { ...fields, group: 'Nivel 9' } })).data.error, /no es un valor válido/);

  calls.length = 0;
  const r = await ana.call('POST', '/api/time/incident', { action: 'create', fields, block_ids: blocks, minutes: 30, impute: true, day: DAY });
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'created');
  assert.equal(r.data.ticket_ref, '18700');
  assert.equal(calls[0].tool, 'crear_ticket');
  assert.equal(calls[0].connector.name, 'Gestión BandIT');
  assert.deepEqual(calls[0].args, fields);
  // Después, el tiempo se imputa en la incidencia nueva, también con Gestión.
  assert.equal(calls[1].tool, 'comentar_ticket');
  assert.equal(calls[1].connector.name, 'Gestión BandIT');
  assert.equal(calls[1].args.id, 18700);
  assert.equal(calls[1].args.minutos, 30);
  assert.equal(r.data.imputed.status, 'applied');
  assert.ok(calls.every((c) => !/ninja/i.test(c.tool) && !/Ninja/.test(c.connector.name)));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM time_blocks WHERE ticket_ref = '18700'").get().n, blocks.length);
  assert.equal(db.prepare("SELECT actor FROM events WHERE type = 'time_ticket_created'").get().actor, 'user:ana');
  assert.ok(n);
});

test('actualizar la incidencia añade una nota interna al ticket que corresponde (y, si se pide, imputa en la misma nota)', async () => {
  reply = () => ({ ok: true, output: 'Comentario añadido' });
  const n = (await ana.call('GET', '/api/time/now')).data;
  const ids = db.prepare("SELECT id FROM time_blocks WHERE ticket_ref = '18602' AND entry_id IS NULL").all().map((r) => r.id);
  calls.length = 0;
  const r = await ana.call('POST', '/api/time/incident', { action: 'update', ticket_ref: '18602', note: 'Driver reinstalado y prueba de impresión correcta.', block_ids: ids });
  assert.equal(r.data.status, 'applied');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, 'comentar_ticket');
  assert.match(calls[0].connector.name, /Gestión/);
  assert.deepEqual(calls[0].args, { id: 18602, comentario: 'Driver reinstalado y prueba de impresión correcta.', publico: false });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM time_blocks WHERE ticket_ref = '18602' AND entry_id IS NOT NULL").get().n, 0, 'sin imputar, el tiempo sigue pendiente');
  // Con «imputar también»: la nota lleva los minutos y el tiempo queda imputado (una vez).
  calls.length = 0;
  const t = await ana.call('POST', '/api/time/incident', { action: 'update', ticket_ref: '18602', note: 'Revisión final.', block_ids: ids, minutes: 30, impute: true, day: DAY });
  assert.equal(t.data.status, 'applied');
  assert.equal(calls[0].args.minutos, 30);
  assert.equal(calls[0].args.comentario, 'Revisión final.');
  const again = await ana.call('POST', '/api/time/incident', { action: 'update', ticket_ref: '18602', note: 'Otra vez', block_ids: ids, minutes: 30, impute: true, day: DAY });
  assert.equal(again.data.status, 'skipped');
  assert.equal(calls.length, 1);
  assert.ok(n);
});

test('desplegables y número de la incidencia nueva: se leen de lo que devuelve Gestión', () => {
  const o = parseOptions('Aquí tienes: {"ticket": {"grupos": [{"nombre": "Nivel 1"}, {"nombre": "Nivel 2"}], "categorias": ["Red"], "tipos_actuacion": ["Remoto"]}, "clientes": [{"name": "Acme"}]}');
  assert.deepEqual(o.groups, ['Nivel 1', 'Nivel 2']);
  assert.deepEqual(o.categories, ['Red']);
  assert.deepEqual(o.action_types, ['Remoto']);
  assert.deepEqual(o.organizations, ['Acme']);
  assert.equal(ticketIdOf('{"id": 18701}'), '18701');
  assert.equal(ticketIdOf('Incidencia #18702 creada'), '18702');
  assert.equal(ticketIdOf('Creada'), '');
});

test('opciones de Gestión: se leen de la respuesta tal cual, con clientes y tipos de actuación por cliente; si viene vacío no se guarda', async () => {
  gestion(['comentar_ticket', 'crear_ticket', 'empezar_aqui', 'listar_organizaciones', 'ver_tipos_actuacion_cliente']);
  clearOptionsCache();
  const start = {
    usuario: { nombre: 'Ana' },
    guia: { incidencia: { preguntar_siempre: ['Cliente', 'Asunto'] } },
    valores_validos: {
      grupo: ['Nivel 1', 'Nivel 2', 'Nivel 3'], categoria_principal: ['Backup', 'Microsoft 365'], otras_categorias: ['Correo / Configuracion'],
      tipo_actuacion: ['Mantenimiento', 'PV', 'Pack de Horas'], presencial: ['No presencial', 'Presencial'], prioridades: ['NONE', 'LOW', 'MEDIUM', 'HIGH'],
      horizonte_areas_negocio: ['IT', 'IA'], tipos_proyecto: ['Proyecto'],
    },
  };
  const orgs = { organizaciones: [{ id: 5, nombre: 'Vytrus Biotech' }, { id: 14, nombre: 'ACG' }, { id: 99, nombre: 'Sin restricción' }] };
  const types = { clientes: { 5: ['Pack de Horas'], 14: ['PV'] } };
  let empty = true;
  reply = (c) => {
    if (c.tool === 'empezar_aqui') return { ok: true, output: JSON.stringify(empty ? { usuario: {} } : start) };
    if (c.tool === 'listar_organizaciones') return { ok: true, output: JSON.stringify(orgs) };
    if (c.tool === 'ver_tipos_actuacion_cliente') return { ok: true, output: JSON.stringify(types) };
    return { ok: true, output: '{"id": 18800}' };
  };
  calls.length = 0;
  const bad = (await ana.call('GET', '/api/time/incident/options')).data;
  assert.match(bad.missing.reason, /niveles/);
  assert.deepEqual(calls.map((c) => c.tool).sort(), ['empezar_aqui', 'listar_organizaciones', 'ver_tipos_actuacion_cliente']);
  assert.ok(calls.every((c) => /Gestión/.test(c.connector.name) && JSON.stringify(c.args) === '{}'));
  empty = false;
  calls.length = 0;
  const o = (await ana.call('GET', '/api/time/incident/options')).data;
  assert.equal(o.missing, undefined);
  assert.equal(calls.length, 3, 'lo vacío no se guardó: se vuelve a pedir');
  assert.deepEqual(o.options.groups, ['Nivel 1', 'Nivel 2', 'Nivel 3']);
  assert.deepEqual(o.options.categories, ['Backup', 'Microsoft 365']);
  assert.deepEqual(o.options.other_categories, ['Correo / Configuracion']);
  assert.deepEqual(o.options.action_types, ['Mantenimiento', 'PV', 'Pack de Horas']);
  assert.deepEqual(o.options.on_site, ['No presencial', 'Presencial']);
  assert.deepEqual(o.options.priorities, ['LOW', 'MEDIUM', 'HIGH']);
  assert.deepEqual(o.options.business_areas, ['IT', 'IA']);
  assert.deepEqual(o.options.organizations, ['Vytrus Biotech', 'ACG', 'Sin restricción']);
  assert.deepEqual(o.options.action_types_by_client, { 'Vytrus Biotech': ['Pack de Horas'], ACG: ['PV'] });
  calls.length = 0;
  assert.ok((await ana.call('GET', '/api/time/incident/options')).data.cached);
  assert.equal(calls.length, 0);
  // Crear respeta los tipos de actuación del cliente.
  const fields = { subject: 'Reunión IA Azure', organization: 'Vytrus Biotech', group: 'Nivel 1', category_main: 'Microsoft 365', action_type: 'PV', business_area: 'IA', priority: 'LOW' };
  assert.match((await ana.call('POST', '/api/time/incident', { action: 'create', fields })).data.error, /Vytrus Biotech solo admite.*Pack de Horas/);
  assert.match((await ana.call('POST', '/api/time/incident', { action: 'create', fields: { ...fields, action_type: 'Pack de Horas', business_area: 'Marketing' } })).data.error, /Área de negocio/);
  calls.length = 0;
  const r = await ana.call('POST', '/api/time/incident', { action: 'create', fields: { ...fields, action_type: 'Pack de Horas', category_other: 'Correo / Configuracion' } });
  assert.equal(r.data.status, 'created');
  assert.deepEqual(calls[0].args, { ...fields, action_type: 'Pack de Horas', category_other: 'Correo / Configuracion' });
  clearOptionsCache();
});
