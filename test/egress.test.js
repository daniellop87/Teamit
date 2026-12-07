import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as netServer } from 'node:net';
import { createServer as httpServer, request } from 'node:http';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEgressProxy, matchRule, parseRules, summarizeEgress } from '../src/egress.js';
import { brokerEndpoint } from '../src/vm-broker.js';

const POSIX = process.platform !== 'win32'; // Windows no tiene bits de permisos: alli manda la ACL de la carpeta del usuario

const closers = [];
after(async () => { for (const c of closers.reverse()) await c(); }); // primero los proxies, luego los servidores

/** Servidor TCP que repite lo que recibe (precedido de "eco:"). */
async function echoServer() {
  const conns = new Set();
  const s = netServer((c) => { conns.add(c); c.on('close', () => conns.delete(c)); c.on('data', (d) => c.write(`eco:${d}`)); c.on('error', () => {}); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { for (const c of conns) c.destroy(); s.close(r); }));
  return s.address().port;
}
async function httpTarget(handler) {
  const s = httpServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { s.close(r); s.closeAllConnections(); }));
  return s.address().port;
}
async function proxyOn(opts, onSocket = true) {
  const proxy = createEgressProxy(opts);
  const dir = mkdtempSync(join(tmpdir(), 'egress-'));
  const sock = POSIX ? join(dir, 'egress.sock') : brokerEndpoint(dir, { name: 'egress' });
  if (onSocket) await proxy.listen(sock); else await proxy.listen({ port: 0 });
  closers.push(() => proxy.close());
  return { proxy, sock };
}
/** CONNECT a traves del proxy (por socket de Unix). Devuelve { status, socket }. */
const connectVia = (sock, target) => new Promise((resolve, reject) => {
  const req = request({ socketPath: sock, method: 'CONNECT', path: target });
  req.on('connect', (res, socket) => resolve({ status: res.statusCode, socket, headers: res.headers }));
  req.on('response', (res) => { resolve({ status: res.statusCode, socket: null, headers: res.headers }); res.resume(); });
  req.on('error', reject);
  req.end();
});
const talk = (socket, text) => new Promise((resolve) => { socket.once('data', (d) => resolve(String(d))); socket.write(text); });

test('las reglas: host, host:puerto, comodines y direcciones; lo mal escrito se descarta', () => {
  const rules = parseRules(['api.anthropic.com', '*.github.com', 'srv.example.com:2222', '10.0.0.5:22', '', 'mal host', '*x.com', 'http://x.com', 'a/b', '[::1]:8443']);
  assert.deepEqual(rules.map((r) => `${r.host}${r.port ? ':' + r.port : ''}`), ['api.anthropic.com', '*.github.com', 'srv.example.com:2222', '10.0.0.5:22', '::1:8443']);
  const yes = (h, p) => !!matchRule(rules, h, p);
  assert.ok(yes('api.anthropic.com', 443) && yes('API.Anthropic.com.', 443) && yes('api.anthropic.com', 80));
  assert.ok(!yes('api.anthropic.com', 22), 'sin puerto explicito solo 443 y 80');
  assert.ok(yes('raw.github.com', 443) && yes('a.b.github.com', 443));
  assert.ok(!yes('github.com', 443), 'el comodin no incluye el propio dominio');
  assert.ok(!yes('evilgithub.com', 443) && !yes('github.com.evil.com', 443));
  assert.ok(yes('srv.example.com', 2222) && !yes('srv.example.com', 22) && !yes('srv.example.com', 443));
  assert.ok(yes('10.0.0.5', 22) && !yes('10.0.0.6', 22));
});

test('CONNECT: lo autorizado pasa en los dos sentidos y se cuenta; lo demas recibe 403 y tambien se cuenta', async () => {
  const port = await echoServer();
  const other = await echoServer();
  const { proxy, sock } = await proxyOn({ allow: [`127.0.0.1:${port}`] });
  const ok = await connectVia(sock, `127.0.0.1:${port}`);
  assert.equal(ok.status, 200);
  assert.equal(await talk(ok.socket, 'hola'), 'eco:hola');
  assert.equal(await talk(ok.socket, 'otra vez'), 'eco:otra vez');
  ok.socket.destroy();
  const denied = await connectVia(sock, `127.0.0.1:${other}`);
  assert.equal(denied.status, 403);
  assert.match(denied.headers['x-teamit-egress'], /no autorizado/);
  const nope = await connectVia(sock, 'evil.example.com:443');
  assert.equal(nope.status, 403);
  await connectVia(sock, 'evil.example.com:443');
  const s = proxy.stats();
  const k = `127.0.0.1:${port}`;
  assert.equal(s.allowed[k].conns, 1);
  assert.ok(s.allowed[k].bytes_up >= 12 && s.allowed[k].bytes_down >= 12);
  assert.equal(s.denied['evil.example.com:443'], 2);
  assert.equal(s.denied[`127.0.0.1:${other}`], 1);
  const sum = summarizeEgress(s);
  assert.ok(sum.denied.some((d) => d.host === 'evil.example.com:443' && d.attempts === 2));
  assert.ok(sum.total_bytes > 0);
  assert.equal((await connectVia(sock, 'sin-puerto')).status, 400);
  assert.equal((await connectVia(sock, 'x.example.com:99999')).status, 403);
});

