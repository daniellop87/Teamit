// El puente MCP por HTTP (src/mcp/http_bridge.js) contra un servidor MCP falso en 127.0.0.1: respuestas JSON y SSE,
// cabeceras reenviadas, sesión, notificaciones (202), errores 401/403 traducidos y que ningún secreto sale en los
// registros ni en los errores. Nunca se llama al servidor real.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { McpClient } from '../src/mcp/client.js';
import { BRIDGE_ARG, bridgePath, envHeader, fromRemoteEntry, headerEnv, remoteNeeds, remoteSpec, resolveArgs } from '../src/mcp/remote.js';
import { checkUrl, createBridge, headersFromEnv, httpErrorText } from '../src/mcp/http_bridge.js';
import { openDb, migrate } from '../src/db.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { discoverTools, registerMcp, storeSecrets, getMcp, mcpOf } from '../src/mcp/registry.js';

const KEY = 'bmcp_prueba_clave_0123456789';
const CF_ID = 'cfid-prueba-abcdef.access';
const CF_SECRET = 'cfsecret-prueba-9876543210';
const SECRET_ENV = { MCP_BEARER: KEY, MCP_HEADER_CF_ACCESS_CLIENT_ID: CF_ID, MCP_HEADER_CF_ACCESS_CLIENT_SECRET: CF_SECRET };

const seen = [];
let server, base;

const TOOLS = [
  { name: 'estado_tenant', description: 'Estado del tenant', inputSchema: { type: 'object', properties: { cliente: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'eco', description: 'Devuelve lo que recibe', inputSchema: { type: 'object' } },
];

function reply(res, mode, msg, extraHeaders = {}) {
  if (mode === 'sse') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', ...extraHeaders });
    res.write(': comentario\n\n');
    res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'trabajando' } })}\n\n`);
    // El JSON en varias líneas data: (SSE las une con saltos de línea).
    res.write(`id: 1\n${JSON.stringify(msg, null, 1).split('\n').map((l) => `data: ${l}`).join('\n')}\n\n`);
    res.end();
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json', ...extraHeaders });
    res.end(JSON.stringify(msg));
  }
}

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const mode = url.searchParams.get('mode') ?? 'json';
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
      if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
      if (mode === 'redirect') { res.writeHead(302, { Location: 'https://equipo.cloudflareaccess.com/cdn-cgi/access/login/x' }); res.end(); return; }
      if (mode === 'boom') { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end(`fallo con ${req.headers.authorization}`); return; }
      if (req.headers['cf-access-client-id'] !== CF_ID || req.headers['cf-access-client-secret'] !== CF_SECRET) {
        res.writeHead(403, { 'Content-Type': 'text/html', 'cf-ray': 'abc123' });
        res.end('<html>Forbidden. Cloudflare Access</html>');
        return;
      }
      if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"unauthorized"}'); return; }
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      if (!msg.id && msg.id !== 0) { res.writeHead(202); res.end(); return; } // notificación
      const session = mode === 'session' ? { 'Mcp-Session-Id': 'sesion-123' } : {};
      if (mode === 'session' && msg.method !== 'initialize' && req.headers['mcp-session-id'] !== 'sesion-123') { res.writeHead(400); res.end('falta la sesión'); return; }
      if (msg.method === 'initialize') return reply(res, mode, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'auditorias-falso', version: '1' } } }, session);
      if (msg.method === 'tools/list') return reply(res, mode, { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
      if (msg.method === 'tools/call') {
        const text = msg.params.name === 'eco' ? `recibido con ${req.headers.authorization}` : JSON.stringify({ cliente: msg.params.arguments?.cliente ?? '', puntuacion: 71 });
        return reply(res, mode, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } });
      }
      return reply(res, mode, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no existe' } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/mcp`;
});
after(() => new Promise((r) => server.close(r)));

const open = async (query = '', env = SECRET_ENV) => {
  const c = new McpClient({ command: process.execPath, args: resolveArgs([BRIDGE_ARG, '--url', `${base}${query}`]), env, timeoutMs: 8000 });
  await c.start();
  return c;
};
const noSecrets = (text) => {
  for (const s of [KEY, CF_ID, CF_SECRET]) assert.ok(!String(text).includes(s), `no debe salir el secreto en: ${String(text).slice(0, 200)}`);
};

