-- Esquema inicial de Teamit. SQL estandar, compatible con PostgreSQL.
-- Ids: texto (uuid o slug). Fechas: enteros, milisegundos Unix en UTC.

CREATE TABLE agents (
  id            TEXT    NOT NULL PRIMARY KEY,
  name          TEXT    NOT NULL,
  title         TEXT    NOT NULL,
  department    TEXT    NOT NULL CHECK (department IN ('direccion', 'infraestructura', 'seguridad_soporte')),
  manager_id    TEXT    REFERENCES agents (id),
  system_prompt TEXT    NOT NULL,
  created_at    BIGINT  NOT NULL
);

CREATE INDEX idx_agents_manager ON agents (manager_id);

CREATE TABLE tickets (
  id          TEXT    NOT NULL PRIMARY KEY,
  title       TEXT    NOT NULL,
  description TEXT    NOT NULL DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'backlog'
              CHECK (status IN ('backlog', 'todo', 'in_progress', 'review', 'done', 'blocked')),
  priority    TEXT    NOT NULL DEFAULT 'medium'
              CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  assignee_id TEXT    REFERENCES agents (id),
  created_at  BIGINT  NOT NULL,
  updated_at  BIGINT  NOT NULL
);

CREATE INDEX idx_tickets_status ON tickets (status);
CREATE INDEX idx_tickets_assignee ON tickets (assignee_id);

CREATE TABLE ticket_comments (
  id         TEXT   NOT NULL PRIMARY KEY,
  ticket_id  TEXT   NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  author     TEXT   NOT NULL,
  body       TEXT   NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX idx_comments_ticket ON ticket_comments (ticket_id);

CREATE TABLE runs (
  id          TEXT   NOT NULL PRIMARY KEY,
  ticket_id   TEXT   NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  agent_id    TEXT   NOT NULL REFERENCES agents (id),
  status      TEXT   NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  output      TEXT   NOT NULL DEFAULT '',
  started_at  BIGINT NOT NULL,
  finished_at BIGINT
);

CREATE INDEX idx_runs_ticket ON runs (ticket_id);
CREATE INDEX idx_runs_agent_status ON runs (agent_id, status);
