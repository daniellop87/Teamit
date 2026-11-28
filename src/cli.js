import { randomBytes } from 'node:crypto';
import { openDb, migrate } from './db.js';
import { createUser, destroyUserSessions, hashPassword, validatePassword, validateUsername } from './auth.js';

const [cmd, name, role = 'member'] = process.argv.slice(2);
const db = openDb();
migrate(db);

// La contrasena sale de TEAMIT_NEW_PASSWORD o se genera y se imprime una vez (asi no queda en el historial del shell).
const generated = !process.env.TEAMIT_NEW_PASSWORD;
const password = process.env.TEAMIT_NEW_PASSWORD ?? randomBytes(15).toString('base64url');

try {
  if (cmd === 'create-user' && name) {
    await createUser(db, { username: name, password, role });
    console.log(`Usuario ${name} (${role}) creado.` + (generated ? ` Contrasena: ${password}` : ''));
  } else if (cmd === 'set-password' && name) {
    const u = db.prepare('SELECT id FROM users WHERE username = ?').get(validateUsername(name));
    if (!u) throw new Error('Usuario no encontrado');
    validatePassword(password);
    db.prepare('UPDATE users SET password_hash = ?, disabled = 0 WHERE id = ?').run(await hashPassword(password), u.id);
    destroyUserSessions(db, u.id);
    console.log(`Contrasena de ${name} cambiada y sesiones cerradas.` + (generated ? ` Nueva: ${password}` : ''));
  } else {
    console.log(
      'Uso: node src/cli.js create-user <usuario> [admin|member]\n     node src/cli.js set-password <usuario>\n(La contrasena sale de TEAMIT_NEW_PASSWORD o se genera.)',
    );
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
