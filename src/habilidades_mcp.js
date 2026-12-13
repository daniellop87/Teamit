// «Teamit · Habilidades»: servidor MCP (Streamable HTTP, respuestas JSON) en /mcp/habilidades para rellenar y analizar
// desde Claude Desktop las habilidades de las personas del equipo y de los agentes (src/skills_matrix.js).
//
// Seguridad (como el MCP de Cerebro):
//  - Solo desde este equipo (127.0.0.1 / ::1) y sin Origin de otra web.
//  - Código propio del grupo «habilidades» (Authorization: Bearer …), creado por un administrador; se guarda solo su huella
//    y deja de valer si quien lo creó deja de ser administrador. Claude Desktop lo usa a través del puente
//    (mcp/teamit-bridge.mjs), que lo lee de un fichero: nunca aparece en la configuración, en la pantalla ni en los registros.
//  - Tope de peticiones por código (RATE_PER_MIN por minuto).
//  - Cada escritura valida, devuelve el diff y queda auditada con el autor «Claude Desktop (MCP)».
import { appVersion, isLoopback } from './appmode.js';
import { PROTOCOLS, originAllowed, readBody, rpcError, writeJson } from './cerebro_mcp.js';
import { checkGroupToken, tokenKey } from './mcp_tokens.js';
import * as M from './skills_matrix.js';

export const HABILIDADES_PATH = '/mcp/habilidades';
export const RATE_PER_MIN = 120;
const VERSION = appVersion();

