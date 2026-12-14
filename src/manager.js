// «El Manager digiere»: aplica la clasificación de src/manager_triage.js a cada aviso, guarda lo que haría («Voy a hacer: …»,
// con el porqué y los datos que miró) y lo enseña en el «Parte del día». Lo que la persona contesta le enseña:
//
//   Hazlo              → lo hace ahora (lo de Gestión, con su confirmación de siempre) y refuerza la regla que se aplicó.
//   Hazlo siempre así  → lo hace y deja una regla («me lo propone») para ese tipo de situación y cliente.
//   Así no             → cómo lo haría ella (texto libre) y para qué: este caso, este cliente o siempre. Crea o actualiza la
//                        regla (nunca una repetida) y vuelve a pensar lo pendiente con lo aprendido.
//   Ignorar            → lo descarta.
//   Bien hecho / Deshacer en lo que ya hizo.
//
// «Modo aprendizaje» (de serie): no ejecuta nada por su cuenta; solo lee, piensa y propone. Una regla pasa a «lo hace y me
// informa» solo cuando la persona dice que sí a «¿Lo hago solo a partir de ahora?», que se le pregunta tras OFFER_VOTES
// confirmaciones. Lo que escribe en Gestión o toca credenciales o el tenant nunca se hace solo.
import { randomUUID } from 'node:crypto';
import { CLASSES, CLASS_LABELS, MODES, MODE_LABELS, OFFER_VOTES, SITUATIONS, fold, gestionRefOf, neverAuto, triageItem } from './manager_triage.js';
import { selfNames } from './avisos_same.js';
import { watchKind } from './avisos_scope.js';
import { startTickets } from './dispatch.js';
import { logEvent } from './events.js';
import { getPrompt } from './prompts.js';
import { cleanLink, gestionItemUrl, gestionTemplates, normOrigin } from './mcp/weblinks.js';
import { resolveActions } from './watch_catalog.js';
import { avisoContext, dismissItem } from './watch.js';
import { actOnItem, gestionCall } from './watch_act.js';

export class ManagerError extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const DAY = 86_400_000;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// El planificador de tareas (para poner en cola lo que se encarga a un agente). Lo fija el servidor al arrancar.
let workerRef = null;
export const useManagerWorker = (w) => { workerRef = w ?? null; };

const uidOf = (db, user) => user?.id ?? db.prepare('SELECT id FROM users WHERE username = ?').get(user?.username ?? '')?.id ?? null;
const userRow = (db, user) => {
  const id = uidOf(db, user);
  return id ? db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) : null;
};

/* ------------------------------------------------------------------ ajustes */

export const DEFAULTS = Object.freeze({ max_interrupts: 5, briefing_times: ['09:00'], calm: false, training: true });

export function managerSettings(db, user) {
  const id = uidOf(db, user);
  const r = id ? db.prepare('SELECT * FROM manager_settings WHERE user_id = ?').get(id) : null;
  const times = json(r?.briefing_times, null);
  return {
    max_interrupts: Number.isInteger(r?.max_interrupts) ? r.max_interrupts : DEFAULTS.max_interrupts,
    briefing_times: Array.isArray(times) && times.length ? times.filter((t) => HHMM.test(t)).sort() : [...DEFAULTS.briefing_times],
    calm: r ? r.calm === 1 : DEFAULTS.calm,
    calm_since: r?.calm_since ?? null,
    training: r ? r.training !== 0 : DEFAULTS.training,
  };
}

export function saveManagerSettings(db, user, patch = {}, now = Date.now()) {
  const id = uidOf(db, user);
  if (!id) throw new ManagerError('Usuario no encontrado', 404);
  const next = { ...managerSettings(db, { id }) };
  if (patch.max_interrupts !== undefined) {
    const n = Number(patch.max_interrupts);
    if (!Number.isInteger(n) || n < 0 || n > 50) throw new ManagerError('El máximo de interrupciones va de 0 a 50 al día');
    next.max_interrupts = n;
  }
  if (patch.briefing_times !== undefined) {
    const list = Array.isArray(patch.briefing_times) ? [...new Set(patch.briefing_times.map(String))] : [];
    if (!list.length || list.length > 3 || list.some((t) => !HHMM.test(t))) throw new ManagerError('El parte va a una, dos o tres horas, como HH:MM (p. ej. 09:00)');
    next.briefing_times = list.sort();
  }
  if (patch.calm !== undefined) { next.calm = !!patch.calm; next.calm_since = next.calm ? (managerSettings(db, { id }).calm ? next.calm_since : now) : null; }
  if (patch.training !== undefined) next.training = !!patch.training;
  db.prepare(`INSERT INTO manager_settings (user_id, max_interrupts, briefing_times, calm, calm_since, training, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET max_interrupts = excluded.max_interrupts, briefing_times = excluded.briefing_times, calm = excluded.calm,
      calm_since = excluded.calm_since, training = excluded.training, updated_at = excluded.updated_at`)
    .run(id, next.max_interrupts, JSON.stringify(next.briefing_times), next.calm ? 1 : 0, next.calm_since, next.training ? 1 : 0, now);
  return next;
}

/* ------------------------------------------------------------------ «Qué vigilo»: modos */

/** El modo de serie: las vigilancias del equipo, solo resumen; las «Mis …», actúa y me informa. */
export const defaultMode = (w) => (watchKind(w) === 'team' ? 'summary' : 'act');
export const modeOf = (w) => (w?.enabled === 0 ? 'off' : MODES.includes(w?.mode) ? w.mode : defaultMode(w));
const clientKey = (c) => fold(c).replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);

export function clientModes(db, watchId) {
  return db.prepare('SELECT client, client_key, mode FROM watch_client_modes WHERE watch_id = ? ORDER BY client').all(watchId);
}

/** Cambia el modo de una vigilancia (o de un cliente dentro de ella) y su «Modo aprendizaje». mode null = el de serie. */
export function setWatchMode(db, user, watchId, { mode, client, training } = {}, now = Date.now()) {
  const w = db.prepare('SELECT * FROM watches WHERE id = ?').get(watchId);
  if (!w || w.created_by !== user.username) throw new ManagerError('Vigilancia no encontrada', 404);
  if (mode !== undefined && mode !== null && !MODES.includes(mode)) throw new ManagerError('El modo es act, summary, ask u off');
  if (client !== undefined && client !== null && client !== '') {
    const key = clientKey(client);
    if (!key) throw new ManagerError('Falta el cliente');
    if (mode === null || mode === undefined) db.prepare('DELETE FROM watch_client_modes WHERE watch_id = ? AND client_key = ?').run(watchId, key);
    else db.prepare(`INSERT INTO watch_client_modes (watch_id, client_key, client, mode, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (watch_id, client_key) DO UPDATE SET mode = excluded.mode, client = excluded.client, updated_at = excluded.updated_at`).run(watchId, key, clip(client, 80), mode, now);
  } else if (mode !== undefined) {
    // Apagado: deja de revisarse. Cualquier otro modo la vuelve a encender.
    db.prepare('UPDATE watches SET mode = ?, enabled = ?, updated_at = ? WHERE id = ?').run(mode === 'off' ? 'off' : mode, mode === 'off' ? 0 : 1, now, watchId);
  }
  if (training !== undefined) db.prepare('UPDATE watches SET training = ? WHERE id = ?').run(training === null ? null : training ? 1 : 0, watchId);
  logEvent(db, { actor: `user:${user.username}`, type: 'manager_watch_mode', entity_type: 'watch', entity_id: watchId, detail: { mode: mode ?? null, client: client ?? null, training: training ?? undefined } });
  return watchView(db, db.prepare('SELECT * FROM watches WHERE id = ?').get(watchId), now);
}

