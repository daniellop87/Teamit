// Servidor MCP de «Cerebro» (Streamable HTTP, respuestas JSON) en /mcp/cerebro: deja a Claude (Claude Code o Claude
// Desktop, en este mismo equipo) leer y mejorar los prompts, las instrucciones de los agentes y las habilidades.
//
// Seguridad:
//  - Solo desde este equipo (127.0.0.1 / ::1) y sin Origin de otra web.
//  - Código propio (Authorization: Bearer …) creado por un administrador en la pantalla; se guarda solo su huella y deja de
//    valer si su dueño deja de ser administrador. El código nunca se escribe en ningún registro.
//  - Las mismas reglas que la pantalla: validación, bloques bloqueados, versiones y auditoría (autor «Claude (MCP)»), así
//    que cualquier cambio se puede deshacer desde Cerebro.
import { appVersion, isLoopback } from './appmode.js';
import { PROMPTS, diffText, promptEntry } from './prompts.js';
import { MCP_AUTHOR, listPrompts, promptDetail, renderPrompt, restorePrompt, savePrompt, versionsOf } from './prompt_store.js';
import {
  attachSkill, createSkillDoc, detachSkill, listSkillDocs, skillDetail, updateSkillDoc,
} from './skill_docs.js';
import { agentDetail, checkMcpToken, listAgents, saveAgentInstructions } from './cerebro.js';

const VERSION = appVersion();

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 512 * 1024;

const LIVE = 'El cambio se aplica AL MOMENTO a todo Teamit. Antes de llamar, enseña a la persona el texto nuevo (o el diff) y espera su «sí». Queda versionado y se puede deshacer desde Administración > Cerebro.';

