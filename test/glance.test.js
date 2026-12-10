// Avisos que se entienden en tres segundos: la frase (tldr), los datos clave (facts), la fecha límite (due) y la decisión
// (decide). Lo que dice el modelo se valida y se recorta; la pantalla, si no los trae, los saca del texto con cuidado.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { MAX_BRIEF_TRIES, MAX_FACTS, TLDR_MAX, backfillBriefs, buildWatchPrompt, dueDate, glanceFields, parseItems } from '../src/watch.js';
import { buildInbox } from '../src/inbox.js';

const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
const NOW = Date.UTC(2026, 11, 10, 10, 0); // 10/12/2026
let db, tmp;
const zoe = { username: 'zoe' };

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-glance-'));
  process.env.TEAMIT_WORKDIR = tmp;
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wz', 'Mis tickets', 'Revisa mis tickets abiertos', 30, 1, 'zoe', 1, 1)").run();
});
after(() => { delete process.env.TEAMIT_WORKDIR; rmSync(tmp, { recursive: true, force: true }); });

let seq = 0;
function addItem({ brief = {}, title = 'Aviso', summary = '', research = '', proposal = '', status = 'new' } = {}) {
  const id = `it-${++seq}`;
  db.prepare("INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, research, proposal, tickets, brief, status, created_at) VALUES (?, 'wz', ?, 'urgent', ?, ?, ?, ?, '[]', ?, ?, ?)")
    .run(id, `k${seq}`, title, summary, research, proposal, JSON.stringify(brief), status, Date.now() - seq);
  return id;
}
const briefOf = (id) => JSON.parse(db.prepare('SELECT brief FROM watch_items WHERE id = ?').get(id).brief);

// ------------------------------------------------------------------ servidor

test('de un vistazo: tldr, datos clave, fecha límite y decisión se validan y se recortan', () => {
  const [it] = parseItems(db, block('avisos', [{
    source_key: 't18604', title: 'Reclamación crédito SLA MS365 (12-13/11): falta evidencia antes del 12/12',
    tldr: 'Caducan las pruebas para reclamar el crédito SLA y nadie las ha guardado',
    facts: [
      { label: 'Caducan', value: '12/12', kind: 'deadline' },
      { label: 'Clientes sin datos', value: '37 de 62', kind: 'count' },
      { label: 'Parado desde', value: '30/11', kind: 'age' },
      { label: 'Importe', value: 1200, kind: 'money' },
      { label: 'Quinto', value: 'sobra', kind: 'status' },
    ],
    due: '2026-12-12', decide: '¿Lo encargo a Admin M365?',
  }]));
  assert.equal(it.brief.tldr, 'Caducan las pruebas para reclamar el crédito SLA y nadie las ha guardado');
  assert.equal(it.brief.facts.length, MAX_FACTS);
  assert.deepEqual(it.brief.facts[0], { label: 'Caducan', value: '12/12', kind: 'deadline' });
  assert.deepEqual(it.brief.facts[3], { label: 'Importe', value: '1200', kind: 'money' }, 'un número vale como texto');
  assert.equal(it.brief.due, '2026-12-12');
  assert.equal(it.brief.decide, '¿Lo encargo a Admin M365?');
  // Sin estos campos, el resumen corto queda exactamente como antes.
  const [old] = parseItems(db, block('avisos', [{ title: 't', tldr: '   ', facts: 'no', due: 5, decide: null }]));
  assert.deepEqual(Object.keys(old.brief).sort(), ['action', 'ask', 'link', 'missing', 'source', 'who']);
});

test('de un vistazo: lo raro se descarta y lo largo se corta en una palabra', () => {
  const g = glanceFields({
    tldr: 'palabra '.repeat(40),
    facts: [null, 'texto', { label: '', value: 'x' }, { label: 'Sin valor' }, { label: 'Tipo raro', value: 'v', kind: 'hackeo' }, { label: 'L'.repeat(80), value: 'V'.repeat(80), kind: 'count' }],
    decide: '¿' + 'decide '.repeat(30) + '?',
  });
  assert.ok(g.tldr.length <= TLDR_MAX && g.tldr.endsWith('…') && !g.tldr.includes('palabr…'), g.tldr);
  assert.deepEqual(g.facts.map((f) => f.kind), ['status', 'count'], 'un tipo desconocido pasa a status; sin etiqueta o sin valor, fuera');
  assert.ok(g.facts[1].label.length <= 28 && g.facts[1].value.length <= 32);
  assert.ok(g.decide.length <= 60);
  assert.deepEqual(glanceFields(null), {});
  assert.deepEqual(glanceFields({ facts: [{ label: 'a', value: { x: 1 } }] }), {}, 'un valor que no es texto ni número no vale');
});

