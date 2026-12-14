#!/usr/bin/env node
// Puente MCP: un servidor por stdio (lo que Teamit sabe arrancar) que reenvía cada mensaje JSON-RPC a un servidor MCP
// remoto por Streamable HTTP (POST, protocolo 2025-06-18) y devuelve lo que conteste. Lo arranca el node de Teamit
// (spec { command: 'node', args: ['teamit:mcp-http-bridge', '--url', URL] }): no hay que descargar nada.
//
// Diseño:
//  - La dirección va en los argumentos (--url) o en TEAMIT_MCP_URL. Solo https; http únicamente para localhost,
//    127.0.0.1 o [::1] (pruebas).
//  - Las cabeceras salen del entorno, que Teamit rellena desde el Vault (nunca de la configuración del conector):
//      MCP_BEARER=<valor>           →  Authorization: Bearer <valor>
//      MCP_HEADER_<NOMBRE>=<valor>  →  <NOMBRE con «_» cambiado por «-»>: <valor>   (p. ej. MCP_HEADER_CF_ACCESS_CLIENT_ID)
//  - Peticiones (con id) → la respuesta llega como application/json o como text/event-stream (SSE); se devuelve tal cual,
//    una línea por mensaje. Notificaciones y respuestas al servidor → se envían y no se devuelve nada (202).
//  - Si el servidor da un Mcp-Session-Id, se manda en las siguientes; tras initialize, MCP-Protocol-Version.
//  - No sigue redirecciones (las cabeceras de acceso no deben ir a otro sitio): una redirección a Cloudflare Access es
//    «faltan las credenciales de Access».
//  - Errores HTTP → errores JSON-RPC en castellano (401 clave, 403 Cloudflare Access, 404, 429, 5xx, tiempo, red).
//  - Nunca escribe las cabeceras ni sus valores: todo lo que sale (stdout y stderr) pasa por redact().
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROTOCOL = '2025-06-18';
export const DEFAULT_TIMEOUT_MS = 110_000;
const MAX_BODY = 8_000_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const TOKEN_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

/** Comprueba la dirección: https, o http solo en este equipo. Devuelve la URL o lanza con el motivo en castellano. */
export function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw ?? '').trim()); } catch { throw new Error('La dirección del servidor MCP no es válida'); }
  if (u.username || u.password) throw new Error('La dirección no puede llevar usuario ni contraseña: van en las credenciales');
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)) return u;
  throw new Error('Solo se admiten direcciones https (http únicamente para localhost, en pruebas)');
}

/** Las cabeceras que salen del entorno (ver arriba). Devuelve { headers, secrets } (secrets: los valores, para taparlos). */
export function headersFromEnv(env = process.env) {
  const headers = {};
  const secrets = [];
  const clean = (v) => String(v ?? '').trim();
  const bearer = clean(env.MCP_BEARER);
  if (bearer) {
    if (/[\r\n\0]/.test(bearer)) throw new Error('MCP_BEARER no puede tener saltos de línea');
    headers.Authorization = /^bearer\s/i.test(bearer) ? bearer : `Bearer ${bearer}`;
    secrets.push(bearer, headers.Authorization);
  }
  for (const [k, raw] of Object.entries(env)) {
    const m = /^MCP_HEADER_([A-Z0-9_]+)$/i.exec(k);
    if (!m) continue;
    const v = clean(raw);
    if (!v) continue;
    const name = m[1].replace(/_/g, '-');
    if (!TOKEN_RE.test(name)) throw new Error(`Nombre de cabecera no válido en ${k}`);
    if (/[\r\n\0]/.test(v)) throw new Error(`El valor de ${k} no puede tener saltos de línea`);
    const lower = name.toLowerCase();
    if (['host', 'content-length', 'content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'connection', 'transfer-encoding'].includes(lower)) {
      throw new Error(`La cabecera ${name} la pone el puente: no se puede fijar`);
    }
    headers[name] = v;
    secrets.push(v);
  }
  return { headers, secrets: [...new Set(secrets.filter((s) => s.length >= 4))] };
}

/** Tapa cualquier valor de las cabeceras en un texto. */
export function makeRedact(secrets) {
  const list = [...secrets].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = String(text ?? '');
    for (const s of list) out = out.split(s).join('[oculto]');
    return out;
  };
}

