import { spawn, spawnSync } from 'node:child_process';
import { agentEnv } from '../sandbox.js';

/**
 * Cliente mínimo del Model Context Protocol por stdio (JSON-RPC 2.0, un mensaje por línea).
 * Lanza el conector como un proceso hijo con un entorno mínimo (sin las claves de Teamit), le pide sus herramientas
 * y las ejecuta. No concede nada al servidor: rechaza sus peticiones (muestreo, raíces, formularios...).
 */

export class McpError extends Error {
  constructor(message, code = 'mcp') {
    super(message);
    this.code = code;
  }
}

// Lo que un programa de Windows necesita para arrancar; el resto del entorno de Teamit no pasa.
const WINDOWS_ENV = [
  'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP',
  'HOMEDRIVE', 'HOMEPATH', 'PROGRAMDATA', 'PROGRAMFILES', 'ProgramFiles(x86)', 'ProgramW6432', 'USERNAME',
  'COMPUTERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
];
export const serverEnv = (extra = {}, host = process.env) => agentEnv(host, extra, { pass: WINDOWS_ENV });

const CMD_SHIMS = new Set(['npx', 'npm', 'pnpm', 'yarn']);
const UNSAFE_FOR_CMD = /["\r\n%&|<>^`]/;

/**
 * Cómo lanzar el comando. En Windows, `npx` y compañía son ficheros .cmd y Node no los ejecuta sin una consola:
 * se pasan por cmd.exe, y solo si ningún argumento lleva caracteres que cmd interpretaría.
 */
export function resolveSpawn(command, args, platform = process.platform) {
  if (platform !== 'win32') return { file: command, args, verbatim: false };
  const lower = command.toLowerCase();
  const isShim = /\.(cmd|bat)$/.test(lower) || CMD_SHIMS.has(lower);
  if (!isShim) return { file: command, args, verbatim: false };
  for (const a of [command, ...args]) {
    if (UNSAFE_FOR_CMD.test(a)) throw new McpError(`Este argumento no se admite en un .cmd de Windows: ${a.slice(0, 60)}`, 'args');
  }
  const quote = (s) => (/\s/.test(s) ? `"${s}"` : s);
  const exe = /\.(cmd|bat)$/.test(lower) ? command : `${command}.cmd`;
  return { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${[exe, ...args].map(quote).join(' ')}"`], verbatim: true };
}

const PROTOCOL = '2025-06-18';
/** Herramientas que se leen de un conector como mucho (y páginas de tools/list). */
export const MAX_TOOLS = 1500;
const MAX_TOOL_PAGES = 60;

export class McpClient {
  constructor({ command, args = [], env = {}, cwd, timeoutMs = 20_000, maxLineBytes = 4_000_000, platform = process.platform, hostEnv = process.env }) {
    Object.assign(this, { command, args, env, cwd, timeoutMs, maxLineBytes, platform, hostEnv });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.dead = null;
  }

  async start() {
    const { file, args, verbatim } = resolveSpawn(this.command, this.args, this.platform);
    this.child = spawn(file, args, {
      cwd: this.cwd || undefined,
      env: serverEnv(this.env, this.hostEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
    });
    this.exited = new Promise((resolve) => this.child.once('close', resolve));
    this.child.on('error', (err) => this.fail(new McpError(`No se pudo ejecutar «${this.command}»: ${err.message}`, 'spawn')));
    this.child.on('exit', (code, signal) => {
      const tail = this.stderr.trim().slice(-300);
      this.fail(new McpError(`El conector se cerró (${code ?? signal})${tail ? `: ${tail}` : ''}`, 'exit'));
    });
    this.child.stdin.on('error', () => {}); // EPIPE si el proceso ya terminó: lo cuenta 'exit'
    this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this.onData(d));

    try {
      const init = await this.request('initialize', {
        protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'teamit', version: '1' },
      });
      this.serverInfo = init?.serverInfo ?? {};
      this.notify('notifications/initialized');
    } catch (err) {
      await this.close().catch(() => {}); // un arranque fallido no deja el proceso vivo
      throw err;
    }
    return this;
  }

  onData(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > this.maxLineBytes && !this.buffer.includes('\n')) {
      this.fail(new McpError('El conector devolvió una línea demasiado grande', 'size'));
      return;
    }
    let i;
    while ((i = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (!line) continue;
      if (line.length > this.maxLineBytes) { this.fail(new McpError('El conector devolvió una línea demasiado grande', 'size')); return; }
      let msg;
      try { msg = JSON.parse(line); } catch { continue; } // texto suelto en stdout (registros): se ignora
      this.onMessage(msg);
    }
  }

  onMessage(msg) {
    if (msg && msg.id !== undefined && ('result' in msg || 'error' in msg) && this.pending.has(msg.id)) {
      const { resolve, reject, timer } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      if (msg.error) reject(new McpError(String(msg.error.message ?? 'error del conector').slice(0, 500), 'rpc'));
      else resolve(msg.result);
      return;
    }
    if (msg && typeof msg.method === 'string' && msg.id !== undefined) {
      // El servidor pide algo al cliente: solo se contesta a ping; muestreo, raíces y formularios no se conceden.
      this.send(msg.method === 'ping'
        ? { jsonrpc: '2.0', id: msg.id, result: {} }
        : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'No soportado' } });
    }
  }

  send(obj) {
    if (this.dead || !this.child?.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  request(method, params, timeoutMs = this.timeoutMs) {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError(`El conector no respondió en ${Math.round(timeoutMs / 1000)} s (${method})`, 'timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  fail(err) {
    if (this.dead) return;
    this.dead = err;
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(err); }
    this.pending.clear();
  }

  /**
   * Todas las herramientas del conector (con paginación). El tope es alto a propósito: el hub de diseño tiene más de 400 y
   * con el tope antiguo (200) se perdían canales enteros (tenants, grupos, mapas) y estado_canales, y Teamit dejaba de
   * reconocerlo como hub.
   */
  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < MAX_TOOL_PAGES && tools.length < MAX_TOOLS; page++) {
      const r = await this.request('tools/list', cursor ? { cursor } : {});
      for (const t of r?.tools ?? []) if (t && typeof t.name === 'string') tools.push(t);
      cursor = r?.nextCursor;
      if (!cursor) break;
    }
    return tools.slice(0, MAX_TOOLS);
  }

  callTool(name, args, timeoutMs = this.timeoutMs) {
    return this.request('tools/call', { name, arguments: args ?? {} }, timeoutMs);
  }

  /** Cierra el conector y todo lo que haya lanzado (en Windows, el árbol de procesos). */
  async close() {
    if (!this.child) return;
    this.fail(new McpError('Conector cerrado', 'closed'));
    try { this.child.stdin.end(); } catch { /* ya cerrado */ }
    const kill = () => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return;
      if (this.platform === 'win32' && this.child.pid) spawnSync('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { windowsHide: true });
      else this.child.kill('SIGKILL');
    };
    const timer = setTimeout(kill, 1500);
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    await Promise.race([this.exited, new Promise((r) => setTimeout(r, 4000))]);
    clearTimeout(timer);
    kill();
  }
}

const MAX_RESULT = 12_000;

/** Convierte lo que devuelve una herramienta en texto: los bloques que no son texto se resumen, y se recorta. */
export function formatToolResult(result, { redact = (t) => t, limit = MAX_RESULT } = {}) {
  const parts = [];
  for (const block of result?.content ?? []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image') parts.push('[imagen omitida]');
    else if (block.type === 'audio') parts.push('[audio omitido]');
    else if (block.type === 'resource_link') parts.push(`[enlace: ${block.name ?? ''} ${block.uri ?? ''}]`.trim());
    else if (block.type === 'resource') parts.push(typeof block.resource?.text === 'string' ? block.resource.text : `[recurso: ${block.resource?.uri ?? ''}]`);
  }
  let text = parts.join('\n').trim();
  if (!text && result?.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
  text = redact(text);
  const truncated = text.length > limit;
  return { text: truncated ? `${text.slice(0, limit)}\n[...recortado: ${text.length} caracteres en total]` : text, isError: !!result?.isError, truncated };
}
