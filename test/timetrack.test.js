// Mi tiempo: de las muestras del escritorio a los bloques, a qué ticket va cada uno, lo que se aprende de las correcciones,
// imputar con el conector (simulado: nunca se llama a uno de verdad), que nada se impute dos veces, la caducidad y que
// nadie vea los datos de otra persona.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { setMcpEnabled, setToolPolicy, syncNative } from '../src/mcp/registry.js';
import {
  GAP_MS, cleanTitle, connectorCaller, dayOf, dayView, describe, familyOf, impute, ingestSamples, matchBlock, matchContext,
  mergeSamples, purgeOld, roundMinutes, ticketFromTitle, timeNudges, timeTarget,
} from '../src/timetrack.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
const MIN = 60_000;
let db, server, base, root, ana, ben, users;
const calls = [];
let callerReply = { ok: true, output: 'Imputado' };

// Una mañana de trabajo de hace un rato (si aún es muy temprano, la de ayer): todas las muestras caen en el mismo día.
const T0 = (() => { const d = new Date(); d.setHours(9, 0, 0, 0); if (d.getTime() > Date.now() - 4 * 3600_000) d.setDate(d.getDate() - 1); return d.getTime(); })();
const DAY = dayOf(T0);
/** Muestras cada 15 s en una ventana durante `minutes` minutos, empezando `from` minutos después de las 9:00. */
const run = (app, title, from, minutes, extra = {}) => Array.from({ length: Math.round(minutes * 4) }, (_, i) => ({ at: T0 + from * MIN + i * 15_000, app, title, idle_ms: 0, ...extra }));

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  users = Object.fromEntries(db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u]));
  server = createApp({ db, runtime: mockRuntime, timeCaller: async (c) => { calls.push(c); return { ...callerReply, args: c.args }; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); ana = await login('ana'); ben = await login('ben');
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

function gestion() {
  const found = { servers: [{ name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools: ['comentar_ticket', 'ver_ticket'] }] };
  syncNative(db, found);
  const c = db.prepare("SELECT * FROM connectors WHERE name = 'Gestión BandIT'").get();
  setMcpEnabled(db, c.id, true);
  return c;
}

/* ---------- bloques ---------- */

test('las muestras seguidas de la misma ventana son un bloque; otra ventana o un hueco de más de 2 minutos empiezan otro', () => {
  const s = [
    ...run('chrome.exe', '#18602 Impresora no imprime - Gestión BandIT - Google Chrome', 0, 10),
    ...run('chrome.exe', '#18602 Impresora no imprime - Gestión BandIT - Google Chrome', 13, 5), // 3 min sin muestras: otro bloque
    ...run('OUTLOOK.EXE', 'Bandeja de entrada - Outlook', 18, 4),
  ];
  const blocks = mergeSamples(null, s);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].ended_at - blocks[0].started_at, 10 * MIN);
  assert.equal(blocks[0].app, 'chrome');
  assert.equal(blocks[2].app, 'outlook');
  // El final de la pestaña del navegador no forma parte del título que se compara.
  assert.equal(familyOf('chrome.exe', 'Hola - Google Chrome'), familyOf('chrome.exe', 'Hola'));
  assert.equal(cleanTitle('(3) Ticket 18602 - Personal: Microsoft Edge'), 'Ticket 18602');
  assert.ok(GAP_MS === 2 * MIN);
});

test('sin tocar nada 5 minutos (o con la pantalla bloqueada) no cuenta: el bloque se corta en la última vez que se usó el equipo', () => {
  const s = [
    ...run('mstsc.exe', 'SRV-ACME - Conexión a Escritorio remoto', 0, 12),
    // A los 12 minutos llega la primera muestra de ausencia: no se ha tocado nada desde el minuto 6.
    { at: T0 + 12 * MIN, app: 'mstsc.exe', title: 'SRV-ACME - Conexión a Escritorio remoto', idle_ms: 6 * MIN },
    { at: T0 + 12.25 * MIN, app: 'mstsc.exe', title: 'SRV-ACME - Conexión a Escritorio remoto', idle_ms: 6.25 * MIN },
    ...run('mstsc.exe', 'SRV-ACME - Conexión a Escritorio remoto', 20, 3),
    { at: T0 + 24 * MIN, app: 'LockApp.exe', title: 'Pantalla de bloqueo', idle_ms: 0, locked: true },
  ];
  const blocks = mergeSamples(null, s);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].ended_at, T0 + 6 * MIN, 'lo de después de la última vez que se tocó el equipo no cuenta');
  assert.equal(blocks[1].started_at, T0 + 20 * MIN);
  // La pantalla bloqueada cierra el bloque.
  assert.ok(blocks[1].ended_at <= T0 + 24 * MIN);
});

