// La Bandeja más digerible: de cada elemento se saca su cliente, su persona y su tipo (con «Sin cliente», «Sin persona» y
// «Otros» si no se sabe), y con eso se agrupa, se ordena, se filtra y se cuenta. Y el servidor manda lo que hace falta.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { buildInbox } from '../src/inbox.js';

// ------------------------------------------------------------------ pantalla (sin abrirla)

const BV = (() => {
  const ctx = vm.createContext({ window: {}, document: {}, setTimeout, console });
  for (const f of ['../desktop/ui/inbox.js', '../desktop/ui/app/bandeja_vistas.js']) {
    vm.runInContext(readFileSync(new URL(f, import.meta.url), 'utf8'), ctx, { filename: f });
  }
  return ctx.window.BandejaVistas;
})();
const plain = (x) => JSON.parse(JSON.stringify(x));
const NOW = new Date(2026, 11, 10, 10, 0).getTime(); // jueves 10/12/2026, 10:00
const C = { now: NOW };
const day = (d) => new Date(2026, 11, d).getTime();

// Formas reales, como las manda /api/inbox (src/inbox.js).
const notice = (o = {}) => ({
  key: 'notice:' + (o.id || 'n1'), kind: 'notice', id: o.id || 'n1', severity: 'normal', who: { id: 'it-manager', name: 'IT Manager', title: '' },
  title: 'Tarea vencida en el proyecto de migración', ask: 'Replanificar la tarea', body: '', created_at: NOW - 3600e3, watch_name: 'Proyectos y tareas', ...o,
});
const simba = notice({
  id: 'simba', from: 'Daniel Díez · Simba Pets', client: 'Simba Pets', person: 'Daniel Díez', owner: 'Daniel Díez', mine: false, owner_kind: 'other',
  due: '2026-12-08', facts: [{ label: 'Progreso', value: '40 %', kind: 'status' }], why: 'La vigilancia «Proyectos y tareas» vio una tarea de Daniel Díez (Simba Pets): vencida.',
});

test('normalizador: Simba Pets · Daniel Díez · «Proyectos y tareas», vencido', () => {
  const f = plain(BV.facets(simba, C));
  assert.equal(f.client, 'Simba Pets');
  assert.equal(f.person, 'Daniel Díez');
  assert.equal(f.type, 'Proyectos y tareas');
  assert.equal(f.sev, 'normal');
  assert.equal(f.bucket, 'vencido');
  assert.equal(f.overdue, true);
  assert.equal(f.clientKey, 'simba pets');
});

test('normalizador: lo saca de donde esté (owner, from, origen, recordatorio) y si no, «Sin …» y «Otros»', () => {
  // Avisos antiguos: solo «Persona · Empresa» en from.
  let f = BV.facets(notice({ from: 'Marco Robles · Pure SkinCare', watch_name: 'Mis tickets' }), C);
  assert.deepEqual([f.client, f.person, f.type], ['Pure SkinCare', 'Marco Robles', 'Mis tickets']);
  f = BV.facets(notice({ from: 'Laura (Dermalogica)', watch_name: 'Mi correo' }), C);
  assert.deepEqual([f.client, f.person], ['Dermalogica', 'Laura']);
  // Tuya: «Tú», aunque el sistema lo tenga con tu nombre.
  f = BV.facets(notice({ owner: 'Daniel López', mine: true, client: 'BandIT' }), C);
  assert.deepEqual([f.person, f.personKey, f.mine], ['Tú', '@me', true]);
  // De otra persona: el responsable manda sobre quien lo abrió.
  f = BV.facets(notice({ owner: 'Victor Alonso', mine: false, from: 'Jose · CODECOL', client: 'CODECOL' }), C);
  assert.deepEqual([f.person, f.client], ['Victor Alonso', 'CODECOL']);
  // Nada sabido.
  f = BV.facets(notice({ watch_name: '' }), C);
  assert.deepEqual([f.client, f.person, f.type, f.clientKey, f.personKey, f.typeKey], ['Sin cliente', 'Sin persona', 'Otros', BV.NONE, BV.NONE, BV.NONE]);
  // Un cambio propuesto: el cliente de su origen, el agente que lo pide, «Decisiones».
  f = BV.facets({ kind: 'change', who: { id: 'tec-redes', name: 'Técnico de redes' }, origin: { client: 'Concep' }, title: 'Abrir puerto' }, C);
  assert.deepEqual([f.client, f.person, f.type], ['Concep', 'Técnico de redes', 'Decisiones']);
  // Un recordatorio: su persona, su cliente y su hora.
  f = BV.facets({ kind: 'reminder', who: { id: 'reminder', name: 'Recordatorio' }, person: 'Sara', client: 'M365 Catalonia', due_at: new Date(2026, 11, 10, 17).getTime(), title: 'Llamar a Sara' }, C);
  assert.deepEqual([f.client, f.person, f.type, f.bucket], ['M365 Catalonia', 'Sara', 'Recordatorios', 'hoy']);
  // El IT Manager no es «la persona» de un aviso, ni un recordatorio la suya.
  assert.equal(BV.facets({ kind: 'reminder', who: { id: 'reminder', name: 'Recordatorio' }, title: 'x' }, C).person, 'Sin persona');
  // Mayúsculas y acentos no parten un grupo.
  assert.equal(BV.facets(notice({ client: 'SIMBA PETS' }), C).clientKey, BV.facets(notice({ client: 'Simba Pets' }), C).clientKey);
});