const str = (description) => ({ type: 'string', description });
const int = (description, minimum, maximum) => ({ type: 'integer', minimum, maximum, description });
const bool = (description) => ({ type: 'boolean', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const SI = 'ESCRIBE en Teamit. Antes, llama con solo_ver: true, enseña a la persona el diff que devuelve y espera su «sí» explícito; solo entonces repite la llamada sin solo_ver. Queda auditado con el autor «Claude Desktop (MCP)».';
const soloVer = bool('true: devuelve el diff sin escribir nada (hazlo siempre primero y enséñaselo a la persona)');
const persona = str('Id de la persona, su nombre o su id de técnico de Gestión (de listar_personas)');
const demanda = { type: 'array', maxItems: 100, description: 'Opcional: temas que pide el trabajo además de lo que dice Gestión, p. ej. la tecnología de los clientes leída de la CMDB (software_catalogue). Sin datos confidenciales.', items: obj({ tema: str('Tema o tecnología'), peso: { type: 'number', description: 'Cuánto pesa (por defecto 5)' }, fuente: str('De dónde sale (p. ej. «CMDB: software_catalogue»)') }, ['tema']) };

export const HABILIDADES_TOOLS = [
  // Personas
  { name: 'listar_personas', description: 'Las personas del equipo (Equipo humano): nivel, cuántas habilidades tienen, si están hoy, su enlace con Gestión y cuánto tienen abierto. Solo lectura.',
    inputSchema: obj({ todas: bool('true: también las inactivas') }) },
  { name: 'ver_persona', description: 'La ficha de una persona: nivel, habilidades (nivel 1–5, evidencias y notas), certificaciones, clientes, idiomas, disponibilidad, carga y lo que dice Gestión (categorías y clientes que más resuelve). Solo lectura.',
    inputSchema: obj({ persona }, ['persona']) },
  { name: 'ver_habilidades_persona', description: 'Solo las habilidades de una persona, con su nivel de 1 (iniciación) a 5 (experto), evidencias y notas. Solo lectura.',
    inputSchema: obj({ persona }, ['persona']) },
  { name: 'fijar_habilidades_persona', description: `Añade, cambia o quita habilidades de una persona (nivel entero de 1 a 5; evidencia y notas de hasta 300 caracteres). Se valida todo antes de escribir: o se hacen todos los cambios o ninguno. ${SI}`,
    inputSchema: obj({ persona, cambios: { type: 'array', minItems: 1, maxItems: 40, items: obj({ accion: { type: 'string', enum: ['anadir', 'actualizar', 'quitar'] }, nombre: str('La habilidad, p. ej. «Fortinet» o «Microsoft 365»'), nivel: int('1 iniciación · 2 básico · 3 intermedio · 4 avanzado · 5 experto (obligatorio al añadir)', 1, 5), evidencia: str('Opcional: en qué se basa (certificación, proyectos, incidencias…)'), notas: str('Opcional') }, ['accion', 'nombre']) }, solo_ver: soloVer }, ['persona', 'cambios']) },
  { name: 'sugerencias_habilidades', description: 'Las habilidades que sugiere el historial de Gestión de una persona (las categorías que más resuelve y aún no tiene en su ficha), con su nivel propuesto. No escribe nada: para guardarlas, fijar_habilidades_persona.',
    inputSchema: obj({ persona }, ['persona']) },
  { name: 'fijar_nivel_persona', description: `Cambia el nivel de una persona: N1, N2, N3, junior, mid, senior o lead (vacío para quitarlo). ${SI}`,
    inputSchema: obj({ persona, nivel: { type: 'string', enum: ['N1', 'N2', 'N3', 'junior', 'mid', 'senior', 'lead', ''] }, solo_ver: soloVer }, ['persona', 'nivel']) },
  { name: 'fijar_disponibilidad', description: `Cambia la disponibilidad de una persona: días que trabaja (1 lunes … 7 domingo), horario (HH:MM) y ausencias (AAAA-MM-DD). Lo que no pases queda como está; las ausencias que pases sustituyen a las de antes. ${SI}`,
    inputSchema: obj({ persona, dias: { type: 'array', items: int('Día', 1, 7) }, desde: str('HH:MM o vacío'), hasta: str('HH:MM o vacío'),
      ausencias: { type: 'array', maxItems: 60, items: obj({ desde: str('AAAA-MM-DD'), hasta: str('AAAA-MM-DD (opcional)'), motivo: str('Opcional, corto') }, ['desde']) }, solo_ver: soloVer }, ['persona']) },
  // Agentes
  { name: 'listar_agentes', description: 'Los agentes de IA del equipo con cuántas competencias y guías de Cerebro tienen. Solo lectura.', inputSchema: obj({}) },
  { name: 'ver_habilidades_agente', description: 'Las competencias de un agente (nivel 1–5, declaradas o aprendidas, con sus usos y aciertos) y sus guías de Cerebro (bajo demanda o siempre). Solo lectura.',
    inputSchema: obj({ agente: str('Id del agente (de listar_agentes)') }, ['agente']) },
  { name: 'asignar_habilidad_agente', description: `Da a un agente una competencia (tipo «competencia», con nivel 1–5) o una guía de Cerebro (tipo «guia», con su id y modo demanda o siempre; se aplica al momento). ${SI}`,
    inputSchema: obj({ agente: str('Id del agente'), tipo: { type: 'string', enum: ['competencia', 'guia'], description: 'Por defecto competencia' }, habilidad: str('El nombre de la competencia o el id de la guía'), nivel: int('Solo competencias: 1 a 5', 1, 5), modo: { type: 'string', enum: ['demanda', 'siempre'], description: 'Solo guías' }, solo_ver: soloVer }, ['agente', 'habilidad']) },
  { name: 'quitar_habilidad_agente', description: `Quita a un agente una competencia o una guía de Cerebro. ${SI}`,
    inputSchema: obj({ agente: str('Id del agente'), tipo: { type: 'string', enum: ['competencia', 'guia'] }, habilidad: str('El nombre de la competencia o el id de la guía'), solo_ver: soloVer }, ['agente', 'habilidad']) },
  { name: 'crear_habilidad', description: `Crea una guía de Cerebro (Markdown, máximo 20.000 caracteres). No la usa ningún agente hasta asignarla con asignar_habilidad_agente (tipo guia). ${SI}`,
    inputSchema: obj({ titulo: str('Título corto'), cuando_usarla: str('Cuándo debe seguirla el agente'), contenido: str('La guía, en Markdown'), nota: str('Opcional'), solo_ver: soloVer }, ['titulo', 'contenido']) },
  { name: 'editar_habilidad', description: 'Guarda un BORRADOR de una guía de Cerebro (solo los campos que pases). No cambia nada de lo que usan los agentes hasta activarlo. Devuelve el diff con lo activo y el id del borrador.',
    inputSchema: obj({ id: str('Id de la guía'), titulo: str('Opcional'), cuando_usarla: str('Opcional'), contenido: str('Opcional: el contenido completo nuevo'), nota: str('Por qué se cambia') }, ['id', 'nota']) },
  { name: 'activar_version', description: 'Activa el borrador (o una versión de la historia) de una guía de Cerebro: pasa a usarse al momento. ANTES de llamar, enseña a la persona el diff de editar_habilidad y espera su «sí» explícito. Queda auditado y se deshace desde Administración › Cerebro.',
    inputSchema: obj({ id: str('Id de la guía'), version_id: str('Id del borrador o de la versión'), nota: str('Opcional') }, ['id', 'version_id']) },
  // Análisis
  { name: 'matriz_habilidades', description: 'Personas × habilidades y agentes × habilidades, con su nivel de 1 a 5. Con tema, solo ese tema (con sinónimos: M365 y Exchange, Veeam y backup…). Solo lectura.',
    inputSchema: obj({ tema: str('Opcional: un tema') }) },
  { name: 'huecos_habilidades', description: 'Los temas que pide el trabajo (categorías que resuelve el equipo en Gestión y lo que pases en «demanda», p. ej. la tecnología de los clientes) y que cubren pocas personas con nivel 3 o más; los de más riesgo primero. Solo lectura.',
    inputSchema: obj({ demanda, minimo: int('Personas mínimas para no ser hueco (por defecto 2)', 1, 20), limite: int('Cuántos devolver (por defecto 15)', 1, 50) }) },
  { name: 'cobertura_cliente', description: 'Quién puede atender a un cliente: quien lo tiene en su ficha o lo ha llevado en Gestión, con su carga y si está hoy; con «tecnologias» (p. ej. de la CMDB), su nivel en cada una y las que nadie lleva. Solo lectura.',
    inputSchema: obj({ cliente: str('El nombre del cliente como en Gestión'), tecnologias: { type: 'array', maxItems: 30, items: { type: 'string' }, description: 'Opcional' } }, ['cliente']) },
  { name: 'recomendar_formacion', description: 'Quién debería aprender qué: para cada hueco, la persona que ya empezó o lo toca en Gestión y tiene menos carga. Son propuestas. Solo lectura.',
    inputSchema: obj({ demanda, limite: int('Cuántas (por defecto 10)', 1, 30) }) },
  { name: 'quien_puede', description: 'La mejor persona (y agente) para un tema, con la nota de Equipo humano (habilidades, nivel, cliente, carga y disponibilidad), sus motivos y su carga. Solo lectura.',
    inputSchema: obj({ tema: str('El tema o la incidencia en una frase'), cliente: str('Opcional'), nivel: str('Opcional: Nivel 1, 2 o 3 de la incidencia') }, ['tema']) },
];

/* ---------------------------------------------------------------- llamadas */

const bySv = (a) => ({ soloVer: a.solo_ver === true });

function callTool(db, name, a, who) {
  switch (name) {
    case 'listar_personas': return M.listarPersonas(db, { todas: a.todas === true });
    case 'ver_persona': return M.verPersona(db, a.persona);
    case 'ver_habilidades_persona': return M.verHabilidadesPersona(db, a.persona);
    case 'fijar_habilidades_persona': return M.fijarHabilidadesPersona(db, a.persona, a.cambios, who, bySv(a));
    case 'sugerencias_habilidades': return M.sugerenciasHabilidades(db, a.persona);
    case 'fijar_nivel_persona': return M.fijarNivelPersona(db, a.persona, a.nivel, who, bySv(a));
    case 'fijar_disponibilidad': return M.fijarDisponibilidad(db, a.persona, { dias: a.dias, desde: a.desde, hasta: a.hasta, ausencias: a.ausencias }, who, bySv(a));
    case 'listar_agentes': return M.listarAgentes(db);
    case 'ver_habilidades_agente': return M.verHabilidadesAgente(db, a.agente);
    case 'asignar_habilidad_agente': return M.asignarHabilidadAgente(db, a, who, bySv(a));
    case 'quitar_habilidad_agente': return M.quitarHabilidadAgente(db, a, who, bySv(a));
    case 'crear_habilidad': return M.crearGuia(db, a, who, bySv(a));
    case 'editar_habilidad': return M.editarGuia(db, a, who);
    case 'activar_version': return M.activarGuia(db, a, who);
    case 'matriz_habilidades': return M.matrizHabilidades(db, { tema: a.tema ?? '' });
    case 'huecos_habilidades': return M.huecosHabilidades(db, { demanda: a.demanda ?? [], minimo: a.minimo, limite: a.limite });
    case 'cobertura_cliente': return M.coberturaCliente(db, { cliente: a.cliente, tecnologias: a.tecnologias ?? [] });
    case 'recomendar_formacion': return M.recomendarFormacion(db, { demanda: a.demanda ?? [], limite: a.limite });
    case 'quien_puede': return M.quienPuede(db, { tema: a.tema, cliente: a.cliente ?? '', nivel: a.nivel ?? '' });
    default: { const e = new Error(`Herramienta desconocida: ${name}`); e.rpc = -32602; throw e; }
  }
}

/** Comprueba los tipos básicos de los argumentos con el esquema de la herramienta (lo que falte o sobre, error claro). */
export function checkArgs(tool, args) {
  const s = tool.inputSchema;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Los argumentos van en un objeto';
  for (const k of s.required ?? []) if (args[k] === undefined || args[k] === null) return `Falta «${k}»`;
  for (const [k, v] of Object.entries(args)) {
    const p = s.properties[k];
    if (!p) return `«${k}» no es un argumento de ${tool.name}`;
    const t = Array.isArray(p.type) ? p.type : [p.type];
    const ok = t.some((x) => (x === 'integer' ? Number.isInteger(v) : x === 'array' ? Array.isArray(v) : x === 'object' ? v && typeof v === 'object' && !Array.isArray(v) : x === 'null' ? v === null : typeof v === x));
    if (!ok) return `«${k}» tiene que ser ${t.join(' o ')}`;
    if (p.enum && !p.enum.includes(v)) return `«${k}» es uno de: ${p.enum.filter(Boolean).join(', ')}`;
    if (typeof v === 'string' && v.length > 20_000) return `«${k}» es demasiado largo`;
  }
  return null;
}

/* ---------------------------------------------------------------- HTTP */

const hits = new Map(); // huella del código → marcas de tiempo del último minuto
/** ¿Se ha pasado del tope? (ventana de un minuto por código). */
export function overLimit(key, now = Date.now(), max = RATE_PER_MIN) {
  const list = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now);
  hits.set(key, list);
  if (hits.size > 1000) for (const k of [...hits.keys()].slice(0, 500)) hits.delete(k);
  return false;
}
export const resetLimits = () => hits.clear();

/** Atiende /mcp/habilidades. Devuelve true si era suya la petición. */
export async function handleHabilidadesMcp(db, req, res, url) {
  if (url.pathname !== HABILIDADES_PATH) return false;
  const unauthorized = (msg) => writeJson(res, 401, rpcError(null, -32001, msg), { 'www-authenticate': 'Bearer realm="teamit-habilidades"' });
  if (!isLoopback(req.socket.remoteAddress)) { writeJson(res, 403, rpcError(null, -32003, 'Solo desde este equipo')); return true; }
  if (!originAllowed(req.headers.origin)) { writeJson(res, 403, rpcError(null, -32003, 'Origen no permitido')); return true; }
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
  if (!m) { unauthorized('Falta el código de «Teamit · Habilidades». Conéctalo desde Teamit › Administración › Cerebro › Conectar con Claude › «Conectar con Claude Desktop».'); return true; }
  const admin = checkGroupToken(db, 'habilidades', m[1]);
  if (!admin) { unauthorized('Código no válido o revocado (o quien lo creó ya no es administrador)'); return true; }
  if (overLimit(tokenKey(m[1]))) { writeJson(res, 429, rpcError(null, -32005, `Demasiadas peticiones: como mucho ${RATE_PER_MIN} por minuto`), { 'retry-after': '60' }); return true; }
  if (req.method !== 'POST') { writeJson(res, 405, rpcError(null, -32000, 'Usa POST (este servidor no abre flujos SSE)'), { allow: 'POST' }); return true; }
  let msg;
  try { msg = JSON.parse(await readBody(req)); } catch (err) { writeJson(res, err.http ?? 400, rpcError(null, -32700, err.http ? err.message : 'JSON no válido')); return true; }
  const who = M.whoOf(admin);
  const one = (r) => handleRpc(db, r, who);
  const out = Array.isArray(msg) ? (await Promise.all(msg.slice(0, 20).map(one))).filter(Boolean) : await one(msg);
  if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); res.end(); return true; }
  writeJson(res, 200, out);
  return true;
}

