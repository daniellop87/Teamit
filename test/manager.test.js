// «El Manager digiere»: cada aviso se clasifica en código (lo hace él, lo encarga, propuesta para Gestión, solo informa o lo
// decides tú); en «Modo aprendizaje» no ejecuta nada y todo llega como propuesta en UN parte del día; «Hazlo», «Así no»,
// «Bien hecho» y «Deshacer» le enseñan; una regla solo se hace sola tras un «sí» explícito. Sin modelo ni conectores reales.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { mockRuntime } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { createPerson } from '../src/people.js';
import { setMcpEnabled, setWebLinks, syncNative } from '../src/mcp/registry.js';
import { buildInbox } from '../src/inbox.js';
import { makeAccess } from '../src/access.js';
import { buildWatchPrompt, countNew } from '../src/watch.js';
import { cleanupInbox } from '../src/inbox_cleanup.js';
import { triageItem, isCritical, situationOf, whose } from '../src/manager_triage.js';
import {
  applyTriage, briefing, useManagerWorker, correctItem, doItem, doMany, goodLog, graduateRule, listLog, listRules, saveManagerSettings, seeBriefing, setWatchMode, undoLog, updateRule,
} from '../src/manager.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
let db, server, base, root, user, access;
const calls = [];
const caller = async (c) => { calls.push({ tool: c.tool, args: c.args }); return { ok: true, output: '{"ok":true}', args: c.args }; };
let seq = 0;
const NOW = Date.now();

function aviso({ watch = 'wm', title, decide = '', client = 'Aspasios', owner = undefined, mine = undefined, severity = 'normal', link = '', about_team = undefined, triage = true }) {
  const id = randomUUID();
  seq += 1;
  const brief = { client, decide, action: 'Revisar el estado y proponer el siguiente paso', tldr: title, ...(owner ? { owner } : {}), ...(mine === undefined ? {} : { mine, owner_kind: mine ? 'user' : 'other' }),
    ...(link ? { link, source: 'gestion', evidence: { kind: 'incidencia', ref: /(\d+)$/.exec(link)[1], link } } : {}), ...(about_team ? { about_team: true } : {}) };
  db.prepare(`INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, research, brief, created_at) VALUES (?, ?, ?, ?, ?, 'Resumen', 'Comprobado en Gestión', ?, ?)`)
    .run(id, watch, `k${seq}-${randomUUID().slice(0, 6)}`, severity, title, JSON.stringify(brief), NOW - seq);
  if (triage) applyTriage(db, id);
  return id;
}
const row = (id) => db.prepare('SELECT * FROM watch_items WHERE id = ?').get(id);
const info = (id) => JSON.parse(row(id).triage_info);
const tickets = () => Number(db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE title LIKE 'Encargo del IT Manager%'").get().n);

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

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  syncNative(db, { servers: [{ name: 'claude_ai_Gesti_n_BandIT', title: 'Gestión BandIT', tools: ['comentar_ticket', 'solicitar_cierre', 'mover_estado'] }] });
  for (const c of db.prepare('SELECT id, name FROM connectors').all()) { setMcpEnabled(db, c.id, true); setWebLinks(db, c.id, { incidencia: 'https://gestion.example.test/ticket/{id}' }); }
  user = db.prepare("SELECT id, username, role FROM users WHERE username = 'root'").get();
  createPerson(db, { name: 'Daniel López', gestion_id: '7', gestion_name: 'Daniel López', user_id: user.id });
  createPerson(db, { name: 'Victor Alonso', gestion_id: '8', gestion_name: 'Victor Alonso' });
  createPerson(db, { name: 'Daniel Díez', gestion_id: '9', gestion_name: 'Daniel Díez' });
  access = makeAccess(db, user);
  server = createApp({ db, runtime: mockRuntime, timeCaller: caller });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root');
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });

beforeEach(() => {
  for (const t of ['watch_items', 'watches', 'manager_rules', 'manager_log', 'manager_briefings', 'manager_settings', 'watch_client_modes']) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare("DELETE FROM tickets WHERE title LIKE 'Encargo del IT Manager%'").run();
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wm', 'Mis tickets', 'x', 30, 1, 'root', 1, 1)").run();
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wp', 'Proyectos y tareas', 'x', 30, 1, 'root', 1, 1)").run();
  // El parte sale ya (a las 00:00) para poder verlo en las pruebas.
  saveManagerSettings(db, user, { briefing_times: ['00:00'] });
  calls.length = 0;
});

const ctx = { selves: ['Daniel López'], people: ['Daniel López', 'Victor Alonso', 'Daniel Díez'], agents: new Set(['m365', 'sysadmin', 'service-desk-lead', 'soporte-n2', 'seguridad', 'docs']) };
const it = (title, b = {}, severity = 'normal') => ({ title, severity, brief: { client: 'X', ...b }, tickets: '[]' });

test('triage: cada clase, lo crítico y lo de otra persona', () => {
  assert.equal(triageItem(it('Copia de Veeam parada desde esta mañana', { decide: '¿La reviso?', owner: 'Daniel López' }), ctx).triage, 'act');
  const d = triageItem(it('Excel bloqueado: 2 usuarios no abren', { decide: '¿Lo paso a Admin M365 ahora?' }), ctx);
  assert.deepEqual([d.triage, d.agent], ['delegate', 'm365']);
  assert.equal(triageItem(it('Control Infraestructura: estado NUEVO + 88% progreso', { decide: '¿Cierra tarea 15356 y mueve estado?', owner: 'Victor Alonso', link: 'https://g/ticket/15356' }), ctx).triage, 'batch');
  assert.equal(triageItem(it('Sobrecarga masiva: Díez (36) y Alonso (19)', { about_team: true }), ctx).triage, 'inform');
  assert.equal(triageItem(it('AGORA: Plan de red parado 1 año', { decide: '¿Plan de red es aún necesario?', owner: 'Daniel López' }), ctx).triage, 'decide');
  // Lo crítico tuyo: decides tú. Lo de otra persona nunca es una decisión tuya (aunque el modelo dijera «user»).
  const ph = it('Posible phishing: pago Azure vencido', { owner: 'Daniel López' }, 'urgent');
  assert.ok(isCritical(ph));
  assert.equal(triageItem(ph, ctx).triage, 'decide');
  assert.equal(triageItem(it('Posible phishing: pago Azure vencido', { owner: 'Victor Alonso', owner_kind: 'user', mine: true }, 'urgent'), ctx).triage, 'inform');
  assert.equal(whose(it('Daniel Díez: 11 tickets IMB urgentes', {}), ctx), 'other');
  // Credenciales y el tenant: siempre tú.
  assert.equal(situationOf(it('Credenciales SNMP de Aspasios', {})), 'sensible');
  assert.equal(triageItem(it('Credenciales SNMP de Aspasios', { decide: '¿Lo registro?' }), ctx).triage, 'decide');
});

test('Modo aprendizaje (de serie): no se crea ninguna tarea ni se escribe nada; todo es propuesta en UN parte', () => {
  const a = aviso({ title: 'Excel bloqueado: 2 usuarios no abren', decide: '¿Lo paso a Admin M365 ahora?' });
  const b = aviso({ title: 'Control Infraestructura: estado NUEVO', decide: '¿Cierra tarea y mueve estado?', owner: 'Victor Alonso', link: 'https://g/ticket/15356' });
  const c = aviso({ title: 'Sobrecarga masiva: Díez y Alonso', about_team: true });
  assert.equal(info(a).triage, 'delegate');
  assert.match(info(a).say, /^Voy a encargárselo a Admin M365/);
  assert.ok(info(a).why);
  for (const id of [a, b, c]) assert.equal(row(id).status, 'new');
  assert.equal(tickets(), 0);
  assert.equal(calls.length, 0);
  const box = buildInbox(db, user, access, Date.now());
  assert.equal(box.items.filter((x) => x.kind === 'notice').length, 0, 'ni una tarjeta por aviso');
  assert.ok(box.briefing);
  assert.equal(box.briefing.training, true);
  assert.equal(box.briefing.proposals.length, 3);
  assert.equal(box.briefing.title, 'Parte del día: lo que haría hoy');
  assert.equal(countNew(db, user), 0);
  assert.equal(box.counts.waiting, 1, 'el parte cuenta como una sola cosa');
});

