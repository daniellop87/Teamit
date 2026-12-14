// Ajustes de cada agente en «Cerebro»: modelo, esfuerzo, herramientas permitidas y tope en USD por tarea. Versionados y
// auditados como el resto (prompt_versions con prompt_id «settings.<destino>», el texto es el JSON de los ajustes).
//
// Destinos: cada agente de tickets (por su id), el chat del IT Manager («chat») y las revisiones de las vigilancias
// («vigilancias»). Todo empieza en «por defecto»: sin ajustes guardados, nada cambia respecto a hoy.
//  - Modelo: por defecto (lo de siempre: el enrutador, el modelo fijado en Equipo o el de la instalación) | haiku | sonnet | opus.
//  - Esfuerzo: por defecto | low | medium | high. Solo llega al modelo donde el runtime lo admite (sonnet y opus).
//  - Herramientas: null = todas las que le tocan hoy; una lista = SOLO esas (de las que ya le tocarían). La lista solo quita:
//    nunca añade una herramienta, nunca cambia su política y los cambios siguen necesitando aprobación como siempre.
//  - Tope por tarea: dentro de los topes globales de siempre (nunca por encima).
import { auditCerebro, recordVersion, versionById, versionsOf } from './prompt_store.js';
import { PromptError, diffText } from './prompts.js';
import { listMcp, mcpOf, toolsOf } from './mcp/registry.js';
import { TIERS, modelFor } from './router.js';

export const SETTING_MODELS = ['default', ...TIERS];
export const SETTING_EFFORTS = ['default', 'low', 'medium', 'high'];
export const DEFAULT_SETTINGS = Object.freeze({ model: 'default', effort: 'default', tools: null, max_usd: null });
export const SPECIAL_TARGETS = { chat: 'Chat del IT Manager', vigilancias: 'Vigilancias del IT Manager (revisiones)' };
const EFFORT_MODELS = new Set(['sonnet', 'opus']);

const pid = (target) => `settings.${target}`;

/** El tope global de siempre para cada destino (no se puede subir desde aquí). */
export function globalCap(target, env = process.env) {
  if (target === 'chat') return Number(env.TEAMIT_CHAT_CALL_MAX_USD ?? 3);
  if (target === 'vigilancias') return Number(env.TEAMIT_WATCH_CALL_MAX_USD ?? 1);
  return Number(env.TEAMIT_RUN_MAX_USD ?? 1);
}

function assertTarget(db, target) {
  const t = String(target ?? '');
  if (SPECIAL_TARGETS[t]) return { id: t, name: SPECIAL_TARGETS[t], special: true };
  const a = db.prepare("SELECT id, name FROM agents WHERE id = ? AND retired_at IS NULL AND kind != 'sub'").get(t);
  if (!a) throw new PromptError('Ese agente no existe', 404);
  return { id: a.id, name: a.name, special: false };
}

/** Las herramientas de conectores que puede usar hoy (sin «No usar»): para la lista de casillas. */
export function availableTools(db) {
  const out = [];
  for (const c of listMcp(db)) {
    if (!c.enabled) continue;
    for (const t of toolsOf(db, c.id)) {
      if (t.policy === 'off') continue;
      out.push({ key: `${c.id}:${t.name}`, connector_id: c.id, connector: c.name, slug: mcpOf(c).slug ?? '', tool: t.name, write: t.policy === 'approve', description: String(t.description ?? '').slice(0, 160) });
    }
  }
  return out;
}

