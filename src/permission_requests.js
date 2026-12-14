import { randomUUID } from 'node:crypto';
import { BROWSER_ID } from './browser/index.js';
import { assertCallable, getMcp } from './mcp/registry.js';
import { changeOrigin, changeSentence, forWhom } from './change_glance.js';
import { autonomyOf } from './autonomy.js';
import {
  EXPIRY_LABEL, classifyBrowser, classifyPlan, classifySecret, classifyTool, criticalReason, decide, noteUse,
} from './permissions.js';

/**
 * Lo que une el motor de reglas (permissions.js) con cada cosa que espera a una persona. Para cada tipo de petición:
 *   - requestOf*: la petición tal como la entiende el motor (agente, proyecto, conector, herramienta… y sus clases críticas);
 *   - describe*:  lo que se enseña en la tarjeta (qué se pide exactamente) y qué se puede hacer con ella;
 *   - enforce*:   aplicar las reglas antes de molestar a nadie.
 * Tipos: 'change' (cambio propuesto en un conector o en el navegador), 'chat' (lo mismo, propuesto en una conversación),
 *        'plan' (plan para actuar), 'vm' (máquina de pruebas), 'secret' (credencial del vault).
 */

const ACCESS_ID = 'teamit-integraciones';
const json = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch { return fb; } };
export const ruleUser = (rule) => ({ id: `regla-${rule.id}`, username: `regla:${rule.id}`, role: 'admin' });
export const byRule = (by) => /^(user:)?regla:/.test(String(by ?? ''));
export const ruleIdOf = (by) => String(by ?? '').replace(/^(user:)?regla:/, '');

/* ------------------------------------------------------------------ cambios en conectores y navegador */

/** Clases críticas de un cambio (conector o navegador). */
function changeCritical(db, { connector_id: cid, tool, arguments: args }) {
  if (cid === BROWSER_ID) return classifyBrowser(args);
  if (cid === ACCESS_ID) return ['permissions'];
  const t = db.prepare('SELECT name, destructive FROM mcp_tools WHERE connector_id = ? AND name = ?').get(cid, tool);
  return classifyTool(t ?? { name: tool }, args);
}

/** ¿Algún administrador lo ha bloqueado? (conector apagado, herramienta en «No usar»…) Devuelve el motivo o null. */
function changeBlocked(db, { connector_id: cid, tool }) {
  if (cid === BROWSER_ID || cid === ACCESS_ID) return null;
  try {
    const conn = getMcp(db, cid);
    assertCallable(db, conn, tool, 'approved');
    return null;
  } catch (e) { return e.message; }
}

/** a = fila de connector_actions (arguments ya como objeto) o la carga de una acción del chat. */
export function changeRequest(db, a) {
  const args = typeof a.arguments === 'string' ? json(a.arguments, {}) : a.arguments ?? {};
  const x = { connector_id: a.connector_id, tool: a.tool, arguments: args };
  return {
    kind: 'tool', agentId: a.agent_id ?? null, projectId: a.project_id ?? null, connectorId: a.connector_id, tool: a.tool, target: null,
    critical: changeCritical(db, x), blocked: changeBlocked(db, x),
  };
}

/** Le dice al agente (en la conversación de su tarea) que no puede hacer algo, para que no insista. */
function tellAgent(db, ticketId, body) {
  if (!ticketId || !db.prepare('SELECT 1 AS x FROM tickets WHERE id = ?').get(ticketId)) return;
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), ticketId, 'Teamit', body, Date.now());
}
export const tellDenied = tellAgent;

export const DENIED_TEXT = (what, rule) => `NO AUTORIZADO: ${what}. Hay una regla que lo prohíbe (${rule.note || `puesta por ${String(rule.created_by).replace(/^user:/, '')}`}). No vuelvas a intentarlo ni busques otra forma de hacer lo mismo: explica en tu informe qué ibas a hacer y por qué, y propón una alternativa que no necesite este permiso.`;

/**
 * Aplica las reglas a los cambios que un agente acaba de proponer. Devuelve los ids ya resueltos
 * { handled: Set, allowed: n, denied: n }. `applyChange(id, user)` hace el cambio (la reserva y las comprobaciones son las de siempre).
 */
