-- Chat con el IT Manager: conversaciones, mensajes, acciones propuestas (que una persona aprueba) y su gasto.

CREATE TABLE chat_conversations (
  id         TEXT   NOT NULL PRIMARY KEY,
  title      TEXT   NOT NULL,
  project_id TEXT   REFERENCES projects (id) ON DELETE SET NULL,
  created_by TEXT   NOT NULL,
  status     TEXT   NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'thinking')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX idx_chat_conv_user ON chat_conversations (created_by, updated_at);

CREATE TABLE chat_messages (
  id              TEXT    NOT NULL PRIMARY KEY,
  conversation_id TEXT    NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  role            TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
  body            TEXT    NOT NULL,
  is_error        INTEGER NOT NULL DEFAULT 0,
  created_at      BIGINT  NOT NULL
);

CREATE INDEX idx_chat_msg_conv ON chat_messages (conversation_id, created_at);

-- Lo que el IT Manager propone hacer. Nada se ejecuta hasta que una persona lo aprueba.
CREATE TABLE chat_actions (
  id              TEXT   NOT NULL PRIMARY KEY,
  conversation_id TEXT   NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  message_id      TEXT   NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  kind            TEXT   NOT NULL CHECK (kind IN ('create_tickets', 'start_review')),
  title           TEXT   NOT NULL,
  payload         TEXT   NOT NULL,
  status          TEXT   NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'applied', 'dismissed')),
  result          TEXT   NOT NULL DEFAULT '{}',
  created_at      BIGINT NOT NULL,
  decided_at      BIGINT,
  decided_by      TEXT
);

CREATE INDEX idx_chat_actions_conv ON chat_actions (conversation_id);

-- Una fila por respuesta del IT Manager. monthSpend() la suma al gasto del agente y del proyecto.
CREATE TABLE chat_costs (
  id              TEXT    NOT NULL PRIMARY KEY,
  conversation_id TEXT    NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  agent_id        TEXT    NOT NULL REFERENCES agents (id),
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  cost_usd        REAL    NOT NULL DEFAULT 0,
  started_at      BIGINT  NOT NULL
);

CREATE INDEX idx_chat_costs_agent ON chat_costs (agent_id, started_at);
CREATE INDEX idx_chat_costs_conv ON chat_costs (conversation_id);
