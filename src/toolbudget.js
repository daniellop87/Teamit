import { tokens } from './memory.js';
import { isDesignRequest, looksLikeDesignHub } from './design_hub.js';

/**
 * Cuántas herramientas de conectores caben en una llamada al modelo.
 *
 * Con Claude Code de verdad, las definiciones de las herramientas se difieren (el modelo carga con ToolSearch solo las
 * que busca) y no ocupan contexto. Pero eso no siempre está disponible (un proxy propio, otro proveedor), y en el
 * protocolo de consultas de Teamit (demostración, contenedor) el catálogo va entero en el prompt. Cuando no caben, se
 * entregan solo los conectores que hacen falta para el mensaje: los que se nombran en él o en la conversación, los que
 * la memoria de herramientas asocia a algo parecido, y siempre Gestión (tickets, tareas, proyectos).
 */

// Tokens que pueden ocupar las definiciones de herramientas en una llamada (TEAMIT_TOOL_BUDGET_TOKENS).
export const TOOL_BUDGET_TOKENS = 40_000;

export const toolBudget = (env = process.env) => {
  const n = Number(env.TEAMIT_TOOL_BUDGET_TOKENS);
  return Number.isFinite(n) && n > 0 ? n : TOOL_BUDGET_TOKENS;
};

/** Tokens aproximados de un texto (unos 3,5 caracteres por token en español con algo de JSON). */
export const estimateTokens = (text) => Math.ceil(String(text ?? '').length / 3.5);

/** ¿El fallo es que lo enviado no cabe en el contexto del modelo? */
export const isTooLong = (err) => /prompt is too long|input is too long|too many tokens|context (?:window|length)[^.]{0,40}(?:exceed|limit)|exceeds? (?:the )?(?:model'?s? )?context/i.test(String(err?.message ?? err ?? ''));

/** ¿Es Gestión (tickets, tareas, proyectos)? Siempre se entrega. */
export const isGestion = (c) => /gesti[oó]n/i.test(`${c.name ?? ''} ${c.slug ?? ''}`);

/**
 * La búsqueda de herramientas de Claude Code (las definiciones de los conectores se cargan bajo demanda) se pide
 * expresamente con conectores. Quien ya la haya fijado (ENABLE_TOOL_SEARCH o TEAMIT_TOOL_SEARCH) manda; con un proxy
 * propio (ANTHROPIC_BASE_URL) se deja que decida Claude Code, porque no todos los proxies aceptan las referencias a herramientas.
 */
export function toolSearchEnv(host = process.env) {
  const v = host.TEAMIT_TOOL_SEARCH ?? host.ENABLE_TOOL_SEARCH;
  if (v) return { ENABLE_TOOL_SEARCH: String(v) };
  const proxy = !!host.ANTHROPIC_BASE_URL && !FIRST_PARTY.test(String(host.ANTHROPIC_BASE_URL).trim());
  return proxy ? {} : { ENABLE_TOOL_SEARCH: 'true' };
}
const FIRST_PARTY = /^https:\/\/api(?:-staging)?\.anthropic\.com\/?$/i;

/** ¿Claude Code diferirá las definiciones de las herramientas (búsqueda de herramientas)? */
export const toolSearchOn = (env = process.env) => {
  const v = toolSearchEnv(env).ENABLE_TOOL_SEARCH;
  return !!v && !/^(?:false|0|no|off|auto:100)$/i.test(v);
};

const json = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

/**
 * Puntuación de cada conector para un mensaje: nombre o nombre corto mencionados (lo que más cuenta), palabras de su
 * descripción y de los nombres de sus herramientas (p. ej. «intune» en intune_leer_proyecto), y lo que la memoria de
 * herramientas sabe de usos anteriores para algo parecido. `servers`: [{ id, name, slug, description, tools: [{ name }] }].
 */
export function scoreConnectors(db, servers, { text = '', history = [] } = {}) {
  const now = tokens(text);
  const before = tokens(history.slice(-6).map((m) => m.body ?? m).join(' '));
  const design = isDesignRequest(text);
  let memory = [];
  try { memory = db.prepare('SELECT connector, tool, tasks FROM tool_usage WHERE ok > 0 ORDER BY ok DESC LIMIT 300').all(); } catch { /* sin memoria de herramientas */ }
  return servers.map((s) => {
    const name = tokens(`${s.name} ${s.slug ?? ''}`);
    const desc = tokens(s.description ?? '');
    const toolWords = tokens((s.tools ?? []).map((t) => String(t.name).replace(/[_-]+/g, ' ')).join(' '));
    let score = 0;
    for (const w of now) {
      if (name.has(w)) score += 8;
      else if (toolWords.has(w)) score += 3;
      else if (desc.has(w)) score += 1;
    }
    for (const w of before) {
      if (name.has(w)) score += 3;
      else if (toolWords.has(w)) score += 1;
    }
    for (const r of memory) {
      if (r.connector !== s.name) continue;
      const t = tokens(`${r.tool} ${json(r.tasks, []).join(' ')}`);
      let hit = 0;
      for (const w of now) if (t.has(w)) hit += 1;
      if (hit) score += Math.min(4, hit * 2);
    }
    // Una petición de diseño se hace con el hub de diseño: entra siempre, aunque no se nombre.
    if (design && looksLikeDesignHub((s.tools ?? []).map((t) => t.name))) score += 20;
    return { id: s.id, name: s.name, score, est_tokens: Number(s.est_tokens ?? 0), gestion: isGestion(s) };
  });
}

/**
 * Los conectores que se entregan cuando no caben todos: Gestión siempre; después, los que encajan con el mensaje, de más
 * a menos, mientras quepan en `budget` tokens de definiciones. Devuelve un Set de ids.
 */
export function pickConnectors(db, servers, { text = '', history = [], budget = TOOL_BUDGET_TOKENS } = {}) {
  const scored = scoreConnectors(db, servers, { text, history });
  const keep = new Set();
  let used = 0;
  for (const s of scored.filter((x) => x.gestion)) { keep.add(s.id); used += s.est_tokens; }
  for (const s of scored.filter((x) => !x.gestion && x.score > 0).sort((a, b) => b.score - a.score)) {
    // El más relevante entra aunque sea grande (si no, la persona no podría usar el sistema que nombra).
    if (keep.size > scored.filter((x) => x.gestion).length && used + s.est_tokens > budget) continue;
    keep.add(s.id);
    used += s.est_tokens;
  }
  return keep;
}

/** Los conectores ordenados por lo que encajan con el mensaje (para listar primero sus herramientas en el prompt). */
export function rankConnectors(db, servers, opts = {}) {
  return scoreConnectors(db, servers, opts).sort((a, b) => (b.gestion - a.gestion) || (b.score - a.score)).map((s) => s.id);
}
