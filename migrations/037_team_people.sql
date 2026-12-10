-- Equipo humano: las personas reales del equipo de IT (técnicos, responsables...), para que los agentes sepan quién es quién
-- y puedan sugerir a quién dar cada incidencia, proyecto o tarea. Las notas son sensibles: solo las ven los administradores
-- y el contexto de los agentes (y solo si la persona tiene «Visible para los agentes»).
CREATE TABLE team_people (
  id             TEXT    NOT NULL PRIMARY KEY,
  name           TEXT    NOT NULL,
  role           TEXT    NOT NULL DEFAULT '',
  email          TEXT    NOT NULL DEFAULT '',
  user_id        TEXT    REFERENCES users (id) ON DELETE SET NULL,   -- su cuenta de Teamit, si tiene
  gestion_id     TEXT    NOT NULL DEFAULT '',                        -- su id de técnico en Gestión (assignee_id)
  gestion_name   TEXT    NOT NULL DEFAULT '',                        -- su nombre exacto en Gestión (filtro «asignado»)
  level          TEXT    NOT NULL DEFAULT '',                        -- N1 | N2 | N3 | junior | mid | senior | lead
  skills         TEXT    NOT NULL DEFAULT '[]',                      -- [{ name, level: basico|intermedio|avanzado|experto, source: manual|gestion }]
  certifications TEXT    NOT NULL DEFAULT '[]',
  clients        TEXT    NOT NULL DEFAULT '[]',
  languages      TEXT    NOT NULL DEFAULT '[]',
  availability   TEXT    NOT NULL DEFAULT '{}',                      -- { days: [1..7], from: 'HH:MM', to: 'HH:MM', absences: [{ from, to, reason }] }
  notes          TEXT    NOT NULL DEFAULT '',
  agent_visible  INTEGER NOT NULL DEFAULT 1,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     BIGINT  NOT NULL,
  updated_at     BIGINT  NOT NULL
);
CREATE INDEX idx_team_people_gestion ON team_people (gestion_id);

-- «Lo que dice Gestión» de cada persona: categorías y clientes que más ha resuelto, nivel típico y carga abierta. Se guarda
-- para no consultar Gestión en cada pantalla ni en cada prompt; se refresca a petición.
CREATE TABLE team_people_insights (
  person_id    TEXT    NOT NULL PRIMARY KEY REFERENCES team_people (id) ON DELETE CASCADE,
  months       INTEGER NOT NULL DEFAULT 6,
  data         TEXT    NOT NULL DEFAULT '{}',
  error        TEXT    NOT NULL DEFAULT '',
  refreshed_at BIGINT  NOT NULL
);

-- Asignaciones propuestas: Teamit nunca asigna en Gestión sin el «sí» de una persona. Al aprobarla se llama a
-- editar_ticket / editar_proyecto / editar_tarea de Gestión (nunca a otro conector) con assignee_id.
CREATE TABLE team_assignments (
  id           TEXT    NOT NULL PRIMARY KEY,
  kind         TEXT    NOT NULL CHECK (kind IN ('ticket', 'project', 'task')),
  ref          TEXT    NOT NULL,
  title        TEXT    NOT NULL DEFAULT '',
  person_id    TEXT    REFERENCES team_people (id) ON DELETE SET NULL,
  person_name  TEXT    NOT NULL DEFAULT '',
  gestion_id   TEXT    NOT NULL,
  reason       TEXT    NOT NULL DEFAULT '',
  score        REAL,
  status       TEXT    NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'running', 'applied', 'failed', 'dismissed')),
  connector_id TEXT,
  tool         TEXT    NOT NULL DEFAULT '',
  arguments    TEXT    NOT NULL DEFAULT '{}',
  result       TEXT    NOT NULL DEFAULT '',
  error        TEXT    NOT NULL DEFAULT '',
  created_by   TEXT    NOT NULL DEFAULT '',
  created_at   BIGINT  NOT NULL,
  decided_by   TEXT,
  decided_at   BIGINT
);
CREATE INDEX idx_team_assignments_status ON team_assignments (status, created_at);
