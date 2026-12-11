import { GRAPH_APP_ID } from './catalog.js';
import { MS_DEFAULT_SCOPES, msAuthority, msEndpoints, msGraph } from './access.js';

/**
 * «Conectar Microsoft 365»: lo que Teamit hace en Entra ID con el token de preparación (el de «Microsoft Graph Command
 * Line Tools», que solo vive en memoria). Llamadas a Microsoft Graph v1.0, en orden:
 *   1. GET  /organization                                   nombre e id del inquilino
 *   2. GET  /servicePrincipals(appId='00000003-…')           los permisos delegados de Graph y sus ids (no se escriben a mano)
 *   3. GET  /applications?$filter=tags/any(t:t eq 'teamit')  ¿ya hay una aplicación de Teamit? (o por nombre)
 *   4. POST /applications  |  PATCH /applications/{id}     crearla, o ponerla al día sin quitar nada
 *   5. GET  /servicePrincipals?$filter=appId eq '…'  |  POST /servicePrincipals
 *   6. GET  /oauth2PermissionGrants?$filter=…  |  POST /oauth2PermissionGrants  |  PATCH /oauth2PermissionGrants/{id}
 *      consentimiento de administrador para toda la organización (consentType AllPrincipals)
 * Los errores de Graph se cuentan en castellano; el mensaje original de Microsoft se enseña aparte como detalle.
 */

export const NATIVE_REDIRECT = 'https://login.microsoftonline.com/common/oauth2/nativeclient';
export const TEAMIT_TAG = 'teamit';

