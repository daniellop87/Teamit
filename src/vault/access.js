import { createHash } from 'node:crypto';
import { VaultError } from './crypto.js';
import { assertSafeUrl, canSendSecret, isLoopback } from '../netsafe.js';

/**
 * Tipos de acceso que acepta el vault y su validacion. Cada credencial tiene dos partes:
 *  - `fields`: los SECRETOS (cifrados, se tapan en cualquier salida);
 *  - `params`: la configuracion NO secreta (servidor, usuario, URL, ambito...), sin cifrar y visible.
 */

export const SECRET_TYPES = ['token', 'password', 'ssh', 'ssh_key', 'certificate', 'oauth_client', 'connection_string', 'http_basic', 'api_key', 'web_login', 'proxmox', 'service_key', 'oauth2', 'generic'];
// Tipos de uso INTERNO: los usa Teamit (intermediario) y nunca se entregan a un agente, ni como variable ni como fichero.
// 'service_key': la clave de un servicio que usa el propio Teamit (por ejemplo ElevenLabs para la voz).
export const INTERNAL_TYPES = new Set(['proxmox', 'service_key']);
// Tipos cuyas variables se generan solas a partir de sus campos y parametros (no se pueden renombrar).
export const AUTO_TYPES = new Set(['ssh', 'http_basic', 'api_key', 'web_login', 'oauth2']);
export const FILE_FIELDS = new Set(['private_key', 'certificate']);

const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9._:-]{0,251}[A-Za-z0-9])?$/;
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;
const FORMFIELD_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,40}$/;

const KNOWN = {
  ssh: ['host', 'port', 'username', 'known_hosts'],
  http_basic: ['username', 'url'],
  api_key: ['header', 'scheme', 'url'],
  web_login: ['login_url', 'username', 'username_field', 'password_field'],
  oauth_client: ['grant', 'token_url', 'auth_url', 'scopes', 'audience', 'inject', 'client_auth', 'public_client', 'auth_params'],
  proxmox: ['url', 'token_id', 'fingerprint', 'node', 'insecure_tls'],
  service_key: ['service'],
  oauth2: ['provider', 'flow', 'tenant', 'scopes', 'device_url', 'token_url', 'auth_url', 'client_auth', 'auth_params'],
};

/**
 * Inicio de sesion OAuth 2.0 de una persona ('oauth2'). Microsoft 365 / Entra ID primero: con el codigo de dispositivo Teamit
 * ensena un codigo y la direccion https://microsoft.com/devicelogin, la persona entra en su navegador y Teamit guarda los tokens.
 * Direcciones comprobadas con la documentacion de Microsoft (identity platform, v2.0):
 *   https://login.microsoftonline.com/{tenant}/oauth2/v2.0/devicecode | /token | /authorize
 * {tenant}: organizations, common, consumers, o el id (GUID) o nombre (contoso.onmicrosoft.com) del inquilino.
 */
export const MS_AUTHORITY = 'https://login.microsoftonline.com';
export const MS_GRAPH = 'https://graph.microsoft.com';
export const MS_DEFAULT_SCOPES = 'offline_access openid profile https://graph.microsoft.com/.default';
const TENANT_RE = /^(common|organizations|consumers|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[A-Za-z0-9][A-Za-z0-9-]{0,62}(\.[A-Za-z0-9][A-Za-z0-9-]{0,62})+)$/;
export const isTenant = (t) => TENANT_RE.test(String(t ?? ''));
/**
 * Solo para pruebas y desarrollo: un Microsoft simulado en este mismo equipo (TEAMIT_MS_LOGIN_URL y TEAMIT_MS_GRAPH_URL).
 * Únicamente se acepta una dirección de loopback (localhost, 127.0.0.1, ::1): nunca puede desviar tokens a otro equipo.
 */
export function loopbackOverride(value) {
  if (!value) return null;
  try {
    const u = new URL(value);
    return ['http:', 'https:'].includes(u.protocol) && isLoopback(u.hostname) ? u.href.replace(/\/+$/, '') : null;
  } catch { return null; }
}
export const msAuthority = (env = process.env) => loopbackOverride(env.TEAMIT_MS_LOGIN_URL) ?? MS_AUTHORITY;
export const msGraph = (env = process.env) => loopbackOverride(env.TEAMIT_MS_GRAPH_URL) ?? MS_GRAPH;
export const msEndpoints = (tenant, authority = msAuthority()) => {
  const base = `${authority}/${encodeURIComponent(tenant)}/oauth2/v2.0`;
  return { device_url: `${base}/devicecode`, token_url: `${base}/token`, auth_url: `${base}/authorize` };
};

