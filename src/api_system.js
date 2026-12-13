import { mkdirSync } from 'node:fs';
import { cookieHeader, createSession, createUser, publicUser } from './auth.js';
import { logEvent } from './events.js';
import { LOGIN_COMMAND, billingView, probeAuth, startClaudeLogin } from './billing.js';
import { checkRuntimeAuth, runtimeAuth } from './claude_auth.js';
import { claudeRuntime, projectWorkdir } from './runner.js';
import { AGENT_SANDBOX_DIR } from './agentcall.js';
import {
  RESTART_CODE, SETTING_KEYS, appVersion, effectiveSettings, isLoopback, readSettingsFile, sameToken, validateSettings, writeSettingsFile,
} from './appmode.js';

/**
 * Lo que necesita Teamit para comportarse como una aplicación instalada:
 *   GET  /api/setup                 ¿hay que crear la primera cuenta? (sin sesión)
 *   POST /api/setup                 crea el primer administrador con el código de instalación y deja la sesión iniciada
 *   GET  /api/local/summary         cuántas cosas esperan una decisión (para el icono junto al reloj; solo desde este equipo y con su código)
 *   GET  /api/system                versión, ajustes en vigor, si Claude Code está instalado (administradores)
 *   PUT  /api/system/settings       guarda los ajustes y, si hay lanzador, reinicia para aplicarlos (administradores)
 *   POST /api/system/restart        reinicia (administradores; solo con lanzador)
 *   POST /api/system/claude-login   abre en este equipo una ventana para iniciar sesión en Claude Code (administradores, desde este equipo)
 *   POST /api/system/check          comprueba que Claude Code responde desde Teamit, con una llamada mínima real (administradores)
 *   GET  /api/system/claude-auth    cómo está la sesión de Claude: ok / expired / unknown (cualquiera con sesión; ?check=1
 *                                   la comprueba con `claude auth status`, sin llamar al modelo y como mucho una vez por minuto)
 */

// Una sola comprobación a la vez: cada una es una llamada real (mínima) a Claude.
let checking = false;

/**
 * Comprobación de punta a punta: arranca Claude Code exactamente como a un agente (mismo entorno, misma carpeta, mismos
 * permisos) y le pide una respuesta de una palabra. Sirve para validar el equipo sin esperar a que falle un ticket.
 */
export async function checkClaude({ runtime = claudeRuntime, now = () => Date.now() } = {}) {
  const t0 = now();
  try {
    mkdirSync(projectWorkdir({ workdir: AGENT_SANDBOX_DIR }), { recursive: true });
    const r = await runtime('Comprobación de Teamit: responde solo con la palabra OK.', {
      id: 'comprobacion', system_prompt: 'Esto es una comprobación automática de que Claude Code funciona desde Teamit. Responde solo con la palabra OK.',
    }, { permissionMode: 'plan', tools: [], builtinTools: 'none', model: 'haiku', project: { workdir: AGENT_SANDBOX_DIR }, timeoutMs: 120_000, maxBudgetUsd: 0.1, runId: 'comprobacion' });
    const answer = String((typeof r === 'string' ? r : r?.text) ?? '').trim();
    if (!answer) return { ok: false, ms: now() - t0, error: 'Claude Code arrancó pero no devolvió ninguna respuesta.' };
    return { ok: true, ms: now() - t0, answer: answer.slice(0, 120) };
  } catch (e) {
    return { ok: false, ms: now() - t0, error: String(e?.message ?? e).slice(0, 600) };
  }
}

const count = (db, sql) => { try { return Number(db.prepare(sql).get().n); } catch { return 0; } };

export function setupNeeded(db, app) {
  return !!app?.setupToken && count(db, 'SELECT COUNT(*) AS n FROM users') === 0;
}

