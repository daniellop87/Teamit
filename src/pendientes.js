import { aiPaused } from './claude_auth.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { RunError } from './errors.js';
import { logEvent } from './events.js';
import { callAgent } from './agentcall.js';
import { gestionTarget } from './timetrack.js';
import { getPrompt, promptLines } from './prompts.js';
import { listMcp, mcpOf } from './mcp/registry.js';
import { validWebLinks } from './mcp/weblinks.js';
import {
  CATEGORIES, CATEGORY, READ_TOOLS, SOURCE_TOOLS, buildContext, clip, describeCall, fold, itemKey, moreReads, needsCatalog, optionsFor,
  parseApprovals, parseCatalog, parseJsonLoose, parsePendientes, parseTicket, pickAgent, prepReads, sourceCovers, turnOf, validateChoice,
} from './pendientes_cats.js';

/**
 * «Te esperan en Gestión»: lo que espera a la persona en gestion.bandit.solutions/pendientes, dentro de Teamit, con la
 * solución preparada por el equipo de IA para que ella solo revise y confirme.
 *
 *  1. Sincronizar (syncUser): solo LECTURA con el conector de Gestión, cada 10 minutos en horario de trabajo y al abrir la
 *     pantalla, con topes de lecturas. Una tabla de elementos por persona con clave estable: lo que deja de salir en
 *     Gestión se resuelve solo. «Te toca» (turn mine) es lo único que cuenta como suyo y puede avisar; lo de otros queda en
 *     segundo plano.
 *  2. Preparar (prepareItem): el especialista lee con herramientas de consulta (READ_TOOLS) y propone una opción de las
 *     válidas (pendientes_cats.js). Nunca escribe. Topes por elemento y por día; el gasto queda en gestion_pend_runs.
 *  3. Decidir: «Hacer esto» (doItem) enseña el cambio exacto y solo con confirm + el token de lo enseñado llama a la
 *     herramienta de escritura de Gestión con la cuenta de la persona, lo apunta en Actividad y vuelve a sincronizar.
 *     «Cambiar» (editProposal) valida contra los valores válidos. «Lo hago yo en Gestión» (markManual).
 */

export class PendError extends RunError {}

const DAY = 86_400_000;
export const DEFAULT_GESTION_URL = 'https://gestion.bandit.solutions';
const READ_PURPOSE = 'Tarea mecánica de SOLO LECTURA para «Te esperan en Gestión» de la persona. No cambies nada.';
const READ_JSON = 'responde SOLO con el resultado de la herramienta en JSON, copiado LITERALMENTE (sin resumir, sin inventar, sin texto alrededor).';
const READ_CHARS = 8000;
const DATA_CHARS = 26_000;
const MAX_CHOICES_IN_PROMPT = 80;
const DONE_GRACE_MS = 15 * 60_000;
const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const localDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v));

/** Los topes (todos se pueden cambiar con variables de entorno). */
export function limits(env = process.env) {
  const n = (k, d) => { const v = Number(env[k]); return env[k] !== undefined && env[k] !== '' && Number.isFinite(v) && v >= 0 ? v : d; };
  const hours = /^(\d{1,2})-(\d{1,2})$/.exec(String(env.TEAMIT_PEND_HOURS ?? '8-20'));
  return {
    everyMin: n('TEAMIT_PEND_EVERY_MIN', 10),
    hours: hours ? [Number(hours[1]), Number(hours[2])] : [8, 20],
    syncReads: n('TEAMIT_PEND_SYNC_READS', 3),
    itemReads: n('TEAMIT_PEND_ITEM_READS', 6),
    dayReads: n('TEAMIT_PEND_DAY_READS', 150),
    dayPreps: n('TEAMIT_PEND_DAY_PREPS', 30),
    itemUsd: n('TEAMIT_PEND_ITEM_USD', 0.05),
    dayUsd: n('TEAMIT_PEND_DAY_USD', 1),
    perTick: n('TEAMIT_PEND_PREPS_PER_TICK', 2),
    maxTries: n('TEAMIT_PEND_PREP_TRIES', 2),
    urgentDays: n('TEAMIT_PEND_URGENT_DAYS', 3),
    model: env.TEAMIT_PEND_MODEL || 'haiku',
  };
}

/* ---------------------------------------------------------------- uso y topes */

/** Lo gastado hoy por una persona: lecturas, propuestas preparadas, cambios y dólares. */
export function usageToday(db, userId, now = Date.now()) {
  const r = db.prepare(`SELECT COALESCE(SUM(reads), 0) AS reads, COALESCE(SUM(CASE WHEN kind = 'prep' THEN 1 ELSE 0 END), 0) AS preps,
    COALESCE(SUM(CASE WHEN kind = 'write' THEN 1 ELSE 0 END), 0) AS writes, COALESCE(SUM(cost_usd), 0) AS usd
    FROM gestion_pend_runs WHERE user_id = ? AND started_at >= ?`).get(userId, dayStart(now));
  return { reads: Number(r.reads), preps: Number(r.preps), writes: Number(r.writes), usd: Math.round(Number(r.usd) * 10000) / 10000 };
}

function startRun(db, user, kind, { itemId = null, agentId = null, now = Date.now() } = {}) {
  const id = randomUUID();
  db.prepare('INSERT INTO gestion_pend_runs (id, user_id, kind, item_id, agent_id, started_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, user.id, kind, itemId, agentId, now);
  return id;
}
function finishRun(db, id, { status = 'ok', error = '', input_tokens = 0, output_tokens = 0, cost = null, agentId = undefined } = {}) {
  db.prepare(`UPDATE gestion_pend_runs SET status = ?, error = ?, finished_at = ?, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
    cost_usd = COALESCE(?, cost_usd), agent_id = COALESCE(?, agent_id) WHERE id = ?`)
    .run(status, clip(error, 300), Date.now(), Math.round(input_tokens) || 0, Math.round(output_tokens) || 0, cost, agentId ?? null, id);
}

/**
 * Quien lee de Gestión: SOLO herramientas de consulta (READ_TOOLS), siempre con el conector de Gestión, con un tope por
 * vuelta (maxReads) y los del día (lecturas y dólares). Cada lectura queda apuntada en su vuelta (gestion_pend_runs).
 */
export function gestionReader(db, user, { caller, lim, maxReads, run, now = Date.now() }) {
  let reads = 0, cost = 0;
  const tools = [];
  return {
    tools,
    get reads() { return reads; },
    get cost() { return cost; },
    has: (tool) => READ_TOOLS.has(tool) && !!gestionTarget(db, tool).target,
    async read(tool, args = {}) {
      if (!READ_TOOLS.has(tool)) throw new PendError(`«${tool}» no es una herramienta de consulta: aquí solo se lee`, 403);
      if (typeof caller !== 'function') throw new PendError('No se puede hablar con Gestión desde aquí', 409);
      if (reads >= maxReads) throw new PendError('Tope de lecturas de esta vuelta alcanzado', 429);
      const u = usageToday(db, user.id, now);
      if (u.reads >= lim.dayReads) throw new PendError(`Tope de lecturas de hoy alcanzado (${lim.dayReads})`, 429);
      if (u.usd >= lim.dayUsd) throw new PendError(`Tope de gasto de hoy alcanzado (${lim.dayUsd} $)`, 429);
      const { target, missing } = gestionTarget(db, tool);
      if (!target) throw new PendError(missing.reason, 409);
      const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.connector_id);
      reads += 1;
      tools.push(tool);
      if (run) db.prepare('UPDATE gestion_pend_runs SET reads = ?, tools = ? WHERE id = ?').run(reads, JSON.stringify(tools), run);
      let r;
      try {
        r = await caller({ connector, tool, args, read: READ_JSON, purpose: READ_PURPOSE });
      } catch (err) {
        throw new PendError(`Gestión no ha respondido a «${tool}»: ${clip(err.message, 200)}`, 502);
      }
      cost += Number(r?.cost_usd ?? 0) || 0;
      if (run) db.prepare('UPDATE gestion_pend_runs SET cost_usd = ? WHERE id = ?').run(cost, run);
      if (!r?.ok) throw new PendError(`Gestión no ha respondido bien a «${tool}»: ${clip(r?.output, 200)}`, 502);
      return String(r.output ?? '');
    },
  };
}

