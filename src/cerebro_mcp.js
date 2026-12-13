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
import { activateVersion, saveDraft } from './cerebro_drafts.js';
import { saveSettings, settingsDetail } from './agent_settings.js';
import { listCases, versionMetrics } from './cerebro_evals.js';
import { agentMap, fullPrompt } from './cerebro_map.js';
import { mapExtras } from './api_cerebro.js';
import { V, catalogSummary } from './vista.js';
import { providerDefs } from './vista_providers.js';

const VERSION = appVersion();

export const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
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
  { name: 'crear_habilidad', description: `Crea una habilidad (contenido en Markdown, máximo 20.000 caracteres). No se asigna a nadie hasta usar asignar_habilidad. Antes de crearla, enseña el texto y espera el «sí».`,
    inputSchema: obj({ titulo: str('Título corto'), cuando_usarla: str('En qué situaciones debe seguirla el agente'), contenido: str('La guía, en Markdown'), nota: str('Opcional: nota para la historia') }, ['titulo', 'contenido']) },
  { name: 'editar_habilidad', description: `Cambia una habilidad (solo los campos que pases). Si está asignada, ${LIVE}`,
    inputSchema: obj({ id: str('Id de la habilidad'), titulo: str('Opcional'), cuando_usarla: str('Opcional'), contenido: str('Opcional: el contenido completo nuevo'), nota: str('Por qué se cambia') }, ['id', 'nota']) },
  { name: 'asignar_habilidad', description: `Asigna una habilidad a un agente (como mucho 30 por agente). «demanda» (lo normal): en sus instrucciones va solo una línea con el nombre y cuándo usarla, y el agente la lee entera con leer_habilidad cuando le hace falta; «siempre»: va completa. ${LIVE}`,
    inputSchema: obj({ agente: str('Id del agente'), habilidad: str('Id de la habilidad'), modo: { type: 'string', enum: ['demanda', 'siempre'], description: 'Opcional: demanda (por defecto) o siempre' } }, ['agente', 'habilidad']) },
  { name: 'quitar_habilidad', description: `Quita una habilidad a un agente. ${LIVE}`,
    inputSchema: obj({ agente: str('Id del agente'), habilidad: str('Id de la habilidad') }, ['agente', 'habilidad']) },
  { name: 'ver_mapa_agente', description: 'Qué le afecta a un agente (o a cualquier cosa que use un modelo: chat, vigilancias, paneles, recordatorios…): los bloques que recibe (editables o bloqueados), sus instrucciones, sus habilidades (bajo demanda o siempre, con cuántas veces las ha leído), sus herramientas, sus ajustes y qué flujos lo usan. Sin id, la lista de entradas del mapa. Solo lectura.',
    inputSchema: obj({ id: str('Opcional: id de la entrada del mapa (p. ej. agente:it-manager, chat, vigilancias)') }) },
  { name: 'ver_prompt_completo', description: 'El encargo completo que recibe una entrada del mapa, montado con datos de ejemplo, con los tramos de cada bloque señalados. Solo lectura; no llama a ningún modelo.',
    inputSchema: obj({ id: str('Id de la entrada del mapa (de ver_mapa_agente)') }, ['id']) },
  { name: 'guardar_borrador', description: 'Guarda un BORRADOR de un bloque, de las instrucciones de un agente o de una habilidad. No cambia nada de lo que usa Teamit hasta que se active (activar_version). Devuelve el diff con lo activo.',
    inputSchema: obj({ tipo: { type: 'string', enum: ['prompt', 'agent', 'skill'], description: 'prompt (bloque), agent (instrucciones de un agente) o skill (habilidad)' }, id: str('Id del bloque, del agente o de la habilidad'),
      texto: str('El texto completo (para una habilidad, un JSON {"title","when_to_use","body"} o solo el contenido)'), nota: str('Por qué se cambia') }, ['tipo', 'id', 'texto', 'nota']) },
  { name: 'activar_version', description: `Activa una versión (el borrador o una de la historia) de un bloque, de las instrucciones de un agente o de una habilidad: pasa a usarse al momento en todo Teamit. ANTES de llamar, enseña a la persona el diff con lo activo (guardar_borrador lo devuelve) y, si hay, las métricas o el ensayo, y espera su «sí» explícito. Queda auditado y se puede deshacer desde Administración > Cerebro.`,
    inputSchema: obj({ tipo: { type: 'string', enum: ['prompt', 'agent', 'skill'] }, id: str('Id del bloque, del agente o de la habilidad'), version_id: str('Id de la versión (la del borrador o una de ver_historial)'), nota: str('Opcional: nota') }, ['tipo', 'id', 'version_id']) },
  { name: 'editar_ajustes_agente', description: `Cambia los ajustes de un agente (id de un agente de tickets, «chat» o «vigilancias»): modelo (default, haiku, sonnet, opus), esfuerzo (default, low, medium, high; solo sonnet y opus), herramientas permitidas (lista de «conector:herramienta»; solo restringe, los cambios siguen necesitando aprobación; null = todas) y tope en USD por tarea (dentro del tope global). Los campos que no pases quedan como están. ANTES de llamar, enseña a la persona qué cambia (antes y después) y espera su «sí» explícito. ${LIVE}`,
    inputSchema: obj({ id: str('Id del agente, «chat» o «vigilancias»'), modelo: { type: 'string', enum: ['default', 'haiku', 'sonnet', 'opus'] }, esfuerzo: { type: 'string', enum: ['default', 'low', 'medium', 'high'] },
      herramientas: { type: ['array', 'null'], items: { type: 'string' }, description: 'Lista de «conector:herramienta» o null para todas' }, tope_usd: { type: ['number', 'null'], description: 'Tope por tarea en USD o null para el global' }, nota: str('Por qué se cambia') }, ['id', 'nota']) },
  { name: 'listar_casos', description: 'Los casos de prueba guardados (y los que Teamit propone a partir de avisos aceptados, descartados o deshechos), con los bloques que los formaron. Los ensayos se lanzan desde la pantalla (cuestan dinero). Solo lectura.',
    inputSchema: obj({ estado: { type: 'string', enum: ['active', 'suggested'], description: 'Opcional' } }) },
  { name: 'ver_metricas', description: 'Qué pasó con cada versión de un bloque, de las instrucciones de un agente, de una habilidad o de unos ajustes: avisos creados, aceptados, descartados, pospuestos, resueltos solos, retirados por la IA y deshechos, y resultados de tickets; cada cifra con su N y sus fechas, y el antes y después del último cambio. Solo lectura.',
    inputSchema: obj({ tipo: { type: 'string', enum: ['prompt', 'agent', 'skill', 'settings'] }, id: str('Id del bloque, agente, habilidad o destino de ajustes') }, ['tipo', 'id']) },
  { name: 'ver_historial', description: 'La historia de versiones de un bloque (id), de las instrucciones de un agente (agent.<id>.instructions) o de una habilidad (skill.<id>), o los últimos cambios de todo si no pasas id. Solo lectura.',
    inputSchema: obj({ id: str('Opcional: id del bloque, agent.<id>.instructions o skill.<id>') }) },
  { name: 'ver_catalogo', description: 'El catálogo de piezas con el que la IA compone las vistas (pantallas en JSON): familias, piezas con sus props y un ejemplo, acciones (y cuáles piden confirmación), proveedores de datos, iconos e ilustraciones. Con tipo, el detalle de una pieza. Solo lectura.',
    inputSchema: obj({ tipo: str('Opcional: tipo de pieza (p. ej. chart.bar) para ver sus props y ejemplos'), familia: str('Opcional: solo las piezas de una familia (layout, text, data, chart, diagram, input, media)') }) },
];