test('«Hazlo» ejecuta: el encargo se crea; «Deshacer» lo quita y el aviso vuelve', async () => {
  const a = aviso({ title: 'Excel bloqueado: 2 usuarios no abren', decide: '¿Lo paso a Admin M365 ahora?' });
  // Sin cola (si el agente ya hubiera empezado, no se podría deshacer: eso se prueba abajo).
  useManagerWorker(null);
  const r = await doItem(db, user, a, {}, { access });
  assert.equal(r.status, 'done');
  assert.equal(tickets(), 1);
  assert.equal(db.prepare("SELECT assignee_id FROM tickets WHERE title LIKE 'Encargo del IT Manager%'").get().assignee_id, 'm365');
  assert.equal(row(a).status, 'accepted');
  const log = listLog(db, user).find((l) => l.kind === 'delegated');
  assert.ok(log && log.undo);
  undoLog(db, user, log.id, { worker: null });
  assert.equal(tickets(), 0);
  assert.equal(row(a).status, 'new');
  assert.ok(listLog(db, user).some((l) => l.kind === 'undone'));
  // Ya empezado: no se deshace.
  const again = await doItem(db, user, a, {}, { access });
  const tid = again.ticket_ids[0];
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at) VALUES (?, ?, 'm365', 'succeeded', 1)").run(randomUUID(), tid);
  assert.throws(() => undoLog(db, user, listLog(db, user).find((l) => l.kind === 'delegated' && !l.undone_at).id, { worker: null }), /empezado/);
  useManagerWorker(server.worker);
});

test('lo de Gestión: «Hazlo» sin confirmar solo enseña el cambio; con «Aprobar» explícito escribe una vez', async () => {
  const b = aviso({ title: 'Control Infraestructura: estado NUEVO', decide: '¿Cierra tarea y mueve estado?', owner: 'Victor Alonso', link: 'https://g/ticket/15356' });
  assert.equal(info(b).triage, 'batch');
  assert.equal(info(b).plan.tool, 'comentar_ticket');
  const many = await root.call('POST', '/api/manager/do', { ids: [b] });
  assert.equal(many.status, 200);
  assert.equal(many.data.results[0].status, 'preview');
  assert.equal(calls.length, 0, 'sin el clic de aprobar no se escribe nada');
  const ok = await root.call('POST', '/api/manager/do', { ids: [b], confirm: true });
  assert.equal(ok.data.done, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, 'comentar_ticket');
  assert.equal(calls[0].args.id, 15356);
  assert.ok(listLog(db, user).some((l) => l.kind === 'gestion'));
});

test('«Así no» crea la regla y la siguiente propuesta parecida la sigue; una corrección que la contradice la actualiza', async () => {
  const a = aviso({ title: 'Excel bloqueado: 2 usuarios no abren', decide: '¿Lo paso a Admin M365 ahora?' });
  const r = await correctItem(db, user, a, { action: 'delegate', agent: 'soporte-n2', text: 'Lo de Excel de Aspasios lo mira primero Soporte N2', scope: 'client' });
  assert.equal(r.rule.agent, 'soporte-n2');
  assert.equal(r.rule.state, 'propose');
  assert.equal(info(a).agent, 'soporte-n2', 'lo pendiente se vuelve a pensar');
  const next = aviso({ title: 'Word no abre: 3 usuarios', decide: '¿Lo paso a Admin M365?' });
  assert.equal(info(next).triage, 'delegate');
  assert.equal(info(next).agent, 'soporte-n2');
  assert.match(info(next).why, /Soporte N2/);
  // Otra corrección en la misma situación y cliente: la misma regla, cambiada (no una repetida).
  await correctItem(db, user, next, { action: 'inform', text: 'Esto lo lleva el cliente', scope: 'client' });
  const rules = listRules(db, user);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].action, 'inform');
  assert.equal(rules[0].last_correction, 'Esto lo lleva el cliente');
  // Y va a los prompts del Manager.
  const watch = db.prepare("SELECT * FROM watches WHERE id = 'wm'").get();
  assert.match(buildWatchPrompt({ db, watch }), /Esto lo lleva el cliente/);
});

