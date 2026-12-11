-- Vistas (src/vista*.js): pantallas que compone la IA con piezas del catálogo (JSON validado, nunca HTML).
--   vista_artifacts: «Mis artefactos», lo que cada persona guarda (documentos, informes, listas, resúmenes, comparativas).
--                    Son de quien los guarda: nadie más los ve (ni los administradores desde la API).
--   vista_messages:  la vista que el IT Manager dibujó en un mensaje del chat (su bloque ```vista, ya validado).
--   vista_cache:     lo último que compuso el compositor para una misma situación (huella de intención + contexto), para
--                    no volver a pagar lo mismo.
--   vista_compose_log: cada composición, con su coste y de dónde salió (modelo, caché o la de reserva sin modelo).
CREATE TABLE vista_artifacts (
  id          TEXT    NOT NULL PRIMARY KEY,
  user_id     TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind        TEXT    NOT NULL CHECK (kind IN ('document', 'report', 'checklist', 'onepager', 'comparison')),
  title       TEXT    NOT NULL,
  spec        TEXT    NOT NULL,
  pinned      INTEGER NOT NULL DEFAULT 0,
  source      TEXT    NOT NULL DEFAULT '',
  created_at  BIGINT  NOT NULL,
  updated_at  BIGINT  NOT NULL
);
CREATE INDEX idx_vista_artifacts_user ON vista_artifacts (user_id, pinned, updated_at);

CREATE TABLE vista_messages (
  message_id      TEXT   NOT NULL PRIMARY KEY,
  conversation_id TEXT   NOT NULL,
  spec            TEXT   NOT NULL,
  created_at      BIGINT NOT NULL
);
CREATE INDEX idx_vista_messages_conv ON vista_messages (conversation_id);

CREATE TABLE vista_cache (
  user_id     TEXT   NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  hash        TEXT   NOT NULL,
  spec        TEXT   NOT NULL,
  source      TEXT   NOT NULL,
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (user_id, hash)
);

CREATE TABLE vista_compose_log (
  id            TEXT    NOT NULL PRIMARY KEY,
  user_id       TEXT    NOT NULL,
  intent        TEXT    NOT NULL DEFAULT '',
  source        TEXT    NOT NULL CHECK (source IN ('modelo', 'cache', 'reserva')),
  model         TEXT    NOT NULL DEFAULT '',
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL    NOT NULL DEFAULT 0,
  issues        INTEGER NOT NULL DEFAULT 0,
  created_at    BIGINT  NOT NULL
);
CREATE INDEX idx_vista_compose_log_user ON vista_compose_log (user_id, created_at);
