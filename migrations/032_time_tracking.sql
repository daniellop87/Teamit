-- Mi tiempo: en qué se va el día de cada persona y qué parte ya está imputada en sus tickets.
-- Son datos de esa persona y solo de ella: ninguna pantalla ni ruta los enseña a otra (ni a un administrador).
-- Los bloques de actividad se borran a los 30 días; las imputaciones hechas, a los 90.

-- Lo que se imputó (o se exportó a CSV, o se descartó) desde «Mi tiempo». Evita imputar dos veces lo mismo.
CREATE TABLE time_entries (
  id             TEXT    NOT NULL PRIMARY KEY,
  user_id        TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day            TEXT    NOT NULL,                 -- AAAA-MM-DD
  ticket_ref     TEXT    NOT NULL DEFAULT '',
  ticket_title   TEXT    NOT NULL DEFAULT '',
  client         TEXT    NOT NULL DEFAULT '',
  minutes        INTEGER NOT NULL DEFAULT 0,
  description    TEXT    NOT NULL DEFAULT '',
  started_at     BIGINT,
  ended_at       BIGINT,
  connector_id   TEXT,
  connector_name TEXT    NOT NULL DEFAULT '',
  tool           TEXT    NOT NULL DEFAULT '',
  arguments      TEXT    NOT NULL DEFAULT '{}',
  status         TEXT    NOT NULL CHECK (status IN ('running', 'applied', 'failed', 'exported', 'skipped')),
  result         TEXT    NOT NULL DEFAULT '',
  error          TEXT    NOT NULL DEFAULT '',
  created_at     BIGINT  NOT NULL,
  decided_at     BIGINT
);
CREATE INDEX idx_time_entries_user ON time_entries (user_id, day);

-- Bloques de actividad: la misma aplicación y el mismo título seguidos (huecos de 2 minutos como mucho).
-- Solo nombre del programa y título de la ventana: ni capturas, ni teclas, ni el contenido de las páginas.
CREATE TABLE time_blocks (
  id           TEXT   NOT NULL PRIMARY KEY,
  user_id      TEXT   NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  started_at   BIGINT NOT NULL,
  ended_at     BIGINT NOT NULL,
  app          TEXT   NOT NULL DEFAULT '',
  title        TEXT   NOT NULL DEFAULT '',
  family       TEXT   NOT NULL DEFAULT '',
  ticket_ref   TEXT   NOT NULL DEFAULT '',
  ticket_title TEXT   NOT NULL DEFAULT '',
  client       TEXT   NOT NULL DEFAULT '',
  label        TEXT   NOT NULL DEFAULT '',
  -- de dónde sale la asignación: '' (sin saber), title (número en el título), rule (lo aprendido), meeting, teamit,
  -- client (nombre de cliente en el título), model (lo propuso el modelo) o user (lo dijo la persona)
  match_source TEXT   NOT NULL DEFAULT '',
  extra_min    REAL   NOT NULL DEFAULT 0,          -- «llevo más (o menos) de lo medido»: se suma al proponer la imputación
  entry_id     TEXT   REFERENCES time_entries (id) ON DELETE SET NULL,
  created_at   BIGINT NOT NULL
);
CREATE INDEX idx_time_blocks_user ON time_blocks (user_id, started_at);
CREATE INDEX idx_time_blocks_started ON time_blocks (started_at);

-- Lo aprendido de las correcciones de cada persona: este título (o este programa) es de este ticket o cliente.
CREATE TABLE time_rules (
  id           TEXT    NOT NULL PRIMARY KEY,
  user_id      TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL CHECK (kind IN ('family', 'app')),
  pattern      TEXT    NOT NULL,
  ticket_ref   TEXT    NOT NULL DEFAULT '',
  ticket_title TEXT    NOT NULL DEFAULT '',
  client       TEXT    NOT NULL DEFAULT '',
  label        TEXT    NOT NULL DEFAULT '',
  hits         INTEGER NOT NULL DEFAULT 0,
  created_at   BIGINT  NOT NULL,
  updated_at   BIGINT  NOT NULL,
  UNIQUE (user_id, kind, pattern)
);

-- Ajustes de cada persona: qué no se registra nunca, a qué hora recordar y qué recordatorios ya descartó.
CREATE TABLE time_settings (
  user_id         TEXT    NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  ignore          TEXT    NOT NULL DEFAULT '[]',
  nudge_at        TEXT    NOT NULL DEFAULT '18:00',
  nudges          INTEGER NOT NULL DEFAULT 1,
  dismissed_day   TEXT    NOT NULL DEFAULT '',
  dismissed_week  TEXT    NOT NULL DEFAULT '',
  updated_at      BIGINT  NOT NULL
);
