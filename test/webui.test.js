// La pantalla de Teamit en el navegador es la aplicación de escritorio (desktop/ui) servida por el servidor: sin la web
// antigua, con su entrada propia y sin que el navegador vea nunca el código local del escritorio.
process.env.TEAMIT_REQUIRE_AUDIT = '0';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { webFile, UI_DIR } from '../src/webui.js';

const ROOT = join(import.meta.dirname, '..');
const LOCAL = 'codigo-local-del-escritorio-0123456789';
const PASS = 'contrasena-larga-1';
let server, base;

before(async () => {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  await createUser(db, { username: 'ana', password: PASS, role: 'admin' });
  server = createApp({ db, runtime: mockRuntime, app: { localToken: LOCAL } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('«/» sirve la aplicación nueva (la de escritorio), con sus cabeceras de seguridad', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  const html = await r.text();
  assert.equal(html, readFileSync(join(UI_DIR, 'app.html'), 'utf8'));
  assert.match(html, /<script src="web\.js"><\/script>[\s\S]*<script src="app\/core\.js">/, 'el puente del navegador carga antes que la aplicación');
  assert.doesNotMatch(html, /Más herramientas|class="sidenav"|id="navMore"/, 'nada de la web antigua');
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('access-control-allow-origin'), null, 'sin CORS: solo el mismo origen');
  // Las direcciones de la web antigua llevan a la misma aplicación (el #/sección lo resuelve ella).
  for (const p of ['/index.html', '/app.html']) assert.equal(await (await fetch(base + p)).text(), html, p);
  assert.equal(existsSync(join(ROOT, 'public', 'index.html')), false, 'la web antigua ya no existe');
});

test('cada fichero que carga la aplicación se sirve con su tipo', async () => {
  const html = readFileSync(join(UI_DIR, 'app.html'), 'utf8');
  const files = [...html.matchAll(/(?:src|href)="([^"#:]+\.(?:js|css))"/g)].map((m) => m[1]);
  assert.ok(files.length > 20);
  for (const f of files) {
    const r = await fetch(`${base}/${f}`);
    assert.equal(r.status, 200, f);
    assert.equal(r.headers.get('content-type'), f.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', f);
    assert.equal(r.headers.get('cache-control'), 'no-cache', f);
  }
  for (const [p, type] of [['/favicon.ico', 'image/x-icon'], ['/icon.svg', 'image/svg+xml'], ['/manifest.webmanifest', 'application/manifest+json']]) {
    const r = await fetch(base + p);
    assert.deepEqual([r.status, r.headers.get('content-type')], [200, type], p);
  }
});

test('solo se sirve la aplicación: ni las ventanas del escritorio ni nada fuera de su carpeta', async () => {
  for (const p of ['/hud.html', '/hand.html', '/panel.html', '/strip.html', '/edge.html', '/..%2fpackage.json', '/..%2f..%2fsrc%2fserver.js',
    '/app/..%2f..%2f..%2fsrc%2fserver.js', '/app%5c..%5c..%5c..%5csrc%5cserver.js', '/%2e%2e/%2e%2e/package.json', '/tablero', '/web.js%00.css']) {
    assert.notEqual((await fetch(base + p)).status, 200, p);
  }
  assert.equal(webFile('/app/../../src/server.js'), null);
  assert.equal(webFile('/..\\..\\src\\server.js'), null);
  assert.equal(webFile('/%E0%A4%A'), null, 'una dirección mal codificada no rompe nada');
  assert.equal(webFile('/app/core.js'), join(UI_DIR, 'app', 'core.js'));
});

test('sin sesión: la pantalla sabe que no hay sesión sin un 401, y la API sigue cerrada', async () => {
  const s = await fetch(base + '/api/auth/session');
  assert.equal(s.status, 200);
  assert.deepEqual(await s.json(), { user: null });
  assert.equal((await fetch(base + '/api/auth/me')).status, 401);
  assert.equal((await fetch(base + '/api/tickets')).status, 401);
  // Con sesión, lo dice.
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ username: 'ana', password: PASS }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await fetch(base + '/api/auth/session', { headers: { cookie } })).json()).user.username, 'ana');
});

test('el código local del escritorio no llega nunca al navegador', async () => {
  const html = await (await fetch(base + '/')).text();
  const files = [...html.matchAll(/(?:src|href)="([^"#:]+\.(?:js|css))"/g)].map((m) => m[1]);
  for (const p of ['/', ...files.map((f) => '/' + f), '/api/health', '/api/auth/session', '/api/setup']) {
    const r = await fetch(base + p);
    const body = await r.text();
    assert.ok(!body.includes(LOCAL), `${p} deja ver el código local`);
    for (const [k, v] of r.headers) assert.ok(!v.includes(LOCAL), `${p}: la cabecera ${k} deja ver el código local`);
  }
  // Ni la pantalla del navegador manda la cabecera del escritorio.
  const web = readFileSync(join(UI_DIR, 'web.js'), 'utf8');
  assert.doesNotMatch(web, /x-teamit-desktop/i);
  assert.match(web, /credentials: 'same-origin'/);
  // Y una página web no puede usar el código aunque lo supiera (manda Origin).
  assert.equal((await fetch(base + '/api/auth/me', { headers: { 'x-teamit-desktop': LOCAL, origin: 'http://otra-web.example' } })).status, 401);
});

/** Ejecuta web.js en un navegador mínimo de mentira. Devuelve lo que pinta y lo que pide. */
async function runWeb({ session, setup = { needed: false }, hash = '' }) {
  const calls = [];
  const appended = [];
  const el = (tag) => {
    const n = { tag, children: [], attrs: {}, classList: new Set(), className: '', textContent: '', hidden: false, listeners: {} };
    n.classList.add = (c) => Set.prototype.add.call(n.classList, c);
    n.classList.toggle = () => {};
    n.setAttribute = (k, v) => { n.attrs[k] = v; };
    n.addEventListener = (ev, fn) => { n.listeners[ev] = fn; };
    n.append = (...k) => n.children.push(...k);
    n.prepend = n.append;
    n.remove = () => {};
    n.querySelector = () => null;
    return n;
  };
  const root = el('html');
  const location = { hash, pathname: '/', search: '', href: 'http://teamit.test/' + hash, origin: 'http://teamit.test', reload() {} };
  const document = {
    documentElement: root, head: el('head'), body: { append: (n) => appended.push(n) },
    createElement: el, addEventListener() {}, getElementById: () => null,
  };
  const fetch = async (path, o) => {
    calls.push([o.method, path, o.credentials]);
    const data = path === '/api/auth/session' ? session : path === '/api/setup' ? setup : {};
    return { status: 200, json: async () => data };
  };
  const window = { addEventListener() {} };
  const ctx = vm.createContext({ window, document, location, history: { replaceState: (a, b, url) => { location.hash = ''; location.href = url; } }, fetch, setTimeout, console, URL });
  vm.runInContext(readFileSync(join(UI_DIR, 'web.js'), 'utf8'), ctx, { filename: 'web.js' });
  await new Promise((r) => setTimeout(r, 20));
  const text = (n) => (typeof n === 'string' ? n : (n.textContent || '') + ' ' + (n.children || []).map(text).join(' '));
  return { root, calls, window, location, screens: appended.map(text) };
}

test('pantalla del navegador: sin sesión enseña la entrada; con sesión, la aplicación', async () => {
  const out = await runWeb({ session: { user: null } });
  assert.ok(out.root.classList.has('web') && out.root.classList.has('gated'));
  assert.equal(out.screens.length, 1);
  assert.match(out.screens[0], /Entrar en Teamit/);
  assert.ok(out.calls.every(([, , cred]) => cred === 'same-origin'));
  assert.deepEqual(out.calls.map(([m, p]) => m + ' ' + p), ['GET /api/auth/session', 'GET /api/setup']);

  const inside = await runWeb({ session: { user: { username: 'ana', role: 'admin' } } });
  assert.equal(inside.screens.length, 0);
  assert.ok(!inside.root.classList.has('gated'));
  assert.equal(await Promise.race([inside.window.TeamitWeb.ready, new Promise((r) => setTimeout(() => r('pendiente'), 50))]), true);
});

test('primer arranque: con #instalar=<código> se crea la cuenta aquí y el código sale de la dirección', async () => {
  const out = await runWeb({ session: { user: null }, setup: { needed: true }, hash: '#instalar=abcdefghijklmnop0123' });
  assert.equal(out.location.hash, '', 'el código no se queda en la dirección');
  assert.match(out.screens[0], /Bienvenido a Teamit/);
  assert.match(out.screens[0], /Crear la cuenta y entrar/);
  // Sin código: se explica cómo crearla (desde el icono de Teamit), sin formulario.
  const sin = await runWeb({ session: { user: null }, setup: { needed: true } });
  assert.match(sin.screens[0], /abre Teamit desde su icono/);
  assert.doesNotMatch(sin.screens[0], /Crear la cuenta y entrar/);
  // El lanzador de Windows abre exactamente esta dirección.
  assert.match(readFileSync(join(ROOT, 'install', 'windows', 'app', 'Teamit.cs'), 'utf8'), /"#instalar=" \+ setupToken/);
});

test('los enlaces de la web antigua llevan a su pantalla nueva', () => {
  const core = readFileSync(join(UI_DIR, 'app', 'core.js'), 'utf8');
  const alias = Object.fromEntries([...core.match(/const ALIAS = \{([^}]+)\}/)[1].matchAll(/(\w+): '(\w+)'/g)].map((m) => [m[1], m[2]]));
  // #/avisos (avisos del escritorio y de las notificaciones), #/tickets/<id> (webhooks), #/inicio y #/laboratorio (bandeja).
  assert.deepEqual([alias.avisos, alias.tickets, alias.inicio, alias.resumen, alias.laboratorio], ['bandeja', 'tablero', 'conversacion', 'hoy', 'maquinas']);
});
