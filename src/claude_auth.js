import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { noteLoggedOut, noteSessionWorks } from './billing.js';

/**
 * La sesión de Claude Code (la cuenta de Claude con la que trabajan el IT Manager y los agentes) y la de cada conector.
 *
 * Cuando la sesión de Claude caduca y no se puede renovar, Claude Code contesta con mensajes como «Failed to authenticate:
 * OAuth session expired and could not be refreshed». Antes eso llegaba tal cual al chat y cada vigilancia, composición o
 * ticket en segundo plano volvía a fallar cada pocos minutos. Aquí se reconoce (classifyAuthError), se recuerda que la
 * sesión ha caducado (runtimeAuth), se deja constancia UNA vez en el registro y se pausa el trabajo en segundo plano
 * (aiPaused) hasta que alguien vuelva a entrar.
 *
 * Dos casos distintos:
 *  - «runtime»: la sesión de la propia cuenta de Claude Code. No responde nada hasta volver a entrar («claude auth login»).
 *  - «connector»: un conector (servidor MCP) rechaza su credencial. El resto sigue funcionando; se vuelve a conectar ese.
 *
 * Nunca se guarda ni se registra el texto del error tal cual (podría llevar datos de la cuenta): solo un tipo corto.
 */

// Errores de la sesión de Claude Code (los textos de https://code.claude.com/docs/en/errors y los de siempre).
const RUNTIME_PATTERNS = [
  ['oauth_expired', /oauth session expired|could not be refreshed|oauth token (?:has )?expired|token has expired|oauth token refresh failed|login expired|claude\.ai login expired|your claude session has expired|session token rejected/i],
  ['time_limit', /reached its time limit/i],
  ['revoked', /oauth token revoked|login was rejected|login not accepted|signed out of claude/i],
  ['invalid_grant', /invalid_grant/i],
  ['not_logged_in', /not logged in|please run \/login|run \/login|login required|authentication required|sign in again to continue|claude code no tiene la sesi[oó]n iniciada|could not resolve authentication method/i],
  ['invalid_api_key', /invalid api key|invalid authentication credentials|authentication_error/i],
  ['failed_auth', /failed to authenticate/i],
  ['http_401', /\b(?:api error|status|http)\W{0,3}401\b|\b401\b.{0,40}(?:unauthori[sz]ed|oauth|authenticat)/i],
];
// Fallos pasajeros al renovar (otro proceso renovando, disco lleno): no es que haya caducado, no hay que volver a entrar.
const TRANSIENT = /another claude code process|disk that holds|disk quota|is full/i;
// Un conector que pide volver a entrar (Claude Code lo dice así de los servidores MCP).
const CONNECTOR_PATTERN = /MCP server ["«]([^"»]{1,80})["»] needs you to sign in again/i;

/**
 * ¿Es un fallo de autenticación? Devuelve { kind: 'auth_expired', scope: 'runtime'|'connector', type, connector } o null.
 * `source` dice de dónde viene el error: lo que lanza el runtime es de la sesión de Claude salvo que nombre un conector;
 * lo que lanza un conector (source 'connector') es siempre de ese conector.
 */
export function classifyAuthError(errOrText, { source = 'runtime', connector = null } = {}) {
  if (errOrText && typeof errOrText === 'object' && errOrText.kind === 'auth_expired') {
    return { kind: 'auth_expired', scope: errOrText.scope ?? 'runtime', type: errOrText.authType ?? 'failed_auth', connector: errOrText.connector ?? null };
  }
  const text = String(errOrText?.message ?? errOrText ?? '');
  if (!text || TRANSIENT.test(text)) return null;
  const m = CONNECTOR_PATTERN.exec(text);
  if (m) return { kind: 'auth_expired', scope: 'connector', type: 'connector_signin', connector: connector ?? { name: m[1] } };
  const hit = RUNTIME_PATTERNS.find(([, re]) => re.test(text));
  if (!hit) return null;
  if (source === 'connector') return { kind: 'auth_expired', scope: 'connector', type: hit[0], connector };
  return { kind: 'auth_expired', scope: 'runtime', type: hit[0], connector: null };
}

export const AUTH_EXPIRED_MESSAGE = 'La sesión de Claude ha caducado. Vuelve a conectar con Claude para que el IT Manager y los agentes sigan trabajando.';
export const AUTH_PAUSED_MESSAGE = 'La sesión de Claude ha caducado: el trabajo en segundo plano está en pausa hasta que se vuelva a conectar.';

/** Error de la sesión de Claude, ya contado para una persona (sin el texto original de Claude Code). */
export class AuthExpiredError extends Error {
  constructor(info = {}, message = AUTH_EXPIRED_MESSAGE) {
    super(message);
    this.name = 'AuthExpiredError';
    this.kind = 'auth_expired';
    this.scope = info.scope ?? 'runtime';
    this.authType = info.type ?? 'failed_auth';
    this.connector = info.connector ?? null;
    this.status = 401;
  }
}

/** El trabajo en segundo plano no arranca mientras la sesión esté caducada (no gasta un intento ni deja un error). */
export class AuthPausedError extends AuthExpiredError {
  constructor() { super({ scope: 'runtime', type: 'paused' }, AUTH_PAUSED_MESSAGE); this.name = 'AuthPausedError'; this.paused = true; this.quiet = true; }
}

/* ---------- estado de la sesión de Claude Code ---------- */

const fresh = () => ({ status: 'unknown', since: null, type: null, checked_at: null, recovered_at: null });
let state = fresh();
const listeners = new Set();
let logger = (line) => console.warn(line);

/** Solo para pruebas: olvida el estado y cambia dónde se escribe el registro. */
export function resetRuntimeAuth({ log } = {}) { state = fresh(); listeners.clear(); if (log) logger = log; else logger = (line) => console.warn(line); }

/** Avisa cuando cambia el estado (para reanudar lo pausado o reintentar). Devuelve la función para dejar de escuchar. */
export function onRuntimeAuthChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
const emit = () => { for (const fn of listeners) { try { fn(runtimeAuth()); } catch { /* un oyente nunca rompe a los demás */ } } };

/** Cómo está la sesión: { status: 'ok'|'expired'|'unknown', since, type, checked_at, recovered_at }. */
export function runtimeAuth() { return { ...state }; }

/** ¿Está en pausa el trabajo con IA en segundo plano? (sesión de Claude caducada). */
export function aiPaused() { return state.status === 'expired'; }

/** Una llamada ha dicho que la sesión de Claude ha caducado. Solo la primera vez deja una línea en el registro. */
export function noteRuntimeAuthExpired(type = 'failed_auth', now = Date.now()) {
  noteLoggedOut(now);
  state.checked_at = now;
  if (state.status === 'expired') return false;
  state = { ...state, status: 'expired', since: now, type: String(type).slice(0, 40) };
  logger(`AVISO [auth_expired:runtime:${state.type}] La sesion de Claude Code ha caducado y no se ha podido renovar. El trabajo con IA en segundo plano queda en pausa hasta volver a conectar (Ajustes o el chat: «Volver a conectar con Claude»).`);
  emit();
  return true;
}

/** El modelo ha respondido (o la comprobación dice que hay sesión): se reanuda lo pausado. */
export function noteRuntimeAuthOk(now = Date.now()) {
  noteSessionWorks(now);
  state.checked_at = now;
  if (state.status === 'ok') return false;
  const was = state.status;
  state = { ...state, status: 'ok', since: now, type: null, recovered_at: was === 'expired' ? now : state.recovered_at };
  if (was === 'expired') { logger('Claude Code: sesion recuperada; se reanuda el trabajo en segundo plano.'); emit(); }
  return true;
}

// Conectores cuya credencial se ha rechazado: se anota una vez por conector (y vuelve a anotarse si se recupera y cae otra vez).
const loggedConnectors = new Set();
/** Un conector ha rechazado su credencial: una línea en el registro, una sola vez. */
export function noteConnectorAuthExpired(connector, type = 'auth_rejected') {
  const id = String(connector?.id ?? connector?.name ?? '');
  if (!id || loggedConnectors.has(id)) return false;
  loggedConnectors.add(id);
  logger(`AVISO [auth_expired:connector:${String(type).slice(0, 40)}] La conexion con «${String(connector?.name ?? id).slice(0, 80)}» ha caducado o su credencial ya no vale. El chat sigue sin ese conector hasta volver a conectarlo.`);
  return true;
}
export function noteConnectorAuthOk(connectorId) { loggedConnectors.delete(String(connectorId ?? '')); }

/* ---------- el runtime, protegido ---------- */

/**
 * Envuelve un runtime: si falla por la sesión de Claude, lo dice con AuthExpiredError (sin el texto de Claude Code) y lo
 * recuerda; si responde, la sesión vuelve a estar bien. Lo que no es interactivo (ctx.interactive distinto de true) no
 * arranca mientras la sesión esté caducada: lanza AuthPausedError sin gastar nada.
 */
export function guardRuntime(runtime) {
  if (!runtime || runtime.authGuarded) return runtime;
  const guarded = async (prompt, agent, ctx = {}) => {
    if (aiPaused() && ctx?.interactive !== true) throw new AuthPausedError();
    let out;
    try {
      out = await runtime(prompt, agent, ctx);
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') throw err;
      const auth = classifyAuthError(err);
      if (auth?.scope === 'runtime') {
        noteRuntimeAuthExpired(auth.type);
        throw new AuthExpiredError(auth);
      }
      throw err;
    }
    noteRuntimeAuthOk();
    return out;
  };
  for (const k of Object.keys(runtime)) guarded[k] = runtime[k];
  if (runtime.preflight) guarded.preflight = runtime.preflight;
  if (runtime.nativeMcp) guarded.nativeMcp = runtime.nativeMcp;
  guarded.authGuarded = true;
  guarded.inner = runtime;
  return guarded;
}

/* ---------- comprobación barata (sin llamar al modelo) ---------- */

/**
 * Cuándo se escribió por última vez el fichero de la sesión de Claude Code (solo la fecha: nunca se abre ni se lee).
 * Claude Code lo reescribe al entrar de nuevo; así se sabe que se ha vuelto a entrar sin preguntarle al modelo.
 * Está en %USERPROFILE%\.claude\.credentials.json (o en CLAUDE_CONFIG_DIR). null si no existe.
 */
export function credentialsChangedAt(env = process.env, stat = statSync) {
  const dir = env.CLAUDE_CONFIG_DIR || join(env.USERPROFILE || env.HOME || homedir(), '.claude');
  try { return stat(join(dir, '.credentials.json')).mtimeMs; } catch { return null; }
}

/**
 * Comprobación barata: pregunta a Claude Code por su sesión (`claude auth status`, no gasta uso del plan) y mira si se ha
 * vuelto a entrar. Como mucho una vez cada `minMs` (salvo `force`); mientras, devuelve lo último sabido. Nunca lanza.
 * Con la sesión caducada, `auth status` puede seguir diciendo que hay credenciales (las caducadas): por eso, si la sesión
 * está caducada, solo se da por buena cuando el fichero de la sesión se ha reescrito DESPUÉS de caducar (se volvió a entrar,
 * desde Teamit o desde una terminal). Si no se sabía nada, basta con que diga que hay sesión.
 */
let lastProbe = 0;
let probing = null;
export async function checkRuntimeAuth({ probe, changedAt = () => credentialsChangedAt(), force = false, minMs = 60_000, now = Date.now } = {}) {
  const t = now();
  if (!probe || (!force && t - lastProbe < minMs)) return runtimeAuth();
  if (probing) return probing;
  lastProbe = t;
  probing = (async () => {
    try {
      const r = await probe();
      if (!r?.ok) return runtimeAuth();
      if (r.logged_in === false) noteRuntimeAuthExpired('not_logged_in', t);
      else if (r.logged_in === true && state.status === 'unknown') noteRuntimeAuthOk(t);
      else if (r.logged_in === true && state.status === 'expired' && Number(changedAt()) > (state.since ?? Infinity)) noteRuntimeAuthOk(t);
      else state.checked_at = t;
    } catch { /* la comprobación nunca rompe nada */ }
    return runtimeAuth();
  })();
  try { return await probing; } finally { probing = null; }
}
/** Solo para pruebas. */
export function resetProbeClock() { lastProbe = 0; probing = null; }