export function validateSettings(db, target, input, env = process.env) {
  const t = assertTarget(db, target);
  const i = input ?? {};
  const out = { ...DEFAULT_SETTINGS };
  if (i.model != null) {
    if (!SETTING_MODELS.includes(i.model)) throw new PromptError(`El modelo es uno de: ${SETTING_MODELS.join(', ')}`);
    out.model = i.model;
  }
  if (i.effort != null) {
    if (!SETTING_EFFORTS.includes(i.effort)) throw new PromptError(`El esfuerzo es uno de: ${SETTING_EFFORTS.join(', ')}`);
    out.effort = i.effort;
  }
  if (out.effort !== 'default' && out.model === 'haiku') throw new PromptError('Haiku no admite esfuerzo: déjalo en «por defecto» o elige sonnet u opus');
  if (i.tools != null) {
    if (!Array.isArray(i.tools) || i.tools.length > 3000 || i.tools.some((k) => typeof k !== 'string' || k.length > 300)) throw new PromptError('Las herramientas van como una lista de «conector:herramienta»');
    const known = new Set(availableTools(db).map((x) => x.key));
    const unknown = i.tools.filter((k) => !known.has(k));
    if (unknown.length) throw new PromptError(`No existe${unknown.length > 1 ? 'n' : ''} (o está${unknown.length > 1 ? 'n' : ''} en «No usar»): ${unknown.slice(0, 5).join(', ')}`);
    out.tools = [...new Set(i.tools)].sort();
    // Los conectores que se podían elegir al guardar: la lista solo manda sobre esos. Los que lleguen después entran con su
    // política de siempre (si no, un conector compartido nuevo, como el de auditorías, no llegaba nunca a este agente).
    out.known = Array.isArray(i.known) && i.known.every((k) => typeof k === 'string')
      ? [...new Set(i.known)].sort()
      : [...new Set(availableTools(db).map((x) => x.connector_id))].sort();
  }
  if (i.max_usd != null && i.max_usd !== '') {
    const n = Number(i.max_usd);
    const cap = globalCap(t.id, env);
    if (!Number.isFinite(n) || n <= 0) throw new PromptError('El tope por tarea tiene que ser mayor que 0');
    if (n > cap) throw new PromptError(`El tope por tarea no puede pasar del tope global (${cap} USD)`);
    out.max_usd = Math.round(n * 1000) / 1000;
  }
  return out;
}

/** Los ajustes vigentes de un destino ({ ...ajustes, version }), o los de por defecto. Nunca lanza. */
/**
 * Los conectores sobre los que manda una lista guardada: los que guardó con ella o, en listas de antes de guardarlos, los que
 * ya existían cuando se guardó (los creados después no los pudo excluir nadie).
 */
function knownAt(db, doc, row) {
  if (Array.isArray(doc.known)) return doc.known;
  const at = Number(row?.created_at ?? db.prepare('SELECT created_at FROM prompt_versions WHERE id = ?').get(row?.id)?.created_at ?? 0);
  try { return db.prepare('SELECT id FROM connectors WHERE created_at <= ?').all(at).map((c) => c.id); } catch { return []; }
}

export function getSettings(db, target) {
  try {
    const row = db.prepare('SELECT id, text, created_at FROM prompt_versions WHERE prompt_id = ? AND active = 1 ORDER BY created_at DESC LIMIT 1').get(pid(target));
    if (!row) return { ...DEFAULT_SETTINGS, version: null };
    const j = JSON.parse(row.text);
    return {
      model: SETTING_MODELS.includes(j.model) ? j.model : 'default', effort: SETTING_EFFORTS.includes(j.effort) ? j.effort : 'default',
      tools: Array.isArray(j.tools) ? j.tools : null, known: Array.isArray(j.tools) ? knownAt(db, j, row) : null, max_usd: Number.isFinite(j.max_usd) && j.max_usd > 0 ? j.max_usd : null, version: row.id,
    };
  } catch { return { ...DEFAULT_SETTINGS, version: null }; }
}

export const isDefault = (s) => !s || (s.model === 'default' && s.effort === 'default' && s.tools == null && s.max_usd == null);
const pick = (s) => ({ model: s.model, effort: s.effort, tools: s.tools, max_usd: s.max_usd, ...(s.tools ? { known: s.known ?? null } : {}) });
const describe = (s) => [`modelo: ${s.model}`, `esfuerzo: ${s.effort}`, `herramientas: ${s.tools == null ? 'todas' : `${s.tools.length} elegidas`}`, `tope por tarea: ${s.max_usd == null ? 'el global' : `${s.max_usd} USD`}`].join('\n');

