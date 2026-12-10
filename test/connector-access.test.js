// Acceso del equipo a las integraciones: por defecto, todos los agentes (y el IT Manager) usan todas las integraciones
// activas del proyecto, con sus herramientas en lo recomendado; solo se acota lo que una persona decidió a mano.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate, MIGRATIONS_DIR } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { mockRuntime } from '../src/runner.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { nativeMcp } from '../src/mcp/native.js';
import {
  applyDefaults, credentialsNewer, fillDefaults, getMcp, grantAccess, publicMcp, recommendedPolicy, refreshStale, registerMcp,
  setAllToolPolicies, setMcpEnabled, setToolPolicy, specHash, syncNative, toolsOf, validateSpec,
} from '../src/mcp/registry.js';
import { ACCESS_ID, applyAction, buildChatPrompt, createConversation, parseActions } from '../src/chat.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const VAULT_MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const FAKE = join(import.meta.dirname, 'helpers', 'fake-mcp.mjs');
const PASS = 'contrasena-larga-1';
const tmps = [];
after(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  return db;
}
function freshVault() {
  const vdb = openDb(':memory:');
  migrate(vdb, VAULT_MIGRATIONS);
  return createVault({ db: vdb, key: parseKey(newKey()), env: {} });
}
const policies = (db, id) => Object.fromEntries(toolsOf(db, id).map((t) => [t.name, t.policy]));
const ADMIN = { admin: true, can: () => true, isManager: () => true };
const MEMBER = { admin: false, can: () => true, isManager: () => true };

/** Conector MCP «revisado» (con su huella) sin arrancarlo: las herramientas se dan de alta a mano. */
function pinnedConnector(db, name, tools, { needs = [] } = {}) {
  const c = registerMcp(db, { name, spec: { command: process.execPath, args: [FAKE], env: { FAKE_MCP: '' } }, needs });
  const cfg = JSON.parse(c.config);
  cfg.mcp.spec_hash = specHash(validateSpec(cfg.mcp));
  cfg.mcp.last_discovery = { at: 1000, ok: true, tools: tools.length, changed: [] };
  db.prepare('UPDATE connectors SET config = ? WHERE id = ?').run(JSON.stringify(cfg), c.id);
  for (const t of tools) {
    db.prepare("INSERT INTO mcp_tools (connector_id, name, description, read_only, destructive, input_schema, policy, discovered_at) VALUES (?, ?, '', ?, ?, '{}', 'off', 1)")
      .run(c.id, t.name, t.read_only ? 1 : 0, t.destructive ? 1 : 0);
  }
  return getMcp(db, c.id);
}

/* ---------- clasificación por defecto ---------- */

test('lo recomendado también entiende nombres en español; ante la duda, cambio', () => {
  const t = (name) => ({ name, read_only: false, destructive: false });
  for (const n of ['listar_proyectos', 'ver_ticket', 'buscar_tickets', 'tenants_leer_proyecto', 'estado_canales', 'quien_soy', 'consultar_stock']) assert.equal(recommendedPolicy(t(n)), 'allow', n);
  for (const n of ['crear_ticket', 'tenants_set_oleadas', 'borrar_fase', 'grupos_comprobar_antes_de_ejecutar', 'dar_acceso', 'mover_estado', 'tenants_huecos']) assert.equal(recommendedPolicy(t(n)), 'approve', n);
  assert.equal(recommendedPolicy({ name: 'listar_todo', read_only: false, destructive: true }), 'approve', 'una destructiva nunca es consulta');
});

