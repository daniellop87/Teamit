-- teamit:no-fk
-- Tipo 'service_key': la clave de un servicio que usa el propio Teamit (por ejemplo ElevenLabs, para la voz). Es de USO INTERNO:
-- la usa Teamit y NUNCA se entrega a un agente.
-- Se reconstruye secrets porque cambia el CHECK de type.

CREATE TABLE secrets_new (
  id                TEXT    NOT NULL PRIMARY KEY,
  name              TEXT    NOT NULL UNIQUE,
  description       TEXT    NOT NULL DEFAULT '',
  type              TEXT    NOT NULL CHECK (type IN ('token', 'password', 'ssh_key', 'ssh', 'certificate', 'oauth_client', 'connection_string', 'http_basic', 'api_key', 'web_login', 'proxmox', 'service_key', 'generic')),
  level             TEXT    NOT NULL DEFAULT 'read' CHECK (level IN ('read', 'write')),
  scope             TEXT    NOT NULL CHECK (scope IN ('global', 'project')),
  project_id        TEXT,
  connector_id      TEXT,
  agent_ids         TEXT    NOT NULL DEFAULT '[]',
  env_map           TEXT    NOT NULL DEFAULT '[]',
  params            TEXT    NOT NULL DEFAULT '{}',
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

INSERT INTO secrets_new (id, name, description, type, level, scope, project_id, connector_id, agent_ids, env_map, params, enabled, expires_at,
                         rotate_every_days, version, created_by, created_at, updated_at, last_rotated_at, last_used_at, use_count)
  SELECT id, name, description, type, level, scope, project_id, connector_id, agent_ids, env_map, params, enabled, expires_at,
         rotate_every_days, version, created_by, created_at, updated_at, last_rotated_at, last_used_at, use_count FROM secrets;

DROP TABLE secrets;
ALTER TABLE secrets_new RENAME TO secrets;