const clip = (s, n) => (String(s ?? '').length > n ? `${String(s).slice(0, n)}…` : String(s ?? ''));

async function callTool(db, name, a, who) {
  switch (name) {
    case 'ver_mapa_agente': {
      const map = await agentMap(db, mapExtras(db));
      if (!a.id) return map.entries.map((e) => ({ id: e.id, nombre: e.name, grupo: e.group, bloques: e.blocks.length }));
      const e = map.entries.find((x) => x.id === a.id);
      if (!e) throw Object.assign(new Error('Esa entrada del mapa no existe'), { status: 404 });
      return {
        id: e.id, nombre: e.name, grupo: e.group, flujos: e.flows,
        bloques: e.blocks.map((b) => ({ id: b.id, titulo: b.title, bloqueado: b.locked, motivo_bloqueo: b.lock_reason || undefined, lo_usan: (map.used_by[b.id] ?? []).map((x) => x.id) })),
        instrucciones: e.instructions, habilidades: e.skills, herramientas: e.tools, ajustes: e.settings,
      };
    }
    case 'ver_prompt_completo': {
      const f = await fullPrompt(db, a.id);
      if (!f) throw Object.assign(new Error('Esa entrada del mapa no existe'), { status: 404 });
      return { id: f.id, instrucciones: clip(f.system, 30_000), encargo: clip(f.prompt, 60_000), tramos: f.prompt_segments.map((x) => ({ bloque: x.id, desde: x.start, hasta: x.end, bloqueado: x.locked })) };
    }
    case 'guardar_borrador': {
      const r = saveDraft(db, a.tipo, a.id, a.texto, who, { note: a.nota });
      return { borrador: r.draft?.id, activo: false, diff: r.diff, siguiente: 'Enséñale el diff a la persona. Para que se use, activar_version con este version_id (tras su «sí»).' };
    }
    case 'activar_version': {
      const r = activateVersion(db, a.tipo, a.id, a.version_id, who, { note: a.nota ?? '' });
      return { activada: r.activated, anterior: r.previous ?? 'de fábrica', diff: r.diff, deshacer: 'Administración > Cerebro > «Deshacer activación»' };
    }
    case 'editar_ajustes_agente': {
      const cur = settingsDetail(db, a.id).settings;
      const next = { ...cur };
      if (a.modelo !== undefined) next.model = a.modelo;
      if (a.esfuerzo !== undefined) next.effort = a.esfuerzo;
      if (a.herramientas !== undefined) next.tools = a.herramientas;
      if (a.tope_usd !== undefined) next.max_usd = a.tope_usd;
      const r = saveSettings(db, a.id, next, who, { note: a.nota });
      return { guardado: true, antes: cur, ahora: r.settings, diff: r.diff };
    }
    case 'listar_casos':
      return listCases(db, { status: a.estado ?? null }).map((c) => ({ id: c.id, tipo: c.kind, titulo: c.title, estado: c.status, agente: c.agent_id, bloques: c.blocks, herramientas_guardadas: c.tools, datos_completos: c.tools_complete, reconstruido: c.rebuilt, esperado: c.expected }));
    case 'ver_metricas':
      return versionMetrics(db, a.tipo, a.id);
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
      return { asignada: true, habilidades_del_agente: attachSkill(db, a.agente, a.habilidad, who, { mode: a.modo ?? 'demanda' }).map((s) => ({ id: s.id, titulo: s.title, modo: s.mode })) };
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
    case 'ver_catalogo': {
      if (a.tipo) {
        const c = V.COMPONENTS[String(a.tipo)];
        if (!c) throw new Error(`No existe la pieza ${a.tipo}`);
        return { tipo: c.type, familia: c.family, titulo: c.title, descripcion: c.desc, props: c.props, obligatorias: c.req || [], ejemplos: c.examples || [], datos: c.bind ? 'admite data: { provider, params }' : 'no' };
      }
      const comps = Object.values(V.COMPONENTS).filter((c) => !a.familia || c.family === a.familia).map((c) => ({ tipo: c.type, familia: c.family, titulo: c.title, descripcion: c.desc }));
      const acciones = Object.entries(V.ACTIONS).map(([id, d]) => ({ id, titulo: d.label, descripcion: d.desc, escribe: !!d.writes, confirmacion: d.confirm || null, permiso: d.permission }));
      const proveedores = Object.entries(providerDefs()).map(([id, d]) => ({ id, descripcion: d.desc, params: Object.keys(d.params), permiso: d.permission }));
      return { resumen: catalogSummary(), piezas: comps, acciones, proveedores, iconos: Object.keys(V.ICONS), ilustraciones: Object.keys(V.ILLUSTRATIONS) };
    }
    default: {
      const e = new Error(`Herramienta desconocida: ${name}`);
      e.rpc = -32602;
      throw e;
    }
  }
}

