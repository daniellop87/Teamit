// Recordatorios: fechas en castellano sin modelo, crear y cambiar solo los tuyos, repeticiones, posponer, que avisen una sola
// vez y con su propio aspecto (sin la luz roja), la detección en incidencias de Gestión (simulada: nunca un conector de
// verdad) sin duplicar, y «recuérdame…» en el chat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime, runTicket } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { makeAccess } from '../src/access.js';
import { buildInbox } from '../src/inbox.js';
import { nextOccurrence, parseWhen, toolDate } from '../src/reminder_dates.js';
import {
  completeReminder, createReminder, markAgendaSeen, notifyDue, prepareText, reminderChatLines, reminderInboxItems, reminderIntent, snoozeTarget, ticketOwner,
} from '../src/reminders.js';
import { detectForUser, isClosed, mailFindings, normTicket, pendingMention, teamVisitFindings, ticketFindings } from '../src/reminder_detect.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_REMINDERS_PARSE_MODEL = '0';
const PASS = 'contrasena-larga-1';
const H = 3_600_000, DAY = 86_400_000;
let db, server, base, ana, ben, users;
let runtimeCalls = 0;
// El chat: lo que «contesta» el IT Manager en cada prueba (chatReply) y los prompts que recibe.
let chatReply = null;
const prompts = [];
const runtime = async (prompt, agent, ctx) => {
  runtimeCalls += 1;
  if (String(prompt).startsWith('[[CHAT]]')) { prompts.push(String(prompt)); if (chatReply) return chatReply(String(prompt)); }
  return mockRuntime(prompt, agent, ctx);
};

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
  assert.deepEqual(it.actions.map((a) => a.label), ['Hecho', 'Posponer', 'Abrir', 'Prepárame esto']);
  assert.deepEqual(it.actions.at(-1), { id: 'prepare', label: 'Prepárame esto', method: 'GO', path: `#/recordatorios/${r.id}/preparar` }, 'solo abre la pantalla: nada se paga sin el clic');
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
  const v = f.find((x) => x.kind === 'visit');
  assert.equal(v.due_at, L(2026, 12, 11, 16), 'a la hora de la visita (así sale bien en el calendario)');
  assert.equal(v.lead_min, 60, 'y avisa una hora antes');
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

/* ---------- Gestión de verdad: la forma real de buscar_tickets y ver_ticket ---------- */

const sec = (ms) => String(Math.floor(ms / 1000));
const REAL_LIST = { desde: 0, limite: 5, orden: 'actualizado', tickets: [{ actualizado: '1796928570.815831', asignado_a: 'Marc Esteve', asunto: 'Revisar el switch de planta', creado: '1795517653.573353', estado: { id: 1000, nombre: 'NUEVO' }, gravedad: 'MINOR', id: 18239, organizacion: 'Garriga OiS', organizacion_id: 4, prioridad: 'MEDIUM', tipo_actuacion: 'Pack de Horas', tipo_ticket: 'Petición de Servicio' }], total_devueltos: 1 };
const REAL_DETAIL = { actualizado: '1796924428.136238', area_negocio: 'IT', asignado_a: 'Daniel López', asunto: 'Permisos', categoria_principal: 'Business', creado: '1796813755.043221', estado: { id: 2000, nombre: 'IN PROGRESS' }, fecha_cierre: '1796814000', fecha_visita: null, gravedad: 'MINOR', grupo: 'Nivel 1', id: 18588, organizacion: 'Pure SkinCare', organizacion_id: 106, otras_categorias: 'Usuarios / Permisos', presencial: 'No presencial', prioridad: 'MEDIUM', solicitante: 'Jose', tareas: {}, tecnico_externo: null, tipo_actuacion: 'Mantenimiento', tipo_ticket: 'Petición de Servicio' };

