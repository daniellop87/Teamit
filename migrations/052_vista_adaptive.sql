-- Vistas adaptativas (src/vista_adaptive.js): «Lo importante ahora» de Hoy y el resumen de arriba de la Bandeja.
-- Una fila por persona y pantalla con la última vista compuesta y la huella de la situación que la produjo (sig): si la
-- situación no cambia de forma que importe y no han pasado 30 minutos, se enseña esta sin volver a componer.
CREATE TABLE vista_adaptive (
  user_id     TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  slot        TEXT    NOT NULL CHECK (slot IN ('hoy', 'bandeja')),
  sig         TEXT    NOT NULL,
  spec        TEXT    NOT NULL,
  source      TEXT    NOT NULL DEFAULT '',
  why         TEXT    NOT NULL DEFAULT '',
  cost_usd    REAL    NOT NULL DEFAULT 0,
  composed_at BIGINT  NOT NULL,
  PRIMARY KEY (user_id, slot)
);
