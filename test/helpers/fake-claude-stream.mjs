#!/usr/bin/env node
// Claude Code de mentira que escribe la respuesta a trozos (--include-partial-messages), para las pruebas del chat en
// directo. No llama a ningún modelo. Lo que hace depende de la palabra clave del mensaje de la persona:
//   CUELGATE  escribe un trozo, arranca un proceso hijo (como un conector) y se queda esperando hasta que lo paren
//   CAMBIO    empieza a usar una herramienta de cambio de un conector y se queda esperando
//   LENTO     escribe despacio (para dar tiempo a encolar mensajes)
//   (otro)    responde enseguida, a trozos, con un bloque de acciones al final que no debe verse
// Deja su pid (y el de su hijo) en FAKE_PIDS (carpeta) para comprobar que «Parar» cierra el árbol entero.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (Claude Code de pruebas)'); process.exit(0); }
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const last = [...prompt.matchAll(/Persona \(último mensaje, respóndelo\): ([\s\S]*?)\n<\/chat_/g)].pop()?.[1] ?? '';
const dir = process.env.FAKE_PIDS || join(process.cwd(), '.pids');
mkdirSync(dir, { recursive: true });
appendFileSync(join(dir, 'pids.txt'), `claude ${process.pid} ${last.slice(0, 40).replace(/\s+/g, '_')}\n`);
appendFileSync(join(dir, 'partial.txt'), args.includes('--include-partial-messages') ? 'si\n' : 'no\n');

const msg = (id) => ({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
const delta = (text) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const result = (text) => ({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 5 } });

out({ type: 'system', subtype: 'init', claude_code_version: '9.9.9', mcp_servers: [], tools: [] });
const hold = () => setInterval(() => {}, 1000);

if (/CUELGATE/.test(last)) {
  out(msg('m1'));
  out(delta('Empiezo a mirarlo'));
  out(delta(' con calma'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  appendFileSync(join(dir, 'pids.txt'), `hijo ${child.pid}\n`);
  hold();
} else if (/CAMBIO/.test(last)) {
  out(msg('m1'));
  out(delta('Lo cambio ahora.'));
  out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Lo cambio ahora.' }, { type: 'tool_use', id: 'tu_1', name: 'mcp__gestion__crear_ticket', input: { titulo: 'x' } }] } });
  hold();
} else {
  const slow = /LENTO/.test(last);
  // Primero un mensaje con una herramienta (lo que escribe antes no es la respuesta final) y luego la respuesta a trozos.
  out(msg('m0'));
  out(delta('Voy a mirar.'));
  out({ type: 'assistant', message: { id: 'm0', content: [{ type: 'text', text: 'Voy a mirar.' }, { type: 'tool_use', id: 'tu_0', name: 'mcp__cmdb__buscar', input: { q: 'x' } }] } });
  if (slow) await sleep(300); // la herramienta tarda: da tiempo a ver «Consultando…»
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_0', content: [{ type: 'text', text: 'nada' }] }] } });
  out(msg('m1'));
  const pieces = ['Respuesta', ' a «', last.slice(0, 30), '»: ', 'todo **bien**', '.\n\n- uno\n- dos', '\n\n```acciones\n[]\n```'];
  for (const p of pieces) { out(delta(p)); await sleep(slow ? 120 : 15); }
  out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: pieces.join('') }] } });
  out(result(pieces.join('')));
}
