// Recordatorios: fechas en castellano sin modelo, crear y cambiar solo los tuyos, repeticiones, posponer, que avisen una sola
// vez y con su propio aspecto (sin la luz roja), la detección en incidencias de Gestión (simulada: nunca un conector de
// verdad) sin duplicar, y «recuérdame…» en el chat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { makeAccess } from '../src/access.js';
import { buildInbox } from '../src/inbox.js';
import { nextOccurrence, parseWhen } from '../src/reminder_dates.js';
import { completeReminder, createReminder, notifyDue, reminderInboxItems, reminderIntent, snoozeTarget } from '../src/reminders.js';
import { detectForUser, mailFindings, pendingMention, ticketFindings } from '../src/reminder_detect.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_REMINDERS_PARSE_MODEL = '0';
const PASS = 'contrasena-larga-1';
const H = 3_600_000, DAY = 86_400_000;
let db, server, base, ana, ben, users;
let runtimeCalls = 0;
const runtime = async (...a) => { runtimeCalls += 1; return mockRuntime(...a); };

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  users = Object.fromEntries(db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u]));
  server = createApp({ db, runtime, reminderTools: { has: () => false, read: async () => null } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  ana = await login('ana'); ben = await login('ben');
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

/* ---------- fechas en castellano ---------- */

// Jueves 10 de diciembre de 2026, 11:00 (hora local).
const NOW = new Date(2026, 11, 10, 11, 0).getTime();
const L = (y, m, d, h = 9, mi = 0) => new Date(y, m - 1, d, h, mi).getTime();

test('fechas: «mañana a las 10», «el viernes», «en 2 horas», «el 15 de enero», «la semana que viene»', () => {
  const cases = [
    ['mañana a las 10 llamar a Vytrus por la licencia', L(2026, 12, 11, 10), false, 'Llamar a Vytrus por la licencia'],
    ['el viernes revisar las copias', L(2026, 12, 11), true, 'Revisar las copias'],
    ['en 2 horas mirar el correo de Ana', NOW + 2 * H, false, 'Mirar el correo de Ana'],
    ['el 15 de enero renovar el dominio', L(2027, 1, 15), true, 'Renovar el dominio'],
    ['la semana que viene preparar la oferta', L(2026, 12, 14), true, 'Preparar la oferta'],
    ['el lunes a las 9 y media llamar a Pepe', L(2026, 12, 14, 9, 30), false, 'Llamar a Pepe'],
    ['a las 5 enviar el informe', L(2026, 12, 10, 17), false, 'Enviar el informe'],
    ['en media hora café', NOW + 30 * 60_000, false, 'Café'],
    ['el 31/12 cerrar el mes', L(2026, 12, 31), true, 'Cerrar el mes'],
    ['pasado mañana por la tarde visita a Vytrus', L(2026, 12, 12, 16), false, 'Visita a Vytrus'],
  ];
  for (const [text, due, allDay, title] of cases) {
    const p = parseWhen(text, NOW);
    assert.equal(p.due_at, due, `${text}: ${new Date(p.due_at)}`);
    assert.equal(p.all_day, allDay, text);
    assert.equal(p.title, title, text);
  }
  // «el jueves» un jueves es el de la semana que viene; sin fecha, no se inventa ninguna.
  assert.equal(parseWhen('el jueves', NOW).due_at, L(2026, 12, 17));
  assert.equal(parseWhen('comprar tóner', NOW).due_at, null);
  assert.equal(parseWhen('comprar tóner', NOW).found, false);
  // Repeticiones.
  assert.deepEqual([parseWhen('cada lunes a las 9 revisar copias', NOW).repeat, parseWhen('cada lunes a las 9 revisar copias', NOW).due_at], ['weekly', L(2026, 12, 14, 9)]);
  assert.equal(parseWhen('de lunes a viernes a las 8:30 parte', NOW).repeat, 'weekdays');
  assert.equal(parseWhen('todos los días a las 18 fichar', NOW).due_at, L(2026, 12, 10, 18));
  assert.equal(parseWhen('el día 5 de cada mes facturar', NOW).due_at, L(2027, 1, 5));
});

test('repeticiones: la siguiente fecha de cada tipo', () => {
  const fri = L(2026, 12, 11, 8, 30);
  assert.equal(nextOccurrence(fri, 'daily', fri), L(2026, 12, 12, 8, 30));
  assert.equal(nextOccurrence(fri, 'weekly', fri), L(2026, 12, 18, 8, 30));
  assert.equal(nextOccurrence(fri, 'weekdays', fri), L(2026, 12, 14, 8, 30), 'del viernes salta al lunes');
  assert.equal(nextOccurrence(L(2026, 1, 31), 'monthly', L(2026, 2, 5)), L(2026, 2, 28), 'el 31 en febrero es el 28');
  assert.equal(nextOccurrence(L(2026, 1, 31), 'monthly', L(2026, 3, 1)), L(2026, 3, 31), 'y en marzo vuelve al 31');
  assert.equal(nextOccurrence(fri, 'none', fri), null);
  // Atrasado varios días: la siguiente ya en el futuro.
  assert.equal(nextOccurrence(L(2026, 12, 1, 9), 'daily', NOW), L(2026, 12, 11, 9));
});

/* ---------- crear, cambiar y solo lo tuyo ---------- */

test('CRUD: cada uno ve y toca solo los suyos; lo de otro responde como si no existiera', async () => {
  const r = await ana.call('POST', '/api/reminders', { title: 'Renovar el certificado', note: 'El de la VPN', due_at: Date.now() + DAY, repeat: 'none' });
  assert.equal(r.status, 201);
  assert.equal(r.data.source, 'manual');
  assert.equal(r.data.status, 'active');
  const id = r.data.id;
  assert.equal((await ana.call('GET', `/api/reminders/${id}`)).data.title, 'Renovar el certificado');
  for (const [m, p, b] of [['GET', ''], ['PATCH', '', { title: 'x' }], ['DELETE', ''], ['POST', '/done', {}], ['POST', '/snooze', { preset: '1h' }], ['POST', '/dismiss', {}]]) {
    assert.equal((await ben.call(m, `/api/reminders/${id}${p}`, b)).status, 404, `${m} ${p}`);
  }
  const list = (await ben.call('GET', '/api/reminders')).data;
  assert.equal(list.groups.flatMap((g) => g.items).length, 0, 'Ben no ve los de Ana');
  const mine = (await ana.call('GET', '/api/reminders')).data;
  assert.ok(mine.groups.find((g) => g.id === 'tomorrow').items.some((x) => x.id === id));
  const u = await ana.call('PATCH', `/api/reminders/${id}`, { title: 'Renovar el certificado de la VPN', important: true });
  assert.equal(u.data.title, 'Renovar el certificado de la VPN');
  assert.equal(u.data.important, true);
  assert.equal((await ana.call('POST', '/api/reminders', { title: '' })).status, 400);
  assert.equal((await ana.call('POST', '/api/reminders', { title: 'x', repeat: 'cada rato' })).status, 400);
  assert.equal((await ana.call('POST', '/api/reminders', { title: 'x', repeat: 'daily' })).status, 400, 'repetir sin fecha no');
  // Auditoría: queda quién y qué, nunca el título.
  const ev = db.prepare("SELECT * FROM events WHERE type = 'reminder_created' AND entity_id = ?").get(id);
  assert.equal(ev.actor, 'user:ana');
  assert.doesNotMatch(ev.detail, /certificado/);
  assert.equal((await ana.call('DELETE', `/api/reminders/${id}`)).status, 200);
  assert.equal((await ana.call('GET', `/api/reminders/${id}`)).status, 404);
  assert.equal((await fetch(`${base}/api/reminders`)).status, 401);
});

test('lista y calendario: grupos por fecha y repeticiones desplegadas', async () => {
  const now = Date.now();
  const late = (await ana.call('POST', '/api/reminders', { title: 'Vencido', due_at: now - 2 * DAY })).data;
  const none = (await ana.call('POST', '/api/reminders', { title: 'Sin fecha' })).data;
  const daily = (await ana.call('POST', '/api/reminders', { title: 'Parte diario', due_at: now + H, repeat: 'daily' })).data;
  const list = (await ana.call('GET', '/api/reminders')).data;
  const g = Object.fromEntries(list.groups.map((x) => [x.id, x.items.map((i) => i.id)]));
  assert.ok(g.overdue.includes(late.id));
  assert.ok(g.none.includes(none.id));
  const from = new Date(now); from.setHours(0, 0, 0, 0);
  const cal = (await ana.call('GET', `/api/reminders/calendar?from=${from.getTime()}&to=${from.getTime() + 7 * DAY}`)).data;
  assert.equal(cal.items.filter((i) => i.id === daily.id).length, 7, 'una vez por día en la semana');
  assert.ok(!cal.items.some((i) => i.id === none.id), 'lo que no tiene fecha no está en el calendario');
  assert.equal((await ana.call('GET', '/api/reminders/calendar?from=1&to=0')).status, 400);
  for (const r of [late, none, daily]) await ana.call('DELETE', `/api/reminders/${r.id}`);
});

/* ---------- hecho, posponer y avisar ---------- */

test('posponer: 1 hora, mañana a las 9, el lunes, o una fecha; vuelve a avisar en la nueva', async () => {
  assert.equal(snoozeTarget('1h', NOW), NOW + H);
  assert.equal(snoozeTarget('tomorrow', NOW), L(2026, 12, 11, 9));
  assert.equal(snoozeTarget('monday', NOW), L(2026, 12, 14, 9));
  const r = (await ana.call('POST', '/api/reminders', { title: 'Llamar al proveedor', due_at: Date.now() - 60_000 })).data;
  notifyDue(db);
  const before = db.prepare('SELECT notified_at FROM reminders WHERE id = ?').get(r.id).notified_at;
  assert.ok(before);
  const s = await ana.call('POST', `/api/reminders/${r.id}/snooze`, { preset: '1h' });
  assert.equal(s.status, 200);
  assert.ok(Math.abs(s.data.due_at - (Date.now() + H)) < 5000);
  assert.equal(s.data.notified_at, null, 'avisará otra vez en la nueva hora');
  assert.equal(s.data.snooze_count, 1);
  assert.equal((await ana.call('POST', `/api/reminders/${r.id}/snooze`, { until: Date.now() - H })).status, 400, 'en el pasado no');
  assert.equal((await ana.call('POST', `/api/reminders/${r.id}/snooze`, {})).status, 400);
  await ana.call('DELETE', `/api/reminders/${r.id}`);
});

test('hecho: lo normal se cierra; lo que se repite pasa a la siguiente fecha', () => {
  const ana = users.ana;
  const once = createReminder(db, ana, { title: 'Una vez', due_at: NOW - H }, { now: NOW - 2 * H }).reminder;
  assert.equal(completeReminder(db, ana, once.id, { now: NOW }).status, 'done');
  const rep = createReminder(db, ana, { title: 'Copias', due_at: L(2026, 12, 11, 8, 30), repeat: 'weekdays' }, { now: NOW }).reminder;
  const next = completeReminder(db, ana, rep.id, { now: L(2026, 12, 11, 9) });
  assert.equal(next.status, 'active');
  assert.equal(next.due_at, L(2026, 12, 14, 8, 30));
  db.prepare('DELETE FROM reminders WHERE id IN (?, ?)').run(once.id, rep.id);
});

test('avisa una sola vez por fecha, con su propio aspecto y sin la luz roja (salvo importante y vencido)', () => {
  const ana = users.ana;
  const now = Date.now();
  const r = createReminder(db, ana, { title: 'Revisar la licencia de Vytrus', due_at: now - 60_000 }, { now: now - H }).reminder;
  const fut = createReminder(db, ana, { title: 'Más tarde', due_at: now + H }, { now }).reminder;
  assert.equal(reminderInboxItems(db, ana, now).filter((i) => i.id === r.id).length, 0, 'antes de avisar no sale');
  const fired = notifyDue(db, now);
  assert.ok(fired.includes(r.id));
  assert.ok(!fired.includes(fut.id));
  assert.equal(notifyDue(db, now + 1000).filter((x) => x === r.id).length, 0, 'la segunda vuelta no repite');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'reminder_due' AND entity_id = ?").get(r.id).n, 1);

  const box = buildInbox(db, ana, makeAccess(db, ana), now);
  const it = box.items.find((i) => i.kind === 'reminder' && i.id === r.id);
  assert.ok(it, 'sale en la bandeja');
  assert.equal(it.severity, 'normal', 'tranquilo: no enciende lo urgente');
  assert.equal(it.who.name, 'Recordatorio');
  assert.deepEqual(it.actions.map((a) => a.label), ['Hecho', 'Posponer', 'Abrir']);
  assert.equal(it.key, `reminder:${r.id}:${r.due_at}`);
  assert.equal(box.counts.urgent, 0);
  assert.ok(box.counts.reminders >= 1);
  // Sin emojis en nada de lo que se enseña (ni en la tarjeta ni en el aviso): los iconos son vectoriales.
  const EMOJI = /[\p{Extended_Pictographic}\u{1F000}-\u{1FAFF}☀-➿]/u;
  assert.doesNotMatch(JSON.stringify(it), EMOJI);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT detail FROM events WHERE type = 'reminder_due'").all()), EMOJI);
  // Ben no lo ve.
  assert.ok(!buildInbox(db, users.ben, makeAccess(db, users.ben), now).items.some((i) => i.kind === 'reminder'));

  // Importante y vencido hace rato: entonces sí es urgente.
  const imp = createReminder(db, ana, { title: 'Pagar el dominio', due_at: now - 3 * H, important: true }, { now: now - 4 * H }).reminder;
  notifyDue(db, now);
  assert.equal(reminderInboxItems(db, ana, now).find((i) => i.id === imp.id).severity, 'urgent');
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
});

/* ---------- detección ---------- */

const TICKETS = {
  total: 5,
  tickets: [
    { id: 18602, asunto: 'Impresora no imprime', estado: 'Esperando cliente', organizacion: 'Vytrus', actualizado: '2026-12-01T10:00:00', url: 'https://gestion.example/t/18602' },
    { id: 18610, asunto: 'Alta de usuario', estado: 'En curso', organizacion: 'Acme', fecha_limite: '2026-12-11', actualizado: '2026-12-09T10:00:00' },
    { id: 18611, asunto: 'Instalar switch', estado: 'Nuevo', organizacion: 'Acme', visita_programada: '2026-12-11 16:00', actualizado: '2026-12-08' },
    { id: 18612, asunto: 'Ya cerrada', estado: 'Resuelto', fecha_limite: '2026-12-10' },
    { id: 18613, asunto: 'Sin prisa', estado: 'En curso', fecha_limite: '2027-03-01', actualizado: '2026-12-09' },
  ],
};
function fakeTools(log) {
  return {
    has: (tool) => ['quien_soy', 'buscar_tickets', 'ver_hilo_ticket'].includes(tool),
    async read(tool, args) {
      log.push({ tool, args });
      if (tool === 'quien_soy') return JSON.stringify({ correo: 'ana@example.com', nombre: 'Ana Pérez', rol: 'tecnico' });
      if (tool === 'buscar_tickets') return JSON.stringify(TICKETS);
      if (tool === 'ver_hilo_ticket') {
        return JSON.stringify({ comentarios: args.id === 18611 ? [{ autor: 'Luis', texto: '@Ana ¿puedes mirar el switch?', fecha: '2026-12-09 12:00' }] : [{ autor: 'Ana Pérez', texto: 'Mirado' }] });
      }
      return null;
    },
  };
}

test('incidencias: fecha límite, visita y «Esperando cliente» se sugieren sin modelo, una sola vez', async () => {
  const ana = users.ana;
  const f = ticketFindings(TICKETS.tickets, { now: NOW, soonDays: 2, waitingDays: 3 });
  assert.deepEqual(f.map((x) => x.kind).sort(), ['due', 'visit', 'waiting']);
  assert.equal(f.find((x) => x.kind === 'visit').due_at, L(2026, 12, 11, 15), 'una hora antes de la visita');
  assert.ok(!f.some((x) => x.source_ref === '18612'), 'lo resuelto no');
  assert.ok(!f.some((x) => x.source_ref === '18613'), 'lo lejano no');

  const log = [];
  runtimeCalls = 0;
  const r1 = await detectForUser(db, ana, { tools: fakeTools(log), runtime, now: NOW });
  assert.equal(runtimeCalls, 0, 'sin modelo: todo sale de los campos');
  assert.deepEqual(log.find((l) => l.tool === 'buscar_tickets').args, { asignado: 'Ana Pérez', limite: 100 });
  assert.ok(log.every((l) => ['quien_soy', 'buscar_tickets', 'ver_hilo_ticket'].includes(l.tool)), 'solo herramientas de lectura');
  assert.equal(r1.sources.ticket.created, 4, 'límite, visita, esperando cliente y la mención');
  const rows = db.prepare("SELECT * FROM reminders WHERE user_id = ? AND source = 'ticket'").all(ana.id);
  assert.ok(rows.every((x) => x.status === 'suggested' && x.created_by === 'agent'));
  assert.ok(rows.some((x) => /mencionan/.test(x.title)));
  assert.equal(rows.find((x) => x.source_ref === '18602').source_link, 'https://gestion.example/t/18602');
  assert.equal(db.prepare('SELECT self_name FROM reminder_settings WHERE user_id = ?').get(ana.id).self_name, 'Ana Pérez');

  // La segunda vez no duplica nada (y ya no pregunta quién es).
  const log2 = [];
  const r2 = await detectForUser(db, ana, { tools: fakeTools(log2), runtime, now: NOW + H });
  assert.equal(r2.created, 0);
  assert.ok(!log2.some((l) => l.tool === 'quien_soy'));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE user_id = ? AND source = 'ticket'").get(ana.id).n, 4);
  // Descartar una sugerencia: no vuelve.
  const one = rows[0];
  assert.equal((await (await login('ana')).call('POST', `/api/reminders/${one.id}/dismiss`, {})).status, 200);
  await detectForUser(db, ana, { tools: fakeTools([]), runtime, now: NOW + 2 * H });
  assert.equal(db.prepare('SELECT status FROM reminders WHERE id = ?').get(one.id).status, 'dismissed');
  // Las sugerencias no avisan: no salen como recordatorio que suena.
  notifyDue(db, NOW + 3 * DAY);
  assert.ok(!reminderInboxItems(db, ana, NOW + 3 * DAY).some((i) => i.id === one.id));
  // Benjamín no ve nada de esto.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?').get(users.ben.id).n, 0);
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
});

test('detección: «apuntar solo» los deja activos; «no» no consulta; con el tope diario no se llama más', async () => {
  const ana = users.ana;
  await ana_call('PUT', '/api/reminders/settings', { sources: { ticket: 'auto' } });
  await detectForUser(db, ana, { tools: fakeTools([]), runtime, now: NOW });
  assert.ok(db.prepare("SELECT * FROM reminders WHERE user_id = ? AND source = 'ticket'").all(ana.id).every((x) => x.status === 'active'));
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
  await ana_call('PUT', '/api/reminders/settings', { sources: { ticket: 'off' } });
  const log = [];
  await detectForUser(db, ana, { tools: fakeTools(log), runtime, now: NOW });
  assert.equal(log.length, 0);
  await ana_call('PUT', '/api/reminders/settings', { sources: { ticket: 'suggest' } });
  const log2 = [];
  const r = await detectForUser(db, ana, { tools: fakeTools(log2), runtime, now: NOW, env: { TEAMIT_REMINDERS_DAY_CALLS: '0' } });
  assert.equal(log2.length, 0);
  assert.equal(r.sources.ticket.status, 'budget');
  assert.equal((await ana_call('PUT', '/api/reminders/settings', { sources: { ticket: 'siempre' } })).status, 400);
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
});
const ana_call = (...a) => ana.call(...a);

test('correo y vigilancias: lo que piden con fecha, lo prometido y los avisos con fecha límite', () => {
  const r = mailFindings([
    { id: 'm1', subject: 'Oferta firewall', from: 'Luis', receivedDateTime: '2026-12-10T08:00:00Z', bodyPreview: '¿Puedes enviarme la oferta antes del viernes?' },
    { id: 'm2', subject: 'Comida', from: 'Eva', receivedDateTime: '2026-12-10T08:00:00Z', bodyPreview: 'Nos vemos.' },
  ], { now: NOW });
  assert.equal(r.found.length, 1);
  assert.equal(r.found[0].due_at, L(2026, 12, 11));
  const p = mailFindings([{ id: 's1', subject: 'Re: licencias', to: 'Vytrus', sentDateTime: '2026-12-10T09:00:00Z', bodyPreview: 'Te lo envío el lunes sin falta.' }], { sent: true, now: NOW });
  assert.equal(p.found[0].due_at, L(2026, 12, 14));
  assert.match(p.found[0].title, /^Prometiste/);
  assert.deepEqual(pendingMention([{ autor: 'Luis', texto: 'Hola @Ana mira esto' }, { autor: 'Ana Pérez', texto: 'Hecho' }], 'Ana Pérez'), null, 'ya contestó');
});

/* ---------- el chat ---------- */

test('chat: «recuérdame…» se apunta sin modelo y se confirma; «recuérdame qué…» es una pregunta', async () => {
  assert.equal(reminderIntent('recuérdame qué dijimos ayer', NOW), null);
  assert.equal(reminderIntent('¿me recuerdas el viernes?', NOW), null);
  assert.equal(reminderIntent('recuérdame mañana a las 10 llamar a Vytrus', NOW).title, 'Llamar a Vytrus');
  const conv = (await ana.call('POST', '/api/chat', {})).data.conversation;
  runtimeCalls = 0;
  const r = await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: 'Recuérdame mañana a las 10 llamar a Vytrus por la licencia' });
  assert.equal(r.status, 202);
  assert.equal(runtimeCalls, 0, 'no hace falta el modelo');
  const rem = db.prepare("SELECT * FROM reminders WHERE user_id = ? AND source = 'chat'").get(users.ana.id);
  assert.equal(rem.title, 'Llamar a Vytrus por la licencia');
  assert.equal(new Date(rem.due_at).getHours(), 10);
  assert.equal(rem.status, 'active');
  const msgs = r.data.messages;
  assert.equal(msgs.at(-1).role, 'assistant');
  assert.match(msgs.at(-1).body, /Apuntado en Recordatorios/);
  assert.match(msgs.at(-1).body, /mañana/);
  // Un mensaje normal sigue yendo al IT Manager.
  await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: 'hola, ¿qué tal?' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE user_id = ? AND source = 'chat'").get(users.ana.id).n, 1);
});

test('frase rápida: la fecha entendida se enseña antes de crear', async () => {
  const r = await ana.call('POST', '/api/reminders/parse', { text: 'el viernes a las 12 revisar la oferta' });
  assert.equal(r.status, 200);
  assert.equal(r.data.method, 'rules');
  assert.equal(r.data.title, 'Revisar la oferta');
  assert.match(r.data.when, /a las 12:00/);
  const none = await ana.call('POST', '/api/reminders/parse', { text: 'comprar tóner' });
  assert.equal(none.data.due_at, null);
  assert.equal(none.data.when, 'Sin fecha');
});
