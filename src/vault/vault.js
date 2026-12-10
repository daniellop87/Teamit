import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, openDb } from '../db.js';
import { VaultError, keyId, loadKey, open, parseKey, seal } from './crypto.js';
import { AUTO_TYPES, FILE_FIELDS, INTERNAL_TYPES, SECRET_TYPES, computeValue, envPlan, hostsOf, inspectPrivateKey, msGraph, normalizeParams, prefixOf, requiredFields, usageHint } from './access.js';
import { assertSafeUrl, canSendSecret } from '../netsafe.js';

export { VaultError, SECRET_TYPES };

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const KEEP_VERSIONS = 5;
const MIN_VALUE = 6;

const NAME_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const FIELD_RE = /^[a-z][a-z0-9_]{0,40}$/;
const ENV_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
// Variables con las que un secreto podria secuestrar o debilitar el proceso del agente: nunca se pueden mapear.
const ENV_DENY = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'IFS', 'BASH_ENV', 'ENV', 'TMPDIR', 'TZ', 'LANG', 'TERM', 'EDITOR', 'VISUAL', 'CI', 'DEBUG']);
const ENV_DENY_PREFIX = ['ANTHROPIC_', 'CLAUDE', 'TEAMIT_', 'NODE_', 'NPM_', 'LD_', 'DYLD_', 'PYTHON', 'RUBY', 'PERL', 'GIT_', 'SSL_', 'CURL_', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSH_AUTH_SOCK', 'XDG_', 'LC_', 'AWS_EC2_METADATA'];

export function assertEnvName(name) {
  if (!ENV_RE.test(name)) throw new VaultError(`Nombre de variable no valido: ${name} (MAYUSCULAS, numeros y guion bajo)`);
  const lower = name.toUpperCase();
  if (ENV_DENY.has(lower) || ENV_DENY_PREFIX.some((p) => lower.startsWith(p))) {
    throw new VaultError(`La variable ${name} esta reservada y no se puede usar para una credencial`);
  }
}

const json = (v) => JSON.stringify(v);
const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

// Campos admitidos por los tipos con estructura fija (los demas aceptan campos libres).
const ALLOWED = {
  ssh: ['private_key', 'passphrase', 'password'],
  http_basic: ['password'],
  api_key: ['key'],
  web_login: ['password'],
  oauth_client: ['client_id', 'client_secret', 'refresh_token'],
  proxmox: ['secret'],
  service_key: ['key'],
  oauth2: ['client_id', 'client_secret', 'refresh_token'],
};

/** Una concesión «para siempre» caduca el 1 de enero del año 3000. */
export const FOREVER = 32_503_680_000_000;
/** Duraciones que ofrece una persona al conceder: 1 h, hasta el final del día, 7 días o siempre. */
export const GRANT_DURATIONS = ['1h', 'today', '7d', 'always'];
/** Errores del servidor de tokens que significan «hay que volver a iniciar sesión» (no un fallo pasajero). */
const REAUTH_ERRORS = new Set(['invalid_grant', 'interaction_required', 'consent_required', 'login_required', 'invalid_client', 'unauthorized_client']);

/** Quién inició sesión, a partir del id_token (solo para enseñarlo: no se usa para decidir nada). Nunca guarda el token. */
export function accountFromIdToken(idToken) {
  if (typeof idToken !== 'string') return null;
  const part = idToken.split('.')[1];
  if (!part) return null;
  try {
    const c = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    const clean = (v, n = 120) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').slice(0, n) : undefined);
    const out = { username: clean(c.preferred_username ?? c.upn ?? c.email), name: clean(c.name), tenant: clean(c.tid, 60) };
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}

/** Valida y normaliza los campos SECRETOS de un secreto. */
function normalizeFields(type, fields, params = {}) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) throw new VaultError('fields debe ser un objeto {campo: valor}');
  const names = Object.keys(fields);
  if (names.length > 20) throw new VaultError('Demasiados campos (máximo 20)');
  const out = {};
  for (const n of names) {
    if (!FIELD_RE.test(n)) throw new VaultError(`Nombre de campo no valido: ${n} (minusculas, numeros y guion bajo)`);
    if (ALLOWED[type] && !ALLOWED[type].includes(n)) throw new VaultError(`El tipo ${type} no admite el campo ${n} (admitidos: ${ALLOWED[type].join(', ')})`);
    const v = fields[n];
    if (typeof v !== 'string' || v.length < MIN_VALUE) throw new VaultError(`El campo ${n} debe ser un texto de al menos ${MIN_VALUE} caracteres (identificadores no secretos, como tenant o usuario, van en los parámetros)`);
    if (v.length > 20000) throw new VaultError(`El campo ${n} es demasiado largo`);
    out[n] = v;
  }
  for (const req of requiredFields(type, params, Object.keys(out))) if (!(req in out)) throw new VaultError(`Un secreto de tipo ${type} necesita el campo ${req}`);
  if ('passphrase' in out && !('private_key' in out)) throw new VaultError('La frase de paso solo tiene sentido con una clave privada');
  return out;
}

function defaultEnvMap(name, fieldNames) {
  const prefix = (/^[a-z]/.test(name) ? name : `s_${name}`).toUpperCase().replace(/[^A-Z0-9]/g, '_');
  return fieldNames.map((f) => ({
    env: fieldNames.length === 1 ? prefix : `${prefix}_${f.toUpperCase()}`,
    field: f,
    as: FILE_FIELDS.has(f) ? 'file' : 'env',
  }));
}

function normalizeEnvMap(map, fieldNames, name, params = {}) {
  const list = map === undefined || map === null ? defaultEnvMap(name, fieldNames) : map;
  if (!Array.isArray(list) || list.length > 40) throw new VaultError('env_map debe ser una lista');
  const seen = new Set();
  return list.map((m) => {
    const env = String(m?.env ?? '');
    assertEnvName(env);
    if (seen.has(env)) throw new VaultError(`La variable ${env} esta repetida`);
    seen.add(env);
    if (m.param) {
      if (!(m.param in params)) throw new VaultError(`env_map apunta al parámetro ${m.param}, que no existe`);
      return { env, param: m.param, as: m.as === 'file' ? 'file' : 'env' };
    }
    if (!fieldNames.includes(m.field)) throw new VaultError(`env_map apunta al campo ${m.field}, que no existe`);
    const as = m.as ?? (FILE_FIELDS.has(m.field) ? 'file' : 'env');
    if (!['env', 'file'].includes(as)) throw new VaultError('as debe ser "env" o "file"');
    return { env, field: m.field, as };
  });
}

/** Variables de entorno de una credencial: generadas solas (tipos con estructura) o por el mapa indicado (tipos libres). */
function computePlan(type, name, fieldNames, params, custom) {
  const auto = AUTO_TYPES.has(type) || (type === 'oauth_client' && !(params.inject === 'client' && custom));
  if (auto) {
    if (custom) throw new VaultError('Las variables de este tipo se generan solas y no se pueden personalizar');
    const plan = envPlan(type, name, fieldNames, params);
    for (const e of plan) assertEnvName(e.env);
    return plan;
  }
  return normalizeEnvMap(custom, fieldNames, name, params);
}

/**
 * Tapa los valores de las credenciales en cualquier texto: tal cual, escapados para JSON, en base64, codificados
 * como URL y, si son de varias lineas (claves PEM), cada linea larga por separado.
 */
export function makeRedactor(entries) {
  const needles = new Map();
  for (const { name, values } of entries) {
    for (const v of values) {
      const forms = new Set([v, JSON.stringify(v).slice(1, -1), Buffer.from(v).toString('base64'), encodeURIComponent(v)]);
      for (const line of v.split(/\r?\n/)) if (line.length >= 12) forms.add(line);
      for (const f of forms) if (f.length >= MIN_VALUE && !needles.has(f)) needles.set(f, name);
    }
  }
  const ordered = [...needles.entries()].sort((a, b) => b[0].length - a[0].length);
  return (text) => {
    let out = String(text ?? '');
    for (const [needle, name] of ordered) if (out.includes(needle)) out = out.split(needle).join(`[secreto:${name}]`);
    return out;
  };
}

/**
 * Vault de secretos: componente independiente (base de datos y clave propias, registro propio). No sabe nada de
 * Teamit: recibe ids de proyecto, conector y agente como texto.
 */
