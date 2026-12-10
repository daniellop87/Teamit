import { randomBytes, randomUUID } from 'node:crypto';
import { CONNECT_PROVIDERS, connectProvider, connectScopes, grantedScopes, presetStatus, publicProvider } from './vault/catalog.js';
import { accountFromIdToken, VaultError } from './vault/vault.js';
import { canSendSecret } from './netsafe.js';
import { logEvent } from './events.js';
import { publicConnector } from './connectors.js';
import { GraphError, aadstsOf, aadstsText, microsoftDriver } from './vault/connect_microsoft.js';

/**
 * «Conectar» con un clic (Microsoft 365 primero). Teamit hace todo el trabajo con un inicio de sesión con código de
 * dispositivo: un administrador entra con la aplicación pública del proveedor (la de «bootstrap»), Teamit crea su propia
 * aplicación con los permisos elegidos y el consentimiento, guarda la credencial cifrada en el vault, inicia sesión con la
 * aplicación nueva, crea o activa el conector y, si un agente lo había pedido, se lo concede.
 *
 * Reglas:
 *  - el token de preparación (y su device_code) solo viven en memoria, en este objeto, y se tiran en cuanto deja de hacer
 *    falta (al dar los permisos, al fallar, al cancelar o al caducar). Nunca van a la base de datos, al registro ni a la
 *    pantalla;
 *  - la credencial que queda es un inicio de sesión normal del vault (oauth2): su refresh token va cifrado;
 *  - cada proveedor aporta su «driver» (lo que habla con él); el motor de pasos es común.
 * Este módulo conoce la base principal (los conectores y el registro); el vault no.
 */

const TTL = 30 * 60_000;
const MAX_FLOWS = 5;
const LOGIN_TRIES = 8;

const DRIVERS = { microsoft: microsoftDriver };

export class ConnectError extends VaultError {}

const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const slug = (s, max = 30) => fold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'org';
const prefixOf = (name) => (/^[a-z]/.test(name) ? name : `s_${name}`).toUpperCase().replace(/[^A-Z0-9]/g, '_');