test('confianza: «Hazlo» y «Bien hecho» refuerzan; se hace sola SOLO tras un «sí» explícito', async () => {
  const first = aviso({ title: 'Excel bloqueado: 2 usuarios', decide: '¿Lo paso a Admin M365?' });
  const r = await doItem(db, user, first, { always: true }, { access });
  assert.equal(r.rule.confidence, 1);
  const second = aviso({ title: 'Outlook bloqueado: 1 usuario', decide: '¿Lo paso a Admin M365?' });
  assert.equal(info(second).by, 'regla');
  assert.equal(row(second).status, 'new', 'con la regla aún «me lo propone», no lo hace');
  await doItem(db, user, second, {}, { access });
  const log = listLog(db, user).find((l) => l.item_id === second);
  goodLog(db, user, log.id);
  let rule = listRules(db, user)[0];
  assert.equal(rule.confidence, 3);
  assert.equal(rule.state, 'offered', 'pregunta «¿Lo hago solo a partir de ahora?»');
  assert.ok(briefing(db, user).offers.length === 1);
  const third = aviso({ title: 'Teams bloqueado: 2 usuarios', decide: '¿Lo paso a Admin M365?' });
  assert.equal(row(third).status, 'new', 'sin el «sí», sigue proponiendo');
  rule = graduateRule(db, user, rule.id, true);
  assert.equal(rule.state, 'auto');
  const fourth = aviso({ title: 'OneDrive bloqueado: 2 usuarios', decide: '¿Lo paso a Admin M365?' });
  assert.equal(row(fourth).status, 'accepted', 'ahora lo hace y te informa');
  assert.ok(listLog(db, user).some((l) => l.item_id === fourth && l.kind === 'delegated'));
  // Lo que escribe en Gestión nunca se hace solo.
  const b = aviso({ title: 'Control Infraestructura: estado NUEVO', decide: '¿Cierra tarea y mueve estado?', owner: 'Victor Alonso', link: 'https://g/ticket/1' });
  await doItem(db, user, b, { always: true, confirm: true }, { access, caller });
  const gestionRule = listRules(db, user).find((x) => x.action === 'batch');
  assert.ok(gestionRule && !gestionRule.can_auto);
  assert.throws(() => graduateRule(db, user, gestionRule.id, true), /Gestión/);
  assert.throws(() => updateRule(db, user, gestionRule.id, { state: 'auto' }), /Gestión/);
});

test('tope de interrupciones y «Modo calma»: solo lo crítico, como mucho N al día', () => {
  saveManagerSettings(db, user, { max_interrupts: 2 });
  const crit = [1, 2, 3].map((n) => aviso({ title: `Posible phishing ${n}: pago Azure vencido`, owner: 'Daniel López', severity: 'urgent' }));
  assert.deepEqual(crit.map((id) => row(id).triage_interrupt), [1, 1, 0]);
  const box = buildInbox(db, user, access, Date.now());
  const cards = box.items.filter((x) => x.kind === 'notice');
  assert.equal(cards.length, 2);
  assert.match(cards[0].decide, /^He revisado .+; propongo /);
  assert.equal(countNew(db, user), 2);
  // Modo calma: lo urgente tuyo que no es crítico no interrumpe.
  saveManagerSettings(db, user, { calm: true, max_interrupts: 10 });
  const urgent = aviso({ title: 'Proxmox AGORA: fecha cierre vencida', decide: '¿Extendemos fecha?', owner: 'Daniel López', severity: 'urgent' });
  assert.equal(info(urgent).triage, 'decide');
  assert.equal(row(urgent).triage_interrupt, 0);
  const crit4 = aviso({ title: 'Posible phishing 4: pago Azure vencido', owner: 'Daniel López', severity: 'urgent' });
  assert.equal(row(crit4).triage_interrupt, 1);
});