test('el marcador del puente se resuelve a la ruta del módulo y la especificación remota no lleva secretos', () => {
  assert.equal(resolveArgs([BRIDGE_ARG, '--url', 'x'])[0], bridgePath());
  assert.equal(bridgePath(), fileURLToPath(new URL('../src/mcp/http_bridge.js', import.meta.url)));
  const s = remoteSpec('https://auditorias.bandit.solutions/mcp');
  assert.deepEqual(s, { command: 'node', args: [BRIDGE_ARG, '--url', 'https://auditorias.bandit.solutions/mcp'], env: {} });
  assert.equal(headerEnv('Authorization', { bearer: true }), 'MCP_BEARER');
  assert.equal(headerEnv('CF-Access-Client-Id'), 'MCP_HEADER_CF_ACCESS_CLIENT_ID');
  assert.equal(envHeader('MCP_HEADER_CF_ACCESS_CLIENT_SECRET'), 'Cf-Access-Client-Secret');
  assert.throws(() => headerEnv('Content-Type'), /la pone Teamit/);
  assert.deepEqual(remoteNeeds([{ name: 'Authorization', label: 'Clave' }, { name: 'CF-Access-Client-Id' }]).map((n) => n.env), ['MCP_BEARER', 'MCP_HEADER_CF_ACCESS_CLIENT_ID']);
});

test('solo https (http únicamente en localhost)', () => {
  assert.ok(checkUrl('https://auditorias.bandit.solutions/mcp'));
  assert.ok(checkUrl('http://127.0.0.1:9/mcp'));
  assert.ok(checkUrl('http://localhost:9/mcp'));
  assert.throws(() => checkUrl('http://auditorias.bandit.solutions/mcp'), /https/);
  assert.throws(() => checkUrl('ftp://x/y'), /https/);
  assert.throws(() => checkUrl('https://user:pass@x/y'), /usuario/);
  assert.throws(() => remoteSpec('nada'), /no es válida/);
});

test('las cabeceras salen del entorno con el mapeo fijo', () => {
  const { headers, secrets } = headersFromEnv({ ...SECRET_ENV, PATH: '/x', MCP_HEADER_X_VACIA: '' });
  assert.deepEqual(headers, { Authorization: `Bearer ${KEY}`, 'CF-ACCESS-CLIENT-ID': CF_ID, 'CF-ACCESS-CLIENT-SECRET': CF_SECRET });
  assert.ok(secrets.includes(KEY) && secrets.includes(CF_SECRET));
  assert.equal(headersFromEnv({ MCP_BEARER: 'Bearer ya-con-prefijo' }).headers.Authorization, 'Bearer ya-con-prefijo');
  assert.throws(() => headersFromEnv({ MCP_HEADER_HOST: 'x' }), /la pone el puente/);
});

test('respuestas JSON: initialize, tools/list y tools/call, con las tres cabeceras reenviadas', async () => {
  seen.length = 0;
  const c = await open();
  try {
    assert.equal(c.serverInfo.name, 'auditorias-falso');
    const tools = await c.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['estado_tenant', 'eco']);
    const r = await c.callTool('estado_tenant', { cliente: 'acme' });
    assert.match(r.content[0].text, /"puntuacion":71/);
  } finally { await c.close(); }
  const posts = seen.filter((s) => s.method === 'POST');
  assert.ok(posts.length >= 4, 'initialize, initialized, tools/list y tools/call');
  for (const p of posts) {
    assert.equal(p.headers.authorization, `Bearer ${KEY}`);
    assert.equal(p.headers['cf-access-client-id'], CF_ID);
    assert.equal(p.headers['cf-access-client-secret'], CF_SECRET);
    assert.match(p.headers.accept, /application\/json/);
    assert.match(p.headers.accept, /text\/event-stream/);
  }
  // Tras initialize, el protocolo negociado va en cada petición.
  assert.equal(posts.find((p) => JSON.parse(p.body).method === 'tools/list').headers['mcp-protocol-version'], '2025-06-18');
  // La notificación (sin id) se envía y no se espera nada (202).
  assert.ok(posts.some((p) => JSON.parse(p.body).method === 'notifications/initialized'));
});