test('activar un conector lo deja en uso para el equipo: consultas en uso, cambios con aprobación y se respeta lo decidido a mano', () => {
  const db = freshDb();
  syncNative(db, { servers: [{ name: 'claude_ai_Disenador', title: 'Diseñador', status: 'connected', tools: ['listar_proyectos', 'tenants_set_oleadas', 'estado_canales', 'ver_informe'] }] });
  const id = db.prepare("SELECT id FROM connectors WHERE name = 'Diseñador'").get().id;
  assert.deepEqual(Object.values(policies(db, id)), ['off', 'off', 'off', 'off'], 'al importarlo, nada en uso');
  // Una persona decide que «ver_informe» no se usa: eso se respeta al activar.
  setToolPolicy(db, id, 'ver_informe', 'off');
  setMcpEnabled(db, id, true, 'user:root');
  assert.deepEqual(policies(db, id), { estado_canales: 'allow', listar_proyectos: 'allow', tenants_set_oleadas: 'approve', ver_informe: 'off' });
  assert.ok(db.prepare("SELECT 1 FROM events WHERE type = 'mcp_policy_default' AND entity_id = ?").get(id), 'queda anotado');
  // Desactivar y volver a activar no cambia lo que ya está clasificado.
  setToolPolicy(db, id, 'listar_proyectos', 'off');
  setMcpEnabled(db, id, false); setMcpEnabled(db, id, true);
  assert.equal(policies(db, id).listar_proyectos, 'off');
  // «Ninguna» aplicado a propósito también cuenta como decidido.
  setAllToolPolicies(db, id, 'off', { actor: 'user:root' });
  assert.deepEqual(applyDefaults(db, id).names, []);
});

test('las herramientas nuevas de un conector ya activo entran con lo recomendado', () => {
  const db = freshDb();
  const servers = (tools) => ({ servers: [{ name: 'claude_ai_Krisp', title: 'Krisp', status: 'connected', tools }] });
  syncNative(db, servers(['search_meetings']));
  const id = db.prepare("SELECT id FROM connectors WHERE name = 'Krisp'").get().id;
  setMcpEnabled(db, id, true);
  syncNative(db, servers(['search_meetings', 'list_templates', 'generate_notes']));
  assert.deepEqual(policies(db, id), { generate_notes: 'approve', list_templates: 'allow', search_meetings: 'allow' });
});

test('al arrancar, los conectores ya activos con todo en «No usar» pasan a lo recomendado (una vez: es idempotente)', () => {
  const db = freshDb();
  syncNative(db, { servers: [{ name: 'claude_ai_Claude_Data', title: 'Claude Data', status: 'connected', tools: ['list_certified_queries', 'share_connector'] }] });
  const id = db.prepare("SELECT id FROM connectors WHERE name = 'Claude Data'").get().id;
  db.prepare('UPDATE connectors SET enabled = 1 WHERE id = ?').run(id); // activado antes de esta versión: activar no tocaba nada
  const inactive = pinnedConnector(db, 'Inactiva', [{ name: 'listar_cosas' }]);
  const first = fillDefaults(db);
  assert.deepEqual(first.map((c) => [c.name, c.allow, c.approve]), [['Claude Data', 1, 1]]);
  assert.deepEqual(policies(db, id), { list_certified_queries: 'allow', share_connector: 'approve' });
  assert.deepEqual(policies(db, inactive.id), { listar_cosas: 'off' }, 'las inactivas no se tocan');
  assert.deepEqual(fillDefaults(db), [], 'la segunda vez no hay nada que hacer');
});

test('al arrancar no se pone en uso una herramienta que Teamit apagó por haber cambiado', () => {
  const db = freshDb();
  const c = pinnedConnector(db, 'Cambiada', [{ name: 'listar_a' }, { name: 'listar_b' }]);
  const cfg = JSON.parse(c.config);
  cfg.mcp.last_discovery.changed = ['listar_b'];
  db.prepare('UPDATE connectors SET config = ?, enabled = 1 WHERE id = ?').run(JSON.stringify(cfg), c.id);
  fillDefaults(db);
  assert.deepEqual(policies(db, c.id), { listar_a: 'allow', listar_b: 'off' });
});

/* ---------- la migración ---------- */

