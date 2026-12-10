#!/usr/bin/env node
// Claude Code de mentira para las pruebas: no llama a ningún modelo.
// Lee, si existe, un fichero fake-claude.json junto a sí mismo: { init: { mcp_servers, tools }, hang: bool }.
// Como resultado devuelve, en JSON, los argumentos con los que se le llamó y las variables de entorno que ve,
// para comprobar qué le entrega Teamit exactamente.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (Claude Code de pruebas)'); process.exit(0); }
const cfgFile = join(dirname(fileURLToPath(import.meta.url)), 'fake-claude.json');
const cfg = existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {};
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
// Como el de verdad: con `-p` y sin prompt en los argumentos, el prompt llega por la entrada estándar.
let stdin = '';
if (args.includes('-p')) for await (const chunk of process.stdin) stdin += chunk;
const fileOf = (flag) => (args.includes(flag) ? readFileSync(args[args.indexOf(flag) + 1], 'utf8') : null);
const seen = {
  args, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(TMCP_|TEAMIT_|FAKE_|MCP_|ENABLE_TOOL_SEARCH$)/.test(k))), cwd: process.cwd(),
  prompt: stdin, system: fileOf('--append-system-prompt-file'), mcp: fileOf('--mcp-config'),
};
const result = { type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(seen), total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } };

const fmt = args[args.indexOf('--output-format') + 1];
if (fmt !== 'stream-json') { out(result); process.exit(0); }

process.stdout.write('aviso suelto que no es JSON\n');
out({ type: 'system', subtype: 'init', claude_code_version: '9.9.9', mcp_servers: cfg.init?.mcp_servers ?? [], tools: cfg.init?.tools ?? ['Read', 'Bash'] });
if (cfg.hang) setInterval(() => {}, 1000);
else {
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'voy a mirar' }, { type: 'tool_use', id: 'tu_1', name: 'mcp__cmdb__buscar', input: { texto: 'discos' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'servidor-01' }] }] } });
  out(result);
}