const isRequest = (m) => m && typeof m === 'object' && typeof m.method === 'string' && m.id !== undefined && m.id !== null;

/** Lee un cuerpo SSE y llama a onMessage por cada evento de datos (JSON). Para en cuanto onMessage devuelve true. */
export async function readSse(body, onMessage, { signal, max = MAX_BODY } = {}) {
  const decoder = new TextDecoder();
  let buf = '';
  let data = [];
  let total = 0;
  const dispatch = () => {
    if (!data.length) return false;
    const text = data.join('\n');
    data = [];
    let msg;
    try { msg = JSON.parse(text); } catch { return false; }
    return onMessage(msg) === true;
  };
  const reader = body.getReader();
  try {
    for (;;) {
      if (signal?.aborted) return;
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) throw new Error('El servidor devolvió una respuesta demasiado grande');
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.search(/\r?\n/)) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(buf[i] === '\r' ? i + 2 : i + 1);
        if (line === '') { if (dispatch()) return; continue; }
        if (line.startsWith(':')) continue;
        const c = line.indexOf(':');
        const field = c < 0 ? line : line.slice(0, c);
        const val = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
        if (field === 'data') data.push(val);
      }
    }
    if (buf) { if (buf.startsWith('data:')) data.push(buf.slice(5).replace(/^ /, '')); }
    dispatch();
  } finally {
    try { await reader.cancel(); } catch { /* ya cerrado */ }
  }
}

/** El mensaje en castellano de una respuesta HTTP que no es la esperada. */
export function httpErrorText(status, { body = '', headers = {}, host = '' } = {}) {
  const get = (k) => String(headers[k] ?? headers[k.toLowerCase()] ?? '');
  const location = get('location');
  const cloudflare = /cloudflareaccess\.com|cdn-cgi\/access/i.test(location) || /cloudflare access|cf-access|cloudflareaccess/i.test(body) || (!!get('cf-ray') && status === 403);
  if ([301, 302, 303, 307, 308].includes(status)) {
    return cloudflare
      ? `Cloudflare Access ha cortado la petición (${status}, redirige a su inicio de sesión): faltan las credenciales de Access (CF-Access-Client-Id y CF-Access-Client-Secret) o no son válidas.`
      : `El servidor redirige a otra dirección (${status}${location ? `: ${safeLocation(location)}` : ''}). Revisa la dirección del conector.`;
  }
  if (status === 401) return 'El servidor rechazó la clave (401): falta la clave del panel (Authorization: Bearer) o no es válida. Pégala de nuevo en las credenciales de la integración.';
  if (status === 403) {
    return cloudflare
      ? 'Cloudflare Access ha bloqueado la petición (403): faltan las credenciales de Access (CF-Access-Client-Id y CF-Access-Client-Secret) o no son válidas.'
      : 'El servidor no da permiso (403): la clave no tiene acceso a esto. Revisa sus permisos en el panel.';
  }
  if (status === 404) return `No hay un servidor MCP en esa dirección (404)${host ? ` en ${host}` : ''}: revisa la dirección del conector.`;
  if (status === 405) return 'El servidor no acepta peticiones POST en esa dirección (405): ¿es un servidor MCP Streamable HTTP?';
  if (status === 406 || status === 415) return `El servidor no acepta el formato de la petición (${status}).`;
  if (status === 408 || status === 504) return `El servidor tardó demasiado en contestar (${status}). Vuelve a intentarlo en un rato.`;
  if (status === 429) return 'El servidor pide ir más despacio (429): demasiadas peticiones. Espera un poco y vuelve a intentarlo.';
  if (status >= 500) return `El servidor de la integración ha fallado (${status}). Vuelve a intentarlo más tarde.`;
  return `El servidor respondió con un error (${status}).`;
}
const safeLocation = (loc) => { try { const u = new URL(loc); return `${u.protocol}//${u.host}${u.pathname}`; } catch { return ''; } };

