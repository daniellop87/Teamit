-- Cola de ejecuciones en segundo plano. Sobrevive a reinicios: los trabajos 'queued' se retoman al arrancar
-- y los que estaban 'running' se marcan como fallidos (la ejecucion quedo interrumpida).

CREATE TABLE jobs (
  id          TEXT    NOT NULL PRIMARY KEY,
  ticket_id   TEXT    NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  status      TEXT    NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  priority    INTEGER NOT NULL DEFAULT 2,       -- 0 urgente, 1 alta, 2 media, 3 baja: sale primero el menor
  enqueued_by TEXT    NOT NULL,                 -- 'user:<nombre>' | 'system'
  enqueued_at BIGINT  NOT NULL,
  started_at  BIGINT,
  finished_at BIGINT,
  run_id      TEXT,
  error       TEXT
);

CREATE INDEX idx_jobs_status ON jobs (status, priority, enqueued_at);
CREATE INDEX idx_jobs_ticket ON jobs (ticket_id, status);
