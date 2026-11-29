import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, openDb } from '../db.js';
import { VaultError, keyId, loadKey, open, parseKey, seal } from './crypto.js';

export { VaultError };

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const KEEP_VERSIONS = 5;
const MIN_VALUE = 6;

// Que campos exige cada tipo de credencial.
const TYPES = {
  token: ['token'],
  password: ['password'],
  ssh_key: ['private_key'],
  certificate: ['certificate', 'private_key'],
  oauth_client: ['client_id', 'client_secret'],
  connection_string: ['url'],
  generic: [],
};
export const SECRET_TYPES = Object.keys(TYPES);
const FILE_FIELDS = new Set(['private_key', 'certificate']); // por defecto se entregan como fichero 0600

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

/** Valida y normaliza los campos de un secreto. */
function normalizeFields(type, fields) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) throw new VaultError('fields debe ser un objeto {campo: valor}');
  const names = Object.keys(fields);
  if (names.length > 20) throw new VaultError('Demasiados campos (maximo 20)');
  const out = {};
  for (const n of names) {
    if (!FIELD_RE.test(n)) throw new VaultError(`Nombre de campo no valido: ${n} (minusculas, numeros y guion bajo)`);
    const v = fields[n];
    if (typeof v !== 'string' || v.length < MIN_VALUE) throw new VaultError(`El campo ${n} debe ser un texto de al menos ${MIN_VALUE} caracteres (identificadores no secretos, como tenant o usuario, van en la configuracion del conector)`);
    if (v.length > 20000) throw new VaultError(`El campo ${n} es demasiado largo`);
    out[n] = v;
  }
  for (const req of TYPES[type] ?? []) if (!(req in out)) throw new VaultError(`Un secreto de tipo ${type} necesita el campo ${req}`);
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

