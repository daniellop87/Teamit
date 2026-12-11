-- «Cerebro»: versiones de los textos que Teamit manda al modelo, de las instrucciones de los agentes y de las habilidades.
-- prompt_id: el id del registro (src/prompts.js), «agent.<id>.instructions» o «skill.<id>». Solo una versión activa por
-- prompt_id; sin ninguna activa, se usa el texto de fábrica.
CREATE TABLE prompt_versions (
  id         TEXT    NOT NULL PRIMARY KEY,
  prompt_id  TEXT    NOT NULL,
  text       TEXT    NOT NULL,
  note       TEXT    NOT NULL DEFAULT '',
  author     TEXT    NOT NULL,
  created_at BIGINT  NOT NULL,
  active     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX prompt_versions_prompt ON prompt_versions (prompt_id, created_at);
CREATE INDEX prompt_versions_active ON prompt_versions (prompt_id, active);

-- Habilidades: documentos con nombre (cuándo usarla y el cuerpo en Markdown) que se asignan a los agentes.
CREATE TABLE skill_docs (
  id          TEXT   NOT NULL PRIMARY KEY,
  title       TEXT   NOT NULL,
  when_to_use TEXT   NOT NULL DEFAULT '',
  body        TEXT   NOT NULL,
  created_by  TEXT   NOT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);

CREATE TABLE agent_skill_docs (
  agent_id    TEXT   NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  skill_id    TEXT   NOT NULL REFERENCES skill_docs (id) ON DELETE CASCADE,
  attached_by TEXT   NOT NULL,
  attached_at BIGINT NOT NULL,
  PRIMARY KEY (agent_id, skill_id)
);

-- Código para el servidor MCP «Cerebro» (Claude Code / Claude Desktop). Solo se guarda su huella; el código se enseña una
-- vez al generarlo. Uno activo como mucho (los anteriores quedan revocados).
CREATE TABLE cerebro_tokens (
  id           TEXT   NOT NULL PRIMARY KEY,
  token_hash   TEXT   NOT NULL,
  created_by   TEXT   NOT NULL,
  created_at   BIGINT NOT NULL,
  last_used_at BIGINT,
  revoked_at   BIGINT
);
