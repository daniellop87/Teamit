-- Avisos pospuestos: desaparecen de lo pendiente hasta snoozed_until y entonces vuelven como recordatorio.
ALTER TABLE watch_items ADD COLUMN snoozed_until INTEGER;
ALTER TABLE watch_items ADD COLUMN reminded_at INTEGER;
ALTER TABLE watch_items ADD COLUMN snooze_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_watch_items_snooze ON watch_items (snoozed_until) WHERE snoozed_until IS NOT NULL;