test('forma real de Gestión: segundos en texto, estado como objeto, organización y asignado', () => {
  assert.equal(toolDate('1796928570.815831'), 1796928570816);
  assert.equal(toolDate('1796814000'), 1796814000000);
  const t = normTicket(REAL_LIST.tickets[0]);
  assert.deepEqual([t.ref, t.title, t.status, t.status_id, t.client, t.assignee, t.updated_raw], ['18239', 'Revisar el switch de planta', 'nuevo', 1000, 'Garriga OiS', 'Marc Esteve', '1796928570.815831']);
  assert.equal(toolDate(t.updated), 1796928570816);
  assert.equal(isClosed(t), false);
  const d = normTicket(REAL_DETAIL);
  assert.equal(d.client, 'Pure SkinCare', 'organizacion, no organizacion_id');
  assert.equal(toolDate(d.close), 1796814000000);
  assert.equal(d.visit, null);
  assert.equal(isClosed(normTicket({ id: 1, estado: { id: 6000, nombre: 'CERRADO' } })), true);
  assert.equal(isClosed(normTicket({ id: 1, estado: { id: 5000, nombre: 'RESUELTO' } })), true);
  // «ESPERANDO IT» no es esperar al cliente; «ESPERANDO CLIENTE» sí, si lleva días sin moverse.
  const old = sec(NOW - 6 * DAY);
  const w = ticketFindings([
    { id: 1, asunto: 'a', estado: { id: 4000, nombre: 'ESPERANDO IT' }, actualizado: old },
    { id: 2, asunto: 'b', estado: { id: 3000, nombre: 'ESPERANDO CLIENTE' }, actualizado: old, organizacion: 'Vytrus' },
  ], { now: NOW, waitingDays: 3 });
  assert.deepEqual(w.map((x) => [x.kind, x.source_ref]), [['waiting', '2']]);
  assert.equal(w[0].client, 'Vytrus');
});

/** Un Gestión de mentira con la forma real: buscar_tickets sin fechas y ver_ticket con el detalle. */
function gestion(state, log) {
  return {
    has: (tool) => ['quien_soy', 'buscar_tickets', 'ver_ticket'].includes(tool),
    async read(tool, args) {
      log.push({ tool, args });
      if (tool === 'quien_soy') return JSON.stringify({ nombre: 'Ana Pérez' });
      if (tool === 'buscar_tickets') {
        const all = state.tickets.map((t) => ({ id: t.id, asunto: t.asunto, asignado_a: t.asignado_a, organizacion: t.organizacion, estado: t.estado, actualizado: t.actualizado, creado: '1795517653.573353' }));
        return JSON.stringify({ desde: 0, limite: args.limite, orden: 'actualizado', tickets: args.asignado ? all.filter((t) => t.asignado_a === args.asignado) : all });
      }
      if (tool === 'ver_ticket') return JSON.stringify(state.tickets.find((t) => t.id === args.id));
      return null;
    },
  };
}

