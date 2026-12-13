-- teamit:no-fk
-- Panel del proyecto de trabajo (src/work_cockpit.js, work_connectors.js, work_chat.js, work_links.js):
--   work_projects.connectors     los conectores que usan los agentes de este proyecto (JSON con sus ids). NULL = los que ya
--                                tenga permitidos cada agente. Solo ESTRECHA: nunca da a un agente lo que no tenía.
--   work_projects.links_synced_at última vez que se leyeron las ejecuciones para sacar los enlaces (herramienta de migración, Gestión, CMDB, Docs).
--   work_notes                   se reconstruye con tipos nuevos y estos campos:
--       kind  faltante (lo que no han encontrado), por_decidir (decisión con opciones), aporte (lo que aporta la persona),
--             enlace (un proyecto o diseño de otro sistema, con su enlace si es real);
--       importance 0-100 (para ordenar lo importante), status open|resolved, meta (JSON: opciones, enlace…),
--       resolved_by / resolved_at / resolution (cómo se contestó o decidió).
--   work_messages                la conversación del proyecto: la persona y los agentes, con menciones y respuestas al hilo.
-- SQLite no deja cambiar un CHECK: se reconstruye work_notes (nadie la referencia).

ALTER TABLE work_projects ADD COLUMN connectors TEXT;
ALTER TABLE work_projects ADD COLUMN links_synced_at BIGINT;

CREATE TABLE work_notes_new (
  id           TEXT    NOT NULL PRIMARY KEY,
  work_id      TEXT    NOT NULL REFERENCES work_projects (id) ON DELETE CASCADE,
  ticket_id    TEXT,
  run_id       TEXT,
  agent_id     TEXT,
  kind         TEXT    NOT NULL CHECK (kind IN ('resumen', 'hallazgo', 'decision', 'riesgo', 'pregunta', 'pendiente', 'aprendizaje', 'acuse', 'coordinacion',
                                                 'faltante', 'por_decidir', 'aporte', 'enlace')),
  title        TEXT    NOT NULL DEFAULT '',
  body         TEXT    NOT NULL DEFAULT '',
  level        TEXT    NOT NULL DEFAULT '' CHECK (level IN ('', 'alto', 'medio', 'bajo')),
  key          TEXT    NOT NULL,
  created_at   BIGINT  NOT NULL,
  importance   INTEGER NOT NULL DEFAULT 0,
  status       TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  meta         TEXT    NOT NULL DEFAULT '{}',
  resolved_by  TEXT    NOT NULL DEFAULT '',
  resolved_at  BIGINT,
  resolution   TEXT    NOT NULL DEFAULT '{}',
  UNIQUE (work_id, key)
);
INSERT INTO work_notes_new (id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at)
  SELECT id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at FROM work_notes;
DROP TABLE work_notes;
ALTER TABLE work_notes_new RENAME TO work_notes;
CREATE INDEX idx_work_notes_work ON work_notes (work_id, created_at);
CREATE INDEX idx_work_notes_open ON work_notes (work_id, status, kind);

CREATE TABLE work_messages (
  id          TEXT    NOT NULL PRIMARY KEY,
  work_id     TEXT    NOT NULL REFERENCES work_projects (id) ON DELETE CASCADE,
  author_kind TEXT    NOT NULL CHECK (author_kind IN ('user', 'agent', 'system')),
  author      TEXT    NOT NULL DEFAULT '',
  body        TEXT    NOT NULL DEFAULT '',
  mentions    TEXT    NOT NULL DEFAULT '[]',
  reply_to    TEXT,
  thread_id   TEXT,
  cites       TEXT    NOT NULL DEFAULT '[]',
  status      TEXT    NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'working', 'error')),
  meta        TEXT    NOT NULL DEFAULT '{}',
  created_at  BIGINT  NOT NULL
);
CREATE INDEX idx_work_messages_work ON work_messages (work_id, created_at);
