-- «Cerebro» 2: habilidades bajo demanda, borradores, ajustes por agente, casos de prueba, ensayos y métricas por versión.

-- Borradores: una versión guardada que todavía no se usa (draft = 1, active = 0). Solo pasa a usarse con «Activar»
-- (activated_at / activated_by), que recuerda cuál estaba activa antes (prev_active_id) para poder deshacerlo.
ALTER TABLE prompt_versions ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prompt_versions ADD COLUMN activated_at BIGINT;
ALTER TABLE prompt_versions ADD COLUMN activated_by TEXT;
ALTER TABLE prompt_versions ADD COLUMN prev_active_id TEXT;
CREATE INDEX prompt_versions_draft ON prompt_versions (prompt_id, draft);

-- Cada habilidad asignada va «bajo demanda» (una línea en el índice y el agente la lee con leer_habilidad) o «siempre»
-- (completa en sus instrucciones; también cuando el agente no puede usar herramientas).
ALTER TABLE agent_skill_docs ADD COLUMN mode TEXT NOT NULL DEFAULT 'demanda' CHECK (mode IN ('demanda', 'siempre'));

-- Cada vez que un agente lee una habilidad con leer_habilidad (run_kind: ticket | chat | watch).
CREATE TABLE skill_reads (
  id         TEXT    NOT NULL PRIMARY KEY,
  run_kind   TEXT    NOT NULL,
  run_id     TEXT    NOT NULL,
  agent_id   TEXT    NOT NULL,
  skill_id   TEXT    NOT NULL,
  version_id TEXT,
  found      INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT  NOT NULL
);
CREATE INDEX skill_reads_skill ON skill_reads (skill_id, created_at);
CREATE INDEX skill_reads_run ON skill_reads (run_id);

-- Las versiones que usó cada ejecución: {"p": {bloque: versión|"f"}, "i": versión|"f", "s": {habilidad: versión}, "a": versión|"f"}
-- ("f" = texto de fábrica; i = instrucciones del agente; s = habilidades leídas o que iban completas; a = ajustes).
ALTER TABLE runs ADD COLUMN versions TEXT NOT NULL DEFAULT '{}';
ALTER TABLE watch_runs ADD COLUMN versions TEXT NOT NULL DEFAULT '{}';
ALTER TABLE watch_items ADD COLUMN versions TEXT NOT NULL DEFAULT '{}';

-- Lo que se mandó y lo que volvió en cada ejecución de un ticket o revisión de una vigilancia (desde esta versión): el
-- prompt, las instrucciones, los bloques usados con sus variables, los datos para reconstruirlo, lo que devolvieron las
-- herramientas (recortado) y la respuesta. Sirve para guardar casos de prueba. Se borra a los 30 días (los casos guardan copia).
CREATE TABLE run_captures (
  id         TEXT   NOT NULL PRIMARY KEY,
  run_kind   TEXT   NOT NULL CHECK (run_kind IN ('ticket', 'watch')),
  run_id     TEXT   NOT NULL,
  agent_id   TEXT   NOT NULL,
  model      TEXT,
  prompt     TEXT   NOT NULL,
  system     TEXT   NOT NULL DEFAULT '',
  blocks     TEXT   NOT NULL DEFAULT '[]',
  context    TEXT   NOT NULL DEFAULT '{}',
  tools      TEXT   NOT NULL DEFAULT '[]',
  output     TEXT   NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX run_captures_run ON run_captures (run_kind, run_id);
CREATE INDEX run_captures_at ON run_captures (created_at);

-- Casos de prueba: una entrada real que se puede volver a ejecutar sin herramientas (ver src/cerebro_evals.js).
-- status: active | suggested (propuesto por Teamit a partir de lo que decidió una persona) | archived.
CREATE TABLE cerebro_cases (
  id            TEXT    NOT NULL PRIMARY KEY,
  kind          TEXT    NOT NULL CHECK (kind IN ('watch', 'ticket')),
  title         TEXT    NOT NULL,
  agent_id      TEXT    NOT NULL,
  source_type   TEXT    NOT NULL,
  source_id     TEXT    NOT NULL,
  run_id        TEXT,
  model         TEXT,
  context       TEXT    NOT NULL DEFAULT '{}',
  prompt        TEXT    NOT NULL DEFAULT '',
  system        TEXT    NOT NULL DEFAULT '',
  blocks        TEXT    NOT NULL DEFAULT '[]',
  tools         TEXT    NOT NULL DEFAULT '[]',
  tools_complete INTEGER NOT NULL DEFAULT 0,
  rebuilt       INTEGER NOT NULL DEFAULT 0,
  output        TEXT    NOT NULL DEFAULT '',
  expected      TEXT    NOT NULL DEFAULT '{}',
  versions      TEXT    NOT NULL DEFAULT '{}',
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suggested', 'archived')),
  created_by    TEXT    NOT NULL,
  created_at    BIGINT  NOT NULL
);
CREATE INDEX cerebro_cases_kind ON cerebro_cases (kind, status, created_at);
CREATE UNIQUE INDEX cerebro_cases_source ON cerebro_cases (source_type, source_id);

-- Ensayos: los casos con la versión activa y con el borrador, sin herramientas y con el mismo modelo. El coste se
-- estima y se confirma antes, con tope por ensayo y por administrador y día.
CREATE TABLE cerebro_ensayos (
  id          TEXT   NOT NULL PRIMARY KEY,
  target      TEXT   NOT NULL,
  draft_id    TEXT   NOT NULL,
  active_id   TEXT,
  case_ids    TEXT   NOT NULL DEFAULT '[]',
  judge       INTEGER NOT NULL DEFAULT 0,
  status      TEXT   NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed', 'stopped')),
  est_usd     REAL   NOT NULL DEFAULT 0,
  cost_usd    REAL   NOT NULL DEFAULT 0,
  results     TEXT   NOT NULL DEFAULT '[]',
  error       TEXT   NOT NULL DEFAULT '',
  created_by  TEXT   NOT NULL,
  created_at  BIGINT NOT NULL,
  finished_at BIGINT
);
CREATE INDEX cerebro_ensayos_by ON cerebro_ensayos (created_by, created_at);
