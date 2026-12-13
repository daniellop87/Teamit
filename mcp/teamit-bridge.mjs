#!/usr/bin/env node
// Puente stdio ⇄ HTTP para los MCP de Teamit en Claude Desktop (que arranca los servidores locales por stdio).
//
//   node teamit-bridge.mjs --url http://127.0.0.1:3000/mcp/habilidades --token-file C:\...\Teamit\data\mcp\habilidades.token
//
// Lee mensajes JSON-RPC (uno por línea) de la entrada estándar, los manda por POST al MCP de Teamit con el código que lee
// del fichero (en cada petición: si Teamit lo regenera, sigue funcionando sin tocar la configuración) y escribe la
// respuesta en la salida estándar. El código nunca se escribe en ninguna parte: ni en la salida, ni en los errores.
// Sin dependencias: solo Node (el que viene con Teamit).
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const url = arg('url');
const tokenFile = arg('token-file');
const say = (msg) => process.stderr.write(`teamit-bridge: ${msg}\n`);
if (!url || !tokenFile) { say('uso: teamit-bridge.mjs --url <dirección del MCP de Teamit> --token-file <fichero con el código>'); process.exit(2); }
let target;
try { target = new URL(url); } catch { say('la dirección no es válida'); process.exit(2); }
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) { say('solo se conecta a Teamit en este equipo (127.0.0.1)'); process.exit(2); }

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const error = (id, code, message) => out({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

function readToken() {
  try { return readFileSync(tokenFile, 'utf8').trim(); } catch { return ''; }
}

async function forward(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { error(null, -32700, 'JSON no válido'); return; }
  const ids = Array.isArray(msg) ? msg.map((m) => m?.id).filter((x) => x !== undefined && x !== null) : msg?.id !== undefined && msg?.id !== null ? [msg.id] : [];
  const token = readToken();
  if (!token) { for (const id of ids) error(id, -32001, 'No encuentro el código de Teamit: vuelve a pulsar «Conectar con Claude Desktop» en Teamit.'); return; }
  let res;
  try {
    res = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(msg), signal: AbortSignal.timeout(120_000) });
  } catch {
    for (const id of ids) error(id, -32002, `Teamit no responde en ${target.origin}: ¿está abierto?`);
    return;
  }
  if (res.status === 202 || res.status === 204) return;
  const text = await res.text().catch(() => '');
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  if (res.ok && body) { out(body); return; }
  // Errores de Teamit (401, 403, 429…): se devuelven como error JSON-RPC de cada petición, con su mensaje.
  const message = body?.error?.message ?? `Teamit respondió ${res.status}`;
  for (const id of ids) error(id, body?.error?.code ?? -32000, message);
}

// En orden: cada mensaje espera al anterior (Claude Desktop cuenta con las respuestas en el orden de las peticiones).
let chain = Promise.resolve();
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  chain = chain.then(() => forward(line)).catch(() => {});
});
rl.on('close', () => { chain.finally(() => process.exit(0)); });
