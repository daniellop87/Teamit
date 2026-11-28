import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDb, migrate } from './db.js';
import { backupName, backupTo, validateBackup } from './backups.js';
import { createUser, destroyUserSessions, hashPassword, validatePassword, validateUsername } from './auth.js';

const [cmd, name, role = 'member'] = process.argv.slice(2);
const dbPath = process.env.TEAMIT_DB ?? 'data/teamit.db';

const usage = () => {
  console.log(
    'Uso: node src/cli.js create-user <usuario> [admin|member]\n' +
      '     node src/cli.js set-password <usuario>\n' +
      '     node src/cli.js backup-db [fichero]        copia consistente de la base (sin sesiones)\n' +
      '     node src/cli.js restore-db <fichero>       restaura una copia (PARA EL SERVIDOR ANTES)\n' +
      '(La contrasena sale de TEAMIT_NEW_PASSWORD o se genera.)',
  );
  process.exitCode = 1;
};

try {
  if (cmd === 'restore-db' && name) {
    // La restauracion sustituye el fichero de la base: debe hacerse con el servidor parado.
    const check = validateBackup(name);
    if (!check.ok) throw new Error(`Copia rechazada: ${check.reason}. No se ha tocado nada.`);
    mkdirSync(dirname(dbPath), { recursive: true });
    let previous = null;
    if (existsSync(dbPath)) {
      previous = `${dbPath}.antes-de-restaurar-${Date.now()}`;
      copyFileSync(dbPath, previous);
    }
    for (const ext of ['-wal', '-shm']) rmSync(dbPath + ext, { force: true });
    const tmp = `${dbPath}.restaurando`;
    copyFileSync(name, tmp);
    renameSync(tmp, dbPath);
    console.log(`Base restaurada desde ${name} (${check.migrations} migraciones).` + (previous ? ` La anterior se guardo en ${previous}.` : ''));
    console.log('Las sesiones abiertas no se restauran: todo el mundo tendra que volver a iniciar sesion.');
  } else if (cmd === 'backup-db') {
    const db = openDb(dbPath);
    migrate(db);
    const file = name ?? join(dirname(dbPath), 'backups', backupName());
    mkdirSync(dirname(file), { recursive: true });
    backupTo(db, file);
    console.log(`Copia creada: ${file}`);
  } else if (cmd === 'create-user' && name) {
    const db = openDb(dbPath);
    migrate(db);
    // La contrasena sale de TEAMIT_NEW_PASSWORD o se genera y se imprime una vez (asi no queda en el historial del shell).
    const generated = !process.env.TEAMIT_NEW_PASSWORD;
    const password = process.env.TEAMIT_NEW_PASSWORD ?? randomBytes(15).toString('base64url');
    await createUser(db, { username: name, password, role });
    console.log(`Usuario ${name} (${role}) creado.` + (generated ? ` Contrasena: ${password}` : ''));
  } else if (cmd === 'set-password' && name) {
    const db = openDb(dbPath);
    migrate(db);
    const generated = !process.env.TEAMIT_NEW_PASSWORD;
    const password = process.env.TEAMIT_NEW_PASSWORD ?? randomBytes(15).toString('base64url');
    const u = db.prepare('SELECT id FROM users WHERE username = ?').get(validateUsername(name));
    if (!u) throw new Error('Usuario no encontrado');
    validatePassword(password);
    db.prepare('UPDATE users SET password_hash = ?, disabled = 0 WHERE id = ?').run(await hashPassword(password), u.id);
    destroyUserSessions(db, u.id);
    console.log(`Contrasena de ${name} cambiada y sesiones cerradas.` + (generated ? ` Nueva: ${password}` : ''));
  } else {
    usage();
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
