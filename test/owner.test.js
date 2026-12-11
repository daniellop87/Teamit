// De quién es cada aviso: la persona distingue lo suyo («Tuya») de lo asignado a otra persona («De Andrés Fierro»).
// El modelo dice owner, mine y owner_kind; aquí se valida que nunca se marque nada que no esté claro.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { MAX_BRIEF_TRIES, OWNER_MAX, backfillBriefs, buildWatchPrompt, knownSelves, ownerFields, parseItems, withSelf } from '../src/watch.js';
import { buildInbox } from '../src/inbox.js';

const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
const NOW = Date.UTC(2026, 11, 10, 10, 0);
let db, tmp;
const ana = { username: 'ana' };

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-owner-'));
  process.env.TEAMIT_WORKDIR = tmp;
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wa', 'Tickets de mi equipo', 'Revisa los tickets del equipo', 30, 1, 'ana', 1, 1)").run();
});
after(() => { delete process.env.TEAMIT_WORKDIR; rmSync(tmp, { recursive: true, force: true }); });

let seq = 0;
function addItem({ brief = {}, title = 'Aviso', summary = '', research = '', status = 'new' } = {}) {
  const id = `ow-${++seq}`;
  db.prepare("INSERT INTO watch_items (id, watch_id, source_key, severity, title, summary, research, proposal, tickets, brief, status, created_at) VALUES (?, 'wa', ?, 'normal', ?, ?, ?, '', '[]', ?, ?, ?)")
    .run(id, `k${seq}`, title, summary, research, JSON.stringify(brief), status, Date.now() - seq);
  return id;
}
const briefOf = (id) => JSON.parse(db.prepare('SELECT brief FROM watch_items WHERE id = ?').get(id).brief);

// ------------------------------------------------------------------ validación

test('owner, mine y owner_kind: lo coherente pasa, lo contradictorio no marca nada', () => {
  assert.deepEqual(ownerFields({ owner: '  Andrés   Fierro ', mine: false }), { owner: 'Andrés Fierro', mine: false, owner_kind: 'other' });
  assert.deepEqual(ownerFields({ owner: 'Daniel López', mine: true }), { owner: 'Daniel López', mine: true, owner_kind: 'user' });
  assert.deepEqual(ownerFields({ owner: 'Daniel López', owner_kind: 'user' }), { owner: 'Daniel López', mine: true, owner_kind: 'user' }, 'owner_kind solo también vale');
  assert.deepEqual(ownerFields({ owner_kind: 'other' }), { mine: false, owner_kind: 'other' }, 'de otra persona aunque no se sepa su nombre');
  assert.deepEqual(ownerFields({ owner_kind: 'none' }), { owner_kind: 'none' });
  assert.deepEqual(ownerFields({ owner: 'Sin asignar' }), { owner_kind: 'none' }, '«sin asignar» no es un nombre');
  assert.deepEqual(ownerFields({ owner: 'Andrés Fierro' }), { owner: 'Andrés Fierro' }, 'sin mine: solo el nombre, no se marca');
  assert.deepEqual(ownerFields({ mine: 'true' }), { mine: true, owner_kind: 'user' }, 'el texto «true» se entiende');
  // Contradicciones: mejor sin marca que con una equivocada.
  assert.deepEqual(ownerFields({ owner: 'Andrés', mine: true, owner_kind: 'other' }), {});
  assert.deepEqual(ownerFields({ mine: false, owner_kind: 'user' }), {});
  assert.deepEqual(ownerFields({ owner: 'Andrés', owner_kind: 'none' }), {});
  assert.deepEqual(ownerFields({ owner: 'nadie', mine: true }), {});
  // Lo que no es un dato no se guarda.
  for (const raw of [null, 'x', {}, { mine: 'sí' }, { mine: 1 }, { owner_kind: 'boss' }, { owner: '' }, { owner: { n: 1 } }, { owner: 'desconocido' }]) {
    assert.deepEqual(ownerFields(raw), {}, JSON.stringify(raw));
  }
  assert.deepEqual(ownerFields({ owner: 'yo', mine: true }), { mine: true, owner_kind: 'user' }, '«yo» no es un nombre, pero el «es tuya» vale');
  const long = ownerFields({ owner: 'Nombre '.repeat(30), mine: false });
  assert.ok(long.owner.length <= OWNER_MAX && long.owner.endsWith('…'), long.owner);
});