test('el parte: un solo elemento; «Visto» da por leído lo que era solo para saber', () => {
  aviso({ title: 'Sobrecarga masiva: Díez y Alonso', about_team: true });
  aviso({ title: 'Daniel Díez: 11 tickets IMB urgentes' });
  aviso({ title: 'AGORA: Plan de red parado 1 año', decide: '¿Plan de red es aún necesario?', owner: 'Daniel López' });
  const p = briefing(db, user);
  assert.equal(p.proposals.length, 3);
  assert.equal(p.proposals[0].triage, 'decide', 'lo tuyo primero');
  assert.equal(p.counts.inform, 2);
  seeBriefing(db, user, p.id);
  assert.equal(briefing(db, user, { force: true }).proposals.length, 1);
});

test('«Qué vigilo»: modos por vigilancia y por cliente', () => {
  setWatchMode(db, user, 'wm', { mode: 'ask' });
  assert.equal(info(aviso({ title: 'Excel bloqueado', decide: '¿Lo paso a Admin M365?' })).triage, 'decide');
  setWatchMode(db, user, 'wm', { mode: 'summary' });
  assert.equal(info(aviso({ title: 'Excel bloqueado 2', decide: '¿Lo paso a Admin M365?' })).triage, 'inform');
  setWatchMode(db, user, 'wm', { mode: 'act', client: 'Vytrus' });
  assert.equal(info(aviso({ title: 'Excel bloqueado 3', decide: '¿Lo paso a Admin M365?', client: 'Vytrus' })).triage, 'delegate');
  const off = setWatchMode(db, user, 'wm', { mode: 'off' });
  assert.equal(off.enabled, false);
  assert.equal(off.week.total, 3);
  // Lo crítico manda sobre «Solo resumen».
  setWatchMode(db, user, 'wm', { mode: 'summary' });
  assert.equal(info(aviso({ title: 'Posible phishing: pago Azure', owner: 'Daniel López', severity: 'urgent' })).triage, 'decide');
  // Modo aprendizaje apagado en una vigilancia: lo que no escribe fuera, lo hace.
  setWatchMode(db, user, 'wp', { mode: 'act', training: false });
  const done = aviso({ watch: 'wp', title: 'Excel bloqueado 4', decide: '¿Lo paso a Admin M365?' });
  assert.equal(row(done).status, 'accepted');
  assert.equal(tickets(), 1);
});

