// Qué versiones usó cada ejecución y qué se mandó y volvió en ella (para los casos de prueba).
//
// Etiqueta de versiones (runs.versions, watch_runs.versions, watch_items.versions), JSON compacto:
//   { p: { bloque: versión | 'f' }, i: versión | 'f', s: { habilidad: versión | 'f' }, a: versión | 'f' }
//   'f' = texto de fábrica (o sin versión guardada); i = instrucciones del agente; s = habilidades que leyó o que le
//   llegaron completas; a = ajustes del agente (modelo, esfuerzo, herramientas, tope).
// Con ella se cuentan, por versión, los avisos y los resultados de los tickets (src/cerebro_metrics.js).
import { randomUUID } from 'node:crypto';
import { promptEntry } from './prompts.js';
import { activeVersionId } from './prompt_store.js';

const TOOL_OUTPUT_MAX = 8_000;
const TOOLS_TOTAL_MAX = 60_000;
const VAR_MAX = 4_000;
export const CAPTURE_DAYS = 30;

/** La etiqueta de versiones de una ejecución. `blocks`: ids usados; `instructionsOf`: id del agente cuyas instrucciones lleva. */
export function versionTag(db, { blocks = [], agentId = null, skills = {}, settingsVersion = null } = {}) {
  const p = {};
  for (const id of new Set(blocks)) {
    let locked = false;
    try { locked = !!promptEntry(id).locked; } catch { continue; }
    p[id] = locked ? 'f' : activeVersionId(db, id) ?? 'f';
  }
  const tag = { p };
  if (agentId) tag.i = activeVersionId(db, `agent.${agentId}.instructions`) ?? 'f';
  if (skills && Object.keys(skills).length) tag.s = skills;
  tag.a = settingsVersion ?? 'f';
  return tag;
}

export const parseTag = (text) => { try { const t = JSON.parse(text || '{}'); return t && typeof t === 'object' ? t : {}; } catch { return {}; } };

const clip = (v) => (typeof v === 'string' && v.length > VAR_MAX ? `${v.slice(0, VAR_MAX)}…` : v);

/** Los bloques usados (con sus variables y el texto que dieron) en forma guardable. */
export function blocksOf(calls = []) {
  return calls.map((c) => ({
    id: c.id,
    vars: Object.fromEntries(Object.entries(c.vars ?? {}).map(([k, v]) => [k, clip(typeof v === 'string' ? v : String(v ?? ''))])),
    text: String(c.text ?? '').slice(0, 20_000),
  }));
}

/** Lo que devolvieron las herramientas, recortado (8 KB por llamada, 60 KB en total). */
export function toolsOf(toolCalls = []) {
  let total = 0;
  const out = [];
  let complete = true;
  for (const c of toolCalls) {
    let output = typeof c.output === 'string' ? c.output : typeof c.preview === 'string' ? c.preview : '';
    if (typeof c.output !== 'string') complete = false;
    if (output.length > TOOL_OUTPUT_MAX) { output = `${output.slice(0, TOOL_OUTPUT_MAX)}…`; complete = false; }
    if (total + output.length > TOOLS_TOTAL_MAX) { output = output.slice(0, Math.max(0, TOOLS_TOTAL_MAX - total)); complete = false; }
    total += output.length;
    out.push({ connector: c.connector_name ?? c.connector ?? '', tool: c.tool ?? '', arguments: c.arguments ?? null, status: c.status ?? '', write: !!c.write, output });
  }
  return { tools: out, complete };
}

/** Guarda lo que se mandó y volvió (salvo con TEAMIT_CAPTURE_RUNS=0). Nunca rompe la ejecución. */
export function captureRun(db, { runKind, runId, agentId, model = null, prompt, system = '', calls = [], context = {}, toolCalls = [], output = '' }, env = process.env) {
  if (env.TEAMIT_CAPTURE_RUNS === '0') return null;
  try {
    const { tools, complete } = toolsOf(toolCalls);
    const id = randomUUID();
    db.prepare(
      `INSERT INTO run_captures (id, run_kind, run_id, agent_id, model, prompt, system, blocks, context, tools, output, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run_kind, run_id) DO UPDATE SET prompt = excluded.prompt, system = excluded.system, blocks = excluded.blocks, context = excluded.context, tools = excluded.tools, output = excluded.output`,
    ).run(id, runKind, String(runId), agentId, model, String(prompt ?? ''), String(system ?? ''), JSON.stringify(blocksOf(calls)),
      JSON.stringify({ ...context, tools_complete: complete }), JSON.stringify(tools), String(output ?? ''), Date.now());
    return id;
  } catch { return null; }
}

/** Mantenimiento: las capturas de más de CAPTURE_DAYS días se borran (los casos guardan su propia copia). */
export function pruneCaptures(db, now = Date.now()) {
  try { return Number(db.prepare('DELETE FROM run_captures WHERE created_at < ?').run(now - CAPTURE_DAYS * 86_400_000).changes); } catch { return 0; }
}
