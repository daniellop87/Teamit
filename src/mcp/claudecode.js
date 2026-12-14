import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentEnv } from '../sandbox.js';
import { claudeCommand } from '../claudebin.js';
import { fromConfigServer, readJson } from './desktop.js';

/**
 * Lo que Claude Code tiene conectado en este equipo, por dos vías:
 *  1. Servidores con comando propio en su configuración (~/.claude.json): se pueden importar igual que los de Claude
 *     Desktop (Teamit los arranca, revisa sus herramientas y guarda sus credenciales en el Vault).
 *  2. Conectores de la cuenta (los de claude.ai, o servidores remotos): no tienen comando que Teamit pueda arrancar.
 *     Se le pregunta a Claude Code qué herramientas tiene y los agentes las usan a través de él.
 */

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function claudeCodeConfigFile({ env = process.env, home = homedir() } = {}) {
  return env.TEAMIT_CLAUDE_CODE_CONFIG ?? join(home, '.claude.json');
}

/** Servidores MCP con comando que hay en la configuración de Claude Code. Nunca lanza. */
export function scanClaudeCode(opts = {}) {
  const file = opts.file ?? claudeCodeConfigFile(opts);
  const warnings = [];
  const candidates = [];
  if (!existsSync(file)) return { file, found: false, candidates, warnings };
  const config = readJson(file, warnings);
  const seen = new Set();
  const add = (name, spec, where) => {
    const c = fromConfigServer(String(name), spec, { source: 'claude-code', prefix: 'cc', remote: false });
    if (!c.importable) return; // los remotos se usan como conectores de la cuenta
    const sig = JSON.stringify([c.name, c.command, c.args]);
    if (seen.has(sig)) return;
    seen.add(sig);
    if (seen.size > 1 && candidates.some((x) => x.key === c.key)) c.key = `${c.key}:${seen.size}`;
    c.description = where;
    candidates.push(c);
  };
  for (const [name, spec] of Object.entries(isObject(config?.mcpServers) ? config.mcpServers : {}).slice(0, 100)) add(name, spec, 'Configurado en Claude Code (para todos los proyectos)');
  for (const [path, project] of Object.entries(isObject(config?.projects) ? config.projects : {}).slice(0, 300)) {
    for (const [name, spec] of Object.entries(isObject(project?.mcpServers) ? project.mcpServers : {}).slice(0, 50)) add(name, spec, `Configurado en Claude Code para ${String(path).slice(-60)}`);
  }
  return { file, found: true, candidates: candidates.slice(0, 200), warnings };
}

const normalize = (name) => String(name).replace(/[^A-Za-z0-9_-]/g, '_');

/** Reparte los nombres mcp__servidor__herramienta entre los servidores que Claude Code dice tener. */
export function groupAccountTools(servers, tools) {
  const list = servers
    .filter((s) => s && typeof s.name === 'string' && s.name)
    .map((s) => ({ name: normalize(s.name), title: String(s.name).replace(/^claude[._ ]ai[._ ]/i, '').replace(/_/g, ' ').trim() || s.name, status: String(s.status ?? ''), tools: [] }))
    .sort((a, b) => b.name.length - a.name.length); // el prefijo más largo gana (nombres que empiezan igual)
  for (const t of tools) {
    if (typeof t !== 'string' || !t.startsWith('mcp__')) continue;
    const srv = list.find((s) => t.startsWith(`mcp__${s.name}__`));
    if (srv) srv.tools.push(t.slice(`mcp__${srv.name}__`.length));
  }
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Pregunta a Claude Code qué conectores y herramientas tiene con su propia configuración y su cuenta.
 * Arranca `claude -p`, lee el primer mensaje (la lista de herramientas) y lo corta antes de que piense nada.
 */
export function discoverAccount({ bin = claudeCommand(), cwd, env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (cwd) mkdirSync(cwd, { recursive: true });
    let child;
    try {
      // MCP_CONNECTION_NONBLOCKING=false: que Claude Code espere a conectar los conectores (los de claude.ai tardan unos
      // segundos) antes de informar. Si no, salen «pending» y sin herramientas, y parecía que Microsoft 365 no existía.
      const childEnv = { ...agentEnv(env), MCP_CONNECTION_NONBLOCKING: 'false' };
      child = spawn(bin.file, [...bin.args, '-p', 'ok', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan', '--tools', ''], { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(new Error(`No se pudo arrancar Claude Code: ${err.message}`));
      return;
    }
    let buffer = '', stderr = '', done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ya terminó */ }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('Claude Code no contestó a tiempo')), timeoutMs);
    child.on('error', (err) => finish(reject, new Error(err.code === 'ENOENT' ? 'No encuentro Claude Code en este equipo (el programa «claude»). Instálalo o indica su ruta con TEAMIT_CLAUDE_BIN.' : `No se pudo arrancar Claude Code: ${err.message}`)));
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    child.stdout.on('data', (d) => {
      buffer += d;
      if (buffer.length > 8_000_000) { finish(reject, new Error('Claude Code devolvió demasiados datos')); return; }
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === 'system' && msg.subtype === 'init') {
          const servers = groupAccountTools(Array.isArray(msg.mcp_servers) ? msg.mcp_servers : [], Array.isArray(msg.tools) ? msg.tools : []);
          finish(resolve, { servers, version: String(msg.claude_code_version ?? '') });
          return;
        }
      }
    });
    child.on('close', () => finish(reject, new Error(`Claude Code terminó sin informar de sus herramientas. ${stderr.trim().slice(-300)}`)));
  });
}
