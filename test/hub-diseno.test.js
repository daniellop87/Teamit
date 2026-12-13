// El hub de diseño («Diseñador de Migración IT»): se detecta por sus herramientas, los agentes que diseñan reciben su
// habilidad y la regla de enrutado solo con él conectado, las escrituras siguen pidiendo aprobación y las mejoras que
// piden los agentes se juntan, se cuentan y se enseñan sin interrumpir. Todo con un hub de mentira (test/helpers/fake-hub.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { makeAccess } from '../src/access.js';
import { buildInbox } from '../src/inbox.js';
import { mockRuntime, runTicket, stripBlocks } from '../src/runner.js';
import { buildChatPrompt, parseActions, streamVisible } from '../src/chat.js';
import { defaultText, getPrompt } from '../src/prompts.js';
import { withSkillDocs } from '../src/skill_docs.js';
import { saveSettings } from '../src/agent_settings.js';
import { mapExtras } from '../src/api_cerebro.js';
import { agentMap } from '../src/cerebro_map.js';
import { discoverTools, recommendedPolicy, registerMcp, setMcpEnabled, toolsOf } from '../src/mcp/registry.js';
import { nativeMcp } from '../src/mcp/native.js';
import { scoreConnectors } from '../src/toolbudget.js';
import {
  DESIGN_AGENTS, allowHubReads, designHubLines, findDesignHub, hubConnected, isDesignRequest, isNotDesignConnector, looksLikeDesignHub,
  parseChannelStatus, refreshHubStatus,
} from '../src/design_hub.js';
import { ensureHubSkill, HUB_SKILL_TITLE } from '../src/hub_skill.js';
import {
  ingestToolRequests, listToolRequests, markRequestsSeen, parseToolRequests, recordToolRequests, requestSpec, setRequestStatus, toolRequestChatLines, toolRequestsInboxItems,
} from '../src/hub_requests.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const FAKE_HUB = join(import.meta.dirname, 'helpers', 'fake-hub.mjs');
const PASS = 'contrasena-larga-1';
const HUB_TOOLS = ['estado_canales', 'listar_clientes', 'redes_listar_proyectos', 'redes_resumen_diseno', 'redes_huecos', 'correo_leer_proyecto', 'correo_resumen_diseno', 'redes_set_vlans'];

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  return db;
}
/** Registra el hub de mentira con el nombre que se quiera, lista sus herramientas y lo activa. */
async function addHub(db, name = 'Cosas varias del equipo', env = {}) {
  const c = registerMcp(db, { name, spec: { command: process.execPath, args: [FAKE_HUB], env } });
  await discoverTools(db, null, c.id);
  setMcpEnabled(db, c.id, true);
  return c;
}
const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
const REQ = { canal: 'redes', tipo: 'herramienta', falta: 'No hay forma de definir QoS por VLAN', por_que: 'El diseño de la sede de Bilbao quedó sin prioridad para la voz', propuesta: { nombre: 'redes_set_qos', entrada: 'proyecto, vlan, clase', salida: 'la política guardada' }, ejemplo: 'VLAN 20 de voz con EF' };

/* ---------------------------------------------------------------- detección */

test('el hub se detecta por sus herramientas, no por su nombre', async () => {
  assert.equal(looksLikeDesignHub(HUB_TOOLS), true);
  assert.equal(looksLikeDesignHub(HUB_TOOLS.filter((t) => t !== 'estado_canales')), false, 'sin estado_canales no es el hub');
  assert.equal(looksLikeDesignHub(['estado_canales', 'redes_resumen_diseno']), false, 'con un solo canal no basta');
  assert.equal(looksLikeDesignHub(['estado_canales', 'foo_resumen_diseno', 'bar_huecos']), false, 'los canales tienen que ser los del hub');

  const db = freshDb();
  assert.equal(findDesignHub(db), null);
  // Un conector que se llama como el hub pero no tiene sus herramientas no lo es.
  registerMcp(db, { name: 'Diseñador de Migración IT (toda la aplicación)', spec: { command: process.execPath, args: [join(import.meta.dirname, 'helpers', 'fake-mcp.mjs')] } });
  const c = await addHub(db);
  const hub = findDesignHub(db);
  assert.equal(hub.id, c.id);
  assert.equal(hub.name, 'Cosas varias del equipo');
  assert.equal(hub.usable, true);
  assert.deepEqual(hub.channels, ['infra', 'correo', 'intune', 'backup', 'cloud', 'ficheros', 'redes', 'mapas', 'tenants', 'grupos']);
  assert.ok(hub.prefix.startsWith('mcp__'), hub.prefix);
  // Inactivo: se ve, pero no se puede usar.
  setMcpEnabled(db, c.id, false);
  assert.equal(findDesignHub(db).usable, false);
  assert.equal(hubConnected(db), false);
});

