/**
 * Cómo se llama cada credencial para una persona: «Gestión BandIT · API key», «Microsoft 365 · inicio de sesión»,
 * «ElevenLabs». Se deduce del conector al que está ligada, de sus parámetros y de su nombre. El nombre técnico sigue
 * viéndose, pero en segundo plano. También sugiere qué credencial encaja con lo que pide un agente.
 * Puro: no lee la base de datos ni descifra nada (solo metadatos).
 */

const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Servicios conocidos: clave, nombre y las palabras que los delatan en el nombre, la descripción o los parámetros. */
export const SERVICES = [
  { id: 'microsoft', label: 'Microsoft 365', ini: 'MS', words: ['m365', 'microsoft', 'office365', 'o365', 'entra', 'azure', 'graph', 'partner', 'gdap', 'outlook', 'exchange', 'sharepoint', 'teams', 'onedrive', 'intune', 'login.microsoftonline.com', 'graph.microsoft.com'] },
  { id: 'gestion', label: 'Gestión BandIT', words: ['gestion'] },
  { id: 'cmdb', label: 'Bandit CMDB', words: ['cmdb'] },
  { id: 'bookstack', label: 'BookStack', words: ['bookstack', 'docs'] },
  { id: 'plenit', label: 'Plenit', words: ['plenit'] },
  { id: 'elevenlabs', label: 'ElevenLabs', words: ['elevenlabs'] },
  { id: 'groq', label: 'Groq', words: ['groq'] },
  { id: 'proxmox', label: 'Proxmox', words: ['proxmox', 'pve'] },
  { id: 'ninjaone', label: 'NinjaOne', words: ['ninja', 'ninjaone', 'ninjarmm'] },
  { id: 'cloudflare', label: 'Cloudflare', words: ['cloudflare'] },
  { id: 'github', label: 'GitHub', words: ['github', 'gh'] },
  { id: 'zabbix', label: 'Zabbix', words: ['zabbix'] },
  { id: 'unifi', label: 'UniFi', words: ['unifi', 'ubiquiti'] },
  { id: 'holded', label: 'Holded', words: ['holded'] },
  { id: 'n8n', label: 'n8n', words: ['n8n'] },
  { id: 'phpipam', label: 'phpIPAM', words: ['phpipam', 'ipam'] },
  { id: 'inventree', label: 'InvenTree', words: ['inventree'] },
  { id: 'wordpress', label: 'WordPress', words: ['wordpress', 'wp'] },
  { id: 'esprinet', label: 'Esprinet', words: ['esprinet'] },
  { id: 'rdm', label: 'Remote Desktop Manager', words: ['rdm', 'devolutions'] },
  { id: 'google', label: 'Google', words: ['google', 'gmail', 'gcp'] },
  { id: 'aws', label: 'AWS', words: ['aws', 'amazon'] },
  { id: 'anthropic', label: 'Anthropic', words: ['anthropic', 'claude'] },
];

/** Qué es cada tipo, en castellano llano. */
export const TYPE_LABEL = {
  oauth2: 'inicio de sesión', oauth_client: 'OAuth', api_key: 'API key', token: 'token', password: 'usuario y contraseña',
  http_basic: 'usuario y contraseña', web_login: 'inicio de sesión web', ssh: 'acceso SSH', ssh_key: 'clave SSH',
  certificate: 'certificado', connection_string: 'cadena de conexión', proxmox: 'token de API', service_key: 'clave del servicio', generic: 'secreto',
};

// Qué es una variable o un nombre técnico, por su forma (del más concreto al más general).
const WHAT = [
  [/cf[-_]?access[-_]?client[-_]?id/, 'Cloudflare Access (id)'],
  [/cf[-_]?access[-_]?client[-_]?secret/, 'Cloudflare Access (secreto)'],
  [/cf[-_]?access/, 'Cloudflare Access'],
  [/client[-_]?secret/, 'secreto de la aplicación'],
  [/client[-_]?id/, 'id de la aplicación'],
  [/(api[-_]?)?token[-_]?id/, 'token (id)'],
  [/(api[-_]?)?token[-_]?secret/, 'token (secreto)'],
  [/refresh[-_]?token/, 'refresh token'],
  [/api[-_]?key|apikey/, 'API key'],
  [/session|cookie/, 'sesión'],
  [/passw|contrasen|pwd/, 'contraseña'],
  [/private[-_]?key|ssh/, 'clave SSH'],
  [/token/, 'token'],
  [/secret/, 'secreto'],
  [/user(name)?/, 'usuario'],
];