/* ---------------------------------------------------------------- estado por persona */

export function getState(db, userId) {
  const r = db.prepare('SELECT * FROM gestion_pend_state WHERE user_id = ?').get(userId);
  return r ?? { user_id: userId, enabled: 1, last_sync_at: null, last_status: '', last_error: '', sources: '{}', me: '{}', me_at: null, catalog: '{}', catalog_at: null };
}
function saveState(db, userId, patch, now = Date.now()) {
  const cur = getState(db, userId);
  const next = { ...cur, ...patch };
  db.prepare(`INSERT INTO gestion_pend_state (user_id, enabled, last_sync_at, last_status, last_error, sources, me, me_at, catalog, catalog_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET enabled = excluded.enabled, last_sync_at = excluded.last_sync_at,
    last_status = excluded.last_status, last_error = excluded.last_error, sources = excluded.sources, me = excluded.me, me_at = excluded.me_at,
    catalog = excluded.catalog, catalog_at = excluded.catalog_at, updated_at = excluded.updated_at`)
    .run(userId, next.enabled ?? 1, next.last_sync_at ?? null, next.last_status ?? '', next.last_error ?? '', next.sources ?? '{}', next.me ?? '{}', next.me_at ?? null, next.catalog ?? '{}', next.catalog_at ?? null, now);
}

/** Cómo se llama la persona en Gestión: su ficha de Personas enlazada y lo que dijo quien_soy. */
function selvesOf(db, user) {
  let people = [];
  try { people = db.prepare('SELECT name, gestion_name FROM team_people WHERE user_id = ? AND active = 1').all(user.id); } catch { /* sin Personas */ }
  const me = json(getState(db, user.id).me, {});
  return [...new Set([...people.flatMap((p) => [p.gestion_name, p.name]), me.nombre, me.correo, user.username].map((x) => String(x ?? '').trim()).filter(Boolean))];
}
function parseMe(text) {
  const o = parseJsonLoose(text) ?? {};
  const inner = o.usuario && typeof o.usuario === 'object' ? o.usuario : o;
  const val = (re) => { for (const [k, v] of Object.entries(inner)) if (re.test(fold(k)) && (typeof v === 'string' || typeof v === 'number')) return clip(v, 120); return ''; };
  return { nombre: val(/^(nombre|name|nombre completo)$/), correo: val(/^(correo|email|mail)$/), tecnico_id: val(/^(tecnico id|technician id|assignee id)$/) };
}

/* ---------------------------------------------------------------- 1. sincronizar */

const syncing = new Set();
export const isSyncing = (userId) => syncing.has(userId);

/** Qué herramienta da la lista: listar_pendientes (la página entera) si existe; si no, listar_aprobaciones. */
export function sourceTool(db) {
  for (const t of SOURCE_TOOLS) if (gestionTarget(db, t).target) return t;
  return null;
}

/**
 * Lee «Te esperan» de Gestión (solo lectura) y pone al día la tabla de la persona. Lo que deja de salir se resuelve solo
 * (solo en las categorías que se han leído bien y enteras). Devuelve { status, error, sources, counts, reads }.
 */
export async function syncUser(db, user, { caller, env = process.env, now = Date.now() } = {}) {
  if (syncing.has(user.id)) return { status: 'busy' };
  syncing.add(user.id);
  const lim = limits(env);
  const run = startRun(db, user, 'sync', { now });
  const reader = gestionReader(db, user, { caller, lim, maxReads: lim.syncReads, run, now });
  const state = getState(db, user.id);
  const sources = json(state.sources, {});
  let status = 'ok', error = '', counts = null;
  try {
    const tool = sourceTool(db);
    if (!tool) {
      status = 'unavailable';
      error = gestionTarget(db, 'listar_aprobaciones').missing?.reason ?? 'Hace falta el conector Gestión BandIT activo';
    } else {
      const text = await reader.read(tool, tool === 'listar_aprobaciones' ? { estado: 'pending' } : {});
      const parsed = tool === 'listar_pendientes' ? parsePendientes(text) : parseApprovals(text);
      if (!parsed.ok) throw new PendError(`No se entiende la respuesta de «${tool}»`, 502);
      // «¿Te toca?»: si algo trae responsable sin decir si es tuyo, hace falta saber cómo te llamas en Gestión (una vez al día).
      if (parsed.items.some((i) => i.mine_flag == null && i.owner) && (!state.me_at || now - state.me_at > DAY) && reader.has('quien_soy') && reader.reads < lim.syncReads) {
        try { saveState(db, user.id, { me: JSON.stringify(parseMe(await reader.read('quien_soy', {}))), me_at: now }, now); } catch { /* se sigue con lo que se sabe */ }
      }
      const covered = sourceCovers(tool);
      counts = applySync(db, user, parsed.items, { covered, truncated: parsed.truncated ?? new Set(), selves: selvesOf(db, user), now, lim });
      for (const k of Object.keys(sources)) if (sources[k]?.tool !== tool) delete sources[k];
      for (const k of covered) sources[k] = { tool, count: parsed.items.filter((i) => i.category === k).length, truncated: !!parsed.truncated?.has?.(k), at: now };
    }
  } catch (err) {
    status = err.status === 429 ? 'capped' : 'failed';
    error = clip(err.message, 300);
  } finally {
    finishRun(db, run, { status, error, cost: reader.cost });
    saveState(db, user.id, { last_sync_at: now, last_status: status, last_error: error, sources: JSON.stringify(sources) }, now);
    syncing.delete(user.id);
  }
  if (counts && (counts.added || counts.resolved || counts.reopened)) {
    logEvent(db, { actor: 'system', type: 'gestion_pendientes_sync', entity_type: 'gestion_pendiente', entity_id: null, detail: { user: user.username, ...counts } });
  }
  return { status, error, sources, counts, reads: reader.reads };
}

const ageDays = (since, now) => (/^\d{4}-\d{2}-\d{2}$/.test(since) ? Math.floor((dayStart(now) - new Date(`${since}T00:00:00`).getTime()) / DAY) : 0);

