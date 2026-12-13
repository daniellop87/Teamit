-- Proyectos de trabajo (src/work.js): cuando el IT Manager monta un equipo desde el chat y reparte tareas, todo lo que sale
-- de ese encargo cuelga de un «proyecto de trabajo» dentro del proyecto de Teamit (que es el espacio: autonomía, auditoría,
-- miembros). Así la pantalla Proyecto enseña el encargo entero: estado, quién hace qué, lo que piensan y lo que encuentran.
--
--   work_projects: el encargo (nombre, cliente, objetivo, de qué conversación sale y quién lo pidió).
--   tickets.work_id: las tareas de primer nivel lo llevan; las consultas, delegaciones y subagentes lo heredan al terminar
--     cada ejecución (adoptChildren).
--   work_notes: reflexiones y hallazgos sacados de lo que entregan los agentes (resumen, hallazgos, decisiones, riesgos,
--     preguntas abiertas y pendientes) y el acuse breve de un agente cuando la persona le reconoce o ajusta algo. Nunca el
--     razonamiento interno del modelo: solo lo que el agente escribe como resultado.
--   agent_feedback: «Dar las gracias», «Esto me gusta, sigue así» y «Ajustar», por agente. Lo activo entra en sus próximas
--     ejecuciones (bloque «agentes.reconocimientos» de Cerebro). Se edita y se borra desde su ficha.

CREATE TABLE work_projects (
  id              TEXT    NOT NULL PRIMARY KEY,
  project_id      TEXT    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  client          TEXT    NOT NULL DEFAULT '',
  goal            TEXT    NOT NULL DEFAULT '',
  origin          TEXT    NOT NULL DEFAULT 'chat' CHECK (origin IN ('chat', 'manual', 'backfill')),
  conversation_id TEXT,
  action_id       TEXT,
  lead_agent_id   TEXT,
  created_by      TEXT    NOT NULL DEFAULT '',
  archived_at     BIGINT,
  created_at      BIGINT  NOT NULL,
  updated_at      BIGINT  NOT NULL
);
CREATE INDEX idx_work_projects_project ON work_projects (project_id, updated_at);
CREATE INDEX idx_work_projects_conv ON work_projects (conversation_id);

ALTER TABLE tickets ADD COLUMN work_id TEXT REFERENCES work_projects (id) ON DELETE SET NULL;
CREATE INDEX idx_tickets_work ON tickets (work_id);

CREATE TABLE work_notes (
  id          TEXT    NOT NULL PRIMARY KEY,
  work_id     TEXT    NOT NULL REFERENCES work_projects (id) ON DELETE CASCADE,
  ticket_id   TEXT,
  run_id      TEXT,
  agent_id    TEXT,
  kind        TEXT    NOT NULL CHECK (kind IN ('resumen', 'hallazgo', 'decision', 'riesgo', 'pregunta', 'pendiente', 'aprendizaje', 'acuse')),
  title       TEXT    NOT NULL DEFAULT '',
  body        TEXT    NOT NULL DEFAULT '',
  level       TEXT    NOT NULL DEFAULT '' CHECK (level IN ('', 'alto', 'medio', 'bajo')),
  key         TEXT    NOT NULL,
  created_at  BIGINT  NOT NULL,
  UNIQUE (work_id, key)
);
CREATE INDEX idx_work_notes_work ON work_notes (work_id, created_at);

CREATE TABLE agent_feedback (
  id            TEXT    NOT NULL PRIMARY KEY,
  agent_id      TEXT    NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  user_id       TEXT    REFERENCES users (id) ON DELETE SET NULL,
  username      TEXT    NOT NULL DEFAULT '',
  kind          TEXT    NOT NULL CHECK (kind IN ('gracias', 'sigue_asi', 'ajuste')),
  note          TEXT    NOT NULL DEFAULT '',
  target_kind   TEXT    NOT NULL DEFAULT 'agent' CHECK (target_kind IN ('agent', 'ticket', 'note', 'deliverable')),
  target_id     TEXT    NOT NULL DEFAULT '',
  target_title  TEXT    NOT NULL DEFAULT '',
  work_id       TEXT    REFERENCES work_projects (id) ON DELETE SET NULL,
  run_id        TEXT,
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  created_at    BIGINT  NOT NULL,
  updated_at    BIGINT  NOT NULL
);
CREATE INDEX idx_agent_feedback_agent ON agent_feedback (agent_id, status, created_at);
CREATE INDEX idx_agent_feedback_work ON agent_feedback (work_id);
