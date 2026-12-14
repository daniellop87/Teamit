import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { fromRemoteEntry } from './remote.js';

/**
 * Lee lo que Claude Desktop tiene instalado en este equipo: los servidores de claude_desktop_config.json y las
 * extensiones (.dxt / .mcpb) con su manifest. Solo LEE y devuelve candidatos; no ejecuta nada.
 * Los datos sensibles (tokens, contraseñas) no se devuelven: quedan en `_secrets` para que el servidor los guarde
 * directamente en el Vault sin que pasen por el navegador.
 */

const MAX_FILE = 1_000_000;
const MAX_CANDIDATES = 200;
const SENSITIVE_NAME = /(token|secret|passw|pwd|api[_-]?key|apikey|credential|bearer|private[_-]?key|authorization|_key$)/i;
export const isSensitiveName = (name) => SENSITIVE_NAME.test(String(name));

export function desktopDir({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (env.TEAMIT_CLAUDE_DESKTOP_DIR) return env.TEAMIT_CLAUDE_DESKTOP_DIR;
  if (platform === 'win32') return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Claude');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Claude');
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'Claude');
}

export function readJson(file, warnings) {
  try {
    if (statSync(file).size > MAX_FILE) throw new Error('fichero demasiado grande');
    return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    warnings.push(`No se pudo leer ${file.split(sep).slice(-2).join('/')}: ${err.message}`);
    return null;
  }
}

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const strings = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === 'string') : []);

/**
 * Sustituye las variables de plantilla de un manifest (${__dirname}, ${HOME}, ${user_config.x}...).
 * Devuelve el texto y qué claves de user_config usó (para saber si dependía de un dato sensible).
 */
const ENCRYPTED = /^__encrypted__:/;

function substitute(text, ctx) {
  const used = { secret: new Set(), missing: new Set(), unknown: new Set(), encrypted: new Set() };
  const out = String(text).replace(/\$\{([^}]+)\}/g, (all, name) => {
    if (name === '__dirname') return ctx.dir;
    if (name === '/' || name === 'pathSeparator') return sep;
    if (name === 'HOME') return ctx.home;
    if (name === 'DESKTOP') return join(ctx.home, 'Desktop');
    if (name === 'DOCUMENTS') return join(ctx.home, 'Documents');
    if (name === 'DOWNLOADS') return join(ctx.home, 'Downloads');
    const m = /^user_config\.(.+)$/.exec(name);
    if (m) {
      const key = m[1];
      const decl = ctx.userConfig[key] ?? {};
      const value = ctx.values[key] ?? decl.default;
      const sensitive = decl.sensitive === true || isSensitiveName(key);
      const has = !(value === undefined || value === null || value === '');
      const text = has ? String(Array.isArray(value) ? value.join(',') : value) : '';
      // Lo sensible se trata como sensible tenga o no valor guardado: nunca se sustituye en claro.
      // Claude Desktop guarda cifrados los datos sensibles («__encrypted__:…»): ese texto no es la credencial, hay que pedirla.
      if (sensitive) { used.secret.add(key); if (has && !ENCRYPTED.test(text)) ctx.secretValues.set(key, text); else if (has) used.encrypted.add(key); return ''; }
      if (!has) { used.missing.add(key); return ''; }
      return text;
    }
    used.unknown.add(name);
    return all;
  });
  return { text: out, used };
}

function fromManifest(dirName, dir, manifest, settings, { platform, home }) {
  const warnings = [];
  const server = isObject(manifest.server) ? manifest.server : {};
  const base = isObject(server.mcp_config) ? server.mcp_config : {};
  const override = isObject(base.platforms) && isObject(base.platforms[platform]) ? base.platforms[platform] : {};
  let command = override.command ?? base.command;
  let args = override.args ?? base.args;
  const envIn = isObject(override.env) || isObject(base.env) ? { ...(isObject(base.env) ? base.env : {}), ...(isObject(override.env) ? override.env : {}) } : {};

  if (typeof command !== 'string' && typeof server.entry_point === 'string') {
    if (server.type === 'node') { command = 'node'; args = [join(dir, server.entry_point)]; }
    else if (server.type === 'python') { command = platform === 'win32' ? 'python' : 'python3'; args = [join(dir, server.entry_point)]; }
    else if (server.type === 'binary') { command = join(dir, server.entry_point); args = []; }
  }
  const candidate = {
    key: `ext:${dirName}`, source: 'desktop-extension', id: dirName,
    name: String(manifest.name ?? dirName), display_name: String(manifest.display_name ?? manifest.name ?? dirName),
    description: String(manifest.description ?? '').slice(0, 500), version: String(manifest.version ?? ''),
    command: null, args: [], env: {}, needs: [], warnings, importable: true,
    enabled_in_desktop: settings ? settings.isEnabled !== false : true, _secrets: {},
  };
  if (typeof command !== 'string' || !command.trim()) {
    warnings.push('El manifest no indica cómo arrancar el servidor.');
    candidate.importable = false;
    return candidate;
  }
  const ctx = {
    dir, home, userConfig: isObject(manifest.user_config) ? manifest.user_config : {},
    values: isObject(settings?.userConfig) ? settings.userConfig : {}, secretValues: new Map(),
  };
  const cmd = substitute(command, ctx);
  candidate.command = cmd.text;
  const issues = { secret: new Set(), missing: new Set(), unknown: new Set(), encrypted: new Set() };
  const merge = (u) => { for (const k of ['secret', 'missing', 'unknown', 'encrypted']) for (const x of u[k]) issues[k].add(x); };
  merge(cmd.used);
  candidate.args = strings(args).map((a) => {
    const r = substitute(a, ctx);
    merge(r.used);
    if (r.used.secret.size) { warnings.push('Un argumento depende de un dato sensible: no se puede importar de forma segura.'); candidate.importable = false; }
    return r.text;
  });
  for (const [name, raw] of Object.entries(envIn)) {
    if (typeof raw !== 'string') continue;
    const r = substitute(raw, ctx);
    merge(r.used);
    const fromSecret = r.used.secret.size > 0 || isSensitiveName(name);
    if (fromSecret) {
      const found = r.used.secret.size > 0 ? [...r.used.secret].some((k) => ctx.secretValues.has(k)) : r.text !== '';
      if (found) candidate._secrets[name] = r.used.secret.size > 0 ? [...r.used.secret].map((k) => ctx.secretValues.get(k)).join('') : r.text;
      const label = [...r.used.secret].map((k) => ctx.userConfig[k]?.title ?? k)[0] ?? name;
      candidate.needs.push({ env: name, label: String(label), found });
    } else candidate.env[name] = r.text;
  }
  for (const k of issues.missing) warnings.push(`Falta configurar «${ctx.userConfig[k]?.title ?? k}» en Claude Desktop.`);
  for (const k of issues.unknown) warnings.push(`Variable desconocida en el manifest: \${${k}}`);
  for (const k of issues.encrypted) warnings.push(`Claude Desktop guarda «${ctx.userConfig[k]?.title ?? k}» cifrado y no se puede copiar: pégalo en Teamit al importar (o después, en la ficha del conector).`);
  return candidate;
}