function normalizeEnvMap(map, fieldNames, name) {
  const list = map === undefined || map === null ? defaultEnvMap(name, fieldNames) : map;
  if (!Array.isArray(list) || list.length > 40) throw new VaultError('env_map debe ser una lista');
  const seen = new Set();
  return list.map((m) => {
    const env = String(m?.env ?? '');
    assertEnvName(env);
    if (seen.has(env)) throw new VaultError(`La variable ${env} esta repetida`);
    seen.add(env);
    if (!fieldNames.includes(m.field)) throw new VaultError(`env_map apunta al campo ${m.field}, que no existe`);
    const as = m.as ?? (FILE_FIELDS.has(m.field) ? 'file' : 'env');
    if (!['env', 'file'].includes(as)) throw new VaultError('as debe ser "env" o "file"');
    return { env, field: m.field, as };
  });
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
export function createVault({ db, key, keyInfo = {}, env = process.env, now = () => Date.now() }) {
  let kek = key;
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
      expires_at: r.expires_at, rotate_every_days: days, version: r.version, created_by: r.created_by, created_at: r.created_at,
      updated_at: r.updated_at, last_rotated_at: r.last_rotated_at, last_used_at: r.last_used_at, use_count: r.use_count,
      expired: !!(r.expires_at && r.expires_at < at),
      expiring_soon: !!(r.expires_at && r.expires_at >= at && r.expires_at < at + 7 * 86_400_000),
      stale: !!(days && at - r.last_rotated_at > days * 86_400_000),
    };
  };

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
    if (!v) throw new VaultError('Version no encontrada', 404);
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
      out.type = m.type;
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
      if (d !== null && (!Number.isInteger(d) || d < 1 || d > 3650)) throw new VaultError('rotate_every_days debe ser un numero entero de dias o null');
      out.rotate_every_days = d;
    }
    return out;
  }

  const api = {
    keyInfo: () => ({ kid: meta('kid'), source: keyInfo.source ?? 'directa', path: keyInfo.path ?? null }),

    create(input, actor = 'system') {
      const m = validateMeta(input);
      const fields = normalizeFields(m.type, input.fields ?? {});
      const envMap = normalizeEnvMap(input.env_map, Object.keys(fields), m.name);
      if (db.prepare('SELECT 1 AS x FROM secrets WHERE name = ?').get(m.name)) throw new VaultError('Ya existe un secreto con ese nombre', 409);
      const id = randomUUID();
      const t = now();
      tx(() => {
        db.prepare(
          `INSERT INTO secrets (id, name, description, type, level, scope, project_id, connector_id, agent_ids, env_map, enabled, expires_at, rotate_every_days, version, created_by, created_at, updated_at, last_rotated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        ).run(id, m.name, m.description ?? '', m.type, m.level, m.scope, m.project_id, m.connector_id ?? null, m.agent_ids ?? '[]', json(envMap), m.enabled ?? 1, m.expires_at ?? null, m.rotate_every_days ?? null, actor, t, t, t);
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
      let envMap;
      if ('env_map' in patch) envMap = json(normalizeEnvMap(patch.env_map, Object.keys(readVersion(r.id, r.version)), m.name ?? r.name));
      if (m.name && m.name !== r.name && db.prepare('SELECT 1 AS x FROM secrets WHERE name = ?').get(m.name)) throw new VaultError('Ya existe un secreto con ese nombre', 409);
      const sets = { ...m, ...(envMap ? { env_map: envMap } : {}) };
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
      const clean = normalizeFields(r.type, merged);
      const map = parse(r.env_map, []);
      for (const e of map) if (!(e.field in clean)) throw new VaultError(`El campo ${e.field} lo usa la variable ${e.env}: no se puede quitar`);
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
      if (String(reason ?? '').trim().length < 5) throw new VaultError('Indica el motivo (minimo 5 caracteres)');
      const recent = (revealLog.get(actor) ?? []).filter((t) => t > now() - 3_600_000);
      if (recent.length >= 10) throw new VaultError('Demasiadas consultas de valores en la ultima hora', 429);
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
      if (!g) throw new VaultError('Concesion no encontrada', 404);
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
      if (!q) throw new VaultError('Peticion no encontrada', 404);
      if (q.status !== 'pending') throw new VaultError(`La peticion ya esta ${q.status}`, 409);
      if (decision === 'approve') {
        const sid = secret_id ?? q.secret_id;
        if (!sid) throw new VaultError('Indica a que secreto se concede el acceso (secret_id): la peticion no apuntaba a uno existente');
        api.grant({ secret_id: sid, project_id: q.project_id, agent_id: q.agent_id, hours }, actor, id);
        db.prepare("UPDATE secret_requests SET status = 'approved', secret_id = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ?").run(row(sid).id, actor, now(), String(note).slice(0, 500), id);
      } else if (decision === 'reject') {
        db.prepare("UPDATE secret_requests SET status = 'rejected', decided_by = ?, decided_at = ?, note = ? WHERE id = ?").run(actor, now(), String(note).slice(0, 500), id);
      } else throw new VaultError('decision debe ser "approve" o "reject"');
      audit(decision === 'approve' ? 'request_approved' : 'request_rejected', { secret: { id: q.secret_id, name: q.secret_name }, actor, project_id: q.project_id });
      return db.prepare('SELECT * FROM secret_requests WHERE id = ?').get(id);
    },

    // ------------------------------------------------------------ entrega a una ejecucion
    /**
     * Resuelve que credenciales recibe una ejecucion y las prepara: variables de entorno y ficheros temporales 0600.
     * Reglas: habilitado, no caducado, ambito (global o el mismo proyecto), conector disponible, agente autorizado (o con
     * concesion vigente) y nivel: las de escritura solo en ejecuciones con plan aprobado (`mode === 'act'`).
     * Devuelve { env, used, withheld, redact, cleanup }. Cada uso queda en el registro del vault.
     */
    resolveForRun({ projectId, agentId, mode = 'plan', connectorIds = [], ticketId = null, runId = null }) {
      const t = now();
      const grants = db.prepare('SELECT * FROM secret_grants WHERE project_id = ? AND expires_at > ?').all(projectId, t);
      const candidates = [];
      const withheld = [];
      for (const r of db.prepare('SELECT * FROM secrets WHERE enabled = 1').all()) {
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
      // si dos secretos usan la misma variable, gana el mas especifico (conector > proyecto > global; con lista de agentes > sin ella)
      const score = (r) => (r.connector_id ? 4 : 0) + (r.scope === 'project' ? 2 : 0) + (parse(r.agent_ids, []).length ? 1 : 0);
      candidates.sort((a, b) => score(a) - score(b));

      const envOut = {};
      const files = [];
      const used = [];
      const redactEntries = [];
      const errors = [];
      let dir = null;
      for (const r of candidates) {
        let fields;
        try {
          fields = readVersion(r.id, r.version);
        } catch (e) {
          errors.push({ name: r.name, error: e.message });
          audit('error', { secret: r, actor: `agent:${agentId}`, project_id: projectId, ticket_id: ticketId, run_id: runId, detail: { error: e.message.slice(0, 120) } });
          continue;
        }
        const envNames = [];
        const fileEnv = [];
        for (const m of parse(r.env_map, [])) {
          if (!(m.field in fields)) continue;
          if (m.as === 'file') {
            dir ??= mkdtempSync(join(tmpdir(), 'teamit-secretos-'));
            chmodSync(dir, 0o700);
            const file = join(dir, `${m.env.toLowerCase()}`);
            writeFileSync(file, fields[m.field].endsWith('\n') ? fields[m.field] : fields[m.field] + '\n', { mode: 0o600 });
            envOut[m.env] = file;
            files.push(file);
            fileEnv.push(m.env);
          } else {
            envOut[m.env] = fields[m.field];
          }
          envNames.push(m.env);
        }
        redactEntries.push({ name: r.name, values: Object.values(fields) });
        used.push({ id: r.id, name: r.name, version: r.version, level: r.level, env: envNames, file_env: fileEnv });
        db.prepare('UPDATE secrets SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?').run(t, r.id);
        audit('use', { secret: r, actor: `agent:${agentId}`, project_id: projectId, ticket_id: ticketId, run_id: runId, detail: { mode, version: r.version } });
      }
      return {
        env: envOut,
        used,
        withheld,
        errors,
        redact: makeRedactor(redactEntries),
        cleanup: () => { if (dir) rmSync(dir, { recursive: true, force: true }); },
      };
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
