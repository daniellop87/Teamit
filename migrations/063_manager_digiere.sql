-- «El Manager digiere»: el IT Manager deja de pasar cada aviso a la persona como una pregunta. Clasifica cada uno
-- (src/manager_triage.js), piensa qué haría y lo dice: «Voy a hacer: …», con el porqué. En «Modo aprendizaje» (de serie) no
-- ejecuta nada: todo llega como propuesta en el «Parte del día», la persona dice «Hazlo», «Hazlo siempre así», «Así no» o
-- «Ignorar», y cada respuesta enseña una regla («Cómo actúo yo»). Una regla solo pasa a «lo hace y me informa» cuando la
-- persona dice que sí. Solo interrumpe lo crítico, con un tope diario.

-- Cómo se trató cada aviso (NULL: de antes de esto; se trata con el repaso «Revisar y limpiar»).
--   triage: act (lo resolvió el Manager) | delegate (encargado a un agente) | batch (cambio en Gestión, en la propuesta del día)
--           | inform (solo una línea del parte) | decide (una decisión de verdad de la persona)
--   triage_info: { situation, owner, critical, reason, by: regla|modo|politica, rule_id, agent, say («Voy a hacer: …»),
--                  why (el porqué en una línea), seen (los datos que miró), plan: { key, type, label, text, tool, ref } }
--   triage_interrupt: 1 si se le dejó interrumpir (cuenta en el tope diario).
--   digested_at: cuándo se dio por visto en el parte (lo resuelto y lo informado se cierran entonces).
ALTER TABLE watch_items ADD COLUMN triage TEXT CHECK (triage IS NULL OR triage IN ('act', 'delegate', 'batch', 'inform', 'decide'));
ALTER TABLE watch_items ADD COLUMN triage_info TEXT NOT NULL DEFAULT '{}';
ALTER TABLE watch_items ADD COLUMN triage_interrupt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE watch_items ADD COLUMN triaged_at BIGINT;
ALTER TABLE watch_items ADD COLUMN digested_at BIGINT;
CREATE INDEX idx_watch_items_triage ON watch_items (triage, status);

-- «Qué vigilo»: el modo de cada vigilancia. act: actúa y me informa | summary: solo resumen | ask: pregúntame | off: apagado.
-- NULL: el de serie (las vigilancias del equipo, solo resumen; las «Mis …», actúa y me informa).
ALTER TABLE watches ADD COLUMN mode TEXT CHECK (mode IS NULL OR mode IN ('act', 'summary', 'ask', 'off'));
-- «Modo aprendizaje» de esta vigilancia: NULL = el general de la persona; 0 = puede actuar; 1 = solo propone.
ALTER TABLE watches ADD COLUMN training INTEGER CHECK (training IS NULL OR training IN (0, 1));

-- Y por cliente dentro de una vigilancia (p. ej. «Proyectos y tareas» de AGORA: pregúntame).
CREATE TABLE watch_client_modes (
  watch_id    TEXT    NOT NULL REFERENCES watches (id) ON DELETE CASCADE,
  client_key  TEXT    NOT NULL,
  client      TEXT    NOT NULL,
  mode        TEXT    NOT NULL CHECK (mode IN ('act', 'summary', 'ask', 'off')),
  updated_at  BIGINT  NOT NULL,
  PRIMARY KEY (watch_id, client_key)
);

-- Por persona: el tope de interrupciones al día, las horas del parte y el «Modo calma».
CREATE TABLE manager_settings (
  user_id         TEXT    NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  max_interrupts  INTEGER NOT NULL DEFAULT 5,
  briefing_times  TEXT    NOT NULL DEFAULT '["09:00"]',
  calm            INTEGER NOT NULL DEFAULT 0,
  training        INTEGER NOT NULL DEFAULT 1,
  calm_since      BIGINT,
  updated_at      BIGINT  NOT NULL
);

-- «Cómo actúo yo»: lo que la persona enseña. Una regla por situación, cliente y de quién es (una corrección que la contradice
-- actualiza la misma regla, no crea otra).
--   situation: el tipo de situación (manager_triage.SITUATIONS); client_key: el cliente ('' = todos); owner: mine | other | ''.
--   action: act | delegate | batch | inform | decide; agent: a qué agente, si se encarga.
--   explanation: cómo lo haría la persona, con sus palabras (va a los prompts del Manager y de los agentes); example: el aviso
--   que la originó.
--   confidence: cuántas veces se confirmó (sube con «Hazlo», «Bien hecho»; vuelve a 1 con «Así no»).
--   state: propose (me lo propone) | offered (ya se le preguntó «¿Lo hago solo a partir de ahora?») | auto (lo hace y me
--          informa: solo con el «sí» de la persona) | revoked. Nunca se borra.
CREATE TABLE manager_rules (
  id                 TEXT    NOT NULL PRIMARY KEY,
  user_id            TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  situation          TEXT    NOT NULL,
  client_key         TEXT    NOT NULL DEFAULT '',
  client             TEXT    NOT NULL DEFAULT '',
  owner              TEXT    NOT NULL DEFAULT '',
  action             TEXT    NOT NULL CHECK (action IN ('act', 'delegate', 'batch', 'inform', 'decide')),
  agent              TEXT,
  explanation        TEXT    NOT NULL DEFAULT '',
  example            TEXT    NOT NULL DEFAULT '',
  confidence         INTEGER NOT NULL DEFAULT 1,
  state              TEXT    NOT NULL DEFAULT 'propose' CHECK (state IN ('propose', 'offered', 'auto', 'revoked')),
  uses               INTEGER NOT NULL DEFAULT 0,
  last_used_at       BIGINT,
  last_correction    TEXT    NOT NULL DEFAULT '',
  last_correction_at BIGINT,
  created_at         BIGINT  NOT NULL,
  updated_at         BIGINT  NOT NULL,
  UNIQUE (user_id, situation, client_key, owner)
);
CREATE INDEX idx_manager_rules_user ON manager_rules (user_id, state);

-- «Lo que ha hecho el Manager»: cada cosa que hizo solo (o propuso), para auditarla de un vistazo y deshacerla si se puede.
--   kind: handled | delegated | informed | gestion | ignored | corrected | rule | undone
--   good: 1 si la persona dijo «Bien hecho».
CREATE TABLE manager_log (
  id          TEXT    NOT NULL PRIMARY KEY,
  user_id     TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  item_id     TEXT,
  kind        TEXT    NOT NULL,
  title       TEXT    NOT NULL,
  detail      TEXT    NOT NULL DEFAULT '',
  client      TEXT    NOT NULL DEFAULT '',
  watch_id    TEXT,
  rule_id     TEXT,
  ticket_ids  TEXT    NOT NULL DEFAULT '[]',
  undo        INTEGER NOT NULL DEFAULT 0,
  good        INTEGER NOT NULL DEFAULT 0,
  undone_at   BIGINT,
  created_at  BIGINT  NOT NULL
);
CREATE INDEX idx_manager_log_user ON manager_log (user_id, created_at);

-- El «Parte del día»: uno por hora elegida (09:00 y, si se quiere, 15:00). Lo que cuenta se calcula al enseñarlo.
CREATE TABLE manager_briefings (
  id          TEXT    NOT NULL PRIMARY KEY,
  user_id     TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day         TEXT    NOT NULL,
  slot        TEXT    NOT NULL,
  since_at    BIGINT,
  created_at  BIGINT  NOT NULL,
  seen_at     BIGINT,
  UNIQUE (user_id, day, slot)
);
