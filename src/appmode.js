import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeCommand, claudeEnv } from './claudebin.js';

/**
 * Teamit como aplicación de escritorio: lo que hace falta para que se instale y se maneje sin tocar variables de entorno.
 *
 *  - Ajustes en un fichero (`data/ajustes.json`): agentes reales o de demostración, puerto, presupuesto y trabajo automático.
 *    Una variable de entorno manda sobre el fichero (así las instalaciones de servidor siguen igual) y deja ese ajuste bloqueado.
 *  - El lanzador (Teamit.exe) supervisa el proceso: para aplicar un ajuste, el servidor sale con RESTART_CODE y el lanzador lo
 *    vuelve a arrancar. Por la entrada estándar llega la orden de apagar (y si el lanzador muere, la entrada se cierra y se apaga).
 *  - Primer arranque: la cuenta de administrador se crea desde el navegador, con un código de un solo uso que solo conoce quien
 *    ha abierto la aplicación en este equipo.
 */

export const RESTART_CODE = 75;
export const PORT_BUSY_CODE = 76;

const ENV_OF = {
  runtime: 'TEAMIT_RUNTIME', port: 'PORT', budget_usd_month: 'TEAMIT_BUDGET_USD_MONTH', autorun: 'TEAMIT_AUTORUN', billing: 'TEAMIT_BILLING',
  // Modelos: el de los agentes que no tienen uno fijado ('auto' = Teamit elige según la tarea) y el del chat con el IT Manager.
  default_model: 'TEAMIT_DEFAULT_MODEL', chat_model: 'TEAMIT_CHAT_MODEL',
};
// Un alias de Claude Code (haiku, sonnet, opus) o el identificador completo de un modelo (p. ej. claude-sonnet-5-5).
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/;
// Cómo se usa Claude: 'auto' (lo que diga Claude Code), 'subscription' (plan: cuenta el uso, no el dinero) o 'api' (pago por uso).
export const BILLING_CHOICES = ['auto', 'subscription', 'api'];
export const SETTING_KEYS = Object.keys(ENV_OF);

export class SettingsError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

/** Valida y normaliza los ajustes (solo las claves presentes). Lanza SettingsError con un mensaje para la persona. */
export function validateSettings(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  if ('runtime' in r) {
    if (!['mock', 'claude'].includes(r.runtime)) throw new SettingsError('runtime debe ser "mock" (demostración) o "claude" (agentes reales)');
    out.runtime = r.runtime;
  }
  if ('port' in r) {
    const n = Number(r.port);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new SettingsError('El puerto debe ser un número entre 1024 y 65535');
    out.port = n;
  }
  if ('budget_usd_month' in r) {
    const b = r.budget_usd_month;
    if (b === null || b === '') out.budget_usd_month = null;
    else {
      const n = Number(b);
      if (!Number.isFinite(n) || n < 0 || n > 1_000_000) throw new SettingsError('El presupuesto mensual debe ser un número mayor o igual que 0, o vacío para no poner límite');
      out.budget_usd_month = n;
    }
  }
  if ('autorun' in r) out.autorun = !!r.autorun;
  if ('billing' in r) {
    if (!BILLING_CHOICES.includes(r.billing)) throw new SettingsError('billing debe ser "auto", "subscription" (suscripción de Claude) o "api" (pago por uso)');
    out.billing = r.billing;
  }
  for (const key of ['default_model', 'chat_model']) {
    if (!(key in r)) continue;
    const v = r[key] === null || r[key] === undefined ? '' : String(r[key]).trim();
    if (!v || v === 'auto') { out[key] = null; continue; }
    if (!MODEL_ID.test(v)) throw new SettingsError(`El modelo «${v.slice(0, 60)}» no es válido: usa haiku, sonnet, opus o el identificador completo del modelo`);
    out[key] = v;
  }
  return out;
}

