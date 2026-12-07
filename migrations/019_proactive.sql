-- Departamento de IT proactivo:
--   * los agentes usan los conectores mientras trabajan (queda anotado qué consultaron en cada ejecución);
--   * vigilancias: el IT Manager revisa cada cierto tiempo el correo, los tickets o lo que se le pida, investiga con los
--     conectores y deja avisos con una propuesta de solución;
--   * cambios en sistemas externos que propone un agente y aprueba una persona, vengan de un ticket o de un aviso.

ALTER TABLE runs ADD COLUMN tool_calls TEXT NOT NULL DEFAULT '[]';

-- Qué se vigila. `instructions` es texto libre («mi bandeja de entrada», «los tickets abiertos de Gestión»...).
CREATE TABLE watches (
  id               TEXT    NOT NULL PRIMARY KEY,
  name             TEXT    NOT NULL,
  instructions     TEXT    NOT NULL,
  project_id       TEXT    REFERENCES projects (id) ON DELETE SET NULL,
  interval_minutes INTEGER NOT NULL DEFAULT 30,
  enabled          INTEGER NOT NULL DEFAULT 1,
  created_by       TEXT    NOT NULL,
  created_at       BIGINT  NOT NULL,
  updated_at       BIGINT  NOT NULL,
  last_run_at      BIGINT,
  next_run_at      BIGINT,
  last_status      TEXT    NOT NULL DEFAULT '',
  last_error       TEXT    NOT NULL DEFAULT ''
);

-- Cada revisión: cuánto costó, qué consultó y cómo terminó. Su gasto cuenta en los presupuestos.
CREATE TABLE watch_runs (
  id            TEXT    NOT NULL PRIMARY KEY,
  watch_id      TEXT    NOT NULL REFERENCES watches (id) ON DELETE CASCADE,
  agent_id      TEXT    NOT NULL REFERENCES agents (id),
  status        TEXT    NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
  items_new     INTEGER NOT NULL DEFAULT 0,
  tool_calls    TEXT    NOT NULL DEFAULT '[]',
  error         TEXT    NOT NULL DEFAULT '',
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL    NOT NULL DEFAULT 0,
  started_at    BIGINT  NOT NULL,
  finished_at   BIGINT
);
CREATE INDEX idx_watch_runs_watch ON watch_runs (watch_id, started_at);

-- Avisos: un problema detectado, lo que se investigó y la solución que se propone.
-- source_key identifica el origen (un correo, un ticket...) para no avisar dos veces de lo mismo.
CREATE TABLE watch_items (
  id          TEXT   NOT NULL PRIMARY KEY,
  watch_id    TEXT   NOT NULL REFERENCES watches (id) ON DELETE CASCADE,
  run_id      TEXT   REFERENCES watch_runs (id) ON DELETE SET NULL,
  source_key  TEXT   NOT NULL,
  severity    TEXT   NOT NULL DEFAULT 'normal' CHECK (severity IN ('info', 'normal', 'urgent')),
  title       TEXT   NOT NULL,
  summary     TEXT   NOT NULL DEFAULT '',
  research    TEXT   NOT NULL DEFAULT '',
  proposal    TEXT   NOT NULL DEFAULT '',
  tickets     TEXT   NOT NULL DEFAULT '[]',
  status      TEXT   NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'accepted', 'dismissed')),
  result      TEXT   NOT NULL DEFAULT '{}',
  created_at  BIGINT NOT NULL,
  decided_at  BIGINT,
  decided_by  TEXT,
  UNIQUE (watch_id, source_key)
);
CREATE INDEX idx_watch_items_status ON watch_items (status, created_at);

-- Cambios en un sistema externo que propone un agente fuera del chat (trabajando en un ticket o en un aviso).
-- Los ejecuta Teamit, con los argumentos exactos que se aprobaron, cuando una persona responsable lo decide.
CREATE TABLE connector_actions (
  id             TEXT   NOT NULL PRIMARY KEY,
  source_type    TEXT   NOT NULL CHECK (source_type IN ('ticket', 'watch_item')),
  source_id      TEXT   NOT NULL,
  project_id     TEXT   REFERENCES projects (id) ON DELETE SET NULL,
  agent_id       TEXT,
  connector_id   TEXT   NOT NULL,
  connector_name TEXT   NOT NULL,
  tool           TEXT   NOT NULL,
  arguments      TEXT   NOT NULL DEFAULT '{}',
  title          TEXT   NOT NULL,
  reason         TEXT   NOT NULL DEFAULT '',
  status         TEXT   NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'running', 'applied', 'dismissed', 'failed')),
  result         TEXT   NOT NULL DEFAULT '{}',
  error          TEXT   NOT NULL DEFAULT '',
  created_at     BIGINT NOT NULL,
  decided_at     BIGINT,
  decided_by     TEXT
);
CREATE INDEX idx_connector_actions_status ON connector_actions (status, created_at);
CREATE INDEX idx_connector_actions_source ON connector_actions (source_type, source_id);

-- Ajustes que se cambian desde el panel (p. ej. el interruptor «los agentes pueden hacer cambios sin pedir aprobación»).
CREATE TABLE app_settings (
  key        TEXT   NOT NULL PRIMARY KEY,
  value      TEXT   NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by TEXT   NOT NULL
);