const str = (description) => ({ type: 'string', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const CEREBRO_TOOLS = [
  { name: 'listar_prompts', description: 'Lista los bloques de instrucciones que Teamit manda al modelo, por área, con si están cambiados o bloqueados. Solo lectura.',
    inputSchema: obj({ area: str('Opcional: filtra por área (Vigilancias, IT Manager, Agentes de tickets, Paneles, Recordatorios, Mi tiempo, Aprendizaje, Otros).'), buscar: str('Opcional: texto a buscar en el id, el título o la descripción.') }) },
  { name: 'ver_prompt', description: 'Un bloque completo: para qué sirve, variables {{…}}, texto activo, texto de fábrica, si está bloqueado (y por qué) y su historia. Solo lectura.',
    inputSchema: obj({ id: str('Id del bloque, p. ej. watch.review.rules') }, ['id']) },
  { name: 'editar_prompt', description: `Guarda un texto nuevo para un bloque editable (no para los bloqueados). Debe llevar todas sus variables {{…}} y ninguna otra; máximo 30.000 caracteres. ${LIVE}`,
    inputSchema: obj({ id: str('Id del bloque'), texto: str('El texto completo nuevo'), nota: str('Por qué se cambia (queda en la historia)') }, ['id', 'texto', 'nota']) },
  { name: 'restaurar_prompt', description: `Vuelve al valor de fábrica de un bloque o, con version_id, a una versión de su historia. ${LIVE}`,
    inputSchema: obj({ id: str('Id del bloque'), version_id: str('Opcional: id de la versión (de ver_prompt o ver_historial)') }, ['id']) },
  { name: 'probar_prompt', description: 'Enseña cómo quedaría un bloque (el activo o el texto que pases) con variables de ejemplo, y si se podría guardar. No llama a ningún modelo ni guarda nada.',
    inputSchema: obj({ id: str('Id del bloque'), texto: str('Opcional: texto a probar en lugar del activo'), variables: { type: 'object', description: 'Opcional: valores de ejemplo para las variables', additionalProperties: { type: 'string' } } }, ['id']) },
  { name: 'listar_agentes', description: 'Lista los agentes del equipo con si sus instrucciones se pueden editar aquí y cuántas habilidades tienen. Solo lectura.', inputSchema: obj({}) },
  { name: 'ver_agente', description: 'Las instrucciones de un agente (el preámbulo común, bloqueado, y su parte propia, editable), las de fábrica, su historia y sus habilidades. Solo lectura.',
    inputSchema: obj({ id: str('Id del agente, p. ej. it-manager') }, ['id']) },
  { name: 'editar_instrucciones_agente', description: `Guarda la parte propia de las instrucciones de un agente (sin el preámbulo común, que va siempre delante; sin variables). ${LIVE}`,
    inputSchema: obj({ id: str('Id del agente'), texto: str('Las instrucciones nuevas completas (solo su parte propia)'), nota: str('Por qué se cambia') }, ['id', 'texto', 'nota']) },
  { name: 'listar_habilidades', description: 'Lista las habilidades (guías en Markdown que se añaden a las instrucciones de los agentes que las tienen asignadas). Solo lectura.', inputSchema: obj({}) },
  { name: 'ver_habilidad', description: 'Una habilidad completa (título, cuándo usarla, contenido), sus agentes y su historia. Solo lectura.',
    inputSchema: obj({ id: str('Id de la habilidad') }, ['id']) },
  { name: 'crear_habilidad', description: `Crea una habilidad (contenido en Markdown, máximo 8.000 caracteres). No se asigna a nadie hasta usar asignar_habilidad. Antes de crearla, enseña el texto y espera el «sí».`,
    inputSchema: obj({ titulo: str('Título corto'), cuando_usarla: str('En qué situaciones debe seguirla el agente'), contenido: str('La guía, en Markdown'), nota: str('Opcional: nota para la historia') }, ['titulo', 'contenido']) },
  { name: 'editar_habilidad', description: `Cambia una habilidad (solo los campos que pases). Si está asignada, ${LIVE}`,
    inputSchema: obj({ id: str('Id de la habilidad'), titulo: str('Opcional'), cuando_usarla: str('Opcional'), contenido: str('Opcional: el contenido completo nuevo'), nota: str('Por qué se cambia') }, ['id', 'nota']) },
  { name: 'asignar_habilidad', description: `Asigna una habilidad a un agente (como mucho 5 por agente): desde ese momento va en sus instrucciones. ${LIVE}`,
    inputSchema: obj({ agente: str('Id del agente'), habilidad: str('Id de la habilidad') }, ['agente', 'habilidad']) },
  { name: 'quitar_habilidad', description: `Quita una habilidad a un agente. ${LIVE}`,
    inputSchema: obj({ agente: str('Id del agente'), habilidad: str('Id de la habilidad') }, ['agente', 'habilidad']) },
  { name: 'ver_historial', description: 'La historia de versiones de un bloque (id), de las instrucciones de un agente (agent.<id>.instructions) o de una habilidad (skill.<id>), o los últimos cambios de todo si no pasas id. Solo lectura.',
    inputSchema: obj({ id: str('Opcional: id del bloque, agent.<id>.instructions o skill.<id>') }) },
];

const clip = (s, n) => (String(s ?? '').length > n ? `${String(s).slice(0, n)}…` : String(s ?? ''));

function callTool(db, name, a, who) {
  switch (name) {
    case 'listar_prompts': {
      const q = String(a.buscar ?? '').toLowerCase();
      return listPrompts(db)
        .filter((p) => (!a.area || p.area === a.area) && (!q || `${p.id} ${p.title} ${p.description}`.toLowerCase().includes(q)))
        .map((p) => ({ id: p.id, area: p.area, titulo: p.title, para_que: p.description, variables: p.vars, bloqueado: p.locked, cambiado: p.customized, caracteres: p.chars }));
    }
    case 'ver_prompt': {
      const d = promptDetail(db, a.id);
      return {
        id: d.id, area: d.area, titulo: d.title, para_que: d.description, variables: d.vars, bloqueado: d.locked, motivo_bloqueo: d.lock_reason,
        cambiado: d.customized, texto_activo: d.active, ...(d.customized ? { texto_de_fabrica: d.default } : {}),
        historia: d.history.slice(0, 20).map((v) => ({ version_id: v.id, fecha: new Date(v.created_at).toISOString(), autor: v.author, nota: v.note, activa: v.active })),
      };
    }
    case 'editar_prompt': {
      const before = promptDetail(db, a.id).active;
      const d = savePrompt(db, a.id, a.texto, who, { note: a.nota });
      return { guardado: true, id: d.id, diff: diffText(before, d.active), deshacer: `restaurar_prompt con id ${d.id} y version_id de la versión anterior, o desde Administración > Cerebro` };
    }
    case 'restaurar_prompt': {
      const before = promptDetail(db, a.id).active;
      const d = restorePrompt(db, a.id, who, { versionId: a.version_id ?? null });
      return { restaurado: true, id: d.id, diff: diffText(before, d.active) };
    }
    case 'probar_prompt': {
      const r = renderPrompt(db, a.id, { text: a.texto ?? null, vars: a.variables ?? {} });
      return { texto: r.rendered, variables_de_ejemplo: r.vars, problemas: r.problems, caracteres: r.chars };
    }
    case 'listar_agentes':
      return listAgents(db).map((x) => ({ id: x.id, nombre: x.name, puesto: x.title, editable: x.editable, motivo: x.not_editable_reason, cambiado: x.customized, habilidades: x.skills }));
    case 'ver_agente': {
      const d = agentDetail(db, a.id);
      return {
        id: d.id, nombre: d.name, puesto: d.title, editable: d.editable, motivo: d.not_editable_reason,
        preambulo_bloqueado: d.preamble, motivo_bloqueo_preambulo: d.preamble_lock_reason,
        instrucciones: d.instructions, ...(d.customized ? { de_fabrica: d.default } : {}),
        habilidades: d.skills.map((s) => ({ id: s.id, titulo: s.title })),
        historia: d.history.slice(0, 20).map((v) => ({ version_id: v.id, fecha: new Date(v.created_at).toISOString(), autor: v.author, nota: v.note, activa: v.active })),
      };
    }
    case 'editar_instrucciones_agente': {
      const before = agentDetail(db, a.id).instructions;
      const d = saveAgentInstructions(db, a.id, a.texto, who, { note: a.nota });
      return { guardado: true, id: d.id, diff: diffText(before, d.instructions) };
    }
    case 'listar_habilidades':
      return listSkillDocs(db).map((s) => ({ id: s.id, titulo: s.title, cuando_usarla: s.when_to_use, caracteres: s.chars, agentes: s.agents.map((x) => x.id) }));
    case 'ver_habilidad': {
      const s = skillDetail(db, a.id);
      return { id: s.id, titulo: s.title, cuando_usarla: s.when_to_use, contenido: s.body, agentes: s.agents.map((x) => x.id),
        historia: s.history.slice(0, 20).map((v) => ({ version_id: v.id, fecha: new Date(v.created_at).toISOString(), autor: v.author, nota: v.note })) };
    }
    case 'crear_habilidad': {
      const s = createSkillDoc(db, { title: a.titulo, when_to_use: a.cuando_usarla ?? '', body: a.contenido, note: a.nota ?? 'Creada por Claude (MCP)' }, who);
      return { creada: true, id: s.id, titulo: s.title };
    }
    case 'editar_habilidad': {
      const before = skillDetail(db, a.id);
      const input = { note: a.nota };
      if (a.titulo != null) input.title = a.titulo;
      if (a.cuando_usarla != null) input.when_to_use = a.cuando_usarla;
      if (a.contenido != null) input.body = a.contenido;
      const s = updateSkillDoc(db, a.id, input, who);
      return { guardado: true, id: s.id, diff: diffText(`${before.title}\n${before.when_to_use}\n\n${before.body}`, `${s.title}\n${s.when_to_use}\n\n${s.body}`) };
    }
    case 'asignar_habilidad':
      return { asignada: true, habilidades_del_agente: attachSkill(db, a.agente, a.habilidad, who).map((s) => ({ id: s.id, titulo: s.title })) };
    case 'quitar_habilidad':
      return { quitada: true, habilidades_del_agente: detachSkill(db, a.agente, a.habilidad, who).map((s) => ({ id: s.id, titulo: s.title })) };
    case 'ver_historial': {
      if (a.id) {
        if (PROMPTS.has(a.id)) promptEntry(a.id);
        return versionsOf(db, String(a.id), 50).map((v) => ({ version_id: v.id, fecha: new Date(v.created_at).toISOString(), autor: v.author, nota: v.note, activa: v.active, texto: clip(v.text, 4000) }));
      }
      return db.prepare('SELECT id, prompt_id, note, author, created_at FROM prompt_versions ORDER BY created_at DESC LIMIT 50').all()
        .map((v) => ({ version_id: v.id, de: v.prompt_id, fecha: new Date(v.created_at).toISOString(), autor: v.author, nota: v.note }));
    }
    default: {
      const e = new Error(`Herramienta desconocida: ${name}`);
      e.rpc = -32602;
      throw e;
    }
  }
}

function writeJson(res, status, body, headers = {}) {
  const data = body == null ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(data);
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Cuerpo demasiado grande'), { http: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function originAllowed(origin) {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || isLoopback(host);
  } catch { return false; }
}

/** Atiende /mcp/cerebro. Devuelve true si era suya la petición. */
export async function handleCerebroMcp(db, req, res, url) {
  if (url.pathname !== '/mcp/cerebro') return false;
  const unauthorized = (msg) => writeJson(res, 401, rpcError(null, -32001, msg), { 'www-authenticate': 'Bearer realm="teamit-cerebro"' });
  if (!isLoopback(req.socket.remoteAddress)) { writeJson(res, 403, rpcError(null, -32003, 'Solo desde este equipo')); return true; }
  if (!originAllowed(req.headers.origin)) { writeJson(res, 403, rpcError(null, -32003, 'Origen no permitido')); return true; }
  const auth = String(req.headers.authorization ?? '');
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m) { unauthorized('Falta el código de Cerebro (Authorization: Bearer …). Créalo en Teamit > Administración > Cerebro > Conectar con Claude.'); return true; }
  const admin = checkMcpToken(db, m[1]);
  if (!admin) { unauthorized('Código de Cerebro no válido o revocado'); return true; }
  if (req.method !== 'POST') { writeJson(res, 405, rpcError(null, -32000, 'Usa POST (este servidor no abre flujos SSE)'), { allow: 'POST' }); return true; }

  let msg;
  try {
    msg = JSON.parse(await readBody(req));
  } catch (err) {
    writeJson(res, err.http ?? 400, rpcError(null, -32700, err.http ? err.message : 'JSON no válido'));
    return true;
  }
  const who = { author: MCP_AUTHOR, user: admin.username, via: 'mcp' };
  const one = (r) => handleRpc(db, r, who);
  if (Array.isArray(msg)) {
    const out = msg.map(one).filter(Boolean);
    if (!out.length) { res.writeHead(202); res.end(); return true; }
    writeJson(res, 200, out);
    return true;
  }
  const out = one(msg);
  if (!out) { res.writeHead(202); res.end(); return true; }
  writeJson(res, 200, out);
  return true;
}