function weekCounts(db, watchId, now) {
  const out = { total: 0, act: 0, delegate: 0, batch: 0, inform: 0, decide: 0, sin_tratar: 0 };
  for (const r of db.prepare('SELECT triage, COUNT(*) AS n FROM watch_items WHERE watch_id = ? AND created_at >= ? GROUP BY triage').all(watchId, now - 7 * DAY)) {
    out.total += Number(r.n);
    if (r.triage) out[r.triage] += Number(r.n); else out.sin_tratar += Number(r.n);
  }
  return out;
}

export function watchView(db, w, now = Date.now()) {
  return {
    id: w.id, name: w.name, kind: watchKind(w), enabled: !!w.enabled, interval_minutes: w.interval_minutes,
    mode: modeOf(w), mode_set: MODES.includes(w.mode), mode_default: defaultMode(w),
    training: w.training === 0 ? false : w.training === 1 ? true : null,
    clients: clientModes(db, w.id), week: weekCounts(db, w.id, now),
  };
}

/* ------------------------------------------------------------------ contexto */

export function triageContext(db, user, now = Date.now()) {
  const u = userRow(db, user) ?? user;
  const selves = selfNames(db, u);
  let people = [];
  try { people = db.prepare('SELECT name FROM team_people WHERE active = 1').all().map((r) => r.name).filter(Boolean); } catch { /* sin Personas */ }
  const rows = db.prepare("SELECT id, name FROM agents WHERE retired_at IS NULL AND kind != 'sub'").all();
  return { user: u, selves, people, agents: new Set(rows.map((r) => r.id)), agentName: new Map(rows.map((r) => [r.id, r.name])), settings: managerSettings(db, u), now };
}

const itemRow = (db, id) => db.prepare(`SELECT i.*, w.name AS watch_name, w.kind AS watch_kind, w.mode AS watch_mode, w.enabled AS watch_enabled,
  w.training AS watch_training, w.created_by, w.project_id FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE i.id = ?`).get(id);
const ownRow = (db, id, user) => {
  const r = itemRow(db, id);
  if (!r || r.created_by !== user.username) throw new ManagerError('Aviso no encontrado', 404);
  return r;
};

/* ------------------------------------------------------------------ «Cómo actúo yo»: reglas */

const ownerKey = (o) => (o === 'other' ? 'other' : 'mine');

/** La regla viva que encaja: la del cliente primero, después la de todos los clientes. */
export function findRule(db, uid, situation, client, owner) {
  const ck = clientKey(client);
  const q = db.prepare("SELECT * FROM manager_rules WHERE user_id = ? AND situation = ? AND client_key = ? AND owner = ? AND state != 'revoked'");
  return (ck ? q.get(uid, situation, ck, ownerKey(owner)) : null) ?? q.get(uid, situation, '', ownerKey(owner)) ?? null;
}

/**
 * Crea o actualiza la regla de (situación, cliente, de quién). Una corrección que contradice la regla la cambia (y su confianza
 * vuelve a 1); una confirmación de lo mismo la sube. Devuelve la regla.
 */
export function teachRule(db, uid, { situation, client = '', owner = 'mine', action, agent = null, explanation = null, example = '', correction = false }, now = Date.now()) {
  if (!SITUATIONS[situation]) throw new ManagerError('Situación desconocida');
  if (!CLASSES.includes(action)) throw new ManagerError('Acción desconocida');
  const ck = clientKey(client);
  const cur = db.prepare('SELECT * FROM manager_rules WHERE user_id = ? AND situation = ? AND client_key = ? AND owner = ?').get(uid, situation, ck, ownerKey(owner));
  const text = explanation == null ? null : clip(explanation, 600);
  if (!cur) {
    const id = randomUUID();
    db.prepare(`INSERT INTO manager_rules (id, user_id, situation, client_key, client, owner, action, agent, explanation, example, confidence, state,
      last_correction, last_correction_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'propose', ?, ?, ?, ?)`)
      .run(id, uid, situation, ck, ck ? clip(client, 80) : '', ownerKey(owner), action, agent, text ?? '', clip(example, 200), correction ? text ?? '' : '', correction ? now : null, now, now);
    return db.prepare('SELECT * FROM manager_rules WHERE id = ?').get(id);
  }
  const same = cur.action === action && (action !== 'delegate' || !agent || cur.agent === agent);
  const confidence = same && !correction ? cur.confidence + 1 : 1;
  // Una regla que ya se hacía sola y se corrige vuelve a «me lo propone».
  let state = cur.state === 'revoked' ? 'propose' : cur.state;
  if (!same || correction) state = 'propose';
  if (state === 'propose' && confidence >= OFFER_VOTES && !neverAuto({ action, situation })) state = 'offered';
  db.prepare(`UPDATE manager_rules SET action = ?, agent = ?, explanation = ?, example = ?, confidence = ?, state = ?, last_correction = ?, last_correction_at = ?,
    updated_at = ? WHERE id = ?`).run(action, action === 'delegate' ? (agent ?? cur.agent) : null, text ?? cur.explanation, clip(example, 200) || cur.example, confidence, state,
    correction ? text ?? '' : cur.last_correction, correction ? now : cur.last_correction_at, now, cur.id);
  return db.prepare('SELECT * FROM manager_rules WHERE id = ?').get(cur.id);
}

/** Una confirmación («Hazlo», «Bien hecho») de la regla que se aplicó: sube su confianza y, a las OFFER_VOTES, pregunta. */
export function reinforceRule(db, uid, ruleId, now = Date.now()) {
  const r = ruleId ? db.prepare("SELECT * FROM manager_rules WHERE id = ? AND user_id = ? AND state != 'revoked'").get(ruleId, uid) : null;
  if (!r) return null;
  const confidence = r.confidence + 1;
  const state = r.state === 'propose' && confidence >= OFFER_VOTES && !neverAuto(r) ? 'offered' : r.state;
  db.prepare('UPDATE manager_rules SET confidence = ?, state = ?, updated_at = ? WHERE id = ?').run(confidence, state, now, r.id);
  return db.prepare('SELECT * FROM manager_rules WHERE id = ?').get(r.id);
}

/** «¿Lo hago solo a partir de ahora?»: sí → lo hace y te informa; no → te lo sigue proponiendo (y vuelve a contar). */
export function graduateRule(db, user, id, yes, now = Date.now()) {
  const uid = uidOf(db, user);
  const r = db.prepare('SELECT * FROM manager_rules WHERE id = ? AND user_id = ?').get(id, uid);
  if (!r || r.state === 'revoked') throw new ManagerError('Regla no encontrada', 404);
  if (yes && neverAuto(r)) throw new ManagerError('Lo que escribe en Gestión o toca credenciales te lo sigo proponiendo siempre', 409);
  db.prepare('UPDATE manager_rules SET state = ?, confidence = ?, updated_at = ? WHERE id = ?').run(yes ? 'auto' : 'propose', yes ? r.confidence : 0, now, id);
  logLine(db, uid, { kind: 'rule', title: `${yes ? 'Lo hará solo' : 'Te lo seguirá proponiendo'}: ${ruleSentence(db, r)}`, rule_id: id }, now);
  return publicRule(db, db.prepare('SELECT * FROM manager_rules WHERE id = ?').get(id));
}

export function updateRule(db, user, id, patch = {}, now = Date.now()) {
  const uid = uidOf(db, user);
  const r = db.prepare('SELECT * FROM manager_rules WHERE id = ? AND user_id = ?').get(id, uid);
  if (!r) throw new ManagerError('Regla no encontrada', 404);
  const next = { ...r };
  if (patch.action !== undefined) { if (!CLASSES.includes(patch.action)) throw new ManagerError('Acción desconocida'); next.action = patch.action; }
  if (patch.agent !== undefined) {
    if (patch.agent && !db.prepare('SELECT 1 AS x FROM agents WHERE id = ? AND retired_at IS NULL').get(patch.agent)) throw new ManagerError('Agente no encontrado', 404);
    next.agent = patch.agent || null;
  }
  if (patch.explanation !== undefined) next.explanation = clip(patch.explanation, 600);
  if (patch.state !== undefined) {
    if (!['propose', 'auto', 'revoked'].includes(patch.state)) throw new ManagerError('Estado no válido');
    if (patch.state === 'auto' && neverAuto(next)) throw new ManagerError('Lo que escribe en Gestión o toca credenciales te lo sigo proponiendo siempre', 409);
    next.state = patch.state;
  }
  if (next.state === 'auto' && neverAuto(next)) next.state = 'propose';
  db.prepare('UPDATE manager_rules SET action = ?, agent = ?, explanation = ?, state = ?, updated_at = ? WHERE id = ?')
    .run(next.action, next.action === 'delegate' ? next.agent : null, next.explanation, next.state, now, id);
  return publicRule(db, db.prepare('SELECT * FROM manager_rules WHERE id = ?').get(id));
}