/** El mensaje en castellano de un fallo de red. */
export function networkErrorText(err, { host = '', timeoutMs = 0 } = {}) {
  const code = String(err?.cause?.code ?? err?.code ?? '');
  const name = String(err?.name ?? '');
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout/i.test(code)) return `El servidor no contestó en ${Math.round(timeoutMs / 1000)} s${host ? ` (${host})` : ''}.`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `No se encuentra el servidor ${host} (DNS): revisa la dirección o la conexión a internet.`;
  if (code === 'ECONNREFUSED') return `${host} rechaza la conexión: el servidor no está escuchando.`;
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return `Se cortó la conexión con ${host}.`;
  if (/CERT|SSL|TLS/i.test(code)) return `El certificado de ${host} no es válido (${code}).`;
  return `No se pudo conectar con ${host}: ${code || String(err?.message ?? err).slice(0, 120)}.`;
}

/**
 * El puente. `write(line)` recibe cada mensaje para stdout. `log(text)` para stderr (ya tapado).
 * Devuelve { handle(msg), close() }.
 */
export function createBridge({ url, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, write, log = () => {}, fetchImpl = globalThis.fetch }) {
  const target = checkUrl(url);
  const { headers: auth, secrets } = headersFromEnv(env);
  const redact = makeRedact(secrets);
  const host = target.host;
  let session = null;
  let protocol = null;
  let initializing = null;
  const inflight = new Set();

  const out = (msg) => write(redact(JSON.stringify(msg)));
  const rpcError = (id, message, data) => out({ jsonrpc: '2.0', id, error: { code: -32000, message: redact(message), ...(data ? { data } : {}) } });

  async function post(payload, { signal }) {
    const headers = {
      ...auth,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(session ? { 'Mcp-Session-Id': session } : {}),
      ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
    };
    return fetchImpl(target.href, { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual', signal });
  }

  const headerObj = (res) => { const o = {}; res.headers.forEach((v, k) => { o[k] = v; }); return o; };
  const readText = async (res) => { try { return (await res.text()).slice(0, 4000); } catch { return ''; } };

  async function send(msg) {
    const wants = isRequest(msg) ? msg.id : undefined;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs);
    let answered = false;
    try {
      let res;
      try { res = await post(msg, { signal: ac.signal }); } catch (err) {
        if (wants !== undefined) rpcError(wants, networkErrorText(err, { host, timeoutMs }), { network: true });
        else log(networkErrorText(err, { host, timeoutMs }));
        return;
      }
      const sid = res.headers.get('mcp-session-id');
      if (sid && /^[\x21-\x7e]{1,200}$/.test(sid)) session = sid;
      if (!res.ok || res.status === 202 || res.status === 204) {
        if (res.status === 202 || res.status === 204) {
          if (wants !== undefined) rpcError(wants, 'El servidor no devolvió respuesta a la petición (202).');
          return;
        }
        const body = await readText(res);
        // 404 con sesión: la sesión caducó. Se olvida; quien llama tiene que volver a inicializar.
        if (res.status === 404 && session && msg?.method !== 'initialize') session = null;
        const text = httpErrorText(res.status, { body, headers: headerObj(res), host });
        if (wants !== undefined) rpcError(wants, text, { http_status: res.status });
        else log(text);
        return;
      }
      const type = String(res.headers.get('content-type') ?? '').toLowerCase();
      const onMessage = (m) => {
        if (msg?.method === 'initialize' && m && m.id === wants && m.result && typeof m.result.protocolVersion === 'string' && /^[\w.-]{1,40}$/.test(m.result.protocolVersion)) {
          protocol = m.result.protocolVersion;
        }
        out(m);
        if (m && m.id === wants && ('result' in m || 'error' in m)) { answered = true; return true; }
        return false;
      };
      if (type.includes('text/event-stream')) {
        await readSse(res.body, onMessage, { signal: ac.signal });
        if (!answered) ac.abort();
      } else if (type.includes('application/json')) {
        const text = await res.text();
        if (text.length > MAX_BODY) throw new Error('El servidor devolvió una respuesta demasiado grande');
        let parsed;
        try { parsed = JSON.parse(text); } catch { throw new Error('El servidor devolvió un JSON que no se puede leer'); }
        for (const m of Array.isArray(parsed) ? parsed : [parsed]) onMessage(m);
      } else {
        await readText(res);
        if (wants !== undefined) rpcError(wants, `El servidor respondió con un formato inesperado (${type || 'sin tipo'}).`);
        return;
      }
      if (wants !== undefined && !answered) rpcError(wants, 'El servidor cerró la respuesta sin contestar a la petición.');
    } catch (err) {
      const text = err?.name === 'TimeoutError' || ac.signal.aborted ? networkErrorText({ name: 'TimeoutError' }, { host, timeoutMs }) : String(err?.message ?? err);
      if (wants !== undefined && !answered) rpcError(wants, text);
      else if (!answered) log(text);
    } finally {
      clearTimeout(timer);
    }
  }

  function handle(msg) {
    // Un lote (array): se manda tal cual; las respuestas vuelven una a una.
    const first = Array.isArray(msg) ? msg[0] : msg;
    const run = async () => {
      if (initializing && first?.method !== 'initialize') await initializing.catch(() => {});
      await send(msg);
    };
    const p = run();
    if (first?.method === 'initialize') initializing = p;
    inflight.add(p);
    p.finally(() => inflight.delete(p));
    return p;
  }

  async function close() {
    await Promise.allSettled([...inflight]);
    if (!session) return;
    // Cierra la sesión en el servidor (si la hay). Sin esperar más de 2 s.
    try {
      await fetchImpl(target.href, { method: 'DELETE', headers: { ...auth, 'Mcp-Session-Id': session, ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}) }, redirect: 'manual', signal: AbortSignal.timeout(2000) });
    } catch { /* da igual */ }
  }

  return { handle, close, redact, target: `${target.protocol}//${target.host}${target.pathname}`, headerNames: Object.keys(auth) };
}

