import { randomBytes, randomUUID, scrypt, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const N = 16384;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
export const COOKIE = 'teamit_session';
export const ROLES = ['admin', 'member'];

export class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64, { N });
  return `scrypt$${N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, n, salt, hash] = String(stored).split('$');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scryptAsync(password, Buffer.from(salt, 'base64'), expected.length, { N: Number(n) });
  return timingSafeEqual(key, expected);
}

// Hash de relleno: se verifica contra el cuando el usuario no existe, para no revelar por tiempo si existe.
let dummy;
export async function dummyVerify(password) {
  dummy ??= await hashPassword(randomUUID());
  await verifyPassword(password, dummy);
}

export function validateUsername(v) {
  const u = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!/^[a-z0-9._-]{3,40}$/.test(u)) {
    throw new AuthError('El usuario debe tener 3-40 caracteres: letras, numeros, punto, guion o guion bajo');
  }
  return u;
}

export function validatePassword(v) {
  if (typeof v !== 'string' || v.length < 12) throw new AuthError('La contrasena debe tener al menos 12 caracteres');
  if (v.length > 200) throw new AuthError('La contrasena es demasiado larga');
  return v;
}

export async function createUser(db, { username, password, role }) {
  const u = validateUsername(username);
  validatePassword(password);
  if (!ROLES.includes(role)) throw new AuthError('role debe ser "admin" o "member"');
  if (db.prepare('SELECT 1 AS x FROM users WHERE username = ?').get(u)) throw new AuthError('Ese usuario ya existe', 409);
  const id = randomUUID();
  db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(
    id,
    u,
    await hashPassword(password),
    role,
    Date.now(),
  );
  return id;
}

export const publicUser = (u) => ({
  id: u.id,
  username: u.username,
  role: u.role,
  disabled: !!u.disabled,
  created_at: u.created_at,
  last_login_at: u.last_login_at,
});

const sha = (t) => createHash('sha256').update(t).digest('hex');

export function createSession(db, userId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    sha(token),
    userId,
    now,
    now + SESSION_MS,
  );
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now, userId);
  return token;
}

export function destroySession(db, token) {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
}

/** Cierra todas las sesiones de un usuario, salvo (opcionalmente) la del token indicado. */
export function destroyUserSessions(db, userId, exceptToken = null) {
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, exceptToken ? sha(exceptToken) : '');
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionToken(req) {
  return parseCookies(req.headers.cookie)[COOKIE] ?? null;
}

/** Usuario de la sesion de la peticion, o null si no hay sesion valida o el usuario esta desactivado. */
export function currentUser(db, req) {
  const token = sessionToken(req);
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0`,
    )
    .get(sha(token), Date.now());
  return row ?? null;
}

export function cookieHeader(token, { secure = false, clear = false } = {}) {
  const parts = [
    `${COOKIE}=${clear ? '' : token}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${clear ? 0 : SESSION_MS / 1000}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Limitador de intentos de login en memoria: bloquea tras `max` fallos dentro de la ventana. */
export function createLimiter({ max = 5, windowMs = 15 * 60 * 1000 } = {}) {
  const fails = new Map();
  const live = (key) => (fails.get(key) ?? []).filter((t) => t > Date.now() - windowMs);
  return {
    check(key) {
      if (live(key).length >= max) throw new AuthError('Demasiados intentos fallidos. Espera unos minutos.', 429);
    },
    fail(key) {
      fails.set(key, [...live(key), Date.now()]);
      // Evita que el mapa crezca sin limite con claves que ya no tienen fallos vigentes.
      if (fails.size > 1000) for (const k of fails.keys()) if (!live(k).length) fails.delete(k);
    },
    reset(key) {
      fails.delete(key);
    },
  };
}

/**
 * Si no hay usuarios, crea el primer administrador: con TEAMIT_ADMIN_USER/TEAMIT_ADMIN_PASSWORD,
 * o con una contrasena aleatoria que se imprime una sola vez.
 */
export async function ensureBootstrapAdmin(db, env = process.env, log = console.log) {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM users').get();
  if (Number(n) > 0) return null;
  const username = env.TEAMIT_ADMIN_USER ?? 'admin';
  const generated = !env.TEAMIT_ADMIN_PASSWORD;
  const password = env.TEAMIT_ADMIN_PASSWORD ?? randomBytes(15).toString('base64url');
  await createUser(db, { username, password, role: 'admin' });
  log(
    generated
      ? `Administrador creado. Usuario: ${username}  Contrasena (guardala, no se vuelve a mostrar): ${password}`
      : `Administrador "${username}" creado con la contrasena de TEAMIT_ADMIN_PASSWORD.`,
  );
  return username;
}