function handleRpc(db, r, who) {
  if (!r || r.jsonrpc !== '2.0' || typeof r.method !== 'string') return rpcError(r?.id, -32600, 'Petición no válida');
  const isNotification = r.id === undefined || r.id === null;
  if (isNotification) return null; // notifications/initialized y compañía: no llevan respuesta
  const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
  switch (r.method) {
    case 'initialize': {
      const want = r.params?.protocolVersion;
      return ok({
        protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'teamit-cerebro', title: 'Teamit · Cerebro', version: VERSION },
        instructions: 'Cerebro de Teamit: los textos que reciben sus agentes de IA. Lee con listar_*/ver_*/probar_prompt. Cualquier cambio (editar_*, restaurar_*, crear_*, asignar_*, quitar_*) se aplica al momento: enseña siempre el diff y espera el «sí» de la persona antes de llamar. Los bloques bloqueados son barreras de seguridad y formatos que valida el servidor: no se pueden cambiar.',
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: CEREBRO_TOOLS });
    case 'tools/call': {
      const name = r.params?.name;
      const args = r.params?.arguments ?? {};
      if (!CEREBRO_TOOLS.some((t) => t.name === name)) return rpcError(r.id, -32602, `Herramienta desconocida: ${name}`);
      try {
        const result = callTool(db, name, args, who);
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }], structuredContent: Array.isArray(result) ? { items: result } : result, isError: false });
      } catch (err) {
        // Errores de uso (bloqueado, variables, no existe…): se devuelven a Claude como resultado con isError, como pide MCP.
        return ok({ content: [{ type: 'text', text: err.message }], isError: true });
      }
    }
    default: return rpcError(r.id, -32601, `Método no soportado: ${r.method}`);
  }
}
