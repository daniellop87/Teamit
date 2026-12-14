// «Poner el equipo a trabajar» por la API: el botón (un administrador con sesión) y la línea de órdenes
// (`node src/cli.js preparar-equipo`), que no tiene sesión. Para ella, el servidor deja un código de UN solo uso, válido dos
// minutos, en un fichero de la carpeta de datos (<data>/mcp/preparar-equipo.token, solo para el usuario de Windows que corre
// Teamit): quien puede leer ese fichero ya puede leer la base de datos. Del código solo se guarda la huella, en memoria; nunca
// se registra ni se devuelve (la respuesta solo dice dónde está el fichero). Pedirlo y usarlo, solo desde este equipo y sin
// Origin (no lo puede hacer una página web).
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isLoopback, sameToken } from './appmode.js';
import { loadSandboxConfig } from './sandbox.js';
import { prepNeeded, prepareTeam } from './preparar_equipo.js';

export const PREP_TOKEN_TTL_MS = 2 * 60_000;
export const PREP_HEADER = 'x-teamit-preparar';
export const prepTokenFile = (dataDir) => join(dataDir, 'mcp', 'preparar-equipo.token');
const hash = (t) => createHash('sha256').update(String(t)).digest('hex');

/**
 * Carpeta de datos del servidor: la de la base de datos (donde también están ajustes.json y mcp/). Siempre absoluta: la línea
 * de órdenes corre con otra carpeta actual y una ruta relativa («data\\mcp\\…») no le sirve.
 */
export const dataDirOf = (app, env = process.env) => resolve(app?.dataDir ?? (app?.settingsFile ? dirname(app.settingsFile) : dirname(env.TEAMIT_DB ?? 'data/teamit.db')));

const local = (req) => !req.headers.origin && isLoopback(req.socket.remoteAddress);

/** Quién firma lo que hace la línea de órdenes: el primer administrador activo. */
const cliAdmin = (db) => db.prepare("SELECT * FROM users WHERE disabled = 0 AND role = 'admin' ORDER BY created_at LIMIT 1").get() ?? null;
export const authorOf = (user) => `${user?.username ?? 'Teamit'} (preparar equipo)`;

/** Estado de «sin aislamiento» para Entorno (nunca se enciende desde aquí). */
export function unsandboxedState(env = process.env) {
  let cfg = null;
  try { cfg = loadSandboxConfig(env); } catch { cfg = null; }
  const on = !!cfg?.allowUnsandboxedActions;
  const none = cfg?.mode === 'none';
  return {
    variable: 'TEAMIT_ALLOW_UNSANDBOXED_ACTIONS', on, sandbox: cfg?.mode ?? 'desconocido', windows: process.platform === 'win32',
    explanation: none
      ? (on
        ? 'Encendido: los agentes pueden ejecutar órdenes en este PC con tu cuenta de Windows, sin aislamiento. Apágalo quitando la variable y reiniciando Teamit si no lo necesitas.'
        : 'Apagado (lo recomendado). En Windows no hay aislamiento: encenderlo deja que un agente ejecute órdenes en este PC con tu cuenta de Windows. El trabajo aprobado se hace con los conectores; lo que necesita una consola, en una máquina del laboratorio o lo ejecuta una persona. Lo decides tú: Teamit nunca lo enciende solo.')
      : 'Hay aislamiento: las órdenes de los agentes se ejecutan dentro de un contenedor, no en este PC.',
  };
}

export function createPrepTokens({ now = () => Date.now() } = {}) {
  let current = null; // { hash, expires }
  return {
    /** Crea un código nuevo (el anterior deja de valer) y lo escribe en el fichero. Devuelve la ruta del fichero. */
    mint(dataDir) {
      const token = `tmp_${randomBytes(32).toString('base64url')}`;
      const file = resolve(prepTokenFile(dataDir));
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, token, { mode: 0o600 });
      renameSync(tmp, file);
      current = { hash: hash(token), expires: now() + PREP_TOKEN_TTL_MS, file };
      return file;
    },
    /** ¿Vale? Si vale, se gasta (un solo uso) y se borra el fichero. */
    use(token) {
      if (!current || typeof token !== 'string' || token.length < 20 || token.length > 200) return false;
      const ok = now() <= current.expires && sameToken(hash(token), current.hash);
      if (ok || now() > current.expires) { try { rmSync(current.file, { force: true }); } catch { /* ya no está */ } current = null; }
      return ok;
    },
  };
}

/**
 * /api/equipo/preparar…  Devuelve true si atendió la petición.
 *   GET  /api/equipo/preparar          (admin)  ¿falta algo? y estado de «sin aislamiento»
 *   POST /api/equipo/preparar          (admin, o la línea de órdenes con su código)  { dry_run }
 *   POST /api/equipo/preparar/codigo   (solo desde este equipo, sin Origin)  deja el código en el fichero y devuelve su ruta
 */
export async function equipoApi({ db, vault, app, tokens, req, res, user, parts, h, env = process.env, discover }) {
  const [resource, id, sub] = parts;
  if (resource !== 'equipo' || id !== 'preparar') return false;
  if (sub === 'codigo' && req.method === 'POST') {
    if (!local(req)) throw new h.HttpError(403, 'Solo desde este equipo');
    if (!cliAdmin(db)) throw new h.HttpError(409, 'No hay ningún administrador activo');
    const file = tokens.mint(dataDirOf(app, env));
    h.send(res, 200, { file, expires_in_s: PREP_TOKEN_TTL_MS / 1000 });
    return true;
  }
  if (sub) throw new h.HttpError(404, 'Ruta no encontrada');
  let who = user;
  const token = req.headers[PREP_HEADER];
  if (token !== undefined) {
    if (req.method !== 'POST' || !local(req) || !tokens.use(String(token))) throw new h.HttpError(401, 'Código no válido o caducado');
    who = cliAdmin(db);
    if (!who) throw new h.HttpError(409, 'No hay ningún administrador activo');
  }
  if (!who) throw new h.HttpError(401, 'No has iniciado sesión');
  if (who.role !== 'admin') throw new h.HttpError(403, 'Solo para administradores');
  if (req.method === 'GET') {
    h.send(res, 200, { ...(await prepNeeded(db, { env, settingsFile: app?.settingsFile ?? null, locked: app?.locked ?? [] })), unsandboxed: unsandboxedState(env) });
    return true;
  }
  if (req.method !== 'POST') throw new h.HttpError(405, 'Método no permitido');
  const body = await h.readJson(req).catch(() => ({}));
  const report = await prepareTeam(db, vault, {
    dryRun: !!body?.dry_run, author: authorOf(who), env, settingsFile: app?.settingsFile ?? null, locked: app?.locked ?? [], ...(discover ? { discover } : {}),
  }).catch((e) => { throw new h.HttpError(e.status ?? 500, e.message); });
  res.auditEntity = report.dry_run ? 'simulacion' : 'preparar';
  h.send(res, 200, report);
  return true;
}
