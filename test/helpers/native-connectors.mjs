// Conectores de mentira para las pruebas: se registran como conectores «de la cuenta de Claude Code» (nativos), así no hace
// falta arrancar ningún proceso y Teamit los da por revisados. Nunca se llama a nada real.
import { randomUUID } from 'node:crypto';

/** Registra un conector nativo con sus herramientas: tools = [{ name, policy='allow', description='', read_only=1 }] o nombres. */
export function addNative(db, name, tools, { server = name.replace(/[^A-Za-z0-9]+/g, '_'), enabled = 1 } = {}) {
  const id = randomUUID();
  const now = Date.now();
  db.prepare("INSERT INTO connectors (id, name, type, scope, project_id, config, enabled, created_at) VALUES (?, ?, 'mcp', 'shared', NULL, ?, ?, ?)")
    .run(id, name, JSON.stringify({ mcp: { native: true, server, slug: server.toLowerCase(), description: 'Conector de pruebas' } }), enabled, now);
  const ins = db.prepare('INSERT INTO mcp_tools (connector_id, name, description, read_only, destructive, input_schema, policy, discovered_at, decided) VALUES (?, ?, ?, ?, 0, \'{}\', ?, ?, 1)');
  for (const t of tools) {
    const x = typeof t === 'string' ? { name: t } : t;
    ins.run(id, x.name, x.description ?? '', x.read_only ?? 1, x.policy ?? 'allow', now);
  }
  return { id, name, server };
}

export const CMDB_TOOLS = ['list_customers', 'customer_overview', 'search_cis', 'get_ci', 'servers', 'server_roles', 'cloud_services', 'software_devices', 'ci_software', 'applications', 'documentation', 'infrastructure_graph', 'cmdb_api_endpoints',
  { name: 'cmdb_api_request', policy: 'approve', read_only: 0 }];

/** El hub de diseño con el canal intune completo (lecturas como consulta; escrituras y análisis con aprobación, como en la instalación real). */
export const HUB_TOOLS = [
  'listar_clientes', 'intune_listar_proyectos', 'intune_leer_proyecto', 'correo_listar_proyectos', 'correo_resumen_diseno', 'infra_listar_proyectos', 'infra_huecos',
  ...['intune_huecos', 'intune_resumen_diseno', 'intune_enums', 'intune_info_cliente'].map((name) => ({ name, policy: 'approve', read_only: 0 })),
  { name: 'intune_analizar_migracion_entra', policy: 'approve', read_only: 0, description: '[Diseño de Intune] Solo lectura. Análisis de la migración a Entra ID.' },
  ...['intune_crear_proyecto', 'intune_importar_inventario_ad', 'intune_set_migracion_entra', 'intune_set_equipos_requisitos', 'intune_set_riesgos', 'intune_set_plan', 'intune_nueva_version', 'intune_asignar_cliente', 'vincular_cliente', 'intune_eliminar_items']
    .map((name) => ({ name, policy: 'approve', read_only: 0 })),
];
