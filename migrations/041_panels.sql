-- Paneles: lo que cuentan los agentes, de un vistazo (src/panel.js). Uno por cosa (un ticket, un mensaje del chat, un aviso):
--   source 'agente': lo escribió el agente en su respuesta (```panel); 'ia': «Hazme un panel», un modelo barato a partir
--   del texto. text_hash es la huella del texto del que salió: si no ha cambiado, no se vuelve a pedir (ni a pagar).
-- Los paneles de los comentarios de los tickets van en el propio comentario (su bloque ```panel) y no se guardan aquí.
CREATE TABLE panels (
  id          TEXT   NOT NULL PRIMARY KEY,
  kind        TEXT   NOT NULL CHECK (kind IN ('ticket', 'chat', 'watch')),
  ref_id      TEXT   NOT NULL,
  source      TEXT   NOT NULL CHECK (source IN ('agente', 'ia')),
  data        TEXT   NOT NULL,
  text_hash   TEXT   NOT NULL DEFAULT '',
  cost_usd    REAL   NOT NULL DEFAULT 0,
  created_by  TEXT   NOT NULL DEFAULT '',
  created_at  BIGINT NOT NULL,
  UNIQUE (kind, ref_id)
);
CREATE INDEX idx_panels_made ON panels (created_by, source, created_at);