export function settingsDetail(db, target, env = process.env) {
  const t = assertTarget(db, target);
  const cur = getSettings(db, t.id);
  return {
    target: t.id, name: t.name, special: t.special, settings: pick(cur), version: cur.version, is_default: isDefault(cur),
    cap_usd: globalCap(t.id, env), models: SETTING_MODELS, efforts: SETTING_EFFORTS, available_tools: availableTools(db),
    history: versionsOf(db, pid(t.id), 50).map((v) => { let doc = {}; try { doc = JSON.parse(v.text); } catch { /* ilegible */ } return { id: v.id, author: v.author, note: v.note, created_at: v.created_at, active: v.active, doc }; }),
  };
}

/** Guarda y aplica (los ajustes no se ensayan: el ensayo compara con el mismo modelo). Devuelve el detalle y el diff. */
export function saveSettings(db, target, input, who, { note = '', env = process.env } = {}) {
  const t = assertTarget(db, target);
  const before = pick(getSettings(db, t.id));
  const next = validateSettings(db, t.id, input, env);
  const vid = recordVersion(db, pid(t.id), JSON.stringify(next), { note, author: who.author });
  auditCerebro(db, who, 'cerebro_settings_saved', 'agent', t.id, { version: vid, before, after: next, note: String(note ?? '').slice(0, 300) });
  return { ...settingsDetail(db, t.id, env), diff: diffText(describe(before), describe(next)) };
}

/** Vuelve a «por defecto» (sin versionId) o a una versión anterior. Se guarda como versión nueva. */
export function restoreSettings(db, target, who, { versionId = null, env = process.env } = {}) {
  const t = assertTarget(db, target);
  let doc = { ...DEFAULT_SETTINGS };
  let note = 'Restaurado: por defecto';
  if (versionId) {
    const v = versionById(db, pid(t.id), versionId);
    try { doc = JSON.parse(v.text); } catch { throw new PromptError('Esa versión no se puede leer', 409); }
    if (Array.isArray(doc.tools) && !Array.isArray(doc.known)) doc.known = knownAt(db, doc, v);
    note = `Restaurada la versión del ${new Date(v.created_at).toLocaleString('es-ES')} (${v.author})`;
  }
  return saveSettings(db, t.id, doc, who, { note, env });
}

/* ---------------------------------------------------------------- dónde se aplican */

/** runTicket: el plan del enrutador con los ajustes del agente encima (sin ajustes, el mismo plan). */
export function applyToPlan(plan, s, env = process.env) {
  if (isDefault(s)) return plan;
  const out = { ...plan };
  const why = [];
  if (s.model !== 'default') {
    out.tier = s.model;
    out.model = modelFor(s.model, env);
    out.passEffort = EFFORT_MODELS.has(s.model);
    why.push(`modelo fijado en Cerebro: ${s.model}`);
  }
  if (s.effort !== 'default') {
    out.effort = s.effort;
    why.push(`esfuerzo fijado en Cerebro: ${s.effort}`);
  }
  if (s.max_usd != null) out.maxBudgetUsd = Math.min(plan.maxBudgetUsd, s.max_usd);
  if (why.length) out.reason = `${plan.reason}; ${why.join('; ')}`;
  return out;
}

/**
 * Para las llamadas que solo piensan y responden (chat, vigilancias): modelo, esfuerzo y tope. `model` es el que
 * habría usado hoy quien llama (null = el del agente o el de la instalación); `maxUsd` su tope de siempre.
 */
export function callOptions(s, { model = null, maxUsd, env = process.env } = {}) {
  const out = { model, maxUsd };
  if (isDefault(s)) return out;
  if (s.model !== 'default') out.model = modelFor(s.model, env);
  if (s.max_usd != null) out.maxUsd = Math.min(maxUsd, s.max_usd);
  const tier = s.model !== 'default' ? s.model : TIERS.find((t) => String(model ?? '').toLowerCase().includes(t)) ?? null;
  // Solo donde el runtime lo admite: sonnet y opus (con el modelo por defecto sin saber cuál es, también se pasa).
  if (s.effort !== 'default' && tier !== 'haiku') { out.effort = s.effort; out.passEffort = true; }
  return out;
}

/**
 * Conectores nativos con la lista de herramientas permitidas encima. Solo QUITA: lo que no está en la lista deja de
 * estar permitido y de verse; lo que no es de un conector (habilidades, navegador) no se toca. Sin lista, el mismo objeto.
 */
