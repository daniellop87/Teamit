// Gestión de mentira (stdio MCP) para probar el plan en Gestión sin tocar la de verdad: crear_proyecto, crear_fase,
// crear_tarea y asignar_tarea_a_fase devuelven ids nuevos; las lecturas, datos fijos. Cada llamada se apunta en el fichero
// FAKE_GESTION_LOG (una línea JSON por llamada) para que la prueba compruebe qué se hizo y en qué orden.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const LOG = process.env.FAKE_GESTION_LOG ?? '';
const obj = (properties, required = []) => ({ type: 'object', properties, required });
const tool = (name, ro, schema = obj({})) => ({ name, description: `${name} (Gestión de prueba)`, inputSchema: schema, annotations: { readOnlyHint: ro, destructiveHint: false } });
const TOOLS = [
  tool('empezar_aqui', true), tool('listar_organizaciones', true), tool('listar_asignables', true), tool('listar_proyectos', true),
  tool('crear_proyecto', false, obj({ subject: { type: 'string' }, organization: { type: 'string' }, start_date: { type: 'string' }, end_date: { type: 'string' }, description: { type: 'string' } }, ['subject', 'organization', 'start_date'])),
  tool('crear_fase', false, obj({ project_id: { type: 'integer' }, name: { type: 'string' } }, ['project_id', 'name'])),
  tool('crear_tarea', false, obj({ project_id: { type: 'integer' }, subject: { type: 'string' }, description: { type: 'string' }, assignee_id: { type: 'integer' }, estimated_hours: { type: 'number' } }, ['project_id', 'subject'])),
  tool('asignar_tarea_a_fase', false, obj({ task_id: { type: 'integer' }, section_id: { type: 'integer' } }, ['task_id', 'section_id'])),
  tool('editar_ticket', false, obj({ ticket_id: { type: 'integer' }, status: { type: 'string' } }, ['ticket_id'])),
];
let next = 900;

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') return out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-gestion', version: '1.0' } } });
  if (msg.id === undefined) return;
  if (msg.method === 'tools/list') return out({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
  if (msg.method === 'tools/call') {
    const { name, arguments: args = {} } = msg.params;
    if (LOG) appendFileSync(LOG, `${JSON.stringify({ tool: name, args })}\n`);
    const text = (t) => out({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(t) }] } });
    if (name === 'crear_proyecto') return text({ ok: true, project_id: ++next });
    if (name === 'crear_fase') return text({ ok: true, section_id: ++next });
    if (name === 'crear_tarea') return text({ ok: true, task_id: ++next });
    if (name === 'listar_organizaciones') return text([{ id: 12, name: 'Agora' }]);
    if (name === 'listar_asignables') return text([{ id: 7, name: 'Técnico de prueba' }]);
    return text({ ok: true });
  }
  out({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'método desconocido' } });
});