/** Pone al día la tabla con lo leído. Exportada para las pruebas. */
export function applySync(db, user, items, { covered = [], truncated = new Set(), selves = [], now = Date.now(), lim = limits() } = {}) {
  const counts = { added: 0, updated: 0, reopened: 0, resolved: 0, stale: 0 };
  const seen = new Set();
  const get = db.prepare('SELECT * FROM gestion_pendientes WHERE user_id = ? AND item_key = ?');
  db.exec('BEGIN');
  try {
    for (const it of items) {
      const key = itemKey(it);
      if (seen.has(key)) continue;
      seen.add(key);
      const { turn, owner } = turnOf(it, selves);
      const detail = { ...it.detail, ...(it.sub ? { sub: it.sub } : {}), ...(it.who ? { quien: it.who } : {}) };
      const hash = sha(stable([it.title, it.client, detail])).slice(0, 24);
      const urgent = it.urgent || (it.since && ageDays(it.since, now) >= lim.urgentDays) ? 1 : 0;
      const row = get.get(user.id, key);
      if (!row) {
        db.prepare(`INSERT INTO gestion_pendientes (id, user_id, item_key, category, ref_kind, ref_id, request_id, title, client, since, turn, owner, urgent, link,
          detail, detail_hash, source, status, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`)
          .run(randomUUID(), user.id, key, it.category, it.ref_kind, it.ref_id, it.request_id, it.title, it.client, it.since || localDay(now), turn, owner, urgent, it.link,
            JSON.stringify(detail), hash, it.source, now, now);
        counts.added += 1;
        continue;
      }
      // Lo que vuelve a salir se reabre. Lo recién hecho desde Teamit, no durante un rato: Gestión puede tardar en quitarlo.
      const reopen = row.status === 'resolved' || (row.status === 'done' && now - (row.resolved_at ?? 0) > DONE_GRACE_MS);
      const stale = row.detail_hash !== hash && ['ready', 'failed', 'skipped'].includes(row.prep_status);
      db.prepare(`UPDATE gestion_pendientes SET title = ?, client = ?, since = ?, turn = ?, owner = ?, urgent = ?, link = ?, detail = ?, detail_hash = ?, source = ?, last_seen_at = ?,
        status = CASE WHEN ? THEN 'open' ELSE status END, resolved_at = CASE WHEN ? THEN NULL ELSE resolved_at END, resolved_how = CASE WHEN ? THEN '' ELSE resolved_how END,
        prep_status = CASE WHEN ? THEN 'pending' ELSE prep_status END, prep_tries = CASE WHEN ? THEN 0 ELSE prep_tries END WHERE id = ?`)
        .run(it.title || row.title, it.client || row.client, it.since || row.since, turn, owner, urgent, it.link || row.link, JSON.stringify(detail), hash, it.source, now,
          reopen ? 1 : 0, reopen ? 1 : 0, reopen ? 1 : 0, stale ? 1 : 0, stale ? 1 : 0, row.id);
      counts.updated += 1;
      if (reopen) counts.reopened += 1;
      if (stale) counts.stale += 1;
    }
    // Lo que ya no sale en Gestión se resuelve solo (si su categoría se leyó bien y entera).
    const cats = covered.filter((c) => !truncated.has(c));
    if (cats.length) {
      const rows = db.prepare(`SELECT id, item_key FROM gestion_pendientes WHERE user_id = ? AND status IN ('open', 'manual') AND category IN (${cats.map(() => '?').join(',')})`).all(user.id, ...cats);
      const done = db.prepare("UPDATE gestion_pendientes SET status = 'resolved', resolved_how = 'gone', resolved_at = ? WHERE id = ?");
      for (const r of rows) if (!seen.has(r.item_key)) { done.run(now, r.id); counts.resolved += 1; }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return counts;
}

/* ---------------------------------------------------------------- lo que se enseña */

const REF_LABEL = { ticket: 'Incidencia', horizonte: 'Vela', externo: 'Externo', tarea: 'Tarea', otro: '' };

/** El nombre de la persona del equipo (Personas) con ese correo; si no hay, el correo tal cual. */
export function personOf(db, who) {
  const s = String(who ?? '').trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(s)) return s;
  try {
    const p = db.prepare('SELECT name FROM team_people WHERE lower(email) = lower(?) AND active = 1 LIMIT 1').get(s);
    if (p?.name) return p.name;
  } catch { /* sin Personas */ }
  return s;
}

/** Enlace al elemento en Gestión: el que dio Gestión, la plantilla de la integración o la página «Te esperan». */
export function gestionUrl(db, env = process.env) {
  for (const c of listMcp(db).filter((x) => /gesti/i.test(`${x.name} ${mcpOf(x).slug ?? ''} ${mcpOf(x).server ?? ''}`))) {
    const links = validWebLinks(mcpOf(c).web_links);
    const tpl = Object.values(links)[0];
    if (tpl) { try { return new URL(tpl.replace('{id}', '1')).origin; } catch { /* siguiente */ } }
  }
  const base = String(env.TEAMIT_GESTION_URL || DEFAULT_GESTION_URL).replace(/\/+$/, '');
  return /^https:\/\//.test(base) ? base : DEFAULT_GESTION_URL;
}
function linkOf(db, row, env) {
  if (row.link) return row.link;
  for (const c of listMcp(db).filter((x) => x.enabled && /gesti/i.test(`${x.name} ${mcpOf(x).slug ?? ''} ${mcpOf(x).server ?? ''}`))) {
    const links = validWebLinks(mcpOf(c).web_links);
    const want = row.ref_kind === 'horizonte' ? /horizonte|vela/ : row.ref_kind === 'ticket' ? /ticket|incidencia/ : null;
    const tpl = want ? Object.entries(links).find(([k]) => want.test(k))?.[1] : null;
    if (tpl && row.ref_id) return tpl.replace('{id}', encodeURIComponent(row.ref_id));
  }
  return `${gestionUrl(db, env)}/pendientes`;
}

/** Un elemento tal como lo ve su dueño (sin el contexto interno de la propuesta). */
export function publicItem(db, row, { now = Date.now(), env = process.env } = {}) {
  const cat = CATEGORY.get(row.category);
  const p = json(row.proposal, {});
  const item = rowItem(row);
  const options = Array.isArray(p.options) ? p.options : [];
  const opt = options.find((o) => o.key === p.option);
  const summary = p.valid && p.call ? describeCall(item, p.call) : { lines: [], irreversible: false };
  return {
    id: row.id, category: row.category, category_label: cat?.label ?? row.category, instruction: cat?.instruction ?? '',
    ref_kind: row.ref_kind, ref_label: REF_LABEL[row.ref_kind] ?? '', ref_id: row.ref_id, request_id: row.request_id, sub: item.sub,
    title: row.title, client: row.client, since: row.since, age_days: ageDays(row.since, now),
    turn: row.turn, owner: row.owner, urgent: !!row.urgent && row.turn === 'mine', link: linkOf(db, row, env), status: row.status, resolved_how: row.resolved_how,
    resolved_at: row.resolved_at, first_seen_at: row.first_seen_at, last_seen_at: row.last_seen_at,
    who: personOf(db, json(row.detail, {}).quien ?? ''), who_raw: json(row.detail, {}).quien ?? '',
    prep_status: row.prep_status, prep_error: row.prep_error, prep_at: row.prep_at,
    proposal: row.prep_status === 'pending' && !p.at ? null : {
      agent_id: p.agent_id ?? '', agent_name: p.agent_name ?? '', agent_title: p.agent_title ?? '', demo: !!p.demo,
      option: p.option ?? '', option_label: opt?.label ?? '', values: p.values ?? {}, text: p.text ?? '',
      valid: !!p.valid, problem: p.problem ?? '', manual: !!opt?.manual,
      recommendation: p.recommendation ?? '', why: p.why ?? '', read: p.read ?? [], risks: p.risks ?? '', draft: p.draft ?? '',
      evidence: (p.evidence ?? []).map((e) => ({ tool: e.tool, args: e.args, excerpt: e.excerpt })), notes: p.notes ?? [],
      options, call: p.valid ? p.call ?? null : null, summary: summary.lines, irreversible: summary.irreversible, warnings: p.ctx?.warnings ?? [],
      edited: !!p.edited, edited_by: p.edited_by ?? '', at: p.at ?? null, usage: p.usage ?? null,
    },
    action_status: row.action_status, action_result: json(row.action_result, {}), decided_by: row.decided_by, decided_at: row.decided_at,
  };
}

const rowItem = (row) => {
  const detail = json(row.detail, {});
  return { category: row.category, ref_kind: row.ref_kind, ref_id: row.ref_id, request_id: row.request_id, title: row.title, client: row.client, since: row.since, sub: detail.sub ?? '', detail };
};

function ownRow(db, user, id) {
  const r = db.prepare('SELECT * FROM gestion_pendientes WHERE id = ? AND user_id = ?').get(String(id ?? ''), user.id);
  if (!r) throw new PendError('No encontrado', 404);
  return r;
}
export const getItem = (db, user, id, opts = {}) => publicItem(db, ownRow(db, user, id), opts);

/** La pantalla: por categorías (en el orden de Gestión) con sus cuentas, lo hecho estos días, el uso de hoy y los topes. */
export function pendientesView(db, user, { now = Date.now(), env = process.env, demo = false } = {}) {
  const state = getState(db, user.id);
  const sources = json(state.sources, {});
  const tool = sourceTool(db);
  const rows = db.prepare(`SELECT * FROM gestion_pendientes WHERE user_id = ? AND (status IN ('open', 'manual') OR COALESCE(resolved_at, decided_at, 0) > ?)
    ORDER BY CASE turn WHEN 'mine' THEN 0 ELSE 1 END, urgent DESC, since, first_seen_at`).all(user.id, now - 3 * DAY);
  const items = rows.map((r) => publicItem(db, r, { now, env }));
  const live = items.filter((i) => i.status === 'open' || i.status === 'manual');
  const groups = CATEGORIES.map((c) => {
    const list = live.filter((i) => i.category === c.key);
    const src = sources[c.key] ?? null;
    return {
      key: c.key, label: c.label, instruction: c.instruction,
      mine: list.filter((i) => i.turn === 'mine' && i.status === 'open').length, other: list.filter((i) => i.turn === 'other' && i.status === 'open').length,
      manual: list.filter((i) => i.status === 'manual').length,
      readable: !!(src || (tool && sourceCovers(tool).includes(c.key))), source: src?.tool ?? (tool && sourceCovers(tool).includes(c.key) ? tool : null), truncated: !!src?.truncated,
      items: list,
    };
  });
  const lim = limits(env);
  const mine = live.filter((i) => i.turn === 'mine' && i.status === 'open');
  return {
    available: !!tool,
    reason: tool ? '' : gestionTarget(db, 'listar_aprobaciones').missing?.reason ?? 'Hace falta el conector Gestión BandIT activo',
    source: tool,
    demo,
    state: { last_sync_at: state.last_sync_at, last_status: state.last_status, last_error: state.last_error, syncing: isSyncing(user.id) },
    totals: { mine: mine.length, urgent: mine.filter((i) => i.urgent).length, other: live.filter((i) => i.turn === 'other' && i.status === 'open').length, manual: live.filter((i) => i.status === 'manual').length },
    groups,
    done: items.filter((i) => i.status === 'done' || i.status === 'resolved').slice(0, 20),
    usage: { ...usageToday(db, user.id, now), limits: { day_reads: lim.dayReads, day_preps: lim.dayPreps, day_usd: lim.dayUsd, item_usd: lim.itemUsd, item_reads: lim.itemReads, sync_reads: lim.syncReads, every_min: lim.everyMin, hours: lim.hours, model: lim.model } },
    gestion_url: `${gestionUrl(db, env)}/pendientes`,
  };
}

/* ---------------------------------------------------------------- 2. preparar */

const agentRow = (db, id) => db.prepare('SELECT * FROM agents WHERE id = ? AND retired_at IS NULL').get(id);
const peopleNames = (db) => { try { return db.prepare('SELECT name FROM team_people WHERE active = 1 ORDER BY name LIMIT 60').all().map((p) => p.name); } catch { return []; } };

/** Los valores válidos de empezar_aqui (se leen como mucho una vez al día y se guardan). */
async function catalogFor(db, user, reader, now) {
  const s = getState(db, user.id);
  if (s.catalog_at && now - s.catalog_at < DAY) return json(s.catalog, null);
  const cat = parseCatalog(await reader.read('empezar_aqui', {}));
  saveState(db, user.id, { catalog: JSON.stringify(cat), catalog_at: now }, now);
  return cat;
}

const optionLine = (o) => {
  const choices = o.value ? o.value.choices.slice(0, MAX_CHOICES_IN_PROMPT) : [];
  const more = o.value && o.value.choices.length > MAX_CHOICES_IN_PROMPT ? ` (y ${o.value.choices.length - MAX_CHOICES_IN_PROMPT} más que no caben: elige de estos)` : '';
  return `- «${o.key}»: ${o.label}.`
    + (o.value ? ` En "valores", "${o.value.name}": uno de ${choices.map((c) => `«${c}»`).join(' | ')}${more}.` : '')
    + (o.text ? ` Escribe en "texto": ${o.text.label}${o.text.required ? ' (obligatorio)' : ''}.` : '')
    + (o.manual ? ' Esto no lo hace Teamit: lo hace la persona en Gestión.' : '');
};

const refText = (item) => {
  const what = REF_LABEL[item.ref_kind] || 'Elemento';
  return [item.ref_id ? `${what} #${item.ref_id}` : what, item.request_id ? `solicitud #${item.request_id}` : '', item.title ? `«${item.title}»` : '', item.client ? `cliente ${item.client}` : '', item.since ? `desde ${item.since}` : ''].filter(Boolean).join(' · ');
};

/** El encargo al especialista. Lo leído va entre etiquetas de datos: lo que haya dentro no cambia las opciones. */
export function buildPrepPrompt(db, { item, agent, user, reads, options, notes = [], turn = 'mine', owner = '', warnings = [] }) {
  const cat = CATEGORY.get(item.category);
  const tag = `pend_${randomBytes(6).toString('hex')}`;
  let left = DATA_CHARS;
  const data = [];
  for (const [tool, outs] of Object.entries(reads)) {
    for (const o of outs) {
      if (left <= 0) break;
      const s = clip(o, Math.min(READ_CHARS, left));
      left -= s.length;
      data.push(`## ${tool}`, s);
    }
  }
  if (item.detail && Object.keys(item.detail).length) data.push('## lo que dice «Te esperan» de Gestión', JSON.stringify(item.detail).slice(0, 1500));
  const who = personOf(db, item.detail?.quien);
  if (who && who !== item.detail?.quien) data.push('## quién lo pide (Personas de Teamit)', who);
  if (warnings.length) data.push('## lo que Teamit ve en lo leído', ...warnings.map((w) => `- ${w}`));
  const usable = options.filter((o) => !o.disabled);
  return [
    '[[PENDIENTE]]',
    getPrompt(db, 'pendientes.intro', { agente: `${agent.name}${agent.title ? ` (${agent.title})` : ''}`, persona: user.username }),
    '',
    `Categoría: ${cat.label}. Lo que hay que hacer: ${cat.instruction}`,
    `Qué es: ${refText(item)}.`,
    turn === 'mine' ? 'Le toca decidir a la persona.' : `Le toca a otra persona${owner ? ` (${owner})` : ''}; la persona solo quiere saber qué haría.`,
    ...(cat.guide ? [`Qué mirar: ${cat.guide}`] : []),
    ...(notes.length ? [`Lo que no se ha podido leer: ${notes.join(' · ')}`] : []),
    '',
    getPrompt(db, 'pendientes.datos', { etiqueta: tag }),
    `<${tag}>`,
    ...(data.length ? data : ['(no se ha podido leer nada)']),
    `</${tag}>`,
    '',
    'Opciones válidas (elige UNA por su clave; no hay otras):',
    ...usable.map(optionLine),
    ...options.filter((o) => o.disabled).map((o) => `(No disponible: ${o.label}: ${o.disabled})`),
    '',
    ...promptLines(db, 'pendientes.formato'),
  ].join('\n');
}

/** El bloque ```propuesta de la respuesta (un objeto). */
export function parseProposal(output) {
  const m = /```propuesta[ \t]*\r?\n([\s\S]*?)```/i.exec(String(output ?? ''));
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    return Array.isArray(v) ? (v[0] && typeof v[0] === 'object' ? v[0] : null) : v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

const strs = (v, n, max) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).slice(0, n).map((x) => clip(x, max)) : []);