const bad = (m) => { throw new VaultError(m); };
const safeUrl = (name, v, { https = false } = {}) => {
  let u;
  try { u = assertSafeUrl(v); } catch (e) { bad(`${name}: ${e.message}`); }
  if (https && !canSendSecret(u)) bad(`${name} debe ser https (las credenciales no viajan por http)`);
  return u.href;
};

/** Valida y normaliza los parametros no secretos de un tipo. Devuelve el objeto limpio (con valores por defecto). */
export function normalizeParams(type, raw) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) bad('params debe ser un objeto {parametro: valor}');
  const keys = Object.keys(raw);
  if (keys.length > 20) bad('Demasiados parametros (maximo 20)');
  const p = {};
  for (const k of keys) {
    if (!KEY_RE.test(k)) bad(`Nombre de parametro no valido: ${k}`);
    const v = raw[k] === null || raw[k] === undefined ? '' : String(raw[k]).trim();
    if (v.length > 4000) bad(`El parametro ${k} es demasiado largo`);
    if (v !== '') p[k] = v;
  }
  const known = KNOWN[type];
  if (known) for (const k of Object.keys(p)) if (!known.includes(k)) bad(`Parametro no reconocido para ${type}: ${k} (admitidos: ${known.join(', ')})`);
  const need = (k) => { if (!p[k]) bad(`El tipo ${type} necesita el parametro ${k}`); };

  if (type === 'ssh') {
    need('host'); need('username');
    if (!HOST_RE.test(p.host)) bad('host no valido (nombre o direccion, sin espacios ni caracteres especiales)');
    if (!USER_RE.test(p.username)) bad('username no valido para SSH (letras, numeros, punto, guion o guion bajo)');
    if (p.port !== undefined) { const n = Number(p.port); if (!Number.isInteger(n) || n < 1 || n > 65535) bad('port debe ser un numero entre 1 y 65535'); p.port = String(n); }
  } else if (type === 'http_basic') {
    need('username');
    if (p.username.includes(':')) bad('El usuario de la autenticacion Basic no puede contener ":"');
    if (p.url) p.url = safeUrl('url', p.url);
  } else if (type === 'api_key') {
    p.header ??= 'Authorization';
    if (!HEADER_RE.test(p.header)) bad('header no valido');
    if (p.scheme === undefined) p.scheme = p.header.toLowerCase() === 'authorization' ? 'Bearer' : '';
    if (!/^[A-Za-z]{0,20}$/.test(p.scheme)) bad('scheme no valido (una palabra, por ejemplo Bearer, Token o Basic)');
    if (p.url) p.url = safeUrl('url', p.url);
  } else if (type === 'web_login') {
    need('login_url'); need('username');
    p.login_url = safeUrl('login_url', p.login_url);
    p.username_field ??= 'username';
    p.password_field ??= 'password';
    for (const f of ['username_field', 'password_field']) if (!FORMFIELD_RE.test(p[f])) bad(`${f} no valido`);
  } else if (type === 'proxmox') {
    need('url'); need('token_id');
    p.url = safeUrl('url', p.url, { https: true }).replace(/\/+$/, '');
    if (!/^[^\s!@]+@[A-Za-z0-9_.-]+![A-Za-z0-9_.-]+$/.test(p.token_id)) bad('token_id debe tener la forma usuario@dominio!nombre-del-token (por ejemplo teamit@pve!agentes)');
    if (p.fingerprint) {
      p.fingerprint = p.fingerprint.toUpperCase();
      if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(p.fingerprint)) bad('fingerprint debe ser la huella SHA-256 del certificado (32 pares hexadecimales separados por dos puntos)');
    }
    if (p.node && !/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(p.node)) bad('node no valido');
    if (p.insecure_tls && !['true', 'false'].includes(p.insecure_tls)) bad('insecure_tls debe ser true o false');
  } else if (type === 'service_key') {
    need('service');
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(p.service)) bad('service no valido (minusculas, numeros, guion o guion bajo)');
  } else if (type === 'oauth2') {
    p.provider ??= 'microsoft';
    if (!['microsoft', 'generic'].includes(p.provider)) bad('provider debe ser "microsoft" o "generic"');
    if (p.provider === 'microsoft') {
      p.tenant ??= 'organizations';
      if (!TENANT_RE.test(p.tenant)) bad('tenant no valido: organizations, common, consumers, el id del inquilino (GUID) o su dominio (contoso.onmicrosoft.com)');
      Object.assign(p, msEndpoints(p.tenant)); // las direcciones de Microsoft no se escriben a mano
      p.scopes ??= MS_DEFAULT_SCOPES;
    }
    p.flow ??= p.device_url ? 'device_code' : 'authorization_code';
    if (!['device_code', 'authorization_code'].includes(p.flow)) bad('flow debe ser "device_code" o "authorization_code"');
    for (const k of ['device_url', 'token_url', 'auth_url']) if (p[k]) p[k] = safeUrl(k, p[k], { https: true });
    need('token_url');
    if (p.flow === 'device_code') need('device_url');
    if (p.flow === 'authorization_code') need('auth_url');
    if (!p.scopes || !/^[\x21-\x7e ]+$/.test(p.scopes)) bad('scopes no valido (permisos separados por espacios)');
    // Sin offline_access no hay refresh token y habria que volver a entrar cada hora.
    if (p.provider === 'microsoft' && !p.scopes.split(/\s+/).includes('offline_access')) p.scopes = `offline_access ${p.scopes}`;
    if (p.client_auth && !['post', 'basic'].includes(p.client_auth)) bad('client_auth debe ser "post" o "basic"');
    if (p.auth_params && !/^[A-Za-z0-9_.=&-]+$/.test(p.auth_params)) bad('auth_params no valido (pares clave=valor unidos por &)');
  } else if (type === 'oauth_client') {
    p.grant ??= 'client_credentials';
    if (!['client_credentials', 'refresh_token', 'authorization_code'].includes(p.grant)) bad('grant debe ser client_credentials, refresh_token o authorization_code');
    p.inject ??= p.token_url ? 'token' : 'client';
    if (!['token', 'client', 'both'].includes(p.inject)) bad('inject debe ser "token" (el agente solo recibe un token de corta duracion), "client" o "both"');
    if (p.client_auth && !['post', 'basic'].includes(p.client_auth)) bad('client_auth debe ser "post" o "basic"');
    if (p.public_client && !['true', 'false'].includes(p.public_client)) bad('public_client debe ser true o false');
    if (p.token_url) p.token_url = safeUrl('token_url', p.token_url, { https: true });
    if (!p.token_url && (p.inject !== 'client' || p.grant !== 'client_credentials')) bad('Este modo de OAuth necesita token_url (la direccion donde se piden los tokens)');
    if (p.grant === 'authorization_code') { need('auth_url'); }
    if (p.auth_url) p.auth_url = safeUrl('auth_url', p.auth_url, { https: true });
    if (p.scopes && !/^[\x21-\x7e ]+$/.test(p.scopes)) bad('scopes contiene caracteres no validos');
    if (p.audience && !/^[\x21-\x7e]+$/.test(p.audience)) bad('audience no valido');
    if (p.auth_params && !/^[A-Za-z0-9_.=&-]+$/.test(p.auth_params)) bad('auth_params no valido (pares clave=valor unidos por &)');
  }
  return p;
}

