import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { McpClient, McpError, formatToolResult, resolveSpawn, serverEnv } from '../src/mcp/client.js';

const FAKE = join(import.meta.dirname, 'helpers', 'fake-mcp.mjs');
const open = async (fake = '', opts = {}) => {
  const c = new McpClient({ command: process.execPath, args: [FAKE], env: { FAKE_MCP: fake }, timeoutMs: 4000, ...opts });
  await c.start();
  return c;
};

test('arranca el conector, negocia el protocolo y lista sus herramientas (con paginación)', async () => {
  const c = await open();
  try {
    assert.equal(c.serverInfo.name, 'fake-mcp');
    const tools = await c.listTools();
    assert.equal(tools.length, 11, 'las dos páginas');
    assert.deepEqual(tools.find((t) => t.name === 'buscar').annotations, { readOnlyHint: true });
  } finally { await c.close(); }
});

test('ejecuta una herramienta y devuelve su resultado', async () => {
  const c = await open();
  try {
    const r = await c.callTool('buscar', { texto: 'discos' });
    assert.equal(formatToolResult(r).text, 'Resultados para «discos»: servidor-01, servidor-02');
    const bad = await c.callTool('falla', {});
    assert.equal(formatToolResult(bad).isError, true);
    await assert.rejects(c.callTool('no_existe', {}), /herramienta desconocida/);
  } finally { await c.close(); }
});

test('el conector no ve las claves de Teamit, solo un entorno mínimo más lo que se le da', async () => {
  const host = { PATH: process.env.PATH, HOME: '/home/x', TEAMIT_VAULT_KEY: 'clave-maestra', ANTHROPIC_API_KEY: 'sk-x', GITHUB_TOKEN: 'ghp_x', OTRA: 'valor' };
  const c = await open('', { env: { FAKE_MCP: '', TOKEN_DEL_CONECTOR: 'dado-por-el-vault', TEAMIT_COLADO: 'no' }, hostEnv: host });
  try {
    const names = JSON.parse(formatToolResult(await c.callTool('entorno', {})).text);
    assert.ok(names.includes('PATH') && names.includes('TOKEN_DEL_CONECTOR'));
    for (const secret of ['TEAMIT_VAULT_KEY', 'GITHUB_TOKEN', 'OTRA', 'TEAMIT_COLADO']) assert.ok(!names.includes(secret), `${secret} no debe llegar al conector`);
  } finally { await c.close(); }
  assert.ok(!('TEAMIT_X' in serverEnv({ TEAMIT_X: '1' }, {})), 'ni siquiera como valor explícito');
});

test('ignora el texto suelto en stdout y rechaza lo que el servidor pide al cliente (muestreo)', async () => {
  const c = await open('noisy,sampling');
  try {
    assert.equal(formatToolResult(await c.callTool('crear', { titulo: 'x' })).text, 'Creado: x');
  } finally { await c.close(); }
});

test('errores claros: no existe el programa, initialize rechazado, se cierra solo', async () => {
  await assert.rejects(new McpClient({ command: 'no-existe-este-programa-xyz', timeoutMs: 2000 }).start(), (e) => e instanceof McpError && /No se pudo ejecutar/.test(e.message));
  await assert.rejects(open('badinit'), /no quiero inicializar/);
  await assert.rejects(async () => { const c = await open('die'); try { await c.listTools(); await new Promise((r) => setTimeout(r, 100)); await c.callTool('buscar', { texto: 'x' }); } finally { await c.close(); } }, /se cerró \(3\)/);
});

