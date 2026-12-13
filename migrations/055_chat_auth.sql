-- Lo que acompaña a una respuesta del chat y no es su texto: p. ej. que la sesión de Claude o la de un conector ha
-- caducado (kind auth_expired) con el botón para volver a conectar. JSON; NULL en las respuestas normales.
ALTER TABLE chat_messages ADD COLUMN meta TEXT;