export function createConnectFlows({ db, vault, fetch = globalThis.fetch, env = process.env, now = () => Date.now(), sleep, onChange = () => {} }) {
  const flows = new Map();
  const drivers = Object.fromEntries(Object.entries(DRIVERS).map(([k, make]) => [k, make({ fetch, env, ...(sleep ? { sleep } : {}) })]));

  /** Tira lo que no se puede quedar: el token de preparación y el device_code. */
  const forget = (f) => { f.secret = null; if (f.device) delete f.device.device_code; f.device = null; };
  const prune = () => {
    for (const [k, f] of flows) if (f.exp < now()) { forget(f); flows.delete(k); }
  };
  const flowOf = (id, actor) => {
    prune();
    const f = flows.get(String(id ?? ''));
    if (!f || (actor && f.actor !== actor)) throw new ConnectError('Esta conexión ya no existe o ha caducado. Empieza otra vez.', 404);
    return f;
  };

  // ------------------------------------------------------------------ lo que ve la pantalla (nunca tokens ni device_code)
  function view(f) {
    const order = f.provider.steps.map((s) => s.id);
    const at = order.indexOf(f.step);
    const code = f.step === 'signin' && f.device ? f.device.public : f.step === 'connect' && f.login?.public ? f.login.public : null;
    return {
      id: f.id, provider: f.provider.id, status: f.status, step: f.step,
      steps: f.provider.steps.map((s, i) => ({ id: s.id, label: s.label, state: f.status === 'done' || i < at ? 'done' : i === at ? (f.status === 'error' ? 'error' : f.status === 'needs_admin' ? 'warn' : 'active') : 'todo' })),
      code, code_for: code ? (f.step === 'signin' ? 'bootstrap' : 'app') : null,
      message: f.message ?? null,
      account: f.account ?? null,
      org: f.info?.org ?? null,
      app: f.info?.app_id ? { name: f.info.app_name, app_id: f.info.app_id, reused: !!f.info.reused, audience: f.info.audience } : null,
      scopes: f.scopes,
      consent: f.consent ?? null,
      credential: f.credential ? { id: f.credential.id, name: f.credential.name, reused: !!f.credential.reused } : null,
      connector: f.connector ?? null,
      granted: f.granted ?? null,
      error: f.error ?? null,
      expires_at: f.exp,
    };
  }
  const fail = (f, message, { detail = '', retry = 'restart', code = '' } = {}) => {
    forget(f);
    f.status = 'error';
    f.error = { message, ...(detail ? { detail } : {}), retry, ...(code ? { code } : {}) };
    f.message = null;
    logEvent(db, { actor: f.actor, type: 'vault_connect_failed', entity_type: 'vault', entity_id: f.provider.id, detail: { step: f.step, code: code || null } });
    return view(f);
  };

  // ------------------------------------------------------------------ inicio de sesión de preparación (código de dispositivo)
  async function postForm(url, form) {
    const u = new URL(url);
    if (!canSendSecret(u)) throw new ConnectError('La dirección del proveedor debe ser https');
    let res;
    try {
      res = await fetch(u.href, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form), redirect: 'error', signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      throw new ConnectError(`No se ha podido contactar con Microsoft (${e.name === 'TimeoutError' ? 'tiempo agotado' : 'error de red'})`, 502);
    }
    const text = (await res.text()).slice(0, 50_000);
    let data = {};
    try { data = JSON.parse(text); } catch { /* no es JSON */ }
    const error = typeof data.error === 'string' ? data.error.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60) : null;
    return { ok: res.ok, status: res.status, data, error, aadsts: aadstsOf(data) };
  }

  async function requestBootstrapCode(f) {
    const b = f.provider.bootstrap;
    const ep = f.driver.bootstrapEndpoints(b.tenant);
    const r = await postForm(ep.device_url, { client_id: b.client_id, scope: b.scopes.join(' ') });
    if (!r.ok || typeof r.data.device_code !== 'string' || typeof r.data.user_code !== 'string') {
      throw new ConnectError(aadstsText(r.aadsts) ?? `Microsoft no ha dado un código para iniciar sesión (${r.error ?? `HTTP ${r.status}`}). Prueba otra vez en un momento.`, 502);
    }
    const expiresIn = Math.min(Math.max(Number(r.data.expires_in) || 900, 60), 1800);
    const interval = Math.min(Math.max(Number(r.data.interval) || 5, 1), 60);
    let uri = b.verification_uri;
    try { const u = new URL(r.data.verification_uri ?? r.data.verification_url); if (canSendSecret(u)) uri = u.href; } catch { /* la de siempre */ }
    f.device = {
      device_code: r.data.device_code, token_url: ep.token_url, interval, nextAt: now(), exp: now() + expiresIn * 1000,
      public: { user_code: String(r.data.user_code).slice(0, 40), verification_uri: uri, expires_at: now() + expiresIn * 1000, interval },
    };
  }

  async function pollBootstrap(f) {
    const d = f.device;
    if (!d) return fail(f, 'El inicio de sesión se ha perdido. Empieza otra vez.');
    if (d.exp < now()) return fail(f, 'El código ha caducado antes de que entraras. Pide uno nuevo.', { code: 'expired' });
    if (now() < d.nextAt) return view(f);
    d.nextAt = now() + d.interval * 1000;
    let r;
    try {
      r = await postForm(d.token_url, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: f.provider.bootstrap.client_id, device_code: d.device_code });
    } catch { return view(f); } // red: se reintenta en la próxima vuelta
    if (r.ok && typeof r.data.access_token === 'string') {
      // Solo el token de acceso, y solo en memoria. El refresh token (si llegara) se ignora: no se guarda en ningún sitio.
      f.secret = { access_token: r.data.access_token };
      f.account = accountFromIdToken(r.data.id_token) ?? {};
      forgetDevice(f);
      return setup(f);
    }
    if (r.error === 'authorization_pending') return view(f);
    if (r.error === 'slow_down') { d.interval = Math.min(d.interval + 5, 60); d.nextAt = now() + d.interval * 1000; d.public.interval = d.interval; return view(f); }
    if (r.error === 'authorization_declined' || r.error === 'access_denied') return fail(f, 'Se canceló el inicio de sesión en el navegador.', { code: 'declined' });
    if (r.error === 'expired_token') return fail(f, 'El código ha caducado antes de que entraras. Pide uno nuevo.', { code: 'expired' });
    const known = aadstsText(r.aadsts);
    return fail(f, known ?? `Microsoft no ha aceptado el inicio de sesión (${r.error ?? `HTTP ${r.status}`}).`, { code: r.aadsts ? `AADSTS${r.aadsts}` : r.error ?? '', retry: known ? 'manual' : 'restart' });
  }
  const forgetDevice = (f) => { if (f.device) delete f.device.device_code; f.device = null; };

  // ------------------------------------------------------------------ crear la aplicación y darle permisos
  async function setup(f) {
    const token = () => {
      if (!f.secret?.access_token) throw new ConnectError('La sesión de preparación ya no está: empieza otra vez.', 409);
      return f.secret.access_token;
    };
    try {
      f.step = 'app'; f.status = 'working'; f.message = 'Creando la aplicación en Entra ID…'; onChange();
      f.info = await f.driver.ensureApp(token(), { scopes: f.scopes, audience: f.options.audience, tenantHint: f.account?.tenant });
      f.step = 'consent'; f.message = 'Dando los permisos a la aplicación…'; onChange();
      const c = await f.driver.grantConsent(token(), f.info, f.scopes);
      forget(f); // el token de preparación ya no hace falta para nada
      logEvent(db, { actor: f.actor, type: 'vault_connect_app', entity_type: 'vault', entity_id: f.provider.id, detail: { app_id: f.info.app_id, reused: f.info.reused, consent: c.granted } });
      if (!c.granted) {
        f.status = 'needs_admin';
        f.message = null;
        f.consent = { granted: false, reason: c.reason, detail: c.detail, consent_url: c.consent_url, entra_url: c.entra_url };
        // La credencial queda creada (pendiente de iniciar sesión): cuando un administrador apruebe, se sigue desde aquí.
        prepareCredential(f);
        return view(f);
      }
      f.consent = { granted: true };
      return connect(f);
    } catch (e) {
      const graph = e instanceof GraphError;
      return fail(f, e.message, { detail: graph ? e.detail : '', code: graph ? e.code || `http_${e.status}` : '', retry: 'restart' });
    }
  }

  // ------------------------------------------------------------------ la credencial, el inicio de sesión con la app nueva y el conector
  const connectorRows = (type) => db.prepare('SELECT * FROM connectors WHERE type = ?').all(type).map(publicConnector);

  function prepareCredential(f) {
    if (f.credential) return f.credential;
    const existingConn = connectorRows(f.provider.connector.type).find((c) => c.config?.app_id === f.info.app_id);
    const params = f.driver.credentialParams(f.info);
    const level = f.options.write ? 'write' : 'read';
    const description = `${f.provider.label} de ${f.info.org}: Microsoft Graph con la aplicación «${f.info.app_name}»`;
    let s = null;
    if (existingConn?.config?.secret_id) { try { s = vault.get(existingConn.config.secret_id); } catch { s = null; } }
    if (s) {
      vault.update(s.id, { params, level, description }, f.actor);
      f.credential = { id: s.id, name: s.name, reused: true };
      return f.credential;
    }
    const names = new Set(vault.list().map((x) => x.name));
    const baseName = `${f.provider.id}-365-${slug(f.info.org)}`.slice(0, 60);
    let name = baseName;
    for (let i = 2; names.has(name); i += 1) name = `${baseName}-${i}`;
    const id = vault.create({ name, type: 'oauth2', scope: 'global', level, description, fields: { client_id: f.info.app_id }, params }, f.actor);
    f.credential = { id, name, reused: false };
    return f.credential;
  }

  async function startLogin(f) {
    f.login ??= { tries: 0 };
    f.login.tries += 1;
    try {
      const d = await vault.oauthDeviceStart(f.credential.id, f.actor);
      f.login = { ...f.login, flow_id: d.flow_id, public: { user_code: d.user_code, verification_uri: d.verification_uri, expires_at: now() + d.expires_in * 1000, interval: d.interval }, retryAt: null };
      f.message = 'Último paso: entra otra vez, ahora con la aplicación de Teamit. La de antes solo servía para prepararla.';
    } catch (e) {
      // Recién creada, Microsoft tarda unos segundos en reconocer la aplicación: se reintenta solo.
      if (f.login.tries >= LOGIN_TRIES) return fail(f, `Microsoft no reconoce todavía la aplicación nueva. Espera un minuto y pulsa «Pedir otro código». (${e.message})`, { retry: 'login', code: 'login_start' });
      f.login.public = null;
      f.login.retryAt = now() + 8000;
      f.message = 'Microsoft está terminando de registrar la aplicación. Un momento…';
    }
    return view(f);
  }

  async function connect(f) {
    f.step = 'connect'; f.status = 'working'; f.error = null;
    prepareCredential(f);
    const s = vault.get(f.credential.id);
    // ¿Ya había una sesión iniciada con esta misma aplicación? Si el proveedor la sigue aceptando, no hace falta entrar otra vez.
    if (f.credential.reused && s.oauth?.status === 'ok') {
      const t = await vault.test(s.id, f.actor).catch(() => ({ ok: false }));
      if (t.ok === true) return finish(f);
    }
    f.status = 'waiting';
    return startLogin(f);
  }

  async function pollLogin(f) {
    if (!f.login?.flow_id) {
      if (f.login?.retryAt && now() >= f.login.retryAt) return startLogin(f);
      return view(f);
    }
    const r = await vault.oauthDevicePoll(f.login.flow_id);
    if (r.status === 'pending') return view(f);
    if (r.status === 'ok') { f.account = { ...(f.account ?? {}), ...(r.account ?? {}) }; return finish(f); }
    f.login = { tries: 0 };
    if (r.status === 'declined') return fail(f, 'Se canceló el inicio de sesión con la aplicación de Teamit. La aplicación ya está creada: pide otro código.', { retry: 'login', code: 'declined' });
    if (r.status === 'expired') return fail(f, 'El código ha caducado. La aplicación ya está creada: pide otro código.', { retry: 'login', code: 'expired' });
    return fail(f, r.error ?? 'Microsoft no ha aceptado el inicio de sesión.', { retry: 'login', code: 'login' });
  }

  /** Crea o activa el conector, le liga la credencial y, si un agente la había pedido, se la concede. */
  function finish(f) {
    const P = f.provider;
    const cred = vault.get(f.credential.id);
    const rows = connectorRows(P.connector.type);
    let conn = rows.find((c) => c.config?.app_id === f.info.app_id);
    // Volver a conectar suma permisos (la aplicación y el consentimiento se suman, nunca se quitan): se guarda lo que hay de
    // verdad, para saber después si a una conexión le falta algo nuevo (por ejemplo, leer los canales de Teams).
    const scopes = [...new Set([...(conn ? grantedScopes(P, conn.config) : []), ...f.scopes])];
    const labels = P.presets.filter((p) => f.options.presets.includes(p.id) || p.read.every((x) => scopes.includes(x))).map((p) => p.label);
    const config = {
      api: P.connector.api, org: f.info.org, tenant_id: f.info.tenant_id, app_name: f.info.app_name, app_id: f.info.app_id,
      audience: f.info.audience, permissions: labels, scopes, write: !!f.options.write || !!conn?.config?.write, credential: cred.name, secret_id: cred.id,
      usage: `curl -H "Authorization: $${prefixOf(cred.name)}_AUTH_HEADER" ${P.connector.api}/users`,
    };
    if (conn) {
      db.prepare('UPDATE connectors SET config = ?, enabled = 1 WHERE id = ?').run(JSON.stringify({ ...conn.config, ...config }), conn.id);
    } else {
      const taken = rows.some((c) => c.name === P.connector.name);
      const name = taken ? `${P.connector.name} · ${f.info.org}`.slice(0, 100) : P.connector.name;
      const id = randomUUID();
      db.prepare(`INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at) VALUES (?, ?, ?, 'shared', NULL, ?, NULL, 1, ?)`)
        .run(id, name, P.connector.type, JSON.stringify(config), Date.now());
      conn = { id, name };
    }
    if (cred.connector_id !== conn.id) vault.update(cred.id, { connector_id: conn.id }, f.actor);
    f.connector = { id: conn.id, name: conn.name ?? P.connector.name };
    if (f.options.request_id) {
      const q = vault.request(f.options.request_id);
      if (q && q.status === 'pending') {
        vault.decideRequest(q.id, 'approve', { actor: f.actor, secret_id: cred.id, duration: f.options.duration });
        f.granted = { request_id: q.id, agent_id: q.agent_id, duration: f.options.duration };
      }
    }
    f.step = 'done'; f.status = 'done'; f.message = null; f.error = null;
    forget(f);
    logEvent(db, { actor: f.actor, type: 'vault_connect_done', entity_type: 'connector', entity_id: conn.id, detail: { provider: P.id, app_id: f.info.app_id, credential: cred.name, reused_app: !!f.info.reused, reused_credential: !!f.credential.reused, granted: f.granted?.agent_id ?? null } });
    onChange();
    return view(f);
  }

  // ------------------------------------------------------------------ API
  const api = {
    /**
     * Los proveedores y, de cada uno, las conexiones que ya hay con lo que tiene cada grupo de permisos: la pantalla avisa de
     * «Volver a conectar» cuando a una le falta algo nuevo (p. ej. leer los canales de Teams para Recordatorios).
     */
    providers: () => CONNECT_PROVIDERS.filter((p) => DRIVERS[p.id]).map((p) => ({
      ...publicProvider(p),
      connections: connectorRows(p.connector.type).map((c) => ({ id: c.id, name: c.name, org: c.config?.org ?? '', enabled: !!c.enabled, presets: presetStatus(p, c.config) })),
    })),

    /** Empieza: valida lo elegido y pide el primer código. Devuelve lo que hay que enseñar. */
    async start(providerId, options = {}, actor) {
      prune();
      const provider = connectProvider(providerId);
      if (!provider || !DRIVERS[provider.id]) throw new ConnectError('Teamit todavía no sabe conectar ese servicio solo', 404);
      const presets = Array.isArray(options.presets) ? [...new Set(options.presets.map(String))] : provider.presets.filter((p) => p.default).map((p) => p.id);
      const unknown = presets.filter((p) => !provider.presets.some((x) => x.id === p));
      if (unknown.length) throw new ConnectError(`Permisos desconocidos: ${unknown.join(', ')}`);
      if (!presets.length) throw new ConnectError('Elige al menos un grupo de permisos');
      const audience = options.audience ?? 'single';
      if (!provider.audiences.some((a) => a.id === audience)) throw new ConnectError('audience debe ser single o multi');
      const duration = options.duration ?? 'today';
      if (!['1h', 'today', '7d', 'always'].includes(duration)) throw new ConnectError('duration debe ser 1h, today, 7d o always');
      let requestId = null;
      if (options.request_id) {
        const q = vault.request(String(options.request_id));
        if (!q) throw new ConnectError('Esa petición no existe', 404);
        if (q.status !== 'pending') throw new ConnectError(`La petición ya está ${q.status}`, 409);
        requestId = q.id;
      }
      if ([...flows.values()].filter((f) => !['done', 'error'].includes(f.status)).length >= MAX_FLOWS) throw new ConnectError('Hay demasiadas conexiones en curso: espera unos minutos', 429);
      const f = {
        id: randomBytes(18).toString('base64url'), provider, driver: drivers[provider.id], actor, created_at: now(), exp: now() + TTL,
        options: { presets, audience, write: !!options.write, request_id: requestId, duration },
        scopes: connectScopes(provider, presets, !!options.write),
        step: 'signin', status: 'waiting', secret: null, device: null,
      };
      await requestBootstrapCode(f);
      f.message = `Entra con una cuenta de administrador de ${provider.label}. Teamit no ve tu contraseña.`;
      flows.set(f.id, f);
      logEvent(db, { actor, type: 'vault_connect_started', entity_type: 'vault', entity_id: provider.id, detail: { presets, audience, write: !!options.write, request: requestId } });
      return view(f);
    },

    get: (id, actor) => view(flowOf(id, actor)),

    /** Un paso de la espera. Si ya hay trabajo en curso (crear la aplicación…), devuelve el estado sin repetirlo. */
    async poll(id, actor) {
      const f = flowOf(id, actor);
      if (f.busy) return view(f);
      if (f.status === 'done' || f.status === 'error' || f.status === 'needs_admin') return view(f);
      f.busy = (async () => (f.step === 'signin' ? pollBootstrap(f) : f.step === 'connect' ? pollLogin(f) : view(f)))();
      try { return await f.busy; } finally { f.busy = null; }
    },

    /** Después de que un administrador haya aprobado los permisos (o para pedir otro código con la aplicación ya creada). */
    async continue(id, actor) {
      const f = flowOf(id, actor);
      if (f.busy) return view(f);
      const resumable = f.status === 'needs_admin' || (f.status === 'error' && f.error?.retry === 'login');
      if (!resumable) throw new ConnectError('Esta conexión no se puede continuar: empieza otra vez', 409);
      f.exp = Math.max(f.exp, now() + 15 * 60_000);
      f.busy = (async () => { f.login = { tries: 0 }; f.error = null; return connect(f); })();
      try { return await f.busy; } finally { f.busy = null; }
    },

    cancel(id, actor) {
      const f = flowOf(id, actor);
      forget(f);
      flows.delete(f.id);
      return { cancelled: true };
    },

    /** Solo para pruebas: cuántas conexiones guardan todavía algo secreto en memoria. */
    _secretsInMemory: () => [...flows.values()].filter((f) => f.secret || f.device?.device_code).length,
  };
  return api;
}