test('lo que está en la lista de ignorados no se registra (gestores de contraseñas y bancos por defecto)', () => {
  const ignore = ['bitwarden', 'banco'];
  const blocks = mergeSamples(null, [...run('Bitwarden.exe', 'Bitwarden', 0, 2, {}), ...run('chrome.exe', 'Banco Ejemplo - Posición global', 2, 2), ...run('code.exe', 'main.js', 4, 2)], { ignore });
  assert.deepEqual(blocks.map((b) => b.app), ['code']);
  // El escritorio ya filtra antes de mandar: lo privado llega sin programa ni título y tampoco cuenta.
  const mem = openDb(':memory:');
  migrate(mem);
  mem.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'tec', 'x', 'member', 0)").run();
  const priv = run('x', 'x', 0, 2).map((s) => ({ at: s.at, private: true, idle_ms: 0, app: 'KeePass.exe', title: 'Base de datos' }));
  ingestSamples(mem, { id: 'u1' }, { samples: [...priv, ...run('code.exe', 'main.js', 2, 2)] });
  const rows = mem.prepare('SELECT app, title FROM time_blocks').all();
  assert.deepEqual(rows.map((r) => r.app), ['code']);
  assert.ok(!JSON.stringify(rows).includes('KeePass'));
});

/* ---------- números de ticket ---------- */

test('el número del ticket sale del título de la ventana o de la dirección', () => {
  assert.equal(ticketFromTitle('#18602 Impresora no imprime - Gestión BandIT'), '18602');
  assert.equal(ticketFromTitle('Ticket 18602 | NinjaOne'), '18602');
  assert.equal(ticketFromTitle('Incidencia nº 18603: VPN caída'), '18603');
  assert.equal(ticketFromTitle('RE: [Caso #18604] Correo que no llega'), '18604');
  assert.equal(ticketFromTitle('https://eu.ninjarmm.com/#/ticketing/ticket/18605'), '18605');
  assert.equal(ticketFromTitle('Windows Server 2022 - Hyper-V'), '');
  assert.equal(ticketFromTitle('Presupuesto 2026.xlsx - Excel'), '');
});

test('el redondeo es a 15 minutos y menos de 5 minutos es un rato suelto', () => {
  assert.equal(roundMinutes(3), 0);
  assert.equal(roundMinutes(6), 15);
  assert.equal(roundMinutes(22), 15);
  assert.equal(roundMinutes(23), 30);
  assert.equal(roundMinutes(52), 45);
  assert.match(describe([{ app: 'mstsc', title: 'SRV', started_at: 0, ended_at: 10 * MIN }, { app: 'chrome', title: '#18602 Impresora no imprime - Gestión BandIT', started_at: 0, ended_at: 5 * MIN }]), /Conexión remota.*Impresora no imprime/);
});

/* ---------- por la API, con dos personas ---------- */

