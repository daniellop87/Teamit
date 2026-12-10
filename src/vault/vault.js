import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, openDb } from '../db.js';
import { VaultError, keyId, loadKey, open, parseKey, seal } from './crypto.js';
import { AUTO_TYPES, FILE_FIELDS, INTERNAL_TYPES, SECRET_TYPES, computeValue, envPlan, hostsOf, inspectPrivateKey, normalizeParams, prefixOf, requiredFields, usageHint } from './access.js';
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
};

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
  const validToken = (r) => { const t = tokenCache.get(tokenKey(r)); return t && t.expires_at - 60_000 > now() ? t : null; };
  const wantsToken = (r) => r.type === 'oauth_client' && ['token', 'both'].includes(parse(r.params, {}).inject);

  /** Que credenciales corresponden a una ejecucion (sin descifrar nada todavia). */
  function selectFor({ projectId, agentId, mode = 'plan', connectorIds = [], ticketId = null, runId = null, types = null }) {
    const t = now();
    const grants = db.prepare('SELECT * FROM secret_grants WHERE project_id = ? AND expires_at > ?').all(projectId, t);
    const candidates = [];
    const withheld = [];
    for (const r of db.prepare('SELECT * FROM secrets WHERE enabled = 1').all()) {
      if (INTERNAL_TYPES.has(r.type)) continue; // de uso interno: nunca llegan a un agente
      if (types && !types.includes(r.type)) continue; // p. ej. el Navegador solo recibe inicios de sesión web
      if (r.scope === 'project' && r.project_id !== projectId) continue;
      if (r.connector_id && !connectorIds.includes(r.connector_id)) continue;
      const allow = parse(r.agent_ids, []);
      const granted = grants.some((g) => g.secret_id === r.id && (g.agent_id === null || g.agent_id === agentId));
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

  /** Llama al servidor de tokens del proveedor. Nunca se registra ni se devuelve nada de la peticion. */
  async function callTokenEndpoint(params, fields, form) {
    const url = new URL(params.token_url);
    if (!canSendSecret(url)) throw new VaultError('token_url debe ser https');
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
    if (!res.ok || typeof data.access_token !== 'string') {
      const code = typeof data.error === 'string' ? data.error.replace(/[^A-Za-z0-9_ .-]/g, '').slice(0, 60) : `HTTP ${res.status}`;
      throw new VaultError(`El servidor de tokens rechazo la petición (${code})`, 502);
    }
    return data;
  }

  const ttlOf = (data) => { const n = Number(data.expires_in); return Number.isFinite(n) && n > 0 ? Math.min(n, 86_400) : 3600; };

  /** Obtiene (o renueva) el token de acceso de una credencial OAuth y lo deja en memoria. Si el proveedor rota el refresh token, se guarda como version nueva. */
  async function mint(r) {
    const key = tokenKey(r);
    if (validToken(r)) return;
    if (tokenInflight.has(key)) return tokenInflight.get(key);
    const job = (async () => {
      const fields = readVersion(r.id, r.version);
      const params = parse(r.params, {});
      const grant = params.grant ?? 'client_credentials';
      const form = {};
      if (grant === 'client_credentials') {
        form.grant_type = 'client_credentials';
        if (params.audience) form.audience = params.audience;
      } else {
        if (!fields.refresh_token) throw new VaultError('Pendiente de autorizar: todavía no hay refresh token (autoriza la credencial desde el panel)', 409);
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
      tokenCache.set(`${r.id}:${version}`, { access_token: data.access_token, expires_at: now() + ttl * 1000, scope: typeof data.scope === 'string' ? data.scope.slice(0, 300) : params.scopes });
      audit('token_issued', { secret: r, detail: { grant, expires_in: ttl } });
    })();
    tokenInflight.set(key, job);
    try {
      await job;
      tokenErrors.delete(key);
    } catch (e) {
      tokenErrors.set(key, e.message);
      audit('token_error', { secret: r, detail: { error: e.message.slice(0, 150) } });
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
    grant({ secret_id, project_id, agent_id = null, hours = 24 }, actor, request_id = null) {
      const r = row(secret_id);
      const h = Math.min(Math.max(Number(hours) || 24, 1), 168);
      const id = randomUUID();
      db.prepare('INSERT INTO secret_grants (id, secret_id, agent_id, project_id, expires_at, granted_by, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, r.id, agent_id, project_id, now() + h * 3_600_000, actor, request_id, now());
      audit('grant', { secret: r, actor, project_id, detail: { agent: agent_id, hours: h } });
      return id;
    },
    grants: () => db.prepare('SELECT g.*, s.name AS secret_name FROM secret_grants g JOIN secrets s ON s.id = g.secret_id WHERE g.expires_at > ? ORDER BY g.expires_at').all(now()),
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
    decideRequest(id, decision, { actor, hours = 24, secret_id = null, note = '' }) {
      const q = db.prepare('SELECT * FROM secret_requests WHERE id = ?').get(id);
      if (!q) throw new VaultError('Petición no encontrada', 404);
      if (q.status !== 'pending') throw new VaultError(`La petición ya esta ${q.status}`, 409);
      if (decision === 'approve') {
        const sid = secret_id ?? q.secret_id;
        if (!sid) throw new VaultError('Indica a que secreto se concede el acceso (secret_id): la petición no apuntaba a uno existente');
        api.grant({ secret_id: sid, project_id: q.project_id, agent_id: q.agent_id, hours }, actor, id);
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
    oauthStart(id, actor) {
      const r = row(id);
      const params = parse(r.params, {});
      if (r.type !== 'oauth_client' || params.grant !== 'authorization_code') throw new VaultError('Esta credencial no usa autorización con consentimiento (grant authorization_code)', 409);
      if (!publicUrl) throw new VaultError('Define TEAMIT_PUBLIC_URL (la dirección publica del panel): el proveedor devuelve al usuario a esa dirección después de autorizar', 409);
      prunePending();
      if (pendingAuth.size >= 20) throw new VaultError('Hay demasiadas autorizaciones en curso: espera unos minutos', 429);
      const fields = readVersion(r.id, r.version);
      const state = randomBytes(24).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const redirect = new URL('/api/vault/oauth/callback', publicUrl).href;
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
      tokenCache.set(`${r.id}:${version}`, { access_token: data.access_token, expires_at: now() + ttlOf(data) * 1000, scope: params.scopes });
      audit('oauth_authorized', { secret: r, actor: p.actor, detail: { version } });
      return { name: r.name };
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
      } else if (r.type === 'oauth_client' && params.token_url) {
        tokenCache.delete(tokenKey(r));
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
