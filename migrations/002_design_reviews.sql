-- Evaluacion de disenos: cada diseno lo revisan agentes especialistas por dimension.
-- Importes en unidades enteras de la moneda indicada, siempre mensuales.

CREATE TABLE design_reviews (
  id              TEXT    NOT NULL PRIMARY KEY,
  title           TEXT    NOT NULL,
  content         TEXT    NOT NULL,
  context_notes   TEXT    NOT NULL DEFAULT '',
  budget_monthly  BIGINT,
  currency        TEXT    NOT NULL DEFAULT 'EUR',
  status          TEXT    NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  verdict         TEXT    CHECK (verdict IN ('approve', 'approve_with_changes', 'reject')),
  overall_score   INTEGER,
  summary         TEXT    NOT NULL DEFAULT '',
  incomplete      INTEGER NOT NULL DEFAULT 0,
  cost_low        BIGINT,
  cost_high       BIGINT,
  cost_confidence TEXT    CHECK (cost_confidence IN ('low', 'medium', 'high')),
  cost_assumptions TEXT   NOT NULL DEFAULT '[]',
  cost_drivers    TEXT    NOT NULL DEFAULT '[]',
  cost_savings    TEXT    NOT NULL DEFAULT '[]',
  created_at      BIGINT  NOT NULL,
  finished_at     BIGINT
);

CREATE INDEX idx_reviews_status ON design_reviews (status);

CREATE TABLE review_dimensions (
  review_id  TEXT    NOT NULL REFERENCES design_reviews (id) ON DELETE CASCADE,
  dimension  TEXT    NOT NULL CHECK (dimension IN ('security', 'cost', 'architecture', 'reliability', 'infrastructure')),
  agent_id   TEXT    NOT NULL REFERENCES agents (id),
  status     TEXT    NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  score      INTEGER,
  summary    TEXT    NOT NULL DEFAULT '',
  raw_output TEXT    NOT NULL DEFAULT '',
  error      TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (review_id, dimension)
);

CREATE TABLE review_findings (
  id             TEXT    NOT NULL PRIMARY KEY,
  review_id      TEXT    NOT NULL REFERENCES design_reviews (id) ON DELETE CASCADE,
  dimension      TEXT    NOT NULL CHECK (dimension IN ('security', 'cost', 'architecture', 'reliability', 'infrastructure')),
  agent_id       TEXT    REFERENCES agents (id),
  source         TEXT    NOT NULL CHECK (source IN ('agent', 'heuristic', 'rule')),
  severity       TEXT    NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  title          TEXT    NOT NULL,
  detail         TEXT    NOT NULL DEFAULT '',
  recommendation TEXT    NOT NULL DEFAULT '',
  position       INTEGER NOT NULL
);

CREATE INDEX idx_findings_review ON review_findings (review_id);
