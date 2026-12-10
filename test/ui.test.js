// La pantalla (desktop/ui, la misma en el escritorio y en el navegador) llama a rutas que el servidor atiende y comparte
// con él las reglas que enseña. La web antigua (public/index.html) ya no existe: ver webui.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const read = (...p) => readFileSync(join(root, ...p), 'utf8');
const view = (name) => read('desktop', 'ui', 'app', 'views', name + '.js');

test('laboratorio: la pantalla llama a rutas que el servidor atiende', () => {
  const server = read('src', 'api_lab.js');
  const ui = view('maquinas');
  const subs = [...new Set([...ui.matchAll(/lab\/proxmox\/(\w+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(subs, ['connect', 'discover', 'probe', 'script']);
  for (const s of subs) assert.match(server, new RegExp(`sub === '${s}'`), `el servidor no atiende lab/proxmox/${s}`);
  for (const s of ['test', 'hypotheses']) {
    assert.ok(ui.includes(`/lab/${s}'`), `la pantalla no usa /lab/${s}`);
    assert.match(server, new RegExp(`sub2 === '${s}'`));
  }
});

test('el resumen de actividad no da por hecho datos que un miembro no recibe (los subagentes solo los ve un administrador)', () => {
  // Fallo real: `st.subagents.active` con `subagents: null` dejaba un error en pantalla a cada usuario no administrador.
  const ui = view('actividad');
  const uses = [...ui.matchAll(/\.subagents\.active/g)].length;
  const guarded = [...ui.matchAll(/(\w+)\.subagents \? [^;]*?\1\.subagents\.active/g)].length;
  assert.ok(uses > 0 && uses === guarded, 'subagents puede ser null: hay que comprobarlo antes de leerlo');
  assert.match(read('src', 'stats.js'), /subagents: restricted \? null/);
});

test('conectores en masa, uso del plan y modelo por agente: la pantalla llama a rutas que el servidor atiende', () => {
  const mcp = read('src', 'api_mcp.js');
  const integ = view('integraciones');
  assert.ok(integ.includes("api('mcp/bulk'"), 'la barra de conectores usa mcp/bulk');
  assert.match(mcp, /id === 'bulk'/);
  assert.ok(integ.includes("api('mcp/' + c.id + '/tools', { method: 'PUT'"), 'cada conector puede clasificar todas sus herramientas');
  assert.match(mcp, /sub === 'tools' && !subId && req\.method === 'PUT'/);
  // La regla para proponer «consulta» es la misma en la pantalla (lo que se enseña al confirmar) y en el servidor (lo que se aplica).
  const registry = read('src', 'mcp', 'registry.js');
  const verbs = (text, name) => new RegExp(name + ' = /\\(\\^\\|\\[_-\\]\\)\\(([^)]+)\\)').exec(text)?.[1];
  assert.ok(verbs(integ, 'LOOKS_READ') && verbs(integ, 'LOOKS_READ') === verbs(registry, 'READ_VERB'), 'los verbos de consulta no coinciden');
  assert.ok(verbs(integ, 'LOOKS_WRITE') && verbs(integ, 'LOOKS_WRITE') === verbs(registry, 'WRITE_VERB'), 'los verbos de cambio no coinciden');
  // El uso del plan llega con las estadísticas y con los ajustes; el modelo se elige de una lista.
  assert.match(read('src', 'api_learning.js'), /billing: billingView\(env\)/);
  assert.match(read('src', 'api_system.js'), /billingView\(env\)/);
  assert.ok(view('equipo').includes("name: 'model_choice'") && view('actividad').includes('s.billing && s.billing.mode'));
});

test('los patrones de los formularios son válidos para el navegador (Chrome y Edge los compilan con el modificador v)', () => {
  const web = read('desktop', 'ui', 'web.js');
  const patterns = [...web.matchAll(/pattern: '((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\\\/g, '\\'));
  assert.ok(patterns.length >= 1);
  // Un patrón inválido no da error visible: el navegador lo ignora y deja pasar cualquier cosa.
  for (const p of patterns) assert.doesNotThrow(() => new RegExp(`^(?:${p})$`, 'v'), `pattern="${p}"`);
  const user = patterns.find((p) => p.includes('A-Za-z0-9'));
  assert.ok(new RegExp(`^(?:${user})$`, 'v').test('admin') && !new RegExp(`^(?:${user})$`, 'v').test('a b'));
});
