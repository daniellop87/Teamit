-- Maquinas virtuales de los agentes en Proxmox: politica por proyecto, inventario propio y registro de cada comando ejecutado dentro.
-- Los agentes NO tienen el token de Proxmox: Teamit hace de intermediario y aplica la politica.

ALTER TABLE projects ADD COLUMN vm_policy TEXT NOT NULL DEFAULT '{}';   -- ver src/vm-policy.js

CREATE TABLE vms (
  id             TEXT    NOT NULL PRIMARY KEY,
  project_id     TEXT    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  ticket_id      TEXT,
  run_id         TEXT,
  agent_id       TEXT,
  connection     TEXT    NOT NULL,           -- nombre de la credencial 'proxmox' del vault
  node           TEXT,
  vmid           INTEGER,                    -- id en Proxmox (se reserva antes de clonar)
  name           TEXT    NOT NULL,
  template_vmid  INTEGER NOT NULL,
  template_name  TEXT    NOT NULL,
  os             TEXT    NOT NULL CHECK (os IN ('linux', 'windows')),
  cores          INTEGER NOT NULL,
  memory_mb      INTEGER NOT NULL,
  status         TEXT    NOT NULL CHECK (status IN ('pending_approval', 'creating', 'running', 'stopped', 'destroying', 'destroyed', 'failed', 'rejected')),
  ip             TEXT,
  purpose        TEXT    NOT NULL DEFAULT '',
  request        TEXT    NOT NULL DEFAULT '{}',   -- lo que se pidio (ttl...), para crearla despues si hace falta aprobacion
  created_at     BIGINT  NOT NULL,
  ready_at       BIGINT,
  expires_at     BIGINT,
  destroyed_at   BIGINT,
  destroy_reason TEXT,
  last_error     TEXT,
  decided_by     TEXT,
  decided_at     BIGINT
);

CREATE INDEX idx_vms_project ON vms (project_id, status);
CREATE UNIQUE INDEX idx_vms_vmid ON vms (connection, vmid) WHERE vmid IS NOT NULL AND status NOT IN ('destroyed', 'failed', 'rejected');

-- Todo lo que un agente ejecuta o transfiere en una maquina queda aqui (con las credenciales tapadas).
CREATE TABLE vm_commands (
  id           TEXT    NOT NULL PRIMARY KEY,
  vm_id        TEXT    NOT NULL REFERENCES vms (id) ON DELETE CASCADE,
  run_id       TEXT,
  agent_id     TEXT,
  at           BIGINT  NOT NULL,
  kind         TEXT    NOT NULL CHECK (kind IN ('exec', 'file_write', 'file_read')),
  command      TEXT    NOT NULL,
  exit_code    INTEGER,
  stdout_bytes INTEGER NOT NULL DEFAULT 0,
  stderr_bytes INTEGER NOT NULL DEFAULT 0,
  duration_ms  INTEGER,
  output_head  TEXT    NOT NULL DEFAULT '',
  error        TEXT
);

CREATE INDEX idx_vmcmd_vm ON vm_commands (vm_id, at);