test('la fecha límite: solo AAAA-MM-DD reales y razonables', () => {
  assert.equal(dueDate('2026-12-12', NOW), '2026-12-12');
  assert.equal(dueDate('2026-12-12T18:00:00+01:00', NOW), '2026-12-12');
  for (const bad of ['2026-02-30', '12/12/2026', 'mañana', '', '2031-01-01', '2024-01-01', '2026-12-1', '2026-12-12x', 20261212, null]) {
    assert.equal(dueDate(bad, NOW), '', String(bad));
  }
});

test('la revisión pide al modelo la frase, los datos clave, la fecha límite y la decisión', () => {
  const prompt = buildWatchPrompt({ db, watch: db.prepare("SELECT * FROM watches WHERE id = 'wz'").get() });
  for (const k of ['"tldr"', '"facts"', '"due"', '"decide"', 'deadline|count|age|money|person|status', 'AAAA-MM-DD']) assert.ok(prompt.includes(k), `falta ${k}`);
});

test('el resumen de los avisos antiguos: completa los vacíos, añade lo de un vistazo a los que ya tenían resumen y no toca el resto', async () => {
  const empty = addItem({ title: 'Copias fallan en DAKS', summary: 'Inés avisa de que la copia falla desde el 7/12.', research: 'El NAS-02 está al 97 %.' });
  const old = addItem({ title: 'SLA MS365', summary: 'Ticket abierto el 27/11.', brief: { who: 'Marta · Bandit', ask: 'Decidir quién recopila la evidencia', action: 'Encargarlo a Admin M365', source: 'gestion', link: '', missing: [] } });
  const done = addItem({ title: 'Ya resumido', brief: { who: 'x', ask: 'y', action: 'z', tldr: 'Ya tiene su frase', owner_kind: 'none' } });
  const decided = addItem({ title: 'Decidido', status: 'dismissed' });
  const prompts = [];
  const runtime = async (prompt) => {
    prompts.push(prompt);
    return block('resumenes', [
      { id: empty, who: 'Inés Fernández · DAKS', ask: 'Liberar espacio en la copia', action: 'Ampliar el NAS', source: 'correo', tldr: 'Las copias de DAKS fallan por falta de espacio', facts: [{ label: 'Ocupado', value: '97 %', kind: 'status' }], due: 'pronto', decide: '¿Amplío el NAS?' },
      { id: old, who: 'Otro', ask: 'No debe pisar lo que había', tldr: 'Caducan las pruebas del crédito SLA', facts: [{ label: 'Caducan', value: '12/12', kind: 'deadline' }], due: '2026-12-12', decide: '¿Lo encargo a Admin M365?' },
      { id: done, tldr: 'No debe cambiar' },
      { id: 'no-existe', tldr: 'inventado' },
    ]);
  };
  const n = await backfillBriefs(db, runtime, zoe, { env: {}, now: NOW });
  assert.equal(n, 2);
  assert.equal(prompts.length, 1);
  const p = prompts[0];
  assert.ok(p.includes(empty) && p.includes(old) && !p.includes(done) && !p.includes(decided), 'solo los pendientes a los que les falta algo');
  assert.match(p, /El NAS-02 está al 97/, 'también ve lo comprobado, que es donde suelen estar las cifras');
  assert.match(p, /Hoy es 2026-12-10/);
  for (const k of ['tldr', 'facts', 'due', 'decide']) assert.ok(p.includes(k), `el prompt pide ${k}`);

  const e = briefOf(empty);
  assert.equal(e.who, 'Inés Fernández · DAKS');
  assert.equal(e.source, 'outlook');
  assert.equal(e.tldr, 'Las copias de DAKS fallan por falta de espacio');
  assert.deepEqual(e.facts, [{ label: 'Ocupado', value: '97 %', kind: 'status' }]);
  assert.equal(e.due, undefined, 'una fecha que no es fecha no se guarda');
  assert.equal(e.decide, '¿Amplío el NAS?');

  const o = briefOf(old);
  assert.equal(o.ask, 'Decidir quién recopila la evidencia', 'lo que ya tenía se queda');
  assert.equal(o.who, 'Marta · Bandit');
  assert.equal(o.tldr, 'Caducan las pruebas del crédito SLA');
  assert.equal(o.due, '2026-12-12');
  assert.equal(briefOf(done).tldr, 'Ya tiene su frase');

  // Lo que ya está completo no se vuelve a pedir.
  assert.equal(await backfillBriefs(db, runtime, zoe, { env: {}, now: NOW }), 0);
  assert.equal(prompts.length, 1);
  // El gasto queda anotado como una ejecución terminada (la tabla no admite otros estados).
  const runs = db.prepare("SELECT status FROM watch_runs WHERE watch_id = 'wz'").all().map((r) => r.status);
  assert.deepEqual(runs, ['ok']);
});

