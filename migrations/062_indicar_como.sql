-- «Indicar cómo hacerlo»: cuando un agente pide algo por el camino equivocado (acceso OAuth a Microsoft 365 cuando los datos
-- están en la CMDB), la persona le dice cómo hacerlo. La petición se cierra como redirigida (no concedida) y, si se recuerda,
-- queda una ruta: «para este tipo de datos, usa esta herramienta; no pidas acceso».

-- Las rutas recordadas. NULL en agent_id = todos los agentes; topic NULL = solo esa petición (match_key).
-- Nunca se borran: se retiran (revoked_at) y quedan en el historial.
CREATE TABLE access_routes (
  id           TEXT    NOT NULL PRIMARY KEY,
  agent_id     TEXT,                       -- NULL = todos los agentes
  topic        TEXT,                       -- el tema (infra_sources.TOPICS: m365, ad, equipos, servidores…); NULL = solo esta petición
  topic_label  TEXT    NOT NULL DEFAULT '',
  match_key    TEXT    NOT NULL DEFAULT '', -- sin tema: lo que se pidió (la credencial), sin acentos
  instruction  TEXT    NOT NULL,
  tools        TEXT    NOT NULL DEFAULT '[]', -- [{ source, connector_id, connector, tool }] (tool vacío = cualquiera de ese conector)
  ask_missing  INTEGER NOT NULL DEFAULT 1,  -- si a la herramienta le falta el dato, que lo pida (```mejora_herramienta) en vez de pedir acceso
  note         TEXT    NOT NULL DEFAULT '',
  created_by   TEXT    NOT NULL,
  created_at   BIGINT  NOT NULL,
  updated_at   BIGINT  NOT NULL,
  uses         INTEGER NOT NULL DEFAULT 0,
  last_used_at BIGINT,
  revoked_at   BIGINT,
  revoked_by   TEXT,
  source_ref   TEXT                        -- la petición que la originó («secret:<id>», «plan:<id>»…)
);
CREATE INDEX idx_access_routes_live ON access_routes (revoked_at, agent_id);

-- Cada «Indicar cómo hacerlo»: qué se cerró, con qué indicación y si dejó ruta.
CREATE TABLE request_redirects (
  id           TEXT    NOT NULL PRIMARY KEY,
  kind         TEXT    NOT NULL,           -- secret | plan | change | vm | chat | question | gap
  ref_id       TEXT    NOT NULL,
  agent_id     TEXT,
  ticket_id    TEXT,
  project_id   TEXT,
  instruction  TEXT    NOT NULL,
  route_id     TEXT,
  created_by   TEXT    NOT NULL,
  created_at   BIGINT  NOT NULL
);
CREATE INDEX idx_request_redirects_ref ON request_redirects (kind, ref_id);

-- «Falta en la herramienta»: la petición de mejora que bloquea a un agente (no puede seguir sin ese dato).
ALTER TABLE tool_requests ADD COLUMN blocking INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tool_requests ADD COLUMN subject TEXT NOT NULL DEFAULT '';
ALTER TABLE tool_requests ADD COLUMN tried TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tool_request_sightings ADD COLUMN tried TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tool_request_sightings ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tool_request_sightings ADD COLUMN resolved_at BIGINT;
