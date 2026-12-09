import { execFile, spawn } from 'node:child_process';
import { claudeCommand, claudeEnv } from './claudebin.js';

/**
 * Cómo se usa Claude en este equipo y cuánto queda.
 *
 * Con una suscripción (Pro, Max, Team…) lo que se agota no es dinero sino el uso del plan: una ventana de 5 horas y otra
 * semanal. Claude Code informa de las dos en cada llamada, y Teamit se guía por eso: no pone topes en dólares, enseña el
 * uso del plan y, si se agota, espera a que se renueve. Con una clave de API (pago por uso) siguen mandando los presupuestos.
 *
 * Qué hay en cada equipo no se adivina: se le pregunta a Claude Code (`claude auth status`) y se aprende de cada llamada.
 * Mientras no se sabe, se mantiene lo conservador (los topes en dólares siguen activos). TEAMIT_BILLING=subscription|api lo fija.
 */

export const BILLING_MODES = ['subscription', 'api'];
const WINDOW_NAMES = { five_hour: 'ventana de 5 horas', seven_day: 'semana', seven_day_opus: 'semana (Opus)', seven_day_sonnet: 'semana (Sonnet)' };
const SETTING_KEY = 'claude_usage';

const fresh = () => ({ kind: null, source: null, auth: null, usage: null, blockedUntil: 0, blockedWindow: null });
let state = fresh();
let store = null;

/** Solo para pruebas: olvida lo aprendido. */
export function resetBilling() { state = fresh(); store = null; }

/** Guarda lo aprendido en la base de datos para que el panel lo enseñe también después de un reinicio. */
export function attachBillingStore(db) {
  store = db;
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SETTING_KEY);
    const saved = row ? JSON.parse(row.value) : null;
    if (saved && typeof saved === 'object') {
      if (BILLING_MODES.includes(saved.kind)) { state.kind = saved.kind; state.source = saved.source ?? 'guardado'; }
      if (saved.usage && typeof saved.usage === 'object') state.usage = saved.usage;
      if (Number(saved.blockedUntil) > Date.now()) { state.blockedUntil = Number(saved.blockedUntil); state.blockedWindow = saved.blockedWindow ?? null; }
    }
  } catch { /* sin tabla o dato dañado: se empieza de cero */ }
}

function persist() {
  if (!store) return;
  try {
    store.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'system') ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
      .run(SETTING_KEY, JSON.stringify({ kind: state.kind, source: state.source, usage: state.usage, blockedUntil: state.blockedUntil, blockedWindow: state.blockedWindow }), Date.now());
  } catch { /* guardar el uso nunca debe romper una ejecución */ }
}

/** 'subscription' o 'api'. Lo que diga TEAMIT_BILLING manda; si no, lo que se sepa de Claude Code; sin datos, 'api'. */
export function billingMode(env = process.env) {
  const forced = String(env.TEAMIT_BILLING ?? '').trim().toLowerCase();
  if (BILLING_MODES.includes(forced)) return forced;
  return state.kind ?? 'api';
}

function learn(kind, source) {
  if (state.kind === kind && state.source === source) return;
  state.kind = kind;
  state.source = source;
  persist();
}

