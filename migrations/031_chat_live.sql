-- Chat en directo con el IT Manager:
--   chat_messages.interrupted: la respuesta se paró a medias («Parar»); body guarda lo que llegó a escribir.
--   chat_conversations.queue_paused: tras «Parar» (o un reinicio) la cola espera a que la persona la reanude.
--   chat_queue: lo que la persona escribe mientras el IT Manager responde. Se envía solo, en orden, al terminar cada respuesta.
ALTER TABLE chat_messages ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_conversations ADD COLUMN queue_paused INTEGER NOT NULL DEFAULT 0;

CREATE TABLE chat_queue (
  id              TEXT    NOT NULL PRIMARY KEY,
  conversation_id TEXT    NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  body            TEXT    NOT NULL,
  position        INTEGER NOT NULL,
  created_at      BIGINT  NOT NULL,
  updated_at      BIGINT  NOT NULL
);

CREATE INDEX idx_chat_queue_conv ON chat_queue (conversation_id, position);