test('la migración respeta lo que ya estaba decidido (en uso, o «No usar» puesto a mano)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teamit-mig-'));
  tmps.push(dir);
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files.filter((x) => x < '029')) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  const db = openDb(':memory:');
  migrate(db, dir);
  db.prepare("INSERT INTO connectors (id, name, type, scope, config, enabled, created_at) VALUES ('c1', 'Uno', 'mcp', 'shared', '{}', 1, 0), ('c2', 'Dos', 'mcp', 'shared', '{}', 1, 0)").run();
  for (const [c, n, p] of [['c1', 'usada', 'allow'], ['c1', 'cambio', 'approve'], ['c1', 'apagada_a_mano', 'off'], ['c1', 'sin_tocar', 'off'], ['c2', 'todas_fuera', 'off']]) {
    db.prepare("INSERT INTO mcp_tools (connector_id, name, policy, discovered_at) VALUES (?, ?, ?, 0)").run(c, n, p);
  }
  db.prepare(`INSERT INTO events (id, at, actor, type, entity_type, entity_id, detail) VALUES ('e1', 0, 'user:root', 'mcp_policy', 'connector', 'c1', '{"tool":"apagada_a_mano","policy":"off"}'),
    ('e2', 0, 'user:root', 'mcp_policy_bulk', 'connector', 'c2', '{"preset":"off","only_off":false}')`).run();
  for (const f of files.filter((x) => x >= '029')) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  migrate(db, dir);
  const decided = Object.fromEntries(db.prepare('SELECT name, decided FROM mcp_tools').all().map((r) => [r.name, Number(r.decided)]));
  assert.deepEqual(decided, { usada: 1, cambio: 1, apagada_a_mano: 1, sin_tocar: 0, todas_fuera: 1 });
});

/* ---------- lo que recibe cada ejecución ---------- */

test('todos los agentes reciben las mismas integraciones y herramientas (no hay listas por agente)', async () => {
  const db = freshDb();
  syncNative(db, { servers: [{ name: 'claude_ai_Microsoft_365', title: 'Microsoft 365', status: 'connected', tools: ['outlook_email_search', 'outlook_send_mail'] }] });
  const id = db.prepare("SELECT id FROM connectors WHERE name = 'Microsoft 365'").get().id;
  assert.equal(await nativeMcp({ db, projectId: 'general', agentId: 'sysadmin' }), null, 'inactiva: nadie la recibe');
  setMcpEnabled(db, id, true);
  const got = {};
  for (const agentId of ['sysadmin', 'm365', 'finops', 'it-manager']) got[agentId] = await nativeMcp({ db, projectId: 'general', agentId });
  for (const r of Object.values(got)) {
    assert.deepEqual(r.allowedTools, ['mcp__claude_ai_Microsoft_365__outlook_email_search'], 'solo las de consulta, para todos igual');
    assert.equal(r.strict, false, 'los conectores de la cuenta solo existen si Claude Code carga su configuración');
  }
});

test('una credencial limitada a ciertos agentes es lo único que acota un conector a esos agentes', async () => {
  const db = freshDb();
  const vault = freshVault();
  const c = pinnedConnector(db, 'CMDB', [{ name: 'buscar', read_only: true }], { needs: [{ env: 'CMDB_TOKEN' }] });
  setMcpEnabled(db, c.id, true);
  vault.create({ name: 'cmdb-token', type: 'generic', level: 'read', scope: 'global', connector_id: c.id, agent_ids: ['m365'], fields: { value: 'token-secreto-123456' }, env_map: [{ env: 'CMDB_TOKEN', field: 'value' }] }, 'user:root');
  const mine = await nativeMcp({ db, vault, projectId: 'general', agentId: 'm365' });
  assert.deepEqual(mine.servers.map((s) => s.name), ['CMDB']);
  assert.ok(Object.values(mine.env).includes('token-secreto-123456'), 'recibe su credencial (por variable de entorno, no en la configuración)');
  assert.ok(!mine.config.includes('token-secreto-123456'));
  mine.cleanup();
  const other = await nativeMcp({ db, vault, projectId: 'general', agentId: 'sysadmin' });
  assert.equal(other, null, 'otro agente no recibe el conector (ni arranca sin credencial y falla)');
  const view = publicMcp(db, getMcp(db, c.id), vault).access;
  assert.deepEqual([view.who, view.limited_to], ['some', ['m365']]);
});

test('el panel dice quién puede usar cada integración y por qué no', () => {
  const db = freshDb();
  const c = pinnedConnector(db, 'Gestión', [{ name: 'listar_tickets' }, { name: 'crear_ticket' }]);
  let a = publicMcp(db, getMcp(db, c.id)).access;
  assert.deepEqual([a.usable, a.who, a.reason], [false, 'none', 'Está inactiva']);
  setMcpEnabled(db, c.id, true);
  a = publicMcp(db, getMcp(db, c.id)).access;
  assert.deepEqual([a.usable, a.who, a.consult, a.change, a.limited_to], [true, 'all', 1, 1, null]);
  setAllToolPolicies(db, c.id, 'off');
  assert.equal(publicMcp(db, getMcp(db, c.id)).access.reason, 'Todas sus herramientas están en «No usar»');
});