test('IntuneHub, SP Migrator y SP Permisos nunca son el hub de diseño', async () => {
  for (const name of ['IntuneHub', 'Intune Hub (Bandit)', 'SP Migrator (Bandit)', 'SP_Permisos', 'sp-permisos']) assert.equal(isNotDesignConnector({ name, config: '{}' }), true, name);
  assert.equal(isNotDesignConnector({ name: 'Diseñador de Migración IT', config: '{}' }), false);
  const db = freshDb();
  // Aunque tuviera las mismas herramientas, un conector de esos no cuenta como diseño.
  await addHub(db, 'IntuneHub');
  assert.equal(findDesignHub(db), null);
  const text = defaultText('hub.excluidos');
  for (const n of ['IntuneHub', 'SP Migrator', 'SP Permisos']) assert.ok(text.includes(n), n);
});

test('peticiones de diseño', () => {
  for (const t of ['Diseña la red de la oficina', 'diseñar el backup', 'Necesito un plan de migración de correo', 'propuesta técnica para Intune', 'Estudio técnico del CPD', 'revisar la arquitectura', 'haz el diagrama de red']) assert.equal(isDesignRequest(t), true, t);
  for (const t of ['El backup de anoche falló', 'reinicia el servidor', 'quién es el arquitecto']) assert.equal(isDesignRequest(t), false, t);
});

/* ---------------------------------------------------------------- habilidad y enrutado */

test('la habilidad y la regla del hub llegan a los que diseñan solo con el hub conectado', async () => {
  const db = freshDb();
  const attached = ensureHubSkill(db);
  assert.deepEqual(attached.sort(), DESIGN_AGENTS.filter((id) => db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id)).sort());
  assert.ok(attached.includes('arquitecto') && attached.includes('redes') && attached.includes('it-manager'));
  assert.equal(db.prepare("SELECT mode FROM agent_skill_docs WHERE agent_id = 'redes' AND skill_id = 'hab-hub-diseno'").get().mode, 'siempre');
  // Una sola vez: si una persona la quita, no vuelve.
  db.prepare("DELETE FROM agent_skill_docs WHERE agent_id = 'sysadmin'").run();
  assert.deepEqual(ensureHubSkill(db), []);
  assert.equal(db.prepare("SELECT 1 FROM agent_skill_docs WHERE agent_id = 'sysadmin'").get(), undefined);

  const sys = (id) => withSkillDocs(db, db.prepare('SELECT * FROM agents WHERE id = ?').get(id)).system_prompt;
  const lines = (o) => designHubLines(db, o).join('\n');
  // Sin hub: ni habilidad ni regla (los prompts quedan como antes).
  assert.ok(!sys('redes').includes(HUB_SKILL_TITLE));
  assert.equal(lines({ kind: 'chat', text: 'hola' }), '');
  assert.equal(lines({ kind: 'ticket', agentId: 'redes', text: 'El backup falló' }), '');
  // Sin hub y piden un diseño: lo dice y explica cómo conectarlo.
  const off = lines({ kind: 'ticket', agentId: 'redes', text: 'Diseña la red de Bilbao' });
  assert.ok(off.includes('no está conectado') && off.includes('Integraciones'), off);
  assert.ok(off.includes('No improvises'));

  await addHub(db);
  assert.ok(sys('redes').includes(`## ${HUB_SKILL_TITLE}`));
  assert.ok(sys('arquitecto').includes('estado_canales'));
  assert.ok(!sys('soporte-n1').includes(HUB_SKILL_TITLE), 'quien no diseña no lleva la habilidad');
  const chat = lines({ kind: 'chat', text: 'hola' });
  assert.ok(chat.includes('se hace EN el hub') && chat.includes('«Cosas varias del equipo»'), chat);
  assert.ok(lines({ kind: 'ticket', agentId: 'redes', text: 'El backup falló' }).includes('se hace EN el hub'));
  assert.equal(lines({ kind: 'ticket', agentId: 'soporte-n1', text: 'No imprime la impresora' }), '', 'quien no diseña, solo si el encargo es de diseño');
  assert.ok(lines({ kind: 'ticket', agentId: 'soporte-n1', text: 'Diseña la wifi del almacén' }).includes('se hace EN el hub'));
  for (const id of ['hub.excluidos', 'hub.escrituras', 'hub.mejoras.formato']) assert.ok(chat.includes(defaultText(id)), id);

  // Con la lista de herramientas restringida sin el hub, no se le enruta allí (no podría usarlo).
  const keys = toolsOf(db, findDesignHub(db).id).filter((t) => t.policy !== 'off').map((t) => `${findDesignHub(db).id}:${t.name}`);
  saveSettings(db, 'redes', { tools: [] }, { author: 'root', user: 'root', via: 'ui' });
  assert.equal(lines({ kind: 'ticket', agentId: 'redes', text: 'El backup falló', settings: { tools: [] } }), '');
  saveSettings(db, 'redes', { tools: keys.slice(0, 3) }, { author: 'root', user: 'root', via: 'ui' });
  assert.ok(lines({ kind: 'ticket', agentId: 'redes', text: 'x', settings: { tools: keys.slice(0, 3) } }).includes('se hace EN el hub'));
});

