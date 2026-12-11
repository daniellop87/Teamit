-- «Solo lo mío»: solo interrumpe lo que es de la persona; lo de otros empleados queda en segundo plano (src/avisos_scope.js).
--   watches.kind: 'mine' (vigilancias «Mis …»: lo suyo) o 'team' (las del equipo). NULL: se deduce del nombre.
--   watches.interrupts: el interruptor «Esta vigilancia me interrumpe». NULL: lo de serie (encendido en las «Mis …»,
--     apagado en las del equipo).
--   watch_items.scope: 'mine' | 'team', con su motivo en scope_why. NULL: aún sin clasificar (se clasifica al arrancar
--     y al leerlo, con la misma regla).
ALTER TABLE watches ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('mine', 'team'));
ALTER TABLE watches ADD COLUMN interrupts INTEGER CHECK (interrupts IS NULL OR interrupts IN (0, 1));
ALTER TABLE watch_items ADD COLUMN scope TEXT CHECK (scope IS NULL OR scope IN ('mine', 'team'));
ALTER TABLE watch_items ADD COLUMN scope_why TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_watch_items_scope ON watch_items (scope, status);

-- Por persona: qué le interrumpe (mine | approval | all), a qué hora llega el resumen del equipo, la última vez que la
-- tarjeta flotante subió (como mucho una cada 20 minutos) y las ofertas ya hechas («¿Que deje de interrumpirte?»).
CREATE TABLE aviso_settings (
  user_id         TEXT    NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  level           TEXT    NOT NULL DEFAULT 'mine' CHECK (level IN ('mine', 'approval', 'all')),
  digest_time     TEXT    NOT NULL DEFAULT '08:30',
  last_popup_at   BIGINT,
  hand_started_at BIGINT,
  offers          TEXT    NOT NULL DEFAULT '{}',
  updated_at      BIGINT  NOT NULL
);

-- Lo que ya subió en la tarjeta flotante (no vuelve a subir mientras siga pendiente).
CREATE TABLE aviso_hand (
  user_id    TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  item_key   TEXT    NOT NULL,
  popped_at  BIGINT  NOT NULL,
  PRIMARY KEY (user_id, item_key)
);

-- «Resumen del equipo»: uno al día como mucho, solo los días laborables con algo nuevo.
CREATE TABLE team_digests (
  id          TEXT    NOT NULL PRIMARY KEY,
  user_id     TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day         TEXT    NOT NULL,
  since_at    BIGINT,
  lines       TEXT    NOT NULL DEFAULT '[]',
  people      TEXT    NOT NULL DEFAULT '[]',
  status      TEXT    NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'seen')),
  created_at  BIGINT  NOT NULL,
  seen_at     BIGINT,
  UNIQUE (user_id, day)
);
CREATE INDEX idx_team_digests_user ON team_digests (user_id, created_at);