test('fechas: vencido, hoy, próximos días y sin fecha (también la del texto)', () => {
  const b = (o) => BV.facets(notice(o), C).bucket;
  assert.equal(b({ due: '2026-12-09' }), 'vencido');
  assert.equal(b({ due: '2026-12-10' }), 'hoy');
  assert.equal(b({ due: '2026-12-11' }), 'proximos');
  assert.equal(b({ due: '2027-01-14' }), 'proximos');
  assert.equal(b({}), 'sin');
  assert.equal(b({ facts: [{ label: 'Vence', value: '12/12', kind: 'deadline' }] }), 'proximos');
  assert.equal(b({ body: 'Hay que entregarlo antes de 1/12 al cliente' }), 'vencido', 'la fecha límite del texto');
  // Una reunión que ya ha empezado hoy no está «vencida».
  const m = BV.facets({ kind: 'meeting', starts_at: NOW - 10 * 60e3, title: 'Reunión' }, C);
  assert.deepEqual([m.bucket, m.overdue], ['hoy', false]);
});

const SET = [
  simba,
  notice({ id: 'a', severity: 'urgent', client: 'Pure SkinCare', person: 'Marco Robles', watch_name: 'Mis tickets', due: '2026-12-11' }),
  notice({ id: 'b', client: 'Pure SkinCare', person: 'Marco Robles', watch_name: 'Mis tickets' }),
  notice({ id: 'c', severity: 'info', client: 'Pure SkinCare', person: 'Laura', watch_name: 'Mi correo' }),
  notice({ id: 'd', client: 'BandIT', mine: true, owner: 'Daniel López', watch_name: 'Tickets de mi equipo', due: '2026-12-01' }),
  notice({ id: 'e', severity: 'urgent', client: 'Dermalogica', person: 'Victor Alonso', watch_name: 'Tickets de mi equipo' }),
  notice({ id: 'f', watch_name: 'Mi correo' }),
];

test('agrupar: por cliente, lo urgente primero, luego el que más tiene, y «Sin cliente» al final', () => {
  const g = BV.groupItems(SET, 'cliente', C);
  // Empate de urgencia y de cantidad: por nombre.
  assert.deepEqual(plain(g.map((x) => x.label)), ['Pure SkinCare', 'Dermalogica', 'BandIT', 'Simba Pets', 'Sin cliente']);
  assert.deepEqual(plain(g[0].counts), { urgent: 1, normal: 1, info: 1, overdue: 0 });
  // Dentro del grupo: urgencia, luego lo que vence antes.
  assert.deepEqual(plain(g[0].items.map((i) => i.id)), ['a', 'b', 'c']);
  assert.equal(g.at(-1).fallback, true);
});