const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
const initialsOf = (label) => {
  const words = String(label).replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
};

/** El servicio que delata un texto (o null). */
export function serviceIn(text) {
  const t = ` ${fold(text).replace(/[^a-z0-9.]+/g, ' ')} `;
  for (const s of SERVICES) if (s.words.some((w) => t.includes(` ${w} `) || (w.includes('.') && t.includes(w)))) return s;
  return null;
}

/** Lo que es la credencial dentro de su servicio («API key», «Cloudflare Access (id)», «sesión»…). */
function whatOf(secret) {
  const envs = (secret.env || []).map((e) => e.env).join(' ');
  const tail = secret.connector_id ? String(secret.name).replace(/^mcp-/, '') : String(secret.name);
  for (const src of [fold(envs), fold(tail)]) for (const [re, label] of WHAT) if (src && re.test(src)) return label;
  return TYPE_LABEL[secret.type] || 'secreto';
}

/**
 * Nombre para una persona. connectors: [{id, name}].
 * Devuelve { service, service_label, label, what, initials }: service_label agrupa; label es lo que se ve en la tarjeta.
 */
export function describe(secret, { connectors = [] } = {}) {
  const p = secret.params || {};
  const conn = secret.connector_id ? connectors.find((c) => c.id === secret.connector_id) : null;
  let service = null;
  let serviceLabel = '';
  let what = null; // null: se deduce del nombre y de las variables
  if (secret.type === 'oauth2') {
    service = p.provider === 'microsoft' ? SERVICES[0] : serviceIn(`${secret.name} ${secret.description} ${hostOf(p.token_url)}`);
    what = p.provider === 'microsoft' ? 'inicio de sesión (OAuth)' : 'inicio de sesión OAuth';
  } else if (secret.type === 'proxmox') {
    service = SERVICES.find((s) => s.id === 'proxmox');
    what = 'token de API';
  } else if (secret.type === 'service_key' && p.service) {
    service = SERVICES.find((s) => s.id === p.service) ?? { id: p.service, label: p.service.charAt(0).toUpperCase() + p.service.slice(1) };
    what = '';
  }
  if (!service && conn) { service = serviceIn(conn.name) ?? { id: `conector:${conn.id}`, label: conn.name }; serviceLabel = conn.name; }
  if (!service) service = serviceIn(`${secret.name} ${secret.description ?? ''} ${Object.values(p).join(' ')}`);
  if (!service) {
    const host = hostOf(p.url || p.login_url || p.token_url) || (secret.type === 'ssh' ? p.host : '');
    if (host) service = { id: `host:${host}`, label: host };
  }
  if (!service) {
    // Sin pistas: el principio del nombre técnico («mcp-acme-…» -> «Acme»).
    const word = String(secret.name).replace(/^mcp-/, '').split(/[-_.]/)[0] || secret.name;
    service = { id: `nombre:${word}`, label: word.charAt(0).toUpperCase() + word.slice(1) };
  }
  serviceLabel ||= service.label;
  if (what === null) what = whatOf(secret);
  const label = what ? `${serviceLabel} · ${what}` : serviceLabel;
  return { service: service.id, service_label: serviceLabel, label, what, initials: service.ini && serviceLabel === service.label ? service.ini : initialsOf(serviceLabel) };
}

/**
 * Estado de un vistazo: ok, expiring (caduca en una semana), expired, never (nunca usada), failing (la última prueba o
 * renovación falló, o hay que volver a iniciar sesión), login (falta iniciar sesión), disabled.
 * usage: lo que devuelve vault.usage() para esta credencial.
 */
