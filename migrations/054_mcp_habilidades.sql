-- Códigos de los MCP que sirve Teamit por grupos de herramientas («Teamit · Habilidades», src/habilidades_mcp.js).
-- Como los de Cerebro: solo se guarda la huella del código, lo crea un administrador y deja de valer si deja de serlo.
-- El código en claro solo existe en el fichero que lee el puente de Claude Desktop (data/mcp/<grupo>.token), nunca aquí.
CREATE TABLE mcp_group_tokens (
  id           TEXT   NOT NULL PRIMARY KEY,
  grupo        TEXT   NOT NULL,
  token_hash   TEXT   NOT NULL,
  created_by   TEXT   NOT NULL,
  created_at   BIGINT NOT NULL,
  last_used_at BIGINT,
  revoked_at   BIGINT
);
CREATE INDEX idx_mcp_group_tokens_grupo ON mcp_group_tokens (grupo, revoked_at);