const ACTION_TEXT = { act: 'lo sigo yo', delegate: 'lo encargo a un agente', batch: 'te propongo el cambio en Gestión', inform: 'solo te lo cuento', decide: 'te lo pregunto' };
export const STATE_LABELS = { propose: 'Me lo propone', offered: 'Pregunta si lo hace solo', auto: 'Lo hace y me informa', revoked: 'Retirada' };

function ruleSentence(db, r) {
  const agent = r.agent ? db.prepare('SELECT name FROM agents WHERE id = ?').get(r.agent)?.name ?? r.agent : '';
  const act = r.action === 'delegate' && agent ? `lo encargo a ${agent}` : ACTION_TEXT[r.action];
  return `${SITUATIONS[r.situation] ?? r.situation}${r.client ? ` de ${r.client}` : ''}${r.owner === 'other' ? ' (de otra persona)' : ''}: ${act}`;
}

export function publicRule(db, r) {
  return {
    id: r.id, situation: r.situation, situation_label: SITUATIONS[r.situation] ?? r.situation, client: r.client, scope: r.client ? 'client' : 'always',
    owner: r.owner, action: r.action, action_label: CLASS_LABELS[r.action], agent: r.agent, agent_name: r.agent ? db.prepare('SELECT name FROM agents WHERE id = ?').get(r.agent)?.name ?? r.agent : '',
    explanation: r.explanation, example: r.example, confidence: r.confidence, state: r.state, state_label: STATE_LABELS[r.state],
    can_auto: !neverAuto(r), uses: r.uses, last_used_at: r.last_used_at, last_correction: r.last_correction, last_correction_at: r.last_correction_at,
    sentence: ruleSentence(db, r), created_at: r.created_at, updated_at: r.updated_at,
  };
}

export function listRules(db, user, { all = false } = {}) {
  const uid = uidOf(db, user);
  return db.prepare(`SELECT * FROM manager_rules WHERE user_id = ? ${all ? '' : "AND state != 'revoked'"} ORDER BY CASE state WHEN 'offered' THEN 0 WHEN 'auto' THEN 1 WHEN 'propose' THEN 2 ELSE 3 END, updated_at DESC`)
    .all(uid).map((r) => publicRule(db, r));
}

/** Lo enseñado, para los prompts del Manager (revisiones) y de los agentes (encargos). Solo lo que encaja si se dice la situación. */
export function teachingLines(db, username, { situation = null, client = '' } = {}) {
  const uid = db.prepare('SELECT id FROM users WHERE username = ?').get(username)?.id;
  if (!uid) return [];
  const ck = clientKey(client);
  const rows = db.prepare("SELECT * FROM manager_rules WHERE user_id = ? AND state != 'revoked' ORDER BY confidence DESC, updated_at DESC LIMIT 40").all(uid)
    .filter((r) => (!situation || r.situation === situation) && (!ck || !r.client_key || r.client_key === ck)).slice(0, 15);
  if (!rows.length) return [];
  return [getPrompt(db, 'manager.ensenado.intro', { persona: username }),
    ...rows.map((r) => `- ${ruleSentence(db, r)}${r.explanation ? `. Cómo lo hace: ${r.explanation}` : ''}${r.example ? ` (p. ej. «${r.example}»)` : ''}`)];
}

/* ------------------------------------------------------------------ el registro «Lo que ha hecho el Manager» */

function logLine(db, uid, { item = null, kind, title, detail = '', rule_id = null, ticket_ids = [], undo = false }, now = Date.now()) {
  const id = randomUUID();
  db.prepare(`INSERT INTO manager_log (id, user_id, item_id, kind, title, detail, client, watch_id, rule_id, ticket_ids, undo, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, uid, item?.id ?? null, kind, clip(title, 300), clip(detail, 600), clip(json(item?.brief, {})?.client ?? '', 80),
    item?.watch_id ?? null, rule_id, JSON.stringify(ticket_ids), undo ? 1 : 0, now);
  return id;
}

export const LOG_KINDS = { handled: 'Lo siguió él', delegated: 'Encargado a un agente', informed: 'Solo informado', gestion: 'Cambio en Gestión', ignored: 'Ignorado', corrected: 'Corregido por ti', rule: 'Regla', undone: 'Deshecho' };

export function listLog(db, user, { kind = null, limit = 200 } = {}) {
  const uid = uidOf(db, user);
  return db.prepare(`SELECT * FROM manager_log WHERE user_id = ? AND (? IS NULL OR kind = ?) ORDER BY created_at DESC LIMIT ?`)
    .all(uid, kind, kind, Math.min(Math.max(Number(limit) || 200, 1), 500)).map((l) => {
      const ids = json(l.ticket_ids, []);
      const tickets = ids.map((t) => db.prepare('SELECT id, title, status, assignee_id FROM tickets WHERE id = ?').get(t)).filter(Boolean);
      // Un encargo que el agente ya ha empezado no se deshace desde aquí (se cancela desde el Tablero).
      const started = ids.some((t) => db.prepare('SELECT 1 AS x FROM runs WHERE ticket_id = ?').get(t) || db.prepare("SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status = 'running'").get(t));
      return { ...l, ticket_ids: ids, tickets, kind_label: LOG_KINDS[l.kind] ?? l.kind, undo: !!l.undo && !l.undone_at && !started, started: !!started, good: !!l.good,
        can_good: ['delegated', 'handled', 'informed', 'gestion'].includes(l.kind) && !l.undone_at };
    });
}

/* ------------------------------------------------------------------ pensar qué haría con un aviso */

const NOUN = { correo: 'el correo', mensaje: 'el mensaje', incidencia: 'la incidencia', reunion: 'la reunión', tarea: 'la tarea', proyecto: 'el proyecto', documento: 'el documento' };

/** Lo que miró: los datos clave, la prueba y lo comprobado, en una línea. */
function seenLine(item, b) {
  const facts = (Array.isArray(b.facts) ? b.facts : []).slice(0, 3).map((f) => `${f.label}: ${f.value}`).join(' · ');
  const ev = b.evidence && typeof b.evidence === 'object' ? `${NOUN[b.evidence.kind] ?? 'el origen'}${b.evidence.ref ? ` #${String(b.evidence.ref).replace(/^#/, '')}` : ''}` : '';
  return clip([ev ? `Miré ${ev}` : '', facts, !facts ? clip(item.research, 140) : ''].filter(Boolean).join(' · '), 220);
}

/** Qué acción de Gestión propone (la mete entre las del aviso para que «Hazlo» la encuentre por su clave). */
function gestionPlan(item, b, t) {
  const actions = Array.isArray(b.acciones) ? b.acciones : [];
  const has = (type, target) => actions.find((a) => a.type === type && (!target || a.params?.target === target));
  const text = clip(b.action || item.proposal || item.title, 600);
  if (t.owner === 'other') return has('toque') ?? { type: 'toque', params: {}, porque: 'Es de otra persona' };
  if (t.situation === 'cerrar') return has('estado', 'cierre') ?? { type: 'estado', params: { target: 'cierre', text }, porque: 'Parece terminado' };
  return has('comentar') ?? { type: 'comentar', params: { text }, porque: 'Dejar constancia del siguiente paso' };
}

/**
 * El paso de Gestión tal cual se escribirá: el texto exacto (el de la acción o, si no trae, el mismo que pondría Gestión al
 * hacerlo) y lo que cambia. «Hazlo» manda este texto, así que lo que se enseña es lo que se escribe.
 */
function gestionStep(a, item, b) {
  const ref = a.ref ?? gestionRefOf(item) ?? '';
  let text = '';
  try { text = gestionCall({ ...a, ref }, { ...item, brief: b }, null).text; } catch { text = ''; }
  if (!text && a.type === 'comentar') text = String(b.action || item.proposal || item.title || '').trim().slice(0, 1000);
  return {
    key: a.key, action: a.type, label: a.label, tool: a.tool ?? '', ref, text, off: a.off ?? '', owner: a.owner ?? '',
    params: { target: a.params?.target ?? '', label: a.params?.label ?? '' },
  };
}

function planOf(db, item, b, t, ctx) {
  const name = (id) => ctx.agentName?.get(id) ?? id;
  const seen = seenLine(item, b);
  const resolved = (brief) => resolveActions({ ...item, brief, tickets: json(item.tickets, []) }, avisoContext(db, ctx.user, ctx.now));
  let brief = b;
  let plan = { type: t.triage };
  let say = '';
  switch (t.triage) {
    case 'delegate':
      plan = { type: 'delegate', agent: t.agent, label: `Encargarlo a ${name(t.agent)}` };
      say = `Voy a encargárselo a ${name(t.agent)}: ${clip(b.action || item.proposal || item.title, 1000)}`;
      break;
    case 'batch': {
      const want = gestionPlan(item, b, t);
      const list = [want, ...(Array.isArray(b.acciones) ? b.acciones : []).filter((a) => a !== want)].slice(0, 4);
      brief = { ...b, acciones: list };
      const r = resolved(brief);
      const found = r.acciones.find((a) => a.type === want.type && (a.params?.target ?? '') === (want.params?.target ?? ''));
      if (found) {
        plan = { type: 'batch', ...gestionStep(found, item, b) };
        say = `Voy a ${found.label.charAt(0).toLowerCase()}${found.label.slice(1)} en la incidencia #${plan.ref}`;
      } else {
        // Sin cambio posible en Gestión (falta la incidencia o la persona): lo sigue él, y así se enseña (no como «Cambio en Gestión»).
        t = { ...t, triage: 'act' };
        plan = { type: 'act' };
        say = `Lo sigo yo: ${clip(b.action || 'te aviso si cambia', 1000)}`;
      }
      break;
    }
    case 'decide': {
      const r = resolved(b);
      const rec = r.acciones.find((a) => !['atendido', 'descartar', 'abrir', 'posponer'].includes(a.type));
      plan = rec ? { type: 'decide', ...(rec.tool ? gestionStep(rec, item, b) : { key: rec.key, action: rec.type, label: rec.label, tool: '', ref: rec.ref ?? '', text: rec.params?.text ?? '', off: rec.off ?? '' }) } : { type: 'decide' };
      say = `Te propongo: ${clip(b.action || (rec ? rec.label : item.proposal) || 'decidir qué hacer', 1000)}`;
      break;
    }
    case 'inform': say = `Solo te lo cuento: ${clip(b.tldr || item.summary || item.title, 1000)}`; break;
    default: say = `Lo sigo yo: ${clip(b.action || 'lo vigilo y te aviso si cambia', 1000)}`;
  }
  const line = getPrompt(db, 'manager.tarjeta.linea', { revisado: seen ? seen.replace(/^Miré /, '') : 'lo que hay', propongo: say.replace(/^Voy a /, '').replace(/^Te propongo: /, '') });
  return { brief, info: { ...t, say, why: t.reason, seen, plan, line } };
}