async function handleRpc(db, r, who) {
  if (!r || r.jsonrpc !== '2.0' || typeof r.method !== 'string') return rpcError(r?.id, -32600, 'Petición no válida');
  if (r.id === undefined || r.id === null) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
  switch (r.method) {
    case 'initialize': {
      const want = r.params?.protocolVersion;
      return ok({
        protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'teamit-habilidades', title: 'Teamit · Habilidades', version: VERSION },
        instructions: 'Habilidades de las personas del equipo (Equipo humano de Teamit) y de los agentes de IA. Lee con listar_*/ver_* y analiza con matriz_habilidades, huecos_habilidades, cobertura_cliente, recomendar_formacion y quien_puede. Para escribir (fijar_*, asignar_*, quitar_*, crear_habilidad): primero con solo_ver: true, enseña el diff a la persona, espera su «sí» y solo entonces repite sin solo_ver. editar_habilidad solo guarda un borrador; activar_version lo pone en uso (también con el «sí»). Nunca pongas datos confidenciales de un cliente en las habilidades ni mezcles clientes.',
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: HABILIDADES_TOOLS });
    case 'tools/call': {
      const name = r.params?.name;
      const args = r.params?.arguments ?? {};
      const tool = HABILIDADES_TOOLS.find((t) => t.name === name);
      if (!tool) return rpcError(r.id, -32602, `Herramienta desconocida: ${name}`);
      const bad = checkArgs(tool, args);
      if (bad) return ok({ content: [{ type: 'text', text: bad }], isError: true });
      try {
        const result = callTool(db, name, args, who);
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }], structuredContent: Array.isArray(result) ? { items: result } : result, isError: false });
      } catch (err) {
        return ok({ content: [{ type: 'text', text: String(err.message ?? err) }], isError: true });
      }
    }
    default: return rpcError(r.id, -32601, `Método no soportado: ${r.method}`);
  }
}