test('la revisión guarda de quién es cada aviso; sin esos campos, el resumen queda como antes', () => {
  const items = parseItems(db, block('avisos', [
    { source_key: 't1', title: 'Impresora de DAKS', owner: 'Andrés Fierro', mine: false },
    { source_key: 't2', title: 'Copias de Lunes', owner: 'Ana Ruiz', mine: true, owner_kind: 'user' },
    { source_key: 't3', title: 'Raro', owner: 'Ana Ruiz', mine: true, owner_kind: 'none' },
    { source_key: 't4', title: 'Correo sin dueño' },
  ]));
  assert.deepEqual([items[0].brief.owner, items[0].brief.mine, items[0].brief.owner_kind], ['Andrés Fierro', false, 'other']);
  assert.deepEqual([items[1].brief.owner, items[1].brief.mine, items[1].brief.owner_kind], ['Ana Ruiz', true, 'user']);
  for (const it of items.slice(2)) {
    assert.deepEqual(Object.keys(it.brief).sort(), ['action', 'ask', 'link', 'missing', 'source', 'who'], it.title);
  }
});

test('la revisión pide de quién es, que lo compruebe con el conector y que no lo adivine', () => {
  const watch = db.prepare("SELECT * FROM watches WHERE id = 'wa'").get();
  const p = buildWatchPrompt({ db, watch });
  for (const k of ['"owner"', '"mine"', '"owner_kind"', 'quien_soy', 'No lo adivines', 'user|other|none']) assert.ok(p.includes(k), `falta ${k}`);
  assert.doesNotMatch(p, /Por revisiones anteriores/, 'sin nombres conocidos todavía');
});

test('cómo aparece la persona se aprende de sus avisos marcados como suyos', () => {
  addItem({ title: 'Mío 1', brief: { owner: 'Ana Ruiz', mine: true, owner_kind: 'user' } });
  addItem({ title: 'Mío 2', brief: { owner: 'ana  ruiz', mine: true, owner_kind: 'user' } });
  addItem({ title: 'Ajeno', brief: { owner: 'Andrés Fierro', mine: false, owner_kind: 'other' } });
  assert.deepEqual(knownSelves(db, 'ana'), ['Ana Ruiz'], 'un nombre por persona (el más reciente), sin repetir por mayúsculas o espacios');
  assert.deepEqual(knownSelves(db, 'otro'), []);
  const selves = ['Ana Ruiz'];
  assert.deepEqual(withSelf({ owner: 'ANA RUÍZ' }, selves), { owner: 'ANA RUÍZ', mine: true, owner_kind: 'user' });
  assert.deepEqual(withSelf({ owner: 'Ana' }, selves), { owner: 'Ana' }, 'parecido no basta: solo el mismo nombre');
  assert.deepEqual(withSelf({ owner: 'Ana Ruiz', mine: false, owner_kind: 'other' }, selves), { owner: 'Ana Ruiz', mine: false, owner_kind: 'other' }, 'lo que dijo el modelo manda');
  const p = buildWatchPrompt({ db, watch: db.prepare("SELECT * FROM watches WHERE id = 'wa'").get() });
  assert.match(p, /Por revisiones anteriores, la persona aparece en sus sistemas como: «Ana Ruiz»\./);
});