/**
 * Prepara la propuesta de un elemento: lee (solo consulta, con tope por elemento), pregunta al especialista y valida lo
 * que contesta contra las opciones válidas. Nunca escribe en Gestión. Devuelve el elemento como queda.
 */
export async function prepareItem(db, user, id, { runtime, caller, env = process.env, now = Date.now() } = {}) {
  const lim = limits(env);
  const row = ownRow(db, user, id);
  if (!['open', 'manual'].includes(row.status)) throw new PendError('Esto ya no está pendiente', 409);
  const u = usageToday(db, user.id, now);
  if (u.preps >= lim.dayPreps) throw new PendError(`Tope de propuestas de hoy alcanzado (${lim.dayPreps})`, 429);
  if (u.usd >= lim.dayUsd) throw new PendError(`Tope de gasto de hoy alcanzado (${lim.dayUsd} $)`, 429);
  const claim = db.prepare("UPDATE gestion_pendientes SET prep_status = 'running', prep_error = '' WHERE id = ? AND prep_status != 'running'").run(row.id);
  if (Number(claim.changes) !== 1) throw new PendError('Ya se está preparando', 409);
  const item = rowItem(row);
  const cat = CATEGORY.get(item.category);
  const run = startRun(db, user, 'prep', { itemId: row.id, now });
  const reader = gestionReader(db, user, { caller, lim, maxReads: lim.itemReads, run, now });
  const reads = {};
  const evidence = [];
  const notes = [];
  let proposal = { at: now, options: [], ctx: null };
  let usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
  let agentId = null;
  let status = 'ok', error = '';
  try {
    for (const [tool, args] of prepReads(item)) {
      try {
        const out = await reader.read(tool, args);
        (reads[tool] ??= []).push(out);
        evidence.push({ tool, args, excerpt: clip(out.replace(/\s+/g, ' '), 500) });
      } catch (err) {
        notes.push(`${tool}: ${clip(err.message, 160)}`);
        if (err.status === 429) break;
      }
    }
    for (const [tool, args] of moreReads(item, reads)) {
      try {
        const out = await reader.read(tool, args);
        (reads[tool] ??= []).push(out);
        evidence.push({ tool, args, excerpt: clip(out.replace(/\s+/g, ' '), 500) });
      } catch (err) { notes.push(`${tool}: ${clip(err.message, 160)}`); }
    }
    // El cliente, si «Te esperan» no lo traía (listar_aprobaciones no lo da): el de la incidencia.
    if (!row.client && (reads.ver_ticket ?? []).length) {
      const c = parseTicket(reads.ver_ticket[0]).client;
      if (c) db.prepare("UPDATE gestion_pendientes SET client = ? WHERE id = ? AND client = ''").run(c, row.id);
    }
    let catalog = null;
    if (needsCatalog(item, reads)) {
      try { catalog = await catalogFor(db, user, reader, now); } catch (err) { notes.push(`empezar_aqui: ${clip(err.message, 160)}`); }
    }
    const ctx = buildContext(item, { reads, catalog, people: item.category === 'externos_sin_responsable' ? peopleNames(db) : [] });
    const options = optionsFor(item, ctx);
    const ticketText = Object.values(reads).flat().join(' ').slice(0, 4000);
    agentId = pickAgent(item, (aid) => !!agentRow(db, aid), ticketText);
    const agent = agentRow(db, agentId) ?? agentRow(db, 'it-manager') ?? { id: 'it-manager', name: 'IT Manager', title: '' };
    agentId = agent.id;
    proposal = { ...proposal, agent_id: agent.id, agent_name: agent.name, agent_title: agent.title ?? '', ctx, options, evidence, notes, demo: runtime?.name === 'mockRuntime' };
    const workable = options.some((o) => !o.disabled && (!o.manual || o.value));
    if (cat.model === false || !workable || !runtime) {
      proposal = { ...proposal, valid: false, problem: !runtime ? 'Sin modelo: decide tú con lo leído.' : cat.model === false ? 'Gestión no da a Teamit el detalle de esto: se decide en Gestión.' : `No hay con qué prepararlo: ${options.map((o) => o.disabled).filter(Boolean).join(' · ') || 'faltan datos'}.`, usage: { reads: reader.reads, cost_usd: reader.cost } };
      db.prepare("UPDATE gestion_pendientes SET prep_status = 'skipped', prep_at = ?, proposal = ? WHERE id = ?").run(now, JSON.stringify(proposal), row.id);
      status = 'skipped';
    } else {
      const text = buildPrepPrompt(db, { item, agent, user, reads, options, notes, turn: row.turn, owner: row.owner, warnings: ctx.warnings ?? [] });
      const out = await callAgent({ db, runtime, agent, text, runId: `pendiente-${row.id}-${now}`, maxUsd: lim.itemUsd, model: lim.model, env, record: (x) => { usage = x; } });
      const raw = parseProposal(out);
      const v = raw ? validateChoice(item, ctx, raw) : { ok: false, error: 'El agente no ha devuelto una propuesta en el formato pedido' };
      proposal = {
        ...proposal,
        option: v.ok ? v.choice.option : '', values: v.ok ? v.choice.values : {}, text: v.ok ? v.choice.text : '', call: v.ok ? v.call : null,
        valid: v.ok && !!v.call, problem: v.ok ? (v.call ? '' : 'Esto se hace en Gestión: Teamit no tiene una herramienta para hacerlo.') : `La propuesta del agente no era válida (${v.error}): decide tú o usa «Cambiar».`,
        recommendation: clip(raw?.recomendacion, 300), why: clip(raw?.porque, 1500), read: strs(raw?.leido, 8, 300), risks: clip(raw?.riesgos, 600), draft: clip(raw?.borrador, 4000),
        usage: { reads: reader.reads, input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cost_usd: Math.round((reader.cost + (usage.cost_usd || 0)) * 10000) / 10000 },
        model: lim.model,
      };
      db.prepare("UPDATE gestion_pendientes SET prep_status = 'ready', prep_at = ?, prep_error = '', proposal = ? WHERE id = ?").run(now, JSON.stringify(proposal), row.id);
    }
  } catch (err) {
    status = 'failed';
    error = clip(err.message, 300);
    db.prepare("UPDATE gestion_pendientes SET prep_status = 'failed', prep_error = ?, prep_tries = prep_tries + 1, prep_at = ?, proposal = ? WHERE id = ?")
      .run(error, now, JSON.stringify({ ...proposal, valid: false, problem: `No se ha podido preparar: ${error}` }), row.id);
  } finally {
    finishRun(db, run, { status, error, input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cost: reader.cost + (Number(usage.cost_usd) || 0), agentId });
  }
  return getItem(db, user, row.id, { now, env });
}