/** Rutas que no exigen sesión. Devuelve true si atendió la petición. */
export async function systemPublicApi({ db, app, req, res, parts, h, limiter, secureCookie }) {
  const [resource, id] = parts;
  const ip = req.socket.remoteAddress ?? '?';

  if (resource === 'setup' && !id) {
    if (req.method === 'GET') { h.send(res, 200, { needed: setupNeeded(db, app) }); return true; }
    if (req.method === 'POST') {
      if (!setupNeeded(db, app)) throw new h.HttpError(409, 'Esta instalación ya tiene una cuenta creada: inicia sesión');
      if (!isLoopback(ip)) throw new h.HttpError(403, 'La primera cuenta solo se puede crear desde este equipo');
      limiter.check(ip);
      const body = await h.readJson(req);
      if (!sameToken(body.token, app.setupToken)) {
        limiter.fail(ip);
        throw new h.HttpError(403, 'El código de instalación no es válido. Abre Teamit desde su icono (menú Inicio o junto al reloj) para crear la cuenta.');
      }
      if (app.setupBusy) throw new h.HttpError(409, 'Ya se está creando la cuenta');
      app.setupBusy = true;
      try {
        const uid = await createUser(db, { username: body.username ?? 'admin', password: body.password, role: 'admin' });
        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
        logEvent(db, { actor: `user:${user.username}`, type: 'setup_completed' });
        h.send(res, 201, { user: publicUser(user) }, { 'set-cookie': cookieHeader(createSession(db, uid), { secure: secureCookie }) });
      } finally { app.setupBusy = false; }
      return true;
    }
  }

  if (resource === 'local' && id === 'summary' && req.method === 'GET') {
    // No hay sesión: lo protegen el código que el lanzador generó para este arranque y que la petición venga de este equipo.
    if (!app?.localToken || !isLoopback(ip) || !sameToken(req.headers['x-teamit-local'], app.localToken)) throw new h.HttpError(404, 'Ruta no encontrada');
    h.send(res, 200, {
      // Solo números: el contenido de los avisos es privado de quien los recibe.
      notices: count(db, "SELECT COUNT(*) AS n FROM watch_items WHERE status = 'new'"),
      urgent: count(db, "SELECT COUNT(*) AS n FROM watch_items WHERE status = 'new' AND severity = 'urgent'"),
      approvals: count(db, "SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'"),
      changes: count(db, "SELECT COUNT(*) AS n FROM connector_actions WHERE status = 'proposed'"),
      vms: count(db, "SELECT COUNT(*) AS n FROM vms WHERE status = 'pending_approval'"),
      setup: setupNeeded(db, app),
    });
    return true;
  }
  return false;
}

