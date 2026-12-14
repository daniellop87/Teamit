import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createApp } from '../src/server.js';
import { mockRuntime } from '../src/runner.js';
import { discoverTools, registerMcp, setMcpEnabled, toolsOf } from '../src/mcp/registry.js';
import { changeRequest } from '../src/permission_requests.js';
import { decide } from '../src/permissions.js';
import { classifyByName, formatReport, hubDesignRule, prepareTeam } from '../src/preparar_equipo.js';
import { createPrepTokens, prepTokenFile } from '../src/api_equipo.js';
import { runPrepareCli } from '../src/preparar_cli.js';

/**
 * «Poner el equipo a trabajar» (botón y `node src/cli.js preparar-equipo`). Solo conectores de mentira (test/helpers/fake-named.mjs):
 * nunca un conector ni un modelo de verdad.
 */

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const FAKE = join(import.meta.dirname, 'helpers', 'fake-named.mjs');
const PASS = 'contrasena-larga-1';
let db, vault, tmp, settingsFile, server, base;
const C = {};

const HUB_TOOLS = [
  'estado_canales', 'listar_clientes', 'vincular_cliente',
  'redes_listar_proyectos', 'redes_leer_proyecto', 'redes_resumen_diseno', 'redes_set_vlans', 'redes_crear_proyecto', 'redes_nueva_version', 'redes_asignar_cliente',
  'redes_eliminar_items', 'redes_enlace_info_cliente', 'redes_aplicar_topologia',
  'mapas_set_nodos', 'mapas_mover_a_pagina', 'mapas_huecos',
  'grupos_set_grupos', 'grupos_recoger_identidad', 'grupos_generar_script', 'grupos_generar_script_atributos', 'grupos_comprobar_antes_de_ejecutar',
  'tenants_set_plan', 'tenants_recoger_tenant', 'tenants_importar_auditoria_panel', 'correo_set_plan', 'correo_info_cliente',
];
const ENV = { TEAMIT_AUTORUN: '0' }; // el trabajo automático, apagado desde el fichero de ajustes (lo enciende el paso 6)