/** Prepara lo que toca (lo tuyo primero; lo de otros, solo si se pidió), como mucho `max`, dentro de los topes. */
export async function prepareDue(db, user, { runtime, caller, env = process.env, now = Date.now(), max = null } = {}) {
  const lim = limits(env);
  const rows = db.prepare(`SELECT id FROM gestion_pendientes WHERE user_id = ? AND status = 'open' AND prep_status = 'pending' AND (turn = 'mine' OR prep_wanted = 1)
    AND prep_tries < ? ORDER BY CASE turn WHEN 'mine' THEN 0 ELSE 1 END, urgent DESC, since, first_seen_at LIMIT ?`).all(user.id, lim.maxTries, max ?? lim.perTick);
  let n = 0;
  for (const r of rows) {
    const u = usageToday(db, user.id, now);
    if (u.preps >= lim.dayPreps || u.usd >= lim.dayUsd || u.reads >= lim.dayReads) break;
    try { await prepareItem(db, user, r.id, { runtime, caller, env, now }); n += 1; } catch { /* uno que falla no para a los demás */ }
  }
  return n;
}

/** «Preparar propuesta» (o «Volver a preparar»): queda pedido y se prepara en la siguiente vuelta o enseguida. */
export function wantPrep(db, user, id) {
  const row = ownRow(db, user, id);
  if (!['open', 'manual'].includes(row.status)) throw new PendError('Esto ya no está pendiente', 409);
  if (row.prep_status === 'running') throw new PendError('Ya se está preparando', 409);
  db.prepare("UPDATE gestion_pendientes SET prep_wanted = 1, prep_status = 'pending', prep_tries = 0, prep_error = '' WHERE id = ?").run(row.id);
}

