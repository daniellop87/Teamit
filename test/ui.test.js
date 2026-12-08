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

test('conectores en masa, uso del plan y modelo por agente: la pantalla llama a rutas que el servidor atiende', () => {
  const mcp = readFileSync(join(import.meta.dirname, '..', 'src', 'api_mcp.js'), 'utf8');
  assert.ok(html.includes("api('mcp/bulk'"), 'la barra de conectores usa mcp/bulk');
  assert.match(mcp, /id === 'bulk'/);
  assert.ok(html.includes("api('mcp/' + c.id + '/tools', { method: 'PUT'"), 'cada conector puede clasificar todas sus herramientas');
  assert.match(mcp, /sub === 'tools' && !subId && req\.method === 'PUT'/);
  // La regla para proponer «consulta» es la misma en la pantalla (lo que se enseña al confirmar) y en el servidor (lo que se aplica).
  const registry = readFileSync(join(import.meta.dirname, '..', 'src', 'mcp', 'registry.js'), 'utf8');
  const verbs = (text, name) => new RegExp(name + ' = /\\(\\^\\|\\[_-\\]\\)\\(([^)]+)\\)').exec(text)?.[1];
  assert.ok(verbs(html, 'LOOKS_READ') && verbs(html, 'LOOKS_READ') === verbs(registry, 'READ_VERB'), 'los verbos de consulta no coinciden');
  assert.ok(verbs(html, 'LOOKS_WRITE') && verbs(html, 'LOOKS_WRITE') === verbs(registry, 'WRITE_VERB'), 'los verbos de cambio no coinciden');
  // El uso del plan llega con las estadísticas y con los ajustes; el modelo se elige de una lista.
  assert.match(readFileSync(join(import.meta.dirname, '..', 'src', 'api_learning.js'), 'utf8'), /billing: billingView\(env\)/);
  assert.match(readFileSync(join(import.meta.dirname, '..', 'src', 'api_system.js'), 'utf8'), /billingView\(env\)/);
  assert.ok(html.includes("name: 'model_choice'") && html.includes('st.billing && st.billing.mode'));
});

test('los patrones de los formularios son válidos para el navegador (Chrome y Edge los compilan con el modificador v)', () => {
  const patterns = [...html.matchAll(/\spattern="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(patterns.length >= 2);
  // Un patrón inválido no da error visible: el navegador lo ignora y deja pasar cualquier cosa.
  for (const p of patterns) assert.doesNotThrow(() => new RegExp(`^(?:${p})$`, 'v'), `pattern="${p}"`);
  const user = patterns.find((p) => p.includes('A-Za-z0-9'));
  assert.ok(new RegExp(`^(?:${user})$`, 'v').test('admin') && !new RegExp(`^(?:${user})$`, 'v').test('a b'));
});