function interruptsToday(db, username, now) {
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.triage_interrupt = 1 AND i.triaged_at >= ?`)
    .get(username, start.getTime()).n);
}

/** ¿Puede hacerlo solo? Solo con el «Modo aprendizaje» apagado o con una regla que la persona dejó hacerse sola. */
export function mayExecute(info, { training }) {
  if (!['act', 'delegate', 'inform'].includes(info.triage)) return false;
  if (info.rule_state === 'auto' && !neverAuto({ action: info.triage, situation: info.situation })) return true;
  return !training;
}

/**
 * Clasifica un aviso y piensa qué haría. Si puede (sin «Modo aprendizaje» o con una regla que se hace sola), lo hace.
 * opts: { force (volver a pensarlo aunque ya esté), now }. Devuelve triage_info o null.
 */
export function applyTriage(db, id, { force = false, now = Date.now() } = {}) {
  const item = itemRow(db, id);
  if (!item || item.status !== 'new') return null;
  if (item.triage && !force) return json(item.triage_info, {});
  const owner = db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(item.created_by);
  if (!owner) return null;
  const ctx = triageContext(db, owner, now);
  const b = json(item.brief, {});
  const client = b.client ?? '';
  const ck = clientKey(client);
  const cm = ck ? db.prepare('SELECT mode FROM watch_client_modes WHERE watch_id = ? AND client_key = ?').get(item.watch_id, ck)?.mode : null;
  const mode = cm ?? modeOf({ name: item.watch_name, kind: item.watch_kind, mode: item.watch_mode, enabled: item.watch_enabled });
  // Primero sin regla, para saber la situación y de quién es; después con la regla que encaje.
  const first = triageItem({ ...item, brief: b }, { ...ctx, mode });
  const rule = findRule(db, owner.id, first.situation, client, first.owner);
  const t = rule ? triageItem({ ...item, brief: b }, { ...ctx, mode, rule }) : first;
  const { brief, info } = planOf(db, item, b, t, ctx);
  // Lo que la persona editó («Editar») sigue valiendo si al volver a pensarlo propone lo mismo.
  const prev = json(item.triage_info, {});
  if (prev.edit && prev.triage === info.triage && (prev.plan?.key ?? '') === (info.plan?.key ?? '') && (prev.agent ?? null) === (info.agent ?? null)) info.edit = prev.edit;
  if (mode === 'off') info.hidden = true;
  const training = item.watch_training === 0 ? false : item.watch_training === 1 ? true : ctx.settings.training;
  info.training = training;
  // Interrumpe solo lo crítico (y, sin «Modo calma», lo urgente y tuyo que tienes que decidir), con el tope del día.
  const wants = info.triage === 'decide' && (info.critical || (!ctx.settings.calm && item.severity === 'urgent' && info.owner === 'mine'));
  const interrupt = wants && !item.triage_interrupt ? interruptsToday(db, owner.username, now) < ctx.settings.max_interrupts : !!item.triage_interrupt && info.triage === 'decide';
  db.prepare('UPDATE watch_items SET brief = ?, triage = ?, triage_info = ?, triage_interrupt = ?, triaged_at = ? WHERE id = ?')
    .run(JSON.stringify(brief), info.triage, JSON.stringify(info), interrupt ? 1 : 0, item.triaged_at && !force ? item.triaged_at : now, id);
  if (rule) db.prepare('UPDATE manager_rules SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(now, rule.id);
  if (mayExecute(info, { training }) && !info.hidden && info.triage !== 'inform') {
    try { executePlan(db, owner, itemRow(db, id), info, { by: 'manager', now }); } catch (err) { console.error('Manager: no se pudo hacer', err.message); }
  }
  return info;
}

/** Vuelve a pensar lo pendiente (p. ej. tras una corrección): solo lo que aún no se ha hecho. */
export function rethinkOpen(db, user, { situation = null, now = Date.now() } = {}) {
  const rows = db.prepare(`SELECT i.id, i.triage_info FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.status = 'new' AND i.triage IS NOT NULL`).all(user.username);
  let n = 0;
  for (const r of rows) {
    if (situation && json(r.triage_info, {}).situation !== situation) continue;
    applyTriage(db, r.id, { force: true, now });
    n += 1;
  }
  return n;
}

/* ------------------------------------------------------------------ hacerlo */

/** El texto que se escribe en Gestión: el editado por la persona o el de la propuesta. */
const planText = (info) => {
  const e = info.edit?.text;
  if (typeof e === 'string' && e.trim()) return e;
  return typeof info.plan?.text === 'string' ? info.plan.text : '';
};

/** El encargo que recibe el agente, tal cual: el que escribió la persona («Editar») o el que prepara el Manager. */
export function delegationBrief(db, item, info) {
  if (typeof info.edit?.text === 'string' && info.edit.text.trim()) return info.edit.text.slice(0, 20_000);
  const b = json(item.brief, {});
  const taught = teachingLines(db, item.created_by, { situation: info.situation, client: b.client ?? '' });
  return [
    getPrompt(db, 'manager.encargo.intro', { persona: item.created_by }),
    '', `Aviso: ${item.title}`, item.summary ? `Qué pasa: ${item.summary}` : '', item.research ? `Qué se comprobó: ${item.research}` : '',
    item.proposal ? `Lo que propone el IT Manager: ${item.proposal}` : '', b.link ? `Enlace: ${b.link}` : '', `Por qué te lo encarga: ${info.why}`,
    ...(taught.length ? ['', ...taught] : []),
  ].filter((x) => x !== null && x !== undefined).join('\n').slice(0, 20_000);
}

function delegateTicket(db, item, info, { by, user, now }) {
  const b = json(item.brief, {});
  const agent = info.agent ?? info.plan?.agent;
  if (!agent || !db.prepare('SELECT 1 AS x FROM agents WHERE id = ? AND retired_at IS NULL').get(agent)) throw new ManagerError('No hay a qué agente encargarlo', 409);
  const tid = randomUUID();
  const description = delegationBrief(db, item, info);
  const priority = item.severity === 'urgent' ? 'high' : 'medium';
  db.prepare('INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at, origin, origin_link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(tid, clip(`Encargo del IT Manager: ${item.title}`, 200), description, 'todo', priority, agent, item.project_id ?? 'general', now, now, normOrigin(b.source), cleanLink(b.link));
  const started = startTickets(db, workerRef, [tid]);
  const result = { handled: 'manager', by, ticket_ids: [tid], agent, started: started.started };
  db.prepare("UPDATE watch_items SET status = 'accepted', snoozed_until = NULL, decided_at = ?, decided_by = ?, result = ? WHERE id = ? AND status = 'new'")
    .run(now, by === 'manager' ? 'it-manager' : user.username, JSON.stringify(result), item.id);
  return result;
}

/**
 * Hace lo pensado (act, delegate, inform). Lo de Gestión no pasa por aquí: va por actOnItem con su confirmación.
 * by: 'manager' (lo hizo solo) | 'user' (la persona dijo «Hazlo»). Devuelve { done, log_id }.
 */
export function executePlan(db, user, item, info, { by = 'user', now = Date.now() } = {}) {
  const uid = uidOf(db, user);
  const name = (id) => db.prepare('SELECT name FROM agents WHERE id = ?').get(id)?.name ?? id;
  if (item.status !== 'new') throw new ManagerError('Este aviso ya está decidido', 409);
  if (info.triage === 'delegate') {
    const r = delegateTicket(db, item, info, { by, user, now });
    const log = logLine(db, uid, { item, kind: 'delegated', title: `Encargado a ${name(r.agent)}: ${item.title}`, detail: info.why, rule_id: info.rule_id ?? null, ticket_ids: r.ticket_ids, undo: true }, now);
    logEvent(db, { actor: by === 'manager' ? 'agent:it-manager' : `user:${user.username}`, type: 'manager_delegated', entity_type: 'watch_item', entity_id: item.id, detail: { agent: r.agent, ticket: r.ticket_ids[0] } });
    return { done: `Encargado a ${name(r.agent)}`, log_id: log, ticket_ids: r.ticket_ids };
  }
  if (info.triage === 'act' || info.triage === 'inform') {
    const status = info.triage === 'act' ? 'accepted' : 'dismissed';
    const res = { handled: 'manager', by, note: info.say };
    const ok = db.prepare(`UPDATE watch_items SET status = ?, snoozed_until = NULL, decided_at = ?, decided_by = ?, result = ?, digested_at = ? WHERE id = ? AND status = 'new'`)
      .run(status, now, by === 'manager' ? 'it-manager' : user.username, JSON.stringify(res), now, item.id);
    if (Number(ok.changes) !== 1) throw new ManagerError('Este aviso ya está decidido', 409);
    const kind = info.triage === 'act' ? 'handled' : 'informed';
    const log = logLine(db, uid, { item, kind, title: `${info.triage === 'act' ? 'Lo sigo yo' : 'Leído'}: ${item.title}`, detail: info.why, rule_id: info.rule_id ?? null, undo: true }, now);
    return { done: info.triage === 'act' ? 'Hecho: lo sigue el Manager' : 'Leído', log_id: log };
  }
  throw new ManagerError('Esto necesita tu confirmación', 409);
}

/**
 * «Hazlo» (y «Hazlo siempre así» con always). Lo de Gestión devuelve antes el resumen (status preview) salvo con confirm.
 * deps: { caller, access, worker }. Devuelve { status: done | preview | failed, done, … }.
 */
export async function doItem(db, user, id, { always = false, confirm = false } = {}, deps = {}, now = Date.now()) {
  const row = ownRow(db, id, user);
  if (row.status !== 'new') throw new ManagerError('Este aviso ya está decidido', 409);
  let info = json(row.triage_info, {});
  if (!row.triage) info = applyTriage(db, id, { now }) ?? info;
  const uid = uidOf(db, user);
  let out;
  if (info.triage === 'batch' || info.triage === 'decide') {
    if (!info.plan?.key) {
      if (info.triage === 'decide') throw new ManagerError('Aquí no hay nada que hacer con un clic: dime cómo lo harías («Así no»)', 409);
      throw new ManagerError('Esta propuesta ya no se puede hacer', 409);
    }
    const text = planText(info);
    const r = await actOnItem(db, id, user, { key: info.plan.key, confirm: confirm === true, ...(text ? { text } : {}) },
      { caller: deps.caller ?? null, access: deps.access ?? null, worker: deps.worker ?? workerRef, now });
    if (r.status === 'preview' || r.status === 'failed') return r;
    if (r.status === 'done' && info.plan.tool) logLine(db, uid, { item: row, kind: 'gestion', title: `${r.done}: ${row.title}`, detail: info.why, rule_id: info.rule_id ?? null }, now);
    out = { status: r.status === 'noted' ? 'noted' : 'done', done: r.done ?? 'Hecho' };
  } else {
    const r = executePlan(db, user, row, info, { by: 'user', now });
    out = { status: 'done', done: r.done, log_id: r.log_id, ...(r.ticket_ids ? { ticket_ids: r.ticket_ids } : {}) };
  }
  if (info.rule_id) reinforceRule(db, uid, info.rule_id, now);
  if (always) {
    const b = json(row.brief, {});
    const rule = teachRule(db, uid, { situation: info.situation, client: b.client ?? '', owner: info.owner, action: info.triage, agent: info.agent ?? null, example: row.title }, now);
    out.rule = publicRule(db, rule);
  }
  return out;
}

/** «Hazlo todo lo marcado»: lo mismo uno a uno. Lo de Gestión solo con confirm (la persona vio la lista con cada cambio). */
export async function doMany(db, user, ids, { confirm = false } = {}, deps = {}, now = Date.now()) {
  const results = [];
  for (const id of bulkIds(ids)) {
    try {
      const r = await doItem(db, user, String(id), { confirm }, deps, now);
      results.push({ id, status: r.status, done: r.done ?? '', ...(r.status === 'preview' ? { error: 'Necesita tu confirmación' } : {}) });
    } catch (err) { results.push({ id, status: 'failed', error: err.message }); }
  }
  return { results, done: results.filter((r) => r.status === 'done').length };
}

export const SCOPES = ['case', 'client', 'always'];

/**
 * «Así no»: cómo lo haría la persona. body: { action, agent?, text, scope: case | client | always, run? }. Con client o always crea
 * o actualiza la regla (la que la contradice se cambia); vuelve a pensar lo pendiente y, con run, hace ya lo corregido.
 */
export async function correctItem(db, user, id, body = {}, deps = {}, now = Date.now()) {
  const row = ownRow(db, id, user);
  const uid = uidOf(db, user);
  const action = body.action;
  if (!CLASSES.includes(action)) throw new ManagerError('Elige qué harías: act, delegate, batch, inform o decide');
  const scope = SCOPES.includes(body.scope) ? body.scope : 'client';
  const text = clip(body.text, 600);
  if (action === 'delegate' && body.agent && !db.prepare('SELECT 1 AS x FROM agents WHERE id = ? AND retired_at IS NULL').get(body.agent)) throw new ManagerError('Agente no encontrado', 404);
  let info = json(row.triage_info, {});
  if (!row.triage) info = applyTriage(db, id, { now }) ?? info;
  const b = json(row.brief, {});
  let rule = null;
  if (scope !== 'case') {
    rule = teachRule(db, uid, { situation: info.situation, client: scope === 'client' ? b.client ?? '' : '', owner: info.owner, action, agent: body.agent ?? null, explanation: text, example: row.title, correction: true }, now);
  }
  logLine(db, uid, { item: row, kind: 'corrected', title: `Así no: ${row.title}`, detail: `${CLASS_LABELS[action]}${text ? ` — ${text}` : ''}`, rule_id: rule?.id ?? null }, now);
  logEvent(db, { actor: `user:${user.username}`, type: 'manager_corrected', entity_type: 'watch_item', entity_id: id, detail: { action, scope, rule: rule?.id ?? null } });
  // Este caso, con lo corregido (aunque sea solo para él).
  if (row.status === 'new') {
    if (scope === 'case') {
      const forced = { ...info, triage: action, by: 'correccion', reason: text ? `Me dijiste: ${text}` : 'Me lo corregiste', ...(action === 'delegate' && body.agent ? { agent: body.agent } : {}) };
      const ctx = triageContext(db, userRow(db, user), now);
      const { brief, info: again } = planOf(db, row, b, forced, ctx);
      db.prepare('UPDATE watch_items SET brief = ?, triage = ?, triage_info = ? WHERE id = ?').run(JSON.stringify(brief), again.triage, JSON.stringify({ ...again, correction: text }), id);
    } else rethinkOpen(db, user, { situation: info.situation, now });
  }
  let ran = null;
  if (body.run === true && itemRow(db, id).status === 'new') {
    try { ran = await doItem(db, user, id, { confirm: body.confirm === true }, deps, now); } catch (err) { ran = { status: 'failed', error: err.message }; }
  }
  return { rule: rule ? publicRule(db, rule) : null, item: proposalOf(db, itemRow(db, id)), ran };
}

/** «Ignorar». */
export function ignoreItem(db, user, id, now = Date.now()) {
  const row = ownRow(db, id, user);
  dismissItem(db, id, user, { via: 'manager' });
  logLine(db, uidOf(db, user), { item: row, kind: 'ignored', title: `Ignorado: ${row.title}` }, now);
  return { status: 'done', done: 'Ignorado' };
}

const bulkIds = (ids) => {
  if (!Array.isArray(ids) || !ids.length || ids.length > 100) throw new ManagerError('Marca entre 1 y 100 propuestas');
  return [...new Set(ids.map(String))];
};

/** «Ignorar las marcadas». */
export function ignoreMany(db, user, ids, now = Date.now()) {
  const results = bulkIds(ids).map((id) => {
    try { return { id, ...ignoreItem(db, user, id, now) }; } catch (err) { return { id, status: 'failed', error: err.message }; }
  });
  return { results, done: results.filter((r) => r.status === 'done').length };
}

/** «Leído» en bloque: solo lo que era para que lo supieras; lo demás se queda como está, con el porqué. */
export function readMany(db, user, ids, now = Date.now()) {
  const results = bulkIds(ids).map((id) => {
    try {
      const row = ownRow(db, id, user);
      if (row.triage !== 'inform') return { id, status: 'skipped', error: 'Solo lo que es «Para que lo sepas» se marca como leído' };
      const r = executePlan(db, user, row, json(row.triage_info, {}), { by: 'user', now });
      return { id, status: 'done', done: r.done };
    } catch (err) { return { id, status: 'failed', error: err.message }; }
  });
  return { results, done: results.filter((r) => r.status === 'done').length };
}

/**
 * «Editar» el texto de una propuesta antes de aprobarla: el comentario (o motivo) que irá a Gestión, o el encargo del agente.
 * No hace nada: «Hazlo» usará ese texto. Queda como corrección (te enseña cómo lo escribes) en «Lo que ha hecho» y en la regla
 * que se aplicó («última corrección»).
 */
export function editItem(db, user, id, { text } = {}, now = Date.now()) {
  const row = ownRow(db, id, user);
  if (row.status !== 'new') throw new ManagerError('Este aviso ya está decidido', 409);
  const info = json(row.triage_info, {});
  const gestion = !!info.plan?.tool && ['batch', 'decide'].includes(row.triage);
  if (!gestion && !(row.triage === 'delegate' && info.agent)) throw new ManagerError('Aquí no hay ningún texto que editar', 409);
  const t = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim();
  const max = gestion ? 1000 : 20_000;
  if (!t) throw new ManagerError('Escribe el texto');
  if (t.length > max) throw new ManagerError(`Como mucho ${max} caracteres`);
  const before = gestion ? planText(info) : delegationBrief(db, row, info);
  if (t === String(before).trim()) return { changed: false, item: proposalOf(db, itemRow(db, id)) };
  db.prepare('UPDATE watch_items SET triage_info = ? WHERE id = ?').run(JSON.stringify({ ...info, edit: { text: t, at: now, by: user.username } }), id);
  const uid = uidOf(db, user);
  logLine(db, uid, { item: row, kind: 'corrected', title: `Editado: ${row.title}`, detail: `${gestion ? 'Texto para Gestión' : 'Encargo'}: ${t}`, rule_id: info.rule_id ?? null }, now);
  if (info.rule_id) db.prepare('UPDATE manager_rules SET last_correction = ?, last_correction_at = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(clip(t, 600), now, now, info.rule_id, uid);
  logEvent(db, { actor: `user:${user.username}`, type: 'manager_edited', entity_type: 'watch_item', entity_id: id, detail: { kind: gestion ? 'gestion' : 'delegate', chars: t.length } });
  return { changed: true, item: proposalOf(db, itemRow(db, id)) };
}

/** «Bien hecho» en algo que hizo: refuerza la regla (o la crea para ese cliente). */
export function goodLog(db, user, logId, now = Date.now()) {
  const uid = uidOf(db, user);
  const l = db.prepare('SELECT * FROM manager_log WHERE id = ? AND user_id = ?').get(logId, uid);
  if (!l) throw new ManagerError('No encontrado', 404);
  db.prepare('UPDATE manager_log SET good = 1 WHERE id = ?').run(logId);
  let rule = l.rule_id ? reinforceRule(db, uid, l.rule_id, now) : null;
  if (!rule && l.item_id) {
    const it = itemRow(db, l.item_id);
    const info = json(it?.triage_info, {});
    if (it && info.situation) rule = teachRule(db, uid, { situation: info.situation, client: json(it.brief, {}).client ?? '', owner: info.owner, action: info.triage, agent: info.agent ?? null, example: it.title }, now);
  }
  return { rule: rule ? publicRule(db, rule) : null };
}

/** «Deshacer» lo que hizo (encargos, lo seguido, lo leído). Un encargo ya empezado no se deshace. */
export function undoLog(db, user, logId, { worker = workerRef, now = Date.now() } = {}) {
  const uid = uidOf(db, user);
  const l = db.prepare('SELECT * FROM manager_log WHERE id = ? AND user_id = ?').get(logId, uid);
  if (!l || !l.undo) throw new ManagerError('Esto no se puede deshacer', 404);
  if (l.undone_at) throw new ManagerError('Ya está deshecho', 409);
  const ids = json(l.ticket_ids, []);
  for (const tid of ids) {
    if (db.prepare('SELECT 1 AS x FROM runs WHERE ticket_id = ?').get(tid) || db.prepare("SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status = 'running'").get(tid)) {
      throw new ManagerError('El agente ya ha empezado: cancélalo desde el Tablero', 409);
    }
  }
  for (const tid of ids) {
    if (worker?.cancel) { try { worker.cancel(tid, `undo:${user.username}`); } catch { /* ya no estaba en cola */ } }
    db.prepare("DELETE FROM jobs WHERE ticket_id = ? AND status IN ('queued', 'cancelled')").run(tid);
    db.prepare('DELETE FROM tickets WHERE id = ?').run(tid);
  }
  if (l.item_id) db.prepare("UPDATE watch_items SET status = 'new', decided_at = NULL, decided_by = NULL, result = '{}', digested_at = NULL WHERE id = ? AND status IN ('accepted', 'dismissed')").run(l.item_id);
  db.prepare('UPDATE manager_log SET undone_at = ? WHERE id = ?').run(now, logId);
  logLine(db, uid, { item: l.item_id ? itemRow(db, l.item_id) : null, kind: 'undone', title: `Deshecho: ${l.title}` }, now);
  return { status: 'done', done: 'Deshecho' };
}

/* ------------------------------------------------------------------ propuestas y parte del día */

const RANK = { decide: 0, batch: 1, delegate: 2, act: 3, inform: 4 };

const EV_KIND = { incidencia: 'ticket', proyecto: 'project', tarea: 'task', horizonte: 'horizon', vela: 'horizon' };
const KIND_LABEL = { ticket: 'Incidencia', project: 'Proyecto', task: 'Tarea', horizon: 'Vela' };
const REF = /^[\w-]{1,40}$/;

/**
 * A qué elemento de Gestión se refiere (la incidencia del cambio, o lo que miró) y su dirección web: la plantilla de la
 * integración de Gestión o el enlace https que trae el aviso. Sin ninguna de las dos, url = '' (la pantalla no pone enlace).
 */
function targetOf(r, b, info, tpls) {
  const ev = b.evidence && typeof b.evidence === 'object' ? b.evidence : {};
  const evRef = String(ev.ref ?? '').replace(/^#/, '').trim();
  let kind = null;
  let ref = '';
  if (info.plan?.tool && info.plan.ref) { kind = 'ticket'; ref = String(info.plan.ref); } else if (EV_KIND[ev.kind] && REF.test(evRef)) { kind = EV_KIND[ev.kind]; ref = evRef; } else {
    const g = gestionRefOf({ ...r, brief: b });
    if (g) { kind = 'ticket'; ref = g; }
  }
  const sameAsEv = kind && EV_KIND[ev.kind] === kind && evRef === ref;
  const url = (kind ? gestionItemUrl(tpls, kind, ref) : '') || (sameAsEv ? cleanLink(ev.link) : '') || cleanLink(b.link) || cleanLink(ev.link);
  return { kind: kind ?? '', ref, label: kind ? `${KIND_LABEL[kind]} #${ref}` : '', url };
}

