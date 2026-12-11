-- teamit:no-fk
-- Avisos vivos: los avisos pendientes se vuelven a comprobar solos (src/watch_recheck.js).
--   checked_at / check_state (ok | changed | gone | error) / check_note / check_changes (JSON [{field, from, to}]):
--     la última comprobación contra su origen (la incidencia de Gestión, el correo, el mensaje de Teams).
--   check_snapshot: lo que se leyó la última vez (estado, técnico, progreso, fecha), para saber qué cambió.
--   eval_at / eval_count: la última vez que la IA revaluó si el aviso sigue teniendo sentido.
--   refreshed_at: cuándo se actualizó lo que dice el aviso (datos o texto): la pantalla lo marca como «Actualizado».
--   resolved_reason / resolved_by (recheck | ia) / resolved_at: los que se retiraron solos (status 'resolved').
-- El estado nuevo 'resolved' obliga a reconstruir la tabla (restricción CHECK). Nada más cambia.

CREATE TABLE watch_items_new (
  id              TEXT    NOT NULL PRIMARY KEY,
  watch_id        TEXT    NOT NULL REFERENCES watches (id) ON DELETE CASCADE,
  run_id          TEXT    REFERENCES watch_runs (id) ON DELETE SET NULL,
  source_key      TEXT    NOT NULL,
  severity        TEXT    NOT NULL DEFAULT 'normal' CHECK (severity IN ('info', 'normal', 'urgent')),
  title           TEXT    NOT NULL,
  summary         TEXT    NOT NULL DEFAULT '',
  research        TEXT    NOT NULL DEFAULT '',
  proposal        TEXT    NOT NULL DEFAULT '',
  tickets         TEXT    NOT NULL DEFAULT '[]',
  status          TEXT    NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'accepted', 'dismissed', 'resolved')),
  result          TEXT    NOT NULL DEFAULT '{}',
  created_at      BIGINT  NOT NULL,
  decided_at      BIGINT,
  decided_by      TEXT,
  brief           TEXT    NOT NULL DEFAULT '{}',
  snoozed_until   INTEGER,
  reminded_at     INTEGER,
  snooze_count    INTEGER NOT NULL DEFAULT 0,
  checked_at      BIGINT,
  check_state     TEXT    CHECK (check_state IS NULL OR check_state IN ('ok', 'changed', 'gone', 'error')),
  check_note      TEXT    NOT NULL DEFAULT '',
  check_changes   TEXT    NOT NULL DEFAULT '[]',
  check_snapshot  TEXT    NOT NULL DEFAULT '{}',
  eval_at         BIGINT,
  eval_count      INTEGER NOT NULL DEFAULT 0,
  refreshed_at    BIGINT,
  resolved_reason TEXT    NOT NULL DEFAULT '',
  resolved_by     TEXT    CHECK (resolved_by IS NULL OR resolved_by IN ('recheck', 'ia')),
  resolved_at     BIGINT,
  UNIQUE (watch_id, source_key)
);
INSERT INTO watch_items_new (id, watch_id, run_id, source_key, severity, title, summary, research, proposal, tickets, status, result, created_at,
  decided_at, decided_by, brief, snoozed_until, reminded_at, snooze_count)
SELECT id, watch_id, run_id, source_key, severity, title, summary, research, proposal, tickets, status, result, created_at,
  decided_at, decided_by, brief, snoozed_until, reminded_at, snooze_count FROM watch_items;
DROP TABLE watch_items;
ALTER TABLE watch_items_new RENAME TO watch_items;
CREATE INDEX idx_watch_items_status ON watch_items (status, created_at);
CREATE INDEX idx_watch_items_snooze ON watch_items (snoozed_until) WHERE snoozed_until IS NOT NULL;
CREATE INDEX idx_watch_items_checked ON watch_items (status, checked_at);

-- Por persona: cuándo se comprobaron sus avisos por última vez y lo gastado hoy en revaluarlos con IA (topes diarios).
CREATE TABLE watch_recheck_state (
  username     TEXT    NOT NULL PRIMARY KEY,
  last_run_at  BIGINT,
  last_reads   INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT    NOT NULL DEFAULT '',
  ai_day       TEXT    NOT NULL DEFAULT '',
  ai_items     INTEGER NOT NULL DEFAULT 0,
  ai_usd       REAL    NOT NULL DEFAULT 0,
  read_day     TEXT    NOT NULL DEFAULT '',
  day_reads    INTEGER NOT NULL DEFAULT 0
);