test('incidencias reales: ver_ticket solo de lo que cambió; visitas del equipo con quién y dónde; si la visita se mueve, se mueve el recordatorio', async () => {
  const ana = users.ana;
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
  db.prepare("INSERT INTO team_people (id, name, gestion_name, created_at, updated_at) VALUES ('p-marc', 'Marc Esteve', 'Marc Esteve', 0, 0)").run();
  const state = { tickets: [
    { id: 18588, asunto: 'Permisos', asignado_a: 'Ana Pérez', organizacion: 'Pure SkinCare', estado: { id: 2000, nombre: 'IN PROGRESS' }, actualizado: '1796924428.136238', fecha_cierre: sec(L(2026, 12, 11, 12)), fecha_visita: null },
    { id: 18239, asunto: 'Revisar el switch de planta', asignado_a: 'Marc Esteve', organizacion: 'Garriga OiS', estado: { id: 1000, nombre: 'NUEVO' }, actualizado: '1796928570.815831', fecha_visita: sec(L(2026, 12, 14, 10)) },
    { id: 18240, asunto: 'Cerrada', asignado_a: 'Marc Esteve', organizacion: 'Acme', estado: { id: 6000, nombre: 'CERRADO' }, actualizado: '1796928570.1', fecha_visita: sec(L(2026, 12, 12, 10)) },
  ] };
  // Ana no organiza al equipo: «Visitas del equipo» viene apagado y lo enciende ella.
  assert.equal((await ana_call('GET', '/api/reminders/settings')).data.team_visits, false);
  assert.equal((await (await login('root')).call('GET', '/api/reminders/settings')).data.team_visits, true, 'a un administrador le viene encendido');
  assert.equal((await ana_call('PUT', '/api/reminders/settings', { team_visits: true, visit_days: 7 })).data.team_visits, true);

  const log = [];
  const r1 = await detectForUser(db, ana, { tools: gestion(state, log), runtime, now: NOW, env: {} });
  assert.deepEqual(log.filter((l) => l.tool === 'buscar_tickets').map((l) => l.args), [{ asignado: 'Ana Pérez', limite: 100 }, { limite: 300 }]);
  assert.deepEqual(log.filter((l) => l.tool === 'ver_ticket').map((l) => l.args.id).sort(), [18239, 18588], 'lo cerrado no se lee');
  assert.equal(r1.sources.team.created, 1);
  const visit = db.prepare("SELECT * FROM reminders WHERE user_id = ? AND source_key LIKE 'team-visit:18239:%'").get(ana.id);
  assert.equal(visit.title, 'Visita de Marc Esteve a Garriga OiS');
  assert.match(visit.note, /Revisar el switch de planta/);
  assert.deepEqual([visit.person, visit.person_id, visit.client, visit.status, visit.due_at, visit.lead_min], ['Marc Esteve', 'p-marc', 'Garriga OiS', 'active', L(2026, 12, 14, 10), 60]);
  const close = db.prepare("SELECT * FROM reminders WHERE user_id = ? AND source_ref = '18588'").get(ana.id);
  assert.match(close.title, /^Cierre previsto: #18588/, 'la fecha de cierre sale de ver_ticket');
  assert.equal(close.client, 'Pure SkinCare');

  // Sin cambios en «actualizado»: no se vuelve a leer nada ni se duplica.
  const log2 = [];
  const r2 = await detectForUser(db, ana, { tools: gestion(state, log2), runtime, now: NOW + H, env: {} });
  assert.equal(log2.filter((l) => l.tool === 'ver_ticket').length, 0);
  assert.equal(r2.created, 0);

  // La visita se mueve al día 15 a las 12: se lee esa incidencia y el recordatorio se mueve (no hay dos).
  state.tickets[1].fecha_visita = sec(L(2026, 12, 15, 12));
  state.tickets[1].actualizado = '1796990000.5';
  db.prepare('UPDATE reminders SET notified_at = 1 WHERE id = ?').run(visit.id);
  const log3 = [];
  const r3 = await detectForUser(db, ana, { tools: gestion(state, log3), runtime, now: NOW + 2 * H, env: {} });
  assert.deepEqual(log3.filter((l) => l.tool === 'ver_ticket').map((l) => l.args.id), [18239]);
  assert.equal(r3.moved, 1);
  const rows = db.prepare("SELECT * FROM reminders WHERE user_id = ? AND source_key LIKE 'team-visit:18239:%'").all(ana.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, visit.id);
  assert.equal(rows[0].due_at, L(2026, 12, 15, 12));
  assert.equal(rows[0].notified_at, null, 'avisará otra vez con la nueva hora');
  // Las de Ana no salen como «visita del equipo».
  assert.deepEqual(teamVisitFindings([{ id: 5, asignado_a: 'Ana Pérez', fecha_visita: sec(L(2026, 12, 14, 9)), estado: { id: 1000 } }], { now: NOW, selfName: 'Ana Pérez' }), []);
  // Tope por vuelta: con ver_ticket a 0 no se lee nada (y no falla).
  state.tickets[0].actualizado = '1796999999.1';
  const log4 = [];
  await detectForUser(db, ana, { tools: gestion(state, log4), runtime, now: NOW + 3 * H, env: { TEAMIT_REMINDERS_VER_TICKET: '0' } });
  assert.equal(log4.filter((l) => l.tool === 'ver_ticket').length, 0);
  await ana_call('PUT', '/api/reminders/settings', { team_visits: false });
});

test('filtros: por persona y por cliente en la lista y el calendario', async () => {
  const ana = users.ana;
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
  const t0 = Date.now() + DAY;
  const a = createReminder(db, ana, { title: 'Visita de Marc a Garriga', due_at: t0, person: 'marc esteve', client: 'Garriga OiS' }).reminder;
  createReminder(db, ana, { title: 'Llamar a Vytrus', due_at: t0, client: 'Vytrus' });
  createReminder(db, ana, { title: 'Sin nadie', due_at: t0 });
  assert.equal(a.person, 'Marc Esteve', 'el nombre se enlaza con su ficha de Personas');
  assert.equal(a.person_id, 'p-marc');
  const all = (await ana_call('GET', '/api/reminders')).data;
  assert.deepEqual(all.facets, { people: ['Marc Esteve'], clients: ['Garriga OiS', 'Vytrus'] });
  const byPerson = (await ana_call('GET', `/api/reminders?person=${encodeURIComponent('Marc Esteve')}`)).data;
  assert.deepEqual(byPerson.groups.flatMap((g) => g.items).map((r) => r.title), ['Visita de Marc a Garriga']);
  const byClient = (await ana_call('GET', '/api/reminders?client=vytrus')).data;
  assert.deepEqual(byClient.groups.flatMap((g) => g.items).map((r) => r.title), ['Llamar a Vytrus']);
  const from = new Date(t0); from.setHours(0, 0, 0, 0);
  const cal = (await ana_call('GET', `/api/reminders/calendar?from=${from.getTime()}&to=${from.getTime() + DAY}&client=${encodeURIComponent('Garriga OiS')}`)).data;
  assert.deepEqual(cal.items.map((i) => [i.title, i.person, i.client]), [['Visita de Marc a Garriga', 'Marc Esteve', 'Garriga OiS']]);
  // Ben no ve las personas ni los clientes de Ana.
  assert.deepEqual((await ben.call('GET', '/api/reminders')).data.facets, { people: [], clients: [] });
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
});

test('correo: visitas y citas («paso por vuestras oficinas el jueves»), con la persona del equipo y el cliente', () => {
  const r = mailFindings([
    { id: 'v1', subject: 'Revisión del servidor', from: 'Luis (Garriga OiS)', receivedDateTime: '2026-12-10T08:00:00Z', bodyPreview: 'Marc Esteve pasará por vuestras oficinas el lunes a las 10 para revisar el servidor.' },
    { id: 'v2', subject: 'Reunión', from: 'Eva', receivedDateTime: '2026-12-10T08:00:00Z', bodyPreview: 'Quedamos el viernes a las 12 en la oficina.' },
  ], { now: NOW, people: [{ id: 'p-marc', name: 'Marc Esteve', gestion_name: '' }], orgs: ['Garriga OiS', 'Acme'] });
  assert.equal(r.found.length, 2);
  const [v, c] = r.found;
  assert.match(v.title, /^Visita: /);
  assert.deepEqual([v.due_at, v.person, v.client, v.lead_min], [L(2026, 12, 14, 10), 'Marc Esteve', 'Garriga OiS', 60]);
  assert.match(c.title, /^Cita: /);
  assert.equal(c.due_at, L(2026, 12, 11, 12));
});

/* ---------- los agentes apuntan recordatorios ---------- */

async function until(fn, ms = 3000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('no llegó'); await new Promise((r) => setTimeout(r, 20)); }
}
const lastReply = (convId) => db.prepare("SELECT * FROM chat_messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1").get(convId);