test('respuestas SSE (con notificaciones por delante y el JSON partido en varias líneas data:)', async () => {
  const c = await open('?mode=sse');
  try {
    const tools = await c.listTools();
    assert.equal(tools.length, 2);
    const r = await c.callTool('estado_tenant', { cliente: 'beta' });
    assert.match(r.content[0].text, /"cliente":"beta"/);
  } finally { await c.close(); }
});

test('conserva el Mcp-Session-Id que da el servidor', async () => {
  seen.length = 0;
  const c = await open('?mode=session');
  try {
    assert.equal((await c.listTools()).length, 2);
  } finally { await c.close(); }
  const list = seen.find((s) => s.method === 'POST' && JSON.parse(s.body).method === 'tools/list');
  assert.equal(list.headers['mcp-session-id'], 'sesion-123');
});

test('401 → «falta la clave o no es válida», en castellano y sin el secreto', async () => {
  const c = new McpClient({ command: process.execPath, args: resolveArgs([BRIDGE_ARG, '--url', base]), env: { ...SECRET_ENV, MCP_BEARER: 'bmcp_otra_clave_que_no_vale' }, timeoutMs: 8000 });
  await assert.rejects(c.start(), (err) => {
    assert.match(err.message, /401/);
    assert.match(err.message, /clave/);
    noSecrets(err.message);
    assert.ok(!err.message.includes('bmcp_otra_clave_que_no_vale'));
    return true;
  });
  noSecrets(c.stderr);
  assert.ok(!c.stderr.includes('bmcp_otra_clave_que_no_vale'));
});

test('403 de Cloudflare Access → faltan las credenciales de Access', async () => {
  const c = new McpClient({ command: process.execPath, args: resolveArgs([BRIDGE_ARG, '--url', base]), env: { MCP_BEARER: KEY }, timeoutMs: 8000 });
  await assert.rejects(c.start(), (err) => {
    assert.match(err.message, /Cloudflare Access/);
    assert.match(err.message, /403/);
    assert.match(err.message, /CF-Access-Client-Id/);
    noSecrets(err.message);
    return true;
  });
  noSecrets(c.stderr);
});

test('una redirección a Cloudflare Access no se sigue y se explica', async () => {
  seen.length = 0;
  const c = new McpClient({ command: process.execPath, args: resolveArgs([BRIDGE_ARG, '--url', `${base}?mode=redirect`]), env: SECRET_ENV, timeoutMs: 8000 });
  await assert.rejects(c.start(), /Cloudflare Access.*302|302.*Cloudflare/s);
  assert.equal(seen.filter((s) => s.method === 'POST').length, 1, 'no sigue la redirección');
  noSecrets(c.stderr);
});

test('un 500 cuyo cuerpo repite la clave no la deja salir; un resultado que la repite sale tapado', async () => {
  const c1 = new McpClient({ command: process.execPath, args: resolveArgs([BRIDGE_ARG, '--url', `${base}?mode=boom`]), env: SECRET_ENV, timeoutMs: 8000 });
  await assert.rejects(c1.start(), (err) => { assert.match(err.message, /500/); noSecrets(err.message); return true; });
  noSecrets(c1.stderr);
  const c2 = await open();
  try {
    const r = await c2.callTool('eco', {});
    noSecrets(r.content[0].text);
    assert.match(r.content[0].text, /\[oculto\]/);
  } finally { await c2.close(); }
  noSecrets(c2.stderr);
  assert.match(c2.stderr, /Puente MCP hacia http:\/\/127\.0\.0\.1:\d+\/mcp \(cabeceras: Authorization, CF-ACCESS-CLIENT-ID, CF-ACCESS-CLIENT-SECRET\)/);
});

test('sin dirección o con una dirección http remota no arranca, y dice por qué', async () => {
  const c = new McpClient({ command: process.execPath, args: resolveArgs([BRIDGE_ARG, '--url', 'http://auditorias.bandit.solutions/mcp']), env: SECRET_ENV, timeoutMs: 8000 });
  await assert.rejects(c.start(), /https/);
  noSecrets(c.stderr);
});