/** Argumentos: --url <dirección> [--timeout-ms <n>]. */
export function parseArgs(argv, env = process.env) {
  const out = { url: env.TEAMIT_MCP_URL ?? null, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url') out.url = argv[++i];
    else if (a.startsWith('--url=')) out.url = a.slice(6);
    else if (a === '--timeout-ms') out.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) out.timeoutMs = Number(a.slice(13));
  }
  if (!Number.isFinite(out.timeoutMs) || out.timeoutMs < 1000 || out.timeoutMs > 900_000) out.timeoutMs = DEFAULT_TIMEOUT_MS;
  return out;
}

/** Arranca el puente sobre stdin/stdout. */
export function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv, env);
  let bridge;
  try {
    if (!args.url) throw new Error('Falta la dirección del servidor MCP (--url)');
    bridge = createBridge({
      url: args.url, env, timeoutMs: args.timeoutMs,
      write: (line) => process.stdout.write(`${line}\n`),
      log: (text) => process.stderr.write(`${text}\n`),
    });
  } catch (err) {
    // Sin la dirección o con una cabecera mal puesta no hay nada que hacer: se dice por qué (sin valores) y se sale.
    process.stderr.write(`Puente MCP: ${String(err.message).slice(0, 300)}\n`);
    process.exitCode = 2;
    return null;
  }
  process.stderr.write(`Puente MCP hacia ${bridge.target}${bridge.headerNames.length ? ` (cabeceras: ${bridge.headerNames.join(', ')})` : ' (sin cabeceras)'}\n`);
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    if (buf.length > MAX_BODY && !buf.includes('\n')) { buf = ''; return; }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON no válido' } })}\n`); continue; }
      bridge.handle(msg);
    }
  });
  process.stdin.on('end', () => { bridge.close().finally(() => process.exit(0)); });
  return bridge;
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) main();
