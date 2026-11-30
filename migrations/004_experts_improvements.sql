-- teamit:no-fk
-- Expertos por tecnologia y canal de solicitudes de mejora para herramientas (conectores).
-- Se reconstruye agents porque cambia el CHECK de department (SQLite no puede alterarlo).

CREATE TABLE agents_new (
  id            TEXT    NOT NULL PRIMARY KEY,
  name          TEXT    NOT NULL,
  title         TEXT    NOT NULL,
  department    TEXT    NOT NULL CHECK (department IN ('direccion', 'infraestructura', 'seguridad_soporte', 'expertos')),
  manager_id    TEXT    REFERENCES agents (id),
  system_prompt TEXT    NOT NULL,
  created_at    BIGINT  NOT NULL,
  kind          TEXT    NOT NULL DEFAULT 'core' CHECK (kind IN ('core', 'expert')),
  technology    TEXT,                          -- solo expertos: tecnologia que dominan
  sources       TEXT    NOT NULL DEFAULT '[]', -- JSON: [{name, url}] fuentes oficiales a consultar
  web_search    INTEGER NOT NULL DEFAULT 0     -- 1 = ademas puede buscar en la web
);

INSERT INTO agents_new (id, name, title, department, manager_id, system_prompt, created_at)
  SELECT id, name, title, department, manager_id, system_prompt, created_at FROM agents;

DROP TABLE agents;
ALTER TABLE agents_new RENAME TO agents;
CREATE INDEX idx_agents_manager ON agents (manager_id);

-- Solicitudes de mejora sobre una herramienta (conector). Las crean los expertos o las personas;
-- el responsable de la herramienta las consume por API o por webhook (config.improvements_webhook).
CREATE TABLE improvement_requests (
  id             TEXT    NOT NULL PRIMARY KEY,
  connector_id   TEXT    NOT NULL REFERENCES connectors (id) ON DELETE CASCADE,
  project_id     TEXT    REFERENCES projects (id),
  ticket_id      TEXT    REFERENCES tickets (id) ON DELETE SET NULL,
  author         TEXT    NOT NULL,             -- id de agente o 'humano'
  title          TEXT    NOT NULL,
  description    TEXT    NOT NULL DEFAULT '',
  rationale      TEXT    NOT NULL DEFAULT '',  -- por que: buena practica o referencia oficial
  sources        TEXT    NOT NULL DEFAULT '[]',
  priority       TEXT    NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  status         TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected', 'done')),
  delivered_at   BIGINT,
  delivery_error TEXT,
  created_at     BIGINT  NOT NULL,
  updated_at     BIGINT  NOT NULL
);

CREATE INDEX idx_improvements_connector ON improvement_requests (connector_id, status);
CREATE INDEX idx_improvements_project ON improvement_requests (project_id);
