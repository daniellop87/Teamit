-- Textos con tilde en los nombres y cargos de los agentes por defecto.
-- Solo se cambian si conservan el texto original: lo que hayas editado tú no se toca.

UPDATE agents SET name = 'Auditor de Documentación y origen' WHERE id = 'aud-docs' AND name = 'Auditor de Documentacion y origen';
UPDATE agents SET title = 'Auditor de documentación y origen' WHERE id = 'aud-docs' AND title = 'Auditor de documentacion y origen';
UPDATE agents SET title = 'Auditor de identidad y Microsoft 365' WHERE id = 'aud-id' AND title = 'Auditor de identidad y microsoft 365';
UPDATE agents SET name = 'Coordinador de Auditoría' WHERE id = 'aud-lead' AND name = 'Coordinador de Auditoria';
UPDATE agents SET title = 'Coordinador de auditoría' WHERE id = 'aud-lead' AND title = 'Coordinador de auditoria';
UPDATE agents SET name = 'Backups y Monitorización' WHERE id = 'backups-monitor' AND name = 'Backups y Monitorizacion';
UPDATE agents SET title = 'Responsable de copias y monitorización' WHERE id = 'backups-monitor' AND title = 'Responsable de copias y monitorizacion';
UPDATE agents SET name = 'Documentación Técnica' WHERE id = 'docs' AND name = 'Documentacion Tecnica';
UPDATE agents SET title = 'Responsable de documentación técnica' WHERE id = 'docs' AND title = 'Responsable de documentacion tecnica';
UPDATE agents SET title = 'Técnico de soporte nivel 1' WHERE id = 'soporte-n1' AND title = 'Tecnico de soporte nivel 1';
UPDATE agents SET title = 'Técnico de soporte nivel 2' WHERE id = 'soporte-n2' AND title = 'Tecnico de soporte nivel 2';