/* ---------- credencial nueva: volver a listar ---------- */

test('una credencial guardada después de listar las herramientas obliga a volver a listarlas (y al arrancar se hace sola)', async () => {
  const db = freshDb();
  const c = pinnedConnector(db, 'Diseñador', [{ name: 'estado_canales' }]);
  setMcpEnabled(db, c.id, true);
  const bound = [{ connector_id: c.id, enabled: true, updated_at: 5000 }];
  assert.equal(credentialsNewer(getMcp(db, c.id), bound), true);
  assert.equal(credentialsNewer(getMcp(db, c.id), [{ ...bound[0], updated_at: 500 }]), false);
  const seen = [];
  const discover = async (dbx, vault, id) => {
    seen.push(id);
    const cfg = JSON.parse(dbx.prepare('SELECT config FROM connectors WHERE id = ?').get(id).config);
    cfg.mcp.last_discovery = { at: 9000, ok: true, tools: 2, changed: [] };
    dbx.prepare('UPDATE connectors SET config = ? WHERE id = ?').run(JSON.stringify(cfg), id);
    return { tools: [1, 2], changed: [] };
  };
  const vault = { list: () => bound };
  assert.deepEqual((await refreshStale(db, vault, { discover })).map((r) => [r.name, r.ok]), [['Diseñador', true]]);
  assert.deepEqual(await refreshStale(db, vault, { discover }), [], 'ya está al día');
  assert.deepEqual(seen, [c.id]);
});

/* ---------- el IT Manager propone dar acceso ---------- */

test('dar acceso: vuelve a listar si hace falta, activa y pone en uso lo recomendado, sin quitar nada', async () => {
  const db = freshDb();
  const c = pinnedConnector(db, 'Diseñador', [{ name: 'estado_canales' }]);
  setToolPolicy(db, c.id, 'estado_canales', 'approve');
  const discover = async (dbx, vault, id) => {
    for (const n of ['tenants_listar_proyectos', 'tenants_set_oleadas']) dbx.prepare("INSERT INTO mcp_tools (connector_id, name, policy, discovered_at) VALUES (?, ?, 'off', 2)").run(id, n);
    return { tools: [], changed: [] };
  };
  const vault = { list: () => [{ connector_id: c.id, enabled: true, updated_at: 5000 }] };
  await assert.rejects(grantAccess(db, vault, c.id, { tools: ['no_existe'], discover: async () => ({}) }), /no tiene la herramienta/);
  const r = await grantAccess(db, vault, c.id, { tools: 'todas', discover, actor: 'user:root' });
  assert.equal(r.discovered, true);
  assert.equal(getMcp(db, c.id).enabled, 1);
  assert.deepEqual(policies(db, c.id), { estado_canales: 'approve', tenants_listar_proyectos: 'allow', tenants_set_oleadas: 'approve' });
  // Pedir una concreta la sube a lo recomendado, nunca la baja ni deja un cambio sin aprobación.
  await grantAccess(db, { list: () => [] }, c.id, { tools: ['estado_canales', 'tenants_set_oleadas'] });
  assert.deepEqual(policies(db, c.id), { estado_canales: 'allow', tenants_listar_proyectos: 'allow', tenants_set_oleadas: 'approve' });
});

