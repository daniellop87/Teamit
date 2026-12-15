-- «Proyectos que entregan»: un proyecto de estudio y diseño pasa por etapas que impone el código y termina en el Diseñador de
-- Migración (el hub) y con un plan en Gestión que confirma la persona (src/work_pipeline.js):
--   1 Alcance · 2 Cliente en el hub · 3 Proyecto de diseño por miniapp · 4 Rellenar con datos reales · 5 Revisión ·
--   6 Plan en Gestión · 7 Hecho.
-- Las etapas 1 a 6 son pasos del flujo del proyecto (work_flow_steps), con su etapa y su miniaplicación; la 7 se calcula.

-- Etapa y miniaplicación de cada paso del flujo de entrega (NULL en los pasos de un flujo normal). tries: cuántas veces se ha
-- relanzado solo un paso que se cerró sin la evidencia que pide (tope: luego necesita a la persona).
ALTER TABLE work_flow_steps ADD COLUMN stage INTEGER;
ALTER TABLE work_flow_steps ADD COLUMN app TEXT;
ALTER TABLE work_flow_steps ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;

-- El flujo de entrega de un proyecto de trabajo: las miniaplicaciones elegidas en el alcance, el cliente y los proyectos del
-- hub que se van conociendo, y el estado del plan en Gestión.
--   status: en_curso | esperando (el plan espera la confirmación de la persona) | hecho
CREATE TABLE work_pipelines (
  work_id        TEXT    NOT NULL PRIMARY KEY REFERENCES work_projects (id) ON DELETE CASCADE,
  apps           TEXT    NOT NULL DEFAULT '[]',
  scope_by       TEXT,
  scope_at       BIGINT,
  scope_note     TEXT    NOT NULL DEFAULT '',
  hub_client     TEXT    NOT NULL DEFAULT '',
  hub_projects   TEXT    NOT NULL DEFAULT '{}',
  gaps           TEXT    NOT NULL DEFAULT '{}',
  status         TEXT    NOT NULL DEFAULT 'en_curso' CHECK (status IN ('en_curso', 'esperando', 'hecho')),
  started_by     TEXT    NOT NULL DEFAULT '',
  relaunched_at  BIGINT,
  created_at     BIGINT  NOT NULL,
  updated_at     BIGINT  NOT NULL
);

-- El plan en Gestión: UNA propuesta con todos los cambios (proyecto, fases y tareas). Nada se escribe en Gestión hasta que la
-- persona lo confirma; entonces Teamit lo crea con el conector de Gestión, con su cuenta, en orden.
--   status: propuesto | aplicando | aplicado | fallido | descartado
CREATE TABLE work_gestion_plans (
  id           TEXT    NOT NULL PRIMARY KEY,
  work_id      TEXT    NOT NULL REFERENCES work_projects (id) ON DELETE CASCADE,
  ticket_id    TEXT,
  agent_id     TEXT,
  connector_id TEXT,
  plan         TEXT    NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'propuesto' CHECK (status IN ('propuesto', 'aplicando', 'aplicado', 'fallido', 'descartado')),
  result       TEXT    NOT NULL DEFAULT '[]',
  error        TEXT    NOT NULL DEFAULT '',
  decided_by   TEXT,
  decided_at   BIGINT,
  created_at   BIGINT  NOT NULL
);
CREATE INDEX idx_work_gestion_plans_work ON work_gestion_plans (work_id, created_at);
