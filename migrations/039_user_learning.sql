-- «Lo que sé de ti»: Teamit aprende de lo que hace cada persona (no solo de los agentes).
--
--   user_signals: una fila pequeña cada vez que la persona acepta, descarta, cambia, pospone o completa un recordatorio,
--     elige o cambia a quién asignar, retoca o imputa un borrador de tiempo, o aprueba, rechaza o corrige una acción del
--     IT Manager. Solo datos para aprender (regla, ámbito, cliente, un antes/después corto): nunca el texto de un mensaje.
--     Se guardan 180 días y como mucho 20 000 por persona.
--   user_prefs: lo aprendido (origin learned) y lo que la persona dijo en el chat (origin said). Estrictamente suyo: solo
--     lo ve y lo cambia ella. status deleted en lo aprendido es una marca para no volver a aprenderlo con lo de antes.
--   reminders.rule / reminders.scope: qué regla del detector lo sugirió (teams:mention, email:mail, ticket:waiting…) y
--     dónde (el canal, el remitente o el cliente, normalizado), para saber qué descarta la persona y dejar de sugerirlo.

CREATE TABLE user_signals (
  id           TEXT    NOT NULL PRIMARY KEY,
  user_id      TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  domain       TEXT    NOT NULL CHECK (domain IN ('recordatorios', 'imputacion', 'asignacion', 'chat')),
  kind         TEXT    NOT NULL,                 -- accepted | dismissed | edited | snoozed | completed | imputed | draft_edited | incident | changed | approved | rejected
  rule         TEXT    NOT NULL DEFAULT '',      -- la regla o el tipo de acción (teams:mention, connector_call…)
  scope        TEXT    NOT NULL DEFAULT '',      -- dónde, normalizado (canal, remitente, cliente)
  scope_label  TEXT    NOT NULL DEFAULT '',      -- dónde, como se enseña
  subject      TEXT    NOT NULL DEFAULT '',      -- el cliente o la persona elegida
  ref          TEXT    NOT NULL DEFAULT '',      -- el recordatorio, el borrador, la incidencia o la acción
  data         TEXT    NOT NULL DEFAULT '{}',    -- antes/después, corto
  created_at   BIGINT  NOT NULL
);
CREATE INDEX idx_user_signals_user ON user_signals (user_id, domain, created_at);
CREATE INDEX idx_user_signals_at ON user_signals (created_at);

CREATE TABLE user_prefs (
  id            TEXT    NOT NULL PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  origin        TEXT    NOT NULL CHECK (origin IN ('learned', 'said')),
  domain        TEXT    NOT NULL CHECK (domain IN ('recordatorios', 'imputacion', 'asignacion', 'chat', 'general')),
  key           TEXT    NOT NULL DEFAULT '',     -- lo aprendido: qué patrón (rem:teams:mention|teams · ventas…); lo dicho: ''
  text          TEXT    NOT NULL DEFAULT '',
  data          TEXT    NOT NULL DEFAULT '{}',   -- lo que se aplica (silenciar, persona, minutos…)
  evidence      TEXT    NOT NULL DEFAULT '{}',   -- de dónde sale (6 de 7 veces en 3 semanas…)
  confidence    REAL    NOT NULL DEFAULT 1,
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'deleted')),
  seen_at       BIGINT,                          -- lo aprendido: cuándo vio el aviso «He aprendido» (NULL: pendiente)
  last_applied  BIGINT,
  times_applied INTEGER NOT NULL DEFAULT 0,
  created_at    BIGINT  NOT NULL,
  updated_at    BIGINT  NOT NULL
);
CREATE INDEX idx_user_prefs_user ON user_prefs (user_id, status, domain);
CREATE UNIQUE INDEX idx_user_prefs_key ON user_prefs (user_id, key) WHERE key <> '';

ALTER TABLE reminders ADD COLUMN rule TEXT NOT NULL DEFAULT '';
ALTER TABLE reminders ADD COLUMN scope TEXT NOT NULL DEFAULT '';