export function writeJson(res, status, body, headers = {}) {
  const data = body == null ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(data);
}

export const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export function readBody(req) {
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

export function originAllowed(origin) {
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
    const out = (await Promise.all(msg.map(one))).filter(Boolean);
    if (!out.length) { res.writeHead(202); res.end(); return true; }
    writeJson(res, 200, out);
    return true;
  }
  const out = await one(msg);
  if (!out) { res.writeHead(202); res.end(); return true; }
  writeJson(res, 200, out);
  return true;
}

async function handleRpc(db, r, who) {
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
        instructions: 'Cerebro de Teamit: los textos que reciben sus agentes de IA. Lee con listar_*/ver_*/probar_prompt (y ver_mapa_agente para saber qué le afecta a cada agente). Lo más seguro es guardar_borrador y que la persona lo ensaye y lo active en la pantalla. Cualquier cambio directo (editar_*, restaurar_*, crear_*, asignar_*, quitar_*, activar_version, editar_ajustes_agente) se aplica al momento: enseña siempre el diff y espera el «sí» de la persona antes de llamar. Los bloques bloqueados son barreras de seguridad y formatos que valida el servidor: no se pueden cambiar.',
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: CEREBRO_TOOLS });
    case 'tools/call': {
      const name = r.params?.name;
      const args = r.params?.arguments ?? {};
      if (!CEREBRO_TOOLS.some((t) => t.name === name)) return rpcError(r.id, -32602, `Herramienta desconocida: ${name}`);
      try {
        const result = await callTool(db, name, args, who);
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }], structuredContent: Array.isArray(result) ? { items: result } : result, isError: false });
      } catch (err) {
        // Errores de uso (bloqueado, variables, no existe…): se devuelven a Claude como resultado con isError, como pide MCP.
        return ok({ content: [{ type: 'text', text: err.message }], isError: true });
      }
    }
    default: return rpcError(r.id, -32601, `Método no soportado: ${r.method}`);
  }
}
