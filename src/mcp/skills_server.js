#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Servidor MCP de las habilidades (stdio, JSON-RPC 2.0, un mensaje por línea). Lo arranca Claude Code para un agente,
 * igual que el Navegador:
 *   node src/mcp/skills_server.js <config.json>
 * config.json: { trace, skills: [{ id, title, when_to_use, version, body }] } — solo las habilidades asignadas a ESE
 * agente, copiadas al empezar la ejecución. Una sola herramienta, de solo lectura: leer_habilidad(nombre). No toca la
 * base de datos ni la red: cada lectura se apunta en <trace>/lecturas.jsonl y Teamit la guarda al acabar (skill_reads).
 */

export const SERVER_PATH = fileURLToPath(import.meta.url);
export const SERVER_NAME = 'teamit_habilidades';
export const TOOL_NAME = 'leer_habilidad';

export const TOOL_DEF = {
  name: TOOL_NAME,
  description: 'Lee entera una de tus habilidades (guías del equipo) por su nombre, tal como aparece en tu lista «Habilidades disponibles». Solo lectura.',
  inputSchema: { type: 'object', properties: { nombre: { type: 'string', description: 'El nombre de la habilidad (o su id)' } }, required: ['nombre'] },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

const fold = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[«»"'`]/g, '').replace(/\s+/g, ' ').trim();

/** Busca la habilidad por id, por nombre exacto (sin acentos ni mayúsculas) o, si solo hay una que lo contenga, por parte del nombre. */
export function findSkill(skills, asked) {
  const q = fold(asked);
  if (!q) return null;
  const exact = skills.find((s) => s.id === String(asked).trim() || fold(s.title) === q);
  if (exact) return exact;
  const partial = skills.filter((s) => fold(s.title).includes(q) || q.includes(fold(s.title)));
  return partial.length === 1 ? partial[0] : null;
}

/** El resultado de leer_habilidad para una lista de habilidades (las del agente). */
export function readSkill(skills, args) {
  const asked = String(args?.nombre ?? '').slice(0, 200);
  const s = findSkill(skills, asked);
  if (!s) {
    return {
      skill: null, asked,
      result: { isError: true, content: [{ type: 'text', text: `Habilidad no disponible: «${asked}». Solo puedes leer las tuyas: ${skills.map((x) => `«${x.title}»`).join(', ') || 'no tienes ninguna'}.` }] },
    };
  }
  const text = [`# ${s.title}`, ...(s.when_to_use ? [`Cuándo usarla: ${s.when_to_use}`] : []), '', s.body].join('\n');
  return { skill: s, asked, result: { content: [{ type: 'text', text }] } };
}

export function createServer(cfg, { write = (line) => process.stdout.write(line), log = (entry) => appendFileSync(`${cfg.trace}/lecturas.jsonl`, `${JSON.stringify(entry)}\n`) } = {}) {
  const skills = Array.isArray(cfg.skills) ? cfg.skills : [];
  const send = (msg) => write(`${JSON.stringify(msg)}\n`);
  return {
    handle(msg) {
      if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return;
      const reply = (result) => msg.id !== undefined && send({ jsonrpc: '2.0', id: msg.id, result });
      switch (msg.method) {
        case 'initialize':
          return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'teamit-habilidades', version: '1' } });
        case 'ping':
          return reply({});
        case 'tools/list':
          return reply({ tools: [TOOL_DEF] });
        case 'tools/call': {
          if (msg.params?.name !== TOOL_NAME) return reply({ isError: true, content: [{ type: 'text', text: `Herramienta desconocida: ${msg.params?.name}` }] });
          const r = readSkill(skills, msg.params?.arguments);
          try { log({ at: Date.now(), skill_id: r.skill?.id ?? null, version: r.skill?.version ?? null, asked: r.asked, found: !!r.skill }); } catch { /* el registro no rompe la lectura */ }
          return reply(r.result);
        }
        default:
          if (msg.method.startsWith('notifications/')) return undefined;
          return msg.id !== undefined && send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Método no soportado' } });
      }
    },
  };
}

function main() {
  const file = process.argv[2];
  if (!file) { process.stderr.write('uso: skills_server.js <config.json>\n'); process.exit(2); }
  const server = createServer(JSON.parse(readFileSync(file, 'utf8')));
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line) continue;
      try { server.handle(JSON.parse(line)); } catch { /* línea rota: se ignora */ }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === SERVER_PATH.toLowerCase()) main();