/** El enlace de lo que miró («Miré la incidencia #18789»). */
function seenLinkOf(b, tpls) {
  const ev = b.evidence && typeof b.evidence === 'object' ? b.evidence : {};
  return (EV_KIND[ev.kind] ? gestionItemUrl(tpls, EV_KIND[ev.kind], ev.ref) : '') || cleanLink(ev.link);
}

const factOf = (b, re) => (Array.isArray(b.facts) ? b.facts : []).find((f) => re.test(fold(f?.label ?? '')))?.value ?? '';

/** El cambio en Gestión tal cual se escribiría: herramienta, incidencia, texto exacto y campos (de → a). */
function changeOf(r, b, info, target) {
  const p = info.plan ?? {};
  if (!p.tool) return null;
  let text = planText(info);
  try {
    text = gestionCall({ type: p.action, ref: p.ref, owner: p.owner ?? '', params: { text: p.text ?? '', target: p.params?.target ?? '', label: p.params?.label ?? '' } }, { ...r, brief: b }, text || null).text;
  } catch { /* se queda el de la propuesta */ }
  const fields = [];
  const status = String(factOf(b, /estado|status/) || '');
  if (p.tool === 'mover_estado') fields.push({ label: 'Estado', from: status, to: p.params?.label || p.params?.target || '' });
  if (p.tool === 'solicitar_cierre') fields.push({ label: 'Cierre', from: status, to: 'Se pide el cierre' });
  const textLabel = { comentar_ticket: p.action === 'toque' ? 'Comentario interno (toque a quien la lleva)' : 'Comentario interno', solicitar_cierre: 'Motivo del cierre', mover_estado: 'Comentario del cambio' }[p.tool] ?? 'Texto';
  return {
    tool: p.tool, action: p.action ?? '', label: p.label ?? '', ref: p.ref ?? '', target: `Incidencia #${p.ref}`, url: target.kind === 'ticket' && String(target.ref) === String(p.ref) ? target.url : '',
    text, text_label: textLabel, fields, off: p.off ?? '', owner: p.owner ?? '', edited: !!info.edit, editable: !p.off,
  };
}

