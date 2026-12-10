-- teamit:no-fk
-- Tipo 'oauth2': inicio de sesion OAuth 2.0 de una persona (Microsoft 365 / Entra ID con codigo de dispositivo, u otro proveedor).
-- Los campos secretos (client_id, client_secret opcional y el refresh token) van cifrados como siempre en secret_versions.
-- El token de acceso vive en oauth_tokens, cifrado con la clave maestra; la cuenta con la que se entro y el estado no son secretos.
-- Se reconstruye secrets porque cambia el CHECK de type.

CREATE TABLE secrets_new (
  id                TEXT    NOT NULL PRIMARY KEY,
  name              TEXT    NOT NULL UNIQUE,
  description       TEXT    NOT NULL DEFAULT '',
  type              TEXT    NOT NULL CHECK (type IN ('token', 'password', 'ssh_key', 'ssh', 'certificate', 'oauth_client', 'connection_string', 'http_basic', 'api_key', 'web_login', 'proxmox', 'service_key', 'oauth2', 'generic')),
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

CREATE TABLE oauth_tokens (
  secret_id    TEXT    NOT NULL PRIMARY KEY REFERENCES secrets (id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,              -- version del secreto (del refresh token) a la que pertenece el token
  kid          TEXT,
  iv           TEXT,
  tag          TEXT,
  ct           TEXT,                          -- token de acceso cifrado (AES-256-GCM con la clave maestra); null si no hay
  expires_at   BIGINT,
  account      TEXT    NOT NULL DEFAULT '{}', -- {username, name, tenant}: con que cuenta se inicio sesion (sin secretos)
  status       TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ok', 'reauth')),
  last_error   TEXT,                          -- codigo corto del ultimo fallo (nunca la respuesta del proveedor)
  signed_in_at BIGINT,
  refreshed_at BIGINT,
  updated_at   BIGINT  NOT NULL
);