test('el escritorio manda muestras y el día sale con bloques y propuestas por ticket; las de otra persona no se ven', async () => {
  const samples = [
    ...run('chrome.exe', '#18602 Impresora no imprime - Gestión BandIT - Google Chrome', 0, 20),
    ...run('mstsc.exe', 'PC-RECEPCION (Ticket 18602) - Escritorio remoto', 20, 25),
    ...run('OUTLOOK.EXE', 'Re: copias de Hostelería Norte - Outlook', 45, 10),
  ];
  const r = await ana.call('POST', '/api/time/samples', { samples, interval_ms: 15000 });
  assert.equal(r.status, 200);
  assert.equal(r.data.accepted, samples.length);
  const day = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  assert.equal(day.blocks.length, 3);
  const t = day.proposals.find((p) => p.ticket_ref === '18602');
  assert.equal(t.minutes, 45);
  assert.equal(t.block_ids.length, 2);
  assert.ok(t.imputable);
  assert.equal(day.totals.active_min, 55);

  // Ni otra persona ni un administrador ven nada de ana.
  for (const who of [ben, root]) {
    const other = (await who.call('GET', `/api/time/day?date=${DAY}`)).data;
    assert.equal(other.blocks.length, 0);
    assert.equal(other.proposals.length, 0);
  }
  const id = day.blocks[0].id;
  assert.equal((await ben.call('POST', '/api/time/assign', { block_ids: [id], ticket_ref: '999' })).status, 404);
  assert.equal((await ben.call('POST', '/api/time/impute', { items: [{ day: DAY, ticket_ref: '18602', minutes: 45, block_ids: t.block_ids }] })).status, 404, 'no puede imputar el tiempo de otra persona');
  assert.equal((await ben.call('POST', '/api/time/export', { items: [{ day: DAY, ticket_ref: '18602', minutes: 45, block_ids: t.block_ids }] })).status, 404);
  assert.equal((await ben.call('DELETE', `/api/time/day?date=${DAY}`)).data.deleted, 0);
  assert.equal((await ana.call('GET', `/api/time/day?date=${DAY}`)).data.blocks.length, 3, 'siguen ahí');
  // Sin sesión, nada.
  assert.equal((await fetch(`${base}/api/time/day?date=${DAY}`)).status, 401);
  // Ni rastro en el registro general (las muestras no se auditan una a una ni avisan a las pantallas).
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type LIKE 'time.%'").get().n, 0);
});

test('lo que la persona corrige se aprende: el mismo título (o todo un programa) va solo a ese ticket la próxima vez', async () => {
  const day = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  const mail = day.blocks.find((b) => b.app === 'outlook');
  assert.equal(mail.ticket_ref, '');
  const r = await ana.call('POST', '/api/time/assign', { block_ids: [mail.id], ticket_ref: '#18610', ticket_title: 'Copias de seguridad', client: 'Hostelería Norte', scope: 'title' });
  assert.equal(r.status, 200);
  // Vuelve a salir ese correo más tarde: va solo al 18610.
  await ana.call('POST', '/api/time/samples', { samples: run('OUTLOOK.EXE', 'Re: copias de Hostelería Norte - Outlook', 70, 6) });
  const after1 = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  const again = after1.blocks.filter((b) => b.app === 'outlook').at(-1);
  assert.equal(again.ticket_ref, '18610');
  assert.equal(again.match_source, 'rule');
  assert.equal(after1.proposals.find((p) => p.ticket_ref === '18610').client, 'Hostelería Norte');

  // Todo un programa: lo de la consola del cliente va a su ticket.
  await ana.call('POST', '/api/time/samples', { samples: run('putty.exe', 'root@fw-norte: ~', 80, 6) });
  const d2 = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  const putty = d2.blocks.find((b) => b.app === 'putty');
  await ana.call('POST', '/api/time/assign', { block_ids: [putty.id], ticket_ref: '18611', scope: 'app' });
  await ana.call('POST', '/api/time/samples', { samples: run('putty.exe', 'admin@otro-equipo: /var/log', 90, 6) });
  const d3 = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  assert.equal(d3.blocks.filter((b) => b.app === 'putty').at(-1).ticket_ref, '18611');
  // Lo aprendido es de ana: a ben no le cambia nada.
  await ben.call('POST', '/api/time/samples', { samples: run('OUTLOOK.EXE', 'Re: copias de Hostelería Norte - Outlook', 0, 6) });
  assert.equal((await ben.call('GET', `/api/time/day?date=${DAY}`)).data.blocks[0].ticket_ref, '');
  // Y las reglas se ven (y se borran) solo desde su cuenta.
  const rules = (await ana.call('GET', '/api/time/settings')).data.rules;
  assert.equal(rules.length, 2);
  assert.equal((await ben.call('DELETE', `/api/time/rules/${rules[0].id}`)).status, 404);
  assert.equal((await ben.call('GET', '/api/time/settings')).data.rules.length, 0);
});

