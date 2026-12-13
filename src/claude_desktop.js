// Conectar un MCP de Teamit con Claude Desktop sin que nadie vea el código: Teamit crea el código del grupo, lo guarda en
// un fichero suyo (data/mcp/<grupo>.token) y añade a claude_desktop_config.json una entrada que arranca el puente
// (mcp/teamit-bridge.mjs) con el node de Teamit, la dirección del MCP y la RUTA de ese fichero. El código nunca va en la
// configuración, ni a la pantalla, ni a los registros.
//
// La configuración de Claude Desktop se toca con cuidado: copia de seguridad con fecha antes de cambiarla, solo se añade o
// se cambia nuestra entrada dentro de «mcpServers» (las demás quedan igual), si ya está igual no se escribe nada, y si el
// fichero no se entiende no se toca. Lo usan el botón «Conectar con Claude Desktop» y scripts/conectar-claude-desktop.mjs.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopDir } from './mcp/desktop.js';
import { createGroupToken } from './mcp_tokens.js';
import { logEvent } from './events.js';

const here = dirname(fileURLToPath(import.meta.url));
export const BRIDGE_PATH = resolve(here, '..', 'mcp', 'teamit-bridge.mjs');
export const SERVER_NAMES = { habilidades: 'teamit-habilidades' };
export const MCP_PATHS = { habilidades: '/mcp/habilidades' };

export class DesktopConfigError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

/** El fichero de configuración de Claude Desktop (TEAMIT_CLAUDE_DESKTOP_CONFIG o TEAMIT_CLAUDE_DESKTOP_DIR para pruebas). */
export function desktopConfigFile({ env = process.env } = {}) {
  if (env.TEAMIT_CLAUDE_DESKTOP_CONFIG) return env.TEAMIT_CLAUDE_DESKTOP_CONFIG;
  const dir = desktopDir({ env });
  if (!dir) throw new DesktopConfigError('No sé dónde guarda Claude Desktop su configuración en este sistema', 400);
  return join(dir, 'claude_desktop_config.json');
}

/** Dónde guarda Teamit el código de un grupo (junto a su base de datos, en su carpeta de datos). */
export const tokenFileFor = (dataDir, grupo) => join(dataDir, 'mcp', `${grupo}.token`);

