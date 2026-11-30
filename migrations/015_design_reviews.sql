-- Evaluacion de disenos: cada diseno lo revisan agentes especialistas por dimension.
-- Importes de coste del diseno: unidades enteras de la moneda indicada, siempre mensuales.
-- Gasto en modelos (cost_usd): en dolares, y cuenta para el presupuesto de cada agente (ver review_costs).

CREATE TABLE design_reviews (
  id               TEXT    NOT NULL PRIMARY KEY,
  title            TEXT    NOT NULL,
  content          TEXT    NOT NULL,
  context_notes    TEXT    NOT NULL DEFAULT '',
  project_id       TEXT    REFERENCES projects (id) ON DELETE SET NULL,
  created_by       TEXT    NOT NULL DEFAULT 'system',
  budget_monthly   BIGINT,
  currency         TEXT    NOT NULL DEFAULT 'EUR',
  status           TEXT    NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  verdict          TEXT    CHECK (verdict IN ('approve', 'approve_with_changes', 'reject')),
  overall_score    INTEGER,
  summary          TEXT    NOT NULL DEFAULT '',
  summary_source   TEXT    NOT NULL DEFAULT 'agent' CHECK (summary_source IN ('agent', 'fallback')),
  summary_error    TEXT    NOT NULL DEFAULT '',
  incomplete       INTEGER NOT NULL DEFAULT 0,
  cost_low         BIGINT,
  cost_high        BIGINT,
  cost_confidence  TEXT    CHECK (cost_confidence IN ('low', 'medium', 'high')),
  cost_assumptions TEXT    NOT NULL DEFAULT '[]',
  cost_drivers     TEXT    NOT NULL DEFAULT '[]',
  cost_savings     TEXT    NOT NULL DEFAULT '[]',
  created_at       BIGINT  NOT NULL,
  finished_at      BIGINT
);

CREATE INDEX idx_reviews_status ON design_reviews (status);
CREATE INDEX idx_reviews_project ON design_reviews (project_id);
CREATE INDEX idx_reviews_creator ON design_reviews (created_by);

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

-- Una fila por llamada a un agente (cada dimension y el resumen). monthSpend() la suma al gasto del agente y del proyecto.
CREATE TABLE review_costs (
  id            TEXT    NOT NULL PRIMARY KEY,
  review_id     TEXT    NOT NULL REFERENCES design_reviews (id) ON DELETE CASCADE,
  agent_id      TEXT    NOT NULL REFERENCES agents (id),
  kind          TEXT    NOT NULL CHECK (kind IN ('dimension', 'summary')),
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL    NOT NULL DEFAULT 0,
  started_at    BIGINT  NOT NULL
);

CREATE INDEX idx_review_costs_agent ON review_costs (agent_id, started_at);
CREATE INDEX idx_review_costs_review ON review_costs (review_id);