/** Rutas de administración de la instalación. */
export async function systemApi({ db, app, req, res, user, parts, env, h }) {
  const [resource, sub] = parts;
  if (resource !== 'system') return false;
  // La sesión de Claude: la ve cualquiera con sesión (para saber por qué el equipo está en pausa), pero solo un
  // administrador puede arreglarla (can_fix) y solo él dispara la comprobación con Claude Code.
  if (sub === 'claude-auth' && req.method === 'GET') {
    const admin = user.role === 'admin';
    const wantCheck = admin && /[?&]check=1(&|$)/.test(req.url || '');
    // Mientras alguien está entrando (se abrió la ventana hace poco) o pulsa «Ya he entrado», se mira cada pocos segundos;
    // si no, como mucho una vez por minuto.
    const entering = (app?.claudeLoginAt && Date.now() - app.claudeLoginAt < 10 * 60_000) || /[?&]force=1(&|$)/.test(req.url || '');
    const auth = wantCheck ? await checkRuntimeAuth({ probe: app?.probeAuth ?? probeAuth, minMs: entering ? 4_000 : 60_000 }) : runtimeAuth();
    h.send(res, 200, {
      status: auth.status, since: auth.since, checked_at: auth.checked_at, recovered_at: auth.recovered_at,
      paused: auth.status === 'expired', can_fix: admin, login_started_at: admin ? (app?.claudeLoginAt ?? null) : null,
    });
    return true;
  }
  if (user.role !== 'admin') throw new h.HttpError(403, 'Solo para administradores');
  const supervised = !!app?.supervised;
  const view = async (extra = {}) => {
    const claude = app?.probeClaude ? await app.probeClaude({ fresh: !!extra.fresh }) : null;
    // Cómo se usa Claude aquí (suscripción o pago por uso): se pregunta a Claude Code en cuanto está instalado, aunque los
    // agentes sigan en demostración, para que al pasar a agentes reales el aviso sea el correcto (con suscripción no hay
    // gasto en dólares que advertir).
    if (extra.fresh && app?.probeAuth && (claude?.found || effectiveSettings(env).runtime === 'claude')) await app.probeAuth();
    return {
      version: appVersion(),
      supervised,
      platform: process.platform,
      settings: effectiveSettings(env),
      saved: app?.settingsFile ? readSettingsFile(app.settingsFile) : {},
      locked: app?.locked ?? SETTING_KEYS,
      can_save: !!app?.settingsFile,
      claude,
      billing: billingView(env),
      ...extra,
    };
  };

  if (!sub && req.method === 'GET') { h.send(res, 200, await view({ fresh: req.headers['x-fresh'] === '1' || /[?&]fresh=1(&|$)/.test(req.url || '') })); return true; }

  if (sub === 'settings' && req.method === 'PUT') {
    if (!app?.settingsFile) throw new h.HttpError(409, 'Esta instalación no guarda ajustes en fichero: se configuran con variables de entorno');
    let wanted;
    try { wanted = validateSettings(await h.readJson(req)); } catch (e) { throw new h.HttpError(400, e.message); }
    const blocked = Object.keys(wanted).filter((k) => app.locked.includes(k));
    if (blocked.length) throw new h.HttpError(409, `Estos ajustes están fijados al arrancar (variables de entorno) y no se pueden cambiar desde aquí: ${blocked.join(', ')}`);
    if (wanted.runtime === 'claude' && app.probeClaude) {
      const c = await app.probeClaude({ fresh: true });
      if (!c.found) throw new h.HttpError(409, `No encuentro Claude Code en este equipo (${c.error ?? 'no instalado'}). Instálalo e inicia sesión en él antes de activar los agentes reales.`);
    }
    const next = { ...readSettingsFile(app.settingsFile), ...wanted };
    writeSettingsFile(app.settingsFile, next);
    logEvent(db, { actor: `user:${user.username}`, type: 'settings_changed', detail: { keys: Object.keys(wanted), runtime: next.runtime ?? null } });
    h.send(res, 200, { saved: next, restarting: supervised, note: supervised ? 'Teamit se reinicia para aplicar los cambios.' : 'Guardado. Se aplicará la próxima vez que arranque Teamit.' });
    if (supervised) app.restart?.(RESTART_CODE);
    return true;
  }

  // Iniciar sesión en Claude Code: abre una ventana con `claude auth login` en ESTE equipo, así que solo tiene sentido
  // pedirlo desde él (desde otro equipo la ventana saldría donde nadie la ve).
  if (sub === 'claude-login' && req.method === 'POST') {
    if (!isLoopback(req.socket.remoteAddress)) throw new h.HttpError(403, `Hazlo desde el equipo donde está instalado Teamit, o ejecuta allí «${LOGIN_COMMAND}» en una terminal`);
    const now = Date.now();
    if (app && app.claudeLoginAt && now - app.claudeLoginAt < 15_000) throw new h.HttpError(409, 'Ya se ha abierto la ventana para iniciar sesión: búscala en la barra de tareas');
    const r = (app?.startClaudeLogin ?? startClaudeLogin)();
    if (!r.ok) throw new h.HttpError(409, r.error);
    if (app) app.claudeLoginAt = now;
    logEvent(db, { actor: `user:${user.username}`, type: 'claude_login_started' });
    h.send(res, 202, { started: true, manual: r.manual });
    return true;
  }

  if (sub === 'check' && req.method === 'POST') {
    if (checking) throw new h.HttpError(409, 'Ya hay una comprobación en marcha');
    checking = true;
    try {
      const result = await (app?.checkClaude ?? checkClaude)();
      logEvent(db, { actor: `user:${user.username}`, type: 'claude_checked', detail: { ok: result.ok, ms: result.ms } });
      h.send(res, 200, { ...result, billing: billingView(env) });
    } finally { checking = false; }
    return true;
  }

  if (sub === 'restart' && req.method === 'POST') {
    if (!supervised) throw new h.HttpError(409, 'Esta instalación no tiene lanzador: reinicia el servicio a mano');
    logEvent(db, { actor: `user:${user.username}`, type: 'restart_requested' });
    h.send(res, 202, { restarting: true });
    app.restart?.(RESTART_CODE);
    return true;
  }
  return false;
}