async function add(name, { tools = [], ro = [], fail = null, enable = true, needs = [] } = {}) {
  const env = { FAKE_TOOLS: tools.join(','), FAKE_RO: ro.join(','), ...(fail ? { FAKE_FAIL: fail } : {}) };
  const c = registerMcp(db, { name, spec: { command: process.execPath, args: [FAKE], env }, needs });
  if (enable) { await discoverTools(db, vault, c.id); setMcpEnabled(db, c.id, true); }
  return c;
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-preparar-'));
  settingsFile = join(tmp, 'data', 'ajustes.json');
  mkdirSync(join(tmp, 'data'), { recursive: true });
  writeFileSync(settingsFile, JSON.stringify({ autorun: false }));
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  await createUser(db, { username: 'daniel', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  db.prepare("UPDATE projects SET allow_actions = 1, autonomy = 'proponer' WHERE id = 'general'").run();
  C.hub = await add('Diseñador de Migración IT (prueba)', { tools: HUB_TOOLS });
  C.cmdb = await add('Bandit CMDB', { tools: ['log_intervention', 'create_change', 'comment_change', 'search_cis', 'get_ci'], ro: ['search_cis', 'get_ci'] });
  C.gestion = await add('Gestión BandIT', { tools: ['listar_proyectos', 'crear_ticket', 'crear_proyecto'], ro: ['listar_proyectos'] });
  C.plenit = await add('Plenit', { tools: ['plenit_resumen', 'plenit_servidores', 'plenit_crear_presupuesto', 'plenit_simular_ampliacion'] });
  C.zabbix = await add('Zabbix', { fail: 'auth', enable: false, needs: [{ env: 'ZABBIX_TOKEN', label: 'Token de Zabbix' }] });
  C.unifi = await add('UniFi (Site Manager + Network)', { fail: 'net', enable: false });
  C.ipam = await add('phpIPAM (Bandit)', { tools: ['phpipam_list_sections', 'phpipam_search_address', 'phpipam_create_subnet', 'phpipam_update_vlan'], ro: [], enable: false });
  C.holded = await add('Holded (lectura)', { tools: ['holded_list_documents'], ro: ['holded_list_documents'], enable: false });
});
after(() => {
  if (server) { server.worker?.shutdown?.(100); server.closeAllConnections(); server.close(); }
  rmSync(tmp, { recursive: true, force: true });
});

const policyOf = (c, name) => toolsOf(db, c.id).find((t) => t.name === name)?.policy;
const rulesOf = (c) => db.prepare("SELECT tool, created_by, agent_id, project_id, expires_at FROM permission_rules WHERE connector_id = ? AND effect = 'allow' AND revoked_at IS NULL").all(c.id);
const enabled = (c) => !!db.prepare('SELECT enabled FROM connectors WHERE id = ?').get(c.id).enabled;
const snapshot = () => JSON.stringify({
  tools: db.prepare('SELECT connector_id, name, policy, decided FROM mcp_tools ORDER BY connector_id, name').all(),
  rules: db.prepare('SELECT * FROM permission_rules ORDER BY id').all(),
  conns: db.prepare('SELECT id, enabled FROM connectors ORDER BY id').all(),
  proj: db.prepare("SELECT allow_actions, autonomy FROM projects WHERE id = 'general'").get(),
  settings: readFileSync(settingsFile, 'utf8'),
});
const stepOf = (r, id) => r.steps.find((s) => s.id === id);
const itemOf = (r, id, name) => stepOf(r, id).items.find((i) => i.name === name || i.name.startsWith(name));

test('clasificar por el nombre: consultas sí; lo que escribe o no se sabe, no', () => {
  for (const n of ['listar_proyectos', 'redes_leer_proyecto', 'ver_ticket', 'get_ci', 'list_customers', 'outlook_email_search', 'buscar_tickets', 'plenit_resumen',
    'redes_huecos', 'correo_enums', 'backup_info_cliente', 'estado_canales', 'tenants_analizar_usuarios', 'cloud_grupos_referenciados', 'infra_sugerencias_backups',
    'grupos_matriz_usuarios', 'grupos_simular_reglas', 'grupos_comprobar_antes_de_ejecutar', 'grupos_verificar_ejecucion']) assert.equal(classifyByName(n), 'read', n);
  for (const n of ['redes_set_vlans', 'crear_ticket', 'create_change', 'update_ci', 'delete_contract', 'redes_eliminar_items', 'learn_borrar_pack', 'enviar_informe',
    'outlook_send_mail', 'mover_estado', 'asignar_tarea_a_fase', 'grupos_importar_panel', 'grupos_generar_script', 'redes_aplicar_topologia', 'tenants_nueva_version',
    'grupos_recoger_identidad', 'backup_enlace_info_cliente', 'set_info', 'get_and_delete', 'listar_y_borrar']) assert.equal(classifyByName(n), 'write', n);
  for (const n of ['plenit_servidores', 'log_intervention', 'overview', 'version', 'getter', 'listado']) assert.equal(classifyByName(n), null, n);
});

test('escrituras de diseño del hub: set_, crear_proyecto, nueva_version, asignar_cliente, eliminar_items, vincular_cliente y mapas_; nunca recoger, ejecutar, scripts ni paneles', () => {
  for (const n of ['redes_set_vlans', 'tenants_crear_proyecto', 'correo_nueva_version', 'cloud_asignar_cliente', 'redes_eliminar_items', 'vincular_cliente', 'mapas_set_nodos', 'mapas_mover_a_pagina', 'mapas_ordenar'])
    assert.equal(hubDesignRule(n).ok, true, n);
  for (const n of ['grupos_recoger_identidad', 'tenants_recoger_tenant', 'grupos_generar_script', 'grupos_generar_script_atributos', 'tenants_importar_auditoria_panel', 'grupos_importar_panel',
    'redes_set_ejecutar_cambios', 'redes_aplicar_topologia', 'redes_leer_proyecto', 'mapas_huecos', 'mapas_listar_proyectos', 'backup_enlace_info_cliente', 'proponer_vinculos'])
    assert.equal(hubDesignRule(n).ok, false, n);
});

test('simulación (--dry-run): cuenta lo que haría y no cambia nada (ni el registro)', async () => {
  const before = snapshot();
  const events = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  const r = await prepareTeam(db, vault, { dryRun: true, author: 'daniel (preparar equipo)', env: ENV, settingsFile });
  assert.equal(r.dry_run, true);
  assert.equal(snapshot(), before, 'nada cambia');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, events, 'ni siquiera el registro');
  assert.equal(stepOf(r, 'hub').status, 'se_haria');
  assert.equal(itemOf(r, 'infra', 'Zabbix').status, 'se_haria');
  assert.match(formatReport(r), /SIMULACIÓN/);
});

