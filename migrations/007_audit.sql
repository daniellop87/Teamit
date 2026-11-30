-- teamit:no-fk
-- Auditoria obligatoria de cada proyecto: estado de auditoria, origen del proyecto, auditorias, hallazgos e inventario.
-- Se reconstruye agents para admitir el departamento 'auditoria'.

CREATE TABLE agents_new (
  id               TEXT    NOT NULL PRIMARY KEY,
  name             TEXT    NOT NULL,
  title            TEXT    NOT NULL,
  department       TEXT    NOT NULL CHECK (department IN ('direccion', 'infraestructura', 'seguridad_soporte', 'expertos', 'auditoria')),
  manager_id       TEXT    REFERENCES agents (id),
  system_prompt    TEXT    NOT NULL,
  created_at       BIGINT  NOT NULL,
  kind             TEXT    NOT NULL DEFAULT 'core' CHECK (kind IN ('core', 'expert', 'sub')),
  technology       TEXT,
  sources          TEXT    NOT NULL DEFAULT '[]',
  web_search       INTEGER NOT NULL DEFAULT 0,
  model_mode       TEXT    NOT NULL DEFAULT 'auto' CHECK (model_mode IN ('auto', 'fixed')),
  model            TEXT,
  effort           TEXT    CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
  budget_usd_month REAL,
  created_by       TEXT    REFERENCES agents (id),
  retired_at       BIGINT
);

INSERT INTO agents_new (id, name, title, department, manager_id, system_prompt, created_at, kind, technology, sources, web_search,
                        model_mode, model, effort, budget_usd_month, created_by, retired_at)
  SELECT id, name, title, department, manager_id, system_prompt, created_at, kind, technology, sources, web_search,
         model_mode, model, effort, budget_usd_month, created_by, retired_at FROM agents;

DROP TABLE agents;
ALTER TABLE agents_new RENAME TO agents;
CREATE INDEX idx_agents_manager ON agents (manager_id);
CREATE INDEX idx_agents_created_by ON agents (created_by);

-- Proyecto: de donde parte y si esta auditado. Los proyectos que ya existian quedan eximidos (con motivo);
-- los nuevos nacen 'pending' y no ejecutan trabajo normal hasta completar la auditoria inicial.
ALTER TABLE projects ADD COLUMN origin_type TEXT NOT NULL DEFAULT 'existing' CHECK (origin_type IN ('existing', 'new'));
ALTER TABLE projects ADD COLUMN origin_notes TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN audit_status TEXT NOT NULL DEFAULT 'pending' CHECK (audit_status IN ('pending', 'in_progress', 'completed', 'waived'));
ALTER TABLE projects ADD COLUMN audit_waived_reason TEXT;
ALTER TABLE projects ADD COLUMN audited_at BIGINT;
UPDATE projects SET audit_status = 'waived', audit_waived_reason = 'Proyecto anterior a la auditoria obligatoria';

-- Tickets de auditoria: 'audit_lead' (coordinador, consolida) y 'audit_area' (un auditor por area).
ALTER TABLE tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work', 'audit_area', 'audit_lead'));
ALTER TABLE tickets ADD COLUMN audit_id TEXT;
ALTER TABLE tickets ADD COLUMN audit_area TEXT;

CREATE TABLE project_audits (
  id             TEXT    NOT NULL PRIMARY KEY,
  project_id     TEXT    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  version        INTEGER NOT NULL,
  status         TEXT    NOT NULL CHECK (status IN ('in_progress', 'completed', 'cancelled')),
  origin_type    TEXT    NOT NULL,
  origin_notes   TEXT    NOT NULL DEFAULT '',
  lead_ticket_id TEXT    REFERENCES tickets (id) ON DELETE SET NULL,
  started_by     TEXT    NOT NULL,
  started_at     BIGINT  NOT NULL,
  completed_at   BIGINT,
  report         TEXT    NOT NULL DEFAULT '',   -- informe consolidado del coordinador (ultima version)
  UNIQUE (project_id, version)
);

-- 'finding' = hallazgo con evidencia; 'gap' = laguna: algo que no se pudo verificar (o un hallazgo sin evidencia).
CREATE TABLE audit_findings (
  id             TEXT    NOT NULL PRIMARY KEY,
  project_id     TEXT    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  audit_id       TEXT    REFERENCES project_audits (id) ON DELETE SET NULL,
  ticket_id      TEXT    REFERENCES tickets (id) ON DELETE SET NULL,
  area           TEXT    NOT NULL,
  kind           TEXT    NOT NULL CHECK (kind IN ('finding', 'gap')),
  title          TEXT    NOT NULL,
  severity       TEXT    NOT NULL CHECK (severity IN ('info', 'low', 'medium', 'high', 'critical')),
  evidence       TEXT    NOT NULL DEFAULT '',
  recommendation TEXT    NOT NULL DEFAULT '',
  status         TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'fixed', 'wont_fix')),
  author         TEXT    NOT NULL,
  created_at     BIGINT  NOT NULL,
  updated_at     BIGINT  NOT NULL
);

CREATE INDEX idx_findings_project ON audit_findings (project_id, status, severity);

-- Inventario de activos y elementos descubiertos (servidores, servicios, cuentas, dominios, licencias, repos...).
CREATE TABLE audit_inventory (
  id         TEXT   NOT NULL PRIMARY KEY,
  project_id TEXT   NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  audit_id   TEXT   REFERENCES project_audits (id) ON DELETE SET NULL,
  category   TEXT   NOT NULL,
  name       TEXT   NOT NULL,
  details    TEXT   NOT NULL DEFAULT '',
  author     TEXT   NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (project_id, category, name)
);
