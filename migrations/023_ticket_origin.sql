-- De dónde viene cada tarea del tablero (Outlook, Gestión, Teams…) y el enlace para abrir ese origen.
ALTER TABLE tickets ADD COLUMN origin TEXT NOT NULL DEFAULT '';
ALTER TABLE tickets ADD COLUMN origin_link TEXT NOT NULL DEFAULT '';
