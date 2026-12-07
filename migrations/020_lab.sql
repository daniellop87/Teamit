-- Laboratorio: hipotesis que una persona pide validar con una prueba real en una maquina virtual.
-- Cada una es un ticket normal (lo trabaja un agente) con el enunciado guardado aparte para poder listarlas con su conclusion.
CREATE TABLE hypotheses (
  id          TEXT    NOT NULL PRIMARY KEY,
  project_id  TEXT    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  ticket_id   TEXT    NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  statement   TEXT    NOT NULL,
  expected    TEXT    NOT NULL DEFAULT '',
  created_by  TEXT    NOT NULL,
  created_at  BIGINT  NOT NULL
);

CREATE INDEX idx_hypotheses_project ON hypotheses (project_id, created_at);