/** Lo que responde `claude auth status` (JSON). Devuelve { logged_in, method, plan }. */
export function noteAuthStatus(data, now = Date.now()) {
  const d = data && typeof data === 'object' ? data : {};
  const method = String(d.authMethod ?? '').toLowerCase();
  const auth = { logged_in: d.loggedIn === true, method: method || null, plan: typeof d.subscriptionType === 'string' ? d.subscriptionType.slice(0, 40) : null, checked_at: now };
  state.auth = auth;
  if (auth.logged_in && ['claude.ai', 'claudeai', 'oauth_token', 'oauth'].includes(method)) learn('subscription', 'la sesión de Claude Code');
  else if (auth.logged_in && method && method !== 'none') learn('api', 'la sesión de Claude Code');
  return auth;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/** Uso del plan tal como lo cuenta Claude Code en cada llamada (`rate_limit_event`). */
export function noteRateLimit(info, now = Date.now()) {
  if (!info || typeof info !== 'object') return null;
  const windows = [];
  const unified = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : {};
  for (const [key, w] of Object.entries(unified)) {
    if (!w || typeof w !== 'object' || !(key in WINDOW_NAMES)) continue;
    const resets = num(w.resetsAt);
    windows.push({ key, name: WINDOW_NAMES[key], utilization: Math.max(0, Math.min(1, num(w.utilization) ?? 0)), resets_at: resets ? resets * 1000 : null, status: String(w.status ?? 'allowed').slice(0, 30) });
  }
  const type = String(info.rateLimitType ?? '').slice(0, 30);
  const resetsAt = num(info.resetsAt) ? num(info.resetsAt) * 1000 : null;
  if (!windows.length && type in WINDOW_NAMES) windows.push({ key: type, name: WINDOW_NAMES[type], utilization: null, resets_at: resetsAt, status: String(info.status ?? 'allowed').slice(0, 30) });
  if (!windows.length) return null;
  const order = Object.keys(WINDOW_NAMES);
  windows.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  const status = String(info.status ?? 'allowed').slice(0, 30);
  state.usage = { at: now, status, windows, overage: info.isUsingOverage === true };
  if (status === 'rejected') {
    const hit = windows.find((w) => w.status === 'rejected') ?? windows.find((w) => w.key === type) ?? windows[0];
    const until = hit?.resets_at ?? resetsAt;
    if (until && until > now) { state.blockedUntil = until; state.blockedWindow = hit?.name ?? null; }
  } else if (state.blockedUntil) { state.blockedUntil = 0; state.blockedWindow = null; } // vuelve a dejar pasar: ya se renovó
  state.kind = 'subscription';
  state.source = 'el uso que informa Claude Code';
  persist();
  return state.usage;
}

/** De dónde saca Claude Code la credencial en una llamada (`apiKeySource` del primer mensaje). */
export function noteApiKeySource(source) {
  const s = String(source ?? '').trim();
  if (s && s.toLowerCase() !== 'none') learn('api', 'la clave de API que usa Claude Code');
}

/** Si el plan está agotado: hasta cuándo y en qué ventana. null si se puede trabajar. */
export function subscriptionHold(now = Date.now(), env = process.env) {
  if (billingMode(env) !== 'subscription' || !state.blockedUntil || state.blockedUntil <= now) return null;
  return { until: state.blockedUntil, window: state.blockedWindow };
}

/**
 * Cuánto queda del plan en la ventana más apurada: { ratio (0-1), window }. null si no hay datos recientes.
 * Sirve para que el reparto automático de modelos ahorre cuando queda poco.
 */
export function planLeft(now = Date.now()) {
  const u = state.usage;
  if (!u || now - u.at > 6 * 3_600_000) return null;
  const live = u.windows.filter((w) => w.utilization !== null && (!w.resets_at || w.resets_at > now));
  if (!live.length) return null;
  const tight = live.reduce((a, b) => (b.utilization > a.utilization ? b : a));
  return { ratio: Math.max(0, 1 - tight.utilization), window: tight.name };
}

/** Claude Code ha dicho que el plan está agotado sin dar la hora exacta: se espera un rato antes de volver a probar. */
export function noteLimitReached(now = Date.now(), waitMs = 15 * 60_000) {
  if (state.blockedUntil > now) return;
  state.blockedUntil = now + waitMs;
  state.blockedWindow = null;
  persist();
}

export const whenText = (ms, now = Date.now()) => {
  const d = new Date(ms);
  const hour = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  const sameDay = new Date(now).toDateString() === d.toDateString();
  return sameDay ? `a las ${hour}` : `el ${d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })} a las ${hour}`;
};

export function holdMessage(hold, now = Date.now()) {
  return `has agotado el uso de tu suscripción de Claude${hold.window ? ` (${hold.window})` : ''}; se renueva ${whenText(hold.until, now)}`;
}

/** Lo que enseña el panel. */
export function billingView(env = process.env, now = Date.now()) {
  const forced = BILLING_MODES.includes(String(env.TEAMIT_BILLING ?? '').trim().toLowerCase());
  const hold = subscriptionHold(now, env);
  return {
    mode: billingMode(env),
    known: forced || !!state.kind,
    source: forced ? 'el ajuste TEAMIT_BILLING' : state.source,
    auth: state.auth,
    usage: state.usage,
    hold: hold ? { ...hold, message: holdMessage(hold, now) } : null,
  };
}

/** Pregunta a Claude Code con qué cuenta está y aprende de la respuesta. Nunca lanza: devuelve { ok, ... }. */
export function probeAuth({ exec = execFile, command = claudeCommand, now = () => Date.now() } = {}) {
  return new Promise((resolve) => {
    let bin;
    try { bin = command(); } catch (e) { resolve({ ok: false, error: String(e.message).slice(0, 200) }); return; }
    let child;
    try {
      child = exec(bin.file, [...bin.args, 'auth', 'status'], { timeout: 20_000, windowsHide: true, env: claudeEnv() }, (err, stdout) => {
        let data = null;
        try { data = JSON.parse(String(stdout ?? '').trim()); } catch { /* versiones antiguas no responden en JSON */ }
        if (!data || typeof data !== 'object') { resolve({ ok: false, error: err ? String(err.message).split('\n')[0].slice(0, 200) : 'Claude Code no informa de su sesión (versión antigua)' }); return; }
        resolve({ ok: true, ...noteAuthStatus(data, now()) });
      });
    } catch (e) {
      // En Windows algunos fallos al arrancar un programa (EINVAL, EPERM...) se lanzan en vez de llegar al callback.
      resolve({ ok: false, error: String(e.message).split('\n')[0].slice(0, 200) });
      return;
    }
    child?.stdin?.end?.();
  });
}

/** La orden que hay que escribir a mano para iniciar sesión (la que de verdad fuerza el login). */
export const LOGIN_COMMAND = 'claude auth login';

/**
 * Abre en este equipo una ventana de consola con `claude auth login` para que la persona inicie sesión.
 *
 * Por qué no `claude` + `/login`: si Claude Code guarda una sesión caducada, al abrirlo arranca directamente sin ofrecer
 * entrar, y no hay forma de dar con la opción. `claude auth login` abre siempre el navegador para entrar.
 * El inicio de sesión lo completa la persona (navegador y, si se lo pide, pegar el código en la ventana): Teamit no ve
 * ni guarda nada; después basta con volver a preguntar con probeAuth.
 *
 * Solo en Windows, donde Teamit es una aplicación de escritorio con alguien delante. En otros sistemas el servidor
 * puede no tener pantalla: devuelve { ok:false, manual } con la orden para escribirla en una terminal.
 * Nunca lanza.
 */
export function startClaudeLogin({ spawnFn = spawn, command = claudeCommand, platform = process.platform } = {}) {
  if (platform !== 'win32') return { ok: false, manual: LOGIN_COMMAND, error: `Abre una terminal en el equipo donde corre Teamit y ejecuta «${LOGIN_COMMAND}».` };
  let bin;
  try { bin = command(); } catch (e) { return { ok: false, manual: LOGIN_COMMAND, error: String(e.message).slice(0, 200) }; }
  const parts = [bin.file, ...bin.args, 'auth', 'login'];
  // Va dentro de una línea de cmd.exe: una comilla o un metacarácter romperían el entrecomillado. Las rutas normales no los llevan.
  if (parts.some((p) => /["%&|<>^\r\n]/.test(p))) return { ok: false, manual: LOGIN_COMMAND, error: 'La ruta de Claude Code tiene caracteres que no se pueden pasar a una ventana de consola' };
  const quoted = parts.map((p) => (/[\s()]/.test(p) ? `"${p}"` : p)).join(' ');
  // `start` abre una ventana de consola propia (visible aunque Teamit corra sin ventana) y deja leer lo que se pegue en ella.
  // `cmd /k` la mantiene abierta al terminar para que se vea si ha ido bien. Con más de dos comillas, cmd quita la primera y
  // la última de lo que sigue a /k: por eso la orden va envuelta en un par de comillas más.
  const line = `start "Teamit - iniciar sesion en Claude" cmd /d /k "${quoted}"`;
  try {
    const child = spawnFn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
    child?.on?.('error', () => {});
    child?.unref?.();
  } catch (e) {
    return { ok: false, manual: LOGIN_COMMAND, error: String(e.message).slice(0, 200) };
  }
  return { ok: true, manual: LOGIN_COMMAND };
}

/** Una llamada ha dicho que no hay sesión: el chat y Ajustes lo avisan con el botón para entrar. */
export function noteLoggedOut(now = Date.now()) {
  state.auth = { ...(state.auth ?? { method: null, plan: null }), logged_in: false, checked_at: now };
}

/** El modelo ha contestado: hay sesión (se haya entrado desde Teamit o desde una terminal). Quita el aviso sin esperar a otra comprobación. */
export function noteSessionWorks(now = Date.now()) {
  if (state.auth && state.auth.logged_in === false) state.auth = { ...state.auth, logged_in: true, checked_at: now };
}