/** La entrada de «mcpServers»: el node de Teamit con el puente, la dirección y la ruta del fichero del código. */
export const bridgeEntry = ({ nodePath, bridgePath = BRIDGE_PATH, url, tokenFile }) => ({ command: nodePath, args: [bridgePath, '--url', url, '--token-file', tokenFile] });

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const stamp = (now) => { const d = new Date(now); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

function writeAtomic(file, text, mode) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.teamit-tmp`;
  writeFileSync(tmp, text, mode ? { mode } : undefined);
  renameSync(tmp, file);
}

/**
 * Añade o cambia `name` en «mcpServers» de `file` sin tocar nada más. Antes de cambiarlo, copia de seguridad con fecha
 * (claude_desktop_config.json.teamit-AAAAMMDD-HHMMSS.bak). Si ya está igual, no escribe nada.
 * Devuelve { file, created, changed, backup, servers } (servers: los nombres que hay, para comprobar que no se perdió ninguno).
 */
export function mergeDesktopConfig(file, name, entry, { now = Date.now() } = {}) {
  let config = {};
  let raw = null;
  if (existsSync(file)) {
    raw = readFileSync(file, 'utf8');
    const text = raw.replace(/^﻿/, '').trim();
    if (text) {
      try { config = JSON.parse(text); } catch { throw new DesktopConfigError(`No entiendo ${file} (no es JSON válido): no lo he tocado. Arréglalo o vacíalo y vuelve a intentarlo.`); }
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new DesktopConfigError(`${file} no tiene la forma esperada (un objeto JSON): no lo he tocado.`);
  }
  if (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers))) {
    throw new DesktopConfigError(`«mcpServers» de ${file} no es un objeto: no lo he tocado.`);
  }
  const servers = { ...(config.mcpServers ?? {}) };
  if (same(servers[name], entry)) return { file, created: false, changed: false, backup: null, servers: Object.keys(servers) };
  let backup = null;
  if (raw !== null) {
    backup = `${file}.teamit-${stamp(now)}.bak`;
    if (existsSync(backup)) backup = `${file}.teamit-${stamp(now)}-${now % 1000}.bak`;
    copyFileSync(file, backup);
  }
  const next = { ...config, mcpServers: { ...servers, [name]: entry } };
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return { file, created: raw === null, changed: true, backup, servers: Object.keys(next.mcpServers) };
}

/** ¿Está ya en Claude Desktop? (sin el código: solo si la entrada existe y apunta a este Teamit). */
export function desktopStatus({ grupo = 'habilidades', configFile, url = null, tokenFile = null } = {}) {
  const name = SERVER_NAMES[grupo];
  let entry = null;
  let readable = true;
  try { if (existsSync(configFile)) entry = JSON.parse(readFileSync(configFile, 'utf8').replace(/^﻿/, '') || '{}')?.mcpServers?.[name] ?? null; } catch { readable = false; }
  const args = Array.isArray(entry?.args) ? entry.args : [];
  return {
    grupo, server: name, config_file: configFile, config_exists: existsSync(configFile), config_readable: readable, connected: !!entry,
    points_here: !!entry && (url ? args.includes(url) : true) && (tokenFile ? args.includes(tokenFile) : true), token_file_exists: tokenFile ? existsSync(tokenFile) : null,
  };
}

/**
 * Conecta un grupo con Claude Desktop: código nuevo (el anterior deja de valer), escrito en su fichero, y la entrada del
 * puente en la configuración. Devuelve lo que se hizo, NUNCA el código. Claude Desktop tiene que reiniciarse para verlo.
 */
export function connectClaudeDesktop(db, { grupo = 'habilidades', who, url, dataDir, configFile, nodePath = process.execPath, bridgePath = BRIDGE_PATH, now = Date.now() } = {}) {
  const name = SERVER_NAMES[grupo];
  if (!name) throw new DesktopConfigError(`Grupo desconocido: ${String(grupo).slice(0, 40)}`, 400);
  if (!url || !dataDir || !configFile) throw new DesktopConfigError('Faltan la dirección, la carpeta de datos o el fichero de configuración', 400);
  if (!existsSync(bridgePath)) throw new DesktopConfigError(`No encuentro el puente (${bridgePath}): vuelve a instalar Teamit`, 500);
  const tokenFile = tokenFileFor(dataDir, grupo);
  const entry = bridgeEntry({ nodePath, bridgePath, url, tokenFile });
  // Primero se comprueba que la configuración se puede tocar (si no, no se crea ningún código).
  if (existsSync(configFile)) {
    try { const c = JSON.parse(readFileSync(configFile, 'utf8').replace(/^﻿/, '').trim() || '{}'); if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(); }
    catch { throw new DesktopConfigError(`No entiendo ${configFile} (no es JSON válido): no lo he tocado.`); }
  }
  const token = createGroupToken(db, grupo, who, { now });
  writeAtomic(tokenFile, `${token}\n`, 0o600);
  const merged = mergeDesktopConfig(configFile, name, entry, { now });
  logEvent(db, { actor: `user:${who?.user ?? 'desconocido'}`, type: 'claude_desktop_connected', entity_type: 'mcp', entity_id: grupo, detail: { via: who?.via ?? 'ui', config_file: configFile, changed: merged.changed, backup: merged.backup } });
  return { grupo, server: name, url, config_file: configFile, token_file: tokenFile, created: merged.created, changed: merged.changed, backup: merged.backup, servers: merged.servers, restart_claude_desktop: true };
}
