// Navegador de los agentes: a dónde puede ir (lista de salida del proyecto), qué puede hacer según la autonomía, qué
// recibe Claude Code en cada ejecución, cómo se proponen y aprueban las acciones, y una prueba de verdad con Edge/Chrome.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { runTicket } from '../src/runner.js';
import { parseRules } from '../src/egress.js';
import { McpClient } from '../src/mcp/client.js';
import { applyAction, dismissAction, proposableCatalog, recordProposals } from '../src/connector_actions.js';
import { AUTONOMY_ACCESS, AUTONOMY_USER } from '../src/autonomy.js';
import { undo } from '../src/undo.js';
import { BROWSER_SERVER, READ_TOOLS, browserMode, checkUrl, findBrowser, profileDir, projectAllowList, toolAllowed } from '../src/browser/policy.js';
import { SERVER_PATH } from '../src/browser/server.js';
import { BrowserSession } from '../src/browser/session.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
let db, vault, tmp;
const savedEnv = { dir: process.env.TEAMIT_BROWSER_DIR, path: process.env.TEAMIT_BROWSER_PATH };

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-nav-'));
  process.env.TEAMIT_BROWSER_DIR = join(tmp, 'navegador');
  db = openDb(':memory:'); migrate(db); seedDefaultTeam(db);
  const vdb = openDb(':memory:'); migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
});
after(() => {
  for (const [k, v] of [['TEAMIT_BROWSER_DIR', savedEnv.dir], ['TEAMIT_BROWSER_PATH', savedEnv.path]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
function project({ enabled = true, autonomy = 'proponer', allow = ['portal.example.com'] } = {}) {
  const id = `p${++n}`;
  db.prepare('INSERT INTO projects (id, name, created_at, browser_enabled, autonomy, allow_actions, egress_allow) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, `Proyecto ${n}`, Date.now(), enabled ? 1 : 0, autonomy, autonomy === 'consultar' ? 0 : 1, JSON.stringify(allow));
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}
const ticket = (projectId) => {
  const id = `t${++n}`;
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'Mirar el estado en el portal del proveedor', '', 'todo', 'medium', 'sysadmin', ?, 1, 1)").run(id, projectId);
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
};

// ------------------------------------------------------------------ red: solo la lista del proyecto

test('red: solo los destinos de la lista del proyecto; lo demás, bloqueado con el motivo', () => {
  const rules = parseRules(['portal.example.com', '*.proveedor.es', 'intranet.local:8443', '127.0.0.1:9000']);
  assert.equal(checkUrl(rules, 'https://portal.example.com/estado').ok, true);
  assert.equal(checkUrl(rules, 'http://portal.example.com/').ok, true, 'host solo: puertos 80 y 443');
  assert.equal(checkUrl(rules, 'https://soporte.proveedor.es/x').ok, true, 'subdominio con comodín');
  assert.equal(checkUrl(rules, 'https://intranet.local:8443/').ok, true, 'host:puerto');

  const no = (url, re) => { const r = checkUrl(rules, url); assert.equal(r.ok, false, url); assert.match(r.why, re, url); };
  no('https://evil.example.org/', /no está en la lista/);
  no('https://portal.example.com:8080/', /no está en la lista/);
  no('https://proveedor.es/', /no está en la lista/);
  no('https://intranet.local/', /no está en la lista/);
  no('http://169.254.169.254/latest/meta-data', /prohibido/);
  no('http://metadata.google.internal/', /prohibido/);
  no('file:///C:/Windows/win.ini', /solo abre páginas http/);
  no('javascript:alert(1)', /solo abre páginas http/);
  no('https://usuario:clave@portal.example.com/', /usuario o contraseña/);
  no('no es una url', /no es una dirección/);
  // La propia máquina solo si la lista la nombra con su IP.
  assert.equal(checkUrl(rules, 'http://127.0.0.1:9000/').ok, true);
  no('http://127.0.0.1:9001/', /no está en la lista/);
  const local = parseRules(['localhost:9000']);
  assert.equal(checkUrl(local, 'http://localhost:9000/').ok, false, 'localhost por nombre, no');
  // Lo que pide la propia página: data: y blob: no salen a la red.
  assert.equal(checkUrl(rules, 'data:image/png;base64,AAAA', { subresource: true }).ok, true);
  assert.equal(checkUrl(rules, 'data:text/html,<b>x</b>').ok, false, 'pero no se navega a ellas');
});

test('red: la lista sale de los ajustes del proyecto (y lo mal escrito se ignora)', () => {
  assert.deepEqual(projectAllowList({ egress_allow: JSON.stringify(['a.example.com', 'mal escrito', '*.b.es']) }), ['a.example.com', '*.b.es']);
  assert.deepEqual(projectAllowList({ egress_allow: 'no-json' }), []);
  assert.deepEqual(projectAllowList(null), []);
});

// ------------------------------------------------------------------ autonomía: mirar o actuar

test('autonomía: apagado por defecto; por debajo de «autónomo» solo mirar; en «autónomo» también actuar', () => {
  assert.equal(browserMode(null), 'off');
  assert.equal(browserMode({ browser_enabled: 0, allow_actions: 1, autonomy: 'autonomo' }), 'off', 'apagado manda');
  for (const a of ['consultar', 'proponer', 'confiar']) assert.equal(browserMode({ browser_enabled: 1, allow_actions: a === 'consultar' ? 0 : 1, autonomy: a }), 'read', a);
  assert.equal(browserMode({ browser_enabled: 1, allow_actions: 1, autonomy: 'autonomo' }), 'write');
  assert.equal(browserMode({ browser_enabled: 1, allow_actions: 0, autonomy: 'autonomo' }), 'read', 'sin acciones permitidas rige «consultar»');
  for (const t of READ_TOOLS) assert.equal(toolAllowed('read', t), true, t);
  assert.equal(toolAllowed('read', 'actuar'), false);
  assert.equal(toolAllowed('write', 'actuar'), true);
  assert.equal(toolAllowed('off', 'navegar'), false);
  assert.equal(toolAllowed('write', 'evaluar_js'), false, 'nada que no exista');
  // El migrado deja el navegador apagado en los proyectos que ya había.
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('viejo', 'Viejo', 1)").run();
  assert.equal(db.prepare("SELECT browser_enabled FROM projects WHERE id = 'viejo'").get().browser_enabled, 0);
});

test('autonomía: la sesión se niega a actuar en modo «mirar» antes de tocar nada', async () => {
  const s = new BrowserSession({ executable: 'no-existe', profile: join(tmp, 'x'), allow: ['portal.example.com'], trace: join(tmp, 'tr-guard'), mode: 'read' });
  await assert.rejects(s.actuar({ url: 'https://portal.example.com/', pasos: [{ accion: 'pulsar', objetivo: 'Enviar' }] }), /aprobación/);
  // Y a un sitio fuera de la lista ni siquiera se arranca el navegador.
  mkdirSync(join(tmp, 'tr-guard'), { recursive: true });
  await assert.rejects(s.navegar({ url: 'https://evil.example.org/' }), /Bloqueado/);
  assert.equal(s.conn, undefined, 'no arrancó el navegador');
  const steps = readFileSync(join(tmp, 'tr-guard', 'pasos.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(steps[0].status, 'blocked');
});

test('autonomía: el servidor MCP solo ofrece mirar en modo «mirar», y rechaza «actuar» aunque se lo pidan', async () => {
  const trace = join(tmp, 'tr-mcp');
  mkdirSync(trace, { recursive: true });
  const cfg = join(trace, 'config.json');
  writeFileSync(cfg, JSON.stringify({ allow: ['portal.example.com'], profile: join(tmp, 'perfil-mcp'), trace, mode: 'read', executable: 'no-existe', logins: [] }));
  const c = new McpClient({ command: process.execPath, args: [SERVER_PATH, cfg] });
  await c.start();
  try {
    const tools = (await c.listTools()).map((t) => t.name);
    assert.deepEqual(tools.sort(), [...READ_TOOLS].sort());
    const r = await c.callTool('actuar', { url: 'https://portal.example.com/', pasos: [{ accion: 'pulsar', objetivo: 'Pagar' }] });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /aprobación/);
    const b = await c.callTool('navegar', { url: 'https://otro-sitio.example.net/' });
    assert.equal(b.isError, true);
    assert.match(b.content[0].text, /Bloqueado: otro-sitio.example.net no está en la lista/);
  } finally {
    await c.close();
  }
  // En «autónomo» sí está.
  writeFileSync(cfg, JSON.stringify({ allow: [], profile: join(tmp, 'perfil-mcp'), trace, mode: 'write', executable: 'no-existe', logins: [] }));
  const w = new McpClient({ command: process.execPath, args: [SERVER_PATH, cfg] });
  await w.start();
  try { assert.ok((await w.listTools()).some((t) => t.name === 'actuar' && t.annotations.readOnlyHint === false)); } finally { await w.close(); }
});

// ------------------------------------------------------------------ lo que recibe Claude Code

function fakeRuntime(seen) {
  const rt = async (prompt, _agent, ctx) => {
    seen.prompt = prompt;
    seen.mcp = ctx.mcp;
    if (ctx.mcp) {
      const cfg = JSON.parse(ctx.mcp.config).mcpServers[BROWSER_SERVER];
      if (cfg) {
        seen.server = cfg;
        seen.config = JSON.parse(readFileSync(cfg.args[1], 'utf8'));
        seen.env = ctx.mcp.env;
        // Simula al navegador: deja un paso con su captura, como haría el servidor.
        writeFileSync(join(seen.config.trace, '001.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        writeFileSync(join(seen.config.trace, 'pasos.jsonl'), [
          JSON.stringify({ seq: 1, at: Date.now(), tool: 'navegar', status: 'ok', url: 'https://portal.example.com/estado', title: 'Estado', screenshot: '001.jpg', blocked: [{ host: 'cdn.otro.com', n: 2 }] }),
          JSON.stringify({ seq: 2, at: Date.now(), tool: 'navegar', status: 'blocked', url: 'https://evil.example.org/', title: '', detail: 'no está en la lista' }),
        ].join('\n') + '\n');
      }
    }
    return 'Revisado el portal: todo en orden.';
  };
  rt.nativeMcp = () => true;
  return rt;
}

test('ejecución: con el navegador encendido, Claude Code recibe el servidor, solo las herramientas de mirar y el perfil aislado', async () => {
  process.env.TEAMIT_BROWSER_PATH = process.execPath; // cualquier fichero que exista hace de navegador
  const p = project({ autonomy: 'proponer', allow: ['portal.example.com', '*.proveedor.es'] });
  vault.create({ name: 'portal-prov', type: 'web_login', level: 'read', scope: 'project', project_id: p.id, fields: { password: 'clave-del-portal-123' }, params: { login_url: 'https://portal.example.com/login', username: 'tecnico' } });
  const t = ticket(p.id);
  const seen = {};
  const r = await runTicket(db, fakeRuntime(seen), t.id, { vault });
  assert.equal(r.status, 'succeeded');
  assert.equal(seen.server.command, process.execPath);
  assert.equal(seen.server.args[0], SERVER_PATH);
  assert.deepEqual(seen.config.allow, ['portal.example.com', '*.proveedor.es'], 'la lista del proyecto, nada más');
  assert.equal(seen.config.mode, 'read');
  assert.equal(seen.config.profile, profileDir(process.env.TEAMIT_BROWSER_DIR, p.id, 'sysadmin'), 'perfil propio del proyecto y del agente');
  assert.ok(seen.config.profile.startsWith(process.env.TEAMIT_BROWSER_DIR), 'dentro de la carpeta de datos de Teamit');
  const tools = seen.mcp.allowedTools.filter((x) => x.startsWith(`mcp__${BROWSER_SERVER}__`));
  assert.deepEqual(tools.sort(), READ_TOOLS.map((x) => `mcp__${BROWSER_SERVER}__${x}`).sort(), 'sin «actuar»');
  // Credenciales: el agente solo ve el nombre; el valor viaja en una variable del proceso, nunca en la configuración ni en el prompt.
  assert.deepEqual(seen.config.logins.map((l) => l.name), ['portal-prov']);
  const raw = readFileSync(seen.server.args[1], 'utf8');
  assert.ok(!raw.includes('clave-del-portal-123'), 'la contraseña no está en el fichero de configuración');
  assert.ok(!seen.prompt.includes('clave-del-portal-123'), 'ni en el prompt');
  assert.ok(Object.values(seen.env).includes('clave-del-portal-123'), 'llega como variable de entorno del proceso');
  assert.ok(Object.values(seen.server.env).every((v) => /^\$\{TBRW_\d+_[A-Z_]+\}$/.test(v)), 'el servidor solo lleva referencias');
  assert.match(seen.prompt, /NAVEGADOR/);
  assert.match(seen.prompt, /NO puedes rellenar, pulsar ni enviar nada/);
  assert.match(seen.prompt, /"connector":"navegador","tool":"actuar"/);

  // Lo que hizo queda guardado con la ejecución: pasos, captura, bloqueos y eventos.
  const steps = db.prepare('SELECT * FROM browser_steps WHERE run_id = ? ORDER BY seq').all(r.runId);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].screenshot, '001.jpg');
  assert.equal(steps[1].status, 'blocked');
  const summary = JSON.parse(db.prepare('SELECT browser FROM runs WHERE id = ?').get(r.runId).browser);
  assert.equal(summary.steps, 2);
  assert.deepEqual(summary.refused, ['evil.example.org']);
  assert.ok(summary.blocked.some((b) => b.host === 'cdn.otro.com'));
  const ev = db.prepare("SELECT type FROM events WHERE project_id = ? AND type LIKE 'browser_%'").all(p.id).map((e) => e.type);
  assert.ok(ev.includes('browser_used') && ev.includes('browser_blocked'));
  const notes = db.prepare('SELECT body FROM ticket_comments WHERE ticket_id = ?').all(t.id).map((c) => c.body).join('\n');
  assert.match(notes, /Navegador: 2 pasos/);
  assert.match(notes, /Bloqueado \(fuera de la lista del proyecto\): evil\.example\.org/);
});

test('ejecución: en «autónomo» también puede actuar; apagado, no recibe nada', async () => {
  process.env.TEAMIT_BROWSER_PATH = process.execPath;
  const seen = {};
  const p = project({ autonomy: 'autonomo' });
  await runTicket(db, fakeRuntime(seen), ticket(p.id).id, { vault });
  assert.equal(seen.config.mode, 'write');
  assert.ok(seen.mcp.allowedTools.includes(`mcp__${BROWSER_SERVER}__actuar`));
  assert.match(seen.prompt, /Puedes rellenar, pulsar y enviar/);

  const off = {};
  const q = project({ enabled: false });
  await runTicket(db, fakeRuntime(off), ticket(q.id).id, { vault });
  assert.equal(off.mcp, null, 'sin navegador ni conectores, Claude Code no recibe nada');
  assert.doesNotMatch(off.prompt, /NAVEGADOR/);

  // Sin Edge ni Chrome en el equipo: no se le promete un navegador y queda el aviso.
  process.env.TEAMIT_BROWSER_PATH = join(tmp, 'no-hay-navegador.exe');
  const none = {};
  const z = project();
  await runTicket(db, fakeRuntime(none), ticket(z.id).id, { vault });
  assert.doesNotMatch(none.prompt, /NAVEGADOR/);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'browser_unavailable'").get(z.id));
});

// ------------------------------------------------------------------ aprobaciones

const cambios = (list) => 'Propongo esto.\n```cambios\n' + JSON.stringify(list) + '\n```';
const accion = { connector: 'navegador', tool: 'actuar', arguments: { url: 'https://portal.example.com/form', pasos: [{ accion: 'rellenar', objetivo: 'nombre', valor: 'Ana' }, { accion: 'pulsar', objetivo: 'Enviar' }] }, title: 'Enviar el alta en el portal', reason: 'Lo pide el ticket' };

test('aprobaciones: por debajo de «autónomo», actuar en una web es un cambio que se propone (y descartarlo se puede deshacer)', () => {
  const p = project({ autonomy: 'consultar' });
  assert.ok(proposableCatalog(db, p.id).some((c) => c.id === 'navegador' && c.tools[0].name === 'actuar' && c.tools[0].policy === 'approve'));
  const t = ticket(p.id);
  const ids = recordProposals(db, { output: cambios([accion]), ticket: t, agent: { id: 'sysadmin' }, projectId: p.id });
  assert.equal(ids.length, 1);
  const a = db.prepare('SELECT * FROM connector_actions WHERE id = ?').get(ids[0]);
  assert.equal(a.connector_id, 'navegador');
  assert.equal(a.status, 'proposed');
  // Sin pasos no es una propuesta válida.
  assert.equal(recordProposals(db, { output: cambios([{ ...accion, arguments: { url: 'https://x' } }]), ticket: t, agent: { id: 'sysadmin' }, projectId: p.id }).length, 0);
  // En autónomo no hace falta proponerlo; apagado, no se puede.
  assert.ok(!proposableCatalog(db, project({ autonomy: 'autonomo' }).id).some((c) => c.id === 'navegador'));
  assert.ok(!proposableCatalog(db, project({ enabled: false }).id).some((c) => c.id === 'navegador'));
  // Descartar queda en «deshacer».
  const user = { username: 'root', role: 'admin' };
  dismissAction(db, ids[0], user, AUTONOMY_ACCESS);
  const u = db.prepare("SELECT * FROM undo_log WHERE entity_id = ? AND kind = 'change_dismiss'").get(ids[0]);
  undo(db, u.id, user);
  assert.equal(db.prepare('SELECT status FROM connector_actions WHERE id = ?').get(ids[0]).status, 'proposed');
});

test('aprobaciones: aprobar con el navegador apagado no hace nada y la propuesta sigue ahí', async () => {
  const p = project({ autonomy: 'proponer' });
  const t = ticket(p.id);
  const [id] = recordProposals(db, { output: cambios([accion]), ticket: t, agent: { id: 'sysadmin' }, projectId: p.id });
  db.prepare('UPDATE projects SET browser_enabled = 0 WHERE id = ?').run(p.id);
  await assert.rejects(applyAction(db, vault, id, AUTONOMY_USER, AUTONOMY_ACCESS), /apagado/);
  assert.equal(db.prepare('SELECT status FROM connector_actions WHERE id = ?').get(id).status, 'proposed');
});

// ------------------------------------------------------------------ de verdad, con Edge o Chrome

const browserExe = (() => { const saved = process.env.TEAMIT_BROWSER_PATH; delete process.env.TEAMIT_BROWSER_PATH; const x = findBrowser(); if (saved !== undefined) process.env.TEAMIT_BROWSER_PATH = saved; return x; })();

test('de verdad: abre un sitio permitido, lo lee, lo captura, inicia sesión con el Vault, bloquea lo demás y solo actúa tras aprobarlo', { skip: browserExe ? false : 'no hay Edge ni Chrome en este equipo', timeout: 120_000 }, async () => {
  delete process.env.TEAMIT_BROWSER_PATH;
  const posts = [];
  const site = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const html = (t, b, extra = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...extra }); res.end(`<!doctype html><title>${t}</title><body>${b}</body>`); };
      if (req.method === 'POST') posts.push({ path: req.url, body });
      if (req.url === '/login' && req.method === 'POST') { res.writeHead(302, { location: '/panel', 'set-cookie': 'sesion=ok; Path=/' }); res.end(); return; }
      if (req.url === '/login') return html('Entrar', '<form method="post" action="/login"><input name="email"><input type="password" name="password"><button>Entrar</button></form>');
      if (req.url === '/panel') return /sesion=ok/.test(req.headers.cookie ?? '') ? html('Panel', '<h1>Bienvenido tecnico</h1><a href="/form">Alta</a>') : html('Entrar', 'Sin sesión');
      if (req.url === '/form' && req.method === 'POST') return html('Recibido', '<h1>Alta recibida</h1>');
      if (req.url === '/form') return html('Alta', '<form method="post" action="/form"><label>Nombre <input name="nombre"></label><button>Enviar</button></form>');
      return html('Portal del proveedor', '<h1>Estado del servicio: operativo</h1><img src="http://cdn.no-permitido.example/logo.png"><a href="/panel">Panel</a>');
    });
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const host = `127.0.0.1:${site.address().port}`;
  try {
    const p = project({ autonomy: 'proponer', allow: [host] });
    vault.create({ name: 'portal-real', type: 'web_login', level: 'read', scope: 'project', project_id: p.id, fields: { password: 'clave-real-del-portal-9' }, params: { login_url: `${origin}/login`, username: 'tecnico', username_field: 'email' } });
    // Lo que Teamit le daría a Claude Code para este proyecto, arrancado como lo arranca Claude Code.
    const seen = {};
    const rt = async (prompt, _agent, ctx) => { seen.mcp = ctx.mcp; return 'ok'; };
    rt.nativeMcp = () => true;
    const t = ticket(p.id);
    await runTicket(db, rt, t.id, { vault });
    const srv = JSON.parse(seen.mcp.config).mcpServers[BROWSER_SERVER];
    const env = Object.fromEntries(Object.keys(srv.env).map((k) => [k, seen.mcp.env[k]]));
    const c = new McpClient({ command: srv.command, args: srv.args, env, timeoutMs: 60_000 });
    await c.start();
    let text;
    try {
      const open = await c.callTool('navegar', { url: `${origin}/` }, 60_000);
      assert.ok(!open.isError, open.content[0].text);
      assert.match(open.content[0].text, /Portal del proveedor/);
      assert.match(open.content[0].text, /Bloqueado al cargarla.*cdn\.no-permitido\.example/, 'lo que la página pide fuera de la lista, también se bloquea');
      const read = await c.callTool('leer_pagina', {}, 30_000);
      assert.match(read.content[0].text, /Estado del servicio: operativo/);
      const shot = await c.callTool('captura', {}, 30_000);
      assert.equal(shot.content[1].type, 'image');
      assert.ok(shot.content[1].data.length > 500);

      const blocked = await c.callTool('navegar', { url: 'https://example.com/' }, 30_000);
      assert.equal(blocked.isError, true);
      assert.match(blocked.content[0].text, /Bloqueado: example\.com no está en la lista/);

      const login = await c.callTool('iniciar_sesion', { credencial: 'portal-real' }, 60_000);
      text = login.content[0].text;
      assert.ok(!login.isError, text);
      assert.match(text, /Panel/);
      assert.ok(!text.includes('clave-real-del-portal-9'), 'el agente no ve la contraseña');
      assert.ok(posts.some((x) => x.path === '/login' && x.body.includes('email=tecnico')), 'el portal recibió el usuario del Vault');

      const act = await c.callTool('actuar', { pasos: [{ accion: 'pulsar', objetivo: 'Enviar' }] }, 30_000);
      assert.equal(act.isError, true, 'en «proponer» no puede actuar');
      assert.ok(!posts.some((x) => x.path === '/form'), 'y no se envió nada');
    } finally {
      await c.close();
    }

    // Aprobar la acción propuesta: la hace Teamit con los pasos exactos, en el perfil del agente (con su sesión).
    const [id] = recordProposals(db, { output: cambios([{ ...accion, arguments: { url: `${origin}/form`, pasos: [{ accion: 'rellenar', objetivo: 'nombre', valor: 'Ana' }, { accion: 'pulsar', objetivo: 'Enviar' }] } }]), ticket: t, agent: { id: 'sysadmin' }, projectId: p.id });
    const done = await applyAction(db, vault, id, { username: 'root', role: 'admin' }, AUTONOMY_ACCESS);
    assert.equal(done.status, 'applied', done.error);
    assert.ok(posts.some((x) => x.path === '/form' && x.body === 'nombre=Ana'), 'el formulario se envió con lo aprobado');
    assert.match(done.result.output, /Recibido/);
    const steps = db.prepare('SELECT * FROM browser_steps WHERE action_id = ? ORDER BY seq').all(id);
    assert.ok(steps.some((s) => s.is_write === 1 && s.status === 'ok' && s.screenshot), 'pasos de cambio con su captura');
    assert.ok(db.prepare("SELECT 1 FROM events WHERE type = 'browser_action_applied' AND project_id = ?").get(p.id));
    // El perfil es suyo: está en la carpeta de datos de Teamit, no en el del navegador de la persona.
    assert.ok(existsSync(profileDir(process.env.TEAMIT_BROWSER_DIR, p.id, 'sysadmin')));
  } finally {
    site.close();
  }
});