export function statusOf(secret, usage = null) {
  if (!secret.enabled) return { id: 'disabled', label: 'Desactivada', tone: '' };
  if (secret.expired) return { id: 'expired', label: 'Caducada', tone: 'bad' };
  const o = secret.oauth;
  if (o && o.status === 'reauth') return { id: 'failing', label: 'Hay que volver a iniciar sesión', tone: 'bad' };
  if (o && o.status === 'pending') return { id: 'login', label: 'Falta iniciar sesión', tone: 'warn' };
  if (secret.authorization === 'pending') return { id: 'login', label: 'Falta autorizar', tone: 'warn' };
  const u = usage || {};
  const lastOk = Math.max(u.last_use?.at ?? 0, u.last_token_ok ?? 0, u.last_test?.ok === true ? u.last_test.at : 0);
  if (u.last_test && u.last_test.ok === false && u.last_test.at >= lastOk) return { id: 'failing', label: 'Falla la última prueba', tone: 'bad' };
  if (u.last_token_error && u.last_token_error > lastOk) return { id: 'failing', label: 'Falla al pedir el token', tone: 'bad' };
  if (secret.expiring_soon) return { id: 'expiring', label: 'Caduca pronto', tone: 'warn' };
  if (secret.stale) return { id: 'expiring', label: 'Toca rotarla', tone: 'warn' };
  if (!secret.use_count && !secret.last_used_at) return { id: 'never', label: 'Nunca usada', tone: '' };
  return { id: 'ok', label: 'Bien', tone: 'ok' };
}

const STOP = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'en', 'para', 'por', 'con', 'que', 'una', 'uno', 'un', 'y', 'o', 'a', 'al', 'se', 'su', 'sus', 'mi', 'es', 'acceso', 'credencial', 'credenciales', 'necesito', 'poder', 'login', 'cuenta', 'the', 'to', 'of', 'and', 'for', 'api', 'token', 'clave', 'bandit', 'teamit']);
const wordsOf = (s) => fold(s).split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));

/**
 * Credenciales que mejor encajan con una petición ({ wanted, reason }), de más a menos probable: [{ id, score, why }].
 * Pesa más lo que pide (wanted) que el porqué, y un mismo servicio (p. ej. «Microsoft 365 Partner» -> las de Microsoft) suma mucho.
 */
