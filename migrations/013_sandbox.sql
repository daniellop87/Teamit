-- Aislamiento de las ejecuciones: como se ejecuto cada una y a que destinos de red intento conectarse; y los destinos que permite cada proyecto.
ALTER TABLE runs ADD COLUMN sandbox TEXT;                              -- 'none' | 'docker' | 'podman' (null: ejecucion sin agente real)
ALTER TABLE runs ADD COLUMN egress TEXT NOT NULL DEFAULT '{}';        -- { allowed: [{host, conns, bytes_up, bytes_down}], denied: [{host, attempts}], total_bytes }
ALTER TABLE projects ADD COLUMN egress_allow TEXT NOT NULL DEFAULT '[]'; -- destinos de red extra que el proyecto autoriza a sus agentes (host, host:puerto, *.dominio)
