import { logEvent } from './events.js';
import {
  PermissionError, agentRules, createRule, criticalReason, describeRule, listRules, revokeRule, updateRule,
} from './permissions.js';
import {
  changeRequest, planRequest, ruleFromScope, secretRequest, vmRequest, workOfTicket, tellDenied,
} from './permission_requests.js';
import { applyAction as applyChange, dismissAction as dismissChange } from './connector_actions.js';
import { applyAction as applyChat, dismissAction as dismissChat } from './chat.js';
import { approvePlanNow, rejectPlanNow } from './api_approvals.js';

/**
 * «Permisos recordados» (/api/permisos):
 *   GET    /api/permisos/reglas[?state=active|expired|revoked]   las reglas que puede ver quien pregunta
 *   POST   /api/permisos/reglas                                   crear una a mano
 *   PATCH  /api/permisos/reglas/:id                               cambiar permitir/no, ámbito o duración
 *   DELETE /api/permisos/reglas/:id                               revocar (deja de aplicarse al instante)
 *   GET    /api/permisos/agente/:id                               lo que un agente puede hacer solo
 *   POST   /api/permisos/responder   { kind, id, decision, scope?, expiry?, reason? }
 *        kind: change | chat | plan | vm | secret
 *        decision: once (solo esta vez) | deny (no) | always (recordar: permitir siempre) | never (no, nunca)
 *        scope: { agent: this|any, project: this|all, action: this|all }  (lo más estrecho por defecto)
 *        expiry: forever | 30d | project_end
 * Responder exige poder decidir esa petición (administrador o responsable del proyecto; las credenciales, administrador).
 */
export async function permisosApi({ db, vault = null, vms = null, runtime, req, res, user, parts, h, access, env = process.env }) {
  const [resource, area, id] = parts;
  if (resource !== 'permisos') return false;
  const actor = `user:${user.username}`;
  const send = (status, body) => h.send(res, status, body);
  const wrap = async (fn) => {
    try { return await fn(); } catch (e) { if (e instanceof PermissionError) throw new h.HttpError(e.status, e.message); throw e; }
  };

  if (area === 'reglas') {
    if (!id && req.method === 'GET') { send(200, listRules(db, access, { state: new URL(req.url, 'http://x').searchParams.get('state') })); return true; }
    if (!id && req.method === 'POST') {
      const b = await h.readJson(req);
      const rule = await wrap(() => createRule(db, b, { actor, access }));
      send(201, describeRule(db, rule));
      return true;
    }
    if (id && req.method === 'PATCH') {
      const b = await h.readJson(req);
      const rule = await wrap(() => updateRule(db, id, b, { actor, access }));
      send(200, describeRule(db, rule));
      return true;
    }
    if (id && req.method === 'DELETE') {
      const rule = await wrap(() => revokeRule(db, id, { actor, access }));
      revokeGrantsOf(vault, rule, actor);
      send(200, describeRule(db, rule));
      return true;
    }
  }
  if (area === 'agente' && id && req.method === 'GET') { send(200, agentRules(db, id, access)); return true; }

  if (area === 'responder' && req.method === 'POST') {
    const b = await h.readJson(req);
    send(200, await wrap(() => answer({ db, vault, vms, runtime, h, user, actor, access, env }, b)));
    return true;
  }
  return false;
}

/** Una regla de credencial revocada también retira las concesiones que dio. */
function revokeGrantsOf(vault, rule, actor) {
  if (!vault || rule.kind !== 'secret' || !rule.source_ref?.startsWith('secret:')) return;
  const reqId = rule.source_ref.slice(7);
  try { for (const g of vault.grants()) if (g.request_id === reqId) vault.revokeGrant(g.id, actor); } catch { /* sin concesiones */ }
}

const DECISIONS = ['once', 'deny', 'always', 'never'];
const DENY_REASON = 'No autorizado por la persona responsable';

