import { existsSync } from 'node:fs';
import nodePath from 'node:path';
import { agentEnv, loadSandboxConfig } from './sandbox.js';

/**
 * Entorno para las consultas rápidas a Claude Code (versión, sesión): el mismo que ven los agentes, para que la respuesta
 * sea la que ellos tendrán, y sin las claves del servidor (TEAMIT_*, vault...), que Claude Code no necesita.
 */
export function claudeEnv(env = process.env) {
  let pass = [];
  try { pass = loadSandboxConfig(env).pass; } catch { /* configuración inválida: el arranque ya lo avisa */ }
  return agentEnv(env, {}, { pass });
}

/**
 * Cómo arrancar Claude Code en este equipo: { file, args } (args van delante de los de cada llamada).
 * En Linux y macOS basta con `claude`. En Windows no: Node no puede ejecutar directamente un `claude.cmd` (la forma en
 * que lo instala npm), así que se busca el ejecutable real: primero `claude.exe` (instalador nativo) y, si solo está
 * el `.cmd` de npm, el `cli.js` que hay detrás, que se arranca con el mismo Node que ejecuta Teamit. Además de la ruta
 * del sistema mira dónde lo dejan el instalador nativo (~\.local\bin), npm (%APPDATA%\npm) y WinGet.
 * TEAMIT_CLAUDE_BIN manda sobre todo lo demás.
 */
export function claudeCommand({ env = process.env, platform = process.platform, exists = existsSync, node = process.execPath } = {}) {
  const P = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const viaShim = (cmd) => {
    const cli = P.join(P.dirname(cmd), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    return exists(cli) ? { file: node, args: [cli] } : null;
  };
  const custom = env.TEAMIT_CLAUDE_BIN;
  // Un script de Node (un `cli.js` indicado a mano) se arranca con Node: en Windows un `.js` no es ejecutable.
  if (custom && /\.[cm]?js$/i.test(custom)) return { file: node, args: [custom] };
  if (custom) return (platform === 'win32' && /\.(cmd|bat)$/i.test(custom) && viaShim(custom)) || { file: custom, args: [] };
  if (platform !== 'win32') return { file: 'claude', args: [] };

  const home = env.USERPROFILE ?? '';
  const dirs = [
    ...String(env.PATH ?? env.Path ?? '').split(';'),
    ...(home ? [P.join(home, '.local', 'bin')] : []),
    ...(env.APPDATA ? [P.join(env.APPDATA, 'npm')] : []),
    // Instalado con WinGet: el enlace queda aquí aunque Teamit arrancara antes de que se actualizara la ruta del sistema.
    ...(env.LOCALAPPDATA ? [P.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links')] : []),
  ].map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const d of dirs) if (exists(P.join(d, 'claude.exe'))) return { file: P.join(d, 'claude.exe'), args: [] };
  for (const d of dirs) {
    const shim = P.join(d, 'claude.cmd');
    if (exists(shim)) { const r = viaShim(shim); if (r) return r; }
  }
  return { file: 'claude', args: [] };
}