export function fromConfigServer(name, spec, { source = 'desktop-config', prefix = 'cfg', remote = true } = {}) {
  const warnings = [];
  const candidate = {
    key: `${prefix}:${name}`, source, id: name, name, display_name: name, description: '', version: '',
    command: null, args: [], env: {}, needs: [], warnings, importable: true, enabled_in_desktop: true, _secrets: {},
  };
  // Remota ({ type: 'http' | 'sse', url, headers }): se importa con el puente HTTP de Teamit; las cabeceras, al Vault.
  if (remote && isObject(spec) && typeof spec.url === 'string' && (spec.type === 'http' || spec.type === 'sse' || spec.type === 'streamable-http' || !spec.command)) {
    return fromRemoteEntry(name, spec, candidate);
  }
  if (!isObject(spec) || typeof spec.command !== 'string' || !spec.command.trim()) {
    warnings.push('Este servidor no tiene un comando para arrancar (puede ser remoto): no se puede importar.');
    candidate.importable = false;
    return candidate;
  }
  candidate.command = spec.command;
  candidate.args = strings(spec.args);
  for (const [k, v] of Object.entries(isObject(spec.env) ? spec.env : {})) {
    if (typeof v !== 'string') continue;
    if (isSensitiveName(k)) {
      candidate.needs.push({ env: k, label: k, found: v !== '' });
      if (v !== '') candidate._secrets[k] = v;
    } else candidate.env[k] = v;
  }
  return candidate;
}

/** Escanea la carpeta de Claude Desktop. Devuelve { dir, found, candidates, warnings }. Nunca lanza. */
export function scanDesktop(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const dir = opts.dir ?? desktopDir({ env: opts.env, platform, home });
  const warnings = [];
  const candidates = [];
  if (!existsSync(dir)) return { dir, found: false, candidates, warnings };

  const configFile = join(dir, 'claude_desktop_config.json');
  if (existsSync(configFile)) {
    const config = readJson(configFile, warnings);
    for (const [name, spec] of Object.entries(isObject(config?.mcpServers) ? config.mcpServers : {}).slice(0, MAX_CANDIDATES)) {
      candidates.push(fromConfigServer(String(name), spec));
    }
  }
  const extDir = join(dir, 'Claude Extensions');
  if (existsSync(extDir)) {
    let names = [];
    try { names = readdirSync(extDir).sort(); } catch (err) { warnings.push(`No se pudo leer Claude Extensions: ${err.message}`); }
    for (const dirName of names.slice(0, MAX_CANDIDATES)) {
      const full = join(extDir, dirName);
      const manifestFile = join(full, 'manifest.json');
      try { if (!statSync(full).isDirectory() || !existsSync(manifestFile)) continue; } catch { continue; }
      const manifest = readJson(manifestFile, warnings);
      if (!isObject(manifest)) continue;
      const settingsFile = join(dir, 'Claude Extensions Settings', `${dirName}.json`);
      const settings = existsSync(settingsFile) ? readJson(settingsFile, warnings) : null;
      candidates.push(fromManifest(dirName, full, manifest, settings, { platform, home }));
    }
  }
  return { dir, found: true, candidates: candidates.slice(0, MAX_CANDIDATES), warnings };
}

/** Candidato sin los datos sensibles, listo para enviarlo al navegador. */
export const publicCandidate = ({ _secrets, ...rest }) => rest;
