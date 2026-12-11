-- teamit:no-fk
-- Avisos con acciones dinámicas: lo que la persona elige en cada aviso (dar el toque, pedir el cierre, recordármelo,
-- descartar…) se apunta como señal para aprender, con el tipo de aviso y el cliente. Un ámbito nuevo en user_signals
-- («avisos»): la restricción CHECK obliga a reconstruir la tabla. Nada más cambia.

CREATE TABLE user_signals_new (
  id           TEXT    NOT NULL PRIMARY KEY,
  user_id      TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  domain       TEXT    NOT NULL CHECK (domain IN ('recordatorios', 'imputacion', 'asignacion', 'chat', 'avisos')),
  kind         TEXT    NOT NULL,
  rule         TEXT    NOT NULL DEFAULT '',
  scope        TEXT    NOT NULL DEFAULT '',
  scope_label  TEXT    NOT NULL DEFAULT '',
  subject      TEXT    NOT NULL DEFAULT '',
  ref          TEXT    NOT NULL DEFAULT '',
  data         TEXT    NOT NULL DEFAULT '{}',
  created_at   BIGINT  NOT NULL
);
INSERT INTO user_signals_new (id, user_id, domain, kind, rule, scope, scope_label, subject, ref, data, created_at)
SELECT id, user_id, domain, kind, rule, scope, scope_label, subject, ref, data, created_at FROM user_signals;
DROP TABLE user_signals;
ALTER TABLE user_signals_new RENAME TO user_signals;
CREATE INDEX idx_user_signals_user ON user_signals (user_id, domain, created_at);
CREATE INDEX idx_user_signals_at ON user_signals (created_at);
