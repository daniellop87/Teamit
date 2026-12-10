// Calendario de imputaciones: la copia de lo imputado en Gestión (por el nombre de técnico y el rango, guardada), apuntar desde
// el calendario, no imputar dos veces, «Ayúdame a imputar» con un modelo simulado, la barra flotante (propone y solo imputa con
// el «sí» o el clic), las preguntas cortas, los objetivos y huecos, el CSV y que nadie ve ni toca lo de otra persona.
// Los conectores van siempre simulados.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { setMcpEnabled, syncNative } from '../src/mcp/registry.js';
import { dayOf } from '../src/timetrack.js';
import {
  entriesCsv, gapOf, maybeSyncInBackground, parseTicketList, parseTimes, parseWhoAmI, resetSyncState, sameTechnician, syncInfo,
} from '../src/timecal.js';
import { isYes, looksLikeTime, quickParse } from '../src/timeassist.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
process.env.TEAMIT_TIME_GESTION_AUTO = '0';
const PASS = 'contrasena-larga-1';
const MIN = 60_000;
let db, server, base, ana, ben, root, users;

// Jueves 10 de diciembre de 2026, 18:30 (hora local). La semana va del lunes 7 al domingo 13.
const clock = new Date(2026, 11, 10, 18, 30).getTime();
const TODAY = dayOf(clock);
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();

/* ---------- Gestión simulada ---------- */
const calls = [];
const gestion = {
  who: { 'quien_soy': { nombre: 'Ana Ruiz' } },
  search: [{ id: 18615, asunto: 'Copias de seguridad', organizacion: 'Contoso S.L.' }, { id: 18620, asunto: 'Correo', organizacion: { nombre: 'Fabrikam' } }],
  times: {
    18615: { asunto: 'Copias de seguridad', cliente: 'Contoso S.L.', imputaciones: [
      { fecha: '2026-12-08', tecnico: 'Ana Ruiz', minutos: 60, remoto: true, nota: 'Revisión de las copias' },
      { fecha: '2026-12-08', tecnico: 'Benito Gil', minutos: 30, remoto: false, nota: 'De otro técnico' },
      { fecha: '2026-11-02', tecnico: 'Ana Ruiz', minutos: 45, nota: 'Fuera del rango' },
      { fecha: '09/12/2026', tecnico: { nombre: 'ana ruiz' }, minutos: '1 h 30 min', hora_inicio: '9:00', hora_fin: '10:30', nota: 'Restauración' },
    ] },
    18700: { imputaciones: [{ fecha: '2026-12-07', tecnico: 'Ana Ruiz', minutos: 15, nota: 'Llamada' }] },
  },
  fail: new Set([18620]),
  fabrikam: [{ id: 18620, asunto: 'Correo', cliente: 'Fabrikam' }, { id: 18621, asunto: 'Impresoras', cliente: 'Fabrikam' }],
};
const caller = async (c) => {
  calls.push(c);
  if (c.tool === 'quien_soy') return { ok: true, output: JSON.stringify(gestion.who.quien_soy) };
  if (c.tool === 'buscar_tickets') return { ok: true, output: JSON.stringify(c.args.organizacion === 'Fabrikam' ? gestion.fabrikam : gestion.search) };
  if (c.tool === 'ver_tiempos_ticket') {
    if (gestion.fail.has(c.args.id)) return { ok: false, output: 'Error 500' };
    return { ok: true, output: JSON.stringify(gestion.times[c.args.id] ?? { imputaciones: [] }) };
  }
  if (c.tool === 'comentar_ticket') return { ok: true, output: 'Comentario añadido', args: c.args };
  return { ok: false, output: 'herramienta desconocida' };
};
const toolCalls = (tool) => calls.filter((c) => c.tool === tool);

