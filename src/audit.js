import { autonomyOf } from './autonomy.js';
import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { createMemory } from './memory.js';
import { norm, parseBlock } from './protocol.js';
import { prompt } from './seed.js';
import { setDeclaredSkills } from './skills.js';

export class AuditError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
export const FINDING_STATUSES = ['open', 'accepted', 'fixed', 'wont_fix'];
const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const MAX_FINDINGS_PER_RUN = 30;
const MAX_INVENTORY_PER_RUN = 50;

/** La auditoria inicial es obligatoria salvo que se desactive expresamente (solo para pruebas o migraciones). */
export const auditRequired = (env = process.env) => env.TEAMIT_REQUIRE_AUDIT !== '0';
export const maxAuditAgeDays = (env = process.env) => Number(env.TEAMIT_AUDIT_MAX_AGE_DAYS ?? 180);

const AUDITOR_RULES =
  'Eres auditor: independiente, objetivo y riguroso. Trabajas SIEMPRE en solo lectura (no modificas nada), ' +
  'no das nada por sentado, y toda afirmacion lleva su evidencia (que has mirado: fichero, salida de un comando de solo lectura, ' +
  'pagina oficial). Si no puedes comprobar algo, lo registras como laguna, no como hecho. Sigues buenas practicas reconocidas (CIS Controls, NIST CSF, ISO 27001) ' +
  'y senalas tambien lo que FALTA, no solo lo que hay.';

/** Areas de auditoria: un auditor especializado por area. */
export const AUDIT_AREAS = [
  {
    id: 'infra', agent: 'aud-infra', title: 'Infraestructura y sistemas',
    checklist: ['Inventario de servidores, maquinas virtuales y equipos clave', 'Sistemas operativos y versiones (fin de soporte, parches pendientes)', 'Virtualizacion, almacenamiento y capacidad', 'Servicios criticos y sus dependencias', 'Gestion de cambios y monitorizacion basica'],
  },
  {
    id: 'redes', agent: 'aud-redes', title: 'Redes y comunicaciones',
    checklist: ['Topologia, segmentacion y VLAN', 'Reglas de firewall demasiado permisivas o sin documentar', 'VPN y acceso remoto', 'DNS, DHCP y Wi-Fi', 'Servicios expuestos a Internet y redundancia de conexion'],
  },
  {
    id: 'seguridad', agent: 'aud-seg', title: 'Seguridad',
    checklist: ['Gestion de vulnerabilidades y parches', 'Hardening, antimalware/EDR y cifrado', 'Registro de eventos y deteccion (logs, SIEM)', 'Gestion de secretos y credenciales', 'Respuesta a incidentes y cumplimiento aplicable (RGPD, ENS, ISO 27001 segun el caso)'],
  },
  {
    id: 'identidad', agent: 'aud-id', title: 'Identidad y Microsoft 365',
    checklist: ['Directorio (AD/Entra ID), MFA y acceso condicional', 'Cuentas privilegiadas, compartidas, huerfanas o sin uso', 'Ciclo de altas y bajas de usuarios', 'Licencias y configuracion de Exchange, Teams y SharePoint', 'Delegaciones y permisos excesivos'],
  },
  {
    id: 'continuidad', agent: 'aud-bak', title: 'Copias y continuidad',
    checklist: ['Alcance, frecuencia y retencion de las copias (regla 3-2-1, inmutabilidad)', 'Pruebas reales de restauracion', 'RPO/RTO acordados y plan de recuperacion ante desastres', 'Monitorizacion y alertas de copias', 'Capacidad y crecimiento'],
  },
  {
    id: 'documentacion', agent: 'aud-docs', title: 'Documentación y origen',
    checklist: ['Documentacion existente y su actualizacion', 'Procedencia del entorno, propietarios y responsables', 'Contratos, proveedores y garantias', 'Deuda tecnica y conocimiento que solo tiene una persona', 'Historial de incidentes y repositorios/codigo si aplica'],
  },
  {
    id: 'costes', agent: 'aud-costes', title: 'Costes y licencias',
    checklist: ['Licencias y suscripciones: uso real frente a lo contratado', 'Contratos y renovaciones proximas', 'Hardware en garantia o fuera de ella', 'Gasto cloud y duplicidades', 'Oportunidades de ahorro con su riesgo'],
  },
];