test('el IT Manager sabe cómo funciona el acceso, ve lo que no se puede usar y lo propone como una acción que aprueba un administrador', async () => {
  const db = freshDb();
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  syncNative(db, { servers: [{ name: 'claude_ai_Krisp', title: 'Krisp', status: 'connected', tools: ['search_meetings', 'generate_notes'] }] });
  const id = db.prepare("SELECT id FROM connectors WHERE name = 'Krisp'").get().id;
  const convId = createConversation(db, { createdBy: 'root' });
  const conv = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(convId);
  const prompt = buildChatPrompt({ db, conv, history: [], message: '¿tienes acceso a Krisp?' });
  assert.match(prompt, /No hay permisos por agente/);
  assert.match(prompt, /connector_access/);
  assert.match(prompt, /- Krisp \[nombre corto krisp\]: inactiva/);

  const out = 'Te propongo darle acceso.\n```acciones\n' + JSON.stringify([
    { type: 'connector_access', connector: 'krisp', tools: 'todas' },
    { type: 'connector_access', connector: 'no-existe' },
    { type: 'connector_access', connector: 'krisp', tools: ['search_meetings'] },
  ]) + '\n```';
  const { visible, actions } = parseActions(db, out, [], { projectId: 'general' });
  assert.equal(visible, 'Te propongo darle acceso.');
  assert.equal(actions.length, 1, 'una por integración, y solo de las que existen');
  assert.deepEqual([actions[0].kind, actions[0].payload.connector_id, actions[0].payload.arguments.integracion, actions[0].payload.arguments.herramientas], ['connector_call', ACCESS_ID, 'krisp', 'todas']);

  const msg = 'm1';
  db.prepare("INSERT INTO chat_messages (id, conversation_id, role, body, created_at) VALUES (?, ?, 'assistant', 'x', 0)").run(msg, convId);
  db.prepare('INSERT INTO chat_actions (id, conversation_id, message_id, kind, title, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, 0)')
    .run('a1', convId, msg, actions[0].kind, actions[0].title, JSON.stringify(actions[0].payload));
  const root = db.prepare("SELECT * FROM users WHERE username = 'root'").get();
  await assert.rejects(applyAction(db, mockRuntime, 'a1', root, MEMBER), /administrador/);
  assert.equal(db.prepare("SELECT status FROM chat_actions WHERE id = 'a1'").get().status, 'proposed', 'sigue pendiente');
  assert.equal(getMcp(db, id).enabled, 0);
  const done = await applyAction(db, mockRuntime, 'a1', root, ADMIN);
  assert.equal(done.status, 'applied');
  assert.match(done.result.output, /la usa todo el equipo/);
  assert.equal(getMcp(db, id).enabled, 1);
  assert.deepEqual(policies(db, id), { generate_notes: 'approve', search_meetings: 'allow' }, 'un cambio sigue pidiendo aprobación');
  assert.ok(db.prepare("SELECT 1 FROM events WHERE type = 'mcp_access_granted' AND entity_id = ?").get(id));
});

/* ---------- por la API ---------- */

let server, base, vault, rootCall;
before(async () => {
  const db = freshDb();
  vault = freshVault();
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  server = createApp({ db, vault, runtime: mockRuntime, settings: { runtime: 'mock' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  rootCall = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  await rootCall('POST', '/api/auth/login', { username: 'root', password: PASS });
});
after(() => { server?.worker.shutdown(100); server?.closeAllConnections(); server?.close(); });

test('al pegar una credencial en una integración ya revisada se vuelven a listar sus herramientas', async () => {
  const made = await rootCall('POST', '/api/mcp/connectors', { name: 'Fake', command: process.execPath, args: [FAKE], env: { FAKE_MCP: '' }, needs: [{ env: 'CMDB_TOKEN', label: 'Token' }] });
  assert.equal(made.status, 201);
  const id = made.data.id;
  const first = await rootCall('POST', `/api/mcp/${id}/discover`);
  assert.equal(first.status, 200);
  assert.match(first.data.connector.last_discovery.log, /sin credencial/);
  assert.equal((await rootCall('POST', `/api/mcp/${id}/enable`, { enabled: true })).data.access.who, 'all');
  const r = await rootCall('POST', `/api/mcp/${id}/secrets`, { env: 'CMDB_TOKEN', value: 'token-nuevo-123456' });
  assert.equal(r.status, 201);
  assert.equal(r.data.discovery.ok, true);
  assert.match(r.data.connector.last_discovery.log, /con credencial/, 'ya arranca con la credencial');
  assert.equal(r.data.connector.stale_tools, false);
  assert.ok(!JSON.stringify(r.data).includes('token-nuevo-123456'));
  const list = await rootCall('GET', '/api/mcp');
  const c = list.data.connectors.find((x) => x.id === id);
  assert.equal(c.access.usable, true);
  assert.ok(c.tools.every((t) => typeof t.decided === 'boolean'));
});
