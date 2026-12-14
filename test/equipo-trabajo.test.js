// Lo que falló en el proyecto de Agora (estudio de migración de equipos a Entra ID) y cómo se evita: el hub de diseño se
// cortaba al importarlo y dejaba de reconocerse, sus escrituras no se podían recordar, los agentes pedían acceso en vez de
// usar la CMDB, el progreso contaba estados de tickets y no entregables. Todo con conectores y runtime de mentira.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { McpClient } from '../src/mcp/client.js';
import { findDesignHub, isHubDesignWrite, isHubReadTool, looksLikeDesignHub, allowHubReads } from '../src/design_hub.js';
import { classifyTool, createRule, toolForClassify } from '../src/permissions.js';
import { addNative, CMDB_TOOLS, HUB_TOOLS } from './helpers/native-connectors.mjs';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
export function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  return db;
}

/* ---------------------------------------------------------------- catálogo del hub entero */

test('el catálogo de un conector no se corta en 200 herramientas (el hub tiene más de 400)', async () => {
  const c = new McpClient({ command: 'no-se-arranca' });
  const all = Array.from({ length: 450 }, (_, i) => ({ name: `t${i}` }));
  c.request = async (method, params) => {
    assert.equal(method, 'tools/list');
    const from = params.cursor ? Number(params.cursor) : 0;
    return { tools: all.slice(from, from + 100), nextCursor: from + 100 < all.length ? String(from + 100) : undefined };
  };
  const tools = await c.listTools();
  assert.equal(tools.length, 450);
});

test('el hub se reconoce aunque falte estado_canales; los análisis «Solo lectura» son consultas', () => {
  assert.equal(looksLikeDesignHub(['listar_clientes', 'intune_listar_proyectos', 'correo_resumen_diseno', 'infra_huecos', 'intune_set_plan']), true);
  assert.equal(looksLikeDesignHub(['intune_listar_proyectos', 'correo_resumen_diseno']), false, 'dos canales sin estado_canales no bastan');
  const db = freshDb();
  const hub = addNative(db, 'Diseñador de Migración IT — toda la aplicación', HUB_TOOLS);
  const found = findDesignHub(db);
  assert.equal(found?.id, hub.id);
  assert.equal(found.usable, true);
  assert.ok(isHubReadTool('intune_analizar_migracion_entra', '[Diseño de Intune] Solo lectura. Análisis'));
  assert.ok(!isHubReadTool('intune_analizar_migracion_entra', 'Escribe el análisis'));
  assert.deepEqual(found.reads_pending.sort(), ['intune_analizar_migracion_entra', 'intune_enums', 'intune_huecos', 'intune_info_cliente', 'intune_resumen_diseno']);
  const r = allowHubReads(db, { actor: 'user:root' });
  assert.equal(r.changed.length, 5);
  assert.equal(db.prepare("SELECT policy FROM mcp_tools WHERE connector_id = ? AND name = 'intune_set_plan'").get(hub.id).policy, 'approve', 'las escrituras siguen con aprobación');
});

/* ---------------------------------------------------------------- escrituras del hub: no críticas, se pueden recordar */

test('las escrituras de diseño del hub no son críticas y se pueden recordar «siempre»; borrar sí es crítico', () => {
  const db = freshDb();
  const hub = addNative(db, 'Diseñador de Migración IT', HUB_TOOLS);
  for (const name of ['intune_importar_inventario_ad', 'intune_set_migracion_entra', 'intune_crear_proyecto', 'vincular_cliente']) {
    assert.ok(isHubDesignWrite(name), name);
    assert.deepEqual(classifyTool(toolForClassify(db, hub.id, name)), [], `${name} no es crítica`);
  }
  assert.ok(classifyTool(toolForClassify(db, hub.id, 'intune_eliminar_items')).includes('destructive'));
  // Fuera del hub, «importar» sigue siendo un cambio masivo.
  const other = addNative(db, 'Otro', [{ name: 'intune_importar_inventario_ad', policy: 'approve', read_only: 0 }]);
  assert.ok(classifyTool(toolForClassify(db, other.id, 'intune_importar_inventario_ad')).includes('mass'));
  const rule = createRule(db, { effect: 'allow', kind: 'tool', connector_id: hub.id, tool: 'intune_importar_inventario_ad', expiry: 'forever' }, { actor: 'user:root', access: { admin: true } });
  assert.ok(rule.id);
  assert.throws(() => createRule(db, { effect: 'allow', kind: 'tool', connector_id: hub.id, tool: 'intune_eliminar_items', expiry: 'forever' }, { actor: 'user:root', access: { admin: true } }), /no se puede recordar/);
});

test('la API genérica de la CMDB: leer (GET) no es crítico; escribir sí', () => {
  const db = freshDb();
  const cmdb = addNative(db, 'Bandit CMDB', CMDB_TOOLS);
  const t = toolForClassify(db, cmdb.id, 'cmdb_api_request');
  assert.deepEqual(classifyTool(t, { method: 'GET', path: '/api/v1/customers/x/m365/licenses' }), []);
  assert.deepEqual(classifyTool(t, { path: '/api/v1/customers/x/intune/devices' }), []);
  assert.deepEqual(classifyTool(t, { method: 'POST', path: '/api/v1/cis' }), ['machine']);
});