test('los prompts de verdad mandan el diseño al hub (ticket y chat)', async () => {
  const db = freshDb();
  ensureHubSkill(db);
  await addHub(db);
  let seen = null;
  const rt = async (prompt, agent, ctx) => { seen = { prompt, system: agent.system_prompt }; return mockRuntime(prompt, agent, ctx); };
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES ('t1', 'Diseña la red de la sede de Bilbao', 'Dos plantas, voz y wifi de invitados.', 'todo', 'medium', 'redes', 'general', 1, 1)").run();
  await runTicket(db, rt, 't1');
  assert.ok(seen.prompt.includes(getPrompt(db, 'hub.enrutar.tickets', { conector: 'Cosas varias del equipo', prefijo: findDesignHub(db).prefix, canales: findDesignHub(db).channels.join(', ') })));
  assert.ok(seen.system.includes(HUB_SKILL_TITLE) && seen.system.includes('redes_generar_diagrama'));

  const conv = { id: 'c1', project_id: 'general', created_by: 'root' };
  const p = buildChatPrompt({ db, conv, history: [], message: 'Hazme una propuesta técnica para migrar el correo', catalog: [] });
  assert.ok(p.includes('Todo diseño, plan o propuesta') && p.includes('IntuneHub, SP Migrator y SP Permisos NO son herramientas de diseño'));
});

/* ---------------------------------------------------------------- escrituras: como antes */

test('lo que escribe en el hub sigue pidiendo aprobación', async () => {
  const db = freshDb();
  const c = await addHub(db, 'Hub', { FAKE_HUB: 'noannot' });
  const pol = (n) => toolsOf(db, c.id).find((t) => t.name === n).policy;
  // La clasificación de siempre (por el nombre, al no declarar nada): consultas solas, el resto con aprobación.
  assert.equal(pol('estado_canales'), 'allow');
  assert.equal(pol('redes_listar_proyectos'), 'allow');
  assert.equal(pol('redes_leer_proyecto'), 'allow');
  for (const n of ['redes_set_plan', 'redes_nueva_version', 'vincular_cliente', 'redes_eliminar_items', 'redes_crear_proyecto']) assert.equal(pol(n), 'approve', n);
  // Sin el interruptor de escritura, el agente no tiene las de escribir: las propone y decide una persona.
  const mcp = await nativeMcp({ db, projectId: 'general', write: true });
  const hubSrv = mcp.servers.find((s) => s.id === c.id);
  assert.ok(hubSrv.tools.some((t) => t.name === 'estado_canales'));
  assert.ok(!hubSrv.tools.some((t) => t.name.includes('_set_') || t.name.endsWith('_nueva_version')));
  assert.equal(recommendedPolicy({ name: 'redes_resumen_diseno' }), 'approve', 'sin verbo de consulta, como antes');
  // «Dejarlas como consulta» (un administrador): solo las que leen; las de escribir no se tocan.
  const r = allowHubReads(db, { actor: 'user:root' });
  assert.ok(r.changed.includes('redes_resumen_diseno') && r.changed.includes('redes_huecos') && r.changed.includes('correo_enums'));
  assert.equal(pol('redes_resumen_diseno'), 'allow');
  for (const n of ['redes_set_plan', 'redes_nueva_version', 'redes_eliminar_items', 'redes_asignar_cliente', 'vincular_cliente']) assert.equal(pol(n), 'approve', n);
  assert.ok(defaultText('hub.escrituras').includes('una persona lo aprueba'));
});