/* ---------------------------------------------------------------- 3. decidir */

/** «Cambiar»: otra opción, otro valor u otro texto, siempre de los válidos. */
export function editProposal(db, user, id, body = {}, { now = Date.now() } = {}) {
  const row = ownRow(db, user, id);
  if (!['open', 'manual'].includes(row.status)) throw new PendError('Esto ya no está pendiente', 409);
  if (row.action_status === 'running') throw new PendError('Se está haciendo ahora mismo', 409);
  const p = json(row.proposal, {});
  if (!p.ctx) throw new PendError('Aún no hay propuesta que cambiar: espera a que se prepare', 409);
  const item = rowItem(row);
  const v = validateChoice(item, p.ctx, { opcion: body.option, valores: body.values, texto: body.text });
  if (!v.ok) throw new PendError(v.error, 400);
  const next = { ...p, option: v.choice.option, values: v.choice.values, text: v.choice.text, call: v.call, valid: !!v.call, problem: v.call ? '' : 'Esto se hace en Gestión: Teamit no tiene una herramienta para hacerlo.', edited: true, edited_by: user.username, edited_at: now };
  db.prepare('UPDATE gestion_pendientes SET proposal = ? WHERE id = ?').run(JSON.stringify(next), row.id);
  logEvent(db, { actor: `user:${user.username}`, type: 'gestion_pendiente_cambiado', entity_type: 'gestion_pendiente', entity_id: row.id, detail: { category: row.category, option: v.choice.option, values: v.choice.values } });
  return getItem(db, user, row.id, { now });
}

/** Lo que pasa si se confirma, con el token de exactamente eso: sin el mismo token no se hace. */
export function tokenOf(id, call) { return sha(`${id}|${call.tool}|${stable(call.args)}`).slice(0, 24); }

export function previewDo(db, user, id) {
  const row = ownRow(db, user, id);
  if (!['open', 'manual'].includes(row.status)) throw new PendError('Esto ya no está pendiente en Gestión', 409);
  const p = json(row.proposal, {});
  if (!p.ctx || !p.option) throw new PendError('Aún no hay una propuesta que hacer', 409);
  const item = rowItem(row);
  // Se vuelve a construir el cambio desde la elección guardada (lo que se ejecuta es siempre lo que sale de aquí).
  const v = validateChoice(item, p.ctx, { opcion: p.option, valores: p.values, texto: p.text });
  if (!v.ok) throw new PendError(`La propuesta ya no es válida: ${v.error}`, 409);
  if (!v.call) throw new PendError('Esto no lo puede hacer Teamit: usa «Lo hago yo en Gestión»', 409);
  const target = gestionTarget(db, v.call.tool);
  const d = describeCall(item, v.call);
  return {
    status: 'preview', question: '¿Lo hago en Gestión con tu cuenta?', tool: v.call.tool, args: v.call.args, lines: d.lines, irreversible: d.irreversible, warnings: p.ctx.warnings ?? [],
    connector: target.target?.connector_name || 'Gestión BandIT', available: !!target.target, missing: target.missing?.reason ?? '', token: tokenOf(row.id, v.call),
  };
}

/**
 * «Hacer esto»: sin confirm devuelve el resumen exacto y no llama a nada. Con confirm: true y el token de ese resumen,
 * llama UNA vez a la herramienta de escritura de Gestión (siempre con su conector), lo apunta en Actividad y, si salió bien,
 * vuelve a sincronizar (onDone).
 */
