-- Fechas limite y SLA: due_at la fija una persona o el SLA por prioridad; sla_breached_at marca cuando se vencio (una sola vez).
ALTER TABLE tickets ADD COLUMN due_at BIGINT;
ALTER TABLE tickets ADD COLUMN sla_breached_at BIGINT;
CREATE INDEX idx_tickets_due ON tickets (due_at);
