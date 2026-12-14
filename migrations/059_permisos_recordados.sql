-- Permisos recordados: lo que la persona decide dejar dicho para que un agente no tenga que volver a preguntar.
-- Una regla permite («allow») o prohíbe («deny») una acción concreta de un agente, con el ámbito más estrecho posible:
-- NULL en agent_id / project_id / connector_id / tool / target significa «cualquiera». Nunca se borra: se revoca (queda en el historial).
CREATE TABLE permission_rules (
  id           TEXT   NOT NULL PRIMARY KEY,
  effect       TEXT   NOT NULL CHECK (effect IN ('allow', 'deny')),
  kind         TEXT   NOT NULL CHECK (kind IN ('tool', 'plan', 'vm', 'secret')),  -- tool: cambios en un conector o en el navegador
  agent_id     TEXT,                  -- NULL = cualquier agente
  project_id   TEXT,                  -- NULL = todos los proyectos
  connector_id TEXT,                  -- kind tool: el conector (o 'navegador'); NULL = cualquiera
  tool         TEXT,                  -- kind tool: la herramienta; NULL = todas las acciones ordinarias (las críticas nunca entran)
  target       TEXT,                  -- kind vm: la plantilla; kind secret: la credencial; NULL = cualquiera
  expires_at   BIGINT,                -- NULL = para siempre
  work_id      TEXT,                  -- si está, la regla acaba con ese proyecto de trabajo (archivado o con todo hecho)
  note         TEXT   NOT NULL DEFAULT '',
  created_by   TEXT   NOT NULL,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  uses         INTEGER NOT NULL DEFAULT 0,
  last_used_at BIGINT,
  revoked_at   BIGINT,
  revoked_by   TEXT,
  source_ref   TEXT                   -- la petición que la originó («change:<id>», «plan:<id>»…)
);
CREATE INDEX idx_permission_rules_live ON permission_rules (kind, effect, revoked_at);

-- Una misma propuesta repetida no abre otra tarjeta: se cuenta cuántas veces se ha pedido.
ALTER TABLE connector_actions ADD COLUMN repeats INTEGER NOT NULL DEFAULT 0;
