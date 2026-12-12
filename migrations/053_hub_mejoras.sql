-- «Mejoras para el hub de diseño» (src/hub_requests.js): lo que el equipo de agentes echa en falta en las herramientas
-- del hub de diseño (una herramienta, un campo, un valor, un análisis, un límite o una respuesta confusa).
-- Una fila por petición distinta (las parecidas se juntan y se cuentan) y una por cada vez que un agente la pidió.
CREATE TABLE tool_requests (
  id           TEXT    NOT NULL PRIMARY KEY,
  hub          TEXT    NOT NULL DEFAULT 'diseno',
  connector_id TEXT,
  channel      TEXT    NOT NULL,
  kind         TEXT    NOT NULL DEFAULT 'herramienta',
  missing      TEXT    NOT NULL,
  why          TEXT    NOT NULL DEFAULT '',
  suggestion   TEXT    NOT NULL DEFAULT '{}',
  example      TEXT    NOT NULL DEFAULT '',
  words        TEXT    NOT NULL DEFAULT '',
  occurrences  INTEGER NOT NULL DEFAULT 1,
  status       TEXT    NOT NULL DEFAULT 'nueva' CHECK (status IN ('nueva', 'aceptada', 'descartada', 'hecha')),
  first_at     BIGINT  NOT NULL,
  last_at      BIGINT  NOT NULL,
  updated_at   BIGINT  NOT NULL,
  updated_by   TEXT
);
CREATE INDEX idx_tool_requests_status ON tool_requests (status, last_at);

CREATE TABLE tool_request_sightings (
  id              TEXT   NOT NULL PRIMARY KEY,
  request_id      TEXT   NOT NULL REFERENCES tool_requests (id) ON DELETE CASCADE,
  agent_id        TEXT,
  ticket_id       TEXT,
  conversation_id TEXT,
  project_id      TEXT,
  why             TEXT   NOT NULL DEFAULT '',
  example         TEXT   NOT NULL DEFAULT '',
  created_at      BIGINT NOT NULL
);
CREATE INDEX idx_tool_request_sightings_req ON tool_request_sightings (request_id, created_at);
