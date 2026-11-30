import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');

/**
 * Copia consistente de la base de datos en caliente (VACUUM INTO) sin las sesiones abiertas.
 * Aun asi contiene hashes de contrasenas y todos los datos: tratala como secreta (se crea con permisos 0600).
 */
export function backupTo(db, file) {
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const copy = new DatabaseSync(file);
  try {
    copy.exec('DELETE FROM sessions');
    copy.exec('VACUUM');
  } finally {
    copy.close();
  }
  chmodSync(file, 0o600);
  return file;
}

export const backupName = (d) => `teamit-${stamp(d)}.db`;

export function listBackups(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^teamit-\d{8}-\d{6}\.db$/.test(f))
    .map((f) => ({ file: f, path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs, size: statSync(join(dir, f)).size }))
    .sort((a, b) => b.mtime - a.mtime);
}

/** Conserva solo las `keep` copias mas recientes. Devuelve cuantas borro. */
export function pruneBackups(dir, keep) {
  const old = listBackups(dir).slice(Math.max(keep, 1));
  for (const b of old) unlinkSync(b.path);
  return old.length;
}

/**
 * Copias automaticas: una al arrancar si la ultima es mas antigua que `everyMs`, y luego se comprueba cada 10 min.
 * Desactivadas con everyMs <= 0. Devuelve { stop, last } (last = fecha en ms de la ultima copia).
 */
export function startBackups(db, { dir, everyMs, keep = 7, log = () => {} }) {
  if (!(everyMs > 0)) return { stop() {}, last: () => null };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const check = () => {
    const latest = listBackups(dir)[0];
    if (latest && Date.now() - latest.mtime < everyMs) return;
    try {
      const f = backupTo(db, join(dir, backupName()));
      const pruned = pruneBackups(dir, keep);
      log(`Copia de seguridad creada: ${f}${pruned ? ` (${pruned} antiguas borradas)` : ''}`);
    } catch (err) {
      log(`Fallo al crear la copia de seguridad: ${err.message}`);
    }
  };
  check();
  const timer = setInterval(check, 10 * 60_000);
  timer.unref();
  return { stop: () => clearInterval(timer), last: () => listBackups(dir)[0]?.mtime ?? null };
}

/** Comprueba que un fichero es una base de Teamit valida y entera antes de restaurarla. */
export function validateBackup(file) {
  let d;
  try {
    d = new DatabaseSync(file, { readOnly: true });
    const ok = d.prepare('PRAGMA integrity_check').get().integrity_check === 'ok';
    const hasMigrations = !!d.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'schema_migrations'").get();
    const n = hasMigrations ? Number(d.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n) : 0;
    if (!ok) return { ok: false, reason: 'la base esta danada (integrity_check)' };
    if (!hasMigrations || n === 0) return { ok: false, reason: 'no parece una base de Teamit' };
    return { ok: true, migrations: n };
  } catch (err) {
    return { ok: false, reason: `no es una base SQLite valida (${err.message})` };
  } finally {
    d?.close();
  }
}
