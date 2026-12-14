// Integraciones remotas (MCP por Streamable HTTP): Teamit solo sabe arrancar conectores por stdio, así que una remota se
// guarda como un conector que arranca el puente propio (http_bridge.js) con el node de Teamit:
//   { command: 'node', args: ['teamit:mcp-http-bridge', '--url', 'https://…/mcp'], env: {} }
// La ruta real del puente se pone al arrancar (resolveArgs): vale igual en desarrollo y en la aplicación instalada
// (%LOCALAPPDATA%\Programs\Teamit\app), y la huella del conector no cambia al actualizar o mover Teamit.
// Los valores de las cabeceras nunca van en la configuración: son credenciales del Vault con estas variables:
//   Authorization: Bearer …  →  MCP_BEARER
//   Otra-Cabecera: …         →  MCP_HEADER_OTRA_CABECERA
import { fileURLToPath } from 'node:url';
import { checkUrl } from './http_bridge.js';

export const BRIDGE_ARG = 'teamit:mcp-http-bridge';
export const bridgePath = () => fileURLToPath(new URL('./http_bridge.js', import.meta.url));

/** Los argumentos con los que se arranca de verdad (el marcador del puente, por su ruta). */
export const resolveArgs = (args = []) => args.map((a) => (a === BRIDGE_ARG ? bridgePath() : a));

const HEADER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,59}$/;
const RESERVED = new Set(['host', 'content-length', 'content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'connection', 'transfer-encoding']);

/** La variable del Vault para una cabecera. `bearer`: Authorization con «Bearer» (el valor va sin el prefijo). */
export function headerEnv(name, { bearer = false } = {}) {
  const n = String(name ?? '').trim();
  if (!HEADER_RE.test(n)) throw new Error(`Nombre de cabecera no válido: ${n.slice(0, 60)}`);
  if (RESERVED.has(n.toLowerCase())) throw new Error(`La cabecera ${n} la pone Teamit: no se puede fijar`);
  if (n.toLowerCase() === 'authorization' && bearer) return 'MCP_BEARER';
  return `MCP_HEADER_${n.toUpperCase().replace(/-/g, '_')}`;
}

/** La cabecera que corresponde a una variable (para enseñarla). */
export function envHeader(env) {
  if (env === 'MCP_BEARER') return 'Authorization: Bearer';
  const m = /^MCP_HEADER_([A-Z0-9_]+)$/.exec(String(env ?? ''));
  return m ? m[1].split('_').map((w) => w.charAt(0) + w.slice(1).toLowerCase()).join('-') : null;
}

/** La especificación de un conector remoto. Lanza si la dirección no vale (solo https; http solo en localhost). */
export function remoteSpec(url) {
  const u = checkUrl(url);
  return { command: 'node', args: [BRIDGE_ARG, '--url', u.href], env: {} };
}

export const isRemoteSpec = (m) => Array.isArray(m?.args) && m.args[0] === BRIDGE_ARG;
export const remoteUrlOf = (m) => {
  if (!isRemoteSpec(m)) return null;
  const i = m.args.indexOf('--url');
  return i > 0 ? m.args[i + 1] ?? null : null;
};

/**
 * Lo que necesita una remota, a partir de la lista de cabeceras: [{ name, label, bearer }] → needs [{ env, label }].
 * Repetidas o mal escritas: error.
 */
export function remoteNeeds(headers = []) {
  const out = [];
  for (const h of Array.isArray(headers) ? headers.slice(0, 20) : []) {
    const name = String(h?.name ?? '').trim();
    if (!name) continue;
    const env = headerEnv(name, { bearer: h.bearer === true || (name.toLowerCase() === 'authorization' && h.bearer !== false) });
    if (out.some((x) => x.env === env)) throw new Error(`La cabecera ${name} está repetida`);
    out.push({ env, label: String(h.label || (env === 'MCP_BEARER' ? 'Clave (Authorization: Bearer)' : name)).slice(0, 100) });
  }
  return out;
}

/**
 * Una entrada remota de Claude Desktop ({ type: 'http'|'sse', url, headers }) como candidato a importar. Todos los
 * valores de las cabeceras van al Vault (`_secrets`), nunca a la configuración. Devuelve el candidato (como fromConfigServer).
 */
export function fromRemoteEntry(name, spec, base) {
  const c = { ...base, command: null, args: [], env: {}, needs: [], _secrets: {}, warnings: [...(base.warnings ?? [])], importable: true };
  let s;
  try { s = remoteSpec(spec.url); } catch (err) { c.warnings.push(`${err.message}: no se puede importar.`); c.importable = false; return c; }
  c.command = s.command;
  c.args = s.args;
  c.remote = { url: s.args[2], type: spec.type };
  c.description = c.description || `Remota: ${s.args[2]}`;
  if (spec.type === 'sse') c.warnings.push('Es del transporte SSE antiguo: Teamit habla Streamable HTTP. Si el servidor solo admite el antiguo, no arrancará.');
  const headers = spec.headers && typeof spec.headers === 'object' && !Array.isArray(spec.headers) ? spec.headers : {};
  for (const [hn, raw] of Object.entries(headers).slice(0, 20)) {
    if (typeof raw !== 'string') continue;
    const bearer = hn.toLowerCase() === 'authorization' && /^bearer\s+/i.test(raw.trim());
    let env;
    try { env = headerEnv(hn, { bearer }); } catch (err) { c.warnings.push(`${err.message}: se ignora.`); continue; }
    const value = bearer ? raw.trim().replace(/^bearer\s+/i, '') : raw.trim();
    // Una referencia a una variable (${VAR}) no es el valor: habrá que pegarlo en Teamit.
    const found = !!value && !/\$\{[^}]*\}/.test(value);
    if (found) c._secrets[env] = value;
    c.needs.push({ env, label: bearer ? `${hn} (Bearer)` : hn, found });
  }
  return c;
}
