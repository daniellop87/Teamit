// Recordatorios desde Teams: el texto de los mensajes (HTML de Graph), las reglas (lo que te piden, lo que prometes, citas
// y menciones sin contestar), quién y el cliente, el cursor (nunca se relee un mensaje), sin duplicar, los permisos que
// faltan y la cuenta de otra persona. Todo con respuestas de Graph de mentira: nunca un Microsoft de verdad ni un modelo.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createReminder, getSettings, prepareText, publicReminder, reminderChatLines, saveSettings } from '../src/reminders.js';
import { detectForUser } from '../src/reminder_detect.js';
import { htmlToText, normTeamsMsg, ownsAccount, teamsFindings } from '../src/reminder_teams.js';
import { connectProvider, connectScopes, grantedScopes, presetStatus } from '../src/vault/catalog.js';

const H = 3_600_000;
// Jueves 10 de diciembre de 2026, 11:00 (hora local).
const NOW = new Date(2026, 11, 10, 11, 0).getTime();
const iso = (ms) => new Date(ms).toISOString();
const L = (y, m, d, h = 9, mi = 0) => new Date(y, m - 1, d, h, mi).getTime();

let db, ana, ben;
const ME = { id: 'u-ana', displayName: 'Ana García', mail: 'ana@contoso.com', userPrincipalName: 'ana@contoso.com' };
const MARC = { id: 'u-marc', displayName: 'Marc Esteve', userIdentityType: 'aadUser', userPrincipalName: 'marc@contoso.com' };
const LAIA = { id: 'u-laia', displayName: 'Laia Puig', userIdentityType: 'aadUser' };
const me = { id: 'u-ana', name: 'Ana García', emails: ['ana@contoso.com'] };

/** Un chatMessage como lo da Graph. */
function msg(id, from, html, at, extra = {}) {
  return {
    id, replyToId: null, etag: id, messageType: 'message', createdDateTime: iso(at), lastModifiedDateTime: iso(at), deletedDateTime: null, subject: null, importance: 'normal',
    chatId: extra.chatId ?? null, webUrl: `https://teams.microsoft.com/l/message/19%3Achat/${id}`,
    from: from ? { application: null, device: null, user: { '@odata.type': '#microsoft.graph.teamworkUserIdentity', ...from } } : null,
    body: { contentType: 'html', content: html }, attachments: [], mentions: extra.mentions ?? [], reactions: [],
    ...(extra.channelIdentity ? { channelIdentity: extra.channelIdentity } : {}),
  };
}
const mention = (i, user) => ({ id: i, mentionText: user.displayName, mentioned: { application: null, device: null, conversation: null, tag: null, user: { id: user.id, displayName: user.displayName, userIdentityType: 'aadUser' } } });

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: 'contrasena-larga-1', role: r });
  const users = Object.fromEntries(db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u]));
  ana = users.ana; ben = users.ben;
  const add = db.prepare('INSERT INTO team_people (id, name, email, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)');
  add.run('p-ana', 'Ana García', 'ana@contoso.com', ana.id);
  add.run('p-marc', 'Marc Esteve', 'marc@contoso.com', null);
});

