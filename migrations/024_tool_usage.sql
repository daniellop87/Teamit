-- Lo que el equipo aprende usando cada herramienta: para qué sirvió, qué parámetros funcionaron y qué falló.
-- Cada fila tiene su nodo en la memoria (grafo) para que los agentes lo recuperen y la persona lo vea.
CREATE TABLE tool_usage (
  connector TEXT NOT NULL,
  tool TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  params TEXT NOT NULL DEFAULT '[]',
  tasks TEXT NOT NULL DEFAULT '[]',
  last_error TEXT NOT NULL DEFAULT '',
  memory_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (connector, tool)
);