test('el resumen de los avisos antiguos completa de quién es, sin pisar lo que ya tenían y sin volver a preguntar', async () => {
  db.prepare("UPDATE watch_items SET status = 'dismissed'").run(); // empezar limpio
  const glanced = addItem({ title: 'Impresora DAKS', research: 'Asignada a Andrés Fierro desde el 2/12.', brief: { who: 'Inés · DAKS', ask: 'Revisar', action: 'Llamar', tldr: 'La impresora no imprime', source: 'gestion' } });
  const mineByName = addItem({ title: 'Copias Lunes', research: 'Técnico: Ana Ruiz.', brief: { who: 'Lunes', ask: 'Mirar', action: 'Mirar', tldr: 'Fallan las copias' } });
  const mail = addItem({ title: 'Correo de un proveedor', brief: { who: 'Proveedor', ask: 'Leer', action: 'Responder', tldr: 'Pide una reunión' } });
  const fresh = addItem({ title: 'Sin nada', summary: 'Ticket de Pedro, asignado a otro técnico.' });
  const already = addItem({ title: 'Ya marcado', brief: { tldr: 'x', owner: 'Andrés Fierro', mine: false, owner_kind: 'other' } });
  const prompts = [];
  const runtime = async (prompt) => {
    prompts.push(prompt);
    return block('resumenes', [
      { id: glanced, tldr: 'No debe pisar la frase', owner: 'Andrés Fierro', mine: false },
      { id: mineByName, owner: 'Ana Ruiz' },
      { id: mail, tldr: 'Tampoco esta' },
      { id: fresh, who: 'Pedro', ask: 'Atender el ticket', action: 'Reasignar', tldr: 'Ticket de Pedro', owner_kind: 'other', mine: true },
      { id: already, owner: 'Otra', mine: true },
    ]);
  };
  const n = await backfillBriefs(db, runtime, ana, { env: {}, now: NOW });
  assert.equal(n, 4);
  const p = prompts[0];
  assert.ok(p.includes(glanced) && p.includes(mineByName) && p.includes(mail) && p.includes(fresh) && !p.includes(already), 'solo a los que les falta de quién es');
  assert.match(p, /owner/);
  assert.match(p, /nunca lo adivines/);
  assert.match(p, /aparece en sus sistemas como: «Ana Ruiz»\./, 'el modelo sabe cómo se llama la persona');

  const g = briefOf(glanced);
  assert.deepEqual([g.owner, g.mine, g.owner_kind, g.tldr], ['Andrés Fierro', false, 'other', 'La impresora no imprime']);
  const m = briefOf(mineByName);
  assert.deepEqual([m.owner, m.mine, m.owner_kind], ['Ana Ruiz', true, 'user'], 'su nombre conocido: es suya');
  const e = briefOf(mail);
  assert.equal(e.owner_kind, 'unknown', 'ya se miró: no se vuelve a preguntar');
  assert.equal(e.tldr, 'Pide una reunión');
  assert.equal('mine' in e, false);
  const f = briefOf(fresh);
  assert.equal(f.tldr, 'Ticket de Pedro');
  assert.equal(f.owner_kind, 'unknown', 'lo contradictorio no se marca');
  assert.equal('mine' in f, false);
  assert.deepEqual(briefOf(already).owner, 'Andrés Fierro');

  // Todo mirado: no se vuelve a gastar.
  assert.equal(await backfillBriefs(db, runtime, ana, { env: {}, now: NOW }), 0);
  assert.equal(prompts.length, 1);
});

test('el resumen de de quién es no insiste en bucle si el modelo no responde', async () => {
  db.prepare("UPDATE watch_items SET status = 'dismissed'").run();
  const item = addItem({ title: 'Ticket', brief: { who: 'x', ask: 'y', action: 'z', tldr: 'Frase' } });
  let calls = 0;
  for (let k = 0; k < MAX_BRIEF_TRIES + 3; k++) await backfillBriefs(db, async () => { calls += 1; return 'no sé'; }, ana, { env: {}, now: NOW });
  assert.equal(calls, MAX_BRIEF_TRIES);
  assert.equal('owner_kind' in briefOf(item), false, 'sin respuesta no se da por mirado');
});