test('si el conector no contesta, se agota el tiempo y el proceso muere (también si falla el arranque)', async () => {
  // no contesta ni a initialize: el arranque falla y el cliente limpia solo
  const mute = new McpClient({ command: process.execPath, args: [FAKE], env: { FAKE_MCP: 'mute' }, timeoutMs: 300 });
  await assert.rejects(mute.start(), (e) => e instanceof McpError && e.code === 'timeout');
  assert.throws(() => process.kill(mute.child.pid, 0), 'tras un arranque fallido no queda ningún proceso');
  // contesta a initialize pero luego se queda colgado
  // El arranque usa el tiempo normal (en Windows arrancar node ya puede pasar de 300 ms); el tope corto se aplica despues.
  const hang = await open('hang');
  hang.timeoutMs = 300;
  const pid = hang.child.pid;
  await assert.rejects(hang.listTools(), /no respondió en 0 s|no respondió/);
  await assert.rejects(hang.callTool('buscar', {}, 200), (e) => e.code === 'timeout');
  await hang.close();
  assert.throws(() => process.kill(pid, 0), 'cerrar mata al conector aunque esté colgado');
  // cerrar dos veces no da problemas
  await hang.close();
});

test('formatToolResult: recorta lo enorme, resume lo que no es texto y tapa secretos', async () => {
  const c = await open();
  try {
    const big = formatToolResult(await c.callTool('enorme', {}));
    assert.equal(big.truncated, true);
    assert.ok(big.text.length < 12_200 && /recortado: 200000 caracteres/.test(big.text));
    const img = formatToolResult(await c.callTool('imagen', {}));
    assert.equal(img.text, '[imagen omitida]\ncon imagen');
  } finally { await c.close(); }
  const redacted = formatToolResult({ content: [{ type: 'text', text: 'el token es SECRETO123 ok' }] }, { redact: (t) => t.replace('SECRETO123', '[oculto]') });
  assert.equal(redacted.text, 'el token es [oculto] ok');
  assert.equal(formatToolResult({ structuredContent: { a: 1 } }).text, '{"a":1}');
  assert.equal(formatToolResult({}).text, '');
});

test('Windows: npx y los .cmd se lanzan por cmd.exe y se rechazan los argumentos peligrosos', () => {
  assert.deepEqual(resolveSpawn('node', ['a.js'], 'win32'), { file: 'node', args: ['a.js'], verbatim: false });
  assert.deepEqual(resolveSpawn('npx', ['-y', 'paquete'], 'linux'), { file: 'npx', args: ['-y', 'paquete'], verbatim: false });
  const r = resolveSpawn('npx', ['-y', '@scope/servidor mcp'], 'win32');
  assert.equal(r.file, 'cmd.exe');
  assert.deepEqual(r.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(r.args[3], '"npx.cmd -y "@scope/servidor mcp""');
  assert.equal(r.verbatim, true);
  for (const peligro of ['a & calc', 'x | y', '%PATH%', 'a"b', 'a^b', 'a>b', 'a`b']) {
    assert.throws(() => resolveSpawn('npx', [peligro], 'win32'), /no se admite/, peligro);
  }
  assert.doesNotThrow(() => resolveSpawn('node', ['a & b'], 'win32'), 'un .exe no pasa por cmd: sus argumentos no se interpretan');
});

test('un conector importado, leído para sacar datos: la respuesta entera (sin el recorte de 12.000 caracteres del chat)', async () => {
  const { openDb, migrate } = await import('../src/db.js');
  const { registerMcp } = await import('../src/mcp/registry.js');
  const { connectorCaller } = await import('../src/timetrack.js');
  const db = openDb(':memory:');
  migrate(db);
  const conn = registerMcp(db, { name: 'Datos de prueba', spec: { command: process.execPath, args: [FAKE], env: { FAKE_MCP: '' } } });
  const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(conn.id);
  const call = connectorCaller({ db });
  const read = await call({ connector, tool: 'enorme', args: {}, read: 'Lectura de prueba' });
  assert.equal(read.ok, true);
  assert.equal(read.output.length, 200_000);
  // Sin «read», lo de siempre: un resumen corto.
  const plain = await call({ connector, tool: 'enorme', args: {} });
  assert.ok(plain.output.length <= 2000);
  db.close();
});
