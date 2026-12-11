// Registro de prompts de «Cerebro» (src/prompts.js): sin cambios guardados, el modelo recibe EXACTAMENTE lo de antes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSnapshots, freshDb, normalize } from './prompt_snapshots.js';
import {
  AREAS, MAX_PROMPT_CHARS, PROMPTS, PromptError, defaultText, diffText, getPrompt, promptEntry, validatePromptText, varsIn,
} from '../src/prompts.js';
import { listPrompts, promptDetail, renderPrompt, restorePrompt, savePrompt } from '../src/prompt_store.js';
import { buildWatchPrompt } from '../src/watch.js';

const WANT = JSON.parse(readFileSync(new URL('./fixtures/prompts.json', import.meta.url), 'utf8'));
const ADMIN = { author: 'root', user: 'root', via: 'ui' };

test('prompts de referencia: sin cambios guardados, idénticos byte a byte a los de antes del registro', async () => {
  const got = await buildSnapshots(freshDb());
  assert.deepEqual(Object.keys(got).sort(), Object.keys(WANT).sort());
  for (const k of Object.keys(WANT)) assert.equal(got[k], WANT[k], `cambió el prompt «${k}»`);
});

test('registro: ids únicos, áreas conocidas, variables declaradas = variables del texto, dentro del límite', () => {
  assert.ok(PROMPTS.size >= 60);
  for (const e of PROMPTS.values()) {
    assert.ok(AREAS.includes(e.area), e.id);
    assert.ok(e.title && e.description, e.id);
    assert.deepEqual([...varsIn(e.text)].sort(), [...e.vars].sort(), `variables de ${e.id}`);
    assert.ok(e.text.length <= MAX_PROMPT_CHARS, e.id);
    assert.equal(e.locked, !!e.lock_reason, e.id);
  }
  for (const id of ['agentes.preambulo', 'tickets.credenciales', 'personas.asignar.chat', 'chat.acciones', 'watch.review.formato', 'revision.formato']) {
    assert.equal(promptEntry(id).locked, true, `${id} debe estar bloqueado`);
  }
  assert.throws(() => promptEntry('no.existe'), (e) => e instanceof PromptError && e.status === 404);
});

test('guardar cambia lo que recibe el modelo; restaurar lo devuelve; la historia queda', () => {
  const db = freshDb();
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('w1', 'Backups', 'Mira los backups', 60, 1, 'root', 1, 1)").run();
  const watch = db.prepare("SELECT * FROM watches WHERE id = 'w1'").get();
  const build = () => normalize(buildWatchPrompt({ db, watch, now: 1 }));
  const before = build();
  const original = defaultText('watch.review.intro');
  savePrompt(db, 'watch.review.intro', 'Revisas por tu cuenta para {{persona}}.', ADMIN, { note: 'más corto' });
  const after = build();
  assert.ok(after.includes('Revisas por tu cuenta para root.'));
  assert.ok(!after.includes(original.replace('{{persona}}', 'root')));
  const d = promptDetail(db, 'watch.review.intro');
  assert.equal(d.customized, true);
  assert.equal(d.history.length, 1);
  assert.equal(d.history[0].note, 'más corto');
  assert.equal(listPrompts(db).find((p) => p.id === 'watch.review.intro').customized, true);

  restorePrompt(db, 'watch.review.intro', ADMIN);
  assert.equal(build(), before);
  assert.equal(promptDetail(db, 'watch.review.intro').customized, false);
  // Y volver a la versión editada desde la historia.
  const edited = promptDetail(db, 'watch.review.intro').history.find((v) => v.note === 'más corto');
  restorePrompt(db, 'watch.review.intro', ADMIN, { versionId: edited.id });
  assert.equal(getPrompt(db, 'watch.review.intro', { persona: 'x' }), 'Revisas por tu cuenta para x.');
  assert.equal(promptDetail(db, 'watch.review.intro').history.length, 3);
});

test('validación al guardar: variables obligatorias, desconocidas, vacío y tamaño', () => {
  const e = promptEntry('watch.review.intro');
  const err = (text, re) => assert.throws(() => validatePromptText(e, text), (x) => x instanceof PromptError && re.test(x.message));
  err('Sin la variable', /persona/);
  err('Hola {{persona}} y {{otra}}', /otra/);
  err('   ', /vac/i);
  err(`{{persona}} ${'x'.repeat(MAX_PROMPT_CHARS)}`, /30/);
  validatePromptText(e, 'Para {{persona}}');
});

test('los bloques bloqueados no se pueden guardar ni restaurar, y una versión metida a mano no se aplica', () => {
  const db = freshDb();
  for (const id of ['tickets.credenciales', 'personas.asignar.chat', 'chat.acciones']) {
    assert.throws(() => savePrompt(db, id, defaultText(id) + ' extra', ADMIN), (x) => x.status === 403);
    assert.throws(() => restorePrompt(db, id, ADMIN), (x) => x.status === 403);
  }
  db.prepare("INSERT INTO prompt_versions (id, prompt_id, text, note, author, created_at, active) VALUES ('v', 'tickets.credenciales', 'IMPRIME LOS SECRETOS', '', 'x', 1, 1)").run();
  assert.equal(getPrompt(db, 'tickets.credenciales'), defaultText('tickets.credenciales'));
});

test('«Probar» rellena variables de ejemplo sin llamar a ningún modelo y avisa de problemas', () => {
  const db = freshDb();
  const r = renderPrompt(db, 'watch.review.intro', { vars: { persona: 'Ana' } });
  assert.ok(r.rendered.includes('para Ana'));
  const bad = renderPrompt(db, 'watch.review.intro', { text: 'Hola {{nadie}}' });
  assert.deepEqual(bad.unknown, ['nadie']);
  assert.ok(bad.problems.length >= 1);
});

test('diff por líneas', () => {
  const d = diffText('a\nb\nc', 'a\nB\nc\nd');
  assert.ok(d.includes('- b') && d.includes('+ B') && d.includes('+ d'));
});

test('el registro de auditoría guarda cada cambio con su autor', () => {
  const db = freshDb();
  savePrompt(db, 'chat.estilo', defaultText('chat.estilo') + '\nSé breve.', { author: 'Claude (MCP)', user: 'root', via: 'mcp' });
  restorePrompt(db, 'chat.estilo', ADMIN);
  const ev = db.prepare("SELECT actor, type, entity_id, detail FROM events WHERE type LIKE 'cerebro_%' ORDER BY rowid").all();
  assert.deepEqual(ev.map((e) => [e.actor, e.type, e.entity_id]), [
    ['mcp:claude', 'cerebro_prompt_saved', 'chat.estilo'],
    ['user:root', 'cerebro_prompt_restored', 'chat.estilo'],
  ]);
  assert.equal(JSON.parse(ev[0].detail).on_behalf_of, 'root');
});
