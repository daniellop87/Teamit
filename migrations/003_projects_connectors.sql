-- Proyectos independientes y conectores (compartidos o propios de un proyecto).

CREATE TABLE projects (
  id          TEXT   NOT NULL PRIMARY KEY,
  name        TEXT   NOT NULL,
  description TEXT   NOT NULL DEFAULT '',
  workdir     TEXT,            -- subcarpeta relativa a TEAMIT_WORKDIR donde trabajan los agentes
  created_at  BIGINT NOT NULL
);

INSERT INTO projects (id, name, description, created_at) VALUES ('general', 'General', 'Proyecto por defecto', 0);

ALTER TABLE tickets ADD COLUMN project_id TEXT REFERENCES projects (id);
UPDATE tickets SET project_id = 'general';
CREATE INDEX idx_tickets_project ON tickets (project_id);

-- scope 'shared': disponible en todos los proyectos. scope 'project': solo en project_id.
-- config: JSON sin secretos. secret_env: NOMBRE de la variable de entorno que guarda el secreto (nunca el valor).
CREATE TABLE connectors (
  id         TEXT    NOT NULL PRIMARY KEY,
  name       TEXT    NOT NULL,
  type       TEXT    NOT NULL,
  scope      TEXT    NOT NULL CHECK (scope IN ('shared', 'project')),
  project_id TEXT    REFERENCES projects (id) ON DELETE CASCADE,
  config     TEXT    NOT NULL DEFAULT '{}',
  secret_env TEXT,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT  NOT NULL,
  CHECK ((scope = 'shared' AND project_id IS NULL) OR (scope = 'project' AND project_id IS NOT NULL))
);

CREATE INDEX idx_connectors_project ON connectors (project_id);
