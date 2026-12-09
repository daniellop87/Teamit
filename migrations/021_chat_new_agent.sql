-- teamit:no-fk
-- El IT Manager puede proponer en el chat el alta de un especialista permanente (create_agent): nuevo tipo de acción.

CREATE TABLE chat_actions_new (
  id              TEXT   NOT NULL PRIMARY KEY,
  conversation_id TEXT   NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  message_id      TEXT   NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  kind            TEXT   NOT NULL CHECK (kind IN ('create_tickets', 'start_review', 'connector_call', 'create_agent')),
  title           TEXT   NOT NULL,
  payload         TEXT   NOT NULL,
  status          TEXT   NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'running', 'applied', 'dismissed', 'failed')),
  result          TEXT   NOT NULL DEFAULT '{}',
  error           TEXT   NOT NULL DEFAULT '',
  created_at      BIGINT NOT NULL,
  decided_at      BIGINT,
  decided_by      TEXT
);

INSERT INTO chat_actions_new (id, conversation_id, message_id, kind, title, payload, status, result, error, created_at, decided_at, decided_by)
  SELECT id, conversation_id, message_id, kind, title, payload, status, result, error, created_at, decided_at, decided_by FROM chat_actions;

DROP TABLE chat_actions;
ALTER TABLE chat_actions_new RENAME TO chat_actions;
CREATE INDEX idx_chat_actions_conv ON chat_actions (conversation_id);
