-- Vault de secretos de Teamit. Base de datos PROPIA, separada de la principal: aqui solo hay cifrado y politicas.
-- Nada de esto referencia tablas de la base principal (los ids de proyecto, conector y agente son texto).

CREATE TABLE vault_meta (
  key   TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL            -- 'canary' (verifica la clave maestra) y 'kid' (identificador de la clave)
);

CREATE TABLE secrets (
  id                TEXT    NOT NULL PRIMARY KEY,
  name              TEXT    NOT NULL UNIQUE,
  description       TEXT    NOT NULL DEFAULT '',
  type              TEXT    NOT NULL CHECK (type IN ('token', 'password', 'ssh_key', 'certificate', 'oauth_client', 'connection_string', 'generic')),
  level             TEXT    NOT NULL DEFAULT 'read' CHECK (level IN ('read', 'write')),   -- 'write' solo se entrega en ejecuciones con plan aprobado
  scope             TEXT    NOT NULL CHECK (scope IN ('global', 'project')),
  project_id        TEXT,
  connector_id      TEXT,                          -- si esta, solo se entrega cuando ese conector esta disponible en la ejecucion
  agent_ids         TEXT    NOT NULL DEFAULT '[]', -- lista de agentes autorizados; vacia = cualquiera dentro del ambito
  env_map           TEXT    NOT NULL DEFAULT '[]', -- [{env, field, as: 'env'|'file'}]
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

-- Cifrado de sobre: cada version tiene su propia clave de datos (DEK), protegida por la clave maestra (KEK).
-- El valor se cifra con AES-256-GCM y el id y la version van como datos autenticados: no se puede mover un valor a otro secreto.
CREATE TABLE secret_versions (
  secret_id   TEXT   NOT NULL REFERENCES secrets (id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  kid         TEXT   NOT NULL,
  wrapped_dek TEXT   NOT NULL,
  dek_iv      TEXT   NOT NULL,
  dek_tag     TEXT   NOT NULL,
  iv          TEXT   NOT NULL,
  tag         TEXT   NOT NULL,
  ct          TEXT   NOT NULL,
  created_at  BIGINT NOT NULL,
  created_by  TEXT   NOT NULL,
  reason      TEXT,
  PRIMARY KEY (secret_id, version)
);

-- Concesiones temporales: una persona deja que un agente use un secreto durante unas horas.
CREATE TABLE secret_grants (
  id         TEXT   NOT NULL PRIMARY KEY,
  secret_id  TEXT   NOT NULL REFERENCES secrets (id) ON DELETE CASCADE,
  agent_id   TEXT,                 -- null = cualquier agente del proyecto
  project_id TEXT   NOT NULL,
  expires_at BIGINT NOT NULL,
  granted_by TEXT   NOT NULL,
  request_id TEXT,
  created_at BIGINT NOT NULL
);

-- Peticiones de acceso que hacen los agentes cuando les falta una credencial.
CREATE TABLE secret_requests (
  id          TEXT   NOT NULL PRIMARY KEY,
  secret_id   TEXT,
  secret_name TEXT,
  wanted      TEXT   NOT NULL DEFAULT '',
  agent_id    TEXT   NOT NULL,
  project_id  TEXT   NOT NULL,
  ticket_id   TEXT,
  reason      TEXT   NOT NULL DEFAULT '',
  status      TEXT   NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by  TEXT,
  decided_at  BIGINT,
  note        TEXT,
  created_at  BIGINT NOT NULL
);

-- Registro de accesos del propio vault (nunca contiene valores).
CREATE TABLE vault_audit (
  id          TEXT   NOT NULL PRIMARY KEY,
  at          BIGINT NOT NULL,
  actor       TEXT   NOT NULL,
  action      TEXT   NOT NULL,
  secret_id   TEXT,
  secret_name TEXT,
  project_id  TEXT,
  ticket_id   TEXT,
  run_id      TEXT,
  detail      TEXT   NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_vault_audit_at ON vault_audit (at);
CREATE INDEX idx_vault_audit_secret ON vault_audit (secret_id, at);
CREATE INDEX idx_grants_secret ON secret_grants (secret_id, expires_at);