/* ---------------------------------------------------------------- estado de los canales */

test('estado_canales y los diseños por canal, en caché', async () => {
  const db = freshDb();
  await addHub(db, 'Hub', { FAKE_HUB: 'down' });
  const st = await refreshHubStatus(db, null, { actor: 'test' });
  assert.equal(st.error, null);
  const ch = Object.fromEntries(st.channels.map((c) => [c.id, c]));
  assert.equal(ch.infra.ok, true);
  assert.equal(ch.redes.ok, false);
  assert.equal(ch.redes.detail, 'sin conexión');
  assert.equal(ch.redes.projects, 2);
  assert.equal(ch.correo.projects, 1);
  assert.equal(ch.cloud.projects, 0);
  assert.deepEqual(parseChannelStatus('infra: ok\nredes: caído', ['correo']).map((c) => [c.id, c.ok]), [['infra', true], ['correo', null], ['redes', false]]);
});

/* ---------------------------------------------------------------- mejoras pedidas */

test('```mejora_herramienta: se valida, se juntan las parecidas y se cuentan', () => {
  const db = freshDb();
  const bad = [{ canal: 'redes', falta: '' }, { falta: 'algo que falta', por_que: '' }, 'texto', null];
  const out = `Hecho.\n${block('mejora_herramienta', [REQ, ...bad, { ...REQ, canal: 'inventado', falta: 'Un análisis de capacidad del enlace WAN', propuesta: { nombre: 'Con Espacios!' } }])}`;
  const parsed = parseToolRequests(out);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].channel, 'redes');
  assert.equal(parsed[0].suggestion.nombre, 'redes_set_qos');
  assert.equal(parsed[1].channel, 'general', 'un canal que no existe va a «general»');
  assert.equal(parsed[1].suggestion.nombre, undefined, 'un nombre no válido se descarta');
  // Un objeto suelto también vale; más de 3, se recortan.
  assert.equal(parseToolRequests('```mejora_herramienta\n' + JSON.stringify(REQ) + '\n```').length, 1);
  assert.equal(parseToolRequests(block('mejora_herramienta', Array.from({ length: 6 }, (_, i) => ({ ...REQ, falta: `Cosa distinta número ${i} que falta` })))).length, 3);
  assert.equal(stripBlocks(out), 'Hecho.', 'no se queda en el comentario del ticket');

  ingestToolRequests(db, block('mejora_herramienta', [REQ]), { agent_id: 'redes', ticket_id: null, project_id: 'general' });
  // Lo mismo dicho con otras palabras pero la misma herramienta propuesta: se junta.
  ingestToolRequests(db, block('mejora_herramienta', [{ ...REQ, falta: 'Falta QoS', por_que: 'En Madrid la voz va mal', propuesta: { nombre: 'redes_set_qos' } }]), { agent_id: 'arquitecto', conversation_id: 'c9' });
  // Casi las mismas palabras, sin propuesta: también.
  ingestToolRequests(db, block('mejora_herramienta', [{ canal: 'redes', falta: 'No hay forma de definir la QoS por VLAN', por_que: 'Otra sede sin prioridad para la voz' }]), { agent_id: 'it-manager' });
  // Otro canal: otra petición.
  ingestToolRequests(db, block('mejora_herramienta', [{ canal: 'backup', tipo: 'valor', falta: 'Falta el destino «Wasabi» en backup_enums', por_que: 'No se pudo elegir el destino del cliente' }]), { agent_id: 'backups-monitor' });
  const list = listToolRequests(db);
  assert.equal(list.length, 2);
  const qos = list.find((r) => r.channel === 'redes');
  assert.equal(qos.occurrences, 3);
  assert.equal(qos.sightings.length, 3);
  assert.deepEqual(qos.agents.sort(), ['Arquitecto', 'IT Manager', 'Redes']);
  assert.equal(qos.suggestion.entrada, 'proyecto, vlan, clase');
  assert.equal(qos.status, 'nueva');
  assert.equal(list.find((r) => r.channel === 'backup').kind, 'valor');
  // Estados y la petición lista para pegar (sin líneas separadoras).
  assert.throws(() => setRequestStatus(db, qos.id, 'rara', 'root'), /estado/);
  assert.equal(setRequestStatus(db, qos.id, 'aceptada', 'root').status, 'aceptada');
  const spec = requestSpec(db, qos.id).text;
  assert.ok(spec.includes('redes_set_qos') && spec.includes('Pedida 3 veces') && spec.includes('Por qué importa'), spec);
  assert.ok(!/^\s*(-{3,}|\*{3,}|_{3,})\s*$/m.test(spec), 'sin líneas separadoras');
  // Una hecha que se vuelve a pedir es una petición nueva.
  setRequestStatus(db, qos.id, 'hecha', 'root');
  ingestToolRequests(db, block('mejora_herramienta', [REQ]), { agent_id: 'redes' });
  assert.equal(listToolRequests(db).filter((r) => r.channel === 'redes').length, 2);
});