test('tiempo de espera y servidor caído → error JSON-RPC claro (sin secretos)', async () => {
  const lines = [];
  const slow = createBridge({ url: base, env: SECRET_ENV, timeoutMs: 1000, write: (l) => lines.push(l), fetchImpl: (_u, o) => new Promise((_r, rej) => o.signal.addEventListener('abort', () => rej(o.signal.reason))) });
  await slow.handle({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
  const m = JSON.parse(lines[0]);
  assert.equal(m.id, 7);
  assert.match(m.error.message, /no contestó en 1 s/);
  const down = [];
  const b2 = createBridge({ url: 'http://127.0.0.1:1/mcp', env: SECRET_ENV, timeoutMs: 3000, write: (l) => down.push(l) });
  await b2.handle({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: {} });
  const e = JSON.parse(down[0]);
  assert.equal(e.id, 'a');
  assert.match(e.error.message, /rechaza la conexión|No se pudo conectar/);
  noSecrets(lines.join('\n') + down.join('\n'));
  // Una notificación no produce ninguna línea.
  const quiet = [];
  const b3 = createBridge({ url: base, env: SECRET_ENV, write: (l) => quiet.push(l) });
  await b3.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(quiet.length, 0);
});

test('httpErrorText: los casos que se traducen', () => {
  assert.match(httpErrorText(401), /clave del panel/);
  assert.match(httpErrorText(403, { headers: { 'cf-ray': 'x' } }), /Cloudflare Access/);
  assert.match(httpErrorText(403), /no da permiso/);
  assert.match(httpErrorText(404, { host: 'h' }), /No hay un servidor MCP/);
  assert.match(httpErrorText(429), /429/);
  assert.match(httpErrorText(502), /ha fallado \(502\)/);
});

test('importar una entrada remota de Claude Desktop: los valores de las cabeceras van al Vault, nunca a la configuración', () => {
  const c = fromRemoteEntry('panel', { type: 'http', url: 'https://auditorias.bandit.solutions/mcp', headers: { Authorization: `Bearer ${KEY}`, 'CF-Access-Client-Id': CF_ID, 'CF-Access-Client-Secret': '${CF_SECRET}' } }, { key: 'cfg:panel', warnings: [] });
  assert.equal(c.importable, true);
  assert.equal(c.command, 'node');
  assert.deepEqual(c.args, [BRIDGE_ARG, '--url', 'https://auditorias.bandit.solutions/mcp']);
  assert.deepEqual(c.env, {});
  assert.deepEqual(c._secrets, { MCP_BEARER: KEY, MCP_HEADER_CF_ACCESS_CLIENT_ID: CF_ID });
  assert.deepEqual(c.needs.map((n) => [n.env, n.found]), [['MCP_BEARER', true], ['MCP_HEADER_CF_ACCESS_CLIENT_ID', true], ['MCP_HEADER_CF_ACCESS_CLIENT_SECRET', false]]);
  noSecrets(JSON.stringify({ ...c, _secrets: undefined }));
  const bad = fromRemoteEntry('x', { type: 'http', url: 'http://remoto.example/mcp' }, { key: 'cfg:x', warnings: [] });
  assert.equal(bad.importable, false);
});

test('de punta a punta: conector remoto registrado, credenciales en el Vault y herramientas listadas con el node de Teamit', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const vdb = openDb(':memory:');
  migrate(vdb, fileURLToPath(new URL('../src/vault/migrations', import.meta.url)));
  const vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  const c = registerMcp(db, { name: 'Auditorías de prueba', spec: remoteSpec(base), needs: remoteNeeds([{ name: 'Authorization' }, { name: 'CF-Access-Client-Id' }, { name: 'CF-Access-Client-Secret' }]) });
  assert.deepEqual(mcpOf(c).env, {});
  noSecrets(c.config);
  const stored = storeSecrets(vault, c, SECRET_ENV, 'test');
  assert.ok(stored.every((s) => s.stored));
  const r = await discoverTools(db, vault, c.id);
  assert.deepEqual(r.tools.map((t) => t.name).sort(), ['eco', 'estado_tenant']);
  const row = getMcp(db, c.id);
  noSecrets(row.config);
  assert.equal(mcpOf(row).last_discovery.ok, true);
  noSecrets(mcpOf(row).last_discovery.log ?? '');
});
