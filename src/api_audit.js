import { randomUUID } from 'node:crypto';
import { AUDIT_AREAS, FINDING_STATUSES, SEVERITIES, cancelAudit, publicProject, startAudit, waiveAudit } from './audit.js';
import { logEvent } from './events.js';

const PRIORITY_OF = { critical: 'urgent', high: 'high', medium: 'medium', low: 'low', info: 'low' };

/** Rutas de auditoria: estado y control por proyecto, hallazgos, inventario y areas. Devuelve true si atendio la peticion. */
export async function auditApi({ db, req, res, url, user, parts, env, h, access }) {
  const [resource, id, sub, subId] = parts;
  const actor = `user:${user.username}`;
  const q = (n) => url.searchParams.get(n);
  const project = (pid) => {
    const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
    if (!p) throw new h.HttpError(404, 'Proyecto no encontrado');
    return p;
  };

  if (resource === 'audit' && id === 'areas' && req.method === 'GET') {
    h.send(res, 200, AUDIT_AREAS.map((a) => ({ id: a.id, title: a.title, agent: a.agent, checklist: a.checklist })));
    return true;
  }

  if (resource === 'projects' && id && sub === 'audit') {
    if (req.method === 'GET' && !subId) {
      const p = project(id);
      const audits = db.prepare('SELECT * FROM project_audits WHERE project_id = ? ORDER BY version DESC').all(id);
      const findings = db.prepare("SELECT severity, COUNT(*) AS n FROM audit_findings WHERE project_id = ? AND kind = 'finding' AND status IN ('open', 'accepted') GROUP BY severity").all(id);
      const gaps = Number(db.prepare("SELECT COUNT(*) AS n FROM audit_findings WHERE project_id = ? AND kind = 'gap' AND status IN ('open', 'accepted')").get(id).n);
      const inventory = Number(db.prepare('SELECT COUNT(*) AS n FROM audit_inventory WHERE project_id = ?').get(id).n);
      const current = audits.find((a) => a.status === 'in_progress') ?? null;
      const tickets = current ? db.prepare('SELECT id, title, status, assignee_id, kind, audit_area FROM tickets WHERE audit_id = ? ORDER BY created_at').all(current.id) : [];
      h.send(res, 200, {
        project: publicProject(p, env),
        audits: audits.map(({ report, ...a }) => ({ ...a, has_report: !!report })),
        report: (audits.find((a) => a.report) ?? {}).report ?? null,
        current_tickets: tickets,
        findings: Object.fromEntries(findings.map((f) => [f.severity, Number(f.n)])),
        gaps,
        inventory,
      });
      return true;
    }
    if (req.method === 'POST' && subId === 'start') {
      const r = startAudit(db, project(id), actor);
      h.send(res, 201, r);
      return true;
    }
    if (req.method === 'POST' && subId === 'waive') {
      const body = await h.readJson(req);
      waiveAudit(db, project(id), body.reason, actor);
      h.send(res, 200, publicProject(project(id), env));
      return true;
    }
    if (req.method === 'POST' && subId === 'cancel') {
      cancelAudit(db, project(id), actor);
      h.send(res, 200, publicProject(project(id), env));
      return true;
    }
  }

  if (resource === 'findings') {
    const finding = (fid) => {
      const f = db.prepare('SELECT * FROM audit_findings WHERE id = ?').get(fid);
      if (!f) throw new h.HttpError(404, 'Hallazgo no encontrado');
      return f;
    };
    if (!id && req.method === 'GET') {
      const where = [];
      const args = [];
      for (const f of ['project_id', 'severity', 'status', 'area', 'kind', 'audit_id']) if (q(f)) { where.push(`${f} = ?`); args.push(q(f)); }
      const scope = access.sql('project_id');
      where.push(scope.clause);
      args.push(...scope.args);
      const rows = db.prepare(`SELECT * FROM audit_findings ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, created_at DESC LIMIT 500`).all(...args);
      h.send(res, 200, rows);
      return true;
    }
    if (id && !sub && req.method === 'GET') { h.send(res, 200, finding(id)); return true; }
    if (id && !sub && req.method === 'PATCH') {
      finding(id);
      const body = await h.readJson(req);
      const sets = {};
      if ('status' in body) {
        if (!FINDING_STATUSES.includes(body.status)) throw new h.HttpError(400, 'status no válido');
        sets.status = body.status;
      }
      if ('severity' in body) {
        if (!SEVERITIES.includes(body.severity)) throw new h.HttpError(400, 'severity no valida');
        sets.severity = body.severity;
      }
      const keys = Object.keys(sets);
      if (!keys.length) throw new h.HttpError(400, 'Nada que actualizar');
      db.prepare(`UPDATE audit_findings SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => sets[k]), Date.now(), id);
      h.send(res, 200, finding(id));
      return true;
    }
    // Convierte un hallazgo en un ticket de trabajo (backlog) para corregirlo.
    if (id && sub === 'ticket' && req.method === 'POST') {
      const f = finding(id);
      const tid = randomUUID();
      const now = Date.now();
      db.prepare(
        `INSERT INTO tickets (id, title, description, status, priority, project_id, created_at, updated_at)
         VALUES (?, ?, ?, 'backlog', ?, ?, ?, ?)`,
      ).run(
        tid, `Corregir: ${f.title}`.slice(0, 200),
        `Hallazgo de auditoria (${f.area}, ${f.severity}).\n\nEvidencia:\n${f.evidence || '(sin evidencia)'}\n\nRecomendacion:\n${f.recommendation || '(sin recomendacion)'}`,
        PRIORITY_OF[f.severity] ?? 'medium', f.project_id, now, now,
      );
      db.prepare("UPDATE audit_findings SET status = 'accepted', updated_at = ? WHERE id = ? AND status = 'open'").run(now, id);
      logEvent(db, { actor, type: 'finding_ticket_created', entity_type: 'ticket', entity_id: tid, project_id: f.project_id, detail: { finding: id } });
      h.send(res, 201, db.prepare('SELECT * FROM tickets WHERE id = ?').get(tid));
      return true;
    }
  }

  if (resource === 'inventory' && !id && req.method === 'GET') {
    const where = [];
    const args = [];
    for (const f of ['project_id', 'category']) if (q(f)) { where.push(`${f} = ?`); args.push(q(f)); }
    const scope = access.sql('project_id');
    where.push(scope.clause);
    args.push(...scope.args);
    h.send(res, 200, db.prepare(`SELECT * FROM audit_inventory ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY category, name LIMIT 1000`).all(...args));
    return true;
  }
  return false;
}