test('el texto de un mensaje de Teams: HTML a texto, menciones como @Nombre, la forma real de Graph', () => {
  assert.equal(htmlToText('<p>Hola <at id="0">Ana García</at>,&nbsp;¿me miras&hellip; esto?<br>Gracias &amp; <b>saludos</b></p><attachment id="a1"></attachment>'), 'Hola @Ana García, ¿me miras&hellip; esto?\nGracias & saludos');
  assert.equal(htmlToText('<div>uno</div><div>dos &#191;tres?</div>'), 'uno\ndos ¿tres?');
  const m = normTeamsMsg(msg('1700000000001', MARC, '<p><at id="0">Ana</at> ¿me lo miras?</p>', NOW, { mentions: [mention(0, ME)] }));
  assert.equal(m.from, 'Marc Esteve');
  assert.equal(m.fromEmail, 'marc@contoso.com');
  assert.equal(m.text, '@Ana ¿me lo miras?');
  assert.equal(m.at, NOW);
  assert.deepEqual(m.mentions, [{ id: 'u-ana', name: 'Ana García' }]);
  assert.match(m.link, /^https:\/\/teams\.microsoft\.com\//);
  assert.equal(normTeamsMsg({ ...msg('2', null, '<systemEventMessage/>', NOW), messageType: 'systemEventMessage' }), null, 'los avisos del sistema no cuentan');
  assert.equal(normTeamsMsg({ ...msg('3', MARC, 'borrado', NOW), deletedDateTime: iso(NOW) }), null, 'lo borrado tampoco');
  // La forma plana de la búsqueda del conector de Microsoft 365.
  const s = normTeamsMsg({ id: 'x', sender: { emailAddress: { name: 'Laia Puig', address: 'laia@contoso.com' } }, bodyPreview: '¿Me pasas la oferta?', createdDateTime: iso(NOW), webUrl: 'https://teams.microsoft.com/l/message/x' });
  assert.equal(s.from, 'Laia Puig');
  assert.equal(s.text, '¿Me pasas la oferta?');
});

test('reglas: lo que te piden con fecha, lo que prometes, citas, menciones sin contestar y lo que no va contigo', () => {
  const people = [{ id: 'p-marc', name: 'Marc Esteve', gestion_name: '', email: 'marc@contoso.com' }];
  const orgs = ['Garriga OiS', 'Acme'];
  const n = (x) => normTeamsMsg(x);
  const convs = [
    { key: 'chat:1', kind: 'oneOnOne', label: 'Chat con Marc Esteve', newFrom: NOW - 2 * 86_400_000, checkedAt: NOW, messages: [
      n(msg('a1', MARC, '<p>¿Me miras la VPN de Garriga OiS para el viernes?</p>', NOW - 2 * H)),
      n(msg('a2', ME, '<p>Sí, te lo miro mañana a primera hora</p>', NOW - H)),
      n(msg('a3', MARC, '<p>Perfecto. Y quedamos el lunes a las 10 en vuestras oficinas</p>', NOW - 0.5 * H)),
    ] },
    { key: 'chat:2', kind: 'group', label: 'Soporte N2', newFrom: 0, checkedAt: NOW, messages: [
      n(msg('b1', LAIA, '<p>¿Alguien puede mirar la impresora para el viernes?</p>', NOW - 3 * H)),
    ] },
    { key: 'channel:T1|C1', kind: 'channel', label: 'Clientes › Acme', newFrom: 0, checkedAt: NOW, messages: [
      n(msg('c1', LAIA, '<p><at id="0">Ana García</at> ¿sabes si Acme renovó el certificado?</p>', NOW - 6 * H, { mentions: [mention(0, ME)] })),
      n(msg('c2', LAIA, '<p><at id="0">Ana García</at> ¿y lo del firewall?</p>', NOW - 1 * H, { mentions: [mention(0, ME)] })),
      n(msg('c3', MARC, '<p><at id="0">Ana García</at> ¿lo de la copia?</p>', NOW - 8 * H, { mentions: [mention(0, ME)] })),
      n({ ...msg('c4', ME, '<p>Hecho, Marc</p>', NOW - 7 * H), replyToId: 'c3' }),
    ] },
  ];
  const r = teamsFindings(convs, { me, now: NOW, people, orgs });
  const by = Object.fromEntries(r.found.map((f) => [f.source_ref, f]));
  assert.match(by.a1.title, /^Te pide Marc: ¿Me miras la VPN de Garriga OiS para el viernes\?/);
  assert.equal(by.a1.due_at, L(2026, 12, 11));
  assert.equal(by.a1.person, 'Marc Esteve', 'quién: por su correo en Personas');
  assert.equal(by.a1.client, 'Garriga OiS', 'el cliente, por las organizaciones de Gestión');
  assert.match(by.a1.source_link, /^https:\/\/teams\.microsoft\.com\//);
  assert.equal(by.a1.source_label, 'Teams · Chat con Marc Esteve');
  assert.match(by.a1.note, /Marc Esteve · 10\/12 09:00: «¿Me miras la VPN/);
  assert.match(by.a2.title, /^Prometiste: Sí, te lo miro mañana/);
  assert.equal(by.a2.due_at, L(2026, 12, 11, 8, 30), 'mañana a primera hora');
  assert.match(by.a2.reason, /Lo prometiste en Teams/);
  assert.match(by.a3.title, /^Cita: /);
  assert.equal(by.a3.due_at, L(2026, 12, 14, 10));
  assert.equal(by.a3.lead_min, 60, 'una cita avisa una hora antes');
  assert.ok(!by.b1, 'en un grupo, lo que no va contigo (ni mención ni tu nombre) no se apunta');
  assert.match(by.c1.title, /^Sin responder: Laia te mencionó · ¿sabes si Acme renovó/, 'mención con pregunta, sin contestar pasadas 4 horas');
  assert.equal(by.c1.client, 'Acme');
  assert.ok(!by.c2, 'una mención de hace una hora aún espera');
  assert.deepEqual(r.pending.get('channel:T1|C1').map((p) => p.id), ['c2']);
  assert.ok(!by.c3, 'contestada en su hilo: nada');
  assert.equal(r.selfAt.get('chat:1'), NOW - H);
  // Lo que te piden sin fecha: para el modelo (o sin fecha).
  const u = teamsFindings([{ key: 'chat:9', kind: 'oneOnOne', label: 'Chat con Marc', newFrom: 0, checkedAt: NOW, messages: [n(msg('d1', MARC, '¿Me pasas el informe de Acme cuando puedas?', NOW - H))] }], { me, now: NOW, people, orgs });
  assert.equal(u.found.length, 0);
  assert.equal(u.unsure.length, 1);
  assert.match(u.unsure[0].title, /^Te pide Marc: ¿Me pasas el informe/);
});

test('la cuenta de Microsoft 365 tiene que ser de la persona (por su correo o su nombre en Personas)', () => {
  assert.equal(ownsAccount(db, ana, me), true);
  assert.equal(ownsAccount(db, ben, me), false, 'Ben no lee el Teams de Ana');
  assert.equal(ownsAccount(db, ben, { id: 'x', name: 'Ben Ruiz', emails: ['ben@contoso.com'] }), true, 'por su usuario de Teamit');
});

/** Un Graph de mentira: chats, mensajes de cada chat, equipos, canales y mensajes con respuestas. Apunta lo que se pide. */
function fakeGraph(state, { scopes = ['Chat.Read', 'Team.ReadBasic.All', 'Channel.ReadBasic.All', 'ChannelMessage.Read.All'], account = ME } = {}) {
  const log = [];
  return {
    log, connector: { id: 'c-graph', name: 'Microsoft 365 (Graph)' }, scopes,
    async get(path) {
      log.push(path);
      if (path.startsWith('/me?')) return account;
      if (path.startsWith('/me/chats?')) {
        assert.match(path, /\$expand=lastMessagePreview/);
        return { value: state.chats.map((c) => ({ id: c.id, topic: c.topic ?? null, chatType: c.chatType, webUrl: 'https://teams.microsoft.com/l/chat/x',
          lastMessagePreview: { id: c.messages.at(-1).id, createdDateTime: c.messages.at(-1).createdDateTime, isDeleted: false, messageType: 'message' } })) };
      }
      let m = /^\/me\/chats\/([^/]+)\/messages\?\$top=(\d+)/.exec(path);
      if (m) { const c = state.chats.find((x) => x.id === decodeURIComponent(m[1])); return { value: [...c.messages].reverse().slice(0, Number(m[2])) }; }
      if (path.startsWith('/me/joinedTeams')) return { value: [{ id: 'T1', displayName: 'Clientes' }] };
      if (/^\/teams\/T1\/channels\?/.test(path)) return { value: [{ id: '19:c1@thread.tacv2', displayName: 'Acme', webUrl: 'https://teams.microsoft.com/l/channel/c1' }] };
      m = /^\/teams\/T1\/channels\/([^/]+)\/messages\?\$top=15&\$expand=replies$/.exec(path);
      if (m) return { value: state.channel };
      throw new Error(`ruta inesperada ${path}`);
    },
  };
}
const toolsWith = (graph, extra = {}) => ({ has: (t) => !!extra[t], read: async (t, a) => extra[t](a), graph });

test('detección: con Graph crea sugerencias de Teams; el cursor no relee nada; sin duplicar; la mención espera y luego salta', async () => {
  const state = {
    chats: [
      { id: '19:marc_ana@unq.gbl.spaces', chatType: 'oneOnOne', messages: [
        msg('m1', MARC, '<p>Hola Ana, ¿me miras la VPN para el viernes?</p>', NOW - 3 * H, { chatId: '19:marc_ana@unq.gbl.spaces' }),
        msg('m2', ME, '<p>Te lo miro mañana</p>', NOW - 2 * H, { chatId: '19:marc_ana@unq.gbl.spaces' }),
      ] },
      { id: '19:old@thread.v2', chatType: 'group', topic: 'Proyecto viejo', messages: [msg('o1', LAIA, '<p>Gracias a todos</p>', NOW - 10 * 86_400_000)] },
    ],
    channel: [
      msg('k1', LAIA, '<p><at id="0">Ana García</at> ¿sabes si el cliente aprobó la oferta?</p>', NOW - 2 * H, { mentions: [mention(0, ME)], channelIdentity: { teamId: 'T1', channelId: '19:c1@thread.tacv2' } }),
    ],
  };
  const g = fakeGraph(state);
  const r1 = await detectForUser(db, ana, { tools: toolsWith(g), now: NOW });
  assert.equal(r1.sources.teams.status, 'ok', JSON.stringify(r1.sources.teams));
  assert.match(r1.sources.teams.note, /mensajes nuevos de Teams leídos \(1 chats, 1 canales\)/);
  const rows = () => db.prepare("SELECT * FROM reminders WHERE user_id = ? AND source = 'teams' ORDER BY title").all(ana.id);
  assert.deepEqual(rows().map((x) => [x.title.split(':')[0], x.status]), [['Prometiste', 'suggested'], ['Te pide Marc', 'suggested']]);
  assert.ok(!g.log.some((p) => p.includes('19%3Aold')), 'un chat sin nada nuevo desde hace días no se lee');
  assert.equal(g.log.filter((p) => p.startsWith('/me/joinedTeams')).length, 1);

  // Una hora después, nada nuevo: ningún chat se vuelve a leer y no se duplica nada.
  const g2 = fakeGraph(state);
  const r2 = await detectForUser(db, ana, { tools: toolsWith(g2), now: NOW + H });
  assert.ok(!g2.log.some((p) => /^\/me\/chats\/.+\/messages/.test(p)), 'el cursor: no se relee');
  assert.ok(!g2.log.some((p) => p.startsWith('/me/joinedTeams')), 'la lista de equipos y canales, una vez al día');
  assert.equal(r2.sources.teams.created, 0);
  assert.equal(rows().length, 2);

  // Tres horas después: la mención del canal ya lleva 5 horas sin respuesta; y Marc escribe algo nuevo (solo eso se lee).
  state.chats[0].messages.push(msg('m3', MARC, '<p>Y el lunes a las 9 paso por vuestras oficinas</p>', NOW + 2 * H, { chatId: '19:marc_ana@unq.gbl.spaces' }));
  const g3 = fakeGraph(state);
  const r3 = await detectForUser(db, ana, { tools: toolsWith(g3), now: NOW + 3 * H });
  assert.equal(g3.log.filter((p) => /^\/me\/chats\/.+\/messages/.test(p)).length, 1);
  const titles = rows().map((x) => x.title);
  assert.equal(titles.length, 4, titles.join(' | '));
  assert.ok(titles.some((t) => /^Sin responder: Laia te mencionó · ¿sabes si el cliente aprobó la oferta\?/.test(t)));
  assert.ok(titles.some((t) => /^Visita: Y el lunes a las 9 paso por vuestras oficinas/.test(t)));
  assert.equal(r3.sources.teams.created, 2);
  const visit = rows().find((x) => x.title.startsWith('Visita'));
  assert.equal(visit.due_at, L(2026, 12, 14, 9));
  assert.equal(visit.person, 'Marc Esteve');
  assert.equal(visit.source_link, 'https://teams.microsoft.com/l/message/19%3Achat/m3');
  assert.match(visit.note, /Teams · Chat con Marc Esteve/);
  // Cada conversación sabe hasta dónde se leyó.
  const cur = db.prepare('SELECT conv_key, last_at FROM reminder_teams_cursor WHERE user_id = ? ORDER BY conv_key').all(ana.id);
  assert.deepEqual(cur.map((c) => c.conv_key), ['channel:T1|19:c1@thread.tacv2', 'chat:19:marc_ana@unq.gbl.spaces', 'teams-list']);
  assert.equal(cur[1].last_at, NOW + 2 * H);
  // Los ajustes guardan cómo fue Teams.
  assert.equal(getSettings(db, ana).last_sources.teams.status, 'ok');
});

test('permisos: sin Teams avisa de volver a conectar; una conexión de antes lee los chats y avisa de los canales; sin conectar, lo dice', async () => {
  const state = { chats: [{ id: 'c9', chatType: 'oneOnOne', messages: [msg('z1', MARC, '¿Me llamas el viernes?', NOW - H)] }], channel: [] };
  const none = fakeGraph(state, { scopes: ['openid', 'profile', 'offline_access', 'User.Read', 'Mail.Read'] });
  const r = await detectForUser(db, ben, { tools: toolsWith(none), now: NOW });
  assert.equal(r.sources.teams.status, 'permission');
  assert.match(r.sources.teams.note, /sin permiso para leer Teams.*«Volver a conectar»/);
  assert.equal(none.log.length, 0, 'sin permiso no se llama a Graph');
  assert.equal(getSettings(db, ben).last_sources.teams.status, 'permission');

  const legacy = fakeGraph(state, { scopes: grantedScopes(connectProvider('microsoft'), { permissions: ['Teams'] }), account: { id: 'u-ben', displayName: 'Ben Ruiz', mail: 'ben@contoso.com' } });
  const r2 = await detectForUser(db, ben, { tools: toolsWith(legacy), now: NOW });
  assert.equal(r2.sources.teams.status, 'ok');
  assert.match(r2.sources.teams.note, /Para leer también los canales, .*«Volver a conectar»/);
  assert.ok(!legacy.log.some((p) => p.startsWith('/me/joinedTeams')), 'sin ChannelMessage.Read.All no se piden canales');

  const r3 = await detectForUser(db, ben, { tools: toolsWith(null), now: NOW + H });
  assert.equal(r3.sources.teams.status, 'unavailable');
  assert.match(r3.sources.teams.note, /Conectar Microsoft 365.*Teams/);

  // Graph responde 403 (consentimiento retirado): se avisa, no se rompe la detección.
  const forbidden = { connector: {}, scopes: ['Chat.Read'], get: async () => { const { TeamsError } = await import('../src/reminder_teams.js'); throw new TeamsError('permission', 'Microsoft 365 no deja leer Teams (Forbidden).'); } };
  const r4 = await detectForUser(db, ben, { tools: toolsWith(forbidden), now: NOW + 2 * H });
  assert.equal(r4.sources.teams.status, 'permission');
});

test('la cuenta de otra persona no se lee; «No» no consulta nada', async () => {
  await createUser(db, { username: 'carla', password: 'contrasena-larga-1', role: 'member' });
  const carla = db.prepare("SELECT id, username FROM users WHERE username = 'carla'").get();
  const state = { chats: [{ id: 'c1', chatType: 'oneOnOne', messages: [msg('y1', MARC, '¿Me miras esto para el viernes?', NOW - H)] }], channel: [] };
  const g = fakeGraph(state);
  const r = await detectForUser(db, carla, { tools: toolsWith(g), now: NOW });
  assert.equal(r.sources.teams.status, 'unavailable');
  assert.match(r.sources.teams.note, /es de Ana García, no tuya/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE user_id = ? AND source = 'teams'").get(carla.id).n, 0);
  saveSettings(db, carla, { sources: { teams: 'off' } });
  const g2 = fakeGraph(state);
  const r2 = await detectForUser(db, carla, { tools: toolsWith(g2), now: NOW });
  assert.equal(g2.log.length, 0);
  assert.equal(r2.sources.teams, undefined);
});

test('con el conector de Microsoft 365 (búsqueda de mensajes): get_me, desde la última vez y con su tope del día', async () => {
  await createUser(db, { username: 'dani', password: 'contrasena-larga-1', role: 'member' });
  const dani = db.prepare("SELECT id, username FROM users WHERE username = 'dani'").get();
  const args = [];
  const results = [
    { id: 's1', chatId: '19:dm@unq', chatType: 'oneOnOne', from: { user: { id: 'u-marc', displayName: 'Marc Esteve' } }, body: { contentType: 'text', content: 'Dani, ¿me envías el presupuesto para el viernes?' },
      createdDateTime: iso(NOW - H), webUrl: 'https://teams.microsoft.com/l/message/s1' },
    { id: 's2', chatId: '19:dm@unq', chatType: 'oneOnOne', from: { user: { id: 'u-dani', displayName: 'Dani López' } }, body: { contentType: 'text', content: 'Te lo paso mañana' }, createdDateTime: iso(NOW - 0.5 * H) },
  ];
  const tools = {
    has: (t) => ['chat_message_search', 'get_me'].includes(t),
    read: async (t, a) => {
      args.push([t, a]);
      if (t === 'get_me') return JSON.stringify({ id: 'u-dani', displayName: 'Dani López', mail: 'dani@contoso.com' });
      return JSON.stringify(results.filter((m) => Date.parse(m.createdDateTime) >= Date.parse(a.afterDateTime)));
    },
  };
  const r = await detectForUser(db, dani, { tools, now: NOW });
  assert.equal(r.sources.teams.status, 'ok', JSON.stringify(r.sources.teams));
  assert.match(r.sources.teams.note, /con la búsqueda de Microsoft 365/);
  const got = db.prepare("SELECT title, source_label FROM reminders WHERE user_id = ? AND source = 'teams' ORDER BY title").all(dani.id);
  assert.deepEqual(got.map((x) => x.title.split(':')[0]), ['Prometiste', 'Te pide Marc']);
  assert.equal(got[1].source_label, 'Teams · Chat con Marc Esteve');
  assert.equal(args[1][1].query, '*');
  // La siguiente vez, desde el último mensaje leído (nada se relee).
  args.length = 0;
  const r2 = await detectForUser(db, dani, { tools, now: NOW + H });
  assert.equal(Date.parse(args.find(([t]) => t === 'chat_message_search')[1].afterDateTime), NOW - 0.5 * H + 1000);
  assert.equal(r2.sources.teams.created, 0);
  // Sin presupuesto, no llama.
  args.length = 0;
  const r3 = await detectForUser(db, dani, { tools, now: NOW + 2 * H, env: { TEAMIT_REMINDERS_DAY_CALLS: '0' } });
  assert.equal(r3.sources.teams.status, 'budget');
  assert.equal(args.length, 0);
});

test('Microsoft 365: el grupo Teams pide leer los canales; las conexiones de antes deben volver a conectar', () => {
  const P = connectProvider('microsoft');
  const scopes = connectScopes(P, ['teams']);
  for (const s of ['Chat.Read', 'ChannelMessage.Read.All', 'Team.ReadBasic.All', 'Channel.ReadBasic.All']) assert.ok(scopes.includes(s), s);
  assert.ok(!scopes.some((s) => /Send|ReadWrite/.test(s)), 'solo leer');
  const legacy = presetStatus(P, { permissions: ['Leer usuarios y grupos', 'Teams'] });
  assert.deepEqual(legacy.find((p) => p.id === 'teams'), { id: 'teams', label: 'Teams', state: 'partial', missing: ['ChannelMessage.Read.All'] });
  assert.equal(legacy.find((p) => p.id === 'directory').state, 'ok');
  assert.equal(legacy.find((p) => p.id === 'mail').state, 'none');
  assert.equal(presetStatus(P, { scopes }).find((p) => p.id === 'teams').state, 'ok');
});

test('IT Manager y «Prepárame esto» llevan el mensaje de Teams; el origen teams se guarda', () => {
  const { reminder } = createReminder(db, ana, {
    title: 'Te pide Marc: ¿me miras la VPN?', due_at: NOW + 2 * H, source_key: 'teams:prueba', source_label: 'Teams · Chat con Marc Esteve',
    note: 'Teams · Chat con Marc Esteve\nMarc Esteve · 10/12 09:00: «¿me miras la VPN de Garriga para el viernes?»', person: 'Marc Esteve',
  }, { now: NOW, source: 'teams', status: 'active', createdBy: 'agent' });
  assert.equal(reminder.source, 'teams');
  const lines = reminderChatLines(db, 'ana', { now: NOW, tag: 't' }).join('\n');
  assert.match(lines, /Te pide Marc: ¿me miras la VPN\? · Marc Esteve · Teams, Chat con Marc Esteve: «¿me miras la VPN de Garriga para el viernes\?»/);
  const p = prepareText(publicReminder(db.prepare('SELECT * FROM reminders WHERE id = ?').get(reminder.id), NOW));
  assert.match(p.text, /De: Teams · Chat con Marc Esteve/);
  assert.match(p.text, /«¿me miras la VPN de Garriga/);
  assert.match(p.context, /mensaje de Teams/);
  assert.match(p.context, /nunca escribes ni envías nada en Teams/);
  assert.equal(p.ticket_ref, '');
});

test('Graph directo: el conector de «Conectar Microsoft 365», el token del vault y los errores de Microsoft en castellano', async () => {
  const { graphAccess, TeamsError } = await import('../src/reminder_teams.js');
  assert.equal(graphAccess({ db, vault: { bearer: async () => ({}) } }), null, 'sin conector, nada');
  db.prepare("INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at) VALUES ('c-g', 'Microsoft 365 (Graph)', 'microsoft_graph', 'shared', NULL, ?, NULL, 1, 0)")
    .run(JSON.stringify({ secret_id: 's-1', permissions: ['Teams'] }));
  const asked = [];
  const vault = { bearer: async (id, o) => { asked.push([id, o.purpose]); return { access_token: 'tok', expires_at: Date.now() + H }; } };
  const calls = [];
  let status = 200;
  const fetch = async (url, init) => { calls.push([url, init.headers.authorization]); return { status, ok: status < 300, text: async () => JSON.stringify(status < 300 ? { value: [] } : { error: { code: 'Forbidden', message: 'Missing scope' } }) }; };
  const g = graphAccess({ db, vault, env: {}, fetch });
  assert.deepEqual(g.scopes.filter((s) => /Chat|Channel/.test(s)), ['Team.ReadBasic.All', 'Channel.ReadBasic.All', 'Chat.Read'].filter((s) => /Chat|Channel/.test(s)), 'una conexión de antes: sin leer canales');
  await g.get('/me/chats?$top=1');
  await g.get('/me/chats?$top=2');
  assert.deepEqual(calls[0], ['https://graph.microsoft.com/v1.0/me/chats?$top=1', 'Bearer tok']);
  assert.deepEqual(asked, [['s-1', 'Recordatorios: leer Teams']], 'el token se pide una vez y se reutiliza');
  status = 403;
  await assert.rejects(g.get('/me/chats'), (e) => e instanceof TeamsError && e.status === 'permission');
  status = 401;
  await assert.rejects(g.get('/me/chats'), (e) => e instanceof TeamsError && e.status === 'reauth' && /vuelve a iniciar sesión/.test(e.message));
  db.prepare("DELETE FROM connectors WHERE id = 'c-g'").run();
});
