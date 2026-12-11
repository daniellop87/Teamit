// «Solo lo mío»: solo interrumpe lo que es de la persona; lo de otros empleados queda en segundo plano («Del equipo» y el
// «Resumen del equipo»). Sin red ni modelo: la clasificación, las cuentas, la tarjeta flotante y el resumen son deterministas.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { buildWatchPrompt, countNew, createWatch, dismissItem, parseItems, snoozeItem, updateWatch } from '../src/watch.js';
import { backfillScopes, classify, interrupts, needsApproval, noiseOffer, saveAvisoSettings, watchInterrupts, watchKind } from '../src/avisos_scope.js';
import { POPUP_GAP_MS, handPlan } from '../src/avisos_hand.js';
import { buildDigest, digestFor, digestTick, localDay, pendingDigest } from '../src/team_digest.js';
import { buildInbox } from '../src/inbox.js';
import { makeAccess } from '../src/access.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
process.env.TEAMIT_TIME_CLASSIFY = '0';
const PASS = 'contrasena-larga-1';
const MIN = 60_000;
const DAY = 86_400_000;
const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
let db, server, base, root, anaHttp, rootHttp, n = 0;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  root = db.prepare("SELECT id, username, role FROM users WHERE username = 'root'").get();
  server = createApp({ db, runtime: mockRuntime, timeCaller: async () => ({ ok: false, output: 'sin simular' }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  rootHttp = await login('root');
  anaHttp = await login('ana');
  const w = (id, name) => db.prepare(`INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at, next_run_at)
    VALUES (?, ?, 'Revisa lo que toca', 30, 1, 'root', 1, 1, 9999999999999)`).run(id, name);
  w('wmis', 'Mis tickets');
  w('wequipo', 'Tickets de mi equipo');
  w('wcorreo', 'Mi correo');
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });
beforeEach(() => {
  db.prepare('DELETE FROM watch_items').run();
  db.prepare('DELETE FROM aviso_settings').run();
  db.prepare('DELETE FROM aviso_hand').run();
  db.prepare('DELETE FROM team_digests').run();
  db.prepare('DELETE FROM user_signals').run();
  db.prepare('UPDATE watches SET interrupts = NULL, kind = NULL').run();
});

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

/** Un aviso pendiente de root (sin clasificar, como los de antes). */
function aviso(watch, brief = {}, { title = 'Aviso', severity = 'normal', created = Date.now(), status = 'new' } = {}) {
  const id = `s-${++n}`;
  db.prepare(`INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, brief, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'Resumen', ?, ?, ?)`).run(id, watch, `k-${n}`, severity, title, JSON.stringify({ ask: 'Mirarlo', ...brief }), status, created);
  return id;
}
const other = (owner, extra = {}) => ({ source: 'gestion', owner, mine: false, owner_kind: 'other', ...extra });
const mine = (extra = {}) => ({ source: 'gestion', owner: 'Root Admin', mine: true, owner_kind: 'user', ...extra });
const access = () => makeAccess(db, root);
const inbox = (opts = {}, now = Date.now()) => buildInbox(db, root, access(), now, opts);
const allOf = (box) => [...box.items, ...box.team.people.flatMap((p) => p.items)];

/* ---------- 1. la regla «¿es mío?» ---------- */

test('la regla: asignado a mí, correo a mí, ticket de otro, carga del equipo y sin dueño según la vigilancia', () => {
  const mis = { name: 'Mis tickets' }, equipo = { name: 'Tickets de mi equipo' };
  assert.deepEqual(classify(mine(), equipo), { scope: 'mine', why: 'Asignado a ti' }, 'lo asignado a mí es mío aunque lo vea la vigilancia del equipo');
  assert.equal(classify({ source: 'outlook', to_me: true }, equipo).scope, 'mine', 'un correo dirigido a mí');
  assert.equal(classify({ evidence: { kind: 'mensaje' }, to_me: true }, equipo).scope, 'mine', 'una @mención o un chat 1:1');
  assert.equal(classify({ source: 'outlook', to_me: false }, { name: 'Mi correo' }).scope, 'team', 'un correo en copia no me interrumpe');
  assert.equal(classify({ needs_me: true }, equipo).scope, 'mine', 'una decisión que solo yo puedo tomar');
  assert.deepEqual(classify(other('Victor Alvarez'), mis), { scope: 'team', why: 'De Victor Alvarez' }, 'el ticket de otro es del equipo aunque salga en «Mis tickets»');
  assert.equal(classify({ owner_kind: 'other' }, mis).scope, 'team');
  assert.equal(classify({ about_team: true }, mis).scope, 'team', 'la carga de trabajo de otros');
  // Sin dueño conocido: según la vigilancia.
  assert.equal(classify({}, mis).scope, 'mine');
  assert.equal(classify({ owner_kind: 'none' }, mis).scope, 'mine');
  assert.equal(classify({}, equipo).scope, 'team');
  assert.equal(classify({}, { name: 'Proyectos y tareas' }).scope, 'team');
  assert.equal(classify({}, { name: 'Copias de seguridad' }).scope, 'mine', 'una vigilancia personal');
  assert.equal(classify({}, { name: 'Lo que sea', kind: 'team' }).scope, 'team', 'la que se marcó como del equipo');
  // De qué es cada vigilancia y su interruptor de serie.
  assert.deepEqual(['Mi correo', 'Mis tickets', 'Mis reuniones', 'Tickets de mi equipo', 'Proyectos y tareas'].map((x) => watchKind({ name: x })), ['mine', 'mine', 'mine', 'team', 'team']);
  assert.equal(watchInterrupts({ name: 'Mis tickets' }), true);
  assert.equal(watchInterrupts({ name: 'Tickets de mi equipo' }), false);
  assert.equal(watchInterrupts({ name: 'Tickets de mi equipo', interrupts: 1 }), true);
  // Lo que pide aprobación.
  assert.equal(needsApproval({ approval: true }), true);
  assert.equal(needsApproval({ ask: 'Aprobar la solicitud de cierre de la 18650' }), true);
  assert.equal(needsApproval({}, '3 cierres bloqueados: sin tiempo imputado'), false, 'un cierre bloqueado por horas de otros no es una aprobación');
});

test('la revisión pide de quién es y guarda to_me, needs_me, approval y about_team', () => {
  const prompt = buildWatchPrompt({ db, watch: { name: 'Mi correo', instructions: 'Revisa mi correo', created_by: 'root' } });
  assert.match(prompt, /quien_soy/);
  assert.match(prompt, /"to_me"/);
  assert.match(prompt, /about_team/);
  const items = parseItems(db, 'x\n' + block('avisos', [{ source_key: 'm1', title: 'Correo', source: 'outlook', to_me: 'true', needs_me: false, approval: 'no', about_team: true }]));
  assert.deepEqual([items[0].brief.to_me, items[0].brief.needs_me, items[0].brief.approval, items[0].brief.about_team], [true, false, undefined, true]);
});

test('los avisos de antes se clasifican al arrancar con la misma regla', () => {
  const a = aviso('wmis', mine());
  const b = aviso('wmis', other('Wassim Zariouh'));
  const c = aviso('wequipo', {});
  const d = aviso('wcorreo', { source: 'outlook', to_me: false });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watch_items WHERE scope IS NULL').get().n, 4);
  assert.equal(backfillScopes(db), 4);
  const sc = (id) => db.prepare('SELECT scope, scope_why FROM watch_items WHERE id = ?').get(id);
  assert.deepEqual([sc(a).scope, sc(b).scope, sc(c).scope, sc(d).scope], ['mine', 'team', 'team', 'team']);
  assert.equal(sc(b).scope_why, 'De Wassim Zariouh');
  assert.equal(backfillScopes(db), 0, 'una sola vez');
});

/* ---------- 2. solo interrumpe lo mío ---------- */

test('las cuentas, la bandeja y countNew solo cuentan lo mío; lo del equipo va aparte, agrupado por persona', () => {
  const m1 = aviso('wmis', mine(), { title: 'Mi incidencia' });
  aviso('wcorreo', { source: 'outlook', to_me: true }, { title: 'Te escriben' });
  const v1 = aviso('wequipo', other('Victor Alvarez'), { title: 'Cierre bloqueado 1', severity: 'urgent' });
  aviso('wequipo', other('Victor Alvarez'), { title: 'Cierre bloqueado 2' });
  aviso('wequipo', other('Wassim Zariouh'), { title: 'Cierre bloqueado 3' });
  aviso('wequipo', { about_team: true }, { title: 'Carga del equipo' });
  const box = inbox();
  const notices = box.items.filter((i) => i.kind === 'notice');
  assert.deepEqual(notices.map((i) => i.title).sort(), ['Mi incidencia', 'Te escriben']);
  assert.ok(notices.every((i) => i.scope === 'mine' && i.belongs_to === 'Tú' && i.interrupt === true));
  assert.equal(box.counts.waiting, 2);
  assert.equal(box.counts.urgent, 0, 'lo urgente del equipo no cuenta');
  assert.equal(box.counts.team, 4);
  assert.equal(countNew(db, root), 2);
  assert.equal(box.team.total, 4);
  assert.deepEqual(box.team.people.map((p) => [p.name, p.count]), [['Victor Alvarez', 2], ['Todo el equipo', 1], ['Wassim Zariouh', 1]]);
  const victor = box.team.people[0];
  assert.equal(victor.top.id, v1, 'lo más importante de cada persona primero');
  assert.ok(victor.items.every((i) => i.scope === 'team' && i.belongs_to === 'Victor Alvarez'));
  assert.ok(victor.items[0].actions.length, '«Dar el toque» y «Asignar» siguen ahí');
  assert.ok(!box.items.some((i) => i.id === v1));
  assert.ok(box.items.find((i) => i.id === m1));
});

test('los tres niveles de «Qué me interrumpe»', () => {
  aviso('wmis', mine(), { title: 'Mío' });
  aviso('wequipo', other('Victor Alvarez', { approval: true }), { title: 'Solicitud de cierre de Victor' });
  aviso('wequipo', other('Victor Alvarez'), { title: 'Parado de Victor' });
  aviso('wmis', other('Wassim Zariouh'), { title: 'De Wassim visto en Mis tickets' });
  const titles = () => inbox().items.filter((i) => i.kind === 'notice').map((i) => i.title).sort();
  assert.deepEqual(titles(), ['Mío'], 'Solo lo mío (de serie)');
  saveAvisoSettings(db, root, { level: 'approval' });
  assert.deepEqual(titles(), ['Mío', 'Solicitud de cierre de Victor']);
  assert.equal(countNew(db, root), 2);
  saveAvisoSettings(db, root, { level: 'all' });
  // «Todo»: además, lo del equipo de las vigilancias que interrumpen («Mis tickets» sí; «Tickets de mi equipo», de serie, no).
  assert.deepEqual(titles(), ['De Wassim visto en Mis tickets', 'Mío', 'Solicitud de cierre de Victor']);
  db.prepare("UPDATE watches SET interrupts = 1 WHERE id = 'wequipo'").run();
  assert.deepEqual(titles(), ['De Wassim visto en Mis tickets', 'Mío', 'Parado de Victor', 'Solicitud de cierre de Victor']);
  assert.equal(countNew(db, root), 4);
  assert.throws(() => saveAvisoSettings(db, root, { level: 'casi todo' }), /level/);
  assert.throws(() => saveAvisoSettings(db, root, { digest_time: '25:00' }), /HH:MM/);
  assert.equal(interrupts({ scope: 'team', approval: true, level: 'mine' }), false);
});

test('el interruptor de cada vigilancia: de serie encendido en las «Mis …» y apagado en las del equipo; apagado a mano, nada interrumpe', async () => {
  const list = (await rootHttp.call('GET', '/api/watch')).data.watches;
  const by = (id) => list.find((w) => w.id === id);
  assert.deepEqual([by('wmis').interrupts, by('wmis').kind, by('wequipo').interrupts, by('wequipo').kind], [true, 'mine', false, 'team']);
  assert.equal(by('wmis').interrupts_set, false);
  aviso('wmis', mine(), { title: 'Mío' });
  aviso('wequipo', mine(), { title: 'Mío visto por la del equipo' });
  assert.equal(countNew(db, root), 2, 'lo mío avisa aunque lo vea una vigilancia del equipo');
  const r = await rootHttp.call('PUT', '/api/watch/wmis', { interrupts: false });
  assert.equal(r.status, 200);
  assert.deepEqual([r.data.interrupts, r.data.interrupts_set], [false, true]);
  assert.equal(countNew(db, root), 1);
  const box = inbox();
  const quiet = box.items.find((i) => i.title === 'Mío');
  assert.equal(quiet.quiet, true, 'sigue en la bandeja, en silencio');
  assert.equal(box.counts.waiting, 1);
  await rootHttp.call('PUT', '/api/watch/wmis', { interrupts: null });
  assert.equal(countNew(db, root), 2, 'null vuelve a lo de serie');
  // Una nueva desde la plantilla queda marcada como del equipo y no interrumpe con lo de los demás.
  const w = createWatch(db, { name: 'Proyectos y tareas', instructions: 'Revisa los proyectos', interval_minutes: 60, enabled: false }, root);
  assert.deepEqual([w.kind, w.interrupts], ['team', false]);
  assert.equal(updateWatch(db, w.id, { interrupts: true }, root).interrupts, true);
});

/* ---------- 3. la tarjeta flotante ---------- */

test('la tarjeta flotante solo sube lo mío, como mucho una vez cada 20 minutos salvo lo urgente de verdad', () => {
  const t0 = new Date(2026, 11, 14, 9, 0).getTime();
  aviso('wmis', mine(), { title: 'Antes' });
  aviso('wequipo', other('Victor Alvarez'), { title: 'Del equipo', severity: 'urgent' });
  // Primera vez: lo que ya había se da por visto (sin subir).
  let box = inbox({ hand: true }, t0);
  assert.deepEqual(box.items.filter((i) => i.pop).map((i) => i.title), []);
  assert.ok(!allOf(box).some((i) => i.title === 'Del equipo' && i.pop));
  // Llega algo mío: sube.
  aviso('wmis', mine(), { title: 'Nuevo 1' });
  box = inbox({ hand: true }, t0 + MIN);
  assert.deepEqual(box.items.filter((i) => i.pop).map((i) => i.title), ['Nuevo 1']);
  // Otro a los 5 minutos: espera (sigue contado en la tira).
  aviso('wmis', mine(), { title: 'Nuevo 2' });
  aviso('wequipo', other('Wassim Zariouh'), { title: 'Del equipo 2' });
  box = inbox({ hand: true }, t0 + 6 * MIN);
  assert.deepEqual(box.items.filter((i) => i.pop).map((i) => i.title), []);
  assert.equal(box.counts.waiting, 3);
  assert.equal(box.hand.waiting, 1);
  // Lo urgente y mío (vence hoy) se salta la espera.
  aviso('wmis', mine({ due: localDay(t0) }), { title: 'Vence hoy' });
  box = inbox({ hand: true }, t0 + 7 * MIN);
  assert.deepEqual(box.items.filter((i) => i.pop).map((i) => i.title), ['Vence hoy']);
  assert.equal(box.items.find((i) => i.title === 'Vence hoy').pierce, true);
  // Pasados 20 minutos desde la última, sube lo que esperaba (una sola vez).
  box = inbox({ hand: true }, t0 + 7 * MIN + POPUP_GAP_MS);
  assert.deepEqual(box.items.filter((i) => i.pop).map((i) => i.title), ['Nuevo 2']);
  box = inbox({ hand: true }, t0 + 8 * MIN + POPUP_GAP_MS);
  assert.deepEqual(box.items.filter((i) => i.pop).map((i) => i.title), [], 'lo que ya subió no vuelve a subir');
  // Lo del equipo nunca sube, aunque sea urgente.
  assert.ok(!allOf(box).some((i) => i.scope === 'team' && i.pop));
  // Sin ?hand=1 (la web) no se apunta nada.
  const before = db.prepare('SELECT COUNT(*) AS n FROM aviso_hand').get().n;
  inbox({}, t0 + 2 * POPUP_GAP_MS);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM aviso_hand').get().n, before);
});

test('handPlan: lo del equipo, lo silenciado y lo informativo no entran en la cola', () => {
  const items = [
    { key: 'a', kind: 'notice', severity: 'normal', scope: 'mine', interrupt: true },
    { key: 'b', kind: 'notice', severity: 'urgent', scope: 'team', interrupt: false },
    { key: 'c', kind: 'notice', severity: 'normal', scope: 'mine', interrupt: false, quiet: true },
    { key: 'd', kind: 'digest', severity: 'info', scope: 'mine', quiet: true },
  ];
  saveAvisoSettings(db, root, { hand_started_at: 1 });
  const r = handPlan(db, root, items, Date.now());
  assert.deepEqual(r.pop, ['a']);
});

/* ---------- 4. el resumen del equipo ---------- */

test('el «Resumen del equipo»: uno al día, laborable, a su hora, determinista y nada si no cambió nada', () => {
  const mon = new Date(2026, 11, 14, 8, 0).getTime(); // lunes, antes de las 08:30
  const t = (h, m = 0, d = 0) => new Date(2026, 11, 14 + d, h, m).getTime();
  aviso('wequipo', other('Victor Alvarez'), { title: 'Cierre bloqueado de Victor', created: mon - 3 * DAY });
  aviso('wequipo', other('Victor Alvarez'), { title: 'Sin imputar de Victor', created: mon - 2 * 3_600_000 });
  aviso('wequipo', other('Wassim Zariouh'), { title: 'Parada de Wassim', severity: 'urgent', created: mon - 3_600_000 });
  aviso('wequipo', other('Wassim Zariouh'), { title: 'Resuelta de Wassim', status: 'dismissed', created: mon - 5 * DAY });
  db.prepare("UPDATE watch_items SET decided_at = ? WHERE title = 'Resuelta de Wassim'").run(mon - 3_600_000);
  aviso('wmis', mine(), { title: 'Mío' });
  backfillScopes(db);
  assert.equal(digestFor(db, root, mon), null, 'antes de las 08:30 no');
  const a = buildDigest(db, root, { now: t(8, 31), since: t(8, 31) - DAY });
  const b = buildDigest(db, root, { now: t(8, 31), since: t(8, 31) - DAY });
  assert.deepEqual(a, b, 'determinista');
  assert.deepEqual(a.lines, [
    'Desde el 13/12: 2 cosas nuevas y 1 resuelta en el equipo.',
    'Wassim Zariouh: 1 cosa · Parada de Wassim',
    'Victor Alvarez: 2 cosas · Cierre bloqueado de Victor',
    'Atascado: «Parada de Wassim», «Cierre bloqueado de Victor».',
    'Resuelto: «Resuelta de Wassim».',
  ]);
  assert.ok(!a.lines.join(' ').includes('Mío'), 'lo mío no va en el resumen del equipo');
  const d1 = digestFor(db, root, t(8, 31));
  assert.ok(d1);
  assert.equal(digestFor(db, root, t(12)), null, 'uno al día');
  assert.equal(digestTick(db, t(13)), 0);
  // Es mío, tranquilo: cuenta pero no sube.
  const box = inbox({ hand: true }, t(9));
  const card = box.items.find((i) => i.kind === 'digest');
  assert.deepEqual([card.title, card.scope, card.severity, card.quiet, card.pop], ['Resumen del equipo', 'mine', 'info', true, false]);
  assert.equal(box.counts.waiting, 2, 'Mío + el resumen');
  // Al día siguiente sin nada nuevo en el equipo: no hay resumen.
  assert.equal(digestFor(db, root, t(9, 0, 1)), null);
  // El sábado tampoco, aunque haya algo nuevo.
  aviso('wequipo', other('Victor Alvarez'), { title: 'Nueva del sábado', created: t(7, 0, 5) });
  backfillScopes(db);
  assert.equal(digestFor(db, root, t(9, 0, 5)), null);
  // El lunes siguiente sí, a la hora elegida; el anterior queda visto.
  saveAvisoSettings(db, root, { digest_time: '10:00' });
  assert.equal(digestFor(db, root, t(9, 30, 7)), null);
  const d2 = digestFor(db, root, t(10, 5, 7));
  assert.ok(d2);
  assert.equal(pendingDigest(db, root).id, d2.id);
  assert.equal(db.prepare('SELECT status FROM team_digests WHERE id = ?').get(d1.id).status, 'seen');
});

/* ---------- 5. aprender del ruido ---------- */

test('tras descartar o posponer 3 cosas del equipo de la misma vigilancia en 7 días: una señal y la oferta, una vez', async () => {
  saveAvisoSettings(db, root, { level: 'all' });
  db.prepare("UPDATE watches SET interrupts = 1 WHERE id = 'wequipo'").run();
  const ids = [1, 2, 3, 4].map((k) => aviso('wequipo', other('Victor Alvarez'), { title: `Ruido ${k}` }));
  backfillScopes(db);
  dismissItem(db, ids[0], root);
  snoozeItem(db, ids[1], root, Date.now() + DAY);
  assert.equal(noiseOffer(db, root), null, 'con 2, nada');
  dismissItem(db, ids[2], root);
  const sig = db.prepare("SELECT * FROM user_signals WHERE domain = 'avisos' AND kind = 'team_noise'").all();
  assert.equal(sig.length, 1);
  assert.equal(sig[0].ref, 'wequipo');
  dismissItem(db, ids[3], root);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_signals WHERE kind = 'team_noise'").get().n, 1, 'una por semana y vigilancia');
  const offer = (await rootHttp.call('GET', '/api/inbox')).data.offer;
  assert.deepEqual([offer.watch_id, offer.watch_name], ['wequipo', 'Tickets de mi equipo']);
  // Con «Solo lo mío» no se ofrece (ya no interrumpe).
  saveAvisoSettings(db, root, { level: 'mine' });
  assert.equal(noiseOffer(db, root), null);
  saveAvisoSettings(db, root, { level: 'all' });
  const r = await rootHttp.call('POST', '/api/avisos/offer/wequipo', { accept: true });
  assert.equal(r.status, 200);
  assert.equal(db.prepare("SELECT interrupts FROM watches WHERE id = 'wequipo'").get().interrupts, 0);
  assert.equal(noiseOffer(db, root), null, 'una sola vez');
  // Lo mío descartado no cuenta como ruido del equipo.
  const m = aviso('wmis', mine());
  dismissItem(db, m, root);
  assert.equal(JSON.parse(db.prepare("SELECT data FROM user_signals WHERE ref = ? AND kind = 'dismiss'").get(m).data).scope, 'mine');
});

/* ---------- 6. cada uno lo suyo ---------- */

test('nadie ve ni toca lo de otra persona: ni su equipo, ni su resumen, ni sus ajustes', async () => {
  const v = aviso('wequipo', other('Victor Alvarez'), { title: 'Secreto de root' });
  backfillScopes(db);
  const d = db.prepare("INSERT INTO team_digests (id, user_id, day, lines, people, created_at) VALUES ('dg1', ?, '2026-12-14', '[\"x\"]', '[]', 1)").run(root.id);
  assert.ok(d);
  const ana = (await anaHttp.call('GET', '/api/inbox')).data;
  assert.equal(ana.team.total, 0);
  assert.ok(!allOf(ana).some((i) => i.id === v));
  assert.ok(!ana.items.some((i) => i.kind === 'digest'));
  assert.equal((await anaHttp.call('GET', '/api/avisos/team')).data.team.total, 0);
  assert.equal((await anaHttp.call('GET', `/api/watch/items/${v}`)).status, 404);
  assert.equal((await anaHttp.call('POST', '/api/avisos/digest/dg1/seen', {})).status, 404);
  assert.equal((await anaHttp.call('POST', '/api/avisos/offer/wequipo', { accept: true })).status, 404);
  assert.equal(db.prepare("SELECT interrupts FROM watches WHERE id = 'wequipo'").get().interrupts, null);
  // Los ajustes son de cada uno.
  assert.equal((await anaHttp.call('PUT', '/api/avisos/settings', { level: 'all' })).status, 200);
  assert.equal((await rootHttp.call('GET', '/api/avisos/settings')).data.settings.level, 'mine');
  assert.equal((await anaHttp.call('GET', '/api/avisos/settings')).data.settings.level, 'all');
  assert.equal((await anaHttp.call('PUT', '/api/avisos/settings', { level: 'x' })).status, 400);
  // Y root sí lo ve, con la tarjeta de su resumen.
  const mineBox = (await rootHttp.call('GET', '/api/avisos/team')).data;
  assert.equal(mineBox.team.total, 1);
  assert.equal(mineBox.digest.id, 'dg1');
  assert.equal((await rootHttp.call('POST', '/api/avisos/digest/dg1/seen', {})).status, 200);
});
