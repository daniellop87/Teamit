-- Avisos que se entienden de un vistazo: además del detalle, cada aviso trae un resumen corto
-- {who: quién lo pide o de dónde viene, ask: qué te piden, action: qué propone hacer el equipo}.
ALTER TABLE watch_items ADD COLUMN brief TEXT NOT NULL DEFAULT '{}';