test('de verdad: consultas solas, reglas del hub y de la CMDB, infraestructura y autonomía; lo crítico y Gestión siguen preguntando', async () => {
  const r = await prepareTeam(db, vault, { author: 'daniel (preparar equipo)', env: ENV, settingsFile });
  // 1. volver a listar
  assert.ok(['hecho', 'ya_estaba'].includes(itemOf(r, 'descubrir', C.hub.name).status));
  // 2. consultas por el nombre, en los conectores sin readOnlyHint (hub y Plenit); la CMDB las declara y no se toca aquí
  assert.equal(policyOf(C.hub, 'redes_leer_proyecto'), 'allow');
  assert.equal(policyOf(C.hub, 'grupos_comprobar_antes_de_ejecutar'), 'allow');
  assert.equal(policyOf(C.plenit, 'plenit_resumen'), 'allow');
  assert.equal(policyOf(C.plenit, 'plenit_simular_ampliacion'), 'allow');
  assert.notEqual(policyOf(C.plenit, 'plenit_servidores'), 'allow', 'no se sabe: se queda como estaba');
  assert.notEqual(policyOf(C.plenit, 'plenit_crear_presupuesto'), 'allow');
  const plenit = itemOf(r, 'consultas', 'Plenit');
  assert.equal(plenit.counts.moved, 2);
  assert.ok(!stepOf(r, 'consultas').items.some((i) => i.name === 'Bandit CMDB'));
  // 3. hub: reglas para las escrituras de diseño, para cualquier agente y proyecto, para siempre, con autor
  const hubRules = new Map(rulesOf(C.hub).map((x) => [x.tool, x]));
  for (const n of ['redes_set_vlans', 'redes_crear_proyecto', 'redes_nueva_version', 'redes_asignar_cliente', 'vincular_cliente', 'mapas_set_nodos', 'mapas_mover_a_pagina', 'grupos_set_grupos', 'tenants_set_plan', 'correo_set_plan']) {
    const rule = hubRules.get(n);
    assert.ok(rule, `regla para ${n}`);
    assert.deepEqual([rule.agent_id, rule.project_id, rule.expires_at, rule.created_by], [null, null, null, 'daniel (preparar equipo)']);
  }
  for (const n of ['grupos_recoger_identidad', 'tenants_recoger_tenant', 'grupos_generar_script', 'grupos_generar_script_atributos', 'tenants_importar_auditoria_panel', 'redes_aplicar_topologia', 'redes_enlace_info_cliente'])
    assert.ok(!hubRules.has(n), `${n} sigue preguntando`);
  assert.ok(!hubRules.has('redes_eliminar_items'), 'borrar es crítico: nunca se recuerda');
  assert.match(itemOf(r, 'hub', 'redes_eliminar_items').detail, /Sigue preguntando/);
  assert.deepEqual(stepOf(r, 'hub').excluded.sort(), ['grupos_generar_script', 'grupos_generar_script_atributos', 'grupos_recoger_identidad', 'tenants_importar_auditoria_panel', 'tenants_recoger_tenant']);
  // y el motor de permisos lo ve igual: el agente que escribe un diseño no pregunta; el que recoge de un tenant, sí
  const ask = (tool) => decide(db, changeRequest(db, { agent_id: 'arquitecto', project_id: 'general', connector_id: C.hub.id, tool, arguments: {} })).decision;
  assert.equal(ask('redes_set_vlans'), 'allow');
  assert.equal(ask('grupos_recoger_identidad'), 'ask');
  assert.equal(ask('redes_eliminar_items'), 'ask');
  // 4. CMDB: solo log_intervention; Gestión: nada
  assert.deepEqual(rulesOf(C.cmdb).map((x) => x.tool), ['log_intervention']);
  assert.deepEqual(rulesOf(C.gestion), []);
  assert.match(itemOf(r, 'cmdb', 'Gestión BandIT').detail, /siguen preguntando/);
  // 5. infraestructura: lo que arranca se activa (consultas solas, cambios con aprobación); lo que no, apagado y con el arreglo
  assert.equal(enabled(C.ipam), true);
  assert.equal(policyOf(C.ipam, 'phpipam_list_sections'), 'allow');
  assert.equal(policyOf(C.ipam, 'phpipam_create_subnet'), 'approve');
  assert.equal(enabled(C.zabbix), false);
  assert.equal(itemOf(r, 'infra', 'Zabbix').status, 'no_se_pudo');
  assert.match(itemOf(r, 'infra', 'Zabbix').detail, /Credenciales/);
  assert.equal(enabled(C.unifi), false);
  assert.match(itemOf(r, 'infra', 'UniFi').detail, /No responde|VPN/);
  assert.equal(enabled(C.holded), false, 'lo que no es infraestructura no se toca');
  assert.ok(!stepOf(r, 'infra').items.some((i) => /Holded/.test(i.name)));
  // 6. autonomía
  assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).autorun, true);
  assert.deepEqual({ ...db.prepare("SELECT allow_actions, autonomy FROM projects WHERE id = 'general'").get() }, { allow_actions: 1, autonomy: 'autonomo' });
  // 7. resumen
  assert.ok(r.status.alone.some((x) => /Diseñador/.test(x)));
  assert.ok(r.status.asks.some((x) => /Gestión BandIT/.test(x)));
  assert.ok(r.status.blocked.some((x) => /Zabbix/.test(x)));
  // registro: cada paso con cambios y el resumen, con su autor
  const ev = db.prepare("SELECT actor, entity_id FROM events WHERE type = 'preparar_equipo'").all();
  assert.ok(ev.some((e) => e.entity_id === 'resumen'));
  assert.ok(ev.some((e) => e.entity_id === 'hub'));
  assert.ok(ev.every((e) => e.actor === 'daniel (preparar equipo)'));
  const text = formatReport(r);
  for (const s of ['Hace solo:', 'Sigue preguntando:', 'Bloqueado:', 'no se pudo']) assert.ok(text.includes(s), s);
});