test('nunca se llega a metadatos de nube ni a loopback por nombre, aunque esten en la lista, ni con un DNS que apunte a ellos', async () => {
  const port = await echoServer();
  const resolutions = [];
  const lookupFn = async (h) => { resolutions.push(h); const a = { localhost: '127.0.0.1', 'rebind.example.com': '127.0.0.1', 'meta.example.com': '169.254.169.254' }[h]; if (!a) throw new Error('ENOTFOUND'); return { address: a }; };
  const { proxy, sock } = await proxyOn({ allow: ['169.254.169.254', 'localhost', 'rebind.example.com', 'meta.example.com', `127.0.0.1:${port}`], lookupFn });
  assert.equal((await connectVia(sock, '169.254.169.254:80')).status, 403, 'metadatos por IP');
  assert.equal((await connectVia(sock, 'meta.example.com:443')).status, 403, 'metadatos por DNS');
  assert.equal((await connectVia(sock, 'rebind.example.com:443')).status, 403, 'un nombre autorizado que resuelve a loopback');
  assert.equal((await connectVia(sock, 'localhost:80')).status, 403, 'loopback por nombre (resuelve con el DNS del sistema)');
  assert.equal((await connectVia(sock, `127.0.0.1:${port}`)).status, 200, 'loopback solo si la direccion esta escrita tal cual en la lista');
  assert.equal(resolutions.filter((h) => h === 'rebind.example.com').length, 1, 'se resuelve una vez y se usa esa direccion');
  assert.ok(Object.keys(proxy.stats().denied).length >= 4);
});

test('HTTP normal por el proxy: reenvia solo a destinos autorizados, quita cabeceras de proxy y cuenta los bytes', async () => {
  const seen = [];
  const port = await httpTarget((req, res) => { seen.push({ host: req.headers.host, auth: req.headers['proxy-authorization'], path: req.url }); res.end('hola desde el destino'); });
  const { proxy, sock } = await proxyOn({ allow: [`127.0.0.1:${port}`] });
  const get = (url) => new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, method: 'GET', path: url, headers: { host: new URL(url).host, 'proxy-authorization': 'Basic abc' } }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', reject);
    req.end();
  });
  const ok = await get(`http://127.0.0.1:${port}/ruta?x=1`);
  assert.deepEqual(ok, { status: 200, body: 'hola desde el destino' });
  assert.deepEqual(seen[0], { host: `127.0.0.1:${port}`, auth: undefined, path: '/ruta?x=1' });
  const denied = await get('http://otro.example.com/');
  assert.equal(denied.status, 403);
  assert.match(denied.body, /destino no autorizado/);
  assert.ok(proxy.stats().allowed[`127.0.0.1:${port}`].bytes_down >= 21);
  assert.equal(proxy.stats().denied['otro.example.com:80'], 1);
  assert.equal((await get('https://x.example.com/')).status, 400, 'https por una peticion normal no vale: se usa CONNECT');
});

test('limites: conexiones simultaneas, bytes totales y silencio prolongado', async () => {
  const port = await echoServer();
  const a = await proxyOn({ allow: [`127.0.0.1:${port}`], maxConnections: 1 });
  const first = await connectVia(a.sock, `127.0.0.1:${port}`);
  assert.equal(first.status, 200);
  assert.equal((await connectVia(a.sock, `127.0.0.1:${port}`)).status, 429, 'la segunda se rechaza');
  first.socket.destroy();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await connectVia(a.sock, `127.0.0.1:${port}`)).status, 200, 'al cerrar la primera, hay hueco otra vez');
  // bytes totales
  const b = await proxyOn({ allow: [`127.0.0.1:${port}`], maxBytes: 50 });
  const big = await connectVia(b.sock, `127.0.0.1:${port}`);
  const closed = new Promise((r) => big.socket.on('close', r));
  big.socket.write('x'.repeat(200));
  assert.ok(await Promise.race([closed.then(() => true), new Promise((r) => setTimeout(() => r(false), 1500))]), 'al pasarse del tope se corta la conexion');
  // silencio
  const c = await proxyOn({ allow: [`127.0.0.1:${port}`], idleMs: 120 });
  const idle = await connectVia(c.sock, `127.0.0.1:${port}`);
  const idleClosed = new Promise((r) => idle.socket.on('close', r));
  assert.ok(await Promise.race([idleClosed.then(() => true), new Promise((r) => setTimeout(() => r(false), 1500))]), 'sin trafico se cierra');
});

test('el socket solo lo puede usar quien lo creo, y al cerrar se destruyen las conexiones y se borra el fichero', async () => {
  const port = await echoServer();
  const { proxy, sock } = await proxyOn({ allow: [`127.0.0.1:${port}`] });
  if (POSIX) assert.equal(statSync(sock).mode & 0o777, 0o600);
  const live = await connectVia(sock, `127.0.0.1:${port}`);
  const closed = new Promise((r) => live.socket.on('close', r));
  await proxy.close();
  await closed;
  assert.equal(existsSync(sock), false);
  await assert.rejects(connectVia(sock, `127.0.0.1:${port}`), 'ya no escucha nadie');
});
