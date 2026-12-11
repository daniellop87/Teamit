// «Medir antes de activar»: casos de prueba, ensayos y métricas por versión.
//
// CASO DE PRUEBA: una entrada real guardada para volver a ejecutarla. Lleva
//  - el contexto ya montado (el prompt tal como se mandó y las instrucciones del agente),
//  - los bloques de «Cerebro» que lo formaron, con sus variables y el texto que dieron (para cambiar uno por un borrador),
//  - lo que devolvieron las herramientas en su momento (recortado: 8 KB por llamada, 60 KB en total),
//  - la respuesta original y lo que decidió la persona (aceptado, descartado, retirado, deshecho…).
// Sale de run_captures, que se guarda desde esta versión en cada ticket y cada revisión de vigilancia. Lo anterior no
// guardaba ni el prompt ni lo que devolvieron las herramientas (solo conector, herramienta y argumentos): un aviso
// antiguo se reconstruye con el prompt de su vigilancia de hoy y sin datos de herramientas (queda marcado).
//
// ENSAYO: los casos con la versión activa (A) y con el borrador (B), con el mismo modelo, SIN NINGUNA herramienta (ni
// conectores ni nada que escriba): lo que devolvieron las herramientas va como datos en el propio encargo. Se estima el
// coste antes, se confirma, y hay topes: ENSAYO_MAX_USD por ensayo y DAY_MAX_USD por administrador y día.
import { randomUUID } from 'node:crypto';
import { PromptError, fillVars, getPrompt, promptEntry, promptScope } from './prompts.js';
import { activeVersionId, auditCerebro, draftOf, versionById } from './prompt_store.js';
import { HEAD, agentRow } from './cerebro.js';
import { liveText, targetOf } from './cerebro_drafts.js';
import { attachedSkills, skillDocsContext } from './skill_docs.js';
import { blocksOf, parseTag } from './cerebro_versions.js';
import { callAgent } from './agentcall.js';
import { parseBlock, parseDelegation, parseMemories, parseMessages } from './protocol.js';
import { MANAGER_ID, buildWatchPrompt, parseItems } from './watch.js';

export const ENSAYO_MAX_USD = 0.5;
export const DAY_MAX_USD = 2;
export const MAX_CASES_PER_ENSAYO = 12;
/** Precio aproximado (USD por millón de tokens, entrada / salida). Solo para estimar antes de confirmar. */
export const PRICES = { haiku: { in: 1, out: 5 }, sonnet: { in: 3, out: 15 }, opus: { in: 15, out: 75 } };
const tierOf = (model) => (['haiku', 'opus', 'sonnet'].find((t) => String(model ?? '').toLowerCase().includes(t)) ?? 'sonnet');
const tokens = (text) => Math.ceil(String(text ?? '').length / 3.5);
const DATA_TAG = 'datos_herramientas';

const J = (t, fallback) => { try { return JSON.parse(t); } catch { return fallback; } };

/* ================================================================ casos */

function caseView(c, { full = false } = {}) {
  const tools = J(c.tools, []);
  const out = {
    id: c.id, kind: c.kind, title: c.title, agent_id: c.agent_id, source_type: c.source_type, source_id: c.source_id, run_id: c.run_id,
    model: c.model, status: c.status, tools: tools.length, tools_complete: !!c.tools_complete, rebuilt: !!c.rebuilt,
    blocks: [...new Set(J(c.blocks, []).map((b) => b.id))], expected: J(c.expected, {}), created_by: c.created_by, created_at: c.created_at,
  };
  if (full) Object.assign(out, { prompt: c.prompt, system: c.system, tool_data: tools, output: c.output, context: J(c.context, {}) });
  return out;
}