/** Equipo de auditoria. El coordinador cuelga del IT Manager y cada auditor del coordinador. */
export const AUDIT_TEAM = [
  {
    id: 'aud-lead', name: 'Coordinador de Auditoría', title: 'Coordinador de auditoría', manager_id: 'it-manager',
    role: 'Coordinas la auditoria inicial de cada proyecto: preparas el plan, controlas que cada area este cubierta, y consolidas los resultados en un informe claro con los riesgos priorizados y un plan de actuacion. No haces el trabajo de campo: lo hacen los auditores de cada area. ' + AUDITOR_RULES,
    skills: ['auditoria', 'gestion de riesgos', 'informes'],
  },
  ...AUDIT_AREAS.map((a) => ({
    id: a.agent, name: `Auditor de ${a.title}`, title: `Auditor de ${a.title[0].toLowerCase() + a.title.slice(1)}`, manager_id: 'aud-lead',
    role: `Auditor especializado en ${a.title.toLowerCase()}. ${AUDITOR_RULES}`,
    skills: ['auditoria', a.id],
  })),
];

/** Crea los agentes de auditoria que falten (idempotente). Devuelve cuantos creo. */
export function ensureAuditTeam(db) {
  if (!db.prepare("SELECT 1 AS x FROM agents WHERE id = 'it-manager'").get()) return 0;
  let n = 0;
  for (const a of AUDIT_TEAM) {
    if (db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(a.id)) continue;
    db.prepare(
      `INSERT INTO agents (id, name, title, department, manager_id, system_prompt, created_at)
       VALUES (?, ?, ?, 'auditoria', ?, ?, ?)`,
    ).run(a.id, a.name, a.title, a.manager_id, prompt(a.role), Date.now());
    setDeclaredSkills(db, a.id, a.skills);
    n += 1;
  }
  return n;
}

// ------------------------------------------------------------------ tickets y puerta de entrada

export const isAuditKind = (kind) => kind === 'audit_area' || kind === 'audit_lead';

/** True si el ticket es de auditoria o cuelga (consultas, subagentes) de un ticket de auditoria. */
export function isAuditTicket(db, ticket) {
  for (let t = ticket; t; t = t.parent_id ? db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.parent_id) : null) {
    if (isAuditKind(t.kind)) return true;
  }
  return false;
}

/**
 * Puerta de entrada: un proyecto sin auditoria inicial completada (o eximida) no ejecuta trabajo normal.
 * El coordinador no puede consolidar hasta que todas las areas esten aprobadas.
 */
export function assertCanRun(db, ticket, env = process.env) {
  if (ticket.kind === 'audit_lead') {
    const open = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE audit_id = ? AND kind = 'audit_area' AND status != 'done'").get(ticket.audit_id);
    if (Number(open.n) > 0) throw new AuditError('El coordinador no puede consolidar hasta que se aprueben todas las áreas de la auditoría');
  }
  if (!auditRequired(env) || isAuditTicket(db, ticket)) return;
  const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id);
  if (p && (p.audit_status === 'pending' || p.audit_status === 'in_progress')) {
    throw new AuditError(
      `El proyecto "${p.name}" ${p.audit_status === 'pending' ? 'aun no tiene auditoria inicial' : 'tiene la auditoria inicial en curso'}: ` +
        'los agentes no trabajaran en tickets normales hasta que se complete (o un administrador la exima con motivo).',
    );
  }
}

// ------------------------------------------------------------------ inicio, exencion, cancelacion