/** ¿La lista de Cerebro deja usar esta herramienta? Sin lista, sí; con lista, si está o si su conector llegó después. */
export const toolAllowed = (s, connectorId, tool) => !Array.isArray(s?.tools) || !governed(s)(connectorId) || s.tools.includes(`${connectorId}:${tool}`);

/** ¿La lista manda sobre este conector? Solo sobre los que se conocían al guardarla (sin ese dato, sobre todos). */
const governed = (s) => { const k = Array.isArray(s?.known) ? new Set(s.known) : null; return (id) => !k || k.has(id); };

export function restrictMcp(mcp, s) {
  if (!mcp || !Array.isArray(s?.tools)) return mcp;
  const allow = new Set(s.tools);
  const governs = governed(s);
  const isConnector = (v) => v && v.connector_id && !String(v.connector_id).startsWith('teamit-') && v.connector_id !== 'navegador';
  const keep = (full) => { const v = mcp.index.get(full); return !isConnector(v) || !governs(v.connector_id) || allow.has(`${v.connector_id}:${v.tool}`); };
  const servers = mcp.servers
    .map((srv) => ({ ...srv, tools: governs(srv.id) ? srv.tools.filter((t) => allow.has(`${srv.id}:${t.name}`)) : srv.tools }))
    .filter((srv) => srv.tools.length);
  const config = JSON.parse(mcp.config);
  for (const srv of mcp.servers) if (!srv.account && !servers.some((x) => x.id === srv.id) && srv.slug) delete config.mcpServers[srv.slug];
  return {
    ...mcp,
    config: JSON.stringify(config),
    allowedTools: mcp.allowedTools.filter(keep),
    index: new Map([...mcp.index].filter(([full]) => keep(full))),
    servers,
    writes: servers.some((srv) => srv.tools.some((t) => t.write)),
    est_tokens: Math.round(Number(mcp.est_tokens ?? 0) * (servers.reduce((n, x) => n + x.tools.length, 0) / Math.max(1, mcp.servers.reduce((n, x) => n + x.tools.length, 0)))),
  };
}

/** El catálogo del protocolo de consultas (sin conectores nativos): las consultas fuera de la lista se quitan; los cambios
 * se siguen pudiendo PROPONER (los decide una persona, como siempre). */
export function restrictCatalog(catalog, s) {
  if (!Array.isArray(s?.tools)) return catalog;
  const allow = new Set(s.tools);
  const governs = governed(s);
  return catalog.map((c) => ({ ...c, tools: c.tools.filter((t) => t.policy !== 'allow' || !governs(c.id) || allow.has(`${c.id}:${t.name}`)) })).filter((c) => c.tools.length);
}

/* ---------------------------------------------------------------- «Mejorar con Claude» */

export const IMPROVE_DEFAULT = Object.freeze({ model: 'sonnet', max_usd: 0.2 });

export function getImproveSettings(db) {
  try {
    const v = JSON.parse(db.prepare("SELECT value FROM app_settings WHERE key = 'cerebro_improve'").get()?.value ?? 'null');
    if (v && TIERS.includes(v.model) && Number(v.max_usd) > 0) return { model: v.model, max_usd: Number(v.max_usd) };
  } catch { /* sin ajuste */ }
  return { ...IMPROVE_DEFAULT };
}

export function setImproveSettings(db, input, who) {
  const model = input?.model ?? IMPROVE_DEFAULT.model;
  const max = Number(input?.max_usd ?? IMPROVE_DEFAULT.max_usd);
  if (!TIERS.includes(model)) throw new PromptError(`El modelo es uno de: ${TIERS.join(', ')}`);
  if (!Number.isFinite(max) || max < 0.01 || max > 1) throw new PromptError('El tope por llamada va de 0,01 a 1 USD');
  const before = getImproveSettings(db);
  const value = JSON.stringify({ model, max_usd: Math.round(max * 1000) / 1000 });
  db.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES ('cerebro_improve', ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
    .run(value, Date.now(), who.author);
  auditCerebro(db, who, 'cerebro_improve_settings', 'cerebro', 'mejorar', { before, after: JSON.parse(value) });
  return getImproveSettings(db);
}