/** Un fallo de Graph contado para una persona. status/code: los de Microsoft; detail: su mensaje, recortado. */
export class GraphError extends Error {
  constructor(message, { status = 0, code = '', detail = '' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

const GRAPH_ERRORS = {
  Authorization_RequestDenied: 'Tu cuenta no tiene permiso para esto en Entra ID. Hace falta un administrador global, de aplicaciones o de aplicaciones en la nube.',
  InvalidAuthenticationToken: 'La sesión de preparación ya no vale (ha caducado o se ha cerrado). Empieza otra vez.',
  Request_ResourceNotFound: 'Microsoft todavía no encuentra lo que se acaba de crear. Suele tardar unos segundos: prueba otra vez.',
  Directory_QuotaExceeded: 'El directorio ha llegado al límite de objetos que se pueden crear. Borra aplicaciones que no se usen y prueba otra vez.',
  Request_BadRequest: 'Microsoft no ha aceptado la petición.',
  Request_Throttled: 'Microsoft pide esperar un poco antes de seguir. Prueba otra vez en un minuto.',
  TooManyRequests: 'Microsoft pide esperar un poco antes de seguir. Prueba otra vez en un minuto.',
};

/** Texto en castellano de un error de Graph ({ error: { code, message } }). */
export function graphError(status, data) {
  const code = typeof data?.error?.code === 'string' ? data.error.code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) : '';
  const raw = typeof data?.error?.message === 'string' ? data.error.message : '';
  const detail = raw.replace(/[\u0000-\u001f]+/g, ' ').replace(/eyJ[A-Za-z0-9_-]{10,}\S*/g, '[token]').slice(0, 300);
  let message = GRAPH_ERRORS[code];
  if (!message) {
    if (status === 401) message = GRAPH_ERRORS.InvalidAuthenticationToken;
    else if (status === 403) message = GRAPH_ERRORS.Authorization_RequestDenied;
    else if (status === 404) message = GRAPH_ERRORS.Request_ResourceNotFound;
    else if (status === 429) message = GRAPH_ERRORS.TooManyRequests;
    else if (status >= 500) message = `Microsoft no responde bien ahora mismo (error ${status}). Prueba otra vez en unos minutos.`;
    else message = `Microsoft ha rechazado la petición (error ${status || 'de red'}).`;
  }
  return new GraphError(message, { status, code, detail });
}

/** Errores del inicio de sesión de Microsoft (AADSTS…) que conviene explicar. Solo el número: la descripción no se guarda. */
const AADSTS = {
  65001: 'Falta aprobar los permisos. Tu cuenta no puede hacerlo: pide a un administrador global que haga este paso, o usa «Opciones avanzadas».',
  90094: 'Esta organización exige que un administrador apruebe los permisos. Pide a un administrador global que haga este paso, o usa «Opciones avanzadas».',
  90008: 'Esta organización exige que un administrador apruebe los permisos. Pide a un administrador global que haga este paso, o usa «Opciones avanzadas».',
  50105: 'Tu cuenta no tiene asignada la aplicación «Microsoft Graph Command Line Tools» en esta organización. Pide a un administrador que la asigne o que haga este paso.',
  53003: 'El acceso condicional de tu organización ha bloqueado el inicio de sesión. Pide a un administrador que lo revise o usa «Opciones avanzadas».',
  7000112: 'La aplicación «Microsoft Graph Command Line Tools» está desactivada en esta organización. Usa «Opciones avanzadas» para hacerlo a mano.',
  700016: 'Microsoft todavía no reconoce la aplicación recién creada. Suele tardar unos segundos.',
};
export const aadstsOf = (data) => {
  const m = /AADSTS(\d{5,7})/.exec(String(data?.error_description ?? ''));
  return m ? Number(m[1]) : null;
};
export const aadstsText = (n) => AADSTS[n] ?? null;

/** Enlaces para que un administrador apruebe los permisos de la aplicación si quien la creó no podía. */
export function consentLinks({ tenantId, appId, env = process.env }) {
  const u = new URL(`${msAuthority(env)}/${encodeURIComponent(tenantId || 'organizations')}/v2.0/adminconsent`);
  u.searchParams.set('client_id', appId);
  u.searchParams.set('scope', 'https://graph.microsoft.com/.default');
  u.searchParams.set('redirect_uri', NATIVE_REDIRECT);
  return {
    consent_url: u.href,
    entra_url: `https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationMenuBlade/~/CallAnAPI/appId/${encodeURIComponent(appId)}/isMSAApp~/false`,
  };
}

const odataString = (s) => `'${String(s).replace(/'/g, "''")}'`;
/** Permisos de inicio de sesión (OpenID): no hace falta que Graph los liste para pedirlos. */
const OIDC_SCOPES = new Set(['openid', 'profile', 'offline_access', 'email']);
const unique = (list) => [...new Set(list)];

/**
 * Driver de Microsoft para el motor de «Conectar» (src/vault_connect.js).
 * ctx: { fetch, env, sleep, token: () => string } (el token de preparación lo da el motor y nunca sale de memoria).
 */
export function microsoftDriver({ fetch, env = process.env, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const graphBase = () => `${msGraph(env)}/v1.0`;

  // Tope de lo que se lee de una respuesta. La entidad de servicio de Microsoft Graph con todos sus permisos delegados
  // ocupa bastante más de medio megabyte: con un tope pequeño el JSON llegaba cortado y parecía vacío.
  const MAX_BODY = 20_000_000;

  async function graph(token, method, path, body) {
    let res;
    try {
      res = await fetch(graphBase() + path, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new GraphError(`No se ha podido hablar con Microsoft Graph (${e.name === 'TimeoutError' ? 'tiempo agotado' : 'error de red'}). Prueba otra vez.`, { code: 'network' });
    }
    const text = await res.text();
    if (text.length > MAX_BODY) throw new GraphError('Microsoft Graph ha devuelto una respuesta demasiado grande. Prueba otra vez o usa «Opciones avanzadas».', { code: 'too_big', status: res.status });
    let data = {};
    let parsed = !text;
    try { if (text) { data = JSON.parse(text); parsed = true; } } catch { /* no es JSON */ }
    if (!res.ok) throw graphError(res.status, data);
    // Una respuesta correcta que no se puede leer no es «vacía»: se dice tal cual (antes se tomaba por {} y despistaba).
    if (!parsed) throw new GraphError('Microsoft Graph ha devuelto una respuesta que no se puede leer. Prueba otra vez.', { code: 'bad_json', status: res.status });
    return data;
  }

  /** Reintenta lo que Microsoft todavía no ve justo después de crearlo (la réplica tarda unos segundos). */
  async function eventually(fn, tries = 4) {
    for (let i = 1; ; i += 1) {
      try { return await fn(); } catch (e) {
        const replica = e instanceof GraphError && (e.status === 404 || (e.status === 400 && /does not (exist|reference)|not found|no existe/i.test(e.detail)));
        if (!replica || i >= tries) throw e;
        await sleep(2000 * i);
      }
    }
  }

  /**
   * La entidad de servicio de Microsoft Graph y sus permisos delegados (valor → id). Se prueba primero la clave
   * alternativa y, si no trae la lista, con $filter (con y sin $select): algunos inquilinos no la devuelven de una forma.
   */
  async function graphScopes(token) {
    const filter = encodeURIComponent(`appId eq ${odataString(GRAPH_APP_ID)}`);
    const tries = [
      `/servicePrincipals(appId='${GRAPH_APP_ID}')?$select=id,appId,oauth2PermissionScopes`,
      `/servicePrincipals?$filter=${filter}&$select=id,appId,oauth2PermissionScopes`,
      `/servicePrincipals?$filter=${filter}`,
    ];
    let graphSp = null;
    for (const path of tries) {
      let data;
      try { data = await graph(token, 'GET', path); } catch (e) {
        if (e instanceof GraphError && (e.status === 400 || e.status === 404)) continue;
        throw e;
      }
      const one = Array.isArray(data?.value) ? data.value[0] : data;
      if (!one?.id) continue;
      graphSp ??= one;
      const list = (one.oauth2PermissionScopes ?? []).filter((s) => s?.value && s?.id);
      if (list.length) return { graphSp: one, byValue: new Map(list.map((s) => [s.value, s.id])) };
    }
    if (!graphSp) throw new GraphError('No se encuentra Microsoft Graph en esta organización. Prueba otra vez o usa «Opciones avanzadas».', { code: 'no_graph_sp' });
    return { graphSp, byValue: new Map() };
  }

  return {
    id: 'microsoft',

    /** Direcciones del inicio de sesión de preparación (un Microsoft simulado en pruebas y desarrollo). */
    bootstrapEndpoints: (tenant) => msEndpoints(tenant, msAuthority(env)),

    /** Paso «Creando la aplicación»: inquilino, permisos de Graph, aplicación (nueva o la de antes) y su entidad de servicio. */
    async ensureApp(token, { scopes, audience, tenantHint }) {
      const org = (await graph(token, 'GET', '/organization?$select=id,displayName')).value?.[0] ?? {};
      const tenantId = String(org.id ?? tenantHint ?? '');
      const orgName = String(org.displayName ?? '').trim().slice(0, 80) || 'mi organización';
      const displayName = `Teamit – ${orgName}`.slice(0, 120);

      // Los ids de los permisos delegados salen de la propia Graph del inquilino: no se escriben a mano.
      // Hay inquilinos en los que Graph devuelve la entidad sin la lista de permisos: entonces se pide de otra forma y,
      // si sigue vacía, la aplicación se crea con los ids que se conozcan y el consentimiento (que va por nombre) da todos.
      const { graphSp, byValue } = await graphScopes(token);
      const wanted = scopes.filter((s) => byValue.has(s));
      const unresolved = scopes.filter((s) => !byValue.has(s) && !OIDC_SCOPES.has(s));
      if (byValue.size && unresolved.length) throw new GraphError(`Microsoft Graph no ofrece en este inquilino el permiso ${unresolved.join(', ')}.`, { code: 'unknown_scope' });

      const select = '$select=id,appId,displayName,signInAudience,tags,requiredResourceAccess,publicClient';
      let found = (await graph(token, 'GET', `/applications?$filter=${encodeURIComponent(`tags/any(t:t eq '${TEAMIT_TAG}')`)}&${select}`)).value ?? [];
      let app = found.find((a) => a.displayName === displayName) ?? found[0] ?? null;
      if (!app) {
        found = (await graph(token, 'GET', `/applications?$filter=${encodeURIComponent(`displayName eq ${odataString(displayName)}`)}&${select}`)).value ?? [];
        app = found[0] ?? null;
      }

      const signInAudience = audience === 'multi' ? 'AzureADMultipleOrgs' : 'AzureADMyOrg';
      const others = (app?.requiredResourceAccess ?? []).filter((r) => r.resourceAppId !== GRAPH_APP_ID);
      const prevGraph = (app?.requiredResourceAccess ?? []).find((r) => r.resourceAppId === GRAPH_APP_ID)?.resourceAccess ?? [];
      const access = wanted.map((s) => ({ id: byValue.get(s), type: 'Scope' }));
      const merged = [...prevGraph, ...access.filter((w) => !prevGraph.some((p) => p.id === w.id && p.type === w.type))];
      const requiredResourceAccess = [...others, { resourceAppId: GRAPH_APP_ID, resourceAccess: merged }];
      const redirectUris = unique([...(app?.publicClient?.redirectUris ?? []), NATIVE_REDIRECT]);

      let reused = false;
      if (app) {
        reused = true;
        const patch = { isFallbackPublicClient: true, requiredResourceAccess, publicClient: { redirectUris }, tags: unique([...(app.tags ?? []), TEAMIT_TAG]) };
        if (app.signInAudience !== signInAudience) patch.signInAudience = signInAudience;
        await graph(token, 'PATCH', `/applications/${encodeURIComponent(app.id)}`, patch);
      } else {
        app = await graph(token, 'POST', '/applications', {
          displayName, signInAudience, isFallbackPublicClient: true, tags: [TEAMIT_TAG], requiredResourceAccess, publicClient: { redirectUris },
          notes: 'Creada por Teamit («Conectar Microsoft 365»). Los agentes la usan con permisos delegados; el refresh token se guarda cifrado en el vault de Teamit.',
        });
      }

      let sp = (await graph(token, 'GET', `/servicePrincipals?$filter=${encodeURIComponent(`appId eq ${odataString(app.appId)}`)}&$select=id,appId`)).value?.[0];
      if (!sp) sp = await eventually(() => graph(token, 'POST', '/servicePrincipals', { appId: app.appId, tags: ['WindowsAzureActiveDirectoryIntegratedApp'] }));

      return {
        tenant_id: tenantId, org: orgName, app_name: app.displayName ?? displayName, app_id: app.appId, app_object_id: app.id,
        sp_id: sp.id, graph_sp_id: graphSp.id, audience, reused,
        // Permisos que Graph no listó (inquilinos que no devuelven la lista): van solo por consentimiento, por nombre.
        ...(byValue.size ? {} : { scopes_by_name_only: scopes.filter((s) => !OIDC_SCOPES.has(s)) }),
      };
    },

    /**
     * Paso «Dando permisos»: consentimiento de administrador para toda la organización (oauth2PermissionGrant con
     * consentType AllPrincipals). Devuelve { granted: true } o, si la cuenta no puede, { granted: false, ...enlaces }.
     */
    async grantConsent(token, info, scopes) {
      try {
        const filter = `clientId eq ${odataString(info.sp_id)} and consentType eq 'AllPrincipals' and resourceId eq ${odataString(info.graph_sp_id)}`;
        const cur = (await graph(token, 'GET', `/oauth2PermissionGrants?$filter=${encodeURIComponent(filter)}`)).value?.[0];
        if (cur) {
          const have = String(cur.scope ?? '').split(/\s+/).filter(Boolean);
          const all = unique([...have, ...scopes]);
          if (all.length !== have.length) await graph(token, 'PATCH', `/oauth2PermissionGrants/${encodeURIComponent(cur.id)}`, { scope: all.join(' ') });
        } else {
          await eventually(() => graph(token, 'POST', '/oauth2PermissionGrants', { clientId: info.sp_id, consentType: 'AllPrincipals', resourceId: info.graph_sp_id, scope: scopes.join(' ') }));
        }
        return { granted: true };
      } catch (e) {
        if (e instanceof GraphError && e.status === 403) return { granted: false, reason: e.message, detail: e.detail, ...consentLinks({ tenantId: info.tenant_id, appId: info.app_id, env }) };
        throw e;
      }
    },

    /** La credencial que queda en el vault: un inicio de sesión de Microsoft con la aplicación nueva. */
    credentialParams: (info) => ({ provider: 'microsoft', tenant: info.audience === 'multi' || !info.tenant_id ? 'organizations' : info.tenant_id, scopes: MS_DEFAULT_SCOPES, flow: 'device_code' }),
  };
}
