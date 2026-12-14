-- Flujo de trabajo del proyecto, conversaciones privadas con un agente y evidencia de lo hecho.
--   work_flows           el flujo de un proyecto de trabajo (uno por proyecto): de qué plantilla sale y quién lo tocó.
--   work_flow_steps      sus pasos: nombre, objetivo, responsable (agente o persona), fuentes y herramientas, entregable,
--                        criterio de hecho (las evidencias que lo dan por hecho), dependencias, orden, estado y el ticket
--                        que lo trabaja. status: pendiente | en_curso | revision | hecho | bloqueado.
--                        verified_at: cuándo se comprobó contra la evidencia de las ejecuciones (NULL = sin comprobar).
--   work_flow_proposals  cambios al flujo que propone el equipo (arquitecto, IT Manager, un agente): la persona los acepta
--                        o los rechaza. changes: JSON con las operaciones (añadir, partir, responsable, fuente, quitar).
--   work_messages        private_user / private_agent: una conversación privada de una persona con un agente dentro del
--                        proyecto. NULL en los dos = la conversación del equipo.
--   tickets              evidence_override: quién dio por hecha una tarea sin evidencia y por qué (JSON); NULL = no se forzó.

CREATE TABLE work_flows (
  id          TEXT   NOT NULL PRIMARY KEY,
  work_id     TEXT   NOT NULL UNIQUE REFERENCES work_projects (id) ON DELETE CASCADE,
  template_id TEXT,
  name        TEXT   NOT NULL DEFAULT '',
  created_by  TEXT   NOT NULL DEFAULT '',
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  updated_by  TEXT   NOT NULL DEFAULT '',
  confirmed_at BIGINT,
  launched_at BIGINT
);

CREATE TABLE work_flow_steps (
  id          TEXT    NOT NULL PRIMARY KEY,
  flow_id     TEXT    NOT NULL REFERENCES work_flows (id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  name        TEXT    NOT NULL,
  goal        TEXT    NOT NULL DEFAULT '',
  owner       TEXT    NOT NULL DEFAULT '',
  sources     TEXT    NOT NULL DEFAULT '[]',
  output      TEXT    NOT NULL DEFAULT '',
  criteria    TEXT    NOT NULL DEFAULT '[]',
  depends_on  TEXT    NOT NULL DEFAULT '[]',
  status      TEXT    NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'en_curso', 'revision', 'hecho', 'bloqueado')),
  ticket_id   TEXT,
  verified_at BIGINT,
  evidence    TEXT    NOT NULL DEFAULT '[]',
  created_at  BIGINT  NOT NULL,
  updated_at  BIGINT  NOT NULL
);
CREATE INDEX idx_work_flow_steps_flow ON work_flow_steps (flow_id, position);
CREATE INDEX idx_work_flow_steps_ticket ON work_flow_steps (ticket_id);

CREATE TABLE work_flow_proposals (
  id          TEXT   NOT NULL PRIMARY KEY,
  flow_id     TEXT   NOT NULL REFERENCES work_flows (id) ON DELETE CASCADE,
  agent_id    TEXT,
  ticket_id   TEXT,
  summary     TEXT   NOT NULL DEFAULT '',
  changes     TEXT   NOT NULL DEFAULT '[]',
  status      TEXT   NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  key         TEXT   NOT NULL,
  created_at  BIGINT NOT NULL,
  decided_by  TEXT   NOT NULL DEFAULT '',
  decided_at  BIGINT,
  UNIQUE (flow_id, key)
);
CREATE INDEX idx_work_flow_proposals_flow ON work_flow_proposals (flow_id, status);

ALTER TABLE work_messages ADD COLUMN private_user TEXT;
ALTER TABLE work_messages ADD COLUMN private_agent TEXT;
CREATE INDEX idx_work_messages_private ON work_messages (work_id, private_user, private_agent, created_at);

ALTER TABLE tickets ADD COLUMN evidence_override TEXT;
