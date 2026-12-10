import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isIP } from 'node:net';
import { matchRule, parseRules } from '../egress.js';
import { isBlockedHost } from '../netsafe.js';
import { autonomyOf } from '../autonomy.js';

/**
 * Reglas del Navegador de los agentes, sin nada de red ni de procesos (se prueban solas):
 *  - a dónde puede ir: solo a los destinos de red que autoriza el proyecto (su lista de salida), por http o https;
 *  - qué puede hacer: por debajo de «autónomo» solo mirar (abrir, leer, capturar, seguir enlaces, iniciar sesión con una
 *    credencial de lectura). Rellenar, pulsar y enviar formularios es un cambio: se propone y lo aprueba una persona;
 *  - dónde guarda lo suyo: un perfil propio por proyecto y agente dentro de la carpeta de datos de Teamit (nunca el
 *    navegador ni las sesiones de la persona), y las capturas y los pasos de cada ejecución al lado.
 */

export const BROWSER_ID = 'navegador';
export const BROWSER_NAME = 'Navegador';
/** Nombre del servidor en la configuración de Claude Code: las herramientas quedan como mcp__teamit_navegador__<herramienta>. */
export const BROWSER_SERVER = 'teamit_navegador';

/** Herramientas que solo miran: se pueden usar sin aprobación. */
export const READ_TOOLS = ['navegar', 'leer_pagina', 'captura', 'seguir_enlace', 'atras', 'iniciar_sesion'];
/** Herramientas que cambian algo en la web: solo en autonomía total; por debajo, se proponen y se aprueban. */
export const WRITE_TOOLS = ['actuar'];
export const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS];

export const isWriteTool = (name) => WRITE_TOOLS.includes(name);

/**
 * Cómo puede usar el navegador un proyecto ahora mismo:
 *  'off'   apagado (por defecto) o sin proyecto;
 *  'read'  solo mirar (consultar, proponer, confiar): las acciones se proponen;
 *  'write' también actuar (autónomo).
 */
export function browserMode(project) {
  if (!project?.browser_enabled) return 'off';
  return autonomyOf(project) === 'autonomo' ? 'write' : 'read';
}

/** ¿Puede usarse esta herramienta en este modo? */
export function toolAllowed(mode, tool) {
  if (mode === 'write') return ALL_TOOLS.includes(tool);
  if (mode === 'read') return READ_TOOLS.includes(tool);
  return false;
}

/** Destinos de red que el proyecto autoriza (su lista de salida, tal cual la escribió la persona). */
export function projectAllowList(project) {
  try {
    const list = JSON.parse(project?.egress_allow ?? '[]');
    return Array.isArray(list) ? list.map(String).filter((r) => parseRules([r]).length === 1) : [];
  } catch {
    return [];
  }
}

const LOOPBACK_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost']);
const isLoopbackHost = (h) => LOOPBACK_NAMES.has(h) || h.endsWith('.localhost') || h === '::1' || h === '::' || h === '0.0.0.0' || /^127\./.test(h);

/**
 * ¿Puede el navegador pedir esta dirección? Devuelve { ok: true, host, port } o { ok: false, host, why }.
 * `subresource`: lo pide la propia página (imágenes, scripts): data: y blob: no salen a la red y se dejan.
 * Igual que el proxy de salida: el loopback solo si la lista lo nombra con su dirección escrita tal cual.
 */
export function checkUrl(rules, url, { subresource = false } = {}) {
  let u;
  try { u = new URL(String(url)); } catch { return { ok: false, host: '', why: 'no es una dirección válida' }; }
  if (u.protocol === 'about:' && u.href === 'about:blank') return { ok: true, host: '', port: 0 };
  if (subresource && ['data:', 'blob:'].includes(u.protocol)) return { ok: true, host: '', port: 0 };
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, host: '', why: `el navegador solo abre páginas http y https (no ${u.protocol})` };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (u.username || u.password) return { ok: false, host, why: 'las direcciones con usuario o contraseña no se admiten (usa una credencial del Vault)' };
  if (isBlockedHost(host)) return { ok: false, host, why: 'destino prohibido (metadatos de nube o dirección link-local)' };
  const rule = matchRule(rules, host, port);
  if (!rule) return { ok: false, host, why: `${host}${u.port ? `:${u.port}` : ''} no está en la lista de destinos permitidos del proyecto` };
  if (isLoopbackHost(host) && !(isIP(host) && rule.host === host)) return { ok: false, host, why: 'la dirección de este equipo solo se permite si la lista la nombra con su IP' };
  return { ok: true, host, port };
}

/** Carpeta del Navegador dentro de los datos de Teamit (siempre absoluta: Claude Code arranca en la carpeta del proyecto). */
export function browserRoot(env = process.env) {
  return resolve(env.TEAMIT_BROWSER_DIR ?? join(dirname(env.TEAMIT_DB ?? 'data/teamit.db'), 'navegador'));
}

const safePart = (s) => String(s ?? 'general').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'general';

/** Perfil propio de un proyecto y un agente: cookies y sesiones aisladas del resto (y del navegador de la persona). */
export const profileDir = (root, projectId, agentId) => join(root, 'perfiles', safePart(projectId), safePart(agentId));
/** Dónde quedan las capturas y los pasos de una ejecución (o de una acción aprobada). */
export const traceDir = (root, key) => join(root, 'registros', safePart(key));

/** Edge o Chrome (o Chromium) instalados en este equipo. TEAMIT_BROWSER_PATH manda. null si no hay ninguno. */
export function findBrowser(env = process.env, platform = process.platform, exists = existsSync) {
  if (env.TEAMIT_BROWSER_PATH) return exists(env.TEAMIT_BROWSER_PATH) ? env.TEAMIT_BROWSER_PATH : null;
  const win = [env['PROGRAMFILES(X86)'] ?? env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', env.PROGRAMFILES ?? env.ProgramFiles ?? 'C:\\Program Files', env.LOCALAPPDATA ?? ''].filter(Boolean);
  const candidates = platform === 'win32'
    ? win.flatMap((base) => [join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(base, 'Chromium', 'Application', 'chrome.exe')])
    : platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'];
  return candidates.find((p) => exists(p)) ?? null;
}

/** Credenciales de inicio de sesión que llegan al navegador: solo el nombre, nunca el valor. */
export const loginNames = (logins) => logins.map((l) => l.name);
