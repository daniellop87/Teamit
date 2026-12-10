-- teamit:no-fk
-- Recordatorios desde Microsoft Teams: un origen nuevo («teams») para lo que te piden en chats y canales, lo que prometes,
-- las citas y reuniones que se acuerdan y las menciones sin contestar. Solo se lee: Teamit nunca escribe en Teams.
--
--   reminders.source: se añade 'teams' (la restricción CHECK obliga a reconstruir la tabla).
--   reminder_teams_cursor: por persona y conversación (chat, canal o la búsqueda), hasta dónde se ha leído, para no volver a
--     leer nunca un mensaje; cuándo escribió la persona ahí por última vez (los canales «suyos») y las menciones que esperan
--     unas horas a ver si contesta.
--   reminder_settings.last_sources: cómo fue la última búsqueda de cada origen (para avisar en la pantalla si Teams no está
--     conectado o le falta permiso).

CREATE TABLE reminders_new (
  id            TEXT    NOT NULL PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title         TEXT    NOT NULL,
  note          TEXT    NOT NULL DEFAULT '',
  due_at        BIGINT,
  all_day       INTEGER NOT NULL DEFAULT 0,
  repeat        TEXT    NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'daily', 'weekly', 'monthly', 'weekdays')),
  important     INTEGER NOT NULL DEFAULT 0,
  lead_min      INTEGER NOT NULL DEFAULT 0,
  person        TEXT    NOT NULL DEFAULT '',
  person_id     TEXT,
  client        TEXT    NOT NULL DEFAULT '',
  source        TEXT    NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ticket', 'email', 'connector', 'chat', 'agent', 'teams')),
  source_key    TEXT    NOT NULL DEFAULT '',
  source_ref    TEXT    NOT NULL DEFAULT '',
  source_label  TEXT    NOT NULL DEFAULT '',
  source_link   TEXT    NOT NULL DEFAULT '',
  reason        TEXT    NOT NULL DEFAULT '',
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('suggested', 'active', 'done', 'dismissed')),
  created_by    TEXT    NOT NULL DEFAULT 'user' CHECK (created_by IN ('user', 'agent')),
  notified_at   BIGINT,
  snooze_count  INTEGER NOT NULL DEFAULT 0,
  done_at       BIGINT,
  created_at    BIGINT  NOT NULL,
  updated_at    BIGINT  NOT NULL
);
INSERT INTO reminders_new (id, user_id, title, note, due_at, all_day, repeat, important, lead_min, person, person_id, client, source, source_key,
  source_ref, source_label, source_link, reason, status, created_by, notified_at, snooze_count, done_at, created_at, updated_at)
SELECT id, user_id, title, note, due_at, all_day, repeat, important, lead_min, person, person_id, client, source, source_key,
  source_ref, source_label, source_link, reason, status, created_by, notified_at, snooze_count, done_at, created_at, updated_at FROM reminders;
DROP TABLE reminders;
ALTER TABLE reminders_new RENAME TO reminders;
CREATE INDEX idx_reminders_user ON reminders (user_id, status, due_at);
CREATE INDEX idx_reminders_due ON reminders (status, due_at);
CREATE UNIQUE INDEX idx_reminders_source ON reminders (user_id, source, source_key) WHERE source_key <> '';

CREATE TABLE reminder_teams_cursor (
  user_id   TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  conv_key  TEXT    NOT NULL,                  -- chat:<id> | channel:<equipo>|<canal> | search | teams-list
  label     TEXT    NOT NULL DEFAULT '',       -- «Chat con Ana», «Soporte › General»
  last_at   BIGINT  NOT NULL DEFAULT 0,        -- el mensaje más reciente ya leído (createdDateTime, ms)
  self_at   BIGINT,                            -- la última vez que la persona escribió ahí
  pending   TEXT    NOT NULL DEFAULT '[]',     -- menciones que esperan unas horas a ver si contesta
  data      TEXT    NOT NULL DEFAULT '{}',     -- lo que haga falta recordar de la conversación (equipo y canal, tipo de chat)
  read_at   BIGINT  NOT NULL,
  PRIMARY KEY (user_id, conv_key)
);

ALTER TABLE reminder_settings ADD COLUMN last_sources TEXT NOT NULL DEFAULT '{}';
