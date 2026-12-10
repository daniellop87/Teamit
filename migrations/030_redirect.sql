-- teamit:no-fk
-- «Pedir otra cosa»: en vez de hacer o descartar un cambio propuesto, la persona le dice al agente qué quiere en su lugar.
--   status 'redirected': cerrado como «Cambiado por ti»; note guarda lo que pidió la persona (hasta 2000 caracteres).
--   for_whom: a quién asigna trabajo el cambio, con el nombre que dio el agente (para enseñarlo; nunca un id).
--   jobs.redirect_from: la ejecución que sigue a esa indicación (solo puede proponer, nunca actuar por su cuenta).

CREATE TABLE connector_actions_new (
  id             TEXT   NOT NULL PRIMARY KEY,
  source_type    TEXT   NOT NULL CHECK (source_type IN ('ticket', 'watch_item')),
  source_id      TEXT   NOT NULL,
  project_id     TEXT   REFERENCES projects (id) ON DELETE SET NULL,
  agent_id       TEXT,
  connector_id   TEXT   NOT NULL,
  connector_name TEXT   NOT NULL,
  tool           TEXT   NOT NULL,
  arguments      TEXT   NOT NULL DEFAULT '{}',
  title          TEXT   NOT NULL,
  reason         TEXT   NOT NULL DEFAULT '',
  status         TEXT   NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'running', 'applied', 'dismissed', 'failed', 'redirected')),
  result         TEXT   NOT NULL DEFAULT '{}',
  error          TEXT   NOT NULL DEFAULT '',
  created_at     BIGINT NOT NULL,
  decided_at     BIGINT,
  decided_by     TEXT,
  note           TEXT   NOT NULL DEFAULT '',
  for_whom       TEXT   NOT NULL DEFAULT ''
);
INSERT INTO connector_actions_new (id, source_type, source_id, project_id, agent_id, connector_id, connector_name, tool, arguments, title, reason, status, result, error, created_at, decided_at, decided_by)
  SELECT id, source_type, source_id, project_id, agent_id, connector_id, connector_name, tool, arguments, title, reason, status, result, error, created_at, decided_at, decided_by FROM connector_actions;
DROP TABLE connector_actions;
ALTER TABLE connector_actions_new RENAME TO connector_actions;
CREATE INDEX idx_connector_actions_status ON connector_actions (status, created_at);
CREATE INDEX idx_connector_actions_source ON connector_actions (source_type, source_id);

CREATE TABLE chat_actions_new (
  id              TEXT   NOT NULL PRIMARY KEY,
  conversation_id TEXT   NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  message_id      TEXT   NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  kind            TEXT   NOT NULL CHECK (kind IN ('create_tickets', 'start_review', 'connector_call', 'create_agent')),
  title           TEXT   NOT NULL,
  payload         TEXT   NOT NULL,
  status          TEXT   NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'running', 'applied', 'dismissed', 'failed', 'redirected')),
  result          TEXT   NOT NULL DEFAULT '{}',
  error           TEXT   NOT NULL DEFAULT '',
  created_at      BIGINT NOT NULL,
  decided_at      BIGINT,
  decided_by      TEXT,
  note            TEXT   NOT NULL DEFAULT ''
);
INSERT INTO chat_actions_new (id, conversation_id, message_id, kind, title, payload, status, result, error, created_at, decided_at, decided_by)
  SELECT id, conversation_id, message_id, kind, title, payload, status, result, error, created_at, decided_at, decided_by FROM chat_actions;
DROP TABLE chat_actions;
ALTER TABLE chat_actions_new RENAME TO chat_actions;
CREATE INDEX idx_chat_actions_conv ON chat_actions (conversation_id);

ALTER TABLE jobs ADD COLUMN redirect_from TEXT;
