// Las fuentes para observar la infraestructura de los clientes (CMDB, Zabbix, NinjaOne, UniFi, phpIPAM, Plenit): se
// detectan por sus herramientas, los agentes que observan reciben su habilidad y la regla de enrutado solo con ellas
// conectadas, sin la CMDB lo dicen, lo que escriben sigue pidiendo aprobación y las mejoras se piden con «conector».
// Todo con conectores de mentira (filas en la base de datos): nunca se llama a un conector ni a un modelo de verdad.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { buildChatPrompt } from '../src/chat.js';
import { withSkillDocs, INFRA_SKILL_ID } from '../src/skill_docs.js';
import { mapExtras } from '../src/api_cerebro.js';
import { CONDITIONAL_BLOCKS } from '../src/cerebro_map.js';
import { PROMPTS } from '../src/prompts.js';
import {
  INFRA_AGENTS, bareTool, connectedSources, findInfraSources, infraLines, infraOverview, isInfraRequest, isObserveRequest, sourceOf,
} from '../src/infra_sources.js';
import { ensureInfraSkill, INFRA_SKILL_TITLE } from '../src/infra_skill.js';
import { listToolRequests, parseToolRequests, recordToolRequests, requestSpec, toolRequestsInboxItems } from '../src/hub_requests.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';

const TOOLS = {
  cmdb: ['list_customers', 'search_cis', 'get_ci', 'impact_analysis', 'ci_dependencies', 'customer_overview', 'find_ip', 'backup_overview', 'create_ci', 'log_intervention', 'create_change'],
  zabbix: ['zabbix_problems', 'zabbix_hosts', 'zabbix_events', 'zabbix_history'],
  ninjaone: ['ninja_search_devices', 'ninja_get_device_details', 'ninja_get_device_os_patches', 'ninja_create_ticket'],
  unifi: ['unifi_health', 'unifi_list_devices', 'unifi_list_clients'],
  phpipam: ['phpipam_search_address', 'phpipam_search_subnet', 'phpipam_create_address'],
  plenit: ['plenit_servidores', 'plenit_backups', 'plenit_puertos_abiertos'],
  esprinet: ['esprinet_buscar_productos', 'esprinet_pedidos'],
  holded: ['holded_list_documents', 'holded_get_contact'],
};

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-root', 'root', 'x', 'admin', 1)").run();
  return db;
}
let n = 0;
/** Un conector de la cuenta de Claude (nativo) con estas herramientas, como lo deja «Buscar en Claude Code». */
function addConnector(db, name, tools, { enabled = 1, policy = 'allow' } = {}) {
  const id = `c-${++n}`;
  const slug = name.replace(/[^A-Za-z0-9]+/g, '_');
  db.prepare("INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at) VALUES (?, ?, 'mcp', 'shared', NULL, ?, NULL, ?, 1)")
    .run(id, name, JSON.stringify({ mcp: { native: true, server: slug, slug } }), enabled);
  const ins = db.prepare("INSERT INTO mcp_tools (connector_id, name, description, read_only, destructive, input_schema, policy, decided, discovered_at) VALUES (?, ?, '', 1, 0, '{}', ?, 1, 1)");
  for (const t of tools) ins.run(id, t, policy);
  return id;
}

/* ---------------------------------------------------------------- detección */

