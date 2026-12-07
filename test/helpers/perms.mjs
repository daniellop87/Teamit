import assert from 'node:assert/strict';
import { statSync } from 'node:fs';

// Los permisos 0600/0700 solo existen en Linux y macOS. En Windows no hay bits de permisos: los ficheros heredan la lista de
// acceso de su carpeta, y la de datos de Teamit esta dentro del perfil del usuario. Alli estas comprobaciones no dicen nada.
export const POSIX = process.platform !== 'win32';

export function assertMode(file, mode, message) {
  if (POSIX) assert.equal(statSync(file).mode & 0o777, mode, message ?? file);
}