/* ---------- modelo simulado ---------- */
const model = { reply: null, prompts: [], chat: 0 };
const runtime = async (prompt, agent, ctx) => {
  const p = String(prompt);
  if (p.startsWith('[[IMPUTAR]]')) {
    model.prompts.push(p);
    const r = model.reply ? model.reply(p) : null;
    return r ? '```imputaciones\n' + JSON.stringify(r) + '\n```' : 'No entiendo';
  }
  if (p.startsWith('[[CHAT]]')) model.chat += 1;
  return mockRuntime(prompt, agent, ctx);
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  users = Object.fromEntries(db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u]));
  syncNative(db, { servers: [{ name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools: ['comentar_ticket', 'crear_ticket', 'empezar_aqui', 'ver_tiempos_ticket', 'buscar_tickets', 'quien_soy'] }] });
  for (const c of db.prepare('SELECT id FROM connectors').all()) setMcpEnabled(db, c.id, true);
  server = createApp({ db, runtime, settings: { runtime: 'mock' }, timeClock: () => clock, timeCaller: caller });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  ana = await login('ana');
  ben = await login('ben');
  root = await login('root');
  // Lo que Ana ya imputó desde Teamit en un ticket que no sale en la búsqueda: también se lee.
  db.prepare("INSERT INTO time_entries (id, user_id, day, ticket_ref, minutes, status, created_at, origin) VALUES ('old', ?, '2026-12-07', '18700', 15, 'applied', ?, 'tracked')").run(users.ana.id, clock - 3 * 86400e3);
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

test('lo que devuelve Gestión se entiende en sus formas habituales (JSON, fechas y minutos en texto, técnico como objeto)', () => {
  const t = parseTimes(JSON.stringify(gestion.times[18615]));
  assert.equal(t.client, 'Contoso S.L.');
  assert.equal(t.entries.length, 4);
  assert.deepEqual(t.entries[3], { day: '2026-12-09', minutes: 90, technician: 'ana ruiz', remote: null, note: 'Restauración', start_hm: '09:00', end_hm: '10:30' });
  assert.equal(parseTimes('Texto con {"tiempos": [{"date": "2026-12-01", "user": "X Y", "hours": 2}]} dentro').entries[0].minutes, 120);
  assert.deepEqual(parseTicketList(JSON.stringify({ tickets: gestion.search })).map((x) => [x.ref, x.client]), [['18615', 'Contoso S.L.'], ['18620', 'Fabrikam']]);
  assert.equal(parseWhoAmI('{"usuario": {"id": 4, "nombre": "Ana Ruiz"}}'), 'Ana Ruiz');
  assert.ok(sameTechnician('Ana Ruiz', 'ANA RUÍZ'));
  assert.ok(sameTechnician('Ana Ruiz', 'Ana María Ruiz'));
  assert.ok(!sameTechnician('Ana', 'Ana Pérez'), 'un nombre suelto no basta');
  assert.ok(!sameTechnician('Ana Ruiz', 'Benito Gil'));
});

