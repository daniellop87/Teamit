-- teamit:no-fk
-- Consultas entre agentes con guardas (src/messaging.js): cuando una consulta se frena (bucle, profundidad, cupo) o se
-- reutiliza una respuesta ya dada, queda en la actividad del proyecto de trabajo como nota de «coordinacion».
-- SQLite no deja cambiar un CHECK: se reconstruye work_notes con el tipo nuevo (nadie la referencia).

CREATE TABLE work_notes_new (
  id          TEXT    NOT NULL PRIMARY KEY,
  work_id     TEXT    NOT NULL REFERENCES work_projects (id) ON DELETE CASCADE,
  ticket_id   TEXT,
  run_id      TEXT,
  agent_id    TEXT,
  kind        TEXT    NOT NULL CHECK (kind IN ('resumen', 'hallazgo', 'decision', 'riesgo', 'pregunta', 'pendiente', 'aprendizaje', 'acuse', 'coordinacion')),
  title       TEXT    NOT NULL DEFAULT '',
  body        TEXT    NOT NULL DEFAULT '',
  level       TEXT    NOT NULL DEFAULT '' CHECK (level IN ('', 'alto', 'medio', 'bajo')),
  key         TEXT    NOT NULL,
  created_at  BIGINT  NOT NULL,
  UNIQUE (work_id, key)
);
INSERT INTO work_notes_new (id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at)
  SELECT id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at FROM work_notes;
DROP TABLE work_notes;
ALTER TABLE work_notes_new RENAME TO work_notes;
CREATE INDEX idx_work_notes_work ON work_notes (work_id, created_at);
