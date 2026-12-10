#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserRefused, BrowserSession } from './session.js';
import { READ_TOOLS, WRITE_TOOLS } from './policy.js';

/**
 * Servidor MCP del Navegador (stdio, JSON-RPC 2.0, un mensaje por línea). Lo arranca Claude Code para un agente:
 *   node src/browser/server.js <config.json>
 * config.json (sin secretos): { allow, profile, trace, mode, executable, headless, logins: [{ name, env: { campo: VARIABLE } }] }
 * Los valores de las credenciales llegan solo como variables de entorno del proceso: nunca en la configuración ni en
 * la línea de órdenes, y nunca se devuelven al agente.
 */

export const SERVER_PATH = fileURLToPath(import.meta.url);

export const TOOL_DEFS = {
  navegar: {
    description: 'Abre una página web (http o https) en el navegador del proyecto. Solo se puede ir a los destinos que permite el proyecto; lo demás se bloquea.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Dirección completa, p. ej. https://portal.ejemplo.com/estado' } }, required: ['url'] },
  },
  leer_pagina: {
    description: 'Devuelve el texto visible de la página abierta y sus elementos (enlaces, campos, botones) con una referencia [eN] para usarla después.',
    inputSchema: { type: 'object', properties: { max_caracteres: { type: 'integer', description: 'Máximo de texto (por defecto 12000)' } } },
  },
  captura: {
    description: 'Hace una captura de la página abierta (queda guardada con la ejecución para que una persona vea lo que viste).',
    inputSchema: { type: 'object', properties: {} },
  },
  seguir_enlace: {
    description: 'Abre el destino de un enlace de la página por su referencia [eN] (no lo pulsa: solo navega a su dirección).',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] },
  },
  atras: {
    description: 'Vuelve a la página anterior.',
    inputSchema: { type: 'object', properties: {} },
  },
  iniciar_sesion: {
    description: 'Inicia sesión en una web con una credencial del Vault (por su nombre). Tú nunca ves la contraseña.',
    inputSchema: { type: 'object', properties: { credencial: { type: 'string', description: 'Nombre de la credencial (tipo web_login)' } }, required: ['credencial'] },
  },
  actuar: {
    description: 'Hace cambios en la web: rellenar campos, elegir opciones, marcar, pulsar botones y enviar formularios. pasos = [{accion: rellenar|seleccionar|marcar|desmarcar|pulsar|enviar|esperar, ref ([eN] de leer_pagina) u objetivo (nombre, etiqueta o texto del elemento; o css=selector), valor}].',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Página donde empezar (opcional si ya está abierta)' },
        pasos: { type: 'array', items: { type: 'object' } },
        credencial: { type: 'string', description: 'Opcional: credencial (web_login) con la que iniciar sesión antes' },
      },
      required: ['pasos'],
    },
  },
};

export function toolList(mode) {
  const names = mode === 'write' ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS;
  return names.map((name) => ({
    name, description: TOOL_DEFS[name].description, inputSchema: TOOL_DEFS[name].inputSchema,
    annotations: { readOnlyHint: !WRITE_TOOLS.includes(name), destructiveHint: false, openWorldHint: true },
  }));
}

/** Lee la configuración y las credenciales (de las variables de entorno que nombra). */
export function loadConfig(file, env = process.env) {
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  const logins = (cfg.logins ?? []).map((l) => {
    const v = (k) => (l.env?.[k] ? env[l.env[k]] : undefined);
    return { name: l.name, login_url: v('login_url'), username: v('username'), password: v('password'), username_field: v('username_field') ?? 'username', password_field: v('password_field') ?? 'password' };
  }).filter((l) => l.login_url && l.username && l.password);
  return { ...cfg, logins };
}

export function createServer(session, { write = (line) => process.stdout.write(line) } = {}) {
  const send = (msg) => write(`${JSON.stringify(msg)}\n`);
  const tools = toolList(session.mode);
  let queue = Promise.resolve();

  async function call(name, args) {
    if (!tools.some((t) => t.name === name)) {
      return { isError: true, content: [{ type: 'text', text: WRITE_TOOLS.includes(name) ? 'Esta acción necesita aprobación: propónla en un bloque ```cambios.' : `Herramienta desconocida: ${name}` }] };
    }
    try {
      const out = await session[name](args ?? {});
      if (out && typeof out === 'object' && out.image) {
        return { content: [{ type: 'text', text: session.redact(out.text) }, { type: 'image', data: out.image, mimeType: 'image/jpeg' }] };
      }
      return { content: [{ type: 'text', text: session.redact(out) }] };
    } catch (err) {
      const msg = err instanceof BrowserRefused ? err.message : `Error del navegador: ${err.message}`;
      return { isError: true, content: [{ type: 'text', text: session.redact(msg) }] };
    }
  }

  return {
    async handle(msg) {
      if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return;
      const reply = (result) => msg.id !== undefined && send({ jsonrpc: '2.0', id: msg.id, result });
      const error = (code, message) => msg.id !== undefined && send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
      switch (msg.method) {
        case 'initialize':
          return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'teamit-navegador', version: '1' } });
        case 'ping':
          return reply({});
        case 'tools/list':
          return reply({ tools });
        case 'tools/call': {
          // Un navegador, una pestaña: las llamadas se hacen de una en una.
          const p = queue.then(() => call(msg.params?.name, msg.params?.arguments));
          queue = p.catch(() => {});
          return reply(await p);
        }
        default:
          if (msg.method.startsWith('notifications/')) return undefined;
          return error(-32601, 'Método no soportado');
      }
    },
  };
}

async function main() {
  const file = process.argv[2];
  if (!file) { process.stderr.write('uso: server.js <config.json>\n'); process.exit(2); }
  const cfg = loadConfig(file);
  const session = new BrowserSession({
    executable: cfg.executable, profile: cfg.profile, allow: cfg.allow ?? [], trace: cfg.trace, mode: cfg.mode === 'write' ? 'write' : 'read',
    logins: cfg.logins, headless: cfg.headless !== false, maxSteps: cfg.max_steps ?? 80,
  });
  const server = createServer(session);
  let buffer = '';
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await session.close().catch(() => {});
    process.exit(0);
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      server.handle(msg).catch((err) => process.stderr.write(`navegador: ${err.message}\n`));
    }
  });
  process.stdin.on('end', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === SERVER_PATH.toLowerCase()) main();
