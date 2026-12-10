-- Quién decidió cómo se usa cada herramienta de un conector MCP.
--   decided = 0: nadie la ha clasificado todavía (la dejó así Teamit al descubrirla o al importarla).
--   decided = 1: la clasificó una persona, o Teamit la apagó para que se vuelva a revisar.
-- Al activar un conector, las herramientas sin decidir que siguen en «No usar» pasan a lo recomendado (consultas: las usa el
-- equipo; el resto: cambio, con aprobación). Las decididas no se tocan nunca de forma automática.
ALTER TABLE mcp_tools ADD COLUMN decided INTEGER NOT NULL DEFAULT 0;

-- Lo que ya se usa (consulta o cambio) lo decidió alguien: se respeta.
UPDATE mcp_tools SET decided = 1 WHERE policy <> 'off';

-- «No usar» puesto a mano en esa herramienta concreta…
UPDATE mcp_tools SET decided = 1
WHERE policy = 'off' AND EXISTS (
  SELECT 1 FROM events e
  WHERE e.type = 'mcp_policy' AND e.entity_id = mcp_tools.connector_id AND e.detail LIKE '%"tool":"' || mcp_tools.name || '"%'
);

-- …o «Ninguna» para todas las herramientas del conector.
UPDATE mcp_tools SET decided = 1
WHERE policy = 'off' AND EXISTS (
  SELECT 1 FROM events e
  WHERE e.type = 'mcp_policy_bulk' AND e.entity_id = mcp_tools.connector_id AND e.detail LIKE '%"preset":"off"%'
);
