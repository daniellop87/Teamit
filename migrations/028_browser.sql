-- Navegador de los agentes: interruptor por proyecto (apagado por defecto) y registro de lo que hicieron en la web.
ALTER TABLE projects ADD COLUMN browser_enabled INTEGER NOT NULL DEFAULT 0;

-- Resumen de lo que hizo el navegador en una ejecución: { steps, writes, screenshots, refused, blocked, pages, mode }.
ALTER TABLE runs ADD COLUMN browser TEXT NOT NULL DEFAULT '{}';

-- Un paso del navegador (abrir, leer, capturar, iniciar sesión, actuar...), de una ejecución o de una acción aprobada.
-- trace + screenshot localizan la captura en la carpeta de datos (navegador/registros/<trace>/<screenshot>).
CREATE TABLE browser_steps (
  id          TEXT    NOT NULL PRIMARY KEY,
  run_id      TEXT,
  action_id   TEXT,
  project_id  TEXT,
  agent_id    TEXT,
  trace       TEXT    NOT NULL,
  seq         INTEGER NOT NULL,
  tool        TEXT    NOT NULL,
  is_write    INTEGER NOT NULL DEFAULT 0,
  status      TEXT    NOT NULL,
  url         TEXT    NOT NULL DEFAULT '',
  title       TEXT    NOT NULL DEFAULT '',
  detail      TEXT    NOT NULL DEFAULT '',
  blocked     TEXT    NOT NULL DEFAULT '[]',
  screenshot  TEXT,
  created_at  BIGINT  NOT NULL
);
CREATE INDEX idx_browser_steps_run ON browser_steps (run_id, seq);
CREATE INDEX idx_browser_steps_action ON browser_steps (action_id, seq);
CREATE INDEX idx_browser_steps_project ON browser_steps (project_id, created_at);