function insertCase(db, c, who, status = 'active') {
  const existing = db.prepare('SELECT * FROM cerebro_cases WHERE source_type = ? AND source_id = ?').get(c.source_type, c.source_id);
  if (existing) {
    if (status === 'active' && existing.status !== 'active') db.prepare("UPDATE cerebro_cases SET status = 'active' WHERE id = ?").run(existing.id);
    return db.prepare('SELECT * FROM cerebro_cases WHERE id = ?').get(existing.id);
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO cerebro_cases (id, kind, title, agent_id, source_type, source_id, run_id, model, context, prompt, system, blocks, tools, tools_complete, rebuilt, output, expected, versions, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, c.kind, String(c.title).slice(0, 200), c.agent_id, c.source_type, c.source_id, c.run_id ?? null, c.model ?? null, JSON.stringify(c.context ?? {}),
    c.prompt, c.system ?? '', c.blocks ?? '[]', c.tools ?? '[]', c.tools_complete ? 1 : 0, c.rebuilt ? 1 : 0, c.output ?? '', JSON.stringify(c.expected ?? {}),
    c.versions ?? '{}', status, String(who.author).slice(0, 80), Date.now());
  if (status === 'active') auditCerebro(db, who, 'cerebro_case_saved', 'case', id, { source: `${c.source_type}:${c.source_id}` });
  return db.prepare('SELECT * FROM cerebro_cases WHERE id = ?').get(id);
}

const captureOf = (db, kind, runId) => db.prepare('SELECT * FROM run_captures WHERE run_kind = ? AND run_id = ?').get(kind, String(runId ?? ''));

function decisionOf(db, item) {
  const undone = Number(db.prepare("SELECT COUNT(*) AS n FROM user_signals WHERE domain = 'avisos' AND kind = 'undo_resolved' AND ref = ?").get(item.id)?.n ?? 0);
  return { status: item.status, resolved_by: item.resolved_by ?? null, snoozed: Number(item.snooze_count ?? 0) > 0, undone: undone > 0 };
}

/** Un caso a partir de un aviso: la revisión que lo creó (con su captura si la hay) y lo que se decidió. */
export function caseFromWatchItem(db, itemId, who, { status = 'active' } = {}) {
  const item = db.prepare('SELECT * FROM watch_items WHERE id = ?').get(String(itemId ?? ''));
  if (!item) throw new PromptError('Ese aviso no existe', 404);
  const expected = { item: { source_key: item.source_key, title: item.title, severity: item.severity }, decision: decisionOf(db, item) };
  const cap = captureOf(db, 'watch', item.run_id);
  const title = `Aviso «${String(item.title).slice(0, 120)}»`;
  if (cap) {
    const ctx = J(cap.context, {});
    return caseView(insertCase(db, {
      kind: 'watch', title, agent_id: cap.agent_id, source_type: 'aviso', source_id: item.id, run_id: item.run_id, model: cap.model,
      context: { watch_id: item.watch_id, ...ctx }, prompt: cap.prompt, system: cap.system, blocks: cap.blocks, tools: cap.tools,
      tools_complete: !!ctx.tools_complete, output: cap.output, expected, versions: item.versions,
    }, who, status));
  }
  // Revisión de antes de la captura: el prompt de hoy de esa vigilancia, sin datos de herramientas.
  const watch = db.prepare('SELECT * FROM watches WHERE id = ?').get(item.watch_id);
  if (!watch) throw new PromptError('La vigilancia de ese aviso ya no existe', 409);
  const manager = db.prepare('SELECT * FROM agents WHERE id = ?').get(MANAGER_ID);
  const scope = promptScope();
  const prompt = scope.run(() => buildWatchPrompt({ db, watch, native: null, known: [] }));
  const original = `\`\`\`avisos\n${JSON.stringify([{ source_key: item.source_key, severity: item.severity, title: item.title, summary: item.summary, research: item.research, proposal: item.proposal }])}\n\`\`\``;
  return caseView(insertCase(db, {
    kind: 'watch', title, agent_id: MANAGER_ID, source_type: 'aviso', source_id: item.id, run_id: item.run_id, model: null,
    context: { watch_id: item.watch_id }, prompt, system: manager?.system_prompt ?? '', blocks: JSON.stringify(blocksOf(scope.calls)), tools: '[]',
    tools_complete: false, rebuilt: true, output: original, expected, versions: item.versions,
  }, who, status));
}

/** Un caso a partir de una ejecución de un ticket (necesita su captura: desde esta versión). */
export function caseFromRun(db, runId, who, { status = 'active' } = {}) {
  const run = db.prepare('SELECT r.*, t.title AS ticket_title FROM runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.id = ?').get(String(runId ?? ''));
  if (!run) throw new PromptError('Esa ejecución no existe', 404);
  const cap = captureOf(db, 'ticket', run.id);
  if (!cap) throw new PromptError('Esa ejecución es anterior a «Casos de prueba» (o se borró pasados 30 días): no se guardó lo que se mandó ni lo que devolvieron las herramientas', 409);
  const ctx = J(cap.context, {});
  return caseView(insertCase(db, {
    kind: 'ticket', title: `Ticket «${String(run.ticket_title).slice(0, 120)}»`, agent_id: run.agent_id, source_type: 'run', source_id: run.id, run_id: run.id,
    model: cap.model, context: { ticket_id: run.ticket_id, ...ctx }, prompt: cap.prompt, system: cap.system, blocks: cap.blocks, tools: cap.tools,
    tools_complete: !!ctx.tools_complete, output: cap.output, expected: { outcome: run.outcome ?? null, status: run.status }, versions: run.versions,
  }, who, status));
}

/** Un caso a partir de un ticket: su última ejecución con captura. */
export function caseFromTicket(db, ticketId, who) {
  const run = db.prepare("SELECT r.id FROM runs r JOIN run_captures c ON c.run_kind = 'ticket' AND c.run_id = r.id WHERE r.ticket_id = ? ORDER BY r.started_at DESC LIMIT 1").get(String(ticketId ?? ''));
  if (!run) throw new PromptError('Ese ticket no tiene ninguna ejecución guardada para usar como caso (se guardan desde esta versión)', 409);
  return caseFromRun(db, run.id, who);
}

/**
 * Propone casos (status «suggested») a partir de avisos que una persona aceptó, descartó o cuya retirada deshizo, y que
 * tienen captura. Como mucho `limit` nuevos cada vez.
 */
export function suggestCases(db, { limit = 10 } = {}) {
  const rows = db.prepare(
    `SELECT w.id FROM watch_items w JOIN run_captures c ON c.run_kind = 'watch' AND c.run_id = w.run_id
     LEFT JOIN cerebro_cases k ON k.source_type = 'aviso' AND k.source_id = w.id
     WHERE k.id IS NULL AND (w.status IN ('accepted', 'dismissed') OR w.id IN (SELECT ref FROM user_signals WHERE domain = 'avisos' AND kind = 'undo_resolved'))
     ORDER BY w.created_at DESC LIMIT ?`,
  ).all(limit);
  let n = 0;
  for (const r of rows) { try { caseFromWatchItem(db, r.id, { author: 'Teamit', via: 'system' }, { status: 'suggested' }); n += 1; } catch { /* sin datos suficientes */ } }
  return n;
}

export function listCases(db, { status = null, suggest = true } = {}) {
  if (suggest) { try { suggestCases(db); } catch { /* proponer es un extra */ } }
  const rows = status
    ? db.prepare('SELECT * FROM cerebro_cases WHERE status = ? ORDER BY created_at DESC LIMIT 300').all(status)
    : db.prepare("SELECT * FROM cerebro_cases WHERE status != 'archived' ORDER BY status, created_at DESC LIMIT 300").all();
  return rows.map((c) => caseView(c));
}

export function getCase(db, id) {
  const c = db.prepare('SELECT * FROM cerebro_cases WHERE id = ?').get(String(id ?? ''));
  if (!c) throw new PromptError('Ese caso no existe', 404);
  return caseView(c, { full: true });
}

/** Aceptar una sugerencia (active) o archivar un caso (archived). */
export function setCaseStatus(db, id, status, who) {
  if (!['active', 'archived'].includes(status)) throw new PromptError('Estado no válido');
  getCase(db, id);
  db.prepare('UPDATE cerebro_cases SET status = ? WHERE id = ?').run(status, id);
  auditCerebro(db, who, status === 'active' ? 'cerebro_case_saved' : 'cerebro_case_archived', 'case', id, {});
  return getCase(db, id);
}

/* ================================================================ ensayo */

/** Los casos a los que afecta un objetivo (un bloque los formó, es su agente o el agente tiene esa habilidad). */
export function casesFor(db, t) {
  const all = db.prepare("SELECT * FROM cerebro_cases WHERE status = 'active' ORDER BY created_at DESC LIMIT 300").all();
  if (t.kind === 'prompt') return all.filter((c) => J(c.blocks, []).some((b) => b.id === t.id));
  if (t.kind === 'agent') return all.filter((c) => c.agent_id === t.id);
  const owners = new Set(db.prepare('SELECT agent_id FROM agent_skill_docs WHERE skill_id = ?').all(t.id).map((r) => r.agent_id));
  return all.filter((c) => owners.has(c.agent_id));
}

const dataSection = (db, c) => {
  const tools = J(c.tools, []);
  if (!tools.length) return '';
  return `\n\n${getPrompt(db, 'cerebro.ensayo.datos', { etiqueta: DATA_TAG })}\n<${DATA_TAG}>\n${JSON.stringify(tools, null, 1)}\n</${DATA_TAG}>`;
};

/**
 * El encargo de un caso con un texto concreto del objetivo. { prompt, system, applicable, note }.
 * applicable = false si el bloque no se encuentra tal cual en el prompt guardado (p. ej. se retocó al montarlo).
 */
export function variantOf(db, c, t, text) {
  let prompt = c.prompt;
  let system = c.system;
  if (t.kind === 'prompt') {
    const uses = J(c.blocks, []).filter((b) => b.id === t.id);
    if (!uses.length) return { prompt, system, applicable: false, note: 'Este caso no usa ese bloque' };
    for (const b of uses) {
      if (!b.text || !prompt.includes(b.text)) return { prompt, system, applicable: false, note: 'El bloque no aparece tal cual en el encargo guardado' };
      prompt = prompt.split(b.text).join(fillVars(text, b.vars ?? {}));
    }
  } else if (t.kind === 'agent') {
    if (c.agent_id !== t.id) return { prompt, system, applicable: false, note: 'Este caso es de otro agente' };
    system = `${HEAD}${text}${skillDocsContext(db, t.id, { tools: false })}`;
  } else {
    const doc = J(text, {});
    const own = db.prepare('SELECT system_prompt FROM agents WHERE id = ?').get(c.agent_id)?.system_prompt ?? '';
    if (!attachedSkills(db, c.agent_id).some((s) => s.id === t.id)) return { prompt, system, applicable: false, note: 'El agente de este caso no tiene esa habilidad' };
    system = `${own}${skillDocsContext(db, c.agent_id, { tools: false, swap: { id: t.id, ...doc }, force: true })}`;
  }
  return { prompt: `${prompt}${dataSection(db, c)}`, system, applicable: true, note: '' };
}

const judgeIt = (db) => promptEntry('cerebro.juez') && getPrompt(db, 'cerebro.juez');

/** Coste estimado (USD) de ensayar unos casos: dos llamadas por caso (A y B) y, si se pide, el juez (haiku). */
export function estimate(db, t, cases, { judge = false, draftText } = {}) {
  let usd = 0;
  const rows = [];
  for (const c of cases) {
    const v = variantOf(db, c, t, draftText);
    if (!v.applicable) { rows.push({ case_id: c.id, applicable: false, usd: 0 }); continue; }
    const p = PRICES[tierOf(c.model)];
    const inTok = tokens(v.prompt) + tokens(v.system);
    const outTok = Math.max(600, tokens(c.output));
    let one = 2 * ((inTok * p.in + outTok * p.out) / 1e6);
    if (judge) one += ((2 * outTok + 400) * PRICES.haiku.in + 200 * PRICES.haiku.out) / 1e6;
    usd += one;
    rows.push({ case_id: c.id, applicable: true, usd: Math.round(one * 10000) / 10000 });
  }
  return { usd: Math.round(usd * 10000) / 10000, cases: rows };
}

const startOfDay = (now = Date.now()) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** Lo que lleva gastado (o comprometido, si aún corre) un administrador hoy en ensayos. */
export function spentToday(db, author, now = Date.now()) {
  const r = db.prepare("SELECT COALESCE(SUM(CASE WHEN status = 'running' THEN MAX(est_usd, cost_usd) ELSE cost_usd END), 0) AS usd FROM cerebro_ensayos WHERE created_by = ? AND created_at >= ?").get(author, startOfDay(now));
  return Number(r?.usd ?? 0);
}

/** Lo que se le enseña a la persona antes de confirmar: casos, coste estimado y topes. */
export function prepareEnsayo(db, { kind, id, caseIds = null, judge = false }, who) {
  const t = targetOf(db, kind, id);
  const draft = draftOf(db, t.promptId);
  if (!draft) throw new PromptError('No hay ningún borrador que ensayar: guarda primero un borrador', 409);
  let cases = casesFor(db, t);
  if (Array.isArray(caseIds) && caseIds.length) cases = cases.filter((c) => caseIds.includes(c.id));
  cases = cases.slice(0, MAX_CASES_PER_ENSAYO);
  if (!cases.length) throw new PromptError('No hay casos de prueba para esto: guarda alguno con «Guardar como caso» desde un aviso, una ejecución o un ticket', 409);
  const est = estimate(db, t, cases, { judge, draftText: draft.text });
  const today = spentToday(db, who.author);
  return {
    target: { kind: t.kind, id: t.id, title: t.title }, draft_id: draft.id, active_id: activeVersionId(db, t.promptId),
    cases: cases.map((c) => ({ ...caseView(c), ...est.cases.find((x) => x.case_id === c.id) })), judge: !!judge,
    est_usd: est.usd, cap_usd: ENSAYO_MAX_USD, day_cap_usd: DAY_MAX_USD, spent_today_usd: Math.round(today * 10000) / 10000,
    allowed: est.usd <= ENSAYO_MAX_USD && today + est.usd <= DAY_MAX_USD,
    why_not: est.usd > ENSAYO_MAX_USD ? `Pasa del tope de ${ENSAYO_MAX_USD} USD por ensayo: elige menos casos` : today + est.usd > DAY_MAX_USD ? `Pasaría del tope de ${DAY_MAX_USD} USD por día (llevas ${today.toFixed(2)} USD)` : null,
  };
}

/** Comprobaciones automáticas de una respuesta. */
export function checksOf(db, c, output) {
  const text = String(output ?? '');
  if (c.kind === 'watch') {
    const items = parseItems(db, text);
    const fields = ['title', 'summary', 'research', 'proposal', 'severity'];
    const filled = items.length ? Math.round(100 * items.reduce((n, it) => n + fields.filter((f) => String(it[f] ?? '').trim()).length, 0) / (items.length * fields.length)) : 0;
    const exp = J(c.expected, {}).item;
    const still = exp ? items.some((it) => it.source_key === exp.source_key || String(it.title).toLowerCase() === String(exp.title).toLowerCase()) : null;
    return { parses: /```avisos/.test(text) ? items.length > 0 || /```avisos\s*\n\s*\[\s*\]/.test(text) : true, items: items.length, fields_pct: filled, still_created: still, chars: text.length };
  }
  const blocks = { delegar: parseDelegation(text).length, memoria: parseMemories(text).length, mensaje: parseMessages(text).length, cambios: parseBlock(text, 'cambios').length };
  const broken = ['delegar', 'memoria', 'mensaje', 'cambios', 'subagente'].filter((b) => new RegExp('```' + b + '\\b').test(text) && !parseBlock(text, b).length);
  return { parses: !broken.length, broken, blocks, chars: text.length };
}

function parseVerdict(output) {
  const m = /```veredicto[ \t]*\r?\n([\s\S]*?)```/i.exec(String(output ?? ''));
  const v = m ? J(m[1], null) : null;
  if (!v || !['A', 'B', 'igual'].includes(v.mejor)) return null;
  return { better: v.mejor, why: String(v.por_que ?? '').slice(0, 400) };
}

/**
 * Lanza un ensayo ya confirmado. confirmUsd tiene que cubrir lo estimado. Devuelve { id, done } (done: la promesa del
 * trabajo, que corre en segundo plano).
 */
export function startEnsayo(db, runtime, { kind, id, caseIds = null, judge = false, confirmUsd }, who, { env = process.env } = {}) {
  const prep = prepareEnsayo(db, { kind, id, caseIds, judge }, who);
  if (!prep.allowed) throw new PromptError(prep.why_not, 409);
  if (!(Number(confirmUsd) >= prep.est_usd)) throw new PromptError(`Confirma el coste estimado (${prep.est_usd.toFixed(2)} USD) antes de ensayar`, 409);
  const t = targetOf(db, kind, id);
  const ensayoId = randomUUID();
  db.prepare(`INSERT INTO cerebro_ensayos (id, target, draft_id, active_id, case_ids, judge, status, est_usd, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`)
    .run(ensayoId, `${t.kind}:${t.id}`, prep.draft_id, prep.active_id, JSON.stringify(prep.cases.map((c) => c.id)), judge ? 1 : 0, prep.est_usd, String(who.author).slice(0, 80), Date.now());
  auditCerebro(db, who, 'cerebro_ensayo_started', t.kind, t.id, { ensayo: ensayoId, cases: prep.cases.length, est_usd: prep.est_usd, judge: !!judge });
  const done = runEnsayo(db, runtime, ensayoId, t, prep, env).catch((err) => {
    db.prepare("UPDATE cerebro_ensayos SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(String(err.message).slice(0, 300), Date.now(), ensayoId);
  });
  return { id: ensayoId, est_usd: prep.est_usd, done };
}

async function runEnsayo(db, runtime, ensayoId, t, prep, env) {
  const draftText = versionById(db, t.promptId, prep.draft_id).text;
  const activeText = liveText(db, t);
  const results = [];
  let cost = 0;
  const cap = Math.min(ENSAYO_MAX_USD, DAY_MAX_USD - (spentToday(db, db.prepare('SELECT created_by FROM cerebro_ensayos WHERE id = ?').get(ensayoId).created_by) - prep.est_usd));
  const agentFor = (c) => { try { return agentRow(db, c.agent_id); } catch { return db.prepare('SELECT * FROM agents WHERE id = ?').get(c.agent_id); } };
  const save = (status) => db.prepare('UPDATE cerebro_ensayos SET results = ?, cost_usd = ?, status = ?, finished_at = ? WHERE id = ?')
    .run(JSON.stringify(results), Math.round(cost * 10000) / 10000, status, status === 'running' ? null : Date.now(), ensayoId);
  for (const ci of prep.cases) {
    const c = db.prepare('SELECT * FROM cerebro_cases WHERE id = ?').get(ci.case_id ?? ci.id);
    if (!c) continue;
    const a = variantOf(db, c, t, activeText);
    const b = variantOf(db, c, t, draftText);
    if (!a.applicable || !b.applicable) { results.push({ case_id: c.id, title: c.title, skipped: b.note || a.note }); save('running'); continue; }
    if (cost >= cap) { results.push({ case_id: c.id, title: c.title, skipped: 'Tope de gasto alcanzado' }); continue; }
    const agent = agentFor(c);
    const model = c.model || 'sonnet';
    const call = async (v, label) => {
      let usd = 0;
      const text = await callAgent({
        db, runtime, env, agent: { ...agent, system_prompt: v.system }, text: v.prompt, runId: `ensayo-${ensayoId}-${label}-${c.id}`,
        maxUsd: Math.max(0.01, cap - cost), model, mcp: null, settings: null, record: (u) => { usd = u.cost_usd; },
      });
      cost += usd;
      return { text, usd };
    };
    const ra = await call(a, 'A');
    const rb = await call(b, 'B');
    const row = {
      case_id: c.id, title: c.title, kind: c.kind, model,
      a: { output: ra.text.slice(0, 20_000), checks: checksOf(db, c, ra.text), usd: ra.usd },
      b: { output: rb.text.slice(0, 20_000), checks: checksOf(db, c, rb.text), usd: rb.usd },
      original: { checks: checksOf(db, c, c.output) },
    };
    if (prep.judge && cost < cap) {
      const jt = ['[[JUEZ]]', judgeIt(db), '', `<caso>\n${c.title}\n</caso>`, `<A>\n${ra.text.slice(0, 12_000)}\n</A>`, `<B>\n${rb.text.slice(0, 12_000)}\n</B>`, '', getPrompt(db, 'cerebro.juez.formato')].join('\n');
      let usd = 0;
      const out = await callAgent({ db, runtime, env, agent: { ...agent, system_prompt: '' }, text: jt, runId: `ensayo-${ensayoId}-juez-${c.id}`, maxUsd: Math.max(0.01, Math.min(0.05, cap - cost)), model: 'haiku', mcp: null, settings: null, record: (u) => { usd = u.cost_usd; } });
      cost += usd;
      row.judge = parseVerdict(out) ?? { better: null, why: 'El juez no respondió en el formato esperado' };
    }
    results.push(row);
    save('running');
  }
  save('done');
}

export function getEnsayo(db, id) {
  const e = db.prepare('SELECT * FROM cerebro_ensayos WHERE id = ?').get(String(id ?? ''));
  if (!e) throw new PromptError('Ese ensayo no existe', 404);
  return { ...e, judge: !!e.judge, case_ids: J(e.case_ids, []), results: J(e.results, []) };
}

export function listEnsayos(db, target = null) {
  const rows = target
    ? db.prepare('SELECT * FROM cerebro_ensayos WHERE target = ? ORDER BY created_at DESC LIMIT 30').all(target)
    : db.prepare('SELECT * FROM cerebro_ensayos ORDER BY created_at DESC LIMIT 30').all();
  return rows.map((e) => ({ id: e.id, target: e.target, draft_id: e.draft_id, status: e.status, est_usd: e.est_usd, cost_usd: e.cost_usd, created_by: e.created_by, created_at: e.created_at, finished_at: e.finished_at, cases: J(e.case_ids, []).length }));
}

/* ================================================================ métricas por versión */

const VERSION_KEY = { prompt: (t) => (tag) => tag.p?.[t.id], agent: () => (tag) => tag.i, skill: (t) => (tag) => tag.s?.[t.id], settings: () => (tag) => tag.a };

/**
 * Lo que pasó con cada versión de un objetivo: avisos (creados, aceptados, descartados, pospuestos, resueltos solos,
 * retirados por la IA y «Deshacer» de esas retiradas) y ejecuciones de tickets (bien, mal, sin veredicto, fallidas).
 * Cada cifra con su N y sus fechas. kind: prompt | agent | skill | settings (id = destino de los ajustes).
 */
export function versionMetrics(db, kind, id, { since = 0 } = {}) {
  const t = kind === 'settings' ? { kind, id, promptId: `settings.${id}` } : targetOf(db, kind, id);
  const keyOf = VERSION_KEY[kind](t);
  const by = new Map();
  const bucket = (v) => {
    if (!by.has(v)) by.set(v, { version: v, avisos: { n: 0, accepted: 0, dismissed: 0, snoozed: 0, resolved_self: 0, resolved_ia: 0, undo_ia: 0, pending: 0, from: null, to: null }, tickets: { n: 0, good: 0, bad: 0, unrated: 0, failed: 0, from: null, to: null } });
    return by.get(v);
  };
  const span = (o, at) => { o.from = o.from == null ? at : Math.min(o.from, at); o.to = o.to == null ? at : Math.max(o.to, at); };
  const undone = new Set(db.prepare("SELECT ref FROM user_signals WHERE domain = 'avisos' AND kind = 'undo_resolved'").all().map((r) => r.ref));
  const relevantAgent = kind === 'agent' ? id : null;
  if (!relevantAgent || relevantAgent === MANAGER_ID) {
    for (const w of db.prepare("SELECT id, status, resolved_by, snooze_count, created_at, versions FROM watch_items WHERE versions != '{}' AND created_at >= ?").all(since)) {
      const v = keyOf(parseTag(w.versions));
      if (v == null) continue;
      const a = bucket(v).avisos;
      a.n += 1;
      span(a, w.created_at);
      if (w.status === 'accepted') a.accepted += 1;
      else if (w.status === 'dismissed') a.dismissed += 1;
      else if (w.status === 'resolved') { if (w.resolved_by === 'ia') a.resolved_ia += 1; else a.resolved_self += 1; } else a.pending += 1;
      if (Number(w.snooze_count) > 0) a.snoozed += 1;
      if (undone.has(w.id)) a.undo_ia += 1;
    }
  }
  const runs = relevantAgent
    ? db.prepare("SELECT status, outcome, started_at, versions FROM runs WHERE agent_id = ? AND versions != '{}' AND started_at >= ?").all(relevantAgent, since)
    : db.prepare("SELECT status, outcome, started_at, versions FROM runs WHERE versions != '{}' AND started_at >= ?").all(since);
  for (const r of runs) {
    const v = keyOf(parseTag(r.versions));
    if (v == null) continue;
    const k = bucket(v).tickets;
    k.n += 1;
    span(k, r.started_at);
    if (r.status === 'failed') k.failed += 1;
    else if (r.outcome === 'good') k.good += 1;
    else if (r.outcome === 'bad') k.bad += 1;
    else k.unrated += 1;
  }
  const meta = new Map(db.prepare('SELECT id, author, note, created_at, active, activated_at FROM prompt_versions WHERE prompt_id = ?').all(t.promptId).map((v) => [v.id, v]));
  const versions = [...by.values()].map((b) => {
    const m = meta.get(b.version);
    return { ...b, label: b.version === 'f' ? 'De fábrica' : m ? `${new Date(m.activated_at ?? m.created_at).toLocaleString('es-ES')} · ${m.author}` : 'Versión borrada', active: m ? !!m.active : b.version === 'f' && !activeVersionId(db, t.promptId), note: m?.note ?? '', at: m?.activated_at ?? m?.created_at ?? 0 };
  }).sort((x, y) => x.at - y.at);
  // Antes y después del último cambio: la versión activa y la que estaba antes.
  const cur = activeVersionId(db, t.promptId) ?? 'f';
  const prevId = cur === 'f' ? null : (meta.get(cur) ? db.prepare('SELECT prev_active_id FROM prompt_versions WHERE id = ?').get(cur)?.prev_active_id : null) ?? 'f';
  return {
    target: { kind, id }, versions,
    compare: cur === 'f' ? null : { before: versions.find((v) => v.version === prevId) ?? { version: prevId, empty: true }, after: versions.find((v) => v.version === cur) ?? { version: cur, empty: true } },
  };
}
