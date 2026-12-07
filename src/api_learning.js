import { randomUUID } from 'node:crypto';
import { logEvent, publicEvent } from './events.js';
import { buildGraph } from './graph.js';
import { applyVerdict } from './learning.js';
import { KINDS, createMemory, publicMemory, retrieve, sanitize } from './memory.js';
import { listSkills, setDeclaredSkills } from './skills.js';
import { retireAgent } from './subagents.js';
import { stats } from './stats.js';
import { billingView } from './billing.js';

/**
 * Rutas de memoria, grafo, estadisticas, auditoria, habilidades, subagentes y veredictos.
 * Devuelve true si ha atendido la peticion. `h` trae los ayudantes del servidor (send, readJson, HttpError...).
 */
export async function learningApi({ db, req, res, url, user, parts, env, h, access }) {
  const [resource, id, sub, subId] = parts;
  const isAdmin = user.role === 'admin';
  const actor = `user:${user.username}`;
  const q = (name) => url.searchParams.get(name);

  if ((resource === 'graph' || resource === 'stats') && !access.admin && !q('project_id')) {
    throw new h.HttpError(400, 'project_id es obligatorio');
  }
  if (resource === 'graph' && req.method === 'GET') {
    h.send(res, 200, buildGraph(db, { projectId: q('project_id') }));
    return true;
  }
  if (resource === 'stats' && req.method === 'GET') {
    // Con suscripción, el panel enseña el uso del plan en lugar de dólares.
    h.send(res, 200, { ...stats(db, { projectId: q('project_id'), env, restricted: !access.admin }), billing: billingView(env) });
    return true;
  }
  if (resource === 'events' && req.method === 'GET') {
    if (!isAdmin) throw new h.HttpError(403, 'Solo para administradores');
    const where = [];
    const args = [];
    for (const f of ['project_id', 'type', 'actor']) if (q(f)) { where.push(`${f} = ?`); args.push(q(f)); }
    const limit = Math.min(Number(q('limit') ?? 100) || 100, 500);
    const rows = db.prepare(`SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC LIMIT ?`).all(...args, limit);
    h.send(res, 200, rows.map(publicEvent));
    return true;
  }

  // ---- Habilidades y subagentes de un agente
  if (resource === 'agents' && id && sub === 'skills') {
    const agent = db.prepare('SELECT id FROM agents WHERE id = ?').get(id);
    if (!agent) throw new h.HttpError(404, 'Agente no encontrado');
    if (req.method === 'GET') { h.send(res, 200, listSkills(db, id)); return true; }
    if (req.method === 'PUT') {
      const body = await h.readJson(req);
      if (!Array.isArray(body.skills)) throw new h.HttpError(400, 'skills debe ser una lista');
      setDeclaredSkills(db, id, body.skills);
      logEvent(db, { actor, type: 'skills_set', entity_type: 'agent', entity_id: id });
      h.send(res, 200, listSkills(db, id));
      return true;
    }
  }
  if (resource === 'agents' && id && sub === 'retire' && req.method === 'POST') {
    const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    if (!a) throw new h.HttpError(404, 'Agente no encontrado');
    if (a.kind !== 'sub') throw new h.HttpError(409, 'Solo se pueden retirar subagentes');
    retireAgent(db, id);
    logEvent(db, { actor, type: 'subagent_retired', entity_type: 'agent', entity_id: id });
    h.send(res, 200, { retired: id });
    return true;
  }

  // ---- Veredicto humano explicito sobre un ticket (ademas del implicito al cambiar de estado)
  if (resource === 'tickets' && id && sub === 'verdict' && req.method === 'POST') {
    const body = await h.readJson(req);
    if (typeof body.good !== 'boolean') throw new h.HttpError(400, 'good debe ser true o false');
    if (!db.prepare('SELECT 1 AS x FROM tickets WHERE id = ?').get(id)) throw new h.HttpError(404, 'Ticket no encontrado');
    h.send(res, 200, { applied: applyVerdict(db, id, body.good, actor) });
    return true;
  }

  // ---- Memoria
  if (resource === 'memory') {
    const node = (mid) => {
      const m = db.prepare('SELECT * FROM memory_nodes WHERE id = ?').get(mid);
      if (!m) throw new h.HttpError(404, 'Recuerdo no encontrado');
      return m;
    };
    if (!id && req.method === 'GET') {
      const pid = q('project_id');
      const status = q('status') ?? 'active';
      if (q('q')) {
        h.send(res, 200, retrieve(db, { projectId: pid, query: q('q'), limit: 50, maxChars: 200000 }).map(publicMemory));
        return true;
      }
      const scope = access.sql('project_id');
      const rows = db
        .prepare(`SELECT * FROM memory_nodes WHERE status = ? AND (? IS NULL OR scope = 'global' OR project_id = ?) AND (scope = 'global' OR ${scope.clause}) ORDER BY confidence DESC, updated_at DESC LIMIT 500`)
        .all(status, pid, pid, ...scope.args);
      h.send(res, 200, rows.map(publicMemory));
      return true;
    }
    if (!id && req.method === 'POST') {
      const body = await h.readJson(req);
      const scope = body.scope === 'global' ? 'global' : 'project';
      if (scope === 'global' && !isAdmin) throw new h.HttpError(403, 'Solo los administradores crean memoria global');
      if (scope === 'project' && !access.can(body.project_id)) throw new h.HttpError(404, 'Proyecto no encontrado');
      if (scope === 'project' && !db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(body.project_id)) {
        throw new h.HttpError(400, 'project_id no existe');
      }
      const r = createMemory(db, { ...body, scope, author: 'humano', confidence: 0.8 });
      if (!r) throw new h.HttpError(400, 'title es obligatorio');
      logEvent(db, { actor, type: r.merged ? 'memory_reinforced' : 'memory_created', entity_type: 'memory', entity_id: r.id, project_id: body.project_id ?? null });
      h.send(res, 201, publicMemory(node(r.id)));
      return true;
    }
    if (id === 'edges') {
      if (req.method === 'POST') {
        const b = await h.readJson(req);
        const a = node(b.from_id);
        const c = node(b.to_id);
        for (const n of [a, c]) if (!access.admin && n.scope === 'project' && !access.can(n.project_id)) throw new h.HttpError(404, 'Recuerdo no encontrado');
        if (b.from_id === b.to_id) throw new h.HttpError(400, 'No se puede enlazar un recuerdo consigo mismo');
        const eid = randomUUID();
        db.prepare('INSERT OR IGNORE INTO memory_edges (id, from_id, to_id, relation, weight, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(
          eid, b.from_id, b.to_id, sanitize(b.relation || 'relacionado', 40), Date.now(),
        );
        h.send(res, 201, { id: eid });
        return true;
      }
      if (req.method === 'DELETE' && sub) {
        const e = db.prepare('SELECT * FROM memory_edges WHERE id = ?').get(sub);
        if (e && !access.admin) {
          for (const nid of [e.from_id, e.to_id]) {
            const n = db.prepare('SELECT scope, project_id FROM memory_nodes WHERE id = ?').get(nid);
            if (n && n.scope === 'project' && !access.can(n.project_id)) throw new h.HttpError(404, 'Enlace no encontrado');
          }
        }
        db.prepare('DELETE FROM memory_edges WHERE id = ?').run(sub);
        h.send(res, 200, { deleted: sub });
        return true;
      }
    }
    if (id && id !== 'edges' && req.method === 'GET') {
      const m = node(id);
      const edges = db.prepare('SELECT * FROM memory_edges WHERE from_id = ? OR to_id = ?').all(id, id);
      h.send(res, 200, { ...publicMemory(m), edges });
      return true;
    }
    if (id && id !== 'edges' && req.method === 'PATCH') {
      const cur = node(id);
      const b = await h.readJson(req);
      const sets = {};
      if ('title' in b) sets.title = sanitize(b.title, 200) || cur.title;
      if ('body' in b) sets.body = sanitize(b.body, 4000);
      if ('kind' in b) {
        if (!KINDS.includes(b.kind)) throw new h.HttpError(400, 'kind no válido');
        sets.kind = b.kind;
      }
      if ('tags' in b) sets.tags = JSON.stringify((Array.isArray(b.tags) ? b.tags : []).filter((t) => typeof t === 'string').map((t) => t.toLowerCase().slice(0, 30)).slice(0, 8));
      if ('pinned' in b) sets.pinned = b.pinned ? 1 : 0;
      if ('status' in b) {
        if (!['active', 'archived'].includes(b.status)) throw new h.HttpError(400, 'status no válido');
        sets.status = b.status;
      }
      if ('confidence' in b) {
        if (!Number.isFinite(b.confidence) || b.confidence < 0 || b.confidence > 1) throw new h.HttpError(400, 'confidence debe estar entre 0 y 1');
        sets.confidence = b.confidence;
      }
      if ('scope' in b) {
        if (!isAdmin) throw new h.HttpError(403, 'Solo los administradores cambian el ambito');
        if (b.scope === 'global') { sets.scope = 'global'; sets.project_id = null; }
        else if (b.scope === 'project' && db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(b.project_id)) { sets.scope = 'project'; sets.project_id = b.project_id; }
        else throw new h.HttpError(400, 'scope/project_id no válidos');
      }
      const keys = Object.keys(sets);
      if (!keys.length) throw new h.HttpError(400, 'Nada que actualizar');
      db.prepare(`UPDATE memory_nodes SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => sets[k]), Date.now(), id);
      logEvent(db, { actor, type: 'memory_edited', entity_type: 'memory', entity_id: id, project_id: cur.project_id });
      h.send(res, 200, publicMemory(node(id)));
      return true;
    }
    if (id && id !== 'edges' && req.method === 'DELETE') {
      if (!isAdmin) throw new h.HttpError(403, 'Solo para administradores');
      const cur = node(id);
      db.prepare('DELETE FROM memory_nodes WHERE id = ?').run(id);
      logEvent(db, { actor, type: 'memory_deleted', entity_type: 'memory', entity_id: id, project_id: cur.project_id });
      h.send(res, 200, { deleted: id });
      return true;
    }
  }
  void subId;
  return false;
}