function leadDescription(project, version) {
  return [
    `Coordina la auditoria ${version > 1 ? `(version ${version}, re-auditoria) ` : ''}del proyecto "${project.name}".`,
    project.description ? `Descripcion del proyecto: ${project.description}` : '',
    `Cuando todas las areas esten aprobadas por una persona, consolida los resultados en un INFORME con: resumen ejecutivo, estado por area, ` +
      `riesgos priorizados (criticos primero), lagunas pendientes de verificar, inventario resumido y un PLAN DE ACTUACION ordenado por riesgo y esfuerzo. ` +
      `Si ves riesgos que cruzan varias areas, registralos como hallazgo transversal (bloque hallazgo, area "transversal"). ` +
      `Cuando una persona apruebe este informe, el proyecto queda auditado y se desbloquea el trabajo normal.`,
  ].filter(Boolean).join('\n\n');
}

function areaDescription(project, area) {
  const fresh = project.origin_type === 'new';
  return [
    `AUDITORIA INICIAL - AREA: ${area.title}`,
    `Proyecto: ${project.name}${project.description ? `\n${project.description}` : ''}`,
    fresh
      ? 'Origen: el proyecto PARTE DE CERO. Audita el origen: requisitos y alcance, restricciones, interesados, entorno de destino, dependencias y riesgos. Lo que todavia no existe se registra en el inventario con su estado y se define la linea base deseada.'
      : 'Origen: ya EXISTE un entorno o sistema. Audita lo existente tal y como esta hoy, sin suponer nada.',
    project.origin_notes ? `Notas del origen (aportadas por una persona):\n${project.origin_notes}` : 'No hay notas del origen: indica como lagunas todo lo que no puedas averiguar tu mismo.',
    `Carpeta de trabajo del proyecto: ${project.workdir ?? '(la carpeta general)'}. Los conectores disponibles se listan en el contexto.`,
    'Que revisar:\n' + area.checklist.map((c) => `- ${c}`).join('\n'),
    'Reglas obligatorias:\n' +
      '1. Solo lectura: no modifiques nada.\n' +
      '2. Cada hallazgo con su evidencia (que has mirado). Sin evidencia, registralo como laguna.\n' +
      '3. Aplica buenas practicas reconocidas y cita la referencia cuando la haya.\n' +
      '4. Indica tambien lo que falta, no solo lo que hay.',
    'Formato: un resumen en texto y, al final, bloques JSON:\n' +
      '```hallazgo\n[{"kind":"finding|gap","title":"...","severity":"info|low|medium|high|critical","evidence":"...","recommendation":"..."}]\n```\n' +
      '```inventario\n[{"category":"servidor|servicio|cuenta|dominio|licencia|repositorio|...","name":"...","details":"..."}]\n```',
  ].join('\n\n');
}

