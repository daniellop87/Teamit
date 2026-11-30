-- Delegacion: un ticket puede tener un ticket padre (subtickets creados por un responsable).
ALTER TABLE tickets ADD COLUMN parent_id TEXT REFERENCES tickets (id);
CREATE INDEX idx_tickets_parent ON tickets (parent_id);