/** ¿Se puede hacer en bloque («Hazlo con las marcadas»)? Lo que decides tú o falta conector, no. */
function bulkOf(r, info) {
  if (['act', 'delegate', 'inform'].includes(r.triage)) return { ok: true, reason: '' };
  if (r.triage === 'decide') return { ok: false, reason: 'Lo decides tú, una a una' };
  if (!info.plan?.key) return { ok: false, reason: 'Ya no se puede hacer' };
  if (info.plan.off) return { ok: false, reason: info.plan.off };
  return { ok: true, reason: '' };
}

export function proposalOf(db, r, tpls = gestionTemplates(db)) {
  const info = json(r.triage_info, {});
  const b = json(r.brief, {});
  const target = targetOf(r, b, info, tpls);
  const seen = info.seen ?? '';
  const seenHead = /^Miré [^·]+/.exec(seen)?.[0].trim() ?? '';
  const agentName = info.agent ? db.prepare('SELECT name FROM agents WHERE id = ?').get(info.agent)?.name ?? info.agent : '';
  return {
    id: r.id, title: r.title, client: b.client ?? '', severity: r.severity, link: b.link ?? '', watch_name: r.watch_name, created_at: r.created_at,
    triage: r.triage, triage_label: CLASS_LABELS[r.triage] ?? '', situation: info.situation, situation_label: SITUATIONS[info.situation] ?? '',
    owner: info.owner, owner_name: b.owner ?? '', critical: !!info.critical, interrupt: !!r.triage_interrupt,
    say: info.say ?? '', why: info.why ?? '', seen, seen_head: seenHead, seen_link: seenHead ? seenLinkOf(b, tpls) : '', line: info.line ?? '', plan: info.plan ?? {}, agent: info.agent ?? null,
    rule_id: info.rule_id ?? null, rule_state: info.rule_state ?? null, by: info.by ?? '', correction: info.correction ?? '',
    target,
    gestion: info.plan?.tool ? { tool: info.plan.tool, ref: info.plan.ref, text: planText(info), label: info.plan.label, off: info.plan.off } : null,
    change: changeOf(r, b, info, target),
    delegation: r.triage === 'delegate' && info.agent ? { agent: info.agent, agent_name: agentName, brief: delegationBrief(db, r, info), edited: !!info.edit, editable: true } : null,
    bulk: bulkOf(r, info),
  };
}

