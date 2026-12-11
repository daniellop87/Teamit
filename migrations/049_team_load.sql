-- Carga del equipo: lo que cada persona tiene abierto ahora en Gestión (incidencias, proyectos, tareas de proyecto y velas).
-- Una sola foto para todo el equipo, que se rehace en segundo plano (solo leyendo) y la ven Personas y Hoy.
CREATE TABLE team_load_state (
  id            INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  data          TEXT    NOT NULL DEFAULT '{}',   -- la foto: totales, cada persona con sus listas, umbrales
  status        TEXT    NOT NULL DEFAULT '',     -- ok | partial | error | budget | unavailable
  note          TEXT    NOT NULL DEFAULT '',     -- qué faltó o qué falló en la última pasada
  refreshed_at  BIGINT,                          -- última pasada que dejó datos (aunque fuera parcial)
  attempted_at  BIGINT,                          -- última pasada, saliera bien o no
  read_day      TEXT    NOT NULL DEFAULT '',
  day_reads     INTEGER NOT NULL DEFAULT 0,      -- lecturas de Gestión hoy (tope diario)
  last_reads    INTEGER NOT NULL DEFAULT 0,      -- lecturas de la última pasada
  states        TEXT    NOT NULL DEFAULT '[]',   -- estados abiertos de incidencias (listar_estados), se releen cada 24 h
  states_at     BIGINT
);

-- De qué proyecto es cada tarea (ver_proyecto): las tareas abiertas y su técnico vienen en buscar_tickets, pero sin el
-- proyecto. Un proyecto se vuelve a leer si cambia su número de tareas o a las 24 h.
CREATE TABLE team_load_projects (
  project_id  TEXT    NOT NULL PRIMARY KEY,
  sig         TEXT    NOT NULL DEFAULT '',
  data        TEXT    NOT NULL DEFAULT '{}',
  read_at     BIGINT  NOT NULL
);
