-- «Te esperan en Gestión» (src/pendientes.js): lo que espera a la persona en Gestión (gestion.bandit.solutions/pendientes),
-- traído con lecturas del conector de Gestión, con la propuesta que prepara el equipo de IA para cada cosa.
--   item_key: clave estable (categoría + tipo + id): si deja de salir en Gestión, el elemento se resuelve solo.
--   turn: 'mine' («te toca») u 'other' (le toca a otra persona: queda en segundo plano y no avisa).
--   status: open (pendiente) | manual («Lo hago yo en Gestión») | done (hecho desde Teamit) | resolved (ya no sale en Gestión).
--   proposal: la propuesta (qué leyó, qué recomienda, por qué y el cambio exacto). Nunca se ejecuta sola.
CREATE TABLE gestion_pendientes (
  id            TEXT    NOT NULL PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  item_key      TEXT    NOT NULL,
  category      TEXT    NOT NULL,
  ref_kind      TEXT    NOT NULL DEFAULT 'ticket',
  ref_id        TEXT    NOT NULL DEFAULT '',
  request_id    TEXT    NOT NULL DEFAULT '',
  title         TEXT    NOT NULL DEFAULT '',
  client        TEXT    NOT NULL DEFAULT '',
  since         TEXT    NOT NULL DEFAULT '',
  turn          TEXT    NOT NULL DEFAULT 'mine' CHECK (turn IN ('mine', 'other')),
  owner         TEXT    NOT NULL DEFAULT '',
  urgent        INTEGER NOT NULL DEFAULT 0,
  link          TEXT    NOT NULL DEFAULT '',
  detail        TEXT    NOT NULL DEFAULT '{}',
  detail_hash   TEXT    NOT NULL DEFAULT '',
  source        TEXT    NOT NULL DEFAULT '',
  status        TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'manual', 'done', 'resolved')),
  resolved_how  TEXT    NOT NULL DEFAULT '',
  first_seen_at BIGINT  NOT NULL,
  last_seen_at  BIGINT  NOT NULL,
  resolved_at   BIGINT,
  prep_status   TEXT    NOT NULL DEFAULT 'pending' CHECK (prep_status IN ('pending', 'running', 'ready', 'failed', 'skipped')),
  prep_error    TEXT    NOT NULL DEFAULT '',
  prep_tries    INTEGER NOT NULL DEFAULT 0,
  prep_at       BIGINT,
  prep_wanted   INTEGER NOT NULL DEFAULT 0,
  proposal      TEXT    NOT NULL DEFAULT '{}',
  action_status TEXT    NOT NULL DEFAULT '' CHECK (action_status IN ('', 'running', 'applied', 'failed')),
  action_result TEXT    NOT NULL DEFAULT '{}',
  decided_by    TEXT,
  decided_at    BIGINT,
  UNIQUE (user_id, item_key)
);
CREATE INDEX idx_gestion_pendientes_user ON gestion_pendientes (user_id, status, category);

-- Lo que gasta: cada sincronización (lecturas), cada preparación (lecturas y modelo) y cada cambio hecho en Gestión.
-- Sirve para los topes del día y cuenta en el gasto del mes (router.js).
CREATE TABLE gestion_pend_runs (
  id            TEXT    NOT NULL PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind          TEXT    NOT NULL CHECK (kind IN ('sync', 'prep', 'write')),
  item_id       TEXT,
  agent_id      TEXT,
  started_at    BIGINT  NOT NULL,
  finished_at   BIGINT,
  reads         INTEGER NOT NULL DEFAULT 0,
  tools         TEXT    NOT NULL DEFAULT '[]',
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL    NOT NULL DEFAULT 0,
  status        TEXT    NOT NULL DEFAULT 'running',
  error         TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX idx_gestion_pend_runs_user ON gestion_pend_runs (user_id, started_at);

-- Por persona: la última sincronización, qué categorías se pudieron leer y con qué, y lo que se guarda un día
-- (quién es en Gestión y los valores válidos de empezar_aqui).
CREATE TABLE gestion_pend_state (
  user_id      TEXT    NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  enabled      INTEGER NOT NULL DEFAULT 1,
  last_sync_at BIGINT,
  last_status  TEXT    NOT NULL DEFAULT '',
  last_error   TEXT    NOT NULL DEFAULT '',
  sources      TEXT    NOT NULL DEFAULT '{}',
  me           TEXT    NOT NULL DEFAULT '{}',
  me_at        BIGINT,
  catalog      TEXT    NOT NULL DEFAULT '{}',
  catalog_at   BIGINT,
  updated_at   BIGINT  NOT NULL
);