/** Lo que el Manager haría con lo pendiente (las propuestas abiertas), lo más importante primero. */
export function openProposals(db, user, { now = Date.now() } = {}) {
  const tpls = gestionTemplates(db);
  return db.prepare(`SELECT i.*, w.name AS watch_name, w.created_by FROM watch_items i JOIN watches w ON w.id = i.watch_id
    WHERE w.created_by = ? AND i.status = 'new' AND i.triage IS NOT NULL AND (i.snoozed_until IS NULL OR i.snoozed_until <= ?) ORDER BY i.created_at DESC LIMIT 400`)
    .all(user.username, now).filter((r) => !json(r.triage_info, {}).hidden).map((r) => proposalOf(db, r, tpls))
    .sort((a, b) => (b.critical - a.critical) || (RANK[a.triage] - RANK[b.triage]) || (a.severity === 'urgent' ? -1 : 0) - (b.severity === 'urgent' ? -1 : 0) || b.created_at - a.created_at);
}

const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const slotAt = (t, hhmm) => { const d = new Date(t); const [h, m] = hhmm.split(':').map(Number); d.setHours(h, m, 0, 0); return d.getTime(); };

/** Abre los partes cuya hora ya llegó hoy (uno por hora). Devuelve el último sin ver, o null. */
export function dueBriefing(db, user, now = Date.now()) {
  const uid = uidOf(db, user);
  if (!uid) return null;
  const s = managerSettings(db, { id: uid });
  const day = dayOf(now);
  for (const slot of s.briefing_times) {
    if (slotAt(now, slot) > now) continue;
    const prev = db.prepare('SELECT created_at FROM manager_briefings WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(uid)?.created_at ?? null;
    db.prepare('INSERT INTO manager_briefings (id, user_id, day, slot, since_at, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, day, slot) DO NOTHING')
      .run(randomUUID(), uid, day, slot, prev, now);
  }
  return db.prepare('SELECT * FROM manager_briefings WHERE user_id = ? AND seen_at IS NULL ORDER BY created_at DESC LIMIT 1').get(uid) ?? null;
}

/** «Preparar el parte ahora»: uno nuevo con la hora de ahora (aunque no toque). */
export function briefingNow(db, user, now = Date.now()) {
  const uid = uidOf(db, user);
  const d = new Date(now);
  const slot = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const prev = db.prepare('SELECT created_at FROM manager_briefings WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(uid)?.created_at ?? null;
  db.prepare('INSERT INTO manager_briefings (id, user_id, day, slot, since_at, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, day, slot) DO NOTHING').run(randomUUID(), uid, dayOf(now), slot, prev, now);
  return briefing(db, user, { now, force: true });
}

/**
 * El «Parte del día» (o null si aún no toca y no se fuerza): lo que haría hoy (propuestas), lo que hizo solo desde el último
 * parte, las reglas que pregunta si se hacen solas y los números. Un solo elemento de la Bandeja.
 */
export function briefing(db, user, { now = Date.now(), force = false } = {}) {
  const row = dueBriefing(db, user, now) ?? (force ? db.prepare('SELECT * FROM manager_briefings WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(uidOf(db, user)) : null);
  if (!row && !force) return null;
  const s = managerSettings(db, user);
  // Lo que ya te ha interrumpido como tarjeta no se repite en el parte.
  const proposals = openProposals(db, user, { now }).filter((p) => !p.interrupt);
  const since = row?.since_at ?? now - DAY;
  const done = listLog(db, user, { limit: 100 }).filter((l) => l.created_at >= since && ['delegated', 'handled', 'informed', 'gestion'].includes(l.kind));
  const offers = listRules(db, user).filter((r) => r.state === 'offered');
  const counts = { total: proposals.length };
  for (const c of CLASSES) counts[c] = proposals.filter((p) => p.triage === c).length;
  return {
    id: row?.id ?? null, slot: row?.slot ?? '', day: row?.day ?? dayOf(now), created_at: row?.created_at ?? now,
    title: getPrompt(db, s.training ? 'manager.parte.titulo_aprendizaje' : 'manager.parte.titulo'),
    intro: getPrompt(db, 'manager.parte.intro', { n: String(proposals.length), decidir: String(counts.decide), gestion: String(counts.batch), encargos: String(counts.delegate) }),
    training: s.training, calm: s.calm, proposals, done, offers, counts,
  };
}

/** «Visto»: el parte se cierra y lo que solo era para que lo supieras se da por leído (no enseña nada). */
export function seeBriefing(db, user, id, now = Date.now()) {
  const uid = uidOf(db, user);
  const r = db.prepare('SELECT * FROM manager_briefings WHERE id = ? AND user_id = ?').get(id, uid);
  if (!r) throw new ManagerError('Parte no encontrado', 404);
  db.prepare('UPDATE manager_briefings SET seen_at = ? WHERE user_id = ? AND seen_at IS NULL AND created_at <= ?').run(now, uid, r.created_at);
  const read = db.prepare(`UPDATE watch_items SET status = 'dismissed', decided_at = ?, decided_by = ?, digested_at = ?, result = '{"handled":"parte"}'
    WHERE id IN (SELECT i.id FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.status = 'new' AND i.triage = 'inform' AND i.triaged_at <= ?)`)
    .run(now, user.username, now, user.username, r.created_at);
  return { seen: true, read: Number(read.changes) };
}

/* ------------------------------------------------------------------ el repaso de lo que había antes */

/** Lo que haría con los avisos de antes (sin tocar nada): para «Revisar y limpiar». */
export function retriagePlan(db, user, { now = Date.now() } = {}) {
  const rows = db.prepare(`SELECT i.id FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.status = 'new' AND i.triage IS NULL`).all(user.username);
  const ctx = triageContext(db, user, now);
  const counts = { total: rows.length, act: 0, delegate: 0, batch: 0, inform: 0, decide: 0, critical: 0 };
  const items = [];
  for (const { id } of rows) {
    const it = itemRow(db, id);
    const b = json(it.brief, {});
    const first = triageItem({ ...it, brief: b }, ctx);
    const rule = findRule(db, ctx.user.id, first.situation, b.client ?? '', first.owner);
    const t = rule ? triageItem({ ...it, brief: b }, { ...ctx, rule }) : first;
    counts[t.triage] += 1;
    if (t.critical) counts.critical += 1;
    items.push({ id, title: it.title, triage: t.triage, reason: t.reason, agent: t.agent ?? null, situation: t.situation, owner: t.owner });
  }
  return { counts, items, training: ctx.settings.training };
}

/** Hazlo: los piensa todos (con «Modo aprendizaje» no se ejecuta nada; todo queda como propuesta en el parte). */
export function retriageApply(db, user, { now = Date.now() } = {}) {
  const rows = db.prepare(`SELECT i.id FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.status = 'new' AND i.triage IS NULL`).all(user.username);
  for (const { id } of rows) { try { applyTriage(db, id, { now }); } catch (err) { console.error('Manager: repaso', err.message); } }
  return retriagePlanAfter(db, user, rows.length);
}
function retriagePlanAfter(db, user, n) {
  const counts = { total: n };
  const training = managerSettings(db, user).training;
  for (const c of CLASSES) counts[c] = Number(db.prepare(`SELECT COUNT(*) AS n FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.status = 'new' AND i.triage = ?`).get(user.username, c).n);
  return { counts, training };
}

/** Lo de serie y las etiquetas, para la pantalla. */
export const LABELS = { classes: CLASS_LABELS, modes: MODE_LABELS, situations: SITUATIONS, states: STATE_LABELS, log: LOG_KINDS, scopes: { case: 'Solo este caso', client: 'Este cliente', always: 'Siempre' } };

/** ¿Quedan avisos de antes sin pensar? La Bandeja ofrece el repaso (con «Revisar y limpiar», viendo antes qué haría). */
export function retriageOffer(db, user) {
  const n = Number(db.prepare(`SELECT COUNT(*) AS n FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE w.created_by = ? AND i.status = 'new' AND i.triage IS NULL`).get(user.username).n);
  return n ? { count: n } : null;
}