test('el resumen de los avisos antiguos no insiste en bucle si el modelo no responde bien', async () => {
  const stubborn = addItem({ title: 'Sin respuesta útil', summary: 'Algo pasa.' });
  let calls = 0;
  const runtime = async () => { calls += 1; return 'no sé'; };
  for (let k = 0; k < MAX_BRIEF_TRIES + 3; k++) await backfillBriefs(db, runtime, zoe, { env: {}, now: NOW });
  assert.equal(calls, MAX_BRIEF_TRIES);
  assert.deepEqual(briefOf(stubborn), {});
  // Si la llamada falla, la ejecución queda como fallida.
  const broken = addItem({ title: 'Falla la llamada' });
  await backfillBriefs(db, async () => { throw new Error('sin red'); }, zoe, { env: {}, now: NOW });
  assert.deepEqual(briefOf(broken), {});
  assert.ok(db.prepare("SELECT 1 AS x FROM watch_runs WHERE status = 'failed' AND error = 'sin red'").get());
});

test('la bandeja unificada trae lo de un vistazo de cada aviso', () => {
  const id = addItem({ title: 'Con datos', research: 'Comprobado: 4 cuentas', brief: { who: 'Marta', ask: 'Decidir', action: 'Encargar', tldr: 'Frase', facts: [{ label: 'Caducan', value: '12/12', kind: 'deadline' }], due: '2026-12-12', decide: '¿Lo encargo?' } });
  const plain = addItem({ title: 'Sin datos', brief: { who: 'Ana', ask: 'Mirar', action: 'Mirar' } });
  const access = { admin: true, sql: () => ({ clause: '1 = 1', args: [] }), isManager: () => true, can: () => true };
  const { items } = buildInbox(db, zoe, access);
  const a = items.find((i) => i.id === id);
  assert.equal(a.tldr, 'Frase');
  assert.deepEqual(a.facts, [{ label: 'Caducan', value: '12/12', kind: 'deadline' }]);
  assert.equal(a.due, '2026-12-12');
  assert.equal(a.decide, '¿Lo encargo?');
  assert.equal(a.research, 'Comprobado: 4 cuentas');
  const b = items.find((i) => i.id === plain);
  assert.deepEqual([b.tldr, b.facts, b.due, b.decide], ['', [], '', '']);
});

// ------------------------------------------------------------------ pantalla (desktop/ui/inbox.js, sin abrirla)

const ui = (() => {
  const ctx = vm.createContext({ window: {}, document: {}, setTimeout, console });
  vm.runInContext(readFileSync(new URL('../desktop/ui/inbox.js', import.meta.url), 'utf8'), ctx, { filename: 'inbox.js' });
  const I = ctx.window.Inbox;
  // Lo que sale del contexto aislado se pasa a objetos de aquí (si no, deepEqual no los da por iguales).
  return { ...I, glance: (...a) => JSON.parse(JSON.stringify(I.glance(...a))), countdown: (...a) => ({ ...I.countdown(...a) }) };
})();
const now = new Date(2026, 11, 10, 11, 0).getTime(); // 10/12/2026, hora local
const SLA = {
  kind: 'notice', severity: 'urgent', from: 'Marta Ruiz · Bandit', source: 'gestion',
  title: 'Reclamación crédito SLA MS365 (12-13/11): falta evidencia antes del 12/12',
  ask: 'Decidir quién recopila la evidencia para reclamar el crédito SLA',
  body: 'Ticket abierto el 27/11 para reclamar el crédito por la caída del 12-13/11. Último movimiento el 30/11. Las capturas de Service Health caducan el 12/12.',
  research: 'En la CMDB, 37 de 62 clientes no tienen la integración M365.',
  proposal: 'Encargar a Admin M365 que exporte las capturas y prepare la reclamación.',
};
const chipText = (g) => g.chips.map((c) => [c.label, c.value].filter(Boolean).join(' '));

test('pantalla: sin datos del servidor, saca del texto la cuenta atrás, el parón y las cifras', () => {
  const g = ui.glance(SLA, now);
  assert.equal(g.tldr, SLA.ask);
  assert.equal(g.decide, 'Encargar a Admin M365 que exporte las capturas y prepare la reclamación');
  assert.deepEqual(chipText(g), ['Límite 12/12 quedan 2 días', 'Sin avance desde 30/11', '37 de 62 clientes', 'Marta Ruiz · Bandit']);
  assert.equal(g.chips[0].tone, 'warn', 'tres días o menos: en ámbar');
  assert.equal(g.chips.length, 4);
  const d = (t) => (t == null ? null : new Date(t).getDate() + '/' + (new Date(t).getMonth() + 1));
  assert.deepEqual([d(g.dates.opened), d(g.dates.last), d(g.dates.due)], ['27/11', '30/11', '12/12']);
});