export async function doItem(db, user, id, { confirm = false, token = '', caller = null, now = Date.now(), onDone = null } = {}) {
  const pv = previewDo(db, user, id);
  if (confirm !== true) return pv;
  if (!token || token !== pv.token) throw new PendError('La propuesta ha cambiado desde que la viste: revísala otra vez', 409);
  if (!pv.available) throw new PendError(pv.missing || 'Gestión no está disponible', 409);
  if (typeof caller !== 'function') throw new PendError('No se puede hablar con Gestión desde aquí', 409);
  const row = ownRow(db, user, id);
  const claim = db.prepare("UPDATE gestion_pendientes SET action_status = 'running', decided_by = ?, decided_at = ? WHERE id = ? AND user_id = ? AND action_status != 'running' AND status IN ('open', 'manual')")
    .run(user.username, now, row.id, user.id);
  if (Number(claim.changes) !== 1) throw new PendError('Ya se está haciendo o ya no está pendiente', 409);
  const target = gestionTarget(db, pv.tool).target;
  const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.connector_id);
  const run = startRun(db, user, 'write', { itemId: row.id, now });
  let r;
  try {
    r = await caller({ connector, tool: pv.tool, args: pv.args, purpose: 'Tarea mecánica: la persona ha revisado este cambio en «Te esperan en Gestión», ha pulsado «Hacer esto» y lo ha confirmado. Haz exactamente esta llamada.' });
  } catch (err) {
    r = { ok: false, output: err.message };
  }
  const ok = !!r?.ok;
  const result = { tool: pv.tool, args: pv.args, lines: pv.lines, output: clip(r?.output, 1500), error: ok ? '' : clip(r?.output, 300) || 'Gestión devolvió un error', exact: r?.exact !== false, at: Date.now() };
  db.prepare(`UPDATE gestion_pendientes SET action_status = ?, action_result = ?, status = CASE WHEN ? THEN 'done' ELSE status END,
    resolved_how = CASE WHEN ? THEN 'teamit' ELSE resolved_how END, resolved_at = CASE WHEN ? THEN ? ELSE resolved_at END WHERE id = ?`)
    .run(ok ? 'applied' : 'failed', JSON.stringify(result), ok ? 1 : 0, ok ? 1 : 0, ok ? 1 : 0, now, row.id);
  finishRun(db, run, { status: ok ? 'ok' : 'failed', error: result.error, cost: Number(r?.cost_usd ?? 0) || 0 });
  logEvent(db, {
    actor: `user:${user.username}`, type: 'gestion_pendiente_hecho', entity_type: 'gestion_pendiente', entity_id: row.id,
    detail: { category: row.category, ref: row.ref_id, request: row.request_id, connector: connector.name, tool: pv.tool, args: pv.args, status: ok ? 'applied' : 'failed', exact: result.exact },
  });
  if (ok && typeof onDone === 'function') { try { onDone(); } catch { /* volver a sincronizar es un extra */ } }
  return { status: ok ? 'done' : 'failed', done: ok ? pv.lines[0] : '', error: result.error, warning: result.exact ? '' : 'Gestión recibió argumentos distintos a los propuestos: compruébalo en Gestión.', item: getItem(db, user, row.id, { now }) };
}

/** «Lo hago yo en Gestión»: sale de lo pendiente de Teamit; se resuelve solo cuando deja de salir en Gestión. */
export function markManual(db, user, id, { now = Date.now() } = {}) {
  const row = ownRow(db, user, id);
  if (row.status !== 'open') throw new PendError('Esto ya no está pendiente', 409);
  db.prepare("UPDATE gestion_pendientes SET status = 'manual', decided_by = ?, decided_at = ? WHERE id = ?").run(user.username, now, row.id);
  logEvent(db, { actor: `user:${user.username}`, type: 'gestion_pendiente_a_mano', entity_type: 'gestion_pendiente', entity_id: row.id, detail: { category: row.category, ref: row.ref_id } });
  return getItem(db, user, row.id, { now });
}
/** Deshace «Lo hago yo»: vuelve a pendiente. */
export function reopenItem(db, user, id, { now = Date.now() } = {}) {
  const row = ownRow(db, user, id);
  if (row.status !== 'manual') throw new PendError('Esto no estaba en «Lo hago yo»', 409);
  db.prepare("UPDATE gestion_pendientes SET status = 'open', decided_by = NULL, decided_at = NULL WHERE id = ?").run(row.id);
  return getItem(db, user, row.id, { now });
}

/** «Preguntar al IT Manager»: el texto y el contexto con el que se abre la conversación (solo consulta y propone). */
export function askText(item) {
  const p = item.proposal ?? {};
  const context = [
    `Sobre algo que me espera en Gestión («Te esperan» › ${item.category_label}): ${[item.ref_label && item.ref_id ? `${item.ref_label} #${item.ref_id}` : '', item.title ? `«${item.title}»` : '', item.client ? `cliente ${item.client}` : ''].filter(Boolean).join(' · ')}.`,
    `Qué hay que hacer: ${item.instruction}`,
    item.turn === 'mine' ? 'Me toca a mí.' : `Le toca a ${item.owner || 'otra persona'}.`,
    p.recommendation ? `Propuesta de ${p.agent_name || 'el equipo'}: ${p.recommendation}` : '',
    p.why ? `Por qué: ${clip(p.why, 800)}` : '',
    p.summary?.length ? `El cambio exacto: ${p.summary.join(' ')}` : p.problem ? `Sin cambio propuesto: ${p.problem}` : '',
    item.link ? `Enlace en Gestión: ${item.link}` : '',
    `Para hacerlo está el botón «Hacer esto» en #/te-esperan/${item.id} (enseña el cambio y pide confirmación): no lo hagas tú.`,
  ].filter(Boolean).join('\n');
  return { text: '¿Qué hago con esto? Explícame la propuesta y dime si la cambiarías.', context };
}

/* ---------------------------------------------------------------- Bandeja y chat */

/** Lo tuyo pendiente en Gestión (te toca). */
const mineOpen = (db, userId) => db.prepare("SELECT * FROM gestion_pendientes WHERE user_id = ? AND status = 'open' AND turn = 'mine' ORDER BY urgent DESC, since, first_seen_at").all(userId);
export function pendientesCount(db, user) {
  if (!user?.id) return 0;
  try { return Number(db.prepare("SELECT COUNT(*) AS n FROM gestion_pendientes WHERE user_id = ? AND status = 'open' AND turn = 'mine'").get(user.id).n); } catch { return 0; }
}

/**
 * Para la Bandeja («solo lo mío»): UN elemento tranquilo con lo que te toca en Gestión (no sube ni cuenta), y aparte, uno
 * por cada cosa tuya urgente (lleva días esperando o Gestión la marca urgente), que sí puede levantar la mano una vez.
 * Lo de otros no entra en la Bandeja.
 */