test('agrupar: por persona, tipo, urgencia y fecha (estos dos, en su orden fijo)', () => {
  assert.deepEqual(plain(BV.groupItems(SET, 'persona', C).map((x) => [x.label, x.items.length])),
    [['Marco Robles', 2], ['Victor Alonso', 1], ['Daniel Díez', 1], ['Tú', 1], ['Laura', 1], ['Sin persona', 1]]);
  assert.deepEqual(plain(BV.groupItems(SET, 'tipo', C).map((x) => x.label)), ['Mis tickets', 'Tickets de mi equipo', 'Mi correo', 'Proyectos y tareas']);
  assert.deepEqual(plain(BV.groupItems(SET, 'urgencia', C).map((x) => [x.label, x.items.length])), [['Urgente', 2], ['Atención', 4], ['Para saber', 1]]);
  assert.deepEqual(plain(BV.groupItems(SET, 'fecha', C).map((x) => [x.key, x.items.length])), [['vencido', 2], ['proximos', 1], ['sin', 4]]);
  const none = BV.groupItems(SET, 'none', C);
  assert.equal(none.length, 1);
  assert.deepEqual(plain(none[0].items.slice(0, 2).map((i) => i.id)), ['a', 'e'], 'sin agrupar: lo urgente arriba, lo que vence antes primero');
});

test('filtros: se combinan (cliente y persona y urgencia y vencidos y texto); dentro de uno, cualquiera', () => {
  const ids = (f) => plain(BV.filterItems(SET, { ...BV.emptyFilters(), ...f }, C).map((i) => i.id).sort());
  assert.equal(ids({}).length, SET.length);
  assert.deepEqual(ids({ clients: ['pure skincare'] }), ['a', 'b', 'c']);
  assert.deepEqual(ids({ clients: ['pure skincare', 'bandit'] }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids({ clients: ['pure skincare'], people: ['marco robles'] }), ['a', 'b']);
  assert.deepEqual(ids({ clients: ['pure skincare'], sev: ['urgent'] }), ['a']);
  assert.deepEqual(ids({ overdue: true }), ['d', 'simba']);
  assert.deepEqual(ids({ today: true }), []);
  assert.deepEqual(ids({ today: true, overdue: true }), [], 'para hoy y vencido a la vez: nada');
  assert.deepEqual(ids({ people: ['@me'] }), ['d']);
  assert.deepEqual(ids({ clients: [BV.NONE] }), ['f']);
  assert.deepEqual(ids({ types: ['mi correo'] }), ['c', 'f']);
  assert.deepEqual(ids({ q: 'simba' }), ['simba']);
  assert.deepEqual(ids({ q: 'dermalogica victor' }), ['e'], 'cada palabra cuenta');
  assert.deepEqual(ids({ q: 'migracion' }).length, SET.length, 'sin acentos');
  assert.equal(BV.isActive(BV.emptyFilters()), false);
  assert.equal(BV.isActive({ ...BV.emptyFilters(), overdue: true }), true);
});

test('opciones y resumen: cuántos hay de cada uno, de lo que hay', () => {
  assert.deepEqual(plain(BV.options(SET, 'clients', C)).map((o) => [o.label, o.count]),
    [['Pure SkinCare', 3], ['BandIT', 1], ['Dermalogica', 1], ['Simba Pets', 1], ['Sin cliente', 1]]);
  assert.deepEqual(plain(BV.options(SET, 'sev', C)).map((o) => o.key), ['urgent', 'normal', 'info']);
  const s = plain(BV.summary(SET, C));
  assert.deepEqual(s.clients.map((o) => o.label), ['Pure SkinCare', 'BandIT', 'Dermalogica'], 'sin «Sin cliente»');
  assert.equal(s.people[0].label, 'Marco Robles');
  assert.deepEqual([s.overdue, s.urgent, s.today, s.total], [2, 2, 0, 7]);
  assert.equal(BV.summary([...SET, notice({ id: 'h', due: '2026-12-10' })], C).today, 1);
});

// ------------------------------------------------------------------ servidor: /api/inbox manda cliente, persona y vigilancia

let db, tmp;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-bv-'));
  process.env.TEAMIT_WORKDIR = tmp;
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const w = db.prepare('INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, 30, 1, ?, 1, 1)');
  w.run('wp', 'Proyectos y tareas', 'Revisa los proyectos', 'ana');
  w.run('wo', 'Mi correo', 'Revisa el correo de otra persona', 'otro');
  const add = db.prepare("INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, research, proposal, tickets, brief, status, created_at) VALUES (?, ?, ?, 'normal', ?, '', '', '', '[]', ?, 'new', ?)");
  add.run('i1', 'wp', 'k1', 'Tarea vencida', JSON.stringify({ who: 'Daniel Díez · Simba Pets', client: 'Simba Pets', evidence: { kind: 'tarea', from: 'Daniel Díez', at: '2026-12-01' }, since: '2026-12-01', due: '2026-12-08' }), Date.now() - 2000);
  add.run('i2', 'wp', 'k2', 'Aviso antiguo', JSON.stringify({ who: 'Marco Robles · Pure SkinCare' }), Date.now() - 1000);
  add.run('i3', 'wp', 'k3', 'Sin datos', JSON.stringify({}), Date.now());
  add.run('o1', 'wo', 'k4', 'Correo de otra persona', JSON.stringify({ who: 'Jose · CODECOL', client: 'CODECOL' }), Date.now());
  add.run('m1', 'wp', 'k5', 'Reunión con Concep', JSON.stringify({ who: 'Sara · Concep', starts_at: Date.now() + 3 * 3600e3 }), Date.now());
});
after(() => { delete process.env.TEAMIT_WORKDIR; rmSync(tmp, { recursive: true, force: true }); });