test('lo de antes: «Revisar y limpiar» enseña antes qué haría y, al aplicar, no ejecuta nada', () => {
  aviso({ title: 'Excel bloqueado', decide: '¿Lo paso a Admin M365?', triage: false });
  aviso({ title: 'Daniel Díez: 11 tickets IMB urgentes', triage: false });
  aviso({ title: 'AGORA: Plan de red parado 1 año', decide: '¿Plan de red es aún necesario?', owner: 'Daniel López', triage: false });
  const plan = cleanupInbox(db, user, { dry: true, manager: true });
  assert.equal(plan.manager.counts.total, 3);
  assert.equal(plan.manager.counts.delegate, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watch_items WHERE triage IS NOT NULL').get().n, 0);
  assert.ok(buildInbox(db, user, access, Date.now()).retriage);
  assert.equal(cleanupInbox(db, user, {}).manager, null, 'la limpieza al actualizar no repasa nada');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watch_items WHERE triage IS NOT NULL').get().n, 0);
  cleanupInbox(db, user, { manager: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watch_items WHERE triage IS NOT NULL').get().n, 3);
  assert.equal(tickets(), 0);
  const box = buildInbox(db, user, access, Date.now());
  assert.equal(box.retriage, null);
  assert.equal(box.items.filter((x) => x.kind === 'notice').length, 0);
});

test('API: nadie ve lo de otra persona; «Ignorar» y la pantalla de «Qué vigilo»', async () => {
  const a = aviso({ title: 'Excel bloqueado', decide: '¿Lo paso a Admin M365?' });
  const g = await root.call('GET', '/api/manager');
  assert.equal(g.status, 200);
  assert.equal(g.data.settings.training, true);
  assert.equal(g.data.watches.length, 2);
  assert.equal((await root.call('POST', `/api/manager/items/${a}/ignore`, {})).status, 200);
  assert.equal(row(a).status, 'dismissed');
  assert.equal((await root.call('POST', `/api/manager/items/${randomUUID()}/do`, {})).status, 404);
  assert.equal((await root.call('PUT', '/api/manager/settings', { briefing_times: ['9:00'] })).status, 400);
});

test('la propuesta entera: el texto exacto para Gestión, el encargo completo, los enlaces y lo que va en bloque', async () => {
  const b = aviso({ title: 'Control Infraestructura: estado NUEVO', decide: '¿Cierra tarea y mueve estado?', owner: 'Victor Alonso', link: 'https://g/ticket/15356' });
  const a = aviso({ title: 'Excel bloqueado: 2 usuarios no abren', decide: '¿Lo paso a Admin M365 ahora?' });
  const d = aviso({ title: 'AGORA: Plan de red parado 1 año', decide: '¿Plan de red es aún necesario?', owner: 'Daniel López' });
  const { data } = await root.call('GET', '/api/manager/proposals');
  const pb = data.proposals.find((p) => p.id === b);
  assert.equal(pb.change.tool, 'comentar_ticket');
  assert.equal(pb.change.target, 'Incidencia #15356');
  assert.ok(pb.change.text.length > 20, 'el comentario se ve entero');
  assert.equal(pb.change.url, 'https://gestion.example.test/ticket/15356', 'el enlace sale de la plantilla de Gestión');
  assert.equal(pb.target.url, 'https://gestion.example.test/ticket/15356');
  assert.equal(pb.seen_head, 'Miré la incidencia #15356');
  assert.equal(pb.seen_link, 'https://gestion.example.test/ticket/15356');
  assert.equal(pb.bulk.ok, true);
  const pa = data.proposals.find((p) => p.id === a);
  assert.equal(pa.delegation.agent, 'm365');
  assert.equal(pa.delegation.agent_name, 'Admin M365');
  assert.match(pa.delegation.brief, /Aviso: Excel bloqueado: 2 usuarios no abren/);
  assert.ok(!pa.say.endsWith('…'), 'lo que haría no se corta');
  assert.equal(pa.target.url, '', 'sin plantilla ni enlace, no hay enlace');
  const pd = data.proposals.find((p) => p.id === d);
  assert.equal(pd.bulk.ok, false);
  assert.match(pd.bulk.reason, /decides tú/);
  // Lo que se enseña es lo que se escribe.
  await root.call('POST', '/api/manager/do', { ids: [b], confirm: true });
  assert.equal(calls[0].args.comentario, pb.change.text);
});

test('«Editar»: el texto editado es el que va a Gestión o al agente, y queda como corrección', async () => {
  const b = aviso({ title: 'Control Infraestructura: estado NUEVO', decide: '¿Cierra tarea y mueve estado?', owner: 'Victor Alonso', link: 'https://g/ticket/15356' });
  const e = await root.call('POST', `/api/manager/items/${b}/edit`, { text: 'Revisado con el cliente: falta la firma del acta.' });
  assert.equal(e.status, 200);
  const sent = e.data.item.change.text;
  assert.match(sent, /^@Victor Alonso Revisado con el cliente: falta la firma del acta\.$/, 'el toque lleva la mención, y se ve');
  assert.equal(e.data.item.change.edited, true);
  assert.ok(listLog(db, user).some((l) => l.kind === 'corrected' && /falta la firma/.test(l.detail)));
  // Volver a pensarlo no pierde lo editado.
  applyTriage(db, b, { force: true });
  await root.call('POST', `/api/manager/items/${b}/do`, { confirm: true });
  assert.equal(calls.at(-1).args.comentario, sent);
  const a = aviso({ title: 'Excel bloqueado: 2 usuarios no abren', decide: '¿Lo paso a Admin M365 ahora?' });
  assert.equal((await root.call('POST', `/api/manager/items/${a}/edit`, { text: 'Mira primero el registro de Office del equipo de Ana.' })).status, 200);
  useManagerWorker(null);
  await doItem(db, user, a, {}, { access });
  useManagerWorker(server.worker);
  assert.equal(db.prepare("SELECT description FROM tickets WHERE title LIKE 'Encargo del IT Manager%'").get().description, 'Mira primero el registro de Office del equipo de Ana.');
  const inf = aviso({ title: 'Sobrecarga masiva: Díez y Alonso', about_team: true });
  assert.equal((await root.call('POST', `/api/manager/items/${inf}/edit`, { text: 'x' })).status, 409, 'lo informativo no tiene texto que editar');
  assert.equal((await root.call('POST', `/api/manager/items/${b}/edit`, { text: 'otra' })).status, 409, 'ya decidido');
});

test('en bloque: «Ignorar las marcadas» y «Leído» (solo lo informativo, lo demás con su porqué)', async () => {
  const x = aviso({ title: 'Excel bloqueado', decide: '¿Lo paso a Admin M365?' });
  const y = aviso({ title: 'Sobrecarga masiva: Díez y Alonso', about_team: true });
  const z = aviso({ title: 'Word bloqueado', decide: '¿Lo paso a Admin M365?' });
  const r = await root.call('POST', '/api/manager/read', { ids: [x, y] });
  assert.equal(r.status, 200);
  assert.equal(r.data.done, 1);
  assert.equal(r.data.results.find((q) => q.id === x).status, 'skipped');
  assert.equal(row(y).status, 'dismissed');
  assert.equal(row(x).status, 'new');
  const i = await root.call('POST', '/api/manager/ignore', { ids: [x, z, randomUUID()] });
  assert.equal(i.data.done, 2);
  assert.equal(i.data.results[2].status, 'failed');
  assert.equal(row(z).status, 'dismissed');
  assert.equal((await root.call('POST', '/api/manager/ignore', { ids: [] })).status, 400);
  assert.equal(tickets(), 0);
});

test('enlaces de Gestión: la plantilla de cada tipo (incidencia, proyecto); sin plantilla ni enlace, ninguno', async () => {
  const { gestionItemUrl, gestionTemplates } = await import('../src/mcp/weblinks.js');
  const ids = db.prepare('SELECT id FROM connectors').all().map((c) => c.id);
  for (const id of ids) setWebLinks(db, id, { incidencia: 'https://gestion.example.test/ticket/{id}', proyecto: 'https://gestion.example.test/proyectos/{id}' });
  try {
    const t = gestionTemplates(db);
    assert.equal(gestionItemUrl(t, 'project', 18653), 'https://gestion.example.test/proyectos/18653');
    assert.equal(gestionItemUrl(t, 'incidencia', '#18789'), 'https://gestion.example.test/ticket/18789');
    assert.equal(gestionItemUrl(t, 'task', 1), '');
    assert.equal(gestionItemUrl(t, 'project', 'a b'), '');
    const id = randomUUID();
    const brief = { client: 'Aspasios', action: 'Revisar la planificación', evidence: { kind: 'proyecto', ref: '18653' }, source: 'gestion' };
    db.prepare(`INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, research, brief, created_at) VALUES (?, 'wp', ?, 'normal', 'Proyecto parado', 'x', 'y', ?, ?)`)
      .run(id, `p-${id}`, JSON.stringify(brief), NOW);
    applyTriage(db, id);
    const p = (await root.call('GET', '/api/manager/proposals')).data.proposals.find((q) => q.id === id);
    assert.equal(p.target.label, 'Proyecto #18653');
    assert.equal(p.target.url, 'https://gestion.example.test/proyectos/18653');
    assert.equal(p.seen_head, 'Miré el proyecto #18653');
    assert.equal(p.seen_link, 'https://gestion.example.test/proyectos/18653');
  } finally {
    for (const id of ids) setWebLinks(db, id, { incidencia: 'https://gestion.example.test/ticket/{id}' });
  }
});
