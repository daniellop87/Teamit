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

test('laboratorio: la pantalla llama a rutas que el servidor atiende', () => {
  const server = readFileSync(join(import.meta.dirname, '..', 'src', 'api_lab.js'), 'utf8');
  const subs = [...new Set([...html.matchAll(/api\('lab\/proxmox\/(\w+)'/g)].map((m) => m[1]))].sort();
  assert.deepEqual(subs, ['connect', 'discover', 'probe', 'script']);
  for (const s of subs) assert.match(server, new RegExp(`sub === '${s}'`), `el servidor no atiende lab/proxmox/${s}`);
  for (const s of ['test', 'hypotheses']) {
    assert.ok(html.includes(`/lab/${s}'`), `la pantalla no usa /lab/${s}`);
    assert.match(server, new RegExp(`sub2 === '${s}'`));
  }
});

test('el resumen de actividad no da por hecho datos que un miembro no recibe (los subagentes solo los ve un administrador)', () => {
  // Fallo real: `st.subagents.active` con `subagents: null` dejaba un error en pantalla a cada usuario no administrador.
  const uses = [...html.matchAll(/st\.subagents\.active/g)].length;
  const guarded = [...html.matchAll(/st\.subagents \? [^;]*?st\.subagents\.active/g)].length;
  assert.ok(uses > 0 && uses === guarded, 'st.subagents puede ser null: hay que comprobarlo antes de leerlo');
  assert.match(readFileSync(join(import.meta.dirname, '..', 'src', 'stats.js'), 'utf8'), /subagents: restricted \? null/);
});