/** Campos secretos que exige un tipo (dependen a veces de los parametros). */
export function requiredFields(type, params, present) {
  switch (type) {
    case 'token': return ['token'];
    case 'password': return ['password'];
    case 'ssh_key': return ['private_key'];
    case 'certificate': return ['certificate', 'private_key'];
    case 'connection_string': return ['url'];
    case 'http_basic': case 'web_login': return ['password'];
    case 'api_key': return ['key'];
    case 'proxmox': return ['secret'];
    case 'service_key': return ['key'];
    case 'oauth2': return ['client_id']; // el refresh token llega al iniciar sesion; el secreto del cliente es opcional
    case 'ssh': return present.includes('private_key') || present.includes('password') ? [] : ['private_key'];
    case 'oauth_client': {
      const grant = params.grant ?? 'client_credentials';
      const secret = params.public_client === 'true' ? [] : ['client_secret'];
      if (grant === 'refresh_token') return ['client_id', 'refresh_token', ...secret];
      if (grant === 'authorization_code') return ['client_id', ...secret]; // el refresh_token llega al autorizar
      return ['client_id', ...secret];
    }
    default: return [];
  }
}

const prefixOf = (name) => (/^[a-z]/.test(name) ? name : `s_${name}`).toUpperCase().replace(/[^A-Z0-9]/g, '_');