const access = { admin: false, sql: () => ({ clause: '1 = 1', args: [] }), isManager: () => false, can: () => true };
// Lo tuyo y lo del equipo (aparte desde «Solo lo mío»): aquí se miran juntos.
const inboxOf = (username) => { const b = buildInbox(db, { username, id: 'u-' + username }, access); return [...b.items, ...b.team.people.flatMap((p) => p.items)]; };

test('API: cada aviso trae su vigilancia, su cliente, su persona y desde cuándo (lo que no se sabe no viene)', () => {
  const items = inboxOf('ana');
  const by = (id) => items.find((i) => i.id === id);
  assert.deepEqual([by('i1').watch_name, by('i1').client, by('i1').person, by('i1').since], ['Proyectos y tareas', 'Simba Pets', 'Daniel Díez', '2026-12-01']);
  assert.deepEqual([by('i2').client, by('i2').person], ['Pure SkinCare', 'Marco Robles'], 'los antiguos, de «Persona · Empresa»');
  for (const k of ['client', 'person', 'since']) assert.equal(k in by('i3'), false, `i3 no trae ${k}`);
  const m = by('m1');
  assert.equal(m.kind, 'meeting');
  assert.deepEqual([m.watch_name, m.client, m.person], ['Proyectos y tareas', 'Concep', 'Sara']);
  // Y la pantalla lo entiende igual.
  const f = BV.facets(by('i1'), { now: Date.now() });
  assert.deepEqual([f.client, f.person, f.type], ['Simba Pets', 'Daniel Díez', 'Proyectos y tareas']);
});

test('API: nadie ve los avisos de otra persona (ni su cliente ni su persona)', () => {
  const ana = inboxOf('ana');
  assert.ok(!ana.some((i) => i.id === 'o1'), 'ana no ve el aviso de otro');
  assert.ok(!ana.some((i) => i.client === 'CODECOL'));
  const otro = inboxOf('otro');
  assert.deepEqual(otro.filter((i) => i.kind === 'notice').map((i) => i.id), ['o1']);
  assert.ok(!otro.some((i) => i.client === 'Simba Pets' || i.client === 'Pure SkinCare'));
  assert.deepEqual(inboxOf('nadie').filter((i) => i.kind === 'notice' || i.kind === 'meeting'), []);
});
