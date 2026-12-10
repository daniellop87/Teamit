-- teamit:no-fk
-- Calendario de imputaciones: lo imputado en Gestión (copia local, solo de la persona), borradores que prepara la persona o
-- el asistente («Ayúdame a imputar», la barra flotante), objetivos de horas por día y la propuesta «Imputar» del chat.
--
--   time_entries.status 'draft': preparado, sin imputar (se edita o se borra; nada va a Gestión sin el clic de la persona).
--   time_entries.origin: de dónde sale (tracked: propuestas de la actividad; manual: el calendario; assistant: «Ayúdame a
--     imputar»; chat: la barra flotante o la conversación con el IT Manager).
--   time_entries.start_hm / end_hm: la franja (HH:MM) que se manda a Gestión como hora_inicio / hora_fin; vacías = «sin hora».
CREATE TABLE time_entries_new (
  id             TEXT    NOT NULL PRIMARY KEY,
  user_id        TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day            TEXT    NOT NULL,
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
  status         TEXT    NOT NULL CHECK (status IN ('draft', 'running', 'applied', 'failed', 'exported', 'skipped')),
  result         TEXT    NOT NULL DEFAULT '',
  error          TEXT    NOT NULL DEFAULT '',
  created_at     BIGINT  NOT NULL,
  decided_at     BIGINT,
  origin         TEXT    NOT NULL DEFAULT 'tracked' CHECK (origin IN ('tracked', 'manual', 'assistant', 'chat')),
  start_hm       TEXT    NOT NULL DEFAULT '',
  end_hm         TEXT    NOT NULL DEFAULT '',
  updated_at     BIGINT
);
INSERT INTO time_entries_new (id, user_id, day, ticket_ref, ticket_title, client, minutes, description, started_at, ended_at, connector_id,
  connector_name, tool, arguments, status, result, error, created_at, decided_at)
  SELECT id, user_id, day, ticket_ref, ticket_title, client, minutes, description, started_at, ended_at, connector_id,
    connector_name, tool, arguments, status, result, error, created_at, decided_at FROM time_entries;
-- Lo imputado antes con franja contigua guarda su hora (la que se mandó a Gestión).
UPDATE time_entries_new SET
  start_hm = COALESCE(json_extract(arguments, '$.hora_inicio'), ''),
  end_hm = COALESCE(json_extract(arguments, '$.hora_fin'), '')
  WHERE json_valid(arguments) AND json_extract(arguments, '$.hora_inicio') IS NOT NULL;
DROP TABLE time_entries;
ALTER TABLE time_entries_new RENAME TO time_entries;
CREATE INDEX idx_time_entries_user ON time_entries (user_id, day);

-- Copia de lo imputado en Gestión por esta persona (por su nombre de técnico), para enseñarlo en su calendario.
-- Gestión no tiene «mis imputaciones por fecha»: se lee ticket a ticket (ver_tiempos_ticket) y se guarda aquí.
CREATE TABLE time_gestion_entries (
  id           TEXT    NOT NULL PRIMARY KEY,
  user_id      TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  ticket_ref   TEXT    NOT NULL,
  ticket_title TEXT    NOT NULL DEFAULT '',
  client       TEXT    NOT NULL DEFAULT '',
  day          TEXT    NOT NULL,
  minutes      INTEGER NOT NULL DEFAULT 0,
  technician   TEXT    NOT NULL DEFAULT '',
  remote       INTEGER,
  note         TEXT    NOT NULL DEFAULT '',
  start_hm     TEXT    NOT NULL DEFAULT '',
  end_hm       TEXT    NOT NULL DEFAULT '',
  synced_at    BIGINT  NOT NULL
);
CREATE INDEX idx_time_gestion_user ON time_gestion_entries (user_id, day);
CREATE INDEX idx_time_gestion_ticket ON time_gestion_entries (user_id, ticket_ref);

-- La última lectura de Gestión de cada persona: cuándo, qué fechas, con qué nombre de técnico y cuántos tickets fallaron.
CREATE TABLE time_gestion_sync (
  user_id        TEXT    NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  technician     TEXT    NOT NULL DEFAULT '',
  from_day       TEXT    NOT NULL DEFAULT '',
  to_day         TEXT    NOT NULL DEFAULT '',
  synced_at      BIGINT,
  tickets_total  INTEGER NOT NULL DEFAULT 0,
  tickets_failed INTEGER NOT NULL DEFAULT 0,
  entries        INTEGER NOT NULL DEFAULT 0,
  calls          INTEGER NOT NULL DEFAULT 0,
  cost_usd       REAL    NOT NULL DEFAULT 0,
  error          TEXT    NOT NULL DEFAULT '',
  updated_at     BIGINT  NOT NULL
);

-- Objetivo de horas por día de la semana (JSON {"1": 480, …, "5": 420}; 0 = domingo), ver el fin de semana, el nombre de
-- técnico en Gestión si quien_soy no lo da bien, y los huecos que la persona ya dijo que no hace falta preguntar.
ALTER TABLE time_settings ADD COLUMN targets TEXT NOT NULL DEFAULT '';
ALTER TABLE time_settings ADD COLUMN weekend INTEGER NOT NULL DEFAULT 0;
ALTER TABLE time_settings ADD COLUMN gestion_name TEXT NOT NULL DEFAULT '';
ALTER TABLE time_settings ADD COLUMN dismissed_gaps TEXT NOT NULL DEFAULT '[]';

-- La propuesta «Imputar» del chat (barra flotante): borradores que solo se imputan con el clic o el «sí» de la persona.
CREATE TABLE chat_actions_new (
  id              TEXT   NOT NULL PRIMARY KEY,
  conversation_id TEXT   NOT NULL REFERENCES chat_conversations (id) ON DELETE CASCADE,
  message_id      TEXT   NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
  kind            TEXT   NOT NULL CHECK (kind IN ('create_tickets', 'start_review', 'connector_call', 'create_agent', 'time_impute')),
  title           TEXT   NOT NULL,
  payload         TEXT   NOT NULL,
  status          TEXT   NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'running', 'applied', 'dismissed', 'failed', 'redirected')),
  result          TEXT   NOT NULL DEFAULT '{}',
  error           TEXT   NOT NULL DEFAULT '',
  created_at      BIGINT NOT NULL,
  decided_at      BIGINT,
  decided_by      TEXT,
  note            TEXT   NOT NULL DEFAULT ''
);
INSERT INTO chat_actions_new (id, conversation_id, message_id, kind, title, payload, status, result, error, created_at, decided_at, decided_by, note)
  SELECT id, conversation_id, message_id, kind, title, payload, status, result, error, created_at, decided_at, decided_by, note FROM chat_actions;
DROP TABLE chat_actions;
ALTER TABLE chat_actions_new RENAME TO chat_actions;
CREATE INDEX idx_chat_actions_conv ON chat_actions (conversation_id);
