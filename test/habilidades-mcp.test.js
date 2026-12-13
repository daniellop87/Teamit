// «Teamit · Habilidades»: el MCP para rellenar y analizar desde Claude Desktop las habilidades de las personas y de los
// agentes (/mcp/habilidades), su seguridad (solo administradores, solo este equipo, su propio código, tope de
// peticiones), las escrituras (validan, devuelven el diff y quedan auditadas), el análisis con datos sembrados y la
// conexión con Claude Desktop (botón, puente y script), siempre con una configuración de prueba en una carpeta temporal.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { mockRuntime } from '../src/runner.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { createPerson } from '../src/people.js';
import { handleHabilidadesMcp, HABILIDADES_TOOLS, RATE_PER_MIN, overLimit, resetLimits } from '../src/habilidades_mcp.js';
import { tokenKey } from '../src/mcp_tokens.js';
import { BRIDGE_PATH, bridgeEntry, connectClaudeDesktop, mergeDesktopConfig } from '../src/claude_desktop.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const TMP = mkdtempSync(join(tmpdir(), 'teamit-hab-'));
const CONFIG = join(TMP, 'claude', 'claude_desktop_config.json');
// El servidor de prueba guarda el código junto a «su» base de datos: una carpeta temporal, nunca la de verdad.
const saved = { db: process.env.TEAMIT_DB, cfg: process.env.TEAMIT_CLAUDE_DESKTOP_CONFIG };
process.env.TEAMIT_DB = join(TMP, 'data', 'teamit.db');
process.env.TEAMIT_CLAUDE_DESKTOP_CONFIG = CONFIG;

let db, server, base, root, ana, marta, luis, eva;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  // El equipo de ejemplo: habilidades, clientes y lo que dice Gestión.
  marta = createPerson(db, { name: 'Marta Gil', level: 'senior', gestion_id: '42', gestion_name: 'Marta Gil', clients: ['Vytrus'], skills: [{ name: 'Microsoft 365', level: 'experto' }, { name: 'Redes', level: 'intermedio' }] });
  luis = createPerson(db, { name: 'Luis Pérez', level: 'N2', skills: [{ name: 'Veeam', level: 'avanzado' }, { name: 'Fortinet', level: 'basico' }] });
  eva = createPerson(db, { name: 'Eva Ruiz', level: 'N1', clients: ['Acme'] });
  const insight = (id, data) => db.prepare('INSERT INTO team_people_insights (person_id, months, data, error, refreshed_at) VALUES (?, 6, ?, \'\', 1)').run(id, JSON.stringify(data));
  insight(marta, { total: 30, resolved: 28, open: 9, categories: [{ name: 'Microsoft 365', count: 20 }, { name: 'Fortinet', count: 6 }], clients: [{ name: 'Vytrus', count: 12 }], typical_level: 'N2' });
  insight(luis, { total: 20, resolved: 18, open: 2, categories: [{ name: 'Backup', count: 12 }, { name: 'Fortinet', count: 8 }], clients: [{ name: 'Acme', count: 5 }], typical_level: 'N2' });
  insight(eva, { total: 10, resolved: 9, open: 1, categories: [{ name: 'Impresoras', count: 7 }, { name: 'Fortinet', count: 3 }], clients: [], typical_level: 'N1' });
  server = createApp({ db, runtime: mockRuntime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root');
  ana = await login('ana');
});
after(() => {
  server.worker.shutdown(100); server.closeAllConnections(); server.close();
  for (const [k, v] of [['TEAMIT_DB', saved.db], ['TEAMIT_CLAUDE_DESKTOP_CONFIG', saved.cfg]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(TMP, { recursive: true, force: true });
});

async function login(username) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, text, data: text ? JSON.parse(text) : null };
  };
  await call('POST', '/api/auth/login', { username, password: PASS });
  return { call };
}

