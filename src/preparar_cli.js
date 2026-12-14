// `node src/cli.js preparar-equipo [--dry-run]`: lo mismo que el botón «Poner el equipo a trabajar».
// Con Teamit en marcha se lo pide al servidor (para no escribir en la base a la vez que él): le pide un código de un solo uso,
// que el servidor deja en <data>/mcp/preparar-equipo.token; lo lee, lo manda en la cabecera y borra el fichero. El código
// nunca se imprime. Con Teamit parado, lo hace directamente sobre la base.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readSettingsFile } from './appmode.js';
import { PREP_HEADER, prepTokenFile } from './api_equipo.js';
import { formatReport, prepareTeam } from './preparar_equipo.js';

/** Dónde están los datos: TEAMIT_DB; si no, data/teamit.db; y en Windows, la carpeta de Teamit instalado. */
export function locateData(env = process.env) {
  if (env.TEAMIT_DB) return { dbPath: env.TEAMIT_DB, dataDir: dirname(env.TEAMIT_DB) };
  const rel = 'data/teamit.db';
  if (existsSync(rel)) return { dbPath: rel, dataDir: 'data' };
  if (env.LOCALAPPDATA) {
    const installed = join(env.LOCALAPPDATA, 'Teamit', 'data', 'teamit.db');
    if (existsSync(installed)) return { dbPath: installed, dataDir: dirname(installed) };
  }
  return { dbPath: rel, dataDir: 'data' };
}

const portOf = (env, dataDir) => Number(env.PORT || readSettingsFile(env.TEAMIT_SETTINGS_FILE ?? join(dataDir, 'ajustes.json')).port || 3000);

/**
 * Ejecuta la orden. Devuelve { code, text, via } (via: 'servidor' o 'directo'). Las dependencias se pueden sustituir en las
 * pruebas: fetch (para hablar con el servidor) y direct (lo que se hace con el servidor parado).
 */
export async function runPrepareCli({ args = [], env = process.env, fetchImpl = fetch, direct = null } = {}) {
  const dry = args.includes('--dry-run') || args.includes('--simular');
  const { dbPath, dataDir } = locateData(env);
  const base = `http://127.0.0.1:${portOf(env, dataDir)}`;
  let up = false;
  try {
    const r = await fetchImpl(`${base}/api/health`, { signal: AbortSignal.timeout(3000) });
    up = r.ok && (await r.json())?.app === 'teamit';
  } catch { up = false; }

  if (up) {
    const mint = await fetchImpl(`${base}/api/equipo/preparar/codigo`, { method: 'POST' });
    const m = await mint.json().catch(() => ({}));
    if (!mint.ok) return { code: 1, via: 'servidor', text: `Teamit no ha dado el código: ${m.error ?? mint.status}` };
    // El fichero se busca primero en la carpeta de datos que encuentra la propia orden (no depende de la carpeta actual) y,
    // si no está ahí, en la ruta que da el servidor (las versiones antiguas la daban relativa a SU carpeta actual).
    const own = resolve(prepTokenFile(dataDir));
    const given = typeof m.file === 'string' && m.file ? [isAbsolute(m.file) ? m.file : resolve(m.file)] : [];
    const candidates = [...new Set([own, ...given])];
    let token = '';
    let file = '';
    let lastErr = null;
    for (const f of candidates) {
      try { token = readFileSync(f, 'utf8').trim(); file = f; break; } catch (e) { lastErr = e; }
    }
    if (!file) {
      return { code: 1, via: 'servidor', text: `No se puede leer el código (${candidates.join(' ni ')}): ejecuta esta orden con el mismo usuario de Windows que Teamit, o di dónde está la base con TEAMIT_DB. ${lastErr?.code ?? ''}`.trim() };
    }
    try {
      const r = await fetchImpl(`${base}/api/equipo/preparar`, {
        method: 'POST', headers: { 'content-type': 'application/json', [PREP_HEADER]: token }, body: JSON.stringify({ dry_run: dry }),
      });
      const report = await r.json().catch(() => ({}));
      if (!r.ok) return { code: 1, via: 'servidor', text: `No se pudo: ${report.error ?? r.status}` };
      return { code: 0, via: 'servidor', text: formatReport(report), report };
    } finally {
      token = '';
      try { rmSync(file, { force: true }); } catch { /* el servidor ya lo borró */ }
    }
  }

  // Teamit parado: directamente sobre la base.
  const run = direct ?? (async () => {
    const { openDb, migrate } = await import('./db.js');
    const { openVault } = await import('./vault/vault.js');
    if (!existsSync(dbPath)) throw new Error(`No hay base de datos en ${dbPath}: arranca Teamit una vez o di dónde está con TEAMIT_DB`);
    const db = openDb(dbPath);
    migrate(db);
    const vaultDir = env.TEAMIT_VAULT_DIR ?? join(dirname(dbPath), 'vault');
    let vault = null;
    try { vault = existsSync(vaultDir) ? openVault({ dir: vaultDir, env }) : null; } catch { vault = null; }
    const admin = db.prepare("SELECT username FROM users WHERE disabled = 0 AND role = 'admin' ORDER BY created_at LIMIT 1").get();
    return prepareTeam(db, vault, { dryRun: dry, author: `${admin?.username ?? 'Teamit'} (preparar equipo)`, env, settingsFile: env.TEAMIT_SETTINGS_FILE ?? join(dirname(dbPath), 'ajustes.json') });
  });
  const report = await run();
  return { code: 0, via: 'directo', text: `(Teamit no está en marcha: se ha hecho directamente sobre ${dbPath})\n${formatReport(report)}`, report };
}