export function createVault({ db, key, keyInfo = {}, env = process.env, now = () => Date.now(), fetch: fetchImpl = globalThis.fetch, publicUrl = env.TEAMIT_PUBLIC_URL ?? '' }) {
  let kek = key;
  const tokenCache = new Map(); // `${id}:${version}` -> { access_token, expires_at, scope }: solo en memoria, nunca se guarda
  const tokenInflight = new Map();
  const tokenErrors = new Map();
  const pendingAuth = new Map(); // state -> { id, verifier, actor, exp, redirect }
  const pendingDevice = new Map(); // flow_id -> { id, actor, device_code, interval, exp, nextAt }: solo en memoria
  const revealEnabled = () => env.TEAMIT_VAULT_ALLOW_REVEAL === '1';
  const revealLog = new Map(); // actor -> instantes (limite de ritmo)
  const denyLog = new Map(); // evita repetir el mismo rechazo a cada ejecucion

  // --- clave maestra: se comprueba al abrir con un valor canario
  const meta = (k) => db.prepare('SELECT value FROM vault_meta WHERE key = ?').get(k)?.value;
  const setMeta = (k, v) => db.prepare('INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, v);
  if (!meta('canary')) {
    setMeta('canary', json(seal(kek, Buffer.from('teamit-vault'), 'canary')));
    setMeta('kid', keyId(kek));
  } else {
    try {
      open(kek, parse(meta('canary'), {}), 'canary');
    } catch {
      throw new VaultError('La clave maestra no corresponde a este vault (kid esperado ' + meta('kid') + '). No se puede abrir: sin la clave correcta no hay forma de leer los secretos.', 500);
    }
  }

  const audit = (action, { secret, actor = 'system', project_id = null, ticket_id = null, run_id = null, detail = {} } = {}) => {
    db.prepare('INSERT INTO vault_audit (id, at, actor, action, secret_id, secret_name, project_id, ticket_id, run_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      randomUUID(), now(), actor, action, secret?.id ?? null, secret?.name ?? null, project_id, ticket_id, run_id, json(detail).slice(0, 2000),
    );
  };

  const row = (id) => {
    const r = db.prepare('SELECT * FROM secrets WHERE id = ? OR name = ?').get(id, String(id).toLowerCase());
    if (!r) throw new VaultError('Secreto no encontrado', 404);
    return r;
  };

  /** Metadatos de un secreto, sin ningun valor. */
  const publicSecret = (r, at = now()) => {
    const days = r.rotate_every_days;
    return {
      id: r.id, name: r.name, description: r.description, type: r.type, level: r.level, scope: r.scope, project_id: r.project_id,
      connector_id: r.connector_id, agent_ids: parse(r.agent_ids, []), env_map: parse(r.env_map, []), enabled: !!r.enabled,
      params: parse(r.params, {}),
      env: parse(r.env_map, []).map((m) => ({ env: m.env, as: m.as ?? 'env', kind: m.field ? 'secreto' : m.param ? 'parametro' : 'calculada' })),
      ...(r.type === 'oauth_client' && parse(r.params, {}).grant === 'authorization_code' ? { authorization: hasField(r, 'refresh_token') ? 'authorized' : 'pending' } : {}),
      ...(r.type === 'oauth2' ? { oauth: oauthState(r) } : {}),
      expires_at: r.expires_at, rotate_every_days: days, version: r.version, created_by: r.created_by, created_at: r.created_at,
      updated_at: r.updated_at, last_rotated_at: r.last_rotated_at, last_used_at: r.last_used_at, use_count: r.use_count,
      expired: !!(r.expires_at && r.expires_at < at),
      expiring_soon: !!(r.expires_at && r.expires_at >= at && r.expires_at < at + 7 * 86_400_000),
      stale: !!(days && at - r.last_rotated_at > days * 86_400_000),
    };
  };

  const hasField = (r, f) => { try { return f in readVersion(r.id, r.version); } catch { return false; } };

  const writeVersion = (secretId, version, fields, actor, reason) => {
    const dek = randomBytes(32);
    const sealed = seal(dek, Buffer.from(json(fields)), `val:${secretId}:${version}`);
    const wrapped = seal(kek, dek, `dek:${secretId}:${version}`);
    db.prepare(
      `INSERT INTO secret_versions (secret_id, version, kid, wrapped_dek, dek_iv, dek_tag, iv, tag, ct, created_at, created_by, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(secretId, version, keyId(kek), wrapped.ct, wrapped.iv, wrapped.tag, sealed.iv, sealed.tag, sealed.ct, now(), actor, reason ?? null);
    db.prepare('DELETE FROM secret_versions WHERE secret_id = ? AND version <= ?').run(secretId, version - KEEP_VERSIONS);
  };

  const readVersion = (secretId, version) => {
    const v = db.prepare('SELECT * FROM secret_versions WHERE secret_id = ? AND version = ?').get(secretId, version);
    if (!v) throw new VaultError('Versión no encontrada', 404);
    const dek = open(kek, { iv: v.dek_iv, tag: v.dek_tag, ct: v.wrapped_dek }, `dek:${secretId}:${version}`);
    return parse(open(dek, { iv: v.iv, tag: v.tag, ct: v.ct }, `val:${secretId}:${version}`).toString('utf8'), {});
  };

  const tx = (fn) => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  function validateMeta(m, current = null) {
    const out = {};
    if (!current || 'name' in m) {
      const name = String(m.name ?? '').trim().toLowerCase();
      if (!NAME_RE.test(name)) throw new VaultError('name no valido: 2-64 caracteres en minusculas, numeros, punto, guion o guion bajo');
      out.name = name;
    }
    if (!current || 'type' in m) {
      if (!SECRET_TYPES.includes(m.type)) throw new VaultError(`type debe ser uno de: ${SECRET_TYPES.join(', ')}`);
      if (current && m.type !== current.type) throw new VaultError('El tipo no se puede cambiar: crea otra credencial');
      if (!current) out.type = m.type;
    }
    if ('description' in m) out.description = String(m.description ?? '').slice(0, 500);
    if ('level' in m || !current) {
      const level = m.level ?? 'read';
      if (!['read', 'write'].includes(level)) throw new VaultError('level debe ser "read" o "write"');
      out.level = level;
    }
    if (!current || 'scope' in m || 'project_id' in m) {
      const scope = m.scope ?? current?.scope ?? 'project';
      if (!['global', 'project'].includes(scope)) throw new VaultError('scope debe ser "global" o "project"');
      const pid = scope === 'global' ? null : m.project_id ?? current?.project_id ?? null;
      if (scope === 'project' && !pid) throw new VaultError('Un secreto de proyecto necesita project_id');
      out.scope = scope;
      out.project_id = pid;
    }
    if ('connector_id' in m) out.connector_id = m.connector_id || null;
    if ('agent_ids' in m) {
      if (!Array.isArray(m.agent_ids) || m.agent_ids.some((a) => typeof a !== 'string') || m.agent_ids.length > 50) throw new VaultError('agent_ids debe ser una lista de ids de agente');
      out.agent_ids = json([...new Set(m.agent_ids)]);
    }
    if ('enabled' in m) out.enabled = m.enabled ? 1 : 0;
    if ('expires_at' in m) {
      if (m.expires_at !== null && !Number.isFinite(m.expires_at)) throw new VaultError('expires_at debe ser una fecha (ms) o null');
      out.expires_at = m.expires_at;
    }
    if ('rotate_every_days' in m) {
      const d = m.rotate_every_days;
      if (d !== null && (!Number.isInteger(d) || d < 1 || d > 3650)) throw new VaultError('rotate_every_days debe ser un número entero de días o null');
      out.rotate_every_days = d;
    }
    return out;
  }


  // ------------------------------------------------------------ seleccion y tokens OAuth
  const tokenKey = (r) => `${r.id}:${r.version}`;
  // Margen para renovar antes de que caduque: los inicios de sesión de una persona (oauth2) se renuevan 5 minutos antes.
  const marginOf = (r) => (r.type === 'oauth2' ? 300_000 : 60_000);
  const validToken = (r) => {
    let t = tokenCache.get(tokenKey(r));
    if (!t && r.type === 'oauth2') t = loadToken(r);
    return t && t.expires_at - marginOf(r) > now() ? t : null;
  };
  const wantsToken = (r) => r.type === 'oauth2' || (r.type === 'oauth_client' && ['token', 'both'].includes(parse(r.params, {}).inject));

  // --- token de acceso de los inicios de sesión (oauth2): cifrado con la clave maestra, ligado al secreto y a su versión
  const tokenRow = (id) => db.prepare('SELECT * FROM oauth_tokens WHERE secret_id = ?').get(id);
  const tokenAad = (id, version) => `tok:${id}:${version}`;
  function loadToken(r) {
    const t = tokenRow(r.id);
    if (!t || !t.ct || t.version !== r.version) return null;
    try {
      const access_token = open(kek, { iv: t.iv, tag: t.tag, ct: t.ct }, tokenAad(r.id, t.version)).toString('utf8');
      const v = { access_token, expires_at: Number(t.expires_at), scope: parse(r.params, {}).scopes };
      tokenCache.set(tokenKey(r), v);
      return v;
    } catch { return null; }
  }
  /** Guarda el estado del inicio de sesión. `token` (opcional) se cifra; la cuenta, el estado y el error no son secretos. */
  function saveOAuthState(id, version, { token, account, status, error, signedIn } = {}) {
    const cur = tokenRow(id);
    const same = cur && cur.version === version;
    const t = now();
    const sealed = token ? seal(kek, Buffer.from(token.access_token), tokenAad(id, version)) : null;
    const n = {
      kid: sealed ? keyId(kek) : same ? cur.kid : null,
      iv: sealed ? sealed.iv : same ? cur.iv : null,
      tag: sealed ? sealed.tag : same ? cur.tag : null,
      ct: sealed ? sealed.ct : same ? cur.ct : null,
      expires_at: token ? token.expires_at : same ? cur.expires_at : null,
      account: account ? json(account) : cur?.account ?? '{}',
      status: status ?? cur?.status ?? 'pending',
      last_error: error === undefined ? cur?.last_error ?? null : error,
      signed_in_at: signedIn ? t : cur?.signed_in_at ?? null,
      refreshed_at: token ? t : cur?.refreshed_at ?? null,
    };
    db.prepare(`INSERT INTO oauth_tokens (secret_id, version, kid, iv, tag, ct, expires_at, account, status, last_error, signed_in_at, refreshed_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (secret_id) DO UPDATE SET version = excluded.version, kid = excluded.kid, iv = excluded.iv, tag = excluded.tag, ct = excluded.ct,
        expires_at = excluded.expires_at, account = excluded.account, status = excluded.status, last_error = excluded.last_error,
        signed_in_at = excluded.signed_in_at, refreshed_at = excluded.refreshed_at, updated_at = excluded.updated_at`)
      .run(id, version, n.kid, n.iv, n.tag, n.ct, n.expires_at, n.account, n.status, n.last_error, n.signed_in_at, n.refreshed_at, t);
    if (token) tokenCache.set(`${id}:${version}`, token);
  }
  /** Estado público del inicio de sesión (sin tokens). */
  function oauthState(r) {
    const t = tokenRow(r.id);
    const p = parse(r.params, {});
    return {
      provider: p.provider ?? 'generic', flow: p.flow ?? null, tenant: p.tenant ?? null, scopes: p.scopes ?? '',
      status: t?.status ?? 'pending', account: parse(t?.account, {}) ?? {},
      token_expires_at: t?.ct && t.version === r.version ? Number(t.expires_at) : null,
      signed_in_at: t?.signed_in_at ?? null, refreshed_at: t?.refreshed_at ?? null, last_error: t?.last_error ?? null,
    };
  }
  /** Qué cuenta ha iniciado sesión: el id_token o, en Microsoft y si los permisos lo dejan, Graph /me. */
  async function accountOf(params, data) {
    const fromId = accountFromIdToken(data.id_token);
    if (fromId) return fromId;
    if (params.provider !== 'microsoft' || !/graph\.microsoft\.com/.test(params.scopes ?? '')) return null;
    try {
      const res = await fetchImpl(`${msGraph(env)}/v1.0/me?%24select=displayName,userPrincipalName,mail`, { headers: { authorization: `Bearer ${data.access_token}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      const me = JSON.parse((await res.text()).slice(0, 20_000));
      const clean = (v) => (typeof v === 'string' ? v.slice(0, 120) : undefined);
      const out = { username: clean(me.userPrincipalName ?? me.mail), name: clean(me.displayName) };
      return out.username || out.name ? out : null;
    } catch { return null; }
  }

  /** Que credenciales corresponden a una ejecucion (sin descifrar nada todavia). */
  function selectFor({ projectId, agentId, mode = 'plan', connectorIds = [], ticketId = null, runId = null, types = null }) {
    const t = now();
    const grants = db.prepare('SELECT * FROM secret_grants WHERE project_id = ? AND expires_at > ?').all(projectId, t);
    const candidates = [];
    const withheld = [];
    for (const r of db.prepare('SELECT * FROM secrets WHERE enabled = 1').all()) {
      if (INTERNAL_TYPES.has(r.type)) continue; // de uso interno: nunca llegan a un agente
      if (types && !types.includes(r.type)) continue; // p. ej. el Navegador solo recibe inicios de sesión web
      // Una concesión (una persona dijo que sí para este proyecto y este agente) vale aunque la credencial sea de otro proyecto.
      const granted = grants.some((g) => g.secret_id === r.id && (g.agent_id === null || g.agent_id === agentId));
      if (r.scope === 'project' && r.project_id !== projectId && !granted) continue;
      if (r.connector_id && !connectorIds.includes(r.connector_id)) continue;
      const allow = parse(r.agent_ids, []);
      if (allow.length && !allow.includes(agentId) && !granted) continue;
      if (r.expires_at && r.expires_at < t) {
        const k = `${r.id}:${agentId}`;
        if ((denyLog.get(k) ?? 0) < t - 3_600_000) { denyLog.set(k, t); audit('deny', { secret: r, actor: `agent:${agentId}`, project_id: projectId, ticket_id: ticketId, run_id: runId, detail: { why: 'caducado' } }); }
        continue;
      }
      if (r.level === 'write' && mode !== 'act') { withheld.push({ name: r.name, level: r.level, why: 'solo con plan aprobado' }); continue; }
      candidates.push(r);
    }
    return { candidates, withheld };
  }

  /** Envía un formulario al proveedor (servidor de tokens o de códigos de dispositivo). Devuelve { ok, status, data, error }. */
  async function postForm(endpoint, params, fields, form) {
    const url = new URL(endpoint);
    if (!canSendSecret(url)) throw new VaultError('La dirección del proveedor debe ser https');
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    const body = new URLSearchParams(form);
    if (fields.client_id) {
      if (params.client_auth === 'basic' && fields.client_secret) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(fields.client_id)}:${encodeURIComponent(fields.client_secret)}`).toString('base64')}`;
      else { body.set('client_id', fields.client_id); if (fields.client_secret) body.set('client_secret', fields.client_secret); }
    }
    let res;
    try {
      res = await fetchImpl(url.href, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      throw new VaultError(`No se pudo contactar con el servidor de tokens (${e.name === 'TimeoutError' ? 'tiempo agotado' : 'error de red'})`, 502);
    }
    const text = (await res.text()).slice(0, 50_000);
    let data = {};
    try { data = JSON.parse(text); } catch { /* respuesta que no es JSON */ }
    // Solo el código de error (p. ej. invalid_grant): la descripción del proveedor puede llevar datos y no se guarda.
    const error = typeof data.error === 'string' ? data.error.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60) : null;
    return { ok: res.ok, status: res.status, data, error };
  }

  /** Llama al servidor de tokens del proveedor. Nunca se registra ni se devuelve nada de la petición. */
  async function callTokenEndpoint(params, fields, form) {
    const r = await postForm(params.token_url, params, fields, form);
    if (!r.ok || typeof r.data.access_token !== 'string') {
      const e = new VaultError(`El servidor de tokens rechazo la petición (${r.error ?? `HTTP ${r.status}`})`, 502);
      e.code = r.error ?? `http_${r.status}`;
      throw e;
    }
    return r.data;
  }

  const ttlOf = (data) => { const n = Number(data.expires_in); return Number.isFinite(n) && n > 0 ? Math.min(n, 86_400) : 3600; };

  /** Obtiene (o renueva) el token de acceso de una credencial OAuth y lo deja en memoria. Si el proveedor rota el refresh token, se guarda como version nueva. */
  async function mint(r, { force = false } = {}) {
    const key = tokenKey(r);
    if (!force && validToken(r)) return;
    if (tokenInflight.has(key)) return tokenInflight.get(key);
    const job = (async () => {
      const fields = readVersion(r.id, r.version);
      const params = parse(r.params, {});
      const grant = r.type === 'oauth2' ? 'refresh_token' : params.grant ?? 'client_credentials';
      const form = {};
      if (grant === 'client_credentials') {
        form.grant_type = 'client_credentials';
        if (params.audience) form.audience = params.audience;
      } else {
        if (!fields.refresh_token) throw new VaultError(r.type === 'oauth2' ? 'Falta iniciar sesión: entra desde Credenciales («Iniciar sesión»)' : 'Pendiente de autorizar: todavía no hay refresh token (autoriza la credencial desde el panel)', 409);
        form.grant_type = 'refresh_token';
        form.refresh_token = fields.refresh_token;
      }
      if (params.scopes) form.scope = params.scopes;
      const data = await callTokenEndpoint(params, fields, form);
      const ttl = ttlOf(data);
      let version = r.version;
      if (grant !== 'client_credentials' && typeof data.refresh_token === 'string' && data.refresh_token.length >= MIN_VALUE && data.refresh_token !== fields.refresh_token) {
        version = api.setValue(r.id, { refresh_token: data.refresh_token }, { actor: 'system', reason: 'rotacion del refresh token por el proveedor' });
      }
      const token = { access_token: data.access_token, expires_at: now() + ttl * 1000, scope: typeof data.scope === 'string' ? data.scope.slice(0, 300) : params.scopes };
      if (r.type === 'oauth2') saveOAuthState(r.id, version, { token, status: 'ok', error: null, account: accountFromIdToken(data.id_token) ?? undefined });
      else tokenCache.set(`${r.id}:${version}`, token);
      audit('token_issued', { secret: r, detail: { grant, expires_in: ttl } });
    })();
    tokenInflight.set(key, job);
    try {
      await job;
      tokenErrors.delete(key);
    } catch (e) {
      tokenErrors.set(key, e.message);
      audit('token_error', { secret: r, detail: { error: e.message.slice(0, 150), ...(e.code ? { code: e.code } : {}) } });
      // Un inicio de sesión que el proveedor ya no acepta: hay que volver a entrar (la Bandeja lo avisa). Un fallo de red, no.
      if (r.type === 'oauth2' && REAUTH_ERRORS.has(e.code)) saveOAuthState(r.id, r.version, { status: 'reauth', error: e.code });
      throw e;
    } finally {
      tokenInflight.delete(key);
    }
  }

  const prunePending = () => { for (const [k, v] of pendingAuth) if (v.exp < now()) pendingAuth.delete(k); };

  const api = {
    keyInfo: () => ({ kid: meta('kid'), source: keyInfo.source ?? 'directa', path: keyInfo.path ?? null }),

    create(input, actor = 'system') {
      const m = validateMeta(input);
      const params = normalizeParams(m.type, input.params);
      const fields = normalizeFields(m.type, input.fields ?? {}, params);
      const envMap = computePlan(m.type, m.name, Object.keys(fields), params, input.env_map);
      if (db.prepare('SELECT 1 AS x FROM secrets WHERE name = ?').get(m.name)) throw new VaultError('Ya existe un secreto con ese nombre', 409);
      const id = randomUUID();
      const t = now();
      tx(() => {
        db.prepare(
          `INSERT INTO secrets (id, name, description, type, level, scope, project_id, connector_id, agent_ids, env_map, params, enabled, expires_at, rotate_every_days, version, created_by, created_at, updated_at, last_rotated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        ).run(id, m.name, m.description ?? '', m.type, m.level, m.scope, m.project_id, m.connector_id ?? null, m.agent_ids ?? '[]', json(envMap), json(params), m.enabled ?? 1, m.expires_at ?? null, m.rotate_every_days ?? null, actor, t, t, t);
        writeVersion(id, 1, fields, actor, 'creacion');
      });
      audit('create', { secret: { id, name: m.name }, actor, project_id: m.project_id, detail: { type: m.type, level: m.level, scope: m.scope } });
      return id;
    },

    get: (id) => publicSecret(row(id)),
    list: ({ project_id, scope } = {}) =>
      db.prepare('SELECT * FROM secrets ORDER BY name').all().filter((r) => (!project_id || r.project_id === project_id || r.scope === 'global') && (!scope || r.scope === scope)).map((r) => publicSecret(r)),

    versions: (id) => db.prepare('SELECT version, kid, created_at, created_by, reason FROM secret_versions WHERE secret_id = ? ORDER BY version DESC').all(row(id).id),

    /** Cambia solo los metadatos y la politica (no el valor). */
    update(id, patch, actor = 'system') {
      const r = row(id);
      const m = validateMeta(patch, r);
      const fieldsNow = readVersion(r.id, r.version);
      const newParams = 'params' in patch ? normalizeParams(r.type, { ...parse(r.params, {}), ...patch.params }) : parse(r.params, {});
      if ('params' in patch) normalizeFields(r.type, fieldsNow, newParams); // los campos actuales deben seguir cumpliendo lo que exige el tipo
      // Los tipos con estructura regeneran sus variables si cambian los parametros o el nombre.
      const autoNow = AUTO_TYPES.has(r.type) || (r.type === 'oauth_client' && newParams.inject !== 'client');
      let envMap;
      if ('env_map' in patch || (autoNow && ('params' in patch || (m.name && m.name !== r.name)))) {
        envMap = json(computePlan(r.type, m.name ?? r.name, Object.keys(fieldsNow), newParams, patch.env_map));
      }
      if (m.name && m.name !== r.name && db.prepare('SELECT 1 AS x FROM secrets WHERE name = ?').get(m.name)) throw new VaultError('Ya existe un secreto con ese nombre', 409);
      const sets = { ...m, ...(envMap ? { env_map: envMap } : {}), ...('params' in patch ? { params: json(newParams) } : {}) };
      const keys = Object.keys(sets);
      if (!keys.length) throw new VaultError('Nada que actualizar');
      db.prepare(`UPDATE secrets SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => sets[k]), now(), r.id);
      audit('update', { secret: r, actor, project_id: r.project_id, detail: { changed: keys } });
      return publicSecret(row(r.id));
    },

    /** Nueva version del valor (rotacion). Por defecto se mezclan los campos nuevos con los anteriores; `replace` sustituye todo. */
    setValue(id, fields, { actor = 'system', reason = '', replace = false } = {}) {
      const r = row(id);
      const merged = replace ? { ...fields } : { ...readVersion(r.id, r.version), ...fields };
      const clean = normalizeFields(r.type, merged, parse(r.params, {}));
      const map = parse(r.env_map, []);
      for (const e of map) if (e.field && !(e.field in clean)) throw new VaultError(`El campo ${e.field} lo usa la variable ${e.env}: no se puede quitar`);
      const version = r.version + 1;
      tx(() => {
        writeVersion(r.id, version, clean, actor, reason);
        db.prepare('UPDATE secrets SET version = ?, updated_at = ?, last_rotated_at = ? WHERE id = ?').run(version, now(), now(), r.id);
      });
      audit('rotate', { secret: r, actor, project_id: r.project_id, detail: { version, reason: String(reason).slice(0, 200) } });
      return version;
    },

    rollback(id, version, actor = 'system') {
      const r = row(id);
      const fields = readVersion(r.id, version);
      const next = api.setValue(r.id, fields, { actor, reason: `vuelta a la version ${version}`, replace: true });
      audit('rollback', { secret: r, actor, project_id: r.project_id, detail: { from: version, to: next } });
      return next;
    },

    /** Muestra el valor. Desactivado por defecto (TEAMIT_VAULT_ALLOW_REVEAL=1), exige motivo, limitado y siempre auditado. */
    reveal(id, actor, reason) {
      const r = row(id);
      if (!revealEnabled()) {
        audit('reveal_denied', { secret: r, actor, detail: { why: 'desactivado' } });
        throw new VaultError('Ver los valores esta desactivado en este servidor (TEAMIT_VAULT_ALLOW_REVEAL=1). Para cambiar un valor, rotalo.', 403);
      }
      if (String(reason ?? '').trim().length < 5) throw new VaultError('Indica el motivo (mínimo 5 caracteres)');
      const recent = (revealLog.get(actor) ?? []).filter((t) => t > now() - 3_600_000);
      if (recent.length >= 10) throw new VaultError('Demasiadas consultas de valores en la última hora', 429);
      revealLog.set(actor, [...recent, now()]);
      audit('reveal', { secret: r, actor, project_id: r.project_id, detail: { reason: String(reason).slice(0, 200) } });
      return readVersion(r.id, r.version);
    },

    remove(id, actor = 'system') {
      const r = row(id);
      db.prepare('DELETE FROM secrets WHERE id = ?').run(r.id);
      audit('delete', { secret: r, actor, project_id: r.project_id });
    },

    auditLog({ secret_id, action, limit = 100 } = {}) {
      const where = [];
      const args = [];
      if (secret_id) { where.push('secret_id = ?'); args.push(secret_id); }
      if (action) { where.push('action = ?'); args.push(action); }
      return db.prepare(`SELECT * FROM vault_audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC, rowid DESC LIMIT ?`).all(...args, Math.min(limit, 500)).map((e) => ({ ...e, detail: parse(e.detail, {}) }));
    },

    // ------------------------------------------------------------ concesiones y peticiones
    /**
     * Hasta cuándo vale una concesión. `duration`: '1h', 'today' (hasta el final del día, al menos 1 hora), '7d' o 'always'.
     * Sin duración, `hours` (1 a 168, por defecto 24), como antes.
     */
    grantUntil({ duration, hours } = {}) {
      const t = now();
      if (duration !== undefined && duration !== null && duration !== '') {
        if (!GRANT_DURATIONS.includes(duration)) throw new VaultError(`duration debe ser uno de: ${GRANT_DURATIONS.join(', ')}`);
        if (duration === '1h') return t + 3_600_000;
        if (duration === '7d') return t + 7 * 86_400_000;
        if (duration === 'always') return FOREVER;
        const end = new Date(t);
        end.setHours(23, 59, 59, 999);
        return Math.max(end.getTime(), t + 3_600_000);
      }
      const h = Math.min(Math.max(Number(hours) || 24, 1), 168);
      return t + h * 3_600_000;
    },
    grant({ secret_id, project_id, agent_id = null, hours = 24, duration = null }, actor, request_id = null) {
      const r = row(secret_id);
      const until = api.grantUntil({ duration, hours });
      const id = randomUUID();
      db.prepare('INSERT INTO secret_grants (id, secret_id, agent_id, project_id, expires_at, granted_by, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, r.id, agent_id, project_id, until, actor, request_id, now());
      audit('grant', { secret: r, actor, project_id, detail: { agent: agent_id, ...(duration ? { duration } : { hours: Math.round((until - now()) / 3_600_000) }) } });
      return id;
    },
    grants: () => db.prepare('SELECT g.*, s.name AS secret_name FROM secret_grants g JOIN secrets s ON s.id = g.secret_id WHERE g.expires_at > ? ORDER BY g.expires_at').all(now())
      .map((g) => ({ ...g, forever: g.expires_at >= FOREVER })),
    revokeGrant(id, actor) {
      const g = db.prepare('SELECT * FROM secret_grants WHERE id = ?').get(id);
      if (!g) throw new VaultError('Concesión no encontrada', 404);
      db.prepare('DELETE FROM secret_grants WHERE id = ?').run(id);
      audit('grant_revoked', { secret: { id: g.secret_id }, actor, project_id: g.project_id });
    },

    /** Un agente pide una credencial que no tiene. Una persona decide. Nunca contiene valores. */
    createRequest({ agent_id, project_id, ticket_id = null, secret = '', reason = '' }) {
      const wanted = String(secret).slice(0, 200);
      const found = db.prepare('SELECT * FROM secrets WHERE name = ?').get(wanted.trim().toLowerCase());
      const dup = db.prepare("SELECT 1 AS x FROM secret_requests WHERE status = 'pending' AND agent_id = ? AND project_id = ? AND COALESCE(secret_name, wanted) = ?").get(agent_id, project_id, found?.name ?? wanted);
      if (dup || !wanted.trim()) return null;
      const id = randomUUID();
      db.prepare('INSERT INTO secret_requests (id, secret_id, secret_name, wanted, agent_id, project_id, ticket_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, found?.id ?? null, found?.name ?? null, wanted, agent_id, project_id, ticket_id, String(reason).slice(0, 500), now(),
      );
      audit('request', { secret: found ?? { name: wanted }, actor: `agent:${agent_id}`, project_id, ticket_id, detail: { known: !!found } });
      return id;
    },
    requests: ({ status } = {}) => db.prepare(`SELECT * FROM secret_requests ${status ? 'WHERE status = ?' : ''} ORDER BY created_at DESC LIMIT 200`).all(...(status ? [status] : [])),
    request: (id) => db.prepare('SELECT * FROM secret_requests WHERE id = ?').get(id) ?? null,
    decideRequest(id, decision, { actor, hours = 24, duration = null, secret_id = null, note = '' }) {
      const q = db.prepare('SELECT * FROM secret_requests WHERE id = ?').get(id);
      if (!q) throw new VaultError('Petición no encontrada', 404);
      if (q.status !== 'pending') throw new VaultError(`La petición ya esta ${q.status}`, 409);
      if (decision === 'approve') {
        const sid = secret_id || q.secret_id;
        if (!sid) throw new VaultError('Indica a que secreto se concede el acceso (secret_id): la petición no apuntaba a uno existente');
        api.grant({ secret_id: sid, project_id: q.project_id, agent_id: q.agent_id, hours, duration }, actor, id);
        db.prepare("UPDATE secret_requests SET status = 'approved', secret_id = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ?").run(row(sid).id, actor, now(), String(note).slice(0, 500), id);
      } else if (decision === 'reject') {
        db.prepare("UPDATE secret_requests SET status = 'rejected', decided_by = ?, decided_at = ?, note = ? WHERE id = ?").run(actor, now(), String(note).slice(0, 500), id);
      } else throw new VaultError('decisión debe ser "approve" o "reject"');
      audit(decision === 'approve' ? 'request_approved' : 'request_rejected', { secret: { id: q.secret_id, name: q.secret_name }, actor, project_id: q.project_id });
      return db.prepare('SELECT * FROM secret_requests WHERE id = ?').get(id);
    },

    // ------------------------------------------------------------ entrega a una ejecucion
    /**
     * Resuelve que credenciales recibe una ejecucion y las prepara: variables de entorno y ficheros temporales 0600.
     * Reglas: habilitado, no caducado, ambito (global o el mismo proyecto), conector disponible, agente autorizado (o con
     * concesion vigente) y nivel: las de escritura solo en ejecuciones con plan aprobado (`mode === 'act'`).
     * Las credenciales OAuth con `inject: token` entregan un token de corta duracion (hay que pedirlo antes con `prefetch`,
     * o usar `forRun`). Devuelve { env, used, withheld, errors, redact, cleanup }. Cada uso queda en el registro del vault.
     */
    resolveForRun(ctx) {
      const { projectId, agentId, mode = 'plan', ticketId = null, runId = null } = ctx;
      const t = now();
      const { candidates, withheld } = selectFor(ctx);
      // si dos secretos usan la misma variable, gana el mas especifico (conector > proyecto > global; con lista de agentes > sin ella)
      const score = (r) => (r.connector_id ? 4 : 0) + (r.scope === 'project' ? 2 : 0) + (parse(r.agent_ids, []).length ? 1 : 0);
      candidates.sort((a, b) => score(a) - score(b));

      const envOut = {};
      const filePaths = {};
      const used = [];
      const redactEntries = [];
      const errors = [];
      let dir = null;
      const writeFile = (env, text) => {
        dir ??= mkdtempSync(join(tmpdir(), 'teamit-secretos-'));
        chmodSync(dir, 0o700);
        const file = join(dir, env.toLowerCase());
        writeFileSync(file, text.endsWith('\n') ? text : text + '\n', { mode: 0o600 });
        return file;
      };
      for (const c of candidates) {
        const r = db.prepare('SELECT * FROM secrets WHERE id = ?').get(c.id) ?? c; // fresca: un token pudo rotar el refresh token
        let fields;
        try {
          fields = readVersion(r.id, r.version);
        } catch (e) {
          errors.push({ name: r.name, error: e.message });
          audit('error', { secret: r, actor: `agent:${agentId}`, project_id: projectId, ticket_id: ticketId, run_id: runId, detail: { error: e.message.slice(0, 120) } });
          continue;
        }
        const params = parse(r.params, {});
        const token = wantsToken(r) ? validToken(r) : null;
        const prefix = prefixOf(r.name);
        const derived = [];
        const envNames = [];
        const fileEnv = [];
        const plan = parse(r.env_map, []);
        let tokenMissing = false;
        // 1.o: variables que salen directamente de un campo o de un parametro; 2.o: las calculadas (cabeceras, argumentos)
        for (const m of plan.filter((e) => !e.computed)) {
          const value = m.field ? fields[m.field] : params[m.param];
          if (value === undefined) continue;
          if (m.as === 'file') { const f = writeFile(m.env, value); envOut[m.env] = f; filePaths[m.env] = f; fileEnv.push(m.env); } else envOut[m.env] = value;
          envNames.push(m.env);
        }
        // Dentro del aislamiento no hay red directa: SSH sale por el proxy de salida (ProxyCommand con nc a traves del socket).
        if (r.type === 'ssh' && ctx.viaProxy) {
          const f = writeFile(`${prefix}_SSH_CONFIG`, 'Host *\n  ProxyCommand nc -X connect -x 127.0.0.1:3128 %h %p\n');
          envOut[`${prefix}_SSH_CONFIG`] = f;
          filePaths[`${prefix}_SSH_CONFIG`] = f;
          fileEnv.push(`${prefix}_SSH_CONFIG`);
        }
        for (const m of plan.filter((e) => e.computed)) {
          if (['access_token', 'bearer_header', 'token_expires_at'].includes(m.computed) && !token) { tokenMissing = true; continue; }
          const v = computeValue(m.computed, { fields, params, token, files: filePaths, env: envOut, prefix });
          if (v === undefined) continue;
          envOut[m.env] = v;
          envNames.push(m.env);
          if (['basic_header', 'api_key_header', 'bearer_header', 'access_token'].includes(m.computed)) derived.push(v);
          if (m.computed === 'basic_header') derived.push(Buffer.from(`${params.username}:${fields.password}`).toString('base64'));
        }
        if (tokenMissing) {
          errors.push({ name: r.name, error: tokenErrors.get(tokenKey(r)) ?? 'No hay token disponible para esta credencial' });
          if (!envNames.length) continue;
        }
        redactEntries.push({ name: r.name, values: [...Object.values(fields), ...derived, ...(token ? [token.access_token] : [])] });
        used.push({ id: r.id, name: r.name, version: r.version, level: r.level, type: r.type, env: envNames, file_env: fileEnv, hosts: hostsOf(r.type, params), hint: usageHint(r.type, r.name, envNames, params) });
        db.prepare('UPDATE secrets SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?').run(t, r.id);
        audit('use', { secret: r, actor: `agent:${agentId}`, project_id: projectId, ticket_id: ticketId, run_id: runId, detail: { mode, version: r.version } });
      }
      return {
        env: envOut,
        used,
        withheld,
        errors,
        redact: makeRedactor(redactEntries),
        dir, // directorio de los ficheros temporales de credenciales (null si no hay): el aislamiento lo monta en solo lectura
        cleanup: () => { if (dir) rmSync(dir, { recursive: true, force: true }); },
      };
    },

    /**
     * Uso INTERNO de una credencial por parte de Teamit (no de un agente): devuelve { params, fields } y lo deja en el registro.
     * Solo para tipos internos (proxmox, service_key), activos y no caducados.
     */
    internal(name, { purpose = '', actor = 'system:broker' } = {}) {
      const r = db.prepare('SELECT * FROM secrets WHERE name = ?').get(String(name).toLowerCase());
      if (!r) throw new VaultError(`No existe la credencial ${name}`, 404);
      if (!INTERNAL_TYPES.has(r.type)) throw new VaultError('Esa credencial no es de uso interno', 403);
      if (!r.enabled) throw new VaultError(`La credencial ${name} esta desactivada`, 409);
      if (r.expires_at && r.expires_at < now()) throw new VaultError(`La credencial ${name} ha caducado`, 409);
      const fields = readVersion(r.id, r.version);
      db.prepare('UPDATE secrets SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?').run(now(), r.id);
      audit('internal_use', { secret: r, actor, detail: { purpose: String(purpose).slice(0, 80) } });
      return { params: parse(r.params, {}), fields, version: r.version };
    },

    /**
     * El token de acceso de un inicio de sesión (oauth2) para una lectura que hace el propio Teamit (no un agente): por
     * ejemplo, Recordatorios leyendo Teams con Microsoft Graph. Lo renueva si hace falta y lo anota en el registro como
     * «usada por Teamit». Nunca sale por la API: solo lo pide el código del servidor.
     */
    async bearer(id, { purpose = '', actor = 'system:teamit' } = {}) {
      const r = row(id);
      if (r.type !== 'oauth2') throw new VaultError('Esa credencial no es un inicio de sesión', 409);
      if (!r.enabled) throw new VaultError(`La credencial ${r.name} esta desactivada`, 409);
      await mint(r);
      const cur = row(id);
      const t = validToken(cur);
      if (!t) throw new VaultError('No hay token de acceso: vuelve a iniciar sesión en Credenciales', 409);
      db.prepare('UPDATE secrets SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?').run(now(), r.id);
      audit('internal_use', { secret: cur, actor, detail: { purpose: String(purpose).slice(0, 80) } });
      return { access_token: t.access_token, expires_at: t.expires_at, account: oauthState(cur).account ?? {} };
    },

    /**
     * Credenciales que no sirven: guardan el texto cifrado de Claude Desktop («__encrypted__:…») en vez del valor real.
     * Pasaba al importar extensiones de Claude Desktop antes de la 0.3.2. Devuelve solo los identificadores y nombres.
     */
    desktopPlaceholders() {
      const out = [];
      for (const r of db.prepare('SELECT * FROM secrets').all()) {
        let fields;
        try { fields = readVersion(r.id, r.version); } catch { continue; }
        if (Object.values(fields ?? {}).some((v) => /^__encrypted__:/.test(String(v)))) out.push({ id: r.id, name: r.name, connector_id: r.connector_id });
      }
      return out;
    },

    /** Pide (o renueva) los tokens de las credenciales OAuth que va a recibir una ejecucion. Los fallos se informan en `errors` al resolver. */
    async prefetch(ctx) {
      const { candidates } = selectFor(ctx);
      for (const r of candidates) {
        if (!wantsToken(r)) continue;
        try { await mint(r); } catch { /* ya anotado en tokenErrors y en el registro */ }
      }
    },

    /** Lo que usa el orquestador: prepara los tokens y despues resuelve. */
    async forRun(ctx) {
      await api.prefetch(ctx);
      return api.resolveForRun(ctx);
    },

    // ------------------------------------------------------------ OAuth con consentimiento (authorization code + PKCE)
    /** Inicia la autorizacion: devuelve la direccion a la que debe ir el administrador para conceder el acceso. */
    oauthStart(id, actor, { base = '' } = {}) {
      const r = row(id);
      const params = parse(r.params, {});
      const codeFlow = (r.type === 'oauth_client' && params.grant === 'authorization_code') || (r.type === 'oauth2' && params.flow === 'authorization_code');
      if (!codeFlow) throw new VaultError('Esta credencial no usa autorización con consentimiento (grant authorization_code)', 409);
      // Sin dirección pública vale la del propio equipo (http://localhost o 127.0.0.1): los proveedores la admiten para apps de escritorio.
      const loopback = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(base) ? base : '';
      const site = publicUrl || loopback;
      if (!site) throw new VaultError('Define TEAMIT_PUBLIC_URL (la dirección publica del panel): el proveedor devuelve al usuario a esa dirección después de autorizar', 409);
      prunePending();
      if (pendingAuth.size >= 20) throw new VaultError('Hay demasiadas autorizaciones en curso: espera unos minutos', 429);
      const fields = readVersion(r.id, r.version);
      const state = randomBytes(24).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const redirect = new URL('/api/vault/oauth/callback', site).href;
      const u = new URL(params.auth_url);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', fields.client_id);
      u.searchParams.set('redirect_uri', redirect);
      u.searchParams.set('state', state);
      u.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
      u.searchParams.set('code_challenge_method', 'S256');
      if (params.scopes) u.searchParams.set('scope', params.scopes);
      if (params.audience) u.searchParams.set('audience', params.audience);
      for (const pair of String(params.auth_params ?? '').split('&').filter(Boolean)) { const [k, v = ''] = pair.split('='); u.searchParams.set(k, v); }
      pendingAuth.set(state, { id: r.id, verifier, actor, exp: now() + 600_000, redirect });
      audit('oauth_start', { secret: r, actor });
      return { url: u.href, redirect_uri: redirect, expires_in: 600 };
    },

    /** Vuelta del proveedor: canjea el codigo (de un solo uso, con PKCE) y guarda el refresh token cifrado. El `state` es secreto, de un solo uso y caduca a los 10 minutos. */
    async oauthCallback({ state, code, error }) {
      prunePending();
      const p = pendingAuth.get(String(state ?? ''));
      if (!p) throw new VaultError('La autorización no es valida o ha caducado. Inicia el proceso otra vez desde el panel.', 400);
      pendingAuth.delete(String(state));
      const r = row(p.id);
      if (error) { audit('oauth_denied', { secret: r, actor: p.actor }); throw new VaultError('El proveedor no concedio la autorización', 400); }
      if (typeof code !== 'string' || code.length < 4 || code.length > 4000) throw new VaultError('Falta el código de autorización', 400);
      const params = parse(r.params, {});
      const fields = readVersion(r.id, r.version);
      let data;
      try {
        data = await callTokenEndpoint(params, fields, { grant_type: 'authorization_code', code, redirect_uri: p.redirect, code_verifier: p.verifier });
      } catch (e) { audit('oauth_error', { secret: r, actor: p.actor, detail: { error: e.message.slice(0, 150) } }); throw e; }
      if (typeof data.refresh_token !== 'string' || data.refresh_token.length < MIN_VALUE) {
        throw new VaultError('El proveedor no devolvio un refresh token (suele hacer falta pedir acceso sin conexión: parámetro auth_params, por ejemplo access_type=offline&prompt=consent)', 502);
      }
      const version = api.setValue(r.id, { refresh_token: data.refresh_token }, { actor: p.actor, reason: 'autorizacion OAuth' });
      const token = { access_token: data.access_token, expires_at: now() + ttlOf(data) * 1000, scope: params.scopes };
      if (r.type === 'oauth2') saveOAuthState(r.id, version, { token, status: 'ok', error: null, signedIn: true, account: (await accountOf(params, data)) ?? undefined });
      else tokenCache.set(`${r.id}:${version}`, token);
      audit('oauth_authorized', { secret: r, actor: p.actor, detail: { version } });
      return { name: r.name };
    },

    // ------------------------------------------------------------ inicio de sesión con código de dispositivo (RFC 8628)
    /**
     * Empieza el inicio de sesión: pide al proveedor un código para la persona. Devuelve lo que hay que enseñarle
     * ({ flow_id, user_code, verification_uri, expires_in, interval }). El device_code no sale nunca del servidor.
     */
    async oauthDeviceStart(id, actor) {
      const r = row(id);
      const params = parse(r.params, {});
      if (r.type !== 'oauth2' || !params.device_url) throw new VaultError('Esta credencial no inicia sesión con código de dispositivo', 409);
      for (const [k, v] of pendingDevice) if (v.exp < now() || v.id === r.id) pendingDevice.delete(k); // uno a la vez por credencial
      if (pendingDevice.size >= 20) throw new VaultError('Hay demasiados inicios de sesión en curso: espera unos minutos', 429);
      const fields = readVersion(r.id, r.version);
      const res = await postForm(params.device_url, params, { client_id: fields.client_id }, { scope: params.scopes });
      const d = res.data;
      if (!res.ok || typeof d.device_code !== 'string' || typeof d.user_code !== 'string') {
        audit('oauth_error', { secret: r, actor, detail: { step: 'device_start', code: res.error ?? `http_${res.status}` } });
        const hint = res.error === 'unauthorized_client' || res.error === 'invalid_client'
          ? ': revisa el id de la aplicación y que tenga activado «Permitir flujos de clientes públicos»' : '';
        throw new VaultError(`El proveedor no dio un código para iniciar sesión (${res.error ?? `HTTP ${res.status}`})${hint}`, 502);
      }
      const expiresIn = Math.min(Math.max(Number(d.expires_in) || 900, 60), 1800);
      const interval = Math.min(Math.max(Number(d.interval) || 5, 1), 60);
      const verification = (() => { try { const u = assertSafeUrl(d.verification_uri ?? d.verification_url); return canSendSecret(u) ? u.href : null; } catch { return null; } })();
      const flowId = randomBytes(18).toString('base64url');
      pendingDevice.set(flowId, { id: r.id, actor, device_code: d.device_code, interval, exp: now() + expiresIn * 1000, nextAt: now() });
      audit('oauth_start', { secret: r, actor, detail: { flow: 'device_code' } });
      return {
        flow_id: flowId, user_code: String(d.user_code).slice(0, 40),
        verification_uri: verification ?? (params.provider === 'microsoft' ? 'https://microsoft.com/devicelogin' : null),
        expires_in: expiresIn, interval,
      };
    },

    /**
     * Un paso de la espera: pregunta una vez al proveedor si la persona ya ha entrado. Respeta el intervalo que pide el
     * proveedor (y lo alarga con slow_down). Devuelve { status: pending|ok|declined|expired|error, interval, account?, error? }.
     */
    async oauthDevicePoll(flowId) {
      const f = pendingDevice.get(String(flowId ?? ''));
      if (!f) return { status: 'expired' };
      const r = row(f.id);
      if (f.exp < now()) { pendingDevice.delete(flowId); audit('oauth_denied', { secret: r, actor: f.actor, detail: { why: 'expired_token' } }); return { status: 'expired' }; }
      if (now() < f.nextAt) return { status: 'pending', interval: f.interval };
      f.nextAt = now() + f.interval * 1000;
      const params = parse(r.params, {});
      const fields = readVersion(r.id, r.version);
      let res;
      try {
        res = await postForm(params.token_url, params, fields, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: f.device_code });
      } catch (e) { return { status: 'pending', interval: f.interval, error: e.message }; } // red: se reintenta en la próxima vuelta
      const d = res.data;
      if (res.ok && typeof d.access_token === 'string') {
        pendingDevice.delete(flowId);
        if (typeof d.refresh_token !== 'string' || d.refresh_token.length < MIN_VALUE) {
          audit('oauth_error', { secret: r, actor: f.actor, detail: { step: 'device_poll', code: 'sin_refresh_token' } });
          return { status: 'error', error: 'El proveedor no devolvió un refresh token: añade offline_access a los permisos' };
        }
        const version = api.setValue(r.id, { refresh_token: d.refresh_token }, { actor: f.actor, reason: 'inicio de sesión (código de dispositivo)' });
        const account = await accountOf(params, d);
        saveOAuthState(r.id, version, { token: { access_token: d.access_token, expires_at: now() + ttlOf(d) * 1000, scope: params.scopes }, status: 'ok', error: null, signedIn: true, account: account ?? undefined });
        audit('oauth_authorized', { secret: r, actor: f.actor, detail: { version, flow: 'device_code' } });
        return { status: 'ok', name: r.name, account: account ?? {} };
      }
      if (res.error === 'authorization_pending') return { status: 'pending', interval: f.interval };
      if (res.error === 'slow_down') { f.interval = Math.min(f.interval + 5, 60); f.nextAt = now() + f.interval * 1000; return { status: 'pending', interval: f.interval }; }
      pendingDevice.delete(flowId);
      if (res.error === 'authorization_declined' || res.error === 'access_denied') { audit('oauth_denied', { secret: r, actor: f.actor, detail: { why: res.error } }); return { status: 'declined' }; }
      if (res.error === 'expired_token') { audit('oauth_denied', { secret: r, actor: f.actor, detail: { why: 'expired_token' } }); return { status: 'expired' }; }
      audit('oauth_error', { secret: r, actor: f.actor, detail: { step: 'device_poll', code: res.error ?? `http_${res.status}` } });
      return { status: 'error', error: `El proveedor rechazó el inicio de sesión (${res.error ?? `HTTP ${res.status}`})` };
    },

    /** Inicios de sesión que hay que repetir (el proveedor ya no acepta el refresh token). Sin secretos. */
    oauthAttention() {
      return db.prepare("SELECT s.*, o.last_error, o.updated_at AS since, o.account FROM oauth_tokens o JOIN secrets s ON s.id = o.secret_id WHERE o.status = 'reauth' AND s.enabled = 1 ORDER BY o.updated_at DESC")
        .all().map((r) => ({ id: r.id, name: r.name, description: r.description, params: parse(r.params, {}), provider: parse(r.params, {}).provider ?? 'generic', account: parse(r.account, {}), error: r.last_error, since: r.since, scope: r.scope, project_id: r.project_id }));
    },

    /**
     * Renueva antes de que caduquen los tokens de los inicios de sesión en uso (usados o renovados en las últimas 24 h):
     * así un agente siempre recibe uno vigente y, si el proveedor ya no lo acepta, la Bandeja lo sabe antes de hacer falta.
     */
    async refreshDue({ within = 600_000 } = {}) {
      const out = { refreshed: 0, failed: 0 };
      const rows = db.prepare("SELECT s.* FROM secrets s JOIN oauth_tokens o ON o.secret_id = s.id WHERE s.type = 'oauth2' AND s.enabled = 1 AND o.status = 'ok'").all();
      for (const r of rows) {
        const st = tokenRow(r.id);
        const active = Math.max(r.last_used_at ?? 0, st?.signed_in_at ?? 0) > now() - 86_400_000;
        const exp = st?.version === r.version && st.ct ? Number(st.expires_at) : 0;
        if (!active || exp - within > now()) continue;
        try { await mint(r, { force: true }); out.refreshed += 1; } catch { out.failed += 1; }
      }
      return out;
    },

    /**
     * Uso de cada credencial según su registro (últimos 30 días): qué agentes la han recibido, el último uso, la última
     * prueba y el último fallo al pedir un token. Nunca valores.
     */
    usage() {
      const out = {};
      const rows = db.prepare("SELECT secret_id, action, actor, at, detail FROM vault_audit WHERE secret_id IS NOT NULL AND at > ? AND action IN ('use', 'internal_use', 'test', 'token_error', 'token_issued', 'oauth_authorized') ORDER BY at DESC LIMIT 5000").all(now() - 30 * 86_400_000);
      for (const e of rows) {
        const u = (out[e.secret_id] ??= { agents: [], last_use: null, last_test: null, last_token_error: null, last_token_ok: null });
        if (e.action === 'use' || e.action === 'internal_use') {
          u.last_use ??= { at: e.at, actor: e.actor };
          const a = /^agent:(.+)$/.exec(e.actor)?.[1];
          if (a && !u.agents.includes(a) && u.agents.length < 20) u.agents.push(a);
        } else if (e.action === 'test') u.last_test ??= { at: e.at, ok: parse(e.detail, {}).ok ?? null };
        else if (e.action === 'token_error') u.last_token_error ??= e.at;
        else u.last_token_ok ??= e.at;
      }
      return out;
    },

    // ------------------------------------------------------------ probar una credencial
    /** Comprueba que una credencial funciona (sin devolver nunca secretos): valida la clave SSH, hace una peticion de prueba o pide un token. */
    async test(id, actor = 'system') {
      const r = row(id);
      const fields = readVersion(r.id, r.version);
      const params = parse(r.params, {});
      let result;
      const httpTest = async (url, headers) => {
        let u;
        try { u = assertSafeUrl(url); } catch (e) { return { ok: false, error: e.message }; }
        if (headers && !canSendSecret(u)) return { ok: false, error: 'La direccion de prueba debe ser https: las credenciales no viajan por http' };
        try {
          const res = await fetchImpl(u.href, { method: 'GET', headers: headers ?? {}, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
          return { ok: res.status < 400, status: res.status };
        } catch (e) {
          return { ok: false, error: e.name === 'TimeoutError' ? 'tiempo agotado' : 'no se pudo conectar' };
        }
      };
      if (r.type === 'ssh' || r.type === 'ssh_key') {
        if (fields.private_key) {
          result = inspectPrivateKey(fields.private_key, fields.passphrase, createPrivateKey, createPublicKey);
          if (result.ok && r.type === 'ssh' && !params.known_hosts) result.warning = 'Sin known_hosts: la primera conexion aceptara la huella del servidor sin verificarla. Anade el parametro known_hosts para evitar suplantaciones.';
        } else result = { ok: null, note: 'Acceso por contrasena: no se puede comprobar sin conectar con el servidor' };
      } else if (r.type === 'http_basic' || r.type === 'api_key') {
        if (!params.url) result = { ok: null, note: 'Anade el parametro url (una direccion que exija esta credencial) para poder probarla' };
        else {
          const kind = r.type === 'http_basic' ? 'basic_header' : 'api_key_header';
          const header = r.type === 'http_basic' ? 'Authorization' : params.header;
          result = await httpTest(params.url, { [header]: computeValue(kind, { fields, params }) });
        }
      } else if (r.type === 'web_login') {
        result = { ...(await httpTest(params.login_url)), note: 'Solo comprueba que la pagina de acceso responde; no inicia sesion' };
        if (result.ok === false && result.status) result.ok = result.status < 500;
      } else if (r.type === 'oauth2' && !fields.refresh_token) {
        result = { ok: null, note: 'Falta iniciar sesión: pulsa «Iniciar sesión» y entra con la cuenta que usarán los agentes' };
      } else if ((r.type === 'oauth_client' && params.token_url) || r.type === 'oauth2') {
        tokenCache.delete(tokenKey(r));
        if (r.type === 'oauth2') db.prepare('UPDATE oauth_tokens SET ct = NULL WHERE secret_id = ?').run(r.id); // pide uno nuevo de verdad
        try {
          await mint(r);
          const tk = tokenCache.get(tokenKey(row(r.id)));
          result = { ok: true, expires_in: tk ? Math.round((tk.expires_at - now()) / 1000) : null, scope: tk?.scope ?? null };
        } catch (e) { result = { ok: false, error: e.message }; }
      } else result = { ok: null, note: 'Este tipo no tiene prueba automatica' };
      audit('test', { secret: r, actor, detail: { ok: result.ok } });
      return result;
    },

    // ------------------------------------------------------------ salud y mantenimiento
    health(at = now()) {
      const all = db.prepare('SELECT * FROM secrets WHERE enabled = 1').all().map((r) => publicSecret(r, at));
      return {
        expired: all.filter((s) => s.expired).map((s) => s.name),
        expiring: all.filter((s) => s.expiring_soon).map((s) => s.name),
        stale: all.filter((s) => s.stale).map((s) => s.name),
        reauth: api.oauthAttention().map((s) => s.name),
        pending_requests: Number(db.prepare("SELECT COUNT(*) AS n FROM secret_requests WHERE status = 'pending'").get().n),
      };
    },
    status() {
      return {
        ...api.keyInfo(),
        secrets: Number(db.prepare('SELECT COUNT(*) AS n FROM secrets').get().n),
        reveal_enabled: revealEnabled(),
        warnings: keyInfo.warnings ?? [],
        ...api.health(),
      };
    },
    /** Borra las concesiones caducadas y los ficheros temporales de credenciales que hayan quedado de ejecuciones interrumpidas. */
    sweep() {
      let swept = 0;
      try {
        for (const d of readdirSync(tmpdir())) {
          if (!d.startsWith('teamit-secretos-')) continue;
          const p = join(tmpdir(), d);
          if (Date.now() - statSync(p).mtimeMs > 3_600_000) { rmSync(p, { recursive: true, force: true }); swept += 1; }
        }
      } catch { /* sin acceso al directorio temporal */ }
      return db.prepare('DELETE FROM secret_grants WHERE expires_at < ?').run(now() - 86_400_000).changes + swept;
    },

    /** Cambia la clave maestra: vuelve a envolver todas las claves de datos con la nueva. Los valores no se descifran ni se reescriben. */
    rewrap(newKeyB64) {
      const next = parseKey(newKeyB64);
      tx(() => {
        for (const v of db.prepare('SELECT * FROM secret_versions').all()) {
          const dek = open(kek, { iv: v.dek_iv, tag: v.dek_tag, ct: v.wrapped_dek }, `dek:${v.secret_id}:${v.version}`);
          const w = seal(next, dek, `dek:${v.secret_id}:${v.version}`);
          db.prepare('UPDATE secret_versions SET wrapped_dek = ?, dek_iv = ?, dek_tag = ?, kid = ? WHERE secret_id = ? AND version = ?').run(w.ct, w.iv, w.tag, keyId(next), v.secret_id, v.version);
        }
        // Los tokens de acceso guardados van cifrados con la clave maestra directamente: se vuelven a cifrar con la nueva.
        for (const t of db.prepare('SELECT * FROM oauth_tokens WHERE ct IS NOT NULL').all()) {
          const plain = open(kek, { iv: t.iv, tag: t.tag, ct: t.ct }, tokenAad(t.secret_id, t.version));
          const w = seal(next, plain, tokenAad(t.secret_id, t.version));
          db.prepare('UPDATE oauth_tokens SET iv = ?, tag = ?, ct = ?, kid = ? WHERE secret_id = ?').run(w.iv, w.tag, w.ct, keyId(next), t.secret_id);
        }
        setMeta('canary', json(seal(next, Buffer.from('teamit-vault'), 'canary')));
        setMeta('kid', keyId(next));
      });
      kek = next;
      audit('rewrap', { actor: 'system', detail: { kid: keyId(next) } });
      return keyId(next);
    },
    /** Copia consistente del vault (ya cifrada). */
    backup(file) {
      db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      chmodSync(file, 0o600);
      audit('backup', { actor: 'system' });
      return file;
    },
    close: () => db.close(),
  };
  return api;
}

/** Abre (o crea) el vault en un directorio propio: <dir>/vault.db. La clave se resuelve segun loadKey. */
export function openVault({ dir = 'data/vault', env = process.env } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = loadKey({ env: { ...env, TEAMIT_VAULT_KEY_FILE: env.TEAMIT_VAULT_KEY_FILE }, dir });
  const dbPath = env.TEAMIT_VAULT_DB ?? join(dir, 'vault.db');
  // El fichero se crea YA con 0600: SQLite da a los ficheros auxiliares (-wal, -shm) los mismos permisos que la base.
  if (dbPath !== ':memory:' && !existsSync(dbPath)) writeFileSync(dbPath, '', { mode: 0o600 });
  const db = openDb(dbPath);
  migrate(db, MIGRATIONS);
  try { chmodSync(dbPath, 0o600); } catch { /* en memoria o sin permisos */ }
  return createVault({ db, key: info.key, keyInfo: info, env });
}
