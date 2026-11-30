-- teamit:no-fk
-- Memoria en grafo, habilidades, mensajes entre agentes, subagentes, enrutado de modelo/esfuerzo,
-- costes y presupuestos, y registro de auditoria. Se reconstruye agents (nuevo valor de kind y columnas).

CREATE TABLE agents_new (
  id               TEXT    NOT NULL PRIMARY KEY,
  name             TEXT    NOT NULL,
  title            TEXT    NOT NULL,
  department       TEXT    NOT NULL CHECK (department IN ('direccion', 'infraestructura', 'seguridad_soporte', 'expertos')),
  manager_id       TEXT    REFERENCES agents (id),
  system_prompt    TEXT    NOT NULL,
  created_at       BIGINT  NOT NULL,
  kind             TEXT    NOT NULL DEFAULT 'core' CHECK (kind IN ('core', 'expert', 'sub')),
  technology       TEXT,
  sources          TEXT    NOT NULL DEFAULT '[]',
  web_search       INTEGER NOT NULL DEFAULT 0,
  model_mode       TEXT    NOT NULL DEFAULT 'auto' CHECK (model_mode IN ('auto', 'fixed')),
  model            TEXT,                          -- solo con model_mode = 'fixed'
  effort           TEXT    CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
  budget_usd_month REAL,                          -- NULL = sin limite propio
  created_by       TEXT    REFERENCES agents (id), -- solo subagentes: quien los creo
  retired_at       BIGINT                          -- subagentes retirados: ya no reciben trabajo
);

INSERT INTO agents_new (id, name, title, department, manager_id, system_prompt, created_at, kind, technology, sources, web_search)
  SELECT id, name, title, department, manager_id, system_prompt, created_at, kind, technology, sources, web_search FROM agents;

DROP TABLE agents;
ALTER TABLE agents_new RENAME TO agents;
CREATE INDEX idx_agents_manager ON agents (manager_id);
CREATE INDEX idx_agents_created_by ON agents (created_by);

ALTER TABLE projects ADD COLUMN budget_usd_month REAL;

-- Cada ejecucion registra que modelo/esfuerzo se eligio y por que, y lo que costo.
ALTER TABLE runs ADD COLUMN model TEXT;                        -- nivel elegido: haiku | sonnet | opus (o el modelo fijo del agente)
ALTER TABLE runs ADD COLUMN effort TEXT;
ALTER TABLE runs ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN route_reason TEXT;
ALTER TABLE runs ADD COLUMN complexity INTEGER;                 -- puntuacion de complejidad usada por el enrutador
ALTER TABLE runs ADD COLUMN outcome TEXT;                      -- 'good' | 'bad' | NULL (aun sin veredicto humano)
ALTER TABLE runs ADD COLUMN skills TEXT NOT NULL DEFAULT '[]'; -- habilidades usadas en la ejecucion
CREATE INDEX idx_runs_started ON runs (started_at);

-- Habilidades por agente: declaradas por una persona o aprendidas de los resultados.
CREATE TABLE agent_skills (
  agent_id   TEXT    NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  skill      TEXT    NOT NULL,
  level      REAL    NOT NULL DEFAULT 0.5 CHECK (level >= 0 AND level <= 1),
  uses       INTEGER NOT NULL DEFAULT 0,
  successes  INTEGER NOT NULL DEFAULT 0,
  failures   INTEGER NOT NULL DEFAULT 0,
  source     TEXT    NOT NULL DEFAULT 'declared' CHECK (source IN ('declared', 'learned')),
  updated_at BIGINT  NOT NULL,
  PRIMARY KEY (agent_id, skill)
);

-- Memoria: nodos de un grafo. scope 'project' queda aislada en su proyecto; 'global' la ven todos.
CREATE TABLE memory_nodes (
  id           TEXT    NOT NULL PRIMARY KEY,
  kind         TEXT    NOT NULL CHECK (kind IN ('hecho', 'leccion', 'procedimiento', 'decision', 'entidad')),
  title        TEXT    NOT NULL,
  body         TEXT    NOT NULL DEFAULT '',
  scope        TEXT    NOT NULL CHECK (scope IN ('global', 'project')),
  project_id   TEXT    REFERENCES projects (id) ON DELETE CASCADE,
  author       TEXT    NOT NULL,                    -- id de agente, 'humano' o 'sistema'
  confidence   REAL    NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
  pinned       INTEGER NOT NULL DEFAULT 0,          -- 1 = no decae ni se archiva sola
  uses         INTEGER NOT NULL DEFAULT 0,
  status       TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  tags         TEXT    NOT NULL DEFAULT '[]',
  created_at   BIGINT  NOT NULL,
  updated_at   BIGINT  NOT NULL,
  last_used_at BIGINT,
  CHECK ((scope = 'global' AND project_id IS NULL) OR (scope = 'project' AND project_id IS NOT NULL))
);

CREATE INDEX idx_memory_scope ON memory_nodes (scope, project_id, status);

CREATE TABLE memory_edges (
  id         TEXT   NOT NULL PRIMARY KEY,
  from_id    TEXT   NOT NULL REFERENCES memory_nodes (id) ON DELETE CASCADE,
  to_id      TEXT   NOT NULL REFERENCES memory_nodes (id) ON DELETE CASCADE,
  relation   TEXT   NOT NULL,
  weight     REAL   NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  UNIQUE (from_id, to_id, relation)
);

CREATE INDEX idx_edges_to ON memory_edges (to_id);

-- Que recuerdos se inyectaron en cada ejecucion (para reforzarlos o debilitarlos segun el resultado).
CREATE TABLE run_memories (
  run_id    TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL REFERENCES memory_nodes (id) ON DELETE CASCADE,
  PRIMARY KEY (run_id, memory_id)
);

-- Mensajes entre agentes. 'consulta' crea un ticket para el destinatario; 'aviso' solo informa.
CREATE TABLE messages (
  id                TEXT    NOT NULL PRIMARY KEY,
  ticket_id         TEXT    NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  consulta_ticket_id TEXT   REFERENCES tickets (id) ON DELETE SET NULL,
  from_agent        TEXT    NOT NULL REFERENCES agents (id),
  to_agent          TEXT    NOT NULL REFERENCES agents (id),
  kind              TEXT    NOT NULL CHECK (kind IN ('consulta', 'aviso')),
  body              TEXT    NOT NULL,
  answer            TEXT,
  wait              INTEGER NOT NULL DEFAULT 0,   -- 1 = el remitente espera la respuesta
  status            TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'failed', 'delivered')),
  created_at        BIGINT  NOT NULL,
  answered_at       BIGINT
);

CREATE INDEX idx_messages_ticket ON messages (ticket_id);
CREATE INDEX idx_messages_to ON messages (to_agent, status);

-- Registro de auditoria: quien hizo que y cuando (personas, agentes y sistema).
CREATE TABLE events (
  id          TEXT   NOT NULL PRIMARY KEY,
  at          BIGINT NOT NULL,
  actor       TEXT   NOT NULL,                    -- 'user:<nombre>' | 'agent:<id>' | 'system'
  type        TEXT   NOT NULL,
  entity_type TEXT,
  entity_id   TEXT,
  project_id  TEXT,
  detail      TEXT   NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_events_at ON events (at);
CREATE INDEX idx_events_project ON events (project_id, at);
