import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(here, '..', 'migrations');

/**
 * Abre la base de datos. Los ajustes propios de SQLite (WAL, busy_timeout,
 * claves foraneas) viven solo aqui, en la capa de conexion.
 */
export function openDb(path = process.env.TEAMIT_DB ?? 'data/teamit.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

/** Aplica en orden las migraciones SQL que falten. */
export function migrate(db, dir = MIGRATIONS_DIR) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT NOT NULL PRIMARY KEY, applied_at BIGINT NOT NULL)',
  );
  const applied = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version),
  );
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    // Las migraciones que reconstruyen tablas necesitan claves foraneas apagadas (no se puede dentro de una transaccion).
    const noFk = sql.startsWith('-- teamit:no-fk');
    if (noFk) db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      if (noFk) {
        const bad = db.prepare('PRAGMA foreign_key_check').all();
        if (bad.length) throw new Error(`integridad referencial rota tras migrar (${bad.length} filas)`);
      }
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        file,
        Date.now(),
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`Fallo en la migración ${file}: ${err.message}`);
    } finally {
      if (noFk) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}
