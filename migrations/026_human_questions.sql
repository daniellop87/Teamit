-- teamit:no-fk
-- Preguntas de un agente a la persona (kind = 'pregunta', sin agente destinatario: to_agent NULL). El ticket espera su respuesta.
-- options: respuestas cortas que propone el agente (JSON), para contestar con un toque.
CREATE TABLE messages_new (
  id                TEXT    NOT NULL PRIMARY KEY,
  ticket_id         TEXT    NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  consulta_ticket_id TEXT   REFERENCES tickets (id) ON DELETE SET NULL,
  from_agent        TEXT    NOT NULL REFERENCES agents (id),
  to_agent          TEXT    REFERENCES agents (id),            -- NULL = la persona
  kind              TEXT    NOT NULL CHECK (kind IN ('consulta', 'aviso', 'pregunta')),
  body              TEXT    NOT NULL,
  answer            TEXT,
  wait              INTEGER NOT NULL DEFAULT 0,   -- 1 = el remitente espera la respuesta
  status            TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'failed', 'delivered')),
  created_at        BIGINT  NOT NULL,
  answered_at       BIGINT,
  options           TEXT
);
INSERT INTO messages_new (id, ticket_id, consulta_ticket_id, from_agent, to_agent, kind, body, answer, wait, status, created_at, answered_at)
  SELECT id, ticket_id, consulta_ticket_id, from_agent, to_agent, kind, body, answer, wait, status, created_at, answered_at FROM messages;
DROP TABLE messages;
ALTER TABLE messages_new RENAME TO messages;
CREATE INDEX idx_messages_ticket ON messages (ticket_id);
CREATE INDEX idx_messages_to ON messages (to_agent, status);
CREATE INDEX idx_messages_pending_kind ON messages (kind, status);
