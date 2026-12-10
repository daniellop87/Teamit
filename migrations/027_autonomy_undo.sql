-- Niveles de autonomía por proyecto y «deshacer».
-- autonomy: consultar (solo leen) | proponer (todo pide aprobación) | confiar (lo de prioridad baja y media se aprueba
-- solo; lo alto y urgente pide aprobación) | autonomo (los planes se aprueban solos y los cambios en sistemas se hacen solos).
-- Se deriva de allow_actions para no cambiar nada de lo que ya hay.
ALTER TABLE projects ADD COLUMN autonomy TEXT NOT NULL DEFAULT 'proponer' CHECK (autonomy IN ('consultar', 'proponer', 'confiar', 'autonomo'));
UPDATE projects SET autonomy = CASE WHEN allow_actions = 1 THEN 'proponer' ELSE 'consultar' END;

-- Lo que una persona acaba de decidir y todavía puede deshacer (unos minutos).
CREATE TABLE undo_log (
  id          TEXT   NOT NULL PRIMARY KEY,
  username    TEXT   NOT NULL,
  kind        TEXT   NOT NULL,
  entity_id   TEXT   NOT NULL,
  label       TEXT   NOT NULL,
  data        TEXT   NOT NULL DEFAULT '{}',
  project_id  TEXT,
  created_at  BIGINT NOT NULL,
  undone_at   BIGINT
);
CREATE INDEX idx_undo_user ON undo_log (username, created_at);