test('sin herramienta para imputar se dice cuál falta; con Gestión, imputar llama al conector con los argumentos correctos y nunca dos veces', async () => {
  const day = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  assert.equal(day.target, null);
  assert.match(day.missing.reason, /comentar_ticket/);
  const p = day.proposals.find((x) => x.ticket_ref === '18602');
  const item = { day: DAY, ticket_ref: p.ticket_ref, ticket_title: p.ticket_title, minutes: p.minutes, description: 'Impresora de recepción: driver reinstalado', block_ids: p.block_ids };
  const none = await ana.call('POST', '/api/time/impute', { items: [item] });
  assert.equal(none.status, 409);
  assert.deepEqual(none.data.missing.tools, ['comentar_ticket', 'ninja_add_time_entry']);

  const c = gestion();
  // En «No usar» no vale: hay que activarla en Integraciones.
  setToolPolicy(db, c.id, 'comentar_ticket', 'off');
  assert.match(timeTarget(db).missing.reason, /No usar/);
  setToolPolicy(db, c.id, 'comentar_ticket', 'approve');
  assert.equal(timeTarget(db).target.tool, 'comentar_ticket');

  calls.length = 0;
  const r = await ana.call('POST', '/api/time/impute', { items: [{ ...item, minutes: 60 }] });
  assert.equal(r.status, 200);
  assert.equal(r.data.results[0].status, 'applied');
  assert.equal(r.data.undo, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, 'comentar_ticket');
  assert.equal(calls[0].connector.id, c.id);
  const a = calls[0].args;
  assert.deepEqual({ id: a.id, minutos: a.minutos, fecha_trabajo: a.fecha_trabajo, publico: a.publico, comentario: a.comentario }, { id: 18602, minutos: 60, fecha_trabajo: DAY, publico: false, comentario: 'Impresora de recepción: driver reinstalado' });
  assert.equal(a.hora_inicio, '09:00', 'trabajo seguido: lleva la ventana de trabajo');
  assert.equal(a.hora_fin, '09:45');

  // Ya no se propone, y volver a pedirlo no llama otra vez al conector.
  const after1 = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  assert.ok(!after1.proposals.some((x) => x.ticket_ref === '18602'));
  assert.equal(after1.entries.find((e) => e.ticket_ref === '18602').status, 'applied');
  assert.equal(after1.entries.find((e) => e.ticket_ref === '18602').undoable, false);
  const twice = await ana.call('POST', '/api/time/impute', { items: [item] });
  assert.equal(twice.data.results[0].status, 'skipped');
  assert.match(twice.data.results[0].error, /ya está imputado/);
  assert.equal(calls.length, 1);
  // Lo imputado no se puede reasignar ni borrar con «borrar el día».
  assert.equal((await ana.call('POST', '/api/time/assign', { block_ids: p.block_ids, ticket_ref: '1' })).status, 409);
  // Queda en el registro de auditoría, sin títulos de ventanas.
  const ev = db.prepare("SELECT * FROM events WHERE type = 'time_imputed'").get();
  assert.equal(ev.actor, 'user:ana');
  assert.doesNotMatch(ev.detail, /Impresora|Escritorio remoto/);

  // Si el conector falla, el tiempo vuelve a estar pendiente.
  callerReply = { ok: false, output: 'HTTP 500: error al guardar' };
  const p2 = after1.proposals.find((x) => x.ticket_ref === '18610');
  const f = await ana.call('POST', '/api/time/impute', { items: [{ day: DAY, ticket_ref: '18610', minutes: p2.minutes, description: 'Copias', block_ids: p2.block_ids }] });
  assert.equal(f.data.results[0].status, 'failed');
  assert.ok((await ana.call('GET', `/api/time/day?date=${DAY}`)).data.proposals.some((x) => x.ticket_ref === '18610'));
  callerReply = { ok: true, output: 'Imputado' };
});

