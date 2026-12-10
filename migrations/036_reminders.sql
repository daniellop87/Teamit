-- Recordatorios: lo que una persona tiene que revisar o hacer, con fecha o sin ella. Son suyos y solo suyos: ninguna ruta ni
-- pantalla los enseña a otra persona (tampoco a un administrador). Teamit puede sugerirlos a partir de sus incidencias, su
-- correo o sus vigilancias, y los agentes pueden apuntarlos (el IT Manager en el chat, los agentes de los tickets y las
-- vigilancias); una sugerencia no avisa de nada hasta que la persona la acepta.

CREATE TABLE reminders (
  id            TEXT    NOT NULL PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title         TEXT    NOT NULL,
  note          TEXT    NOT NULL DEFAULT '',
  due_at        BIGINT,                              -- ms; NULL = sin fecha
  all_day       INTEGER NOT NULL DEFAULT 0,          -- 1: solo el día (avisa a las 9:00)
  repeat        TEXT    NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'daily', 'weekly', 'monthly', 'weekdays')),
  important     INTEGER NOT NULL DEFAULT 0,
  lead_min      INTEGER NOT NULL DEFAULT 0,          -- avisa N minutos antes de due_at (las visitas: una hora antes)
  person        TEXT    NOT NULL DEFAULT '',         -- quién (un técnico: «Marc Esteve»)
  person_id     TEXT,                                -- su ficha en Personas (team_people.id), si se reconoce
  client        TEXT    NOT NULL DEFAULT '',         -- dónde o para quién (la organización de Gestión)
  source        TEXT    NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ticket', 'email', 'connector', 'chat', 'agent')),
  source_key    TEXT    NOT NULL DEFAULT '',         -- para no repetir: la incidencia, el correo o el aviso de origen
  source_ref    TEXT    NOT NULL DEFAULT '',         -- el número de la incidencia, el asunto del correo…
  source_label  TEXT    NOT NULL DEFAULT '',         -- «Gestión #18602», «Correo de Ana»…
  source_link   TEXT    NOT NULL DEFAULT '',
  reason        TEXT    NOT NULL DEFAULT '',         -- por qué lo sugiere Teamit
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('suggested', 'active', 'done', 'dismissed')),
  created_by    TEXT    NOT NULL DEFAULT 'user' CHECK (created_by IN ('user', 'agent')),
  notified_at   BIGINT,                              -- cuándo avisó de la fecha actual (una vez por fecha)
  snooze_count  INTEGER NOT NULL DEFAULT 0,
  done_at       BIGINT,
  created_at    BIGINT  NOT NULL,
  updated_at    BIGINT  NOT NULL
);
CREATE INDEX idx_reminders_user ON reminders (user_id, status, due_at);
CREATE INDEX idx_reminders_due ON reminders (status, due_at);
-- Lo detectado no se duplica: una sola fila por persona, origen y clave (aunque se descartara).
CREATE UNIQUE INDEX idx_reminders_source ON reminders (user_id, source, source_key) WHERE source_key <> '';

-- Ajustes de cada persona: qué hace Teamit con cada origen (sugerir, apuntar solo o nada) y lo que lleva gastado en detectar.
CREATE TABLE reminder_settings (
  user_id         TEXT    NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  sources         TEXT    NOT NULL DEFAULT '{}',     -- {"ticket","email","connector","agent"}: suggest | auto | off
  waiting_days    INTEGER NOT NULL DEFAULT 3,        -- «Esperando cliente» más de N días: hay que hacer seguimiento
  soon_days       INTEGER NOT NULL DEFAULT 2,        -- fechas límite y visitas en los próximos N días
  every_min       INTEGER NOT NULL DEFAULT 60,       -- cada cuánto se busca (en horario de 7 a 21)
  team_visits     INTEGER,                           -- visitas del equipo: 1 sí, 0 no, NULL según su papel (ver reminders.js)
  visit_days      INTEGER NOT NULL DEFAULT 7,        -- visitas del equipo en los próximos N días
  agenda          INTEGER NOT NULL DEFAULT 1,        -- «Tu día» en la Bandeja y en Hoy
  agenda_hour     INTEGER NOT NULL DEFAULT 7,        -- a partir de qué hora
  agenda_seen     TEXT    NOT NULL DEFAULT '',       -- AAAA-MM-DD en que ya lo vio (abrió Recordatorios)
  self_name       TEXT    NOT NULL DEFAULT '',       -- cómo se llama la persona en Gestión (quien_soy)
  last_detect_at  BIGINT,
  last_status     TEXT    NOT NULL DEFAULT '',
  last_error      TEXT    NOT NULL DEFAULT '',
  spent_day       TEXT    NOT NULL DEFAULT '',       -- AAAA-MM-DD
  spent_usd       REAL    NOT NULL DEFAULT 0,
  spent_calls     INTEGER NOT NULL DEFAULT 0,
  updated_at      BIGINT  NOT NULL
);

-- Lo leído de cada incidencia con ver_ticket (fecha de visita, de cierre…), para no volver a leerla mientras no cambie su
-- «actualizado». Por persona: cada una lee con su propia cuenta.
CREATE TABLE reminder_ticket_cache (
  user_id     TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  ticket_ref  TEXT    NOT NULL,
  updated     TEXT    NOT NULL DEFAULT '',           -- el «actualizado» de buscar_tickets cuando se leyó
  data        TEXT    NOT NULL DEFAULT '{}',         -- lo que importa de ver_ticket
  read_at     BIGINT  NOT NULL,
  PRIMARY KEY (user_id, ticket_ref)
);