test('la Bandeja: un solo elemento tranquilo, tuyo, y solo para administradores', async () => {
  const db = freshDb();
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  const root = db.prepare("SELECT * FROM users WHERE username = 'root'").get();
  const ana = db.prepare("SELECT * FROM users WHERE username = 'ana'").get();
  const before = buildInbox(db, root, makeAccess(db, root));
  assert.ok(!before.items.some((i) => i.kind === 'mejoras_hub'));
  ingestToolRequests(db, block('mejora_herramienta', [REQ, { canal: 'grupos', falta: 'Simular reglas con atributos de extensión', por_que: 'Las reglas por centro de coste no se pudieron probar' }]), { agent_id: 'm365' });
  const inbox = buildInbox(db, root, makeAccess(db, root));
  const it = inbox.items.find((i) => i.kind === 'mejoras_hub');
  assert.ok(it);
  assert.equal(it.title, 'El equipo pide 2 mejoras para el hub de diseño');
  assert.equal(it.severity, 'info');
  assert.equal(it.quiet, true);
  assert.equal(it.interrupt, false);
  assert.equal(it.scope, 'mine');
  assert.equal(it.belongs_to, 'Tú');
  assert.equal(inbox.counts.waiting, before.counts.waiting, 'no cuenta como algo que te espera');
  assert.ok(!buildInbox(db, ana, makeAccess(db, ana)).items.some((i) => i.kind === 'mejoras_hub'), 'a quien no administra, no');
  // Visto: desaparece hasta que el equipo pide algo nuevo.
  const t0 = Date.now() + 1000;
  markRequestsSeen(db, root, t0);
  assert.equal(toolRequestsInboxItems(db, root, makeAccess(db, root)).length, 0);
  recordToolRequests(db, parseToolRequests(block('mejora_herramienta', [{ canal: 'cloud', falta: 'Precios de reservas a 3 años', por_que: 'El coste de la landing zone salió alto' }])), { agent_id: 'arquitecto' }, t0 + 10);
  const again = toolRequestsInboxItems(db, root, makeAccess(db, root));
  assert.equal(again.length, 1);
  assert.equal(again[0].title, 'El equipo pide 3 mejoras para el hub de diseño');
});

test('el chat: el bloque no se enseña, se guarda, y el IT Manager solo las menciona si vienen al caso', () => {
  const db = freshDb();
  const out = `Te lo dejo en el hub.\n${block('mejora_herramienta', [REQ])}`;
  assert.equal(streamVisible(out).trim(), 'Te lo dejo en el hub.');
  assert.equal(parseActions(db, out, []).visible, 'Te lo dejo en el hub.');
  ingestToolRequests(db, out, { agent_id: 'it-manager', conversation_id: 'c1' });
  assert.equal(toolRequestChatLines(db, { message: '¿qué tal el backup?', admin: true }).length, 0, 'fuera de tema, nada');
  assert.equal(toolRequestChatLines(db, { message: 'Diseña la red de Bilbao', admin: false }).length, 0, 'solo a administradores');
  const lines = toolRequestChatLines(db, { message: 'Diseña la red de Bilbao', admin: true }).join('\n');
  assert.ok(lines.includes('No hay forma de definir QoS por VLAN') && lines.includes('solo si tienen que ver'), lines);
});

