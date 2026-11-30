-- Permisos por proyecto: un usuario 'member' solo ve y trabaja en los proyectos donde esta asignado.
-- Los administradores ven todos. Roles dentro del proyecto: 'member' (trabaja) y 'manager' (ademas aprueba acciones).

CREATE TABLE project_members (
  project_id TEXT   NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id    TEXT   NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role       TEXT   NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'manager')),
  added_at   BIGINT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX idx_members_user ON project_members (user_id);

-- Para no dejar a nadie sin acceso al actualizar: los miembros que ya existian entran en los proyectos que ya existian.
INSERT INTO project_members (project_id, user_id, role, added_at)
  SELECT p.id, u.id, 'member', 0 FROM projects p, users u WHERE u.role = 'member';
