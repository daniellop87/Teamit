-- teamit:no-fk
-- Conectores MCP (los de Claude Desktop): herramientas de cada conector con su politica, registro de consultas del chat
-- y acciones del chat que llaman a un conector (necesitan estados nuevos: se reconstruye chat_actions).

CREATE TABLE chat_actions_new (
  id              TEXT   NOT NULL PRIMARY KEY,
  conversation_id TEXT   NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  message_id      TEXT   NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  kind            TEXT   NOT NULL CHECK (kind IN ('create_tickets', 'start_review', 'connector_call')),
  title           TEXT   NOT NULL,
  payload         TEXT   NOT NULL,
  status          TEXT   NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'running', 'applied', 'dismissed', 'failed')),
  result          TEXT   NOT NULL DEFAULT '{}',
  error           TEXT   NOT NULL DEFAULT '',
  created_at      BIGINT NOT NULL,
  decided_at      BIGINT,
  decided_by      TEXT
);

INSERT INTO chat_actions_new (id, conversation_id, message_id, kind, title, payload, status, result, created_at, decided_at, decided_by)
  SELECT id, conversation_id, message_id, kind, title, payload, status, result, created_at, decided_at, decided_by FROM chat_actions;

DROP TABLE chat_actions;
ALTER TABLE chat_actions_new RENAME TO chat_actions;
CREATE INDEX idx_chat_actions_conv ON chat_actions (conversation_id);

-- Herramientas que ofrece cada conector MCP y lo que el IT Manager puede hacer con cada una:
--   off     = no la usa (por defecto, y siempre para las que no se sabe que sean de solo lectura)
--   allow   = la usa por su cuenta (solo lectura)
--   approve = la propone y una persona la aprueba antes de ejecutarla
CREATE TABLE mcp_tools (
  connector_id  TEXT    NOT NULL REFERENCES connectors (id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,
  description   TEXT    NOT NULL DEFAULT '',
  read_only     INTEGER NOT NULL DEFAULT 0,
  destructive   INTEGER NOT NULL DEFAULT 0,
  input_schema  TEXT    NOT NULL DEFAULT '{}',
  policy        TEXT    NOT NULL DEFAULT 'off' CHECK (policy IN ('off', 'allow', 'approve')),
  discovered_at BIGINT  NOT NULL,
  PRIMARY KEY (connector_id, name)
);

-- Cada consulta que el IT Manager hace a un conector durante una respuesta (se conserva aunque se borre el conector).
CREATE TABLE chat_tool_calls (
  id              TEXT    NOT NULL PRIMARY KEY,
  conversation_id TEXT    NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  turn_id         TEXT    NOT NULL,
  message_id      TEXT,
  round           INTEGER NOT NULL DEFAULT 1,
  connector_id    TEXT    NOT NULL,
  connector_name  TEXT    NOT NULL,
  tool            TEXT    NOT NULL,
  arguments       TEXT    NOT NULL DEFAULT '{}',
  status          TEXT    NOT NULL CHECK (status IN ('ok', 'error', 'denied')),
  result_preview  TEXT    NOT NULL DEFAULT '',
  error           TEXT    NOT NULL DEFAULT '',
  duration_ms     INTEGER NOT NULL DEFAULT 0,
  created_at      BIGINT  NOT NULL
);

CREATE INDEX idx_chat_tool_calls_conv ON chat_tool_calls (conversation_id);
CREATE INDEX idx_chat_tool_calls_turn ON chat_tool_calls (turn_id);