async function mcp(token, body, { headers = {} } = {}) {
  const res = await fetch(`${base}/mcp/habilidades`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, data: text ? JSON.parse(text) : null };
}
let token = null;
/** Conecta como lo haría el botón y lee el código del fichero (como el puente). */
async function connect() {
  const r = await root.call('POST', '/api/cerebro/mcp/desktop', { grupo: 'habilidades' });
  assert.equal(r.status, 200, r.text);
  token = readFileSync(r.data.result.token_file, 'utf8').trim();
  return r;
}
async function tool(name, args) {
  const r = await mcp(token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.status, 200, r.text);
  const res = r.data.result;
  return { error: res.isError ? res.content[0].text : null, data: res.isError ? null : JSON.parse(res.content[0].text) };
}
const desktopEvents = () => db.prepare("SELECT actor, type, entity_id, detail FROM events WHERE actor = 'mcp:claude-desktop' OR detail LIKE '%Claude Desktop (MCP)%' ORDER BY rowid").all();

/* ---------------------------------------------------------------- esquemas */

test('las herramientas: nombres, esquemas cerrados y las que escriben piden el «sí»', () => {
  const names = HABILIDADES_TOOLS.map((t) => t.name);
  assert.deepEqual(names, ['listar_personas', 'ver_persona', 'ver_habilidades_persona', 'fijar_habilidades_persona', 'sugerencias_habilidades', 'fijar_nivel_persona', 'fijar_disponibilidad',
    'listar_agentes', 'ver_habilidades_agente', 'asignar_habilidad_agente', 'quitar_habilidad_agente', 'crear_habilidad', 'editar_habilidad', 'activar_version',
    'matriz_habilidades', 'huecos_habilidades', 'cobertura_cliente', 'recomendar_formacion', 'quien_puede']);
  for (const t of HABILIDADES_TOOLS) {
    assert.ok(t.description.length > 40, t.name);
    assert.equal(t.inputSchema.type, 'object', t.name);
    assert.equal(t.inputSchema.additionalProperties, false, t.name);
    for (const r of t.inputSchema.required) assert.ok(t.inputSchema.properties[r], `${t.name}: ${r}`);
  }
  for (const n of ['fijar_habilidades_persona', 'fijar_nivel_persona', 'fijar_disponibilidad', 'asignar_habilidad_agente', 'quitar_habilidad_agente', 'crear_habilidad']) {
    const t = HABILIDADES_TOOLS.find((x) => x.name === n);
    assert.match(t.description, /solo_ver/, n);
    assert.match(t.description, /«sí»/, n);
    assert.ok(t.inputSchema.properties.solo_ver, n);
  }
  assert.match(HABILIDADES_TOOLS.find((x) => x.name === 'activar_version').description, /«sí»/);
  assert.match(HABILIDADES_TOOLS.find((x) => x.name === 'editar_habilidad').description, /BORRADOR/);
});

/* ---------------------------------------------------------------- seguridad */

test('solo administradores: un miembro recibe 403 al conectar, ver o revocar', async () => {
  for (const m of ['GET', 'POST', 'DELETE']) assert.equal((await ana.call(m, '/api/cerebro/mcp/desktop', m === 'POST' ? {} : undefined)).status, 403, m);
  assert.equal(existsSync(CONFIG), false, 'un miembro no toca la configuración');
});