test('pantalla: con datos del servidor, manda lo del servidor', () => {
  const g = ui.glance({ ...SLA, tldr: 'Caducan las pruebas del crédito SLA', decide: '¿Lo encargo a Admin M365?', due: '2026-12-12',
    facts: [{ label: 'Caducan', value: '12/12', kind: 'deadline' }, { label: 'Clientes sin datos', value: '37 de 62', kind: 'count' }, { label: 'Parado desde', value: '30/11', kind: 'age' }] }, now);
  assert.equal(g.tldr, 'Caducan las pruebas del crédito SLA');
  assert.equal(g.decide, '¿Lo encargo a Admin M365?');
  assert.deepEqual(chipText(g), ['Caducan 12/12 quedan 2 días', 'Parado desde 30/11', 'Clientes sin datos 37 de 62', 'Marta Ruiz · Bandit']);
  assert.equal(g.facts.filter((f) => f.kind === 'deadline').length, 1, 'la fecha límite no se repite');
});

test('pantalla: prudente, mejor ningún dato que uno equivocado', () => {
  const g = ui.glance({ kind: 'notice', title: 'Servicio 24/7 caído', body: 'Contrato 24/7 al 3/4 de capacidad desde la caída del 12-13/11. Versión 1.2/3. Hay más de 30 tickets y de 62 clientes.', ask: '' }, now);
  assert.deepEqual(g.chips, [], 'sin palabra que diga qué es, una fecha no se usa; «de 62», «más de 30» son totales');
  assert.equal(ui.glance({ kind: 'notice', title: 't', body: 'Vence el 31/02.' }, now).chips.length, 0, 'una fecha que no existe no vale');
  // Las preguntas no se interpretan: el texto es la pregunta.
  assert.deepEqual(ui.glance({ kind: 'question', title: '¿Reinicio antes del 12/12?', context: 'Parches' }, now).chips, []);
});

test('pantalla: cuenta atrás y antigüedad en palabras', () => {
  const at = (dd, mm, yy = 2026) => new Date(yy, mm - 1, dd, 9).getTime();
  assert.deepEqual([ui.countdown(at(10, 12), now).text, ui.countdown(at(11, 12), now).text, ui.countdown(at(13, 12), now).text, ui.countdown(at(20, 12), now).text, ui.countdown(at(7, 12), now).text],
    ['hoy', 'mañana', 'quedan 3 días', 'quedan 10 días', 'venció hace 3 días']);
  assert.deepEqual([ui.countdown(at(11, 12), now).tone, ui.countdown(at(13, 12), now).tone, ui.countdown(at(20, 12), now).tone], ['bad', 'warn', '']);
  assert.deepEqual([ui.agoDays(at(10, 12), now), ui.agoDays(at(9, 12), now), ui.agoDays(at(30, 11), now)], ['hoy', 'ayer', 'hace 10 días']);
  // Sin año, la fecha más cercana a hoy: en enero, «30/12» es del año anterior.
  assert.equal(new Date(ui.parseDate('30/12', new Date(2027, 0, 5).getTime())).getFullYear(), 2026);
  assert.equal(new Date(ui.parseDate('31/12/2026', now)).getDate(), 31);
  assert.equal(new Date(ui.parseDate('12 de diciembre', now)).getMonth(), 11);
});

test('pantalla: cada tipo trae su frase y su decisión aunque no las diga', () => {
  const ap = ui.glance({ kind: 'approval', title: 'Bloquear autenticación heredada', ask: 'Pide permiso para actuar', body: 'Voy a crear una directiva para los 230 usuarios del tenant. Primero en modo informe.' }, now);
  assert.equal(ap.tldr, 'Voy a crear una directiva para los 230 usuarios del tenant');
  assert.equal(ap.decide, '¿Le das permiso para actuar?');
  assert.deepEqual(chipText(ap), ['230 usuarios']);
  const rv = ui.glance({ kind: 'review', title: 'Renovar certificado', ask: 'Ha terminado: ¿lo das por bueno?' }, now);
  assert.equal(rv.decide, '¿Lo das por bueno?');
  const pr = ui.glance({ kind: 'proposal', title: 'Plan', ask: 'Te lo propuso en una conversación', body: '· Uno\n· Dos\n· Tres' }, now);
  assert.deepEqual(chipText(pr), ['3 tareas']);
  assert.ok(ui.glance({ ...SLA, title: SLA.ask }, now).tldr.startsWith('Ticket abierto'), 'si la frase repite el título, se usa el texto');
});