export function suggest(request, secrets, { connectors = [], limit = 5 } = {}) {
  const wantWords = wordsOf(request.wanted ?? request.secret_name ?? '');
  const reasonWords = wordsOf(request.reason ?? '');
  const wantService = serviceIn(`${request.wanted ?? ''}`) ?? serviceIn(`${request.reason ?? ''}`);
  const out = [];
  for (const s of secrets) {
    if (['proxmox', 'service_key'].includes(s.type)) continue; // de uso interno: nunca se conceden a un agente
    if (request.secret_id && s.id === request.secret_id) { out.push({ id: s.id, score: 1000, why: 'Es la que pide' }); continue; }
    const d = describe(s, { connectors });
    const hay = new Set(wordsOf(`${s.name} ${s.description ?? ''} ${d.label} ${d.service_label} ${Object.values(s.params || {}).join(' ')}`));
    let score = 0;
    for (const w of wantWords) if (hay.has(w)) score += 3; else if ([...hay].some((h) => h.length > 3 && (h.startsWith(w) || w.startsWith(h)))) score += 1;
    for (const w of reasonWords) if (hay.has(w)) score += 1;
    if (wantService && d.service === wantService.id) score += 6;
    if (wantService?.id === 'microsoft' && s.type === 'oauth2') score += 2;
    if (score > 0) out.push({ id: s.id, score, why: wantService && d.service === wantService.id ? `Es de ${wantService.label}` : 'Coinciden palabras' });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** La petición contada en corto: una frase, sin la letra pequeña. */
export function shortReason(text, max = 140) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const first = t.split(/(?<=[.!?])\s/)[0];
  const s = first.length <= max ? first : `${first.slice(0, max).replace(/\s+\S*$/, '')}…`;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Lo que pide un agente, con nombre de persona: la credencial que existe o el servicio que se adivina. */
export function wantedLabel(request, secrets, opts = {}) {
  const found = request.secret_id ? secrets.find((s) => s.id === request.secret_id) : null;
  if (found) return describe(found, opts).label;
  const w = String(request.wanted ?? '').trim();
  return w.length > 80 ? `${w.slice(0, 80)}…` : w;
}

// ------------------------------------------------------------------ «Conectar» con un clic
/**
 * Proveedores que Teamit sabe dejar listos solo, con un clic y un inicio de sesión con código de dispositivo: Teamit entra
 * con una aplicación del propio proveedor («bootstrap»), crea lo que haga falta (la aplicación, sus permisos, el
 * consentimiento), guarda la credencial y crea el conector. Cada proveedor declara aquí sus pasos, los permisos que
 * puede elegir una persona y el conector que deja; la parte que habla con el proveedor vive en su «driver»
 * (src/vault/connect_<id>.js). Solo datos: nada de esto es secreto.
 */
export const GRAPH_APP_ID = '00000003-0000-0000-c000-000000000000';

export const CONNECT_PROVIDERS = [
  {
    id: 'microsoft',
    label: 'Microsoft 365',
    title: 'Conectar Microsoft 365',
    text: 'Un administrador inicia sesión una vez con un código. Teamit crea su aplicación en Entra ID, le da los permisos que elijas y deja listo el conector «Microsoft 365 (Graph)».',
    /**
     * Aplicación pública de Microsoft con la que se prepara todo: «Microsoft Graph Command Line Tools» (la de Microsoft
     * Graph PowerShell y la CLI de Graph). Admite el código de dispositivo y pedir cualquier permiso delegado de Graph con
     * consentimiento en el momento. La de Azure CLI no sirve: entre aplicaciones de Microsoft el consentimiento va
     * preautorizado y no deja pedir Application.ReadWrite.All. Su token solo vive en memoria durante la preparación.
     * Sin offline_access a propósito: no se quiere un refresh token de esta aplicación (ni siquiera en memoria).
     */
    bootstrap: {
      client_id: '14d82eec-204b-4c2f-b7e8-296a70dab67e',
      client_name: 'Microsoft Graph Command Line Tools',
      tenant: 'organizations',
      scopes: ['openid', 'profile', 'https://graph.microsoft.com/User.Read', 'https://graph.microsoft.com/Application.ReadWrite.All', 'https://graph.microsoft.com/DelegatedPermissionGrant.ReadWrite.All'],
      verification_uri: 'https://microsoft.com/devicelogin',
    },
    steps: [
      { id: 'signin', label: 'Inicia sesión' },
      { id: 'app', label: 'Creando la aplicación' },
      { id: 'consent', label: 'Dando permisos' },
      { id: 'connect', label: 'Conectando' },
      { id: 'done', label: 'Listo' },
    ],
    audiences: [
      { id: 'single', label: 'Solo mi organización', text: 'Lo normal: los agentes trabajan en tu inquilino.' },
      { id: 'multi', label: 'Varias organizaciones (GDAP)', text: 'La aplicación vale para otros inquilinos; cada cliente la aprueba en el suyo.' },
    ],
    // Siempre: saber quién ha entrado y renovar el token sin volver a entrar.
    base_scopes: ['openid', 'profile', 'offline_access', 'User.Read'],
    // Lo que puede elegir una persona, en castellano llano. read: solo consultar; write: lo que añade «Leer y cambiar».
    presets: [
      { id: 'directory', label: 'Leer usuarios y grupos', text: 'Quién es quién, grupos y licencias.', read: ['User.Read.All', 'Group.Read.All'], write: ['User.ReadWrite.All', 'Group.ReadWrite.All'], default: true },
      { id: 'mail', label: 'Correo', text: 'El correo de la cuenta con la que se entra.', read: ['Mail.Read'], write: ['Mail.ReadWrite', 'Mail.Send'] },
      { id: 'calendar', label: 'Calendario', text: 'Citas y disponibilidad.', read: ['Calendars.Read'], write: ['Calendars.ReadWrite'] },
      // ChannelMessage.Read.All (leer los mensajes de los canales) llegó después: las conexiones de antes no lo tienen y hay
      // que «Volver a conectar» para que Recordatorios lea los canales (los chats ya se leen con Chat.Read).
      { id: 'teams', label: 'Teams', text: 'Equipos, canales y chats. También deja que Recordatorios lea tus mensajes (solo leer).', read: ['Team.ReadBasic.All', 'Channel.ReadBasic.All', 'Chat.Read', 'ChannelMessage.Read.All'], write: ['ChannelMessage.Send', 'Chat.ReadWrite'], added_later: ['ChannelMessage.Read.All'] },
      { id: 'files', label: 'SharePoint y OneDrive', text: 'Sitios, bibliotecas y archivos.', read: ['Sites.Read.All', 'Files.Read.All'], write: ['Sites.ReadWrite.All', 'Files.ReadWrite.All'] },
      { id: 'intune', label: 'Intune', text: 'Equipos, configuraciones y aplicaciones gestionadas.', read: ['DeviceManagementManagedDevices.Read.All', 'DeviceManagementConfiguration.Read.All', 'DeviceManagementApps.Read.All'], write: ['DeviceManagementManagedDevices.ReadWrite.All', 'DeviceManagementConfiguration.ReadWrite.All', 'DeviceManagementApps.ReadWrite.All'] },
      { id: 'audit', label: 'Auditoría', text: 'Inicios de sesión, cambios, informes y directivas (solo lectura).', read: ['AuditLog.Read.All', 'Directory.Read.All', 'Reports.Read.All', 'Policy.Read.All'], write: [] },
    ],
    connector: { name: 'Microsoft 365 (Graph)', type: 'microsoft_graph', api: 'https://graph.microsoft.com/v1.0' },
  },
];

export const connectProvider = (id) => CONNECT_PROVIDERS.find((p) => p.id === id) ?? null;

/** Permisos delegados que salen de lo elegido (sin repetir, en orden): los de siempre y los de cada preset. */
export function connectScopes(provider, presetIds = [], write = false) {
  const out = [...(provider.base_scopes ?? [])];
  for (const p of provider.presets) {
    if (!presetIds.includes(p.id)) continue;
    for (const s of [...p.read, ...(write ? p.write : [])]) if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * Los permisos que tiene de verdad una conexión ya hecha. Desde esta versión se guardan en config.scopes; en las de antes
 * solo están los nombres de lo elegido (config.permissions), y de esos se cuentan los permisos que había entonces (sin los
 * que se añadieron después: «added_later»).
 */
export function grantedScopes(provider, config = {}) {
  if (Array.isArray(config?.scopes)) return config.scopes.map(String);
  const labels = Array.isArray(config?.permissions) ? config.permissions : [];
  const out = [...(provider.base_scopes ?? [])];
  for (const p of provider.presets) {
    if (!labels.includes(p.label)) continue;
    for (const s of [...p.read, ...(config.write ? p.write : [])]) if (!(p.added_later ?? []).includes(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Cada grupo de permisos de una conexión: si lo tiene entero, a medias (falta algo nuevo: hay que volver a conectar) o no. */
export function presetStatus(provider, config = {}) {
  const have = new Set(grantedScopes(provider, config));
  return provider.presets.map((p) => {
    const missing = p.read.filter((s) => !have.has(s));
    return { id: p.id, label: p.label, state: !missing.length ? 'ok' : missing.length < p.read.length ? 'partial' : 'none', missing };
  });
}

/** Lo que necesita la pantalla para ofrecer «Conectar» (sin la parte interna del bootstrap). */
export const publicProvider = (p) => ({
  id: p.id, label: p.label, title: p.title, text: p.text, steps: p.steps, audiences: p.audiences,
  bootstrap_client: p.bootstrap.client_name, verification_uri: p.bootstrap.verification_uri,
  presets: p.presets.map((x) => ({ id: x.id, label: x.label, text: x.text, default: !!x.default, writable: x.write.length > 0, read: x.read, write: x.write })),
  connector: p.connector.name,
});
