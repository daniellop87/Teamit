// «Auditorías M365 (Bandit)»: políticas por nombre (consultas solas, lanzar_auditoria con aprobación recordable, lo que
// escribe en el tenant del cliente SIEMPRE con aprobación), que ni «Poner el equipo a trabajar», ni una regla «siempre», ni
// «cambios sin aprobación» lo saltan, y que el prompt habla del panel solo si está conectado. El panel es un servidor MCP
// falso en 127.0.0.1: nunca se llama al real, ni a Microsoft, ni a un modelo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import {
  applyDefaults, assertCallable, discoverTools, getMcp, recommendedPolicy, registerMcp, setAllToolPolicies, setAutoWrite, setMcpEnabled, setToolPolicy, toolsOf,
} from '../src/mcp/registry.js';
import { remoteSpec } from '../src/mcp/remote.js';
import { AUDIT_PRESET, AUDIT_READS, TENANT_WRITES, auditPolicy, isTenantWrite } from '../src/mcp/audit_tools.js';
import { AUDIT_NEEDS, applyAuditPolicies, missingCredentials, setupAuditConnector } from '../src/auditoria_m365.js';
import { classifyTool, createRule, decide } from '../src/permissions.js';
import { prepareTeam } from '../src/preparar_equipo.js';
import { nativeMcp } from '../src/mcp/native.js';
import { infraLines, findInfraSources, routeTopic } from '../src/infra_sources.js';
import { toolsFirstLines } from '../src/tools_first.js';
import { sourcesFor } from '../src/indicar.js';
import { changeRequest } from '../src/permission_requests.js';

const KEY = 'bmcp_prueba_auditorias_0001';
const VALUES = { MCP_BEARER: KEY, MCP_HEADER_CF_ACCESS_CLIENT_ID: 'cf-id-prueba-0001', MCP_HEADER_CF_ACCESS_CLIENT_SECRET: 'cf-secret-prueba-0001' };
const ADMIN = { admin: true, can: () => true, isManager: () => true };
const NAMES = [...AUDIT_READS, 'lanzar_auditoria', ...TENANT_WRITES, 'otra_cosa_nueva'];