test('chat: el IT Manager apunta con ```recordatorios (no se ve el bloque) y responde con el enlace', async () => {
  const ana = users.ana;
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
  const conv = (await ana_call('POST', '/api/chat', {})).data.conversation;
  chatReply = () => 'De acuerdo, te lo dejo apuntado.\n\n```recordatorios\n' + JSON.stringify([
    { accion: 'crear', titulo: 'Visita a Vytrus por el NAS', cuando: '2027-01-14 10:00', nota: 'Llevar el disco de repuesto', persona: 'Marc Esteve', cliente: 'Vytrus' },
  ]) + '\n```';
  await ana_call('POST', `/api/chat/${conv.id}/messages`, { body: 'El jueves 14 Marc va a Vytrus por el NAS' });
  const msg = await until(() => lastReply(conv.id));
  const rem = db.prepare("SELECT * FROM reminders WHERE user_id = ? AND source = 'agent'").get(ana.id);
  assert.ok(rem, 'apuntado');
  assert.deepEqual([rem.title, rem.status, rem.created_by, rem.person, rem.person_id, rem.client, rem.due_at], ['Visita a Vytrus por el NAS', 'active', 'agent', 'Marc Esteve', 'p-marc', 'Vytrus', L(2027, 1, 14, 10)]);
  assert.equal(rem.source_link, `#/conversacion/${conv.id}`);
  assert.doesNotMatch(msg.body, /```/, 'el bloque no se enseña');
  assert.match(msg.body, /^De acuerdo, te lo dejo apuntado\./);
  assert.match(msg.body, new RegExp(`Apuntado en Recordatorios: \\[Visita a Vytrus por el NAS\\]\\(#/recordatorios/${rem.id}\\)`));
  // El prompt le dice cuándo usarlo y que nunca use un conector para esto.
  const p = prompts.at(-1);
  assert.match(p, /```recordatorios/);
  assert.match(p, /Nunca uses un conector/);
  // Si repite el mismo bloque, no se duplica.
  await ana_call('POST', `/api/chat/${conv.id}/messages`, { body: 'apúntalo' });
  await until(() => db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id = ? AND role = 'assistant'").get(conv.id).n === 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE user_id = ? AND source = 'agent'").get(ana.id).n, 1);
  assert.match(lastReply(conv.id).body, /Ya estaba apuntado/);
  chatReply = null;
});

test('chat: el IT Manager ve el resumen de tus próximos días y marca, pospone o cambia solo los tuyos', async () => {
  const ana = users.ana, ben = users.ben;
  db.prepare('DELETE FROM reminders WHERE user_id IN (?, ?)').run(ana.id, ben.id);
  const now = Date.now();
  const call = createReminder(db, ana, { title: 'Llamar a Pepe', due_at: now + 2 * H }).reminder;
  const offer = createReminder(db, ana, { title: 'Enviar la oferta', due_at: now + DAY, client: 'Acme' }).reminder;
  const later = createReminder(db, ana, { title: 'Renovar el dominio', due_at: now + 40 * DAY }).reminder;
  const bens = createReminder(db, ben, { title: 'Lo de Ben', due_at: now + H }).reminder;
  // El resumen: los próximos 7 días, con un id corto; nada de otra persona.
  const lines = reminderChatLines(db, 'ana', { now }).join('\n');
  assert.match(lines, new RegExp(`${call.id.slice(0, 8)} · .* · Llamar a Pepe`));
  assert.match(lines, new RegExp(`${offer.id.slice(0, 8)} · .* · Enviar la oferta · Acme`));
  assert.doesNotMatch(lines, /Renovar el dominio/, 'lo de dentro de 40 días no');
  assert.doesNotMatch(lines, /Lo de Ben/);
  assert.ok(reminderChatLines(db, 'ana', { now: now - 1000 }).length < 4 + 30 + 4);

  const conv = (await ana_call('POST', '/api/chat', {})).data.conversation;
  chatReply = () => 'Hecho.\n```recordatorios\n' + JSON.stringify([
    { accion: 'hecho', id: call.id.slice(0, 8) },
    { accion: 'posponer', id: offer.id.slice(0, 8), cuando: '2027-02-01 09:30' },
    { accion: 'editar', id: later.id, nota: 'Con la tarjeta nueva' },
    { accion: 'hecho', id: bens.id },
  ]) + '\n```';
  await ana_call('POST', `/api/chat/${conv.id}/messages`, { body: 'Ya llamé a Pepe; lo de la oferta pásalo al 1 de febrero' });
  const msg = await until(() => lastReply(conv.id));
  assert.match(prompts.at(-1), new RegExp(call.id.slice(0, 8)), 'el resumen va en el prompt');
  assert.doesNotMatch(prompts.at(-1), /Lo de Ben/);
  const get = (id) => db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
  assert.equal(get(call.id).status, 'done');
  assert.equal(get(offer.id).due_at, L(2027, 2, 1, 9, 30));
  assert.equal(get(later.id).note, 'Con la tarjeta nueva');
  assert.equal(get(bens.id).status, 'active', 'lo de otra persona no se toca');
  assert.match(msg.body, /Hecho: \[Llamar a Pepe\]/);
  assert.match(msg.body, /Pospuesto: \[Enviar la oferta\]/);
  assert.match(msg.body, /Cambiado: \[Renovar el dominio\]/);
  assert.match(msg.body, /No he podido marcar como hecho.*no lo encuentro entre tus recordatorios/);
  chatReply = null;
  db.prepare('DELETE FROM reminders WHERE user_id IN (?, ?)').run(ana.id, ben.id);
});

test('ticket: lo que apunta el agente va, sugerido, a quien pidió el ticket (o al responsable del proyecto)', async () => {
  const anaU = users.ana, benU = users.ben;
  db.prepare('DELETE FROM reminders WHERE user_id IN (?, ?)').run(anaU.id, benU.id);
  db.prepare("INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('general', ?, 'member', 0) ON CONFLICT DO NOTHING").run(benU.id);
  db.prepare("INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('general', ?, 'manager', 0) ON CONFLICT DO NOTHING").run(anaU.id);
  const t = (await ben.call('POST', '/api/tickets', { title: 'Cambiar el router de Vytrus', project_id: 'general' })).data;
  assert.ok(t.id);
  assert.equal(ticketOwner(db, db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id)).user.username, 'ben', 'quien lo creó');
  const agentId = db.prepare("SELECT id FROM agents WHERE retired_at IS NULL AND kind != 'sub' AND id != 'it-manager' LIMIT 1").get().id;
  db.prepare("UPDATE tickets SET assignee_id = ?, status = 'todo' WHERE id = ?").run(agentId, t.id);
  const block = '```recordatorios\n' + JSON.stringify([
    { titulo: 'Ir a Vytrus a cambiar el router', cuando: '2027-01-20 09:00', cliente: 'Vytrus', persona: 'Marc Esteve' },
    { accion: 'hecho', id: 'abcdef12' },
  ]) + '\n```';
  const fake = async () => `Plan: cambiar el router en una visita.\n\n${block}`;
  await runTicket(db, fake, t.id);
  const rows = db.prepare("SELECT * FROM reminders WHERE source = 'agent'").all();
  assert.equal(rows.length, 1, 'solo crea: no marca ni cambia nada');
  assert.deepEqual([rows[0].user_id, rows[0].status, rows[0].client, rows[0].due_at, rows[0].source_link], [benU.id, 'suggested', 'Vytrus', L(2027, 1, 20, 9), `#/tickets/${t.id}`]);
  const comments = db.prepare('SELECT body FROM ticket_comments WHERE ticket_id = ?').all(t.id).map((c) => c.body).join('\n');
  assert.doesNotMatch(comments, /```recordatorios/, 'el bloque no queda en el comentario');
  assert.match(comments, /Apuntados? 1 recordatorio/);
  // Otra vez lo mismo: no se duplica. Sin creador conocido: el responsable del proyecto.
  await runTicket(db, fake, t.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE source = 'agent'").get().n, 1);
  const orphan = randomTicket();
  assert.equal(ticketOwner(db, orphan).user.username, 'ana');
  assert.equal(ticketOwner(db, orphan).why, 'manager');
  // Con «Lo apuntan los agentes: No», nada.
  await ben.call('PUT', '/api/reminders/settings', { sources: { agent: 'off' } });
  db.prepare("DELETE FROM reminders WHERE source = 'agent'").run();
  await runTicket(db, fake, t.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE source = 'agent'").get().n, 0);
  await ben.call('PUT', '/api/reminders/settings', { sources: { agent: 'suggest' } });
});
function randomTicket() {
  const id = `t-${Math.random().toString(36).slice(2)}`;
  db.prepare("INSERT INTO tickets (id, title, project_id, created_at, updated_at) VALUES (?, 'Sin creador', 'general', 0, 0)").run(id);
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
}

/* ---------- «Prepárame esto» y «Tu día» ---------- */

test('«Prepárame esto»: abre una conversación con la incidencia, el cliente, la persona y la nota; solo consulta', async () => {
  const ana = users.ana;
  const r = createReminder(db, ana, { title: 'Visita de Marc Esteve a Garriga OiS', note: 'Llevar el switch nuevo', due_at: Date.now() + H, person: 'Marc Esteve', client: 'Garriga OiS',
    source_key: 'team-visit:18239:1', source_ref: '18239', source_label: 'Gestión #18239' }, { source: 'ticket' }).reminder;
  const p = prepareText(r);
  assert.equal(p.ticket_ref, '18239');
  assert.match(p.context, /checklist para la visita/);
  assert.match(p.context, /Solo consultas/);
  assert.equal((await ben.call('POST', `/api/reminders/${r.id}/prepare`, {})).status, 404, 'lo de otra persona no');
  runtimeCalls = 0;
  const res = await ana_call('POST', `/api/reminders/${r.id}/prepare`, {});
  assert.equal(res.status, 201);
  assert.equal(res.data.link, `#/conversacion/${res.data.conversation_id}`);
  const conv = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(res.data.conversation_id);
  assert.equal(conv.created_by, 'ana');
  const first = db.prepare("SELECT body FROM chat_messages WHERE conversation_id = ? AND role = 'user'").get(conv.id).body;
  for (const s of ['Prepárame esto', 'Gestión #18239', 'Cliente: Garriga OiS', 'Persona: Marc Esteve', 'Nota: Llevar el switch nuevo']) assert.ok(first.includes(s), s);
  await until(() => lastReply(conv.id));
  assert.match(prompts.at(-1), /ver_ticket y ver_hilo_ticket/, 'el encargo va en el prompt de ese turno');
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
});

test('«Tu día»: una línea en la Bandeja al empezar el día, sin modelo; se va al abrir Recordatorios', () => {
  const ana = users.ana;
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
  db.prepare("UPDATE reminder_settings SET agenda_seen = '', team_visits = 1 WHERE user_id = ?").run(ana.id);
  createReminder(db, ana, { title: 'Llamar a Pepe', due_at: L(2026, 12, 10, 12) }, { now: NOW });
  createReminder(db, ana, { title: 'Visita de Marc a Acme', due_at: L(2026, 12, 10, 16), source_key: 'team-visit:1:1' }, { now: NOW, source: 'ticket' });
  runtimeCalls = 0;
  const early = reminderInboxItems(db, ana, L(2026, 12, 10, 6, 30));
  assert.ok(!early.some((i) => i.id === 'agenda'), 'antes de las 7, nada');
  const it = reminderInboxItems(db, ana, NOW).find((i) => i.id === 'agenda');
  assert.equal(it.title, 'Tu día: 1 recordatorio, 1 visita del equipo');
  assert.equal(it.severity, 'info');
  assert.equal(it.link, '#/recordatorios');
  assert.equal(runtimeCalls, 0);
  markAgendaSeen(db, ana, NOW);
  assert.ok(!reminderInboxItems(db, ana, NOW).some((i) => i.id === 'agenda'));
  db.prepare("UPDATE reminder_settings SET team_visits = NULL WHERE user_id = ?").run(ana.id);
  db.prepare('DELETE FROM reminders WHERE user_id = ?').run(ana.id);
});
