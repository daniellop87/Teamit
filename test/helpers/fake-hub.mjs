// Hub de diseño de mentira (stdio MCP) para probar a Teamit sin el de verdad: las mismas herramientas (<canal>_<acción>
// y las globales) y respuestas de ejemplo. Nunca toca nada: cada llamada devuelve un texto fijo.
//   FAKE_HUB=noannot   sin anotaciones (como un conector que no dice si escribe)
//   FAKE_HUB=down      estado_canales dice que «redes» no responde
import { createInterface } from 'node:readline';

const mode = new Set((process.env.FAKE_HUB ?? '').split(',').filter(Boolean));
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const CHANNELS = ['infra', 'correo', 'intune', 'backup', 'cloud', 'ficheros', 'redes', 'mapas', 'tenants', 'grupos'];
const READ = ['listar_proyectos', 'leer_proyecto', 'resumen_diseno', 'huecos', 'enums', 'info_cliente'];
const WRITE = ['nueva_version', 'enlace_info_cliente', 'asignar_cliente', 'eliminar_items', 'set_plan', 'set_riesgos'];
const tool = (name, ro, destructive = false) => ({
  name, description: `${name} (hub de diseño de prueba)`, inputSchema: { type: 'object', properties: { proyecto: { type: 'string' } } },
  ...(mode.has('noannot') ? {} : { annotations: { readOnlyHint: ro, destructiveHint: destructive } }),
});
const TOOLS = [
  tool('estado_canales', true), tool('listar_clientes', true), tool('vincular_cliente', false), tool('proponer_vinculos', false), tool('cargar_organizaciones_gestion', false),
  ...CHANNELS.flatMap((c) => [...READ.map((a) => tool(`${c}_${a}`, true)), ...WRITE.map((a) => tool(`${c}_${a}`, false, a === 'eliminar_items'))]),
  tool('redes_crear_proyecto', false), tool('mapas_crear_proyecto', false), tool('tenants_crear_proyecto', false), tool('grupos_crear_proyecto', false),
  tool('redes_generar_diagrama', false), tool('redes_exportar_drawio', false), tool('grupos_generar_script', false), tool('grupos_simular_reglas', true),
];
const PROJECTS = { redes: [{ id: 'r1', nombre: 'Oficina Bilbao' }, { id: 'r2', nombre: 'Sede Madrid' }], correo: [{ id: 'c1', nombre: 'Google a M365' }] };

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') return out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-hub', version: '1.0' } } });
  if (msg.id === undefined) return;
  if (msg.method === 'tools/list') return out({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
  if (msg.method === 'tools/call') {
    const { name } = msg.params;
    const text = (t) => out({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t) }] } });
    if (name === 'estado_canales') return text({ canales: CHANNELS.map((c) => ({ canal: c, ok: !(mode.has('down') && c === 'redes'), ...(mode.has('down') && c === 'redes' ? { detalle: 'sin conexión' } : {}) })) });
    if (name.endsWith('_listar_proyectos')) return text(PROJECTS[name.split('_')[0]] ?? []);
    if (!TOOLS.some((t) => t.name === name)) return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `herramienta desconocida: ${name}` } });
    return text({ ok: true, herramienta: name });
  }
  out({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'método desconocido' } });
});
