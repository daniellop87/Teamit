// Teamit de escritorio: comprobaciones de la aplicación sin abrirla. Que cada pantalla carga, que cubre todo lo de la web,
// y que cada comando que piden las pantallas está declarado y permitido en el programa (si no, Tauri lo rechaza en silencio).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ui = join(root, 'desktop', 'ui');
const read = (p) => readFileSync(p, 'utf8');
const appHtml = read(join(ui, 'app.html'));
const scripts = [...appHtml.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
const styles = [...appHtml.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);

test('la aplicación: cada fichero que carga existe y se puede leer', () => {
  assert.ok(scripts.length > 10);
  for (const f of [...scripts, ...styles]) assert.ok(existsSync(join(ui, f)), `falta ${f}`);
  for (const f of scripts) assert.doesNotThrow(() => new vm.Script(read(join(ui, f)), { filename: f }), `${f} tiene un error de sintaxis`);
  // Ninguna pantalla se queda sin cargar.
  for (const f of readdirSync(join(ui, 'app', 'views')).filter((x) => x.endsWith('.js'))) assert.ok(scripts.includes('app/views/' + f), `app.html no carga ${f}`);
});

test('la aplicación: tiene todas las pantallas de la web, y las de administración solo para administradores', () => {
  const views = new Map();
  const node = () => ({ append() {}, prepend() {}, replaceChildren() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, dataset: {} });
  const TM = new Proxy({ view: (name, def) => views.set(name, def), views, on() {}, state: { projects: [] } }, { get: (t, k) => (k in t ? t[k] : () => node()) });
  const ctx = vm.createContext({ TM, window: { TM }, document: { querySelector: () => node(), querySelectorAll: () => [], addEventListener() {}, createElement: node, body: node() }, localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, console, setTimeout, clearTimeout, setInterval, clearInterval, Inbox: {}, location: { hash: '' }, addEventListener() {}, Intl, Date, Math, JSON, Promise, Set, Map, Object, Array, String, Number, Boolean, Error, RegExp, encodeURIComponent, decodeURIComponent, requestAnimationFrame: () => 0, ResizeObserver: class { observe() {} }, innerWidth: 1400, innerHeight: 900 });
  for (const f of scripts.filter((s) => s.startsWith('app/views/'))) vm.runInContext(read(join(ui, f)), ctx, { filename: f });
  const want = ['hoy', 'conversacion', 'bandeja', 'tablero', 'aprobaciones', 'disenos', 'auditoria', 'maquinas', 'memoria', 'actividad', 'equipo', 'integraciones', 'proyecto', 'usuarios', 'credenciales', 'entorno'];
  for (const v of want) {
    assert.ok(views.has(v), `falta la pantalla ${v}`);
    const d = views.get(v);
    assert.equal(typeof d.render, 'function', `${v} sin render`);
    assert.ok(d.title && d.icon, `${v} sin título o icono`);
  }
  for (const v of ['usuarios', 'credenciales', 'entorno']) assert.equal(views.get(v).admin, true, `${v} debe ser solo para administradores`);

  // Cada sección de la web antigua (sus enlaces #/sección siguen en avisos, notificaciones y conversaciones) tiene su sitio en
  // la aplicación, directamente o con su alias.
  const core = read(join(ui, 'app', 'core.js'));
  const alias = Object.fromEntries([...core.match(/const ALIAS = \{([^}]+)\}/)[1].matchAll(/(\w+): '(\w+)'/g)].map((m) => [m[1], m[2]]));
  const webViews = ['actividad', 'aprobaciones', 'auditoria', 'avisos', 'credenciales', 'disenos', 'entorno', 'equipo', 'inicio', 'integraciones', 'maquinas', 'memoria', 'resumen', 'tickets', 'usuarios', 'laboratorio'];
  for (const w of webViews) assert.ok(views.has(w) || views.has(alias[w]), `la sección «${w}» de la web no está en la aplicación`);
});

test('el programa: cada comando que usan las pantallas está declarado y permitido', () => {
  const build = read(join(root, 'desktop', 'build.rs'));
  const declared = new Set([...build.matchAll(/^\s*"([a-z_]+)",/gm)].map((m) => m[1]));
  const caps = JSON.parse(read(join(root, 'desktop', 'capabilities', 'default.json')));
  const allowed = new Set(caps.permissions.filter((p) => p.startsWith('allow-')).map((p) => p.slice(6).replace(/-/g, '_')));
  assert.deepEqual([...declared].sort(), [...allowed].sort(), 'build.rs y capabilities deben coincidir');
  const main = read(join(root, 'desktop', 'src', 'main.rs'));
  const handlers = new Set(main.match(/generate_handler!\[([\s\S]*?)\]/)[1].split(',').map((s) => s.trim()).filter(Boolean));
  assert.deepEqual([...handlers].sort(), [...declared].sort(), 'cada comando declarado tiene su función');
  const used = new Set();
  for (const f of [...readdirSync(ui).filter((x) => /\.(html|js)$/.test(x)).map((x) => join(ui, x)), ...scripts.filter((s) => s.startsWith('app/')).map((s) => join(ui, s))]) {
    for (const m of read(f).matchAll(/\binv(?:oke)?\(\s*'([a-z_]+)'/g)) used.add(m[1]);
  }
  for (const c of used) assert.ok(declared.has(c), `las pantallas usan «${c}» pero el programa no lo declara`);
  for (const w of ['hud', 'panel', 'strip', 'hand', 'edge', 'ahora', 'main']) assert.ok(caps.windows.includes(w), `la ventana ${w} no tiene permisos`);
});

test('lo que se enseña sin Tauri (show_quiet) se esconde también sin Tauri: la luz roja y la tira no se quedan a la vista', () => {
  const main = read(join(root, 'desktop', 'src', 'main.rs'));
  const fn = (name) => main.slice(main.indexOf(`fn ${name}(`), main.indexOf('\n}\n', main.indexOf(`fn ${name}(`)));
  assert.match(fn('edge_tick'), /hide_quiet/, 'la luz de la barra se esconde con hide_quiet');
  const loop = main.slice(main.indexOf('let mut edge'), main.indexOf('fn edge_tick('));
  assert.match(loop, /placed\.take\(\)[^\n]*hide_quiet/, 'la tira se esconde con hide_quiet');
});

test('los avisos usan iconos vectoriales: ni emojis ni letras sueltas como símbolo', () => {
  const dir = fileURLToPath(new URL('../desktop/ui/', import.meta.url));
  const EMOJI = /[ℹ✅❌❗❓✓✔⚠\u{1F300}-\u{1FAFF}]/u;
  const files = ['inbox.js', 'panel.html', 'hud.html', 'ahora.js', 'strip.html', 'app/views/bandeja.js', 'app/views/hoy.js'];
  for (const f of files) {
    const code = readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(code, EMOJI, f);
  }
  const inbox = readFileSync(join(dir, 'inbox.js'), 'utf8');
  assert.match(inbox, /urgent: \['Urgente', 'alert'\]/);
  assert.match(inbox, /info: \['Para tu información', 'info'\]/);
});