test('idempotente: la segunda vez no cambia nada y lo dice («ya estaba»)', async () => {
  const before = snapshot();
  const rules = db.prepare('SELECT COUNT(*) AS n FROM permission_rules').get().n;
  const r = await prepareTeam(db, vault, { author: 'daniel (preparar equipo)', env: { ...ENV, TEAMIT_AUTORUN: '1' }, settingsFile });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM permission_rules').get().n, rules);
  for (const id of ['consultas', 'hub', 'cmdb', 'autonomia']) assert.notEqual(stepOf(r, id).status, 'hecho', id);
  const after = JSON.parse(snapshot());
  const was = JSON.parse(before);
  assert.deepEqual(after.rules.map((x) => x.id), was.rules.map((x) => x.id));
  assert.deepEqual(after.conns, was.conns);
});

test('código de un solo uso: caduca, no se reutiliza y se borra el fichero', () => {
  let t = 1000;
  const tokens = createPrepTokens({ now: () => t });
  const dir = join(tmp, 'tok');
  const file = tokens.mint(dir);
  assert.equal(file, prepTokenFile(dir));
  const code = readFileSync(file, 'utf8');
  assert.equal(tokens.use('otro-codigo-cualquiera-largo'), false);
  assert.equal(tokens.use(code), true);
  assert.equal(existsSync(file), false, 'usado: se borra');
  assert.equal(tokens.use(code), false, 'un solo uso');
  const c2 = readFileSync(tokens.mint(dir), 'utf8');
  t += 3 * 60_000;
  assert.equal(tokens.use(c2), false, 'caducado');
});