/** Variables de entorno de una credencial, sin valores: [{env, field | param | computed, as?}]. */
export function envPlan(type, name, fieldNames, params) {
  const P = prefixOf(name);
  const has = (f) => fieldNames.includes(f);
  const out = [];
  const add = (suffix, src, as) => out.push({ env: suffix ? `${P}_${suffix}` : P, ...src, ...(as ? { as } : {}) });
  if (type === 'ssh') {
    if (has('private_key')) add('PRIVATE_KEY', { field: 'private_key' }, 'file');
    if (has('passphrase')) add('PASSPHRASE', { field: 'passphrase' });
    if (has('password')) add('PASSWORD', { field: 'password' });
    add('HOST', { param: 'host' });
    if (params.port) add('PORT', { param: 'port' });
    add('USER', { param: 'username' });
    if (params.known_hosts) add('KNOWN_HOSTS', { param: 'known_hosts' }, 'file');
    add('SSH_ARGS', { computed: 'ssh_args' });
  } else if (type === 'http_basic') {
    add('USERNAME', { param: 'username' });
    add('PASSWORD', { field: 'password' });
    add('AUTH_HEADER', { computed: 'basic_header' });
    if (params.url) add('URL', { param: 'url' });
  } else if (type === 'api_key') {
    add('KEY', { field: 'key' });
    add('AUTH_HEADER_NAME', { param: 'header' });
    add('AUTH_HEADER', { computed: 'api_key_header' });
    if (params.url) add('URL', { param: 'url' });
  } else if (type === 'web_login') {
    add('LOGIN_URL', { param: 'login_url' });
    add('USERNAME', { param: 'username' });
    add('PASSWORD', { field: 'password' });
    add('USERNAME_FIELD', { param: 'username_field' });
    add('PASSWORD_FIELD', { param: 'password_field' });
  } else if (type === 'oauth2') {
    // El agente solo recibe el token de acceso (de corta duracion). Nunca el refresh token ni el secreto del cliente.
    add('ACCESS_TOKEN', { computed: 'access_token' });
    add('AUTH_HEADER', { computed: 'bearer_header' });
    add('TOKEN_EXPIRES_AT', { computed: 'token_expires_at' });
  } else if (type === 'oauth_client') {
    const inject = params.inject ?? 'client';
    if (inject === 'token' || inject === 'both') {
      add('ACCESS_TOKEN', { computed: 'access_token' });
      add('AUTH_HEADER', { computed: 'bearer_header' });
      add('TOKEN_EXPIRES_AT', { computed: 'token_expires_at' });
    }
    if (inject === 'client' || inject === 'both') {
      if (has('client_id')) add('CLIENT_ID', { field: 'client_id' });
      if (has('client_secret')) add('CLIENT_SECRET', { field: 'client_secret' });
    }
  }
  return out;
}

/** Texto de ayuda para el agente sobre como usar la credencial (sin valores). */
export function usageHint(type, name, envs, params) {
  const P = prefixOf(name);
  const e = (s) => `$${P}_${s}`;
  switch (type) {
    case 'ssh': return `ssh $${P}_SSH_ARGS <comando>${envs.includes(`${P}_PASSWORD`) && !envs.includes(`${P}_PRIVATE_KEY`) ? ` (acceso con contrasena: ${e('PASSWORD')})` : ''}`;
    case 'http_basic': return `curl -H "Authorization: ${e('AUTH_HEADER')}" <url>${params.url ? ` (base ${e('URL')})` : ''}`;
    case 'api_key': return `curl -H "${e('AUTH_HEADER_NAME')}: ${e('AUTH_HEADER')}" <url>`;
    case 'web_login': return `inicia sesion en ${e('LOGIN_URL')} enviando ${e('USERNAME_FIELD')}=${e('USERNAME')} y ${e('PASSWORD_FIELD')}=${e('PASSWORD')}`;
    case 'oauth2': return `curl -H "Authorization: ${e('AUTH_HEADER')}" <url> (token de acceso de corta duracion; lo renueva Teamit)`;
    case 'oauth_client': return envs.includes(`${P}_ACCESS_TOKEN`) ? `curl -H "Authorization: ${e('AUTH_HEADER')}" <url> (token de corta duracion que renueva el vault)` : '';
    default: return '';
  }
}

