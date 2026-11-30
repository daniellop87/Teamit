import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { join } from 'node:path';

const html = readFileSync(join(import.meta.dirname, '..', 'public', 'index.html'), 'utf8');

test('el JavaScript del panel compila (un error de sintaxis dejaria el panel en blanco)', () => {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length >= 1);
  for (const code of scripts) assert.doesNotThrow(() => new Script(code, { filename: 'public/index.html' }));
});

test('el panel no usa innerHTML con datos (todo el contenido se inserta como texto)', () => {
  assert.ok(!/\.innerHTML\s*=/.test(html), 'innerHTML = abriria la puerta a inyeccion de HTML desde tickets, memoria o hallazgos');
  assert.ok(!/insertAdjacentHTML|document\.write\(/.test(html));
});

test('los elementos que el codigo busca por id existen en el HTML', () => {
  const used = new Set([...html.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]));
  const defined = new Set([...html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]));
  const missing = [...used].filter((id) => !defined.has(id));
  assert.deepEqual(missing, []);
});