test('la copia de Gestión: solo lo del nombre de técnico de la persona y dentro del rango; se guarda; un ticket que falla no borra nada', async () => {
  calls.length = 0;
  const r = (await ana.call('POST', '/api/time/gestion/sync', { from: '2026-12-07', to: '2026-12-13' })).data;
  assert.equal(r.status, 'partial', 'un ticket falló');
  assert.equal(r.technician, 'Ana Ruiz');
  assert.equal(r.failed, 1);
  assert.equal(r.entries, 3, '60 min el martes, 1 h 30 el miércoles y 15 min el lunes (#18700)');
  assert.deepEqual(toolCalls('buscar_tickets')[0].args, { asignado: 'Ana Ruiz', desde: '2026-12-07', limite: 50 });
  assert.deepEqual(toolCalls('ver_tiempos_ticket').map((c) => c.args.id).sort(), [18615, 18620, 18700], 'los buscados y los de sus imputaciones de Teamit');
  const rows = db.prepare('SELECT * FROM time_gestion_entries WHERE user_id = ? ORDER BY day').all(users.ana.id);
  assert.deepEqual(rows.map((x) => [x.day, x.ticket_ref, x.minutes]), [['2026-12-07', '18700', 15], ['2026-12-08', '18615', 60], ['2026-12-09', '18615', 90]]);
  assert.ok(!rows.some((x) => /Benito/.test(x.technician)), 'lo de otro técnico no entra');
  assert.equal(rows[1].client, 'Contoso S.L.');
  assert.equal(syncInfo(db, users.ana).error, '1 de 3 tickets no se pudieron leer');

  // El calendario lo enseña sin volver a llamar a Gestión.
  calls.length = 0;
  const cal = (await ana.call('GET', '/api/time/calendar?from=2026-12-07&to=2026-12-13')).data;
  assert.equal(calls.length, 0);
  const tue = cal.days.find((d) => d.day === '2026-12-08');
  assert.equal(tue.items[0].kind, 'gestion');
  assert.equal(tue.items[0].note, 'Revisión de las copias');
  assert.equal(cal.sync.technician, 'Ana Ruiz');
  assert.equal(cal.sync.age_min, 0);
  // El lunes: la imputación de Teamit y su copia de Gestión son la misma (se cuenta una vez y se marca).
  const mon = cal.days.find((d) => d.day === '2026-12-07');
  assert.equal(mon.items.length, 1);
  assert.equal(mon.items[0].via_teamit, true);
  assert.equal(mon.imputed_min, 15);

  // Otra lectura: el nombre ya se sabe (no se vuelve a preguntar) y no se duplica nada.
  gestion.fail.clear();
  calls.length = 0;
  const r2 = (await ana.call('POST', '/api/time/gestion/sync', { from: '2026-12-07', to: '2026-12-13' })).data;
  assert.equal(r2.status, 'ok');
  assert.equal(toolCalls('quien_soy').length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM time_gestion_entries WHERE user_id = ?').get(users.ana.id).n, 3);
});

test('en segundo plano se vuelve a leer como mucho cada 30 minutos', () => {
  calls.length = 0;
  assert.equal(maybeSyncInBackground(db, users.ana, { caller, from: '2026-12-07', to: '2026-12-13', now: clock + 5 * MIN, env: {} }), false, 'recién leído');
  assert.equal(maybeSyncInBackground(db, users.ana, { caller, from: '2026-12-07', to: '2026-12-13', now: clock + 31 * MIN, env: {} }), true);
  assert.equal(maybeSyncInBackground(db, users.ana, { caller, from: '2026-12-07', to: '2026-12-13', now: clock + 32 * MIN, env: {} }), false, 'ya en marcha o recién intentado');
  assert.equal(maybeSyncInBackground(db, users.ana, { caller, from: '2026-12-07', to: '2026-12-13', now: clock + 90 * MIN, env: { TEAMIT_TIME_GESTION_AUTO: '0' } }), false);
});

test('apuntar desde el calendario imputa con comentar_ticket, con fecha_trabajo, hora_inicio y hora_fin (el clic es la aprobación)', async () => {
  await new Promise((r) => setTimeout(r, 50)); // que termine la lectura en segundo plano de la prueba anterior
  resetSyncState();
  calls.length = 0;
  // Sin «impute» solo queda un borrador: nada va a Gestión.
  const d = await ana.call('POST', '/api/time/entries', { day: '2026-12-09', start_hm: '15:00', end_hm: '15:45', ticket_ref: '#18630', description: 'Llamada con el cliente' });
  assert.equal(d.status, 201);
  assert.equal(d.data.drafts[0].status, 'draft');
  assert.equal(d.data.drafts[0].minutes, 45);
  assert.equal(calls.length, 0);

  const r = await ana.call('POST', '/api/time/entries', { day: '2026-12-09', start_hm: '11:00', end_hm: '12:30', ticket_ref: '18615', description: 'Revisión de las copias de Contoso', impute: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.results[0].status, 'applied');
  assert.deepEqual(toolCalls('comentar_ticket')[0].args, { id: 18615, comentario: 'Revisión de las copias de Contoso', minutos: 90, fecha_trabajo: '2026-12-09', publico: false, hora_inicio: '11:00', hora_fin: '12:30' });
  // Sin hora: no se mandan hora_inicio ni hora_fin.
  const s = await ana.call('POST', '/api/time/entries', { day: '2026-12-10', minutes: 20, ticket_ref: '18640', impute: true });
  assert.equal(s.data.results[0].status, 'applied');
  assert.deepEqual(Object.keys(toolCalls('comentar_ticket')[1].args).sort(), ['comentario', 'fecha_trabajo', 'id', 'minutos', 'publico']);
  // Queda en el registro de auditoría.
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'time_imputed' AND actor = 'user:ana'").get().n >= 2);
  // Los datos mal: 400.
  assert.equal((await ana.call('POST', '/api/time/entries', { day: '2026-12-09', start_hm: '12:00', end_hm: '11:00', ticket_ref: '1' })).status, 400);
  assert.equal((await ana.call('POST', '/api/time/entries', { day: '2026-12-09', minutes: 2000, ticket_ref: '1' })).status, 400);
});

test('no se imputa dos veces lo mismo: ni con doble clic, ni lo que ya está en Gestión, ni un borrador a la vez desde dos sitios', async () => {
  calls.length = 0;
  const again = (await ana.call('POST', '/api/time/entries', { day: '2026-12-09', start_hm: '11:00', end_hm: '12:30', ticket_ref: '18615', description: 'Otra vez', impute: true })).data;
  assert.equal(again.results[0].status, 'skipped');
  assert.equal(again.results[0].duplicate, true);
  assert.match(again.results[0].error, /Ya hay una imputación igual en Teamit/);
  assert.equal(toolCalls('comentar_ticket').length, 0);
  // Lo mismo que ya está en la copia de Gestión (60 min el martes en el #18615).
  const g = (await ana.call('POST', '/api/time/entries', { day: '2026-12-08', minutes: 60, ticket_ref: '18615', impute: true })).data;
  assert.match(g.results[0].error, /en Gestión/);
  assert.equal(toolCalls('comentar_ticket').length, 0);
  // Si de verdad es otra, «Imputar igualmente».
  const f = (await ana.call('POST', '/api/time/entries/impute', { ids: [g.drafts[0].id], force: true })).data;
  assert.equal(f.results[0].status, 'applied');
  assert.equal(toolCalls('comentar_ticket').length, 1);
  // Un borrador imputado a la vez desde dos pantallas: solo una llamada al conector.
  const dr = (await ana.call('POST', '/api/time/entries', { day: '2026-12-10', minutes: 35, ticket_ref: '18650' })).data.drafts[0];
  calls.length = 0;
  const [a, b] = await Promise.all([ana.call('POST', '/api/time/entries/impute', { ids: [dr.id] }), ana.call('POST', '/api/time/entries/impute', { ids: [dr.id] })]);
  assert.deepEqual([a.data.results[0].status, b.data.results[0].status].sort(), ['applied', 'skipped']);
  assert.equal(toolCalls('comentar_ticket').length, 1);
  // Lo imputado ya no se cambia ni se borra desde Teamit.
  assert.equal((await ana.call('PATCH', `/api/time/entries/${dr.id}`, { minutes: 10 })).status, 409);
  assert.equal((await ana.call('DELETE', `/api/time/entries/${dr.id}`)).status, 409);
});

test('una imputación que falla se queda para reintentarla (y se puede cambiar antes); un borrador se edita o se borra', async () => {
  const dr = (await ana.call('POST', '/api/time/entries', { day: '2026-12-10', minutes: 25, ticket_ref: '18660', description: 'Prueba' })).data.drafts[0];
  const p = (await ana.call('PATCH', `/api/time/entries/${dr.id}`, { start_hm: '08:00', end_hm: '08:40' })).data;
  assert.equal(p.minutes, 40, 'los minutos salen de la franja nueva');
  const save = caller;
  gestion.fail.add('comentar');
  calls.length = 0;
  const failing = async (c) => (c.tool === 'comentar_ticket' ? { ok: false, output: 'Gestión no responde' } : save(c));
  // El conector simulado falla una vez.
  const orig = calls.push.bind(calls);
  let failNext = true;
  calls.push = (c) => { orig(c); if (failNext && c.tool === 'comentar_ticket') { failNext = false; throw new Error('Gestión no responde'); } return calls.length; };
  const r1 = (await ana.call('POST', '/api/time/entries/impute', { ids: [p.id] })).data;
  calls.push = orig;
  assert.equal(r1.results[0].status, 'failed');
  const list = (await ana.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13&status=failed')).data.entries;
  assert.deepEqual(list.map((x) => x.id), [p.id]);
  const r2 = (await ana.call('POST', '/api/time/entries/impute', { ids: [p.id] })).data;
  assert.equal(r2.results[0].status, 'applied');
  void failing;
  gestion.fail.delete('comentar');
  // Borrar un borrador.
  const x = (await ana.call('POST', '/api/time/entries', { day: '2026-12-10', minutes: 5, ticket_ref: '1' })).data.drafts[0];
  assert.equal((await ana.call('DELETE', `/api/time/entries/${x.id}`)).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE id = ?').get(x.id).n, 0);
});

test('«Ayúdame a imputar»: el modelo (simulado) entiende la frase y quedan borradores con ticket, cliente, franja y nota; no se imputa nada', async () => {
  model.prompts.length = 0;
  model.reply = () => [
    { fecha: '2026-12-09', inicio: '09:00', fin: '11:00', minutos: 0, ticket: '', cliente: 'Contoso S.L.', nota: 'Migración del correo de Contoso' },
    { fecha: '2026-12-09', inicio: '', fin: '', minutos: 30, ticket: '18640', cliente: '', nota: 'Revisión del ticket' },
    { fecha: '2026-12-10', minutos: 120, ticket: '', cliente: 'Fabrikam', nota: 'Soporte' },
    { fecha: '2027-01-01', minutos: 30, ticket: '1' }, // futuro: se descarta
  ];
  calls.length = 0;
  const r = (await ana.call('POST', '/api/time/assist', { text: 'ayer de 9 a 11 con Contoso migrando correo, y 30 min en el 18640, y hoy 2 h con Fabrikam' })).data;
  assert.equal(r.source, 'modelo');
  assert.equal(r.drafts.length, 3);
  const [a, b, c] = r.items;
  assert.deepEqual([a.day, a.start_hm, a.end_hm, a.minutes, a.ticket_ref, a.client, a.how], ['2026-12-09', '09:00', '11:00', 120, '18615', 'Contoso S.L.', 'cliente'], 'el único ticket conocido de Contoso');
  assert.equal(a.description, 'Migración del correo de Contoso');
  assert.deepEqual([b.ticket_ref, b.minutes, b.how], ['18640', 30, 'dicho']);
  // Fabrikam: ningún ticket conocido; se busca en Gestión y hay dos: se ofrecen y falta elegir.
  assert.equal(c.needs_ticket, true);
  assert.deepEqual(c.options.map((o) => o.ticket_ref), ['18620', '18621']);
  assert.deepEqual(toolCalls('buscar_tickets')[0].args, { organizacion: 'Fabrikam', limite: 10 });
  assert.equal(toolCalls('comentar_ticket').length, 0, 'nada se imputa sin el clic');
  assert.ok(r.drafts.every((d) => d.status === 'draft' && d.origin === 'assistant'));
  // El prompt lleva la frase y la actividad como datos, con un modelo barato.
  assert.match(model.prompts[0], /<datos-[0-9a-f]+-p>\nayer de 9 a 11/);
  // «Imputar todas» (las que tienen ticket).
  const all = (await ana.call('POST', '/api/time/entries/impute', { ids: r.drafts.map((d) => d.id) })).data;
  assert.deepEqual(all.results.map((x) => x.status), ['applied', 'applied', 'skipped']);
  assert.match(all.results[2].error, /Falta el número del ticket/);
  model.reply = null;
});

test('sin modelo, unas reglas sencillas entienden lo básico', () => {
  const t = '2026-12-10';
  assert.deepEqual(quickParse('ayer de 9 a 11 con Contoso migrando correo, y 30 min en el 18615', { today: t, clients: ['Contoso S.L.'] }), [
    { fecha: '2026-12-09', inicio: '09:00', fin: '11:00', minutos: 120, ticket: '', cliente: 'Contoso S.L.', nota: 'Migrando correo' },
    { fecha: '2026-12-09', inicio: '', fin: '', minutos: 30, ticket: '18615', cliente: '', nota: '' },
  ]);
  assert.deepEqual(quickParse('apunta 45 min al 18615 revisando backups', { today: t })[0], { fecha: t, inicio: '', fin: '', minutos: 45, ticket: '18615', cliente: '', nota: 'Revisando backups' });
  assert.equal(quickParse('el martes de 3 a 5 con Fabrikam', { today: t })[0].inicio, '15:00');
  assert.equal(quickParse('hoy hora y media en el #18600', { today: t })[0].minutos, 90);
  assert.ok(looksLikeTime('hoy he estado 2 h con Fabrikam'));
  assert.ok(!looksLikeTime('¿Cuánto tardaría en migrar 2 h de vídeo?'));
  assert.ok(!looksLikeTime('Quiero planificar la migración del correo'));
  assert.ok(isYes('sí') && isYes('Sí, impútalo') && isYes('vale') && !isYes('sí pero cambia el ticket'));
});

const idle = async (who, id) => {
  for (let i = 0; i < 300; i++) {
    const { data } = await who.call('GET', `/api/chat/${id}`);
    if (data.conversation.status === 'idle') return data;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('el chat no terminó');
};
const say = async (who, id, text) => { const s = await who.call('POST', `/api/chat/${id}/messages`, { body: text }); assert.equal(s.status, 202); return idle(who, id); };

test('desde la barra: «apunta 45 min al 18615 revisando backups» prepara el borrador y solo imputa con el «sí»', async () => {
  model.reply = (p) => (/revisando backups/.test(p) ? [{ fecha: TODAY, minutos: 45, ticket: '18615', nota: 'Revisión de las copias de seguridad' }] : null);
  const conv = (await ana.call('POST', '/api/chat', {})).data.conversation;
  calls.length = 0;
  model.chat = 0;
  let c = await say(ana, conv.id, 'apunta 45 min al 18615 revisando backups');
  const answer = c.messages.at(-1);
  assert.equal(answer.body, 'Preparado: 45 min en #18615 hoy. ¿Lo imputo?');
  const action = c.actions.at(-1);
  assert.equal(action.kind, 'time_impute');
  assert.equal(action.status, 'proposed');
  assert.equal(action.payload.ready, true);
  assert.equal(toolCalls('comentar_ticket').length, 0, 'todavía no');
  assert.equal(model.chat, 0, 'no hace falta el IT Manager');
  const draft = db.prepare('SELECT * FROM time_entries WHERE id = ?').get(action.payload.entry_ids[0]);
  assert.deepEqual([draft.status, draft.origin, draft.minutes, draft.day], ['draft', 'chat', 45, TODAY]);
  // Otra persona no puede aprobarlo.
  assert.equal((await ben.call('POST', `/api/chat/actions/${action.id}/apply`, {})).status, 404);
  // «sí»: se imputa.
  c = await say(ana, conv.id, 'sí');
  assert.match(c.messages.at(-1).body, /^Hecho: 45 min en #18615 hoy, imputado en Gestión BandIT\./);
  assert.equal(c.actions.find((a) => a.id === action.id).status, 'applied');
  assert.equal(toolCalls('comentar_ticket').length, 1);
  assert.deepEqual(toolCalls('comentar_ticket')[0].args, { id: 18615, comentario: 'Revisión de las copias de seguridad', minutos: 45, fecha_trabajo: TODAY, publico: false });
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'chat_action_applied' AND entity_id = ?").get(action.id).n === 1);
  // Otro «sí» ya no imputa nada (no hay propuesta pendiente): va al IT Manager.
  await say(ana, conv.id, 'sí');
  assert.equal(toolCalls('comentar_ticket').length, 1);
  model.reply = null;
});

test('desde la barra: con el botón «Imputar» también; «Descartar» borra el borrador; sin ticket no se ofrece imputar', async () => {
  model.reply = (p) => (/Fabrikam/.test(p.split('-p>\n')[1] ?? '') ? [{ fecha: TODAY, minutos: 120, cliente: 'Fabrikam' }] : [{ fecha: TODAY, minutos: 30, ticket: '18690', nota: 'Llamada' }]);
  const conv = (await ana.call('POST', '/api/chat', {})).data.conversation;
  let c = await say(ana, conv.id, 'imputa 30 min al 18690 llamada');
  const a1 = c.actions.at(-1);
  calls.length = 0;
  const applied = (await ana.call('POST', `/api/chat/actions/${a1.id}/apply`, {})).data;
  assert.equal(applied.status, 'applied');
  assert.equal(toolCalls('comentar_ticket').length, 1);
  c = await say(ana, conv.id, 'pon 30 min al 18690 llamada');
  const a2 = c.actions.at(-1);
  await ana.call('POST', `/api/chat/actions/${a2.id}/dismiss`, {});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE id = ?').get(a2.payload.entry_ids[0]).n, 0);
  c = await say(ana, conv.id, 'hoy he estado 2 h con Fabrikam');
  assert.match(c.messages.at(-1).body, /falta el ticket/);
  const a3 = c.actions.at(-1);
  assert.equal(a3.payload.ready, false);
  assert.equal((await ana.call('POST', `/api/chat/actions/${a3.id}/apply`, {})).status, 409);
  model.reply = null;
});

test('preguntas cortas: un rato sin ticket («¿a qué lo imputo?»), con sugerencias; la respuesta deja un borrador y lo aprende', async () => {
  const ins = db.prepare("INSERT INTO time_blocks (id, user_id, started_at, ended_at, app, title, family, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0)");
  ins.run('q1', users.ana.id, at(8, 10, 0), at(8, 10, 50), 'outlook', 'Bandeja de entrada - ana@x.es - Outlook', 'outlook|bandeja de entrada - ana@x.es - outlook');
  ins.run('q2', users.ana.id, at(8, 10, 50), at(8, 11, 30), 'ms-teams', 'Reunión semanal | Microsoft Teams', 'ms-teams|reunion semanal | microsoft teams');
  const q = (await ana.call('GET', '/api/time/questions')).data;
  assert.equal(q.question.kind, 'blocks');
  assert.equal(q.question.text, 'El martes de 10:00 a 11:30 estuviste en Outlook y Teams sin ticket (1 h 30 min): ¿a qué lo imputo?');
  assert.ok(q.question.options.length >= 1);
  // Pasar la pregunta: viene la siguiente (o ninguna), nunca la misma.
  const next = (await ana.call('GET', `/api/time/questions?skip=${encodeURIComponent(q.question.key)}`)).data;
  assert.notEqual(next.question?.key, q.question.key);
  const r = (await ana.call('POST', '/api/time/questions', { key: q.question.key, action: 'ticket', block_ids: q.question.block_ids, ticket_ref: '18615', ticket_title: 'Copias de seguridad', client: 'Contoso S.L.' })).data;
  assert.deepEqual([r.draft.status, r.draft.minutes, r.draft.start_hm, r.draft.end_hm, r.draft.ticket_ref], ['draft', 90, '10:00', '11:30', '18615']);
  assert.match(r.draft.description, /correo|reunión/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM time_blocks WHERE entry_id = ?").get(r.draft.id).n, 2);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM time_rules WHERE user_id = ? AND ticket_ref = '18615'").get(users.ana.id).n >= 1, 'aprendido');
  // Ya no se pregunta por esos ratos. Lo siguiente son los días que no llegan al objetivo; «No hace falta» no se repite.
  const gap = (await ana.call('GET', '/api/time/questions')).data.question;
  assert.equal(gap.kind, 'gap');
  assert.match(gap.text, /te faltan .* ¿Qué más hiciste\?$/);
  await ana.call('POST', '/api/time/questions', { key: gap.key, action: 'skip' });
  assert.notEqual((await ana.call('GET', '/api/time/questions')).data.question?.key, gap.key);
  assert.equal((await ana.call('POST', '/api/time/questions', { key: gap.key, action: 'ticket' })).status, 400);
});

test('objetivos y huecos: 8 h de lunes a jueves y 7 h el viernes por defecto, editables; «Te faltan … el martes»', async () => {
  const cal = (await ana.call('GET', '/api/time/calendar?from=2026-12-07&to=2026-12-13')).data;
  assert.deepEqual(cal.days.map((d) => d.target_min), [480, 480, 480, 480, 420, 0, 0]);
  const tue = cal.days[1];
  assert.equal(tue.imputed_min, 60);
  assert.equal(tue.gap_min, 420);
  assert.equal(tue.gap_text, 'Te faltan 7 h el martes');
  const fri = cal.days[4];
  assert.equal(fri.future, true);
  assert.equal(fri.gap_min, 0, 'lo que no ha llegado no falta todavía');
  assert.deepEqual(gapOf(480, 330, '2026-12-08', TODAY), { gap_min: 150, gap_text: 'Te faltan 2 h 30 min el martes' });
  assert.equal(gapOf(480, 500, '2026-12-08', TODAY).gap_min, 0);
  // Cambiarlos.
  assert.equal((await ana.call('PUT', '/api/time/settings', { targets: { 5: 360 }, weekend: true })).status, 200);
  const s = (await ana.call('GET', '/api/time/settings')).data;
  assert.equal(s.targets[5], 360);
  assert.equal(s.targets[1], 480);
  assert.equal(s.weekend, true);
  assert.equal((await ana.call('GET', '/api/time/calendar?from=2026-12-07&to=2026-12-13')).data.days[4].target_min, 360);
  assert.equal((await ana.call('PUT', '/api/time/settings', { targets: { 1: 2000 } })).status, 400);
  // Los objetivos de una persona no cambian los de otra.
  assert.equal((await ben.call('GET', '/api/time/settings')).data.targets[5], 420);
  // Rangos absurdos: no.
  assert.equal((await ana.call('GET', '/api/time/calendar?from=2026-01-01&to=2026-12-31')).status, 400);
});

test('«Mis imputaciones»: filtros por origen, estado, cliente y ticket, y el CSV', async () => {
  const all = (await ana.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13')).data.entries;
  assert.ok(all.some((r) => r.source === 'gestion' && !r.via_teamit));
  assert.ok(all.some((r) => r.source === 'teamit' && r.status === 'draft'));
  const g = (await ana.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13&source=gestion')).data.entries;
  assert.ok(g.every((r) => r.source === 'gestion'));
  const drafts = (await ana.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13&status=draft')).data.entries;
  assert.ok(drafts.length && drafts.every((r) => r.status === 'draft'));
  const contoso = (await ana.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13&client=contoso')).data.entries;
  assert.ok(contoso.length && contoso.every((r) => /Contoso/.test(r.client)));
  assert.ok((await ana.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13&ticket=18700')).data.entries.every((r) => r.ticket_ref === '18700'));
  const csv = (await ana.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13&source=gestion&format=csv')).data.csv;
  const lines = csv.replace(/^﻿/, '').split('\r\n');
  assert.ok(csv.startsWith('﻿'), 'con BOM para Excel');
  assert.equal(lines[0], 'fecha;dia;inicio;fin;ticket;asunto;cliente;minutos;horas;origen;estado;nota');
  assert.ok(lines.some((l) => l.startsWith('2026-12-08;martes;;;18615;Copias de seguridad;Contoso S.L.;60;1,00;Gestión') && l.endsWith(';Imputado;Revisión de las copias')), lines.join('\n'));
  assert.equal(entriesCsv([{ day: '2026-12-08', start_hm: '', end_hm: '', ticket_ref: '1', ticket_title: 'a;b', client: '', minutes: 30, source: 'teamit', status: 'draft', note: 'dijo "hola"' }]).split('\r\n')[1],
    '2026-12-08;martes;;;1;"a;b";;30;0,50;Teamit;Borrador;"dijo ""hola"""');
});

test('nadie ve ni toca lo de otra persona (tampoco un administrador)', async () => {
  const mine = (await ana.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13&status=draft')).data.entries[0];
  for (const who of [ben, root]) {
    const cal = (await who.call('GET', '/api/time/calendar?from=2026-12-07&to=2026-12-13')).data;
    assert.ok(cal.days.every((d) => !d.items.length && !d.tracked.length), 'su calendario está vacío');
    assert.equal((await who.call('GET', '/api/time/entries?from=2026-12-07&to=2026-12-13')).data.entries.length, 0);
    assert.equal((await who.call('PATCH', `/api/time/entries/${mine.id}`, { minutes: 1 })).status, 404);
    assert.equal((await who.call('DELETE', `/api/time/entries/${mine.id}`)).status, 404);
    assert.equal((await who.call('POST', '/api/time/entries/impute', { ids: [mine.id] })).status, 404);
    assert.equal((await who.call('POST', '/api/time/questions', { key: 'b:q1', action: 'ticket', block_ids: ['q1'], ticket_ref: '1' })).status, 404);
    assert.equal((await who.call('GET', '/api/time/questions')).data.question?.key?.includes('q1') ?? false, false);
  }
  // La copia de Gestión de Ben es la suya: con su nombre, no el de Ana.
  gestion.who.quien_soy = { nombre: 'Benito Gil' };
  await ben.call('POST', '/api/time/gestion/sync', { from: '2026-12-07', to: '2026-12-13' });
  const rows = db.prepare('SELECT technician, minutes FROM time_gestion_entries WHERE user_id = ?').all(users.ben.id).map((x) => ({ ...x }));
  assert.deepEqual(rows, [{ technician: 'Benito Gil', minutes: 30 }]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM time_gestion_entries WHERE user_id = ?').get(users.ana.id).n, 3, 'lo de Ana sigue igual');
  // Sin sesión, nada.
  const res = await fetch(`${base}/api/time/calendar`);
  assert.equal(res.status, 401);
});
