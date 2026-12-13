/**
 * Permisos por proyecto. Un administrador ve y modifica todo. Un miembro solo ve los proyectos en los que esta
 * asignado (rol 'member' o 'manager'); lo demas responde como si no existiera (404), para no revelar que existe.
 */
export function makeAccess(db, user) {
  const admin = user.role === 'admin';
  const roles = new Map(admin ? [] : db.prepare('SELECT project_id, role FROM project_members WHERE user_id = ?').all(user.id).map((r) => [r.project_id, r.role]));
  const ids = admin ? null : [...roles.keys()];
  return {
    admin,
    ids, // null = todos
    can: (pid) => admin || (pid != null && roles.has(pid)),
    role: (pid) => (admin ? 'manager' : roles.get(pid) ?? null),
    isManager: (pid) => admin || roles.get(pid) === 'manager',
    /** Fragmento SQL para filtrar una columna de proyecto: { clause, args }. */
    sql(col) {
      if (admin) return { clause: '1 = 1', args: [] };
      if (!ids.length) return { clause: '0 = 1', args: [] };
      return { clause: `${col} IN (${ids.map(() => '?').join(', ')})`, args: ids };
    },
  };
}

/**
 * A que proyecto pertenece una entidad identificada por recurso e id.
 * { kind: 'project', id } | { kind: 'global' } (visible a todos, solo admin la modifica) | { kind: 'none' } (sin proyecto o no existe).
 */
export function targetOf(db, resource, id) {
  const project = (sql) => {
    const r = db.prepare(sql).get(id);
    return r?.pid ? { kind: 'project', id: r.pid } : { kind: 'none' };
  };
  switch (resource) {
    case 'tickets': return project('SELECT project_id AS pid FROM tickets WHERE id = ?');
    case 'projects': return project('SELECT id AS pid FROM projects WHERE id = ?');
    case 'jobs': return project('SELECT t.project_id AS pid FROM jobs j JOIN tickets t ON t.id = j.ticket_id WHERE j.id = ?');
    case 'improvements': return project('SELECT project_id AS pid FROM improvement_requests WHERE id = ?');
    case 'vms': return project('SELECT project_id AS pid FROM vms WHERE id = ?');
    case 'approvals': return project('SELECT project_id AS pid FROM approvals WHERE id = ?');
    case 'questions': return project('SELECT t.project_id AS pid FROM messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.id = ?');
    case 'findings': return project('SELECT project_id AS pid FROM audit_findings WHERE id = ?');
    case 'work': return project('SELECT project_id AS pid FROM work_projects WHERE id = ?');
    case 'memory': {
      const m = db.prepare('SELECT scope, project_id AS pid FROM memory_nodes WHERE id = ?').get(id);
      if (!m) return { kind: 'none' };
      return m.scope === 'global' ? { kind: 'global' } : { kind: 'project', id: m.pid };
    }
    case 'connectors': {
      const c = db.prepare('SELECT scope, project_id AS pid FROM connectors WHERE id = ?').get(id);
      if (!c) return { kind: 'none' };
      return c.scope === 'shared' ? { kind: 'global' } : { kind: 'project', id: c.pid };
    }
    default: return null; // recurso sin proyecto (agentes, expertos...)
  }
}
