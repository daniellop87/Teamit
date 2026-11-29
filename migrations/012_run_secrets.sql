-- Que credenciales (nombre y version, nunca valores) uso cada ejecucion.
ALTER TABLE runs ADD COLUMN secrets TEXT NOT NULL DEFAULT '[]';