/** Después de decidir, la tarea que esperaba sigue (si ya no queda nada pendiente suyo). */
function resume(h, db, ticketId, actor) {
  if (!ticketId || !h.jobs) return false;
  const t = db.prepare('SELECT status, assignee_id FROM tickets WHERE id = ?').get(ticketId);
  if (!t || t.status === 'done' || !t.assignee_id) return false;
  const pending = db.prepare("SELECT 1 AS x FROM connector_actions WHERE source_type = 'ticket' AND source_id = ? AND status = 'proposed'").get(ticketId)
    ?? db.prepare("SELECT 1 AS x FROM approvals WHERE ticket_id = ? AND status = 'pending'").get(ticketId);
  if (pending) return false;
  try { h.jobs.enqueue(ticketId, actor); return true; } catch { return false; }
}

async function answer(ctx, b) {
  const { db, vault, vms, runtime, h, user, actor, access, env } = ctx;
  const { kind, id, decision } = b;
  if (!DECISIONS.includes(decision)) throw new PermissionError('decision debe ser once, deny, always o never');
  const remember = decision === 'always' || decision === 'never';
  const effect = decision === 'always' ? 'allow' : 'deny';
  const refuse = (m, s = 403) => { throw new PermissionError(m, s); };
  let req; let ticketId = null; let run; let source;

  if (kind === 'change') {
    const a = db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(id);
    if (!a || !(a.project_id ? access.can(a.project_id) : access.admin)) refuse('Cambio no encontrado', 404);
    if (!(access.admin || access.isManager(a.project_id ?? 'general'))) refuse('Solo un administrador o el responsable del proyecto decide sobre los cambios en sistemas externos');
    if (a.status !== 'proposed') refuse('Este cambio ya se decidió', 409);
    req = changeRequest(db, a); ticketId = a.source_type === 'ticket' ? a.source_id : null; source = `change:${id}`;
    if (decision === 'once' || decision === 'always') run = () => applyChange(db, vault, id, user, access);
    else run = () => { const r = dismissChange(db, id, user, access); if (ticketId) tellDenied(db, ticketId, `NO AUTORIZADO por ${user.username}: «${a.title}» (${a.connector_name} › ${a.tool}). No vuelvas a proponer este cambio salvo que te lo pidan.`); return r; };
  } else if (kind === 'chat') {
    const a = db.prepare('SELECT a.*, c.project_id AS conv_project FROM chat_actions a JOIN chat_conversations c ON c.id = a.conversation_id WHERE a.id = ?').get(id);
    if (!a || a.kind !== 'connector_call') refuse('Acción no encontrada', 404);
    const p = JSON.parse(a.payload);
    if (p.assign) refuse('Asignar trabajo en Gestión lo decide siempre una persona, solo esta vez', 409);
    const pid = a.conv_project ?? 'general';
    if (!(access.admin || access.isManager(pid))) refuse('Solo un administrador o el responsable del proyecto decide sobre este cambio');
    req = changeRequest(db, { agent_id: 'it-manager', project_id: a.conv_project ?? null, connector_id: p.connector_id, tool: p.tool, arguments: p.arguments });
    source = `chat:${id}`;
    run = decision === 'once' || decision === 'always'
      ? () => applyChat(db, runtime, id, user, access, env, vault, { worker: h.jobs })
      : () => dismissChat(db, id, user);
  } else if (kind === 'plan') {
    const a = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
    if (!a || !access.can(a.project_id)) refuse('Aprobación no encontrada', 404);
    if (!access.isManager(a.project_id)) refuse('Solo los administradores y responsables del proyecto deciden sobre las acciones');
    const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(a.ticket_id);
    req = planRequest(db, a, ticket); source = `plan:${id}`;
    run = decision === 'once' || decision === 'always'
      ? () => approvePlanNow(db, h, a, actor, { note: b.note }, env)
      : () => rejectPlanNow(db, user, a, actor, String(b.reason ?? '').trim().length >= 5 ? b.reason : DENY_REASON);
  } else if (kind === 'vm') {
    if (!vms) refuse('Las máquinas virtuales no están activas en este servidor', 409);
    const v = db.prepare('SELECT * FROM vms WHERE id = ?').get(id);
    if (!v || !access.can(v.project_id)) refuse('No encontrado', 404);
    if (!access.isManager(v.project_id)) refuse('Solo los administradores y responsables del proyecto deciden sobre las máquinas');
    req = vmRequest(db, { projectId: v.project_id, agentId: v.agent_id, template: v.template_name }); ticketId = v.ticket_id; source = `vm:${id}`;
    run = decision === 'once' || decision === 'always' ? () => vms.decide(id, true, actor) : () => vms.decide(id, false, actor, { reason: b.reason || DENY_REASON });
  } else if (kind === 'secret') {
    if (!vault) refuse('El vault de secretos no está activo en este servidor', 409);
    if (!access.admin) refuse('Solo los administradores deciden sobre las credenciales');
    const q = vault.request(id);
    if (!q) refuse('Petición no encontrada', 404);
    const secret = q.secret_id ? vault.list().find((s) => s.id === q.secret_id) : null;
    if (remember && !secret) refuse('Esa credencial todavía no existe: créala o elige una antes de recordar nada', 409);
    req = secretRequest({ agentId: q.agent_id, projectId: q.project_id, secret: secret ?? { name: q.secret_name ?? q.wanted } }); ticketId = q.ticket_id; source = `secret:${id}`;
    const expiry = b.expiry ?? 'forever';
    if (remember && effect === 'allow' && expiry === 'project_end') refuse('Para una credencial elige «para siempre» o «30 días»', 400);
    run = decision === 'once' ? () => vault.decideRequest(id, 'approve', { actor, duration: '1h', note: 'Solo esta vez (1 hora)' })
      : decision === 'always' ? () => vault.decideRequest(id, 'approve', expiry === '30d' ? { actor, duration: '7d' } : { actor, duration: 'always' })
        : () => vault.decideRequest(id, 'reject', { actor, note: b.reason || DENY_REASON });
  } else throw new PermissionError('kind debe ser change, chat, plan, vm o secret');

  // Lo que no se puede recordar nunca (borrar, dinero, credenciales, permisos, auditoría…) solo se contesta «solo esta vez» o «no».
  const crit = criticalReason(req.critical);
  if (remember && crit) throw new PermissionError(`Esto no se puede recordar: ${crit.why}. Solo se puede decidir esta vez.`, 409);
  if (decision === 'always' && req.blocked) throw new PermissionError(`No se puede recordar: ${req.blocked}`, 409);

  // La regla se crea ANTES (si algo no cuadra: permisos, ámbito, duración…, no se hace nada) y se retira si luego no se pudo decidir.
  let rule = null;
  if (remember) {
    const input = ruleFromScope(req, b.scope, { effect, expiry: b.expiry ?? 'forever', workId: workOfTicket(db, ticketId), source, note: b.note ?? '' });
    rule = createRule(db, input, { actor, access, critical: effect === 'allow' ? req.critical : [] });
  }
  let result;
  try {
    result = await run();
  } catch (e) {
    if (rule && !rule.uses) { db.prepare('DELETE FROM permission_rules WHERE id = ?').run(rule.id); logEvent(db, { actor, type: 'permission_rule_withdrawn', entity_type: 'permission_rule', entity_id: rule.id, detail: { why: String(e.message).slice(0, 200) } }); }
    throw e;
  }
  logEvent(db, {
    actor, type: 'permission_answered', entity_type: kind, entity_id: id, project_id: req.projectId,
    detail: { decision, agent: req.agentId, tool: req.tool, target: req.target, rule: rule?.id ?? null, scope: rule ? describeRule(db, rule).scope : null },
  });
  const resumed = resume(h, db, ticketId, actor);
  return { result, rule: rule ? describeRule(db, rule) : null, resumed };
}