test('la bandeja trae de quién es cada aviso, y nada cuando no se sabe', () => {
  db.prepare("UPDATE watch_items SET status = 'dismissed'").run();
  const other = addItem({ title: 'De Andrés', brief: { ask: 'a', owner: 'Andrés Fierro', mine: false, owner_kind: 'other' } });
  const mine = addItem({ title: 'Mía', brief: { ask: 'a', owner: 'Ana Ruiz', mine: true, owner_kind: 'user' } });
  const looked = addItem({ title: 'Mirado', brief: { ask: 'a', owner_kind: 'unknown' } });
  const plain = addItem({ title: 'Sin dato', brief: { ask: 'a' } });
  const access = { admin: true, sql: () => ({ clause: '1 = 1', args: [] }), isManager: () => true, can: () => true };
  const { items, team } = buildInbox(db, ana, access);
  // Lo de otra persona va aparte («Del equipo»), con su persona; lo demás, en lo tuyo.
  const all = [...items, ...team.people.flatMap((p) => p.items)];
  const by = (id) => all.find((i) => i.id === id);
  assert.equal(items.some((i) => i.id === other), false);
  assert.equal(by(other).scope, 'team');
  assert.equal(by(other).belongs_to, 'Andrés Fierro');
  assert.deepEqual([by(other).owner, by(other).mine, by(other).owner_kind], ['Andrés Fierro', false, 'other']);
  assert.deepEqual([by(mine).owner, by(mine).mine, by(mine).owner_kind], ['Ana Ruiz', true, 'user']);
  for (const id of [looked, plain]) for (const k of ['owner', 'mine', 'owner_kind']) assert.equal(k in by(id), false, `${id} no trae ${k}`);
});

// ------------------------------------------------------------------ pantalla (desktop/ui/inbox.js, sin abrirla)

const ui = (() => {
  const ctx = vm.createContext({ window: {}, document: {}, setTimeout, console });
  vm.runInContext(readFileSync(new URL('../desktop/ui/inbox.js', import.meta.url), 'utf8'), ctx, { filename: 'inbox.js' });
  const I = ctx.window.Inbox;
  return { glance: (...a) => JSON.parse(JSON.stringify(I.glance(...a))), owner: (...a) => JSON.parse(JSON.stringify(I.owner(...a) ?? null)) };
})();
const base = { kind: 'notice', title: 'Impresora', from: 'Inés · DAKS', source: 'gestion', tldr: 'No imprime', facts: [{ label: 'Abierto', value: '2/12', kind: 'age' }, { label: 'Equipos', value: '3', kind: 'count' }, { label: 'Planta', value: '2ª', kind: 'status' }] };

test('pantalla: «De Andrés Fierro» o «Tuya» va el primero; sin dato, ninguna marca', () => {
  const o = ui.glance({ ...base, owner: 'Andrés Fierro', mine: false });
  const { tip, ...chip } = o.chips[0];
  assert.deepEqual(chip, { kind: 'owner', icon: 'person', label: 'De', value: 'Andrés Fierro', tone: 'other' });
  assert.equal(tip, 'Asignada a Andrés Fierro: no es tuya');
  assert.equal(o.chips.length, 4, 'cabe en la fila: deja sitio quitando un dato');
  assert.equal(o.owner.mine, false);
  const m = ui.glance({ ...base, owner: 'Ana Ruiz', mine: true });
  assert.deepEqual([m.chips[0].value, m.chips[0].tone], ['Tuya', 'mine']);
  assert.match(m.chips[0].tip, /Asignada a ti \(Ana Ruiz\)/);
  assert.deepEqual(ui.owner({ mine: false }), { mine: false, name: '', label: 'De otra persona', tip: 'Asignada a otra persona: no es tuya' });
  for (const it of [{ ...base }, { ...base, owner: 'Andrés Fierro' }, { ...base, owner_kind: 'none' }, { ...base, mine: 'false' }]) {
    const g = ui.glance(it);
    assert.equal(g.owner, null, JSON.stringify(it));
    assert.ok(!g.chips.some((c) => c.kind === 'owner'));
  }
});
