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

-- Tareas de cada proyecto activo (ver_proyecto): solo se vuelven a leer si el proyecto cambió en el listado o han pasado horas.
CREATE TABLE team_load_projects (
  project_id  TEXT    NOT NULL PRIMARY KEY,
  sig         TEXT    NOT NULL DEFAULT '',
  data        TEXT    NOT NULL DEFAULT '{}',
  read_at     BIGINT  NOT NULL
);

-- Prioridad de cada incidencia abierta (ver_ticket), si el listado no la trae. Se borra al cerrarse la incidencia.
CREATE TABLE team_load_tickets (
  ticket_ref  TEXT    NOT NULL PRIMARY KEY,
  priority    TEXT    NOT NULL DEFAULT '',
  read_at     BIGINT  NOT NULL
);