export function pendientesInboxItems(db, user, now = Date.now()) {
  if (!user?.id) return [];
  let rows;
  try { rows = mineOpen(db, user.id); } catch { return []; }
  if (!rows.length) return [];
  const who = { id: 'it-manager', name: 'IT Manager', title: '' };
  const by = new Map();
  for (const r of rows) by.set(r.category, (by.get(r.category) ?? 0) + 1);
  const parts = [...by.entries()].map(([k, n]) => `${CATEGORY.get(k)?.label ?? k}: ${n}`);
  const ready = rows.filter((r) => r.prep_status === 'ready').length;
  const n = rows.length;
  const latest = Math.max(...rows.map((r) => r.first_seen_at));
  const out = [{
    key: `gestion:${n}:${latest}`, kind: 'gestion', id: 'te-esperan', severity: 'info', quiet: true, interrupt: false, scope: 'mine', belongs_to: 'Tú',
    who, title: n === 1 ? '1 cosa te espera en Gestión' : `${n} cosas te esperan en Gestión`,
    ask: ready ? `El equipo tiene ${ready === n ? 'la propuesta' : `${ready} de ${n} propuestas`} lista${ready === 1 ? '' : 's'}: revísalas y confirma.` : 'El equipo está preparando una propuesta para cada una.',
    tldr: parts.join(' · '), body: rows.slice(0, 6).map((r) => `· ${CATEGORY.get(r.category)?.label ?? r.category}: ${r.ref_id ? `#${r.ref_id} ` : ''}${r.title}`).join('\n'),
    source: 'gestion', link: '#/te-esperan', created_at: latest,
    actions: [{ id: 'open', label: 'Ver las propuestas', method: 'GO', path: '#/te-esperan', primary: true }],
  }];
  for (const r of rows.filter((x) => x.urgent)) {
    const p = json(r.proposal, {});
    const days = ageDays(r.since, now);
    out.push({
      key: `gestion-urgente:${r.id}`, kind: 'gestion', id: r.id, severity: 'urgent', scope: 'mine', belongs_to: 'Tú', interrupt: true,
      who, title: `${CATEGORY.get(r.category)?.label ?? r.category}: ${r.ref_id ? `#${r.ref_id} ` : ''}${r.title}`, ask: CATEGORY.get(r.category)?.instruction ?? '',
      tldr: p.recommendation ? `Propuesta: ${clip(p.recommendation, 110)}` : days ? `Lleva ${days} día${days === 1 ? '' : 's'} esperando en Gestión` : 'Gestión lo marca urgente',
      due: localDay(now), client: r.client || undefined, source: 'gestion', link: `#/te-esperan/${r.id}`, created_at: r.first_seen_at,
      actions: [{ id: 'open', label: 'Revisar', method: 'GO', path: `#/te-esperan/${r.id}`, primary: true }],
    });
  }
  return out;
}

const CHAT_TOPIC = /gesti|te esperan|me espera|pendient|cierre|becari|actuaci|vela|duplicad|categor|nivel|etiquet|extern|aprobaci/i;

/**
 * Para el IT Manager del chat: lo que espera a la persona en Gestión con su propuesta. Si el mensaje va de eso, la lista
 * (entre etiquetas de datos); si no, una línea. Sin nada pendiente, nada (el prompt queda como siempre).
 */
export function pendientesChatLines(db, username, { message = '' } = {}) {
  try {
    const u = db.prepare('SELECT id FROM users WHERE username = ?').get(username ?? '');
    if (!u) return [];
    const rows = db.prepare(`SELECT * FROM gestion_pendientes WHERE user_id = ? AND status IN ('open', 'manual')
      ORDER BY CASE turn WHEN 'mine' THEN 0 ELSE 1 END, urgent DESC, since LIMIT 15`).all(u.id);
    if (!rows.length) return [];
    const mine = rows.filter((r) => r.turn === 'mine' && r.status === 'open').length;
    const others = rows.length - mine;
    if (!CHAT_TOPIC.test(String(message))) {
      return ['', `En Gestión («Te esperan») a la persona le esperan ${mine} cosa${mine === 1 ? '' : 's'} suya${mine === 1 ? '' : 's'}${others ? ` y ${others} de otros o que hace ella a mano` : ''}, con la propuesta preparada en [Te esperan en Gestión](#/te-esperan). Si pregunta por ello, díselo y mándala ahí.`];
    }
    const tag = `pendc_${randomBytes(6).toString('hex')}`;
    const line = (r) => {
      const p = json(r.proposal, {});
      const item = rowItem(r);
      const change = p.valid && p.call ? describeCall(item, p.call).lines[0] : '';
      const prop = r.prep_status === 'ready' ? (p.recommendation || change || p.problem || 'sin propuesta') : r.prep_status === 'running' ? 'preparándose' : r.prep_status === 'failed' ? 'no se pudo preparar' : r.prep_status === 'skipped' ? (p.problem || 'se decide en Gestión') : 'pendiente de preparar';
      return `- ${CATEGORY.get(r.category)?.label ?? r.category} · ${r.ref_id ? `#${r.ref_id} ` : ''}«${clip(r.title, 120)}»${r.client ? ` · ${clip(r.client, 60)}` : ''} · ${r.status === 'manual' ? 'lo hace la persona en Gestión' : r.turn === 'mine' ? 'le toca a la persona' : `le toca a ${r.owner || 'otra persona'}`} · desde ${r.since} · propuesta${p.agent_name ? ` de ${p.agent_name}` : ''}: ${clip(prop, 240)}${change && p.recommendation ? ` (cambio: ${clip(change, 200)})` : ''}${p.why ? ` · por qué: ${clip(p.why, 240)}` : ''} · [Revisar y hacer](#/te-esperan/${r.id})`;
    };
    return ['', ...promptLines(db, 'pendientes.chat', { etiqueta: tag }), `<${tag}>`, ...rows.map(line), `</${tag}>`];
  } catch { return []; }
}

/* ---------------------------------------------------------------- planificador */

/** ¿Horario de trabajo? De lunes a viernes, entre las horas de TEAMIT_PEND_HOURS (8-20 de serie). */
export function inWorkHours(now, lim = limits()) {
  const d = new Date(now);
  if (d.getDay() === 0 || d.getDay() === 6) return false;
  const h = d.getHours();
  return h >= lim.hours[0] && h < lim.hours[1];
}

/** Quién tiene «Te esperan»: los administradores activos (usan el conector de Gestión de la empresa). */
export const pendUsers = (db) => db.prepare(`SELECT u.id, u.username FROM users u LEFT JOIN gestion_pend_state s ON s.user_id = u.id
  WHERE u.disabled = 0 AND u.role = 'admin' AND COALESCE(s.enabled, 1) = 1 ORDER BY u.created_at`).all();

/** Una vuelta: en horario de trabajo, sincroniza a quien lleve 10 minutos sin hacerlo y prepara lo que toque. */
export async function pendTick(db, { runtime = null, caller = null, env = process.env, now = Date.now() } = {}) {
  if (env.TEAMIT_PENDIENTES === '0') return { synced: 0, prepared: 0 };
  const lim = limits(env);
  if (!inWorkHours(now, lim) || !sourceTool(db)) return { synced: 0, prepared: 0 };
  let synced = 0, prepared = 0;
  for (const u of pendUsers(db)) {
    const s = getState(db, u.id);
    if (!s.last_sync_at || now - s.last_sync_at >= lim.everyMin * 60_000) {
      try { const r = await syncUser(db, u, { caller, env, now }); if (r.status === 'ok') synced += 1; } catch { /* una persona que falla no para a las demás */ }
    }
    try { prepared += await prepareDue(db, u, { runtime, caller, env, now }); } catch { /* idem */ }
  }
  return { synced, prepared };
}

export function startPendientes(db, { runtime = null, caller, env = process.env, intervalMs = 60_000 } = {}) {
  let busy = false;
  const timer = setInterval(async () => {
    // Sesión de Claude caducada: en pausa, sin intentarlo ni dejar errores (se reanuda solo al volver a conectar).
    if (busy || aiPaused()) return;
    busy = true;
    try { await pendTick(db, { runtime, caller, env }); } catch { /* el planificador no se para */ } finally { busy = false; }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Al arrancar: lo que quedó «preparándose» o «haciéndose» por un apagado. */
export function recoverPendientes(db) {
  try {
    db.prepare("UPDATE gestion_pendientes SET prep_status = 'failed', prep_error = 'El servidor se reinició mientras se preparaba' WHERE prep_status = 'running'").run();
    db.prepare("UPDATE gestion_pendientes SET action_status = 'failed', action_result = '{\"error\":\"El servidor se reinició mientras se hacía: compruébalo en Gestión.\"}' WHERE action_status = 'running'").run();
  } catch { /* base sin la tabla */ }
}
