-- teamit:no-fk
-- Tipos de acceso nuevos (ssh, http_basic, api_key, web_login) y parametros NO secretos (servidor, usuario, URL, ambito...).
-- Se reconstruye secrets porque cambia el CHECK de type (SQLite no puede alterarlo).

CREATE TABLE secrets_new (
  id                TEXT    NOT NULL PRIMARY KEY,
  name              TEXT    NOT NULL UNIQUE,
  description       TEXT    NOT NULL DEFAULT '',
  type              TEXT    NOT NULL CHECK (type IN ('token', 'password', 'ssh_key', 'ssh', 'certificate', 'oauth_client', 'connection_string', 'http_basic', 'api_key', 'web_login', 'generic')),
  level             TEXT    NOT NULL DEFAULT 'read' CHECK (level IN ('read', 'write')),
  scope             TEXT    NOT NULL CHECK (scope IN ('global', 'project')),
  project_id        TEXT,
  connector_id      TEXT,
  agent_ids         TEXT    NOT NULL DEFAULT '[]',
  env_map           TEXT    NOT NULL DEFAULT '[]',
  params            TEXT    NOT NULL DEFAULT '{}',   -- configuracion NO secreta: host, usuario, URL, ambito... (sin cifrar, no se tapa en las salidas)
  enabled           INTEGER NOT NULL DEFAULT 1,
  expires_at        BIGINT,
  rotate_every_days INTEGER,
  version           INTEGER NOT NULL DEFAULT 1,
  created_by        TEXT    NOT NULL,
  created_at        BIGINT  NOT NULL,
  updated_at        BIGINT  NOT NULL,
  last_rotated_at   BIGINT  NOT NULL,
  last_used_at      BIGINT,
  use_count         INTEGER NOT NULL DEFAULT 0,
  CHECK ((scope = 'global' AND project_id IS NULL) OR (scope = 'project' AND project_id IS NOT NULL))
);

INSERT INTO secrets_new (id, name, description, type, level, scope, project_id, connector_id, agent_ids, env_map, enabled, expires_at,
                         rotate_every_days, version, created_by, created_at, updated_at, last_rotated_at, last_used_at, use_count)
  SELECT id, name, description, type, level, scope, project_id, connector_id, agent_ids, env_map, enabled, expires_at,
         rotate_every_days, version, created_by, created_at, updated_at, last_rotated_at, last_used_at, use_count FROM secrets;

DROP TABLE secrets;
ALTER TABLE secrets_new RENAME TO secrets;
