-- Aprobacion humana antes de actuar. Un proyecto con allow_actions=1 deja que sus agentes ACTUEN, pero solo tras
-- aprobar un plan concreto: toda ejecucion empieza en modo 'plan' (solo lectura) y su resultado genera una aprobacion
-- pendiente; al aprobarla, una segunda ejecucion recibe el plan aprobado y los permisos de actuacion (una sola vez).

ALTER TABLE projects ADD COLUMN allow_actions INTEGER NOT NULL DEFAULT 0;

ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'plan';   -- 'plan' (solo lectura) | 'act' (con aprobacion)
ALTER TABLE runs ADD COLUMN approval_id TEXT;                    -- aprobacion con la que se actuo

CREATE TABLE approvals (
  id              TEXT   NOT NULL PRIMARY KEY,
  ticket_id       TEXT   NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
  project_id      TEXT   NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  agent_id        TEXT   NOT NULL,                 -- agente que propone
  plan_run_id     TEXT   NOT NULL,                 -- ejecucion (en modo plan) que produjo el plan
  plan_text       TEXT   NOT NULL,                 -- plan exacto que se aprueba (no cambia despues)
  plan_hash       TEXT   NOT NULL,
  ticket_hash     TEXT   NOT NULL,                 -- titulo+descripcion al proponer: si cambian, la aprobacion deja de valer
  status          TEXT   NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'rejected', 'consumed', 'revoked', 'expired', 'cancelled')),
  decided_by      TEXT,                            -- 'user:<nombre>'
  decided_at      BIGINT,
  note            TEXT,                            -- nota al aprobar o motivo al rechazar/revocar
  expires_at      BIGINT,                          -- solo aprobadas
  consumed_run_id TEXT,
  consumed_at     BIGINT,
  created_at      BIGINT NOT NULL
);

CREATE INDEX idx_approvals_ticket ON approvals (ticket_id, status);
CREATE INDEX idx_approvals_project ON approvals (project_id, status);