/** Inicia (o reinicia, version nueva) la auditoria de un proyecto: ticket del coordinador + uno por area. */
export function startAudit(db, project, actor) {
  if (project.audit_status === 'in_progress') throw new AuditError('Este proyecto ya tiene una auditoría en curso');
  ensureAuditTeam(db);
  const version = Number(db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM project_audits WHERE project_id = ?').get(project.id).v) + 1;
  const now = Date.now();
  const auditId = randomUUID();
  const leadId = randomUUID();
  const insertTicket = db.prepare(
    `INSERT INTO tickets (id, title, description, status, priority, assignee_id, parent_id, project_id, kind, audit_id, audit_area, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'high', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertTicket.run(leadId, `Auditoria ${version > 1 ? `v${version} ` : 'inicial '}- ${project.name}`.slice(0, 200), leadDescription(project, version), 'in_progress', 'aud-lead', null, project.id, 'audit_lead', auditId, null, now, now);
  db.prepare(
    `INSERT INTO project_audits (id, project_id, version, status, origin_type, origin_notes, lead_ticket_id, started_by, started_at)
     VALUES (?, ?, ?, 'in_progress', ?, ?, ?, ?, ?)`,
  ).run(auditId, project.id, version, project.origin_type, project.origin_notes, leadId, actor, now);
  const tickets = AUDIT_AREAS.map((area) => {
    const id = randomUUID();
    insertTicket.run(id, `Auditoria: ${area.title} - ${project.name}`.slice(0, 200), areaDescription(project, area), 'todo', area.agent, leadId, project.id, 'audit_area', auditId, area.id, now, now);
    return { id, area: area.id, agent: area.agent };
  });
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(
    randomUUID(), leadId, 'aud-lead', `Auditoria iniciada. Esperando a que los ${tickets.length} auditores completen sus areas y una persona las apruebe.`, now,
  );
  db.prepare("UPDATE projects SET audit_status = 'in_progress' WHERE id = ?").run(project.id);
  logEvent(db, { actor, type: 'audit_started', entity_type: 'project', entity_id: project.id, project_id: project.id, detail: { audit: auditId, version } });
  return { audit_id: auditId, version, lead_ticket_id: leadId, tickets };
}

/** Exime a un proyecto de la auditoria (solo administradores; el motivo queda registrado). */
export function waiveAudit(db, project, reason, actor) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length < 10) throw new AuditError('Indica el motivo de la exención (mínimo 10 caracteres)', 400);
  cancelOpenAudit(db, project.id, 'Auditoria cancelada por exencion del proyecto');
  db.prepare("UPDATE projects SET audit_status = 'waived', audit_waived_reason = ? WHERE id = ?").run(why.slice(0, 1000), project.id);
  logEvent(db, { actor, type: 'audit_waived', entity_type: 'project', entity_id: project.id, project_id: project.id, detail: { reason: why.slice(0, 500) } });
}

/** Cancela la auditoria en curso: el proyecto vuelve a "pendiente" y sus tickets quedan bloqueados. */
export function cancelAudit(db, project, actor) {
  if (project.audit_status !== 'in_progress') throw new AuditError('No hay ninguna auditoría en curso');
  cancelOpenAudit(db, project.id, 'Auditoria cancelada por una persona');
  db.prepare("UPDATE projects SET audit_status = 'pending' WHERE id = ?").run(project.id);
  logEvent(db, { actor, type: 'audit_cancelled', entity_type: 'project', entity_id: project.id, project_id: project.id });
}

function cancelOpenAudit(db, projectId, note) {
  const open = db.prepare("SELECT * FROM project_audits WHERE project_id = ? AND status = 'in_progress'").all(projectId);
  const now = Date.now();
  for (const a of open) {
    db.prepare("UPDATE project_audits SET status = 'cancelled' WHERE id = ?").run(a.id);
    const tickets = db.prepare("SELECT id FROM tickets WHERE audit_id = ? AND status NOT IN ('done')").all(a.id);
    for (const t of tickets) {
      db.prepare("UPDATE tickets SET status = 'blocked', updated_at = ? WHERE id = ?").run(now, t.id);
      db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, 'humano', note, now);
    }
  }
}

// ------------------------------------------------------------------ resultados de los auditores

/** Hallazgos, lagunas e inventario que un auditor reporta con los bloques `hallazgo` e `inventario`. */
export function ingestAuditBlocks(db, { ticket, agent, output }) {
  const out = { findings: [], inventory: [] };
  if (!isAuditKind(ticket.kind)) return out;
  const area = ticket.audit_area ?? 'transversal';
  const now = Date.now();
  for (const item of parseBlock(output, 'hallazgo').slice(0, MAX_FINDINGS_PER_RUN)) {
    const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 200) : '';
    if (!title) continue;
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim().slice(0, 4000) : '';
    // Integridad: un hallazgo sin evidencia no cuenta como hallazgo, es una laguna por verificar.
    const kind = item.kind === 'gap' || !evidence ? 'gap' : 'finding';
    const severity = kind === 'gap' ? 'info' : SEVERITIES.includes(item.severity) ? item.severity : 'medium';
    const key = norm(title);
    const dup = db
      .prepare("SELECT title FROM audit_findings WHERE project_id = ? AND area = ? AND status IN ('open', 'accepted')")
      .all(ticket.project_id, area)
      .some((r) => norm(r.title) === key);
    if (dup) continue;
    const id = randomUUID();
    db.prepare(
      `INSERT INTO audit_findings (id, project_id, audit_id, ticket_id, area, kind, title, severity, evidence, recommendation, author, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, ticket.project_id, ticket.audit_id, ticket.id, area, kind, title, severity, evidence, typeof item.recommendation === 'string' ? item.recommendation.trim().slice(0, 4000) : '', agent.id, now, now);
    out.findings.push(id);
  }
  for (const item of parseBlock(output, 'inventario').slice(0, MAX_INVENTORY_PER_RUN)) {
    const category = typeof item?.category === 'string' ? norm(item.category).slice(0, 40) : '';
    const name = typeof item?.name === 'string' ? item.name.trim().slice(0, 200) : '';
    if (!category || !name) continue;
    const details = typeof item.details === 'string' ? item.details.trim().slice(0, 2000) : '';
    const existing = db.prepare('SELECT id FROM audit_inventory WHERE project_id = ? AND category = ? AND name = ?').get(ticket.project_id, category, name);
    if (existing) {
      db.prepare('UPDATE audit_inventory SET details = ?, audit_id = ?, updated_at = ? WHERE id = ?').run(details, ticket.audit_id, now, existing.id);
      out.inventory.push(existing.id);
    } else {
      const id = randomUUID();
      db.prepare('INSERT INTO audit_inventory (id, project_id, audit_id, category, name, details, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, ticket.project_id, ticket.audit_id, category, name, details, agent.id, now, now,
      );
      out.inventory.push(id);
    }
  }
  return out;
}

/** El informe consolidado del coordinador se guarda en la auditoria (ultima version). */
export function saveReport(db, ticket, text) {
  if (ticket.kind !== 'audit_lead' || !ticket.audit_id) return;
  db.prepare('UPDATE project_audits SET report = ? WHERE id = ?').run(String(text).slice(0, 60000), ticket.audit_id);
}

/** Lineas para el prompt del coordinador: lo que han encontrado los auditores. */
export function auditDigest(db, ticket) {
  if (ticket.kind !== 'audit_lead' || !ticket.audit_id) return [];
  const findings = db
    .prepare("SELECT * FROM audit_findings WHERE audit_id = ? AND status != 'wont_fix'")
    .all(ticket.audit_id)
    .sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity]);
  const real = findings.filter((f) => f.kind === 'finding').slice(0, 40);
  const gaps = findings.filter((f) => f.kind === 'gap').slice(0, 20);
  const inv = db.prepare('SELECT category, COUNT(*) AS n FROM audit_inventory WHERE audit_id = ? GROUP BY category').all(ticket.audit_id);
  const areas = db.prepare("SELECT audit_area, title, status, id FROM tickets WHERE audit_id = ? AND kind = 'audit_area' ORDER BY created_at").all(ticket.audit_id);
  const lines = ['Resultados de los auditores (datos para tu informe):'];
  for (const a of areas) {
    const last = db.prepare('SELECT body FROM ticket_comments WHERE ticket_id = ? AND author != ? ORDER BY created_at DESC LIMIT 1').get(a.id, 'humano');
    lines.push(`## ${a.title} [${a.status}]\n${String(last?.body ?? '(sin resumen)').slice(0, 1200)}`);
  }
  lines.push(`Hallazgos (${real.length}):`, ...real.map((f) => `- [${f.severity}] ${f.area}: ${f.title} | evidencia: ${f.evidence.slice(0, 200)} | recomendacion: ${f.recommendation.slice(0, 200)}`));
  lines.push(`Lagunas por verificar (${gaps.length}):`, ...gaps.map((f) => `- ${f.area}: ${f.title}`));
  lines.push(`Inventario: ${inv.length ? inv.map((i) => `${i.category} ${i.n}`).join(', ') : '(vacio)'}`, '');
  return lines;
}

