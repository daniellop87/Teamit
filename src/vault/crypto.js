import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class VaultError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Clave maestra: base64 de 32 bytes. */
export function parseKey(b64) {
  const key = Buffer.from(String(b64).trim(), 'base64');
  if (key.length !== 32) throw new VaultError('La clave maestra del vault no es valida: debe ser base64 de 32 bytes');
  return key;
}

export const newKey = () => randomBytes(32).toString('base64');
export const keyId = (key) => createHash('sha256').update(key).digest('hex').slice(0, 8);

/** Cifra con AES-256-GCM. `aad` (id y version) viaja autenticado: un valor no se puede mover a otro secreto. */
export function seal(key, plaintext, aad) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

export function open(key, { iv, tag, ct }, aad) {
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]);
  } catch {
    throw new VaultError('No se pudo descifrar: clave incorrecta o dato manipulado', 500);
  }
}

/**
 * De donde sale la clave maestra, por orden: TEAMIT_VAULT_KEY (base64), TEAMIT_VAULT_KEY_FILE (ruta) o, si no hay
 * ninguna, un fichero propio (<dir>/vault.key) que se crea con permisos 0600 la primera vez.
 * Lo recomendable es guardar la clave FUERA del servidor de datos (gestor de secretos, variable de entorno del
 * servicio): quien tenga la base del vault pero no la clave no puede leer nada.
 */
export function loadKey({ env = process.env, dir }) {
  if (env.TEAMIT_VAULT_KEY) return { key: parseKey(env.TEAMIT_VAULT_KEY), source: 'env', warnings: [] };
  const warnings = [];
  const file = env.TEAMIT_VAULT_KEY_FILE ?? join(dir, 'vault.key');
  if (existsSync(file)) {
    if (process.platform !== 'win32' && statSync(file).mode & 0o077) warnings.push(`El fichero de la clave (${file}) es legible por otros usuarios: chmod 600`);
    return { key: parseKey(readFileSync(file, 'utf8')), source: env.TEAMIT_VAULT_KEY_FILE ? 'file' : 'auto-file', path: file, warnings };
  }
  if (env.TEAMIT_VAULT_KEY_FILE) throw new VaultError(`TEAMIT_VAULT_KEY_FILE apunta a un fichero que no existe: ${file}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, newKey() + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return {
    key: parseKey(readFileSync(file, 'utf8')),
    source: 'auto-file',
    path: file,
    created: true,
    warnings: [`Clave maestra generada en ${file}. Guardala tambien FUERA de este servidor: sin ella los secretos no se pueden recuperar.`],
  };
}