test('cada fuente se detecta por sus herramientas, no por su nombre; Esprinet y Holded nunca', () => {
  for (const id of ['cmdb', 'zabbix', 'ninjaone', 'unifi', 'phpipam', 'plenit']) assert.equal(sourceOf(TOOLS[id]), id, id);
  assert.equal(sourceOf(TOOLS.esprinet), null);
  assert.equal(sourceOf(TOOLS.holded), null);
  assert.equal(sourceOf(['list_customers', 'search_cis']), null, 'sin get_ci no es la CMDB');
  assert.equal(sourceOf(['list_customers', 'search_cis', 'get_ci']), null, 'la CMDB necesita además impacto, dependencias o la foto del cliente');
  assert.equal(sourceOf(['estado_canales', 'listar_clientes', 'redes_huecos']), null, 'el hub de diseño no es una fuente');
  // Con el prefijo de Claude Code también.
  assert.equal(bareTool('mcp__Bandit_CMDB__get_ci'), 'get_ci');
  assert.equal(sourceOf(TOOLS.cmdb.map((t) => `mcp__Bandit_CMDB__${t}`)), 'cmdb');
  // Esprinet con herramientas que se parecen a las de la CMDB tampoco.
  assert.equal(sourceOf([...TOOLS.cmdb, 'esprinet_pedidos']), null);

  const db = freshDb();
  assert.equal(connectedSources(db).length, 0);
  addConnector(db, 'Inventario raro', TOOLS.cmdb); // se llame como se llame
  addConnector(db, 'Esprinet B2B', TOOLS.esprinet);
  addConnector(db, 'Holded (lectura)', TOOLS.holded);
  addConnector(db, 'Bandit CMDB copia', TOOLS.cmdb.slice(0, 2)); // incompleta: no es la CMDB
  const z = addConnector(db, 'Zabbix', TOOLS.zabbix, { enabled: 0 });
  const f = findInfraSources(db);
  assert.equal(f.cmdb.name, 'Inventario raro');
  assert.equal(f.cmdb.usable, true);
  assert.ok(f.cmdb.prefix.startsWith('mcp__'), f.cmdb.prefix);
  assert.deepEqual(f.cmdb.writes, ['create_ci', 'log_intervention', 'create_change']);
  assert.ok(f.cmdb.reads.includes('impact_analysis'));
  assert.equal(f.zabbix.id, z);
  assert.equal(f.zabbix.usable, false);
  assert.match(f.zabbix.reason, /inactivo/);
  assert.equal(f.unifi, null);
  assert.deepEqual(connectedSources(db).map((s) => s.source), ['cmdb']);

  const o = infraOverview(db);
  assert.equal(o.cmdb, true);
  assert.equal(o.connected, 1);
  assert.deepEqual(o.sources.map((s) => s.id), ['cmdb', 'zabbix', 'ninjaone', 'unifi', 'phpipam', 'plenit', 'auditoria']);
  assert.equal(o.sources[1].present, true);
  assert.equal(o.sources[1].connected, false);
  assert.deepEqual(o.excluded, ['Esprinet', 'Holded']);
  assert.ok(!JSON.stringify(o).includes('secret'));
});

test('qué peticiones son de infraestructura', () => {
  assert.equal(isObserveRequest('¿Qué tiene el cliente Vytrus en la CMDB?'), true);
  assert.equal(isObserveRequest('qué afecta si cae el SRV-DC01'), true);
  assert.equal(isObserveRequest('¿qué IP tiene la impresora?'), true);
  assert.equal(isObserveRequest('Revisar el backup'), false, 'un backup a secas no pide la CMDB');
  assert.equal(isObserveRequest('hola, ¿qué tengo pendiente?'), false);
  assert.equal(isInfraRequest('El backup de anoche falló'), true);
  assert.equal(isInfraRequest('La impresora no funciona'), true);
  assert.equal(isInfraRequest('Escribe un correo de felicitación'), false);
});

/* ---------------------------------------------------------------- lo que reciben los agentes */

