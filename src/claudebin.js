import { existsSync } from 'node:fs';
import nodePath from 'node:path';

/**
 * Cómo arrancar Claude Code en este equipo: { file, args } (args van delante de los de cada llamada).
 * En Linux y macOS basta con `claude`. En Windows no: Node no puede ejecutar directamente un `claude.cmd` (la forma en
 * que lo instala npm), así que se busca el ejecutable real: primero `claude.exe` (instalador nativo) y, si solo está
 * el `.cmd` de npm, el `cli.js` que hay detrás, que se arranca con el mismo Node que ejecuta Teamit.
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
  ].map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const d of dirs) if (exists(P.join(d, 'claude.exe'))) return { file: P.join(d, 'claude.exe'), args: [] };
  for (const d of dirs) {
    const shim = P.join(d, 'claude.cmd');
    if (exists(shim)) { const r = viaShim(shim); if (r) return r; }
  }
  return { file: 'claude', args: [] };
}
