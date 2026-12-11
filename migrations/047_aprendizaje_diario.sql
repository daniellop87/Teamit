-- «Diario de aprendizaje»: ciclos internos de aprendizaje y consolidación (src/aprendizaje.js). Todo es de cada persona y
-- solo suyo; lo de todo el equipo necesita a un administrador y va marcado.
--
--   learning_settings: por persona, si aprende cada día, a qué hora (20:30 de serie, solo días laborables) y el tope de
--     gasto diario (0,30 USD como mucho).
--   learning_runs: cada vuelta (daily: el diario; weekly: la consolidación del viernes). Lo que costó (cuenta en el
--     presupuesto como las demás llamadas de los agentes), la evidencia en números y, en la semanal, el informe.
--   learning_items: lo que aprendió cada día (lecciones, refuerzos, fusiones, retiradas), con su evidencia y a qué
--     preferencia o recuerdo afectó, para poder olvidarlo o corregirlo (reversible).
--   learning_doubts: lo que no tiene claro y pregunta (como mucho 3 al día; caducan a los 7 días).
--   learning_proposals: mejoras propuestas a una habilidad o a las instrucciones de un agente. NUNCA se aplican solas:
--     «Aceptar» las convierte en borrador (proposalToDraft) y un administrador las activa en Cerebro.

CREATE TABLE learning_settings (
  user_id        TEXT    NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  enabled        INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  at_time        TEXT    NOT NULL DEFAULT '20:30',
  daily_cap_usd  REAL    NOT NULL DEFAULT 0.30 CHECK (daily_cap_usd >= 0 AND daily_cap_usd <= 0.30),
  updated_at     BIGINT  NOT NULL
);

CREATE TABLE learning_runs (
  id             TEXT    NOT NULL PRIMARY KEY,
  user_id        TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day            TEXT    NOT NULL,                   -- AAAA-MM-DD (hora local)
  kind           TEXT    NOT NULL CHECK (kind IN ('daily', 'weekly')),
  status         TEXT    NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
  stage_b        TEXT    NOT NULL DEFAULT '',        -- done | sin modelo | tope | sin evidencia | fallo
  agent_id       TEXT,
  model          TEXT    NOT NULL DEFAULT '',
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  cost_usd       REAL    NOT NULL DEFAULT 0,
  since_at       BIGINT,
  evidence       TEXT    NOT NULL DEFAULT '{}',      -- solo recuentos
  report         TEXT    NOT NULL DEFAULT '[]',      -- semanal: «Esta semana he aprendido» ([{ text, link }])
  dropped        INTEGER NOT NULL DEFAULT 0,         -- lo que el modelo propuso y no pasó la validación
  error          TEXT    NOT NULL DEFAULT '',
  started_at     BIGINT  NOT NULL,
  finished_at    BIGINT,
  UNIQUE (user_id, day, kind)
);
CREATE INDEX idx_learning_runs_user ON learning_runs (user_id, started_at);
CREATE INDEX idx_learning_runs_at ON learning_runs (started_at);

CREATE TABLE learning_items (
  id           TEXT    NOT NULL PRIMARY KEY,
  user_id      TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  run_id       TEXT,
  day          TEXT    NOT NULL,
  type         TEXT    NOT NULL CHECK (type IN ('leccion', 'refuerzo', 'fusion', 'retirada', 'nota')),
  scope        TEXT    NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'equipo')),
  origin       TEXT    NOT NULL DEFAULT 'determinista' CHECK (origin IN ('determinista', 'modelo')),
  key          TEXT    NOT NULL DEFAULT '',
  text         TEXT    NOT NULL,
  evidence     TEXT    NOT NULL DEFAULT '',
  confidence   REAL    NOT NULL DEFAULT 0.6,
  target_kind  TEXT    NOT NULL DEFAULT '' CHECK (target_kind IN ('', 'pref', 'memory')),
  target_id    TEXT    NOT NULL DEFAULT '',
  status       TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_admin', 'applied', 'forgotten', 'corrected')),
  data         TEXT    NOT NULL DEFAULT '{}',        -- lo necesario para deshacerlo (confianza anterior, estado anterior…)
  created_at   BIGINT  NOT NULL,
  updated_at   BIGINT  NOT NULL
);
CREATE INDEX idx_learning_items_user ON learning_items (user_id, day, created_at);

CREATE TABLE learning_doubts (
  id              TEXT    NOT NULL PRIMARY KEY,
  user_id         TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  run_id          TEXT,
  day             TEXT    NOT NULL,
  source          TEXT    NOT NULL DEFAULT 'contradiccion' CHECK (source IN ('contradiccion', 'modelo', 'semanal')),
  key             TEXT    NOT NULL DEFAULT '',
  domain          TEXT    NOT NULL DEFAULT 'general',
  question        TEXT    NOT NULL,
  why             TEXT    NOT NULL DEFAULT '',
  options         TEXT    NOT NULL DEFAULT '[]',
  data            TEXT    NOT NULL DEFAULT '{}',     -- cómo convertir la respuesta en una preferencia dicha
  status          TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'skipped', 'expired')),
  answer          TEXT    NOT NULL DEFAULT '',
  pref_id         TEXT,
  asked_conv      TEXT,                              -- la conversación del IT Manager en la que se preguntó (una como mucho)
  asked_in_chat_at BIGINT,
  answered_at     BIGINT,
  expires_at      BIGINT  NOT NULL,
  created_at      BIGINT  NOT NULL
);
CREATE INDEX idx_learning_doubts_user ON learning_doubts (user_id, status, created_at);

CREATE TABLE learning_proposals (
  id             TEXT    NOT NULL PRIMARY KEY,
  user_id        TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  run_id         TEXT,
  day            TEXT    NOT NULL,
  target_kind    TEXT    NOT NULL CHECK (target_kind IN ('skill', 'agent')),
  target_id      TEXT    NOT NULL,
  target_label   TEXT    NOT NULL DEFAULT '',
  current_text   TEXT    NOT NULL DEFAULT '',
  proposed_text  TEXT    NOT NULL,
  reason         TEXT    NOT NULL DEFAULT '',
  status         TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'discarded')),
  draft_ref      TEXT,                               -- el borrador de Cerebro 2, cuando esté conectado
  decided_at     BIGINT,
  created_at     BIGINT  NOT NULL
);
CREATE INDEX idx_learning_proposals_user ON learning_proposals (user_id, status, created_at);