/** Lee el fichero de ajustes. Si no existe o está dañado, no hay ajustes (se arranca con los valores por defecto). */
export function readSettingsFile(file) {
  try {
    return validateSettings(JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')));
  } catch {
    return {};
  }
}

/** Guarda los ajustes de forma atómica (fichero temporal y cambio de nombre). */
export function writeSettingsFile(file, settings) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(validateSettings(settings), null, 2)}\n`);
  renameSync(tmp, file);
}

/**
 * Aplica el fichero de ajustes al entorno del proceso, sin pisar lo que ya venga por variable de entorno.
 * Devuelve qué claves están fijadas por el entorno (no se pueden cambiar desde el panel).
 */
export function applySettings(file, env = process.env) {
  const saved = readSettingsFile(file);
  const locked = [];
  for (const key of SETTING_KEYS) {
    const name = ENV_OF[key];
    if (env[name] !== undefined && env[name] !== '') { locked.push(key); continue; }
    const v = saved[key];
    if (v === undefined || v === null) continue;
    if (key === 'billing' && v === 'auto') continue; // automático: se le pregunta a Claude Code
    env[name] = key === 'autorun' ? (v ? '1' : '0') : String(v);
  }
  return { file, saved, locked };
}

/** Lo que está en vigor ahora mismo (lo que ve el panel). */
export function effectiveSettings(env = process.env) {
  const budget = env.TEAMIT_BUDGET_USD_MONTH;
  return {
    runtime: env.TEAMIT_RUNTIME ?? 'mock',
    port: Number(env.PORT ?? 3000),
    budget_usd_month: budget === undefined || budget === '' || !Number.isFinite(Number(budget)) ? null : Number(budget),
    autorun: env.TEAMIT_AUTORUN !== '0',
    billing: ['subscription', 'api'].includes(String(env.TEAMIT_BILLING ?? '').toLowerCase()) ? String(env.TEAMIT_BILLING).toLowerCase() : 'auto',
    default_model: env.TEAMIT_DEFAULT_MODEL && env.TEAMIT_DEFAULT_MODEL !== 'auto' ? env.TEAMIT_DEFAULT_MODEL : null,
    chat_model: env.TEAMIT_CHAT_MODEL || null,
  };
}

export function appVersion() {
  try {
    return String(JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version ?? '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/** Comparación en tiempo constante de dos textos (códigos de un solo uso). */
export function sameToken(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

export const isLoopback = (addr) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(String(addr ?? ''));

/** ¿Está Claude Code instalado en este equipo? Se pregunta al propio programa; el resultado se guarda un minuto. */
export function createClaudeProbe({ exec = execFile, command = claudeCommand, ttlMs = 60_000, now = () => Date.now() } = {}) {
  let cached = null;
  return function probe({ fresh = false } = {}) {
    if (!fresh && cached && cached.at > now() - ttlMs) return Promise.resolve(cached.value);
    return new Promise((resolve) => {
      let bin;
      try { bin = command(); } catch (e) { resolve({ found: false, error: String(e.message).slice(0, 200) }); return; }
      const done = (err, stdout) => {
        const value = err
          ? { found: false, path: bin.file, error: err.code === 'ENOENT' ? 'No está instalado (o no está en el PATH)' : String(err.message).split('\n')[0].slice(0, 200) }
          : { found: true, path: bin.args.length ? bin.args[0] : bin.file, version: String(stdout).trim().split('\n')[0].slice(0, 80) };
        cached = { at: now(), value };
        resolve(value);
      };
      // En Windows algunos fallos al arrancar un programa (EINVAL, EPERM...) se lanzan en vez de llegar al callback.
      try { exec(bin.file, [...bin.args, '--version'], { timeout: 20_000, windowsHide: true, env: claudeEnv() }, done); } catch (e) { done(e, ''); }
    });
  };
}

/**
 * Supervisión por la entrada estándar (solo si el lanzador la pide con TEAMIT_SUPERVISED=1): "salir" apaga ordenadamente,
 * "reiniciar" sale con RESTART_CODE y, si la entrada se cierra (el lanzador ha muerto), también se apaga para no quedar huérfano.
 */
export function superviseStdin(stdin, onCommand) {
  let buf = '';
  stdin.setEncoding?.('utf8');
  stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim().toLowerCase();
      buf = buf.slice(i + 1);
      if (line === 'salir') onCommand('quit');
      else if (line === 'reiniciar') onCommand('restart');
    }
  });
  stdin.on('end', () => onCommand('quit'));
  stdin.on('error', () => onCommand('quit'));
  stdin.resume?.();
}