test('con un conector de la cuenta de Claude, la llamada la hace Claude Code con solo esa herramienta y se comprueban los argumentos', async () => {
  const c = db.prepare("SELECT * FROM connectors WHERE name = 'Gestión BandIT'").get();
  let seen = null;
  const runtime = async (prompt, agent, ctx) => {
    seen = { prompt, ctx };
    const args = JSON.parse(prompt.split('\n')[2]);
    return { text: 'OK', tool_calls: [{ name: ctx.mcp.allowedTools[0], tool: 'comentar_ticket', status: 'ok', arguments: JSON.stringify(args), preview: 'Comentario añadido' }] };
  };
  runtime.nativeMcp = () => true;
  const call = connectorCaller({ db, runtime, env: {} });
  const args = { id: 18620, comentario: 'Revisión', minutos: 30, fecha_trabajo: DAY, publico: false };
  const r = await call({ connector: c, tool: 'comentar_ticket', args });
  assert.equal(r.ok, true);
  assert.equal(r.exact, true);
  assert.deepEqual(seen.ctx.mcp.allowedTools, ['mcp__claude_ai_Gesti_n_BandIT__comentar_ticket']);
  assert.equal(seen.ctx.model, 'haiku');
  assert.equal(seen.ctx.builtinTools, 'none');
  // Si Claude Code no llega a usar la herramienta, no cuenta como imputado.
  const lazy = async () => ({ text: 'No he podido', tool_calls: [] });
  lazy.nativeMcp = () => true;
  assert.equal((await connectorCaller({ db, runtime: lazy, env: {} })({ connector: c, tool: 'comentar_ticket', args })).ok, false);
  // En contenedor no se puede.
  await assert.rejects(connectorCaller({ db, runtime: mockRuntime, env: {} })({ connector: c, tool: 'comentar_ticket', args }), /no se pueden usar/);
});

test('NinjaOne Directo: si no hay Gestión, se imputa con ninja_add_time_entry como nota interna', async () => {
  const mem = openDb(':memory:');
  migrate(mem);
  seedDefaultTeam(mem);
  const u = { id: 'u1', username: 'tec' };
  mem.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'tec', 'x', 'member', 0)").run();
  syncNative(mem, { servers: [{ name: 'NinjaOne_Directo__Bandit_', title: 'NinjaOne Directo', tools: ['ninja_add_time_entry'] }] });
  const c = mem.prepare('SELECT * FROM connectors').get();
  setMcpEnabled(mem, c.id, true);
  ingestSamples(mem, u, { samples: run('chrome.exe', 'Ticket #18630 - NinjaOne', 0, 30) });
  const p = dayView(mem, u, DAY).proposals[0];
  const got = [];
  const r = await impute(mem, u, { items: [{ day: DAY, ticket_ref: p.ticket_ref, minutes: p.minutes, description: 'Revisión', block_ids: p.block_ids }] }, { caller: async (x) => { got.push(x); return { ok: true, output: 'ok' }; } });
  assert.equal(r.target.tool, 'ninja_add_time_entry');
  assert.deepEqual(got[0].args, { ticketId: 18630, body: 'Revisión', minutes: 30, visibility: 'internal' });
});

test('sin conector se exporta a CSV (y deja de proponerse); la exportación se puede deshacer', async () => {
  await ana.call('POST', '/api/time/samples', { samples: run('chrome.exe', 'Tarea 18640 - Migración de correo', 100, 20) });
  const day = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  const p = day.proposals.find((x) => x.ticket_ref === '18640');
  const r = await ana.call('POST', '/api/time/export', { items: [{ day: DAY, ticket_ref: '18640', ticket_title: 'Migración; correo', minutes: p.minutes, description: 'Migración "fase 1"', block_ids: p.block_ids }] });
  assert.equal(r.status, 200);
  assert.match(r.data.csv, /^﻿fecha;ticket;asunto;cliente;minutos;inicio;fin;descripcion\r\n/);
  assert.match(r.data.csv, /18640;"Migración; correo";;15;/);
  assert.match(r.data.csv, /"Migración ""fase 1"""/);
  const after1 = (await ana.call('GET', `/api/time/day?date=${DAY}`)).data;
  assert.ok(!after1.proposals.some((x) => x.ticket_ref === '18640'));
  const e = after1.entries.find((x) => x.ticket_ref === '18640');
  assert.equal(e.undoable, true);
  assert.equal((await ben.call('DELETE', `/api/time/entries/${e.id}`)).status, 404);
  assert.equal((await ana.call('DELETE', `/api/time/entries/${e.id}`)).status, 200);
  assert.ok((await ana.call('GET', `/api/time/day?date=${DAY}`)).data.proposals.some((x) => x.ticket_ref === '18640'));
});