/** Destinos de red (host o host:puerto) que necesita una credencial para usarse: sirven para autorizar la salida del agente aislado. */
export function hostsOf(type, params) {
  const fromUrl = (u) => { try { const x = new URL(u); return x.port ? `${x.hostname}:${x.port}` : x.hostname; } catch { return null; } };
  if (type === 'ssh') return params.host ? [`${params.host}:${params.port || 22}`] : [];
  if (type === 'http_basic' || type === 'api_key') return [fromUrl(params.url)].filter(Boolean);
  if (type === 'web_login') return [fromUrl(params.login_url)].filter(Boolean);
  // OAuth: los servidores de las APIs que aparecen en los permisos (https://graph.microsoft.com/.default -> graph.microsoft.com).
  if (type === 'oauth2') return [...new Set(String(params.scopes ?? '').split(/\s+/).filter((x) => /^https:\/\//.test(x)).map(fromUrl).filter(Boolean))];
  return [];
}

/** Valores derivados de un secreto (cabeceras, argumentos). */
export function computeValue(kind, ctx) {
  const { fields, params, token, files = {}, env = {} } = ctx;
  switch (kind) {
    case 'basic_header': return `Basic ${Buffer.from(`${params.username}:${fields.password}`).toString('base64')}`;
    case 'api_key_header': return params.scheme ? `${params.scheme} ${fields.key}` : fields.key;
    case 'bearer_header': return token ? `Bearer ${token.access_token}` : undefined;
    case 'access_token': return token?.access_token;
    case 'token_expires_at': return token ? new Date(token.expires_at).toISOString() : undefined;
    case 'ssh_args': {
      const P = ctx.prefix;
      const key = files[`${P}_PRIVATE_KEY`] ?? env[`${P}_PRIVATE_KEY`];
      const hosts = files[`${P}_KNOWN_HOSTS`];
      const sshConfig = files[`${P}_SSH_CONFIG`];
      const parts = [];
      if (sshConfig) parts.push('-F', sshConfig); // dentro del aislamiento, SSH sale por el proxy de salida
      if (key) parts.push('-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes');
      if (hosts) parts.push('-o', `UserKnownHostsFile=${hosts}`, '-o', 'StrictHostKeyChecking=yes');
      else parts.push('-o', 'StrictHostKeyChecking=accept-new');
      if (params.port) parts.push('-p', params.port);
      parts.push(`${params.username}@${params.host}`);
      return parts.join(' ');
    }
    default: return undefined;
  }
}

export { prefixOf };

/** Que clase de clave privada es y su huella, sin herramientas externas. No devuelve nada secreto. */
export function inspectPrivateKey(text, passphrase, createPrivateKey, createPublicKey) {
  const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
  if (!m) return { ok: false, error: 'No parece una clave privada en formato PEM' };
  const label = m[1];
  if (label === 'OPENSSH PRIVATE KEY') {
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    const magic = 'openssh-key-v1\0';
    if (buf.subarray(0, magic.length).toString('latin1') !== magic) return { ok: false, error: 'Formato OpenSSH no valido' };
    let o = magic.length;
    const str = () => { const n = buf.readUInt32BE(o); o += 4; const s = buf.subarray(o, o + n); o += n; return s; };
    try {
      const cipher = str().toString();
      const kdf = str().toString();
      str(); // opciones del kdf
      if (buf.readUInt32BE(o) < 1) return { ok: false, error: 'La clave no contiene claves' };
      o += 4;
      const pub = str();
      const type = pub.subarray(4, 4 + pub.readUInt32BE(0)).toString();
      const fingerprint = `SHA256:${createHash('sha256').update(pub).digest('base64').replace(/=+$/, '')}`;
      const encrypted = cipher !== 'none';
      return { ok: true, type, fingerprint, encrypted, passphrase_checked: false, note: encrypted ? `Clave OpenSSH cifrada (${cipher}/${kdf}): la estructura es valida pero la frase de paso no se puede comprobar aqui` : undefined };
    } catch {
      return { ok: false, error: 'La clave OpenSSH esta truncada o danada' };
    }
  }
  try {
    const priv = createPrivateKey({ key: text, ...(passphrase ? { passphrase } : {}) });
    const pubDer = createPublicKey(priv).export({ type: 'spki', format: 'der' });
    return { ok: true, type: priv.asymmetricKeyType, fingerprint: `SHA256:${createHash('sha256').update(pubDer).digest('base64').replace(/=+$/, '')}`, encrypted: /ENCRYPTED/.test(label) || /Proc-Type: 4,ENCRYPTED/.test(text), passphrase_checked: true };
  } catch (e) {
    return { ok: false, error: /passphrase|decrypt|bad decrypt/i.test(e.message) ? 'La frase de paso es incorrecta o falta' : 'No se pudo leer la clave privada (formato o contenido no validos)' };
  }
}