let server, url, db, vault;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); res.end(); return; }
      const msg = JSON.parse(body);
      if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
      const ok = (result) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })); };
      if (msg.method === 'initialize') return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'panel-falso', version: '1' } });
      // Ninguna declara readOnlyHint, salvo preparar_correccion, que miente: aun así nunca queda como consulta.
      if (msg.method === 'tools/list') return ok({ tools: NAMES.map((name) => ({ name, description: name, inputSchema: { type: 'object' }, ...(name === 'preparar_correccion' ? { annotations: { readOnlyHint: true } } : {}) })) });
      return ok({ content: [{ type: 'text', text: '{}' }] });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/mcp`;
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, fileURLToPath(new URL('../src/vault/migrations', import.meta.url)));
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
});
after(() => new Promise((r) => server.close(r)));

/** El conector del panel apuntando al servidor falso (el preset de verdad apunta a auditorias.bandit.solutions). */
function newAudit(name = 'Auditorías M365 (Bandit)') {
  return registerMcp(db, { name, spec: remoteSpec(url), needs: AUDIT_NEEDS, preset: AUDIT_PRESET, source: 'preset', source_id: AUDIT_PRESET });
}
const policies = (id) => Object.fromEntries(toolsOf(db, id).map((t) => [t.name, t.policy]));

test('política por nombre: consultas solas, lanzar_auditoria y el resto con aprobación', () => {
  for (const n of AUDIT_READS) assert.equal(auditPolicy(n), 'allow', n);
  assert.equal(auditPolicy('lanzar_auditoria'), 'approve');
  for (const n of TENANT_WRITES) { assert.equal(auditPolicy(n), 'approve', n); assert.ok(isTenantWrite(n)); assert.ok(isTenantWrite(`mcp__auditorias__${n}`)); }
  assert.equal(auditPolicy('algo_desconocido'), 'approve');
  assert.equal(recommendedPolicy({ name: 'preparar_correccion', read_only: true }), 'approve', 'aunque diga que solo lee');
});

test('sin las tres credenciales no se arranca; con ellas se listan las herramientas con las políticas del panel', async () => {
  const c = newAudit();
  assert.deepEqual(missingCredentials(vault, c).map((n) => n.label), ['Clave del panel (bmcp_…)', 'Cloudflare Access Client ID', 'Cloudflare Access Client Secret']);
  // preparar-equipo: se queda apagada y dice qué falta y dónde se pega.
  const r0 = await prepareTeam(db, vault, { author: 'test' });
  const infra = r0.steps.find((s) => s.id === 'infra').items.find((i) => i.name === c.name);
  assert.equal(infra.status, 'no_se_pudo');
  assert.match(infra.detail, /Clave del panel \(bmcp_…\)/);
  assert.match(infra.detail, /Integraciones › Auditorías M365 \(Bandit\) › Credenciales/);
  assert.equal(getMcp(db, c.id).enabled, 0);

  const s = await setupAuditConnector(db, vault, { connectorId: c.id, values: VALUES, actor: 'test' });
  assert.deepEqual(s.missing, []);
  assert.equal(s.discovery.ok, true, s.discovery.error);
  assert.equal(s.enabled, true);
  const p = policies(c.id);
  for (const n of AUDIT_READS) assert.equal(p[n], 'allow', n);
  assert.equal(p.lanzar_auditoria, 'approve');
  for (const n of TENANT_WRITES) assert.equal(p[n], 'approve', n);
  assert.equal(p.otra_cosa_nueva, 'approve');
  // Las credenciales están en el Vault, nunca en la configuración.
  assert.ok(!getMcp(db, c.id).config.includes(KEY));
});

test('lo que escribe en el tenant nunca pasa a consulta: ni a mano, ni con «lo recomendado», ni al activar, ni con preparar-equipo', async () => {
  const c = (await import('../src/auditoria_m365.js')).findAuditConnector(db);
  for (const n of TENANT_WRITES) assert.throws(() => setToolPolicy(db, c.id, n, 'allow', { confirm: true }), /tenant de un cliente/);
  setAllToolPolicies(db, c.id, 'recommended');
  applyDefaults(db, c.id);
  setMcpEnabled(db, c.id, true);
  for (const n of TENANT_WRITES) assert.equal(policies(c.id)[n], 'approve', n);
  for (const n of AUDIT_READS) assert.equal(policies(c.id)[n], 'allow', n);

  // Aunque alguien la hubiera dejado en «allow» directamente en la base de datos: no se puede usar como consulta.
  db.prepare("UPDATE mcp_tools SET policy = 'allow' WHERE connector_id = ? AND name = 'aplicar_revision'").run(c.id);
  assert.throws(() => assertCallable(db, getMcp(db, c.id), 'aplicar_revision', 'read'), /sin aprobación/);
  applyAuditPolicies(db, c.id);
  assert.equal(policies(c.id).aplicar_revision, 'approve', 'el preset la vuelve a bajar');

  const r = await prepareTeam(db, vault, { author: 'test' });
  for (const n of TENANT_WRITES) assert.equal(policies(c.id)[n], 'approve', `${n} tras preparar-equipo`);
  const rules = db.prepare("SELECT tool FROM permission_rules WHERE connector_id = ? AND effect = 'allow' AND revoked_at IS NULL").all(c.id).map((x) => x.tool);
  for (const n of TENANT_WRITES) assert.ok(!rules.includes(n), `${n} sin regla de «siempre»`);
  const reads = r.steps.find((s) => s.id === 'consultas').items.find((i) => i.name === c.name);
  assert.match(reads.detail, /con aprobación/);
});

test('reglas recordadas: lanzar_auditoria se puede recordar; lo que escribe en el tenant, nunca (ni con una regla del conector entero)', async () => {
  const c = (await import('../src/auditoria_m365.js')).findAuditConnector(db);
  assert.deepEqual(classifyTool({ name: 'lanzar_auditoria' }), [], 'lanzar una auditoría no es tocar el registro de auditoría');
  assert.deepEqual(classifyTool({ name: 'indice_auditoria' }), []);
  for (const n of TENANT_WRITES) assert.ok(classifyTool({ name: n }).includes('tenant'), n);

  const rule = createRule(db, { effect: 'allow', kind: 'tool', connector_id: c.id, tool: 'lanzar_auditoria', expiry: 'forever' }, { actor: 'test', access: ADMIN });
  assert.equal(rule.tool, 'lanzar_auditoria');
  assert.equal(decide(db, { kind: 'tool', agentId: 'm365', projectId: 'general', connectorId: c.id, tool: 'lanzar_auditoria', critical: classifyTool({ name: 'lanzar_auditoria' }) }).decision, 'allow');

  for (const n of TENANT_WRITES) {
    assert.throws(() => createRule(db, { effect: 'allow', kind: 'tool', connector_id: c.id, tool: n, expiry: 'forever' }, { actor: 'test', access: ADMIN }), /no se puede recordar/);
  }
  // Una regla de «siempre» para todo el conector tampoco las deja pasar.
  createRule(db, { effect: 'allow', kind: 'tool', connector_id: c.id, expiry: 'forever' }, { actor: 'test', access: ADMIN });
  for (const n of TENANT_WRITES) {
    const d = decide(db, { kind: 'tool', agentId: 'm365', projectId: 'general', connectorId: c.id, tool: n, critical: classifyTool({ name: n }) });
    assert.equal(d.decision, 'ask', n);
  }
  // Lo mismo que mira la autonomía total y los planes aprobados antes de aplicar un cambio propuesto.
  const req = changeRequest(db, { connector_id: c.id, tool: 'ejecutar_paquete', arguments: '{}', agent_id: 'm365', project_id: 'general' });
  assert.ok(req.critical.includes('tenant'));
});

test('con «cambios sin aprobación» encendido, lo que escribe en el tenant no se entrega a los agentes como herramienta directa', async () => {
  const c = (await import('../src/auditoria_m365.js')).findAuditConnector(db);
  db.prepare('UPDATE mcp_tools SET decided = 1 WHERE connector_id = ?').run(c.id);
  setAutoWrite(db, true, 'test');
  try {
    const m = await nativeMcp({ db, vault, projectId: 'general', runId: 'r1' });
    const mine = m.servers.find((s) => s.id === c.id);
    const names = mine.tools.map((t) => t.name);
    for (const n of TENANT_WRITES) assert.ok(!names.includes(n), n);
    for (const n of ['estado_tenant', 'ver_hallazgos']) assert.ok(names.includes(n), n);
    assert.ok(names.includes('lanzar_auditoria'), 'lanzar_auditoria sí, con el interruptor encendido');
    m.cleanup();
  } finally { setAutoWrite(db, false, 'test'); }
});

test('el prompt habla del panel solo cuando está conectado', async () => {
  const c = (await import('../src/auditoria_m365.js')).findAuditConnector(db);
  const text = 'Revisa la seguridad del tenant de Microsoft 365 del cliente Acme';
  const on = infraLines(db, { kind: 'ticket', agentId: 'm365', text }).join('\n');
  assert.match(on, /EL ESTADO ACTUAL DEL TENANT DE MICROSOFT 365/);
  assert.match(on, /estado_tenant/);
  assert.match(on, /más de 30 días/);
  assert.match(on, /lanzar_auditoria \(pide aprobación y tarda de 10 a 30 minutos\)/);
  assert.match(on, /estado_ejecucion/);
  assert.match(on, /CMDB/);
  assert.match(on, /nunca pidas a la persona acceso directo a Microsoft 365, Entra ID o Graph/);
  assert.ok(findInfraSources(db).auditoria?.usable);
  assert.ok(routeTopic(text).some((x) => x.topic === 'm365_estado'));
  const m = await nativeMcp({ db, vault, projectId: 'general', runId: 'r2' });
  assert.match(toolsFirstLines(db, m).join('\n'), /panel de auditorías: estado_tenant y ver_hallazgos/);
  m.cleanup();
  // «Indicar cómo hacerlo»: la elección rápida.
  assert.ok(sourcesFor(db, { text }).some((s) => s.pick === 'Usa la auditoría M365' && s.suggested.includes('estado_tenant')));

  setMcpEnabled(db, c.id, false);
  const off = infraLines(db, { kind: 'ticket', agentId: 'm365', text }).join('\n');
  assert.doesNotMatch(off, /panel de auditorías|ESTADO ACTUAL DEL TENANT/);
  const m2 = await nativeMcp({ db, vault, projectId: 'general', runId: 'r3' });
  assert.doesNotMatch(toolsFirstLines(db, m2).join('\n'), /panel de auditorías/);
  m2?.cleanup();
  assert.ok(!sourcesFor(db, { text }).some((s) => s.pick === 'Usa la auditoría M365'));
  setMcpEnabled(db, c.id, true);
});