test('reuniones del calendario y clientes conocidos ayudan a asignar lo que no lleva número', () => {
  const ctx = matchContext(db, users.ana, Date.now());
  ctx.meetings.push({ start: T0, end: T0 + 30 * MIN, title: 'Seguimiento proyecto Hostelería Norte', client: 'Hostelería Norte' });
  ctx.clients.push({ name: 'Talleres Pérez S.L.', norm: 'talleres perez' });
  const meet = matchBlock({ app: 'ms-teams', title: 'Reunión | Microsoft Teams', family: 'ms-teams|reunion', started_at: T0 + 5 * MIN, ended_at: T0 + 25 * MIN }, ctx);
  assert.equal(meet.match_source, 'meeting');
  assert.equal(meet.client, 'Hostelería Norte');
  const cl = matchBlock({ app: 'excel', title: 'Inventario Talleres Perez.xlsx - Excel', family: 'excel|x', started_at: T0, ended_at: T0 + MIN }, ctx);
  assert.equal(cl.client, 'Talleres Pérez S.L.');
  assert.equal(matchBlock({ app: 'excel', title: 'Hoja1', family: 'excel|hoja1', started_at: T0, ended_at: T0 + MIN }, ctx), null);
});

test('la actividad se borra a los 30 días', () => {
  const now = Date.now();
  const ins = db.prepare("INSERT INTO time_blocks (id, user_id, started_at, ended_at, app, title, family, created_at) VALUES (?, ?, ?, ?, 'x', 'x', 'x|x', ?)");
  ins.run('viejo', users.ana.id, now - 40 * 86400e3, now - 40 * 86400e3 + MIN, now);
  ins.run('reciente', users.ana.id, now - 29 * 86400e3, now - 29 * 86400e3 + MIN, now);
  const r = purgeOld(db, now);
  assert.ok(r.blocks >= 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM time_blocks WHERE id = 'viejo'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM time_blocks WHERE id = 'reciente'").get().n, 1);
});

test('el recordatorio: una tarjeta tranquila al final del día con lo que falta, solo para su dueña, y se puede descartar', async () => {
  const u = users.ana;
  const at = (h, m = 0) => { const d = new Date(T0); d.setHours(h, m, 0, 0); return d.getTime(); };
  assert.deepEqual(timeNudges(db, u, at(11)), [], 'nunca mientras trabaja');
  const card = timeNudges(db, u, at(18, 30)).find((i) => i.key === `time:${DAY}`);
  assert.ok(card, 'a las 18:30 sale');
  assert.match(card.title, /^Hoy: .* sin imputar en \d+ tareas?$/);
  assert.equal(card.actions[0].path, '#/tiempo');
  // A las 17:30, si se ha ido (10 minutos sin actividad), también.
  assert.ok(timeNudges(db, u, at(17, 30)).some((i) => i.key === `time:${DAY}`));
  assert.deepEqual(timeNudges(db, users.root, at(18, 30)), [], 'el administrador no ve la tarjeta de ana');
  assert.equal((await ana.call('PUT', '/api/time/settings', { nudge_at: '19:15' })).data.nudge_at, '19:15');
  assert.equal((await ana.call('PUT', '/api/time/settings', { nudge_at: '25:00' })).status, 400);
  await ana.call('PUT', '/api/time/settings', { nudges: false });
  assert.deepEqual(timeNudges(db, u, at(19, 30)), [], 'con los recordatorios apagados, nada');
  await ana.call('PUT', '/api/time/settings', { nudges: true });
  // «Hoy no» (la acción de la tarjeta): hoy ya no vuelve.
  assert.equal((await ana.call('POST', '/api/time/nudge/dismiss', { kind: 'day', day: DAY })).status, 200);
  assert.ok(!timeNudges(db, u, at(19, 30)).some((i) => i.key === `time:${DAY}`));
});
