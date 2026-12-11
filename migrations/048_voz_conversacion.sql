-- Voz: Groq como segunda opción para transcribir y «Modo conversación» con ElevenLabs (src/api_voice.js, src/voice_spoken.js).
--
--   voice_usage: lo que gasta cada persona en voz, por día, tipo (stt = transcribir, tts = hablar), proveedor y modelo.
--     Sirve para el tope diario de caracteres hablados y para ver el consumo. Nunca guarda el audio ni el texto.
--   chat_messages.spoken: en «Modo conversación», lo que Teamit dice en voz alta de esa respuesta (1 a 3 frases, sin
--     markdown ni tablas). NULL en las respuestas escritas.

CREATE TABLE voice_usage (
  day        TEXT    NOT NULL,
  username   TEXT    NOT NULL,
  kind       TEXT    NOT NULL CHECK (kind IN ('stt', 'tts')),
  provider   TEXT    NOT NULL,
  model      TEXT    NOT NULL,
  requests   INTEGER NOT NULL DEFAULT 0,
  chars      INTEGER NOT NULL DEFAULT 0,
  audio_ms   INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT  NOT NULL,
  PRIMARY KEY (day, username, kind, provider, model)
);

ALTER TABLE chat_messages ADD COLUMN spoken TEXT;
