// Conector MCP de mentira con las herramientas que se le digan (stdio). Nunca toca nada.
//   FAKE_TOOLS=a,b,c   nombres de las herramientas (sin anotaciones: como los conectores que no dicen si escriben)
//   FAKE_RO=a,b        las que sí dicen readOnlyHint
//   FAKE_FAIL=auth     no arranca (sale con un error de credencial); FAKE_FAIL=net, sin conexión
import { createInterface } from 'node:readline';

if (process.env.FAKE_FAIL === 'auth') { process.stderr.write('401 Unauthorized: falta ZABBIX_TOKEN\n'); process.exit(1); }
if (process.env.FAKE_FAIL === 'net') { process.stderr.write('connect ECONNREFUSED 10.0.0.5:443\n'); process.exit(1); }
const names = (process.env.FAKE_TOOLS ?? '').split(',').filter(Boolean);
const ro = new Set((process.env.FAKE_RO ?? '').split(',').filter(Boolean));
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const TOOLS = names.map((name) => ({
  name, description: `${name} (de prueba)`, inputSchema: { type: 'object', properties: {} }, ...(ro.has(name) ? { annotations: { readOnlyHint: true } } : {}),
}));
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') return out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-named', version: '1.0' } } });
  if (msg.id === undefined) return;
  if (msg.method === 'tools/list') return out({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
  if (msg.method === 'tools/call') return out({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `ok ${msg.params.name}` }] } });
  out({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'método desconocido' } });
});