test('la regla de enrutado: siempre a los que observan, a los demás solo si el encargo es de infraestructura', () => {
  const db = freshDb();
  // Sin fuentes: nada, salvo que se pida observar la infraestructura (dice que falta la CMDB y cómo conectarla).
  assert.deepEqual(infraLines(db, { kind: 'ticket', agentId: 'sysadmin', text: 'Revisar el backup' }), []);
  assert.deepEqual(infraLines(db, { kind: 'chat', text: 'hola, ¿qué tengo pendiente?' }), []);
  const missing = infraLines(db, { kind: 'chat', text: '¿Qué afecta si cae el servidor de ficheros de Vytrus?' }).join('\n');
  assert.match(missing, /CMDB/);
  assert.match(missing, /no está conectada en Teamit/);
  assert.match(missing, /Importar de Claude Desktop/);
  assert.doesNotMatch(missing, /Consultas clave/);

  addConnector(db, 'Bandit CMDB', TOOLS.cmdb);
  addConnector(db, 'Zabbix', TOOLS.zabbix);
  for (const id of INFRA_AGENTS.filter((a) => a !== 'it-manager')) {
    const t = infraLines(db, { kind: 'ticket', agentId: id, text: 'Cualquier cosa' }).join('\n');
    assert.match(t, /Bandit CMDB \(«Bandit CMDB»/, id);
    assert.match(t, /Zabbix/, id);
    assert.match(t, /list_customers/, id);
    assert.match(t, /Nunca supongas un dato de infraestructura/, id);
    assert.match(t, /no mezcles ni compares datos de clientes distintos/, id);
    assert.match(t, /log_intervention/, id);
    assert.match(t, /"conector": "cmdb\|zabbix/, id);
    assert.doesNotMatch(t, /no está conectada/, id);
  }
  assert.match(infraLines(db, { kind: 'chat', text: 'hola' }).join('\n'), /Si se lo encargas a un especialista/);
  // Otro agente: solo si el encargo va de infraestructura.
  assert.deepEqual(infraLines(db, { kind: 'ticket', agentId: 'auditor-seguridad', text: 'Escribe un correo' }), []);
  assert.match(infraLines(db, { kind: 'ticket', agentId: 'auditor-seguridad', text: 'El servidor SRV01 no funciona' }).join('\n'), /Infraestructura de los clientes/);
  // Diseño con el hub: leer el estado actual primero.
  assert.match(infraLines(db, { kind: 'ticket', agentId: 'arquitecto', text: 'diseña la red', design: true }).join('\n'), /Antes de diseñar en el hub, lee cómo está hoy el cliente en la CMDB/);
  assert.doesNotMatch(infraLines(db, { kind: 'ticket', agentId: 'arquitecto', text: 'diseña la red' }).join('\n'), /Antes de diseñar en el hub/);
});

test('sin la CMDB pero con otras fuentes: quien observa lo dice; con sus ajustes restringidos, no las usa', () => {
  const db = freshDb();
  const z = addConnector(db, 'Zabbix', TOOLS.zabbix);
  const t = infraLines(db, { kind: 'ticket', agentId: 'sysadmin', text: 'Cualquier cosa' }).join('\n');
  assert.match(t, /Zabbix/);
  assert.match(t, /la CMDB \(«Bandit CMDB»\), que no está conectada/);
  // Ajustes de Cerebro con una lista de herramientas sin las de Zabbix: no se le ofrece.
  const r = infraLines(db, { kind: 'ticket', agentId: 'sysadmin', text: 'Cualquier cosa', settings: { tools: ['otro:herramienta'] } }).join('\n');
  assert.doesNotMatch(r, /Infraestructura de los clientes/);
  assert.match(infraLines(db, { kind: 'ticket', agentId: 'sysadmin', text: 'Cualquier cosa', settings: { tools: [`${z}:zabbix_problems`] } }).join('\n'), /Infraestructura de los clientes/);
});

test('el chat del IT Manager recibe la regla con las fuentes conectadas', () => {
  const db = freshDb();
  const conv = { id: 'c1', project_id: 'general', created_by: 'root' };
  const before = buildChatPrompt({ db, conv, history: [], message: 'hola' });
  assert.doesNotMatch(before, /Infraestructura de los clientes/);
  addConnector(db, 'Bandit CMDB', TOOLS.cmdb);
  addConnector(db, 'UniFi', TOOLS.unifi);
  const after = buildChatPrompt({ db, conv, history: [], message: 'hola' });
  assert.match(after, /Infraestructura de los clientes/);
  assert.match(after, /UniFi Site Manager/);
});

/* ---------------------------------------------------------------- la habilidad */

test('la habilidad se siembra una vez, «siempre», y solo llega con alguna fuente conectada', () => {
  const db = freshDb();
  const attached = ensureInfraSkill(db);
  assert.deepEqual([...attached].sort(), [...INFRA_AGENTS].sort());
  assert.deepEqual(ensureInfraSkill(db), [], 'solo la primera vez');
  const doc = db.prepare('SELECT * FROM skill_docs WHERE id = ?').get(INFRA_SKILL_ID);
  assert.equal(doc.title, INFRA_SKILL_TITLE);
  for (const w of ['list_customers', 'customer_overview', 'impact_analysis', 'Zabbix', 'NinjaOne', 'phpIPAM', 'Plenit', 'log_intervention', 'create_change', 'mejora_herramienta', 'conector', 'nunca mezcles']) assert.ok(doc.body.includes(w), w);
  for (const id of INFRA_AGENTS) assert.equal(db.prepare('SELECT mode FROM agent_skill_docs WHERE agent_id = ? AND skill_id = ?').get(id, INFRA_SKILL_ID).mode, 'siempre');
  // Si una persona la quita, no vuelve.
  db.prepare('DELETE FROM agent_skill_docs WHERE agent_id = ? AND skill_id = ?').run('redes', INFRA_SKILL_ID);
  assert.deepEqual(ensureInfraSkill(db), []);

  const agent = db.prepare("SELECT * FROM agents WHERE id = 'sysadmin'").get();
  assert.doesNotMatch(withSkillDocs(db, agent).system_prompt, /Observar la infraestructura del cliente/, 'sin fuentes no llega');
  addConnector(db, 'Plenit', TOOLS.plenit);
  assert.match(withSkillDocs(db, agent).system_prompt, /## Observar la infraestructura del cliente/);
});

/* ---------------------------------------------------------------- mejoras pedidas, generalizadas */

test('```mejora_herramienta con «conector»: va a las fuentes de infraestructura, se junta y se copia como petición', () => {
  const db = freshDb();
  const cmdb = addConnector(db, 'Bandit CMDB', TOOLS.cmdb);
  const block = '```mejora_herramienta\n' + JSON.stringify([
    { conector: 'CMDB', tipo: 'analisis', falta: 'No hay forma de ver la caducidad de certificados por CI', por_que: 'No pude decir qué certificados caducan este mes', propuesta: { nombre: 'certificate_expiry', entrada: 'customer, days', salida: 'CIs con su fecha' }, ejemplo: 'certificados que caducan en 30 días' },
    { conector: 'ninja one', falta: 'Filtrar dispositivos por parche pendiente', por_que: 'Tuve que mirar los equipos uno a uno' },
    { canal: 'redes', falta: 'No hay QoS por VLAN', por_que: 'El diseño quedó sin prioridad para la voz' },
  ]) + '\n```';
  const reqs = parseToolRequests(block);
  assert.deepEqual(reqs.map((r) => [r.hub, r.channel]), [['infra', 'cmdb'], ['infra', 'ninjaone'], ['diseno', 'redes']]);
  recordToolRequests(db, reqs, { agent_id: 'sysadmin' });
  recordToolRequests(db, parseToolRequests(block).slice(0, 1), { agent_id: 'redes' });
  const list = listToolRequests(db);
  const c = list.find((r) => r.channel === 'cmdb');
  assert.equal(c.hub, 'infra');
  assert.equal(c.connector_id, cmdb);
  assert.equal(c.channel_label, 'Bandit CMDB');
  assert.equal(c.occurrences, 2, 'la misma petición se junta');
  assert.equal(list.find((r) => r.channel === 'ninjaone').channel_label, 'NinjaOne directo');
  const spec = requestSpec(db, c.id).text;
  assert.match(spec, /^Petición de mejora para el conector «Bandit CMDB» \(fuente de infraestructura/);
  assert.match(spec, /certificate_expiry/);
  assert.doesNotMatch(spec, /hub de diseño/);
  assert.doesNotMatch(spec, /^-{3,}$/m, 'sin líneas separadoras');
  // La Bandeja: un solo elemento tranquilo para administradores, con un título que no dice «hub» si hay de los dos.
  const items = toolRequestsInboxItems(db, { id: 'u-root', username: 'root' }, { admin: true });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'El equipo pide 3 mejoras para sus herramientas');
  assert.equal(items[0].interrupt, false);
});

/* ---------------------------------------------------------------- el mapa */

test('el mapa: «Fuentes de infraestructura» en los que observan y el chat; los bloques nuevos tienen su motivo', () => {
  const db = freshDb();
  ensureInfraSkill(db);
  addConnector(db, 'Bandit CMDB', TOOLS.cmdb);
  const extras = mapExtras(db);
  const sys = extras({ id: 'agente:sysadmin', kind: 'ticket', agent_id: 'sysadmin', settings_key: 'sysadmin' });
  assert.equal(sys.infra_sources.sources[0].id, 'cmdb');
  assert.equal(sys.infra_sources.sources[0].connected, true);
  assert.equal(sys.infra_sources.sources[0].allowed, true);
  assert.equal(sys.infra_sources.sources[1].connected, false);
  assert.equal(sys.infra_sources.skill, 'siempre');
  assert.ok(extras({ id: 'chat', kind: 'chat', agent_id: 'it-manager', settings_key: 'chat' }).infra_sources);
  assert.equal(extras({ id: 'agente:auditor', kind: 'ticket', agent_id: 'auditor-seguridad', settings_key: 'auditor-seguridad' }).infra_sources, null);
  for (const id of [...PROMPTS.keys()].filter((k) => k.startsWith('infra.'))) assert.ok(CONDITIONAL_BLOCKS[id], id);
});
