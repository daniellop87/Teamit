-- Contexto del chat con el IT Manager, como en Claude Code:
--   summary / summary_upto: resumen de los mensajes anteriores (hasta el mensaje summary_upto, incluido). Solo cambia lo
--     que se le manda al modelo: los mensajes originales siguen guardados y se ven igual.
--   context_from: desde cuándo cuenta la conversación para el modelo («/clear»). Lo anterior se sigue viendo.
--   model: modelo elegido para esta conversación («/model»); vacío = el de la instalación.
--   context: lo que ocupó la última respuesta (tokens reales de la llamada, ventana del modelo y su desglose), en JSON.
--   chat_markers: dónde se resumió la conversación o se empezó un contexto nuevo, para enseñarlo en la conversación.
ALTER TABLE chat_conversations ADD COLUMN summary TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_conversations ADD COLUMN summary_upto TEXT;
ALTER TABLE chat_conversations ADD COLUMN context_from BIGINT NOT NULL DEFAULT 0;
ALTER TABLE chat_conversations ADD COLUMN model TEXT;
ALTER TABLE chat_conversations ADD COLUMN context TEXT NOT NULL DEFAULT '{}';

CREATE TABLE chat_markers (
  id              TEXT   NOT NULL PRIMARY KEY,
  conversation_id TEXT   NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  kind            TEXT   NOT NULL CHECK (kind IN ('compact', 'clear')),
  detail          TEXT   NOT NULL DEFAULT '{}',
  created_at      BIGINT NOT NULL
);

CREATE INDEX idx_chat_markers_conv ON chat_markers (conversation_id, created_at);