test('una petición de diseño pone al hub entre los conectores que se entregan', () => {
  const db = freshDb();
  const servers = [
    { id: 'hub', name: 'Cosas', tools: HUB_TOOLS.map((name) => ({ name })) },
    { id: 'cmdb', name: 'CMDB', tools: [{ name: 'buscar' }] },
  ];
  const s = (text) => Object.fromEntries(scoreConnectors(db, servers, { text }).map((x) => [x.id, x.score]));
  assert.ok(s('Diseña la red de la oficina').hub >= 20);
  assert.equal(s('reinicia el servidor').hub, 0);
});

/* ---------------------------------------------------------------- Cerebro y Diseños */

test('el mapa de Cerebro enseña el hub en «Qué le afecta» de los que diseñan', async () => {
  const db = freshDb();
  ensureHubSkill(db);
  const extras0 = mapExtras(db);
  assert.equal(extras0({ id: 'chat', kind: 'chat', agent_id: 'it-manager', settings_key: 'chat' }).design_hub.connected, false);
  await addHub(db);
  const extras = mapExtras(db);
  const chat = extras({ id: 'chat', kind: 'chat', agent_id: 'it-manager', settings_key: 'chat' }).design_hub;
  assert.equal(chat.connected, true);
  assert.equal(chat.name, 'Cosas varias del equipo');
  assert.equal(chat.allowed, true);
  assert.equal(chat.skill, 'siempre');
  assert.equal(extras({ id: 'agente:redes', kind: 'ticket', agent_id: 'redes', settings_key: 'redes' }).design_hub.connected, true);
  assert.equal(extras({ id: 'agente:soporte-n1', kind: 'ticket', agent_id: 'soporte-n1', settings_key: 'soporte-n1' }).design_hub, null);
  // El mapa de verdad (proceso aparte): los bloques del hub llegan al chat y a los que diseñan.
  const m = await agentMap(db, extras, { fresh: true });
  const ids = (id) => m.entries.find((e) => e.id === id).blocks.map((b) => b.id);
  assert.ok(ids('chat').includes('hub.enrutar.chat'), ids('chat').join(', '));
  assert.ok(ids('agente:redes').includes('hub.enrutar.tickets'));
  assert.ok(!ids('agente:soporte-n1').includes('hub.enrutar.tickets'));
  assert.ok(m.entries.find((e) => e.id === 'agente:redes').skills.some((k) => k.id === 'hab-hub-diseno'));
});

test('API: Diseños enseña el hub; las mejoras, solo a administradores', async () => {
  const db = freshDb();
  for (const [u, r] of [['root', 'admin'], ['ana', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  const server = createApp({ db, vault: null, runtime: mockRuntime, settings: { runtime: 'mock' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (username) => {
    let cookie = '';
    const call = async (method, path, body) => {
      const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    await call('POST', '/api/auth/login', { username, password: PASS });
    return call;
  };
  try {
    const root = await login('root');
    const ana = await login('ana');
    let d = (await root('GET', '/api/design-hub')).data;
    assert.equal(d.connected, false);
    assert.equal(d.how_to_connect.length, 3);
    await addHub(db);
    d = (await root('GET', '/api/design-hub')).data;
    assert.equal(d.connected, true);
    assert.equal(d.channels.filter((c) => c.present).length, 10);
    assert.ok(Array.isArray(d.agents) && d.agents.some((a) => a.id === 'redes' && a.allowed));
    assert.equal((await ana('GET', '/api/design-hub')).data.agents, undefined, 'a un miembro no se le enseñan los ajustes');
    assert.equal((await ana('POST', '/api/design-hub/refresh')).status, 403);
    const r = await root('POST', '/api/design-hub/refresh');
    assert.equal(r.status, 200);
    assert.equal(r.data.channels.find((c) => c.id === 'redes').projects, 2);

    ingestToolRequests(db, block('mejora_herramienta', [REQ]), { agent_id: 'redes' });
    assert.equal((await ana('GET', '/api/tool-requests')).status, 403);
    const list = (await root('GET', '/api/tool-requests')).data.requests;
    assert.equal(list.length, 1);
    assert.equal((await root('PATCH', `/api/tool-requests/${list[0].id}`, { status: 'descartada' })).data.status, 'descartada');
    assert.ok((await root('GET', `/api/tool-requests/${list[0].id}/spec`)).data.text.includes('redes_set_qos'));
    assert.equal((await root('POST', '/api/tool-requests/seen')).status, 200);
    assert.equal((await root('GET', '/api/cerebro')).data.tool_requests, 0);
  } finally {
    server.worker.shutdown(100); server.closeAllConnections(); server.close();
  }
});