test('API y línea de órdenes: solo administradores; la orden usa el código sin enseñarlo y la simulación no cambia nada', async () => {
  const dataDir = join(tmp, 'data');
  server = createApp({ db, vault, runtime: mockRuntime, settings: { runtime: 'mock' }, app: { settingsFile, dataDir } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (username) => {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PASS }) });
    return res.headers.get('set-cookie').split(';')[0];
  };
  const ana = await login('ana');
  assert.equal((await fetch(`${base}/api/equipo/preparar`, { method: 'POST', headers: { cookie: ana, 'content-type': 'application/json' }, body: '{"dry_run":true}' })).status, 403);
  assert.equal((await fetch(`${base}/api/equipo/preparar`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  const dan = await login('daniel');
  const st = await (await fetch(`${base}/api/equipo/preparar`, { headers: { cookie: dan } })).json();
  assert.equal(typeof st.incomplete, 'boolean');
  assert.equal(st.unsandboxed.variable, 'TEAMIT_ALLOW_UNSANDBOXED_ACTIONS');
  // desde una página web (con Origin), el código no se da
  assert.equal((await fetch(`${base}/api/equipo/preparar/codigo`, { method: 'POST', headers: { origin: base } })).status, 403);
  // un código inventado no vale
  assert.equal((await fetch(`${base}/api/equipo/preparar`, { method: 'POST', headers: { 'x-teamit-preparar': 'tmp_inventado_inventado_inventado' } })).status, 401);

  const env = { TEAMIT_DB: join(dataDir, 'teamit.db'), PORT: String(server.address().port), TEAMIT_AUTORUN: '1' };
  const seen = [];
  const spyFetch = async (url, init = {}) => { seen.push({ url: String(url), headers: { ...(init.headers ?? {}) } }); return fetch(url, init); };
  const before = snapshot();
  const dry = await runPrepareCli({ args: ['--dry-run'], env, fetchImpl: spyFetch });
  assert.equal(dry.code, 0, dry.text);
  assert.equal(dry.via, 'servidor');
  assert.match(dry.text, /SIMULACIÓN/);
  assert.equal(snapshot(), before, 'la simulación no cambia nada');
  const sent = seen.find((x) => x.headers['x-teamit-preparar'])?.headers['x-teamit-preparar'];
  assert.ok(sent && sent.length > 20, 'el código viaja en la cabecera');
  assert.ok(!dry.text.includes(sent), 'el código nunca sale en lo que imprime');
  assert.equal(existsSync(prepTokenFile(dataDir)), false, 'el fichero del código ya no está');
  assert.equal((await fetch(`${base}/api/equipo/preparar`, { method: 'POST', headers: { 'x-teamit-preparar': sent } })).status, 401, 'no se puede reutilizar');

  const real = await runPrepareCli({ args: [], env, fetchImpl: fetch });
  assert.equal(real.code, 0, real.text);
  assert.match(real.text, /hecho por daniel \(preparar equipo\)/);
  assert.match(real.text, /7\. Cómo queda el equipo/);

  // con el servidor parado, directamente (aquí se sustituye lo que haría sobre la base)
  const off = await runPrepareCli({ args: ['--dry-run'], env: { ...env, PORT: '1' }, direct: () => prepareTeam(db, vault, { dryRun: true, env: ENV, settingsFile }) });
  assert.equal(off.via, 'directo');
  assert.match(off.text, /Teamit no está en marcha/);
});

test('la línea de órdenes funciona desde cualquier carpeta: el servidor da la ruta del código absoluta y la orden la busca en su carpeta de datos', async () => {
  const { execFile } = await import('node:child_process');
  const { isAbsolute, relative, resolve } = await import('node:path');
  const dataDir = join(tmp, 'data-rel');
  mkdirSync(dataDir, { recursive: true });
  // Como Teamit instalado: la carpeta de datos del servidor es relativa a SU carpeta actual.
  const srv = createApp({ db, vault, runtime: mockRuntime, settings: { runtime: 'mock' }, app: { settingsFile, dataDir: relative(process.cwd(), dataDir) } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const mint = await (await fetch(`http://127.0.0.1:${port}/api/equipo/preparar/codigo`, { method: 'POST' })).json();
    assert.ok(isAbsolute(mint.file), `ruta absoluta: ${mint.file}`);
    assert.equal(mint.file, resolve(prepTokenFile(dataDir)));
    // La orden de verdad, con otra carpeta actual.
    const elsewhere = mkdtempSync(join(tmpdir(), 'teamit-otra-carpeta-'));
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const childEnv = { ...process.env, TEAMIT_DB: join(dataDir, 'teamit.db'), PORT: String(port) };
    const out = await new Promise((res) => execFile(process.execPath, [cli, 'preparar-equipo', '--dry-run'], { cwd: elsewhere, env: childEnv, timeout: 60_000 },
      (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
    rmSync(elsewhere, { recursive: true, force: true });
    assert.equal(out.code, 0, out.stdout + out.stderr);
    assert.doesNotMatch(out.stdout, /No se puede leer el código/);
    assert.match(out.stdout, /SIMULACIÓN/);
    assert.equal(existsSync(prepTokenFile(dataDir)), false, 'el fichero del código ya no está');
  } finally {
    srv.worker?.shutdown?.(100); srv.closeAllConnections(); srv.close();
  }
});