export async function enforceChanges(db, ids, { applyChange, canApply = true }) {
  const out = { handled: new Set(), allowed: 0, denied: 0 };
  for (const id of ids) {
    const a = db.prepare("SELECT * FROM connector_actions WHERE id = ? AND status = 'proposed'").get(id);
    if (!a) continue;
    const d = decide(db, changeRequest(db, a));
    const what = `${a.title} (${a.connector_name} › ${a.tool})`;
    if (d.decision === 'deny') {
      db.prepare("UPDATE connector_actions SET status = 'dismissed', decided_at = ?, decided_by = ?, note = ? WHERE id = ? AND status = 'proposed'")
        .run(Date.now(), `regla:${d.rule.id}`, `Frenado por una regla: ${d.rule.note || 'no permitido'}`, id);
      noteUse(db, d.rule, { entityType: 'connector_action', entityId: id, projectId: a.project_id, agentId: a.agent_id, what });
      if (a.source_type === 'ticket') tellAgent(db, a.source_id, DENIED_TEXT(`el cambio «${what}»`, d.rule));
      out.handled.add(id); out.denied += 1;
    } else if (d.decision === 'allow' && canApply) {
      try {
        await applyChange(id, ruleUser(d.rule));
        noteUse(db, d.rule, { entityType: 'connector_action', entityId: id, projectId: a.project_id, agentId: a.agent_id, what });
        out.handled.add(id); out.allowed += 1;
      } catch { /* queda propuesto: lo verá una persona */ }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ planes */

export function planRequest(db, approval, ticket) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(approval.project_id);
  return {
    kind: 'plan', agentId: approval.agent_id, projectId: approval.project_id, connectorId: null, tool: null, target: null,
    critical: classifyPlan({ priority: ticket?.priority, text: approval.plan_text }),
    blocked: autonomyOf(project) === 'consultar' ? 'El proyecto está en «solo consulta»' : null,
  };
}

/* ------------------------------------------------------------------ máquinas */

export function vmRequest(db, { projectId, agentId, template }) {
  return { kind: 'vm', agentId: agentId ?? null, projectId, connectorId: null, tool: null, target: template, critical: [], blocked: null };
}

/* ------------------------------------------------------------------ credenciales */

export function secretRequest({ agentId, projectId, secret }) {
  return { kind: 'secret', agentId, projectId, connectorId: null, tool: null, target: secret?.name ?? null, critical: classifySecret(secret ?? {}), blocked: secret?.enabled === false ? 'La credencial está desactivada' : null };
}

/* ------------------------------------------------------------------ tarjetas: qué se pide exactamente */

const nameOfAgent = (db, id) => (id ? db.prepare('SELECT id, name, title FROM agents WHERE id = ?').get(id) ?? { id, name: id, title: '' } : { id: null, name: 'Un agente', title: '' });
const nameOfProject = (db, id) => (id && id !== 'general' ? db.prepare('SELECT id, name FROM projects WHERE id = ?').get(id) ?? { id, name: id } : null);

/**
 * Lo que se enseña de una petición: quién, qué, dónde, qué cambiaría, qué se puede recordar y cómo. `req` es la petición del motor.
 * `info` = { action, target, changes, link } (lo propio de cada tipo). `access`: quien mira (decide qué ámbitos puede ampliar).
 */
export function describeRequest(db, { kind, id, req, info, access, ticketId = null, now = Date.now() }) {
  const work = workOfTicket(db, ticketId);
  const agent = nameOfAgent(db, req.agentId);
  const project = nameOfProject(db, req.projectId);
  const crit = criticalReason(req.critical);
  const d = req.blocked ? { decision: 'ask', blocked: req.blocked } : decide(db, req, now);
  return {
    kind, id, agent, project,
    action: info.action, target: info.target ?? '', changes: info.changes ?? '', facts: info.facts ?? [],
    critical: crit,
    blocked: req.blocked ?? null,
    rememberable: !crit && !req.blocked,
    deniable_forever: !crit,
    // Qué ámbitos puede ampliar quien mira (solo un administrador sale de «este agente» o «este proyecto»).
    can_widen: { agent: !!access?.admin, project: !!access?.admin },
    // Con qué herramienta o plantilla se recordaría, para que la selección de «solo esta acción» / «todas» tenga nombre.
    scope_labels: scopeLabels(db, kind, req, info),
    // «Hasta que acabe el proyecto» solo si la tarea pertenece a un proyecto de trabajo; las credenciales no lo admiten.
    expiries: Object.entries(EXPIRY_LABEL).filter(([k]) => k !== 'project_end' || (work && kind !== 'secret')).map(([k, label]) => ({ id: k, label })),
    already: d.decision === 'ask' ? null : { decision: d.decision, rule: d.rule?.id },
  };
}

function scopeLabels(db, kind, req, info) {
  const conn = req.connectorId ? (req.connectorId === BROWSER_ID ? 'el navegador' : db.prepare('SELECT name FROM connectors WHERE id = ?').get(req.connectorId)?.name ?? '') : '';
  if (kind === 'change' || kind === 'chat') return { this: `Solo esta acción (${req.tool})`, all: `Todas las acciones ordinarias de ${conn || 'este conector'}`, wide_note: 'Las acciones críticas (borrar, pagos, credenciales, permisos…) nunca entran en una regla.' };
  if (kind === 'vm') return { this: `Solo la plantilla ${req.target}`, all: 'Cualquier plantilla del proyecto', wide_note: '' };
  if (kind === 'plan') return { this: 'Los planes de este agente en este proyecto', all: null, wide_note: 'Los planes de prioridad alta o urgente, o que borren datos, siempre te los pregunta.' };
  return { this: `Solo la credencial ${req.target}`, all: null, wide_note: '' };
}

/** Un cambio propuesto (fila de connector_actions) con su petición y su tarjeta. */
export function describeChangeRow(db, a, access, cache) {
  const args = typeof a.arguments === 'string' ? json(a.arguments, {}) : a.arguments ?? {};
  const req = changeRequest(db, a);
  const sentence = changeSentence({ ...a, arguments: args });
  const origin = changeOrigin(db, { ...a, arguments: args }, cache);
  return describeRequest(db, {
    kind: a.chat ? 'chat' : 'change', id: a.id, req, access, ticketId: a.source_type === 'ticket' ? a.source_id : null,
    info: {
      action: a.title, target: `${a.connector_name || 'Un sistema'} › ${a.tool}`, changes: sentence,
      facts: [
        { label: 'Para', value: forWhom(args, a.for_whom) || '' }, { label: 'Cliente', value: origin.client || '' },
      ].filter((f) => f.value),
    },
  });
}

export function describePlanRow(db, a, ticket, access) {
  return describeRequest(db, {
    kind: 'plan', id: a.id, req: planRequest(db, a, ticket), access, ticketId: a.ticket_id,
    info: { action: `Actuar según su plan en «${ticket?.title ?? 'una tarea'}»`, target: ticket?.title ?? '', changes: 'Podrá ejecutar el plan aprobado en un entorno aislado.' },
  });
}

export function describeVmRow(db, v, access) {
  return describeRequest(db, {
    kind: 'vm', id: v.id, req: vmRequest(db, { projectId: v.project_id, agentId: v.agent_id, template: v.template_name }), access, ticketId: v.ticket_id,
    info: { action: `Crear la máquina «${v.name}»`, target: v.template_name, changes: `${v.cores} CPU · ${Math.round((v.memory_mb || 0) / 1024)} GB. ${v.purpose || ''}`.trim() },
  });
}

export function describeSecretRow(db, q, secret, access, label) {
  return describeRequest(db, {
    kind: 'secret', id: q.id, req: secretRequest({ agentId: q.agent_id, projectId: q.project_id, secret: secret ?? { name: q.secret_name ?? q.wanted } }), access,
    info: { action: `Usar la credencial ${label || q.wanted}`, target: secret?.name ?? q.wanted, changes: q.reason || 'No dice para qué la necesita.' },
  });
}

/* ------------------------------------------------------------------ de la respuesta de la persona a una regla */

/** { agent: 'this'|'any', project: 'this'|'all', action: 'this'|'all' } + la petición → los campos de la regla. */
export function ruleFromScope(req, scope = {}, { effect, expiry = 'forever', workId = null, source = null, note = '' } = {}) {
  const wideAction = scope.action === 'all';
  return {
    effect, kind: req.kind,
    agent_id: scope.agent === 'any' ? null : req.agentId,
    project_id: scope.project === 'all' ? null : req.projectId,
    connector_id: req.kind === 'tool' ? req.connectorId : null,
    tool: req.kind === 'tool' && !wideAction ? req.tool : null,
    target: req.kind === 'vm' ? (wideAction ? null : req.target) : req.kind === 'secret' ? req.target : null,
    expiry, work_id: workId, source_ref: source, note,
  };
}

/** El proyecto de trabajo de una tarea (para «hasta que acabe el proyecto»). */
export const workOfTicket = (db, ticketId) => (ticketId ? db.prepare('SELECT work_id FROM tickets WHERE id = ?').get(ticketId)?.work_id ?? null : null);

const ANSWER = '/api/permisos/responder';
const act = (id, label, body, extra = {}) => ({ id, label, method: 'POST', path: ANSWER, body, ...extra });

/**
 * Los botones de una tarjeta de la Bandeja (o de cualquier pantalla que pinte acciones genéricas) para una petición con su
 * descriptor `perm`: «Solo esta vez», «Recordar: permitir siempre» (con la duración a elegir) y «No» / «No, nunca».
 * Si la acción es crítica (límites duros), solo «Solo esta vez» y «No». Siempre con el ámbito más estrecho.
 */
export function answerActions(perm, { primary = true, onceId = 'once', denyId = 'deny' } = {}) {
  const { kind, id } = perm;
  const base = { kind, id };
  const out = [act(onceId, 'Solo esta vez', { ...base, decision: 'once' }, { primary })];
  if (perm.rememberable) {
    const choices = perm.expiries.filter((e) => kind !== 'secret' || e.id !== 'project_end').map((e) => ({ id: e.id, label: e.label[0].toUpperCase() + e.label.slice(1), body: { ...base, decision: 'always', expiry: e.id } }));
    out.push(act('always', 'Recordar: permitir siempre', { ...base, decision: 'always', expiry: 'forever' }, { choices, choicesLabel: '¿Durante cuánto tiempo puede hacerlo sin preguntar?' }));
  }
  out.push(act(denyId, 'No', { ...base, decision: 'deny' }));
  if (perm.deniable_forever) out.push(act('never', 'No, nunca', { ...base, decision: 'never', expiry: 'forever' }));
  return out;
}