test('el MCP: sin código, con otro código, desde fuera, con otro origen o si deja de ser administrador, se rechaza', async () => {
  assert.equal((await mcp(null, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await mcp('tmh_codigo-que-no-existe-000000000000', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  const cerebro = (await root.call('POST', '/api/cerebro/mcp/token')).data.token;
  assert.equal((await mcp(cerebro, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401, 'el código de Cerebro no vale aquí');
  await connect();
  assert.equal((await mcp(token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  assert.equal((await mcp(token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: 'https://evil.example' } })).status, 403);
  let status = 0;
  const res = { writeHead: (s) => { status = s; }, end: () => {} };
  await handleHabilidadesMcp(db, { socket: { remoteAddress: '192.168.1.20' }, headers: { authorization: `Bearer ${token}` }, method: 'POST' }, res, new URL('http://x/mcp/habilidades'));
  assert.equal(status, 403);
  db.prepare("UPDATE users SET role = 'member' WHERE username = 'root'").run();
  assert.equal((await mcp(token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  db.prepare("UPDATE users SET role = 'admin' WHERE username = 'root'").run();
  // initialize y tools/list
  const init = await mcp(token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.data.result.serverInfo.title, 'Teamit · Habilidades');
  assert.equal((await mcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).data.result.tools.length, HABILIDADES_TOOLS.length);
});

test('tope de peticiones por código: 429 al pasarse', async () => {
  if (!token) await connect();
  resetLimits();
  const key = tokenKey(token);
  for (let i = 0; i < RATE_PER_MIN; i++) overLimit(key);
  const r = await mcp(token, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(r.status, 429);
  assert.match(r.text, /por minuto/);
  resetLimits();
  assert.equal(overLimit('otra', 0, 2), false);
  assert.equal(overLimit('otra', 1, 2), false);
  assert.equal(overLimit('otra', 2, 2), true);
  assert.equal(overLimit('otra', 70_000, 2), false, 'pasado el minuto, vuelve a dejar');
  resetLimits();
});

/* ---------------------------------------------------------------- escrituras */

test('fijar_habilidades_persona: valida (todo o nada), enseña el diff con solo_ver y audita al escribir', async () => {
  if (!token) await connect();
  const before = (await tool('ver_habilidades_persona', { persona: 'Luis Pérez' })).data.habilidades;
  for (const [cambios, re] of [
    [[{ accion: 'anadir', nombre: 'Proxmox', nivel: 7 }], /de 1 a 5/],
    [[{ accion: 'anadir', nombre: 'Proxmox' }], /hace falta su «nivel»/],
    [[{ accion: 'volar', nombre: 'Proxmox', nivel: 3 }], /accion/],
    [[{ accion: 'quitar', nombre: 'Kubernetes' }], /no tiene «Kubernetes»/],
    [[{ accion: 'anadir', nombre: 'Proxmox', nivel: 3 }, { accion: 'actualizar', nombre: 'Kubernetes', nivel: 2 }], /no tiene «Kubernetes»/],
  ]) {
    const r = await tool('fijar_habilidades_persona', { persona: 'Luis Pérez', cambios });
    assert.match(r.error, re);
  }
  assert.deepEqual((await tool('ver_habilidades_persona', { persona: 'Luis Pérez' })).data.habilidades, before, 'nada escrito');
  // Argumentos de más o del tipo equivocado: también se rechazan.
  assert.match((await tool('fijar_habilidades_persona', { persona: 'Luis', cambios: [], otro: 1 })).error, /no es un argumento/);
  assert.match((await tool('fijar_nivel_persona', { persona: 'Luis', nivel: 'jefe' })).error, /es uno de/);

  const cambios = [{ accion: 'anadir', nombre: 'Proxmox', nivel: 4, evidencia: 'Migró 3 clústeres en 2026' }, { accion: 'actualizar', nombre: 'Fortinet', nivel: 3, notas: 'NSE4 en curso' }, { accion: 'quitar', nombre: 'Veeam' }];
  const dry = (await tool('fijar_habilidades_persona', { persona: 'Luis Pérez', cambios, solo_ver: true })).data;
  assert.equal(dry.escrito, false);
  assert.equal(dry.diff.length, 3);
  assert.match(dry.siguiente, /«sí»/);
  assert.deepEqual((await tool('ver_habilidades_persona', { persona: 'Luis Pérez' })).data.habilidades, before, 'solo_ver no escribe');
  const n0 = desktopEvents().length;
  const done = (await tool('fijar_habilidades_persona', { persona: 'Luis Pérez', cambios })).data;
  assert.equal(done.escrito, true);
  assert.deepEqual(done.diff.map((d) => [d.habilidad, d.accion]), [['Proxmox', 'anadir'], ['Fortinet', 'actualizar'], ['Veeam', 'quitar']]);
  assert.equal(done.diff[0].antes, null);
  assert.match(done.diff[0].despues, /Proxmox · nivel 4 · evidencia: Migró 3 clústeres/);
  assert.match(done.diff[1].antes, /nivel 2/);
  const now = (await tool('ver_habilidades_persona', { persona: luis })).data.habilidades;
  assert.deepEqual(now.map((s) => [s.nombre, s.nivel]), [['Fortinet', 3], ['Proxmox', 4]]);
  assert.equal(now[0].notas, 'NSE4 en curso');
  assert.equal(now[0].nivel_texto, 'intermedio', 'el nivel de siempre sigue cuadrando para Equipo humano');
  const ev = desktopEvents().slice(n0);
  assert.ok(ev.some((e) => e.type === 'person_skills_set' && JSON.parse(e.detail).author === 'Claude Desktop (MCP)' && JSON.parse(e.detail).on_behalf_of === 'root'), JSON.stringify(ev));
  assert.ok(ev.some((e) => e.type === 'person_updated' && e.actor === 'mcp:claude-desktop'));
});

test('fijar_nivel_persona y fijar_disponibilidad: validan, devuelven el diff y auditan', async () => {
  if (!token) await connect();
  const lv = (await tool('fijar_nivel_persona', { persona: 'Eva', nivel: 'N2' })).data;
  assert.deepEqual(lv.diff, [{ campo: 'nivel', antes: 'N1', despues: 'N2' }]);
  assert.equal(lv.escrito, true);
  assert.equal((await tool('ver_persona', { persona: eva })).data.nivel, 'N2');
  for (const [args, re] of [[{ desde: '25:00' }, /HH:MM/], [{ dias: [0, 8] }, /del 1 \(lunes\)/], [{ desde: '18:00', hasta: '09:00' }, /antes que/], [{ ausencias: [{ desde: '2026-13-45x' }] }, /AAAA-MM-DD/], [{ ausencias: [{ desde: '2026-12-20', hasta: '2026-12-10' }] }, /anterior/]]) {
    assert.match((await tool('fijar_disponibilidad', { persona: 'Eva', ...args })).error, re);
  }
  const d = (await tool('fijar_disponibilidad', { persona: 'Eva', dias: [1, 2, 3, 4], desde: '08:00', hasta: '15:00', ausencias: [{ desde: '2026-12-24', hasta: '2026-12-31', motivo: 'Vacaciones' }], solo_ver: true })).data;
  assert.equal(d.escrito, false);
  assert.match(d.diff, /08:00/);
  const w = (await tool('fijar_disponibilidad', { persona: 'Eva', dias: [1, 2, 3, 4], desde: '08:00', hasta: '15:00', ausencias: [{ desde: '2026-12-24', hasta: '2026-12-31', motivo: 'Vacaciones' }] })).data;
  assert.equal(w.escrito, true);
  assert.deepEqual(w.despues.dias, [1, 2, 3, 4]);
  assert.deepEqual(w.despues.ausencias, ['2026-12-24 a 2026-12-31 (Vacaciones)']);
  const types = desktopEvents().map((e) => e.type);
  assert.ok(types.includes('person_level_set') && types.includes('person_availability_set'));
});

test('agentes: competencias y guías de Cerebro (las guías cambian por borrador y se activan aparte)', async () => {
  if (!token) await connect();
  const agents = (await tool('listar_agentes', {})).data;
  assert.ok(agents.some((a) => a.id === 'sysadmin'));
  assert.match((await tool('asignar_habilidad_agente', { agente: 'sysadmin', habilidad: 'proxmox', nivel: 9 })).error, /de 1 a 5/);
  assert.match((await tool('asignar_habilidad_agente', { agente: 'nadie', habilidad: 'proxmox', nivel: 3 })).error, /No hay ningún agente/);
  const dry = (await tool('asignar_habilidad_agente', { agente: 'sysadmin', habilidad: 'Proxmox', nivel: 4, solo_ver: true })).data;
  assert.equal(dry.escrito, false);
  assert.deepEqual(dry.diff, [{ agente: 'sysadmin', competencia: 'proxmox', antes: null, despues: 'nivel 4' }]);
  const set = (await tool('asignar_habilidad_agente', { agente: 'sysadmin', habilidad: 'Proxmox', nivel: 4 })).data;
  assert.equal(set.escrito, true);
  assert.equal(db.prepare("SELECT level FROM agent_skills WHERE agent_id = 'sysadmin' AND skill = 'proxmox'").get().level, 0.8);
  assert.ok((await tool('ver_habilidades_agente', { agente: 'sysadmin' })).data.competencias.some((c) => c.habilidad === 'proxmox' && c.nivel === 4));
  const rm = (await tool('quitar_habilidad_agente', { agente: 'sysadmin', habilidad: 'proxmox' })).data;
  assert.equal(rm.escrito, true);
  assert.equal(db.prepare("SELECT 1 AS x FROM agent_skills WHERE agent_id = 'sysadmin' AND skill = 'proxmox'").get(), undefined);
  // Guías: crear (no la usa nadie), asignar, editar = borrador (no cambia lo activo) y activar.
  const g = (await tool('crear_habilidad', { titulo: 'Proxmox: buenas prácticas', cuando_usarla: 'Al tocar Proxmox', contenido: 'Usa ZFS.' })).data;
  assert.equal(g.escrito, true);
  assert.equal((await tool('asignar_habilidad_agente', { agente: 'sysadmin', tipo: 'guia', habilidad: g.id, modo: 'demanda' })).data.escrito, true);
  const draft = (await tool('editar_habilidad', { id: g.id, contenido: 'Usa ZFS y copias con PBS.', nota: 'Más completa' })).data;
  assert.equal(draft.activo, false);
  assert.match(draft.diff, /PBS/);
  assert.equal(db.prepare('SELECT body FROM skill_docs WHERE id = ?').get(g.id).body, 'Usa ZFS.', 'el borrador no cambia lo activo');
  const act = (await tool('activar_version', { id: g.id, version_id: draft.borrador })).data;
  assert.equal(act.activada, draft.borrador);
  assert.equal(db.prepare('SELECT body FROM skill_docs WHERE id = ?').get(g.id).body, 'Usa ZFS y copias con PBS.');
  assert.equal((await tool('quitar_habilidad_agente', { agente: 'sysadmin', tipo: 'guia', habilidad: g.id })).data.escrito, true);
  const ev = desktopEvents();
  assert.ok(ev.some((e) => e.type === 'agent_skill_set'));
  assert.ok(ev.some((e) => e.type === 'agent_skill_removed'));
  // Lo de Cerebro queda con su autor, como cualquier cambio de Cerebro.
  const cb = db.prepare("SELECT detail FROM events WHERE type IN ('cerebro_skill_created', 'cerebro_skill_attached', 'cerebro_draft_saved') AND entity_id IN (?, 'sysadmin') ORDER BY rowid DESC LIMIT 3").all(g.id);
  assert.ok(cb.length && cb.every((e) => JSON.parse(e.detail).author === 'Claude Desktop (MCP)'));
});

/* ---------------------------------------------------------------- análisis */

test('el análisis con datos sembrados: matriz, huecos, cobertura de un cliente, formación y quién puede', async () => {
  if (!token) await connect();
  db.prepare("INSERT OR REPLACE INTO agent_skills (agent_id, skill, level, source, updated_at) VALUES ('m365', 'microsoft 365', 0.9, 'declared', 1)").run();
  const mtx = (await tool('matriz_habilidades', {})).data;
  assert.ok(mtx.temas.includes('Microsoft 365'));
  const m = mtx.personas.find((p) => p.nombre === 'Marta Gil');
  assert.equal(m.niveles['Microsoft 365'], 5);
  assert.equal(m.niveles.Redes, 3);
  assert.equal(mtx.agentes.find((a) => a.id === 'm365').niveles['Microsoft 365'], 5);
  assert.deepEqual((await tool('matriz_habilidades', { tema: 'exchange' })).data.personas.map((p) => p.nombre), ['Marta Gil'], 'con sinónimos');

  // Fortinet: 17 incidencias en Gestión entre las tres y solo una persona con nivel ≥ 3 (Luis, tras el test anterior, o nadie).
  const gaps = (await tool('huecos_habilidades', { demanda: [{ tema: 'Proxmox VE', peso: 30, fuente: 'CMDB: software_catalogue' }, { tema: 'Kubernetes', peso: 2 }] })).data;
  const names = gaps.huecos.map((g) => g.tema);
  assert.ok(names.includes('Fortinet'), JSON.stringify(gaps));
  assert.ok(names.includes('Impresoras'));
  assert.ok(names.includes('Kubernetes'));
  assert.ok(!names.includes('Microsoft 365') || gaps.huecos.find((g) => g.tema === 'Microsoft 365').personas_que_lo_cubren.length < 2);
  const k = gaps.huecos.find((g) => g.tema === 'Kubernetes');
  assert.equal(k.hueco, 'nadie del equipo');
  assert.deepEqual(k.fuentes, ['indicado por quien pregunta']);
  for (let i = 1; i < gaps.huecos.length; i++) assert.ok(gaps.huecos[i - 1].riesgo >= gaps.huecos[i].riesgo, 'los de más riesgo primero');

  const cov = (await tool('cobertura_cliente', { cliente: 'Vytrus', tecnologias: ['Microsoft 365', 'Kubernetes'] })).data;
  assert.equal(cov.personas[0].nombre, 'Marta Gil');
  assert.deepEqual(cov.personas[0].por_que, ['Lo tiene en su ficha', 'Ha llevado 12 de este cliente en Gestión']);
  assert.deepEqual(cov.tecnologias_sin_quien_las_lleve, ['Kubernetes']);
  assert.equal((await tool('cobertura_cliente', { cliente: 'Nadie SL' })).data.personas.length, 0);

  const rec = (await tool('recomendar_formacion', { demanda: [{ tema: 'Kubernetes', peso: 50 }] })).data;
  assert.ok(rec.recomendaciones.length >= 2);
  const imp = rec.recomendaciones.find((r) => r.tema === 'Impresoras');
  assert.equal(imp.persona.nombre, 'Eva Ruiz', 'quien ya lo toca en Gestión');
  assert.match(rec.nota, /propuestas/);

  const who = (await tool('quien_puede', { tema: 'Exchange no envía correo', cliente: 'Vytrus' })).data;
  assert.equal(who.personas[0].nombre, 'Marta Gil');
  assert.ok(who.personas[0].por_que.some((x) => /Microsoft 365/.test(x)));
  assert.equal(who.agentes[0].id, 'm365');
  assert.match((await tool('quien_puede', {})).error, /Falta «tema»/);
  const sug = (await tool('sugerencias_habilidades', { persona: 'Eva Ruiz' })).data;
  assert.deepEqual(sug.sugerencias.map((s) => [s.nombre, s.nivel]), [['Impresoras', 3], ['Fortinet', 2]]);
});

/* ---------------------------------------------------------------- Claude Desktop */

test('la configuración: conserva los demás servidores, hace copia y es idempotente; si no la entiende, no la toca', () => {
  const dir = mkdtempSync(join(TMP, 'cfg-'));
  const file = join(dir, 'claude_desktop_config.json');
  const original = { globalShortcut: 'Ctrl+Space', mcpServers: { 'Bandit CMDB': { command: 'npx', args: ['-y', 'cmdb'] }, otro: { command: 'x' } } };
  writeFileSync(file, JSON.stringify(original, null, 2));
  const entry = bridgeEntry({ nodePath: 'C:/node.exe', url: 'http://127.0.0.1:3000/mcp/habilidades', tokenFile: 'C:/t/habilidades.token' });
  const r1 = mergeDesktopConfig(file, 'teamit-habilidades', entry, { now: Date.UTC(2026, 11, 13, 10, 0, 0) });
  assert.equal(r1.changed, true);
  assert.ok(r1.backup && existsSync(r1.backup));
  assert.deepEqual(JSON.parse(readFileSync(r1.backup, 'utf8')), original, 'la copia es la de antes');
  const now = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(now.mcpServers['Bandit CMDB'], original.mcpServers['Bandit CMDB']);
  assert.deepEqual(now.mcpServers.otro, original.mcpServers.otro);
  assert.equal(now.globalShortcut, 'Ctrl+Space');
  assert.deepEqual(now.mcpServers['teamit-habilidades'], entry);
  // Otra vez lo mismo: no se escribe ni se copia nada.
  const files = readdirSync(dir).length;
  const r2 = mergeDesktopConfig(file, 'teamit-habilidades', entry, { now: Date.UTC(2026, 11, 13, 11, 0, 0) });
  assert.equal(r2.changed, false);
  assert.equal(r2.backup, null);
  assert.equal(readdirSync(dir).length, files);
  // Sin fichero: se crea. Con un fichero que no se entiende: error y queda igual.
  const fresh = join(dir, 'nuevo', 'claude_desktop_config.json');
  assert.equal(mergeDesktopConfig(fresh, 'teamit-habilidades', entry).created, true);
  const bad = join(dir, 'malo.json');
  writeFileSync(bad, '{ esto no es json');
  assert.throws(() => mergeDesktopConfig(bad, 'teamit-habilidades', entry), /no lo he tocado/);
  assert.equal(readFileSync(bad, 'utf8'), '{ esto no es json');
  writeFileSync(bad, '{"mcpServers": []}');
  assert.throws(() => mergeDesktopConfig(bad, 'teamit-habilidades', entry), /no es un objeto/);
});

test('«Conectar con Claude Desktop»: el código va a su fichero y nunca a la configuración, la respuesta ni los registros', async () => {
  mkdirSync(join(TMP, 'claude'), { recursive: true });
  writeFileSync(CONFIG, JSON.stringify({ mcpServers: { 'Bandit CMDB': { command: 'npx', args: ['cmdb'] } } }));
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => { logs.push(a.join(' ')); };
  let r, r2, st;
  try {
    r = await connect();
    r2 = await root.call('POST', '/api/cerebro/mcp/desktop', { grupo: 'habilidades' });
    st = await root.call('GET', '/api/cerebro/mcp/desktop');
  } finally { Object.assign(console, orig); }
  const t2 = readFileSync(r2.data.result.token_file, 'utf8').trim();
  assert.notEqual(token, t2, 'cada conexión crea un código nuevo');
  assert.equal((await mcp(token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401, 'el anterior deja de valer');
  token = t2;
  const cfg = readFileSync(CONFIG, 'utf8');
  for (const t of [token]) {
    for (const [what, text] of [['config', cfg], ['respuesta 1', r.text], ['respuesta 2', r2.text], ['estado', st.text], ['registros', logs.join('\n')], ['eventos', JSON.stringify(db.prepare('SELECT * FROM events').all())]]) {
      assert.ok(!text.includes(t), `el código aparece en ${what}`);
    }
  }
  const c = JSON.parse(cfg);
  assert.deepEqual(c.mcpServers['Bandit CMDB'], { command: 'npx', args: ['cmdb'] });
  const e = c.mcpServers['teamit-habilidades'];
  assert.equal(e.command, process.execPath);
  assert.deepEqual(e.args, [BRIDGE_PATH, '--url', `${base}/mcp/habilidades`, '--token-file', r.data.result.token_file]);
  assert.ok(r.data.result.backup && existsSync(r.data.result.backup));
  assert.equal(r2.data.result.changed, false, 'la segunda vez la configuración ya estaba igual');
  assert.equal(st.data.connected, true);
  assert.equal(st.data.points_here, true);
  assert.equal(st.data.token.active, true);
  assert.equal(r.data.result.restart_claude_desktop, true);
});

test('el puente: Claude Desktop habla por stdio y el puente lo lleva a Teamit sin enseñar el código', async () => {
  if (!token) await connect();
  const tokenFile = join(TMP, 'data', 'mcp', 'habilidades.token');
  const child = spawn(process.execPath, [BRIDGE_PATH, '--url', `${base}/mcp/habilidades`, '--token-file', tokenFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'prueba', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'listar_personas', arguments: {} } },
  ];
  child.stdin.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  child.stdin.end();
  await new Promise((r) => child.on('close', r));
  const res = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(res.map((x) => x.id), [1, 2, 3], 'una respuesta por petición, en orden; la notificación no lleva respuesta');
  assert.equal(res[0].result.serverInfo.name, 'teamit-habilidades');
  assert.equal(res[1].result.tools.length, HABILIDADES_TOOLS.length);
  assert.ok(JSON.parse(res[2].result.content[0].text).some((p) => p.nombre === 'Marta Gil'));
  assert.ok(!out.includes(token) && !err.includes(token));
  // Sin fichero del código: error claro, sin colgarse.
  const bad = spawnSync(process.execPath, [BRIDGE_PATH, '--url', `${base}/mcp/habilidades`, '--token-file', join(TMP, 'no-existe.token')], { input: '{"jsonrpc":"2.0","id":5,"method":"ping"}\n', encoding: 'utf8' });
  assert.match(JSON.parse(bad.stdout.trim()).error.message, /Conectar con Claude Desktop/);
  // Solo a Teamit en este equipo.
  const far = spawnSync(process.execPath, [BRIDGE_PATH, '--url', 'http://example.com/mcp/habilidades', '--token-file', tokenFile], { input: '', encoding: 'utf8' });
  assert.equal(far.status, 2);
});

test('el script de la aplicación instalada hace lo mismo, sin enseñar el código y sin perder los demás servidores', () => {
  const home = mkdtempSync(join(TMP, 'home-'));
  mkdirSync(join(home, 'data'), { recursive: true });
  writeFileSync(join(home, 'data', 'ajustes.json'), JSON.stringify({ port: 3977 }));
  const fdb = openDb(join(home, 'data', 'teamit.db'));
  migrate(fdb);
  fdb.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'jefa', 'x', 'admin', 1)").run();
  fdb.close();
  const cfg = join(home, 'claude', 'claude_desktop_config.json');
  mkdirSync(join(home, 'claude'));
  writeFileSync(cfg, JSON.stringify({ mcpServers: { Zabbix: { command: 'zbx' } } }));
  const script = join(import.meta.dirname, '..', 'scripts', 'conectar-claude-desktop.mjs');
  const run = () => spawnSync(process.execPath, ['--no-warnings', script, '--grupo', 'habilidades', '--home', home, '--config', cfg], { encoding: 'utf8' });
  const a = run();
  assert.equal(a.status, 0, a.stderr);
  const tok = readFileSync(join(home, 'data', 'mcp', 'habilidades.token'), 'utf8').trim();
  assert.ok(tok.startsWith('tmh_'));
  assert.ok(!a.stdout.includes(tok) && !a.stderr.includes(tok));
  assert.match(a.stdout, /Reinicia Claude Desktop/);
  assert.match(a.stdout, /Copia de seguridad/);
  assert.match(a.stdout, /a nombre de jefa/);
  const c = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.deepEqual(c.mcpServers.Zabbix, { command: 'zbx' });
  assert.deepEqual(c.mcpServers['teamit-habilidades'].args.slice(1, 3), ['--url', 'http://127.0.0.1:3977/mcp/habilidades']);
  assert.ok(!readFileSync(cfg, 'utf8').includes(tok));
  const b = run();
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /ya estaba así/);
  const fdb2 = openDb(join(home, 'data', 'teamit.db'));
  assert.equal(fdb2.prepare("SELECT COUNT(*) AS n FROM mcp_group_tokens WHERE revoked_at IS NULL").get().n, 1);
  fdb2.close();
  // Sin Teamit instalado: un mensaje claro.
  const none = spawnSync(process.execPath, ['--no-warnings', script, '--home', join(TMP, 'no-hay'), '--config', cfg], { encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no encuentro la base de datos/);
});

test('connectClaudeDesktop no crea código si la configuración no se entiende', () => {
  const dir = mkdtempSync(join(TMP, 'bad-'));
  const file = join(dir, 'claude_desktop_config.json');
  writeFileSync(file, 'nada de json');
  const n = db.prepare('SELECT COUNT(*) AS n FROM mcp_group_tokens').get().n;
  assert.throws(() => connectClaudeDesktop(db, { who: { user: 'root' }, url: 'http://127.0.0.1:1/mcp/habilidades', dataDir: join(dir, 'data'), configFile: file }), /no lo he tocado/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_group_tokens').get().n, n);
  assert.equal(existsSync(join(dir, 'data', 'mcp', 'habilidades.token')), false);
  assert.throws(() => connectClaudeDesktop(db, { who: { user: 'ana' }, url: 'http://127.0.0.1:1/mcp/habilidades', dataDir: join(dir, 'data'), configFile: join(dir, 'otro.json') }), /administrador/);
});