// ------------------------------------------------------------------ cierre

/** Una persona intenta cerrar un ticket de auditoria: el coordinador solo puede cerrarse con todas las areas aprobadas. */
export function assertCanClose(db, ticket, newStatus) {
  if (ticket.kind === 'audit_lead' && newStatus === 'done') {
    const open = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE audit_id = ? AND kind = 'audit_area' AND status != 'done'").get(ticket.audit_id);
    if (Number(open.n) > 0) throw new AuditError('No se puede aprobar el informe: faltan áreas de la auditoría por aprobar');
    const audit = db.prepare('SELECT report FROM project_audits WHERE id = ?').get(ticket.audit_id);
    if (!audit?.report) throw new AuditError('No se puede aprobar: el coordinador todavía no ha entregado el informe consolidado');
  }
}

/** Reaccion a que una persona apruebe un ticket de auditoria (area -> despierta al coordinador; informe -> cierra la auditoria). */
export function onAuditTicketDone(db, ticket, actor) {
  if (ticket.kind === 'audit_area') {
    const pending = Number(db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE audit_id = ? AND kind = 'audit_area' AND status != 'done'").get(ticket.audit_id).n);
    if (pending > 0) return;
    const audit = db.prepare('SELECT * FROM project_audits WHERE id = ?').get(ticket.audit_id);
    const lead = audit && db.prepare('SELECT * FROM tickets WHERE id = ?').get(audit.lead_ticket_id);
    if (lead && lead.status === 'in_progress') {
      const now = Date.now();
      db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ?").run(now, lead.id);
      db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), lead.id, 'aud-lead', 'Todas las areas estan aprobadas: ya se puede consolidar el informe.', now);
      logEvent(db, { actor: 'system', type: 'audit_ready_to_consolidate', entity_type: 'ticket', entity_id: lead.id, project_id: lead.project_id });
    }
    return;
  }
  if (ticket.kind === 'audit_lead') {
    const audit = db.prepare('SELECT * FROM project_audits WHERE id = ?').get(ticket.audit_id);
    if (!audit || audit.status !== 'in_progress') return;
    const now = Date.now();
    db.prepare("UPDATE project_audits SET status = 'completed', completed_at = ? WHERE id = ?").run(now, audit.id);
    db.prepare("UPDATE projects SET audit_status = 'completed', audited_at = ?, audit_waived_reason = NULL WHERE id = ?").run(now, audit.project_id);
    // Linea base en la memoria del proyecto: todo el equipo parte de lo que se audito.
    createMemory(db, {
      kind: 'entidad', title: `Linea base de la auditoria v${audit.version}`, body: audit.report.slice(0, 3500),
      scope: 'project', project_id: audit.project_id, author: 'aud-lead', confidence: 0.8, tags: ['auditoria'],
    });
    logEvent(db, { actor, type: 'audit_completed', entity_type: 'project', entity_id: audit.project_id, project_id: audit.project_id, detail: { audit: audit.id, version: audit.version } });
  }
}

// ------------------------------------------------------------------ vistas

/** Proyecto con su estado de auditoria y si esta caducada. */
export function publicProject(p, env = process.env, now = Date.now()) {
  const ageDays = p.audited_at ? Math.floor((now - p.audited_at) / 86_400_000) : null;
  return {
    ...p,
    allow_actions: !!p.allow_actions,
    autonomy: autonomyOf(p),
    browser_enabled: !!p.browser_enabled,
    egress_allow: (() => { try { return JSON.parse(p.egress_allow ?? '[]'); } catch { return []; } })(),
    audit_required: auditRequired(env),
    audit_age_days: ageDays,
    audit_stale: p.audit_status === 'completed' && ageDays !== null && ageDays > maxAuditAgeDays(env),
  };
}

export const publicFinding = (f) => f;
