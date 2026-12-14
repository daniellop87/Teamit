import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { createUser } from '../src/auth.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createApp } from '../src/server.js';
import { mockRuntime } from '../src/runner.js';
import { MAX_REDIRECT } from '../src/connector_actions.js';
import { changeSentence, forWhom } from '../src/change_glance.js';

/**
 * «Pedir otra cosa»: en vez de hacer o descartar un cambio propuesto, la persona le dice al agente qué quiere en su lugar.
 * El cambio se cierra como «Cambiado por ti», la indicación vuelve al agente que lo propuso (su tarea se vuelve a poner en la
 * cola con el cambio y las palabras de la persona delante) y esa ejecución solo puede proponer.
 */

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const FAKE = join(import.meta.dirname, 'helpers', 'fake-mcp.mjs');
const PASS = 'contrasena-larga-1';
let db, vault, server, base, tmp, root, ana, mia, ben, A, cmdb;

const spy = { calls: [], script: null };
const runtime = async (prompt, agent, ctx) => {
  spy.calls.push({ prompt, agent: agent.id, ctx });
  const out = spy.script ? await spy.script(prompt, agent, ctx) : null;
  return out ?? mockRuntime(prompt, agent, ctx);
};
runtime.nativeMcp = () => true;
const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
const ticketCalls = () => spy.calls.filter((c) => !c.prompt.startsWith('[['));

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-redir-'));
  const desktop = join(tmp, 'Claude');
  mkdirSync(desktop);
  writeFileSync(join(desktop, 'claude_desktop_config.json'), JSON.stringify({
    mcpServers: { cmdb: { command: process.execPath, args: [FAKE], env: { FAKE_MCP: '', CMDB_TOKEN: 'tok-secreto-1234' } } },
  }));
  process.env.TEAMIT_CLAUDE_DESKTOP_DIR = desktop;
  process.env.TEAMIT_CLAUDE_CODE_CONFIG = join(tmp, 'claude.json');
  process.env.TEAMIT_WORKDIR = join(tmp, 'trabajo');
  mkdirSync(join(tmp, 'trabajo'), { recursive: true });

  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['mia', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, vault, runtime, settings: { runtime: 'claude' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); ana = await login('ana'); mia = await login('mia'); ben = await login('ben');
  A = (await root.call('POST', '/api/projects', { name: 'CROXY' })).data;
  await root.call('POST', `/api/projects/${A.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }, { username: 'mia', role: 'manager' }] });
  const imp = await root.call('POST', '/api/mcp/import', { keys: ['cfg:cmdb'], scope: 'shared' });
  cmdb = imp.data.results[0].connector;
  await root.call('POST', `/api/mcp/${cmdb.id}/discover`);
  for (const t of ['crear', 'borrar']) await root.call('PUT', `/api/mcp/${cmdb.id}/tools/${t}`, { policy: 'approve' });
  for (const t of ['enorme', 'falla', 'hostil', 'imagen', 'pid', 'entorno', 'sin_anotaciones']) await root.call('PUT', `/api/mcp/${cmdb.id}/tools/${t}`, { policy: 'off' });
  assert.equal((await root.call('POST', `/api/mcp/${cmdb.id}/enable`, { enabled: true })).status, 200);
});
after(() => {
  server.worker.shutdown(100); server.closeAllConnections(); server.close(); rmSync(tmp, { recursive: true, force: true });
  for (const k of ['TEAMIT_CLAUDE_DESKTOP_DIR', 'TEAMIT_CLAUDE_CODE_CONFIG', 'TEAMIT_WORKDIR']) delete process.env[k];
});

async function login(username) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  await call('POST', '/api/auth/login', { username, password: PASS });
  return { call };
}
const wait = async (fn, what = 'la condición') => {
  for (let i = 0; i < 400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 15)); }
  throw new Error(`no se cumplió: ${what}`);
};
const idle = (id) => wait(() => {
  const busy = db.prepare("SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status IN ('queued', 'running')").get(id);
  const t = db.prepare('SELECT status FROM tickets WHERE id = ?').get(id);
  return !busy && ['review', 'blocked', 'done', 'todo'].includes(t.status);
}, 'el agente termina');
const propose = (titulo, extra = {}) => 'He mirado el inventario. Propongo darlo de alta.\n\n' + block('cambios', [
  { connector: 'cmdb', tool: 'crear', arguments: { titulo }, title: `Dar de alta «${titulo}»`, reason: 'No está inventariado', ...extra },
]);
async function ticketWithProposal(titulo, extra) {
  spy.script = (prompt) => (prompt.startsWith('[[') ? null : propose(titulo, extra));
  const t = (await mia.call('POST', '/api/tickets', { title: `Inventariar ${titulo}`, description: 'Sala B.', assignee_id: 'sysadmin', priority: 'medium', project_id: A.id })).data;
  assert.ok((await mia.call('POST', `/api/tickets/${t.id}/run`)).status < 300);
  await idle(t.id);
  const [ch] = (await mia.call('GET', `/api/changes?ticket_id=${t.id}&status=proposed`)).data;
  assert.ok(ch, 'el agente ha propuesto un cambio');
  return { t, ch };
}

test('el cambio propuesto se explica en castellano llano, con de dónde viene y para quién', async () => {
  const { t, ch } = await ticketWithProposal('Switch sala B', { para: 'Borja Suárez' });
  assert.equal(ch.sentence, 'Crear en cmdb “Switch sala B”');
  assert.equal(ch.for_whom, 'Borja Suárez');
  assert.deepEqual(ch.origin.task, { id: t.id, title: 'Inventariar Switch sala B' });
  assert.equal(ch.origin.project, 'CROXY');
  const item = (await mia.call('GET', '/api/inbox')).data.items.find((i) => i.key === `change:${ch.id}`);
  assert.equal(item.tldr, ch.sentence);
  assert.equal(item.group, t.id);
  assert.deepEqual(item.actions.map((a) => a.id), ['apply', 'always', 'howto', 'redirect', 'dismiss', 'never']); // + las respuestas de permisos recordados
  assert.equal(item.actions.find((a) => a.id === 'redirect').path, `/api/changes/${ch.id}/redirect`);
  // Sin nombre, no hay «para»: un id nunca se enseña.
  assert.equal(forWhom({ assignee_id: 42 }), '');
  assert.equal(forWhom({ assignee: 'u-12ab9' }), '');
  assert.equal(changeSentence({ connector_name: 'Gestión BandIT', tool: 'crear_tarea', arguments: { assignee_id: 42, priority: 'high', project_id: 18267, subject: 'Confirmar el listado con Borja' } }),
    'Crear en Gestión BandIT una tarea “Confirmar el listado con Borja” en el proyecto 18267, prioridad alta');
  await mia.call('POST', `/api/changes/${ch.id}/dismiss`);
});

test('si la tarea salió de un aviso, el cambio dice de qué incidencia viene, de qué cliente y de quién es', async () => {
  const { t, ch } = await ticketWithProposal('Buzones CROXY');
  const w = randomUUID();
  db.prepare("INSERT INTO watches (id, name, instructions, created_by, created_at, updated_at) VALUES (?, 'Mis incidencias', 'x', 'mia', 0, 0)").run(w);
  db.prepare("INSERT INTO watch_items (id, watch_id, source_key, title, status, brief, result, created_at, decided_at) VALUES (?, ?, 'k1', 'Migración de buzones CROXY', 'accepted', ?, ?, 0, 1)")
    .run(randomUUID(), w, JSON.stringify({ who: 'Inés Fernández · CROXY', source: 'gestion', link: 'https://gestion.example.com/tickets/18267', owner: 'Andrés Fierro', mine: false, owner_kind: 'other' }), JSON.stringify({ ticket_ids: [t.id] }));
  const got = (await mia.call('GET', `/api/changes?ticket_id=${t.id}`)).data.find((c) => c.id === ch.id);
  assert.deepEqual(got.origin.source, { key: 'gestion', label: 'Gestión #18267', link: 'https://gestion.example.com/tickets/18267' });
  assert.equal(got.origin.client, 'CROXY');
  assert.deepEqual(got.origin.alert, { title: 'Migración de buzones CROXY', watch: 'Mis incidencias' });
  assert.deepEqual([got.origin.owner, got.origin.mine, got.origin.owner_kind], ['Andrés Fierro', false, 'other']);
  const item = (await mia.call('GET', '/api/inbox')).data.items.find((i) => i.key === `change:${ch.id}`);
  assert.deepEqual([item.owner, item.mine], ['Andrés Fierro', false], 'la bandeja lo marca «De Andrés Fierro»');
  await mia.call('POST', `/api/changes/${ch.id}/dismiss`);
});

test('pedir otra cosa: solo quien puede aprobar, con texto y con tope', async () => {
  const { ch } = await ticketWithProposal('Router planta 2');
  assert.equal((await ben.call('POST', `/api/changes/${ch.id}/redirect`, { text: 'otra cosa' })).status, 404, 'quien no está en el proyecto no lo ve');
  assert.equal((await ana.call('POST', `/api/changes/${ch.id}/redirect`, { text: 'otra cosa' })).status, 403, 'un miembro sin responsabilidad no decide');
  assert.equal((await mia.call('POST', `/api/changes/${ch.id}/redirect`, { text: '   ' })).status, 400);
  assert.equal((await mia.call('POST', `/api/changes/${ch.id}/redirect`, { text: 'x'.repeat(MAX_REDIRECT + 1) })).status, 400);
  assert.equal(db.prepare('SELECT status FROM connector_actions WHERE id = ?').get(ch.id).status, 'proposed', 'nada de eso lo decide');
  await mia.call('POST', `/api/changes/${ch.id}/dismiss`);
  assert.equal((await mia.call('POST', `/api/changes/${ch.id}/redirect`, { text: 'otra cosa' })).status, 409, 'lo ya decidido no se cambia');
});

test('pedir otra cosa cierra el cambio como «Cambiado por ti» y el agente lo vuelve a estudiar con la indicación', async () => {
  const { t, ch } = await ticketWithProposal('Switch sala C');
  const text = 'No lo des de alta todavía: primero comprueba con Borja si el switch es de la sala C o de la D.';
  // La siguiente ejecución propone otra cosa.
  spy.calls = [];
  spy.script = (prompt) => (prompt.startsWith('[[') ? null : propose('Switch sala D'));
  const r = await mia.call('POST', `/api/changes/${ch.id}/redirect`, { text });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'redirected');
  assert.equal(r.data.note, text);
  assert.equal(r.data.decided_by, 'mia');
  assert.deepEqual(r.data.follow_up, { ticket_id: t.id, agent_id: 'sysadmin', queued: true });
  assert.equal((await mia.call('POST', `/api/changes/${ch.id}/apply`)).status, 409, 'ya no se puede hacer');

  // Queda en el registro quién y cuánto escribió, pero no el texto.
  const ev = db.prepare("SELECT * FROM events WHERE type = 'approval_redirected' AND detail LIKE ?").get(`%${ch.id}%`);
  assert.equal(ev.actor, 'user:mia');
  assert.equal(JSON.parse(ev.detail).chars, text.length);
  assert.ok(!ev.detail.includes('Borja'), 'el texto no va al registro');

  // La ejecución siguiente lleva la indicación y el cambio propuesto, y solo puede proponer.
  await wait(() => ticketCalls().length, 'la ejecución con la indicación');
  await idle(t.id);
  const call = ticketCalls()[0];
  assert.match(call.prompt, /INDICACION DE UNA PERSONA: mia NO ha aceptado/);
  assert.ok(call.prompt.includes(text), 'con sus palabras');
  assert.ok(call.prompt.includes('{"titulo":"Switch sala C"}'), 'con los argumentos que propuso');
  assert.ok(call.prompt.includes('Inventariar Switch sala C'), 'con la tarea');
  assert.equal(call.ctx.permissionMode, 'plan', 'solo lectura');
  const job = db.prepare('SELECT * FROM jobs WHERE ticket_id = ? ORDER BY enqueued_at DESC').get(t.id);
  assert.equal(job.redirect_from, ch.id);
  const next = (await mia.call('GET', `/api/changes?ticket_id=${t.id}&status=proposed`)).data;
  assert.equal(next.length, 1, 'lo nuevo vuelve a Aprobaciones');
  assert.deepEqual(next[0].arguments, { titulo: 'Switch sala D' });
  const list = (await mia.call('GET', `/api/changes?ticket_id=${t.id}`)).data;
  assert.equal(list.find((c) => c.id === ch.id).status, 'redirected');
  assert.ok(db.prepare('SELECT body FROM ticket_comments WHERE ticket_id = ? AND author = ?').all(t.id, 'humano').some((c) => c.body.includes(text)));
  // Ya ha empezado: no se deshace.
  const u = (await mia.call('GET', '/api/undo')).data.find((x) => x.entity_id === ch.id);
  assert.equal((await mia.call('POST', `/api/undo/${u.id}`)).status, 409);
  await mia.call('POST', `/api/changes/${next[0].id}/dismiss`);
});

test('la ejecución que sigue a «pedir otra cosa» no actúa aunque el proyecto deje actuar solo', async () => {
  await root.call('POST', '/api/mcp/write', { on: true, confirm: true });
  db.prepare("UPDATE projects SET autonomy = 'autonomo', allow_actions = 1 WHERE id = ?").run(A.id);
  try {
    // Con el interruptor encendido el agente ya usaría «crear» directamente; para tener una propuesta se apaga un momento.
    await root.call('POST', '/api/mcp/write', { on: false });
    const t = (await mia.call('POST', '/api/tickets', { title: 'Inventariar el AP', description: 'x', assignee_id: 'sysadmin', priority: 'low', project_id: A.id })).data;
    const id = randomUUID();
    db.prepare("INSERT INTO connector_actions (id, source_type, source_id, project_id, agent_id, connector_id, connector_name, tool, arguments, title, created_at) VALUES (?, 'ticket', ?, ?, 'sysadmin', ?, 'cmdb', 'crear', ?, 'Dar de alta el AP', ?)")
      .run(id, t.id, A.id, cmdb.id, JSON.stringify({ titulo: 'AP' }), Date.now());
    await root.call('POST', '/api/mcp/write', { on: true, confirm: true });
    spy.calls = [];
    spy.script = (prompt) => (prompt.startsWith('[[') ? null : propose('AP planta 1'));
    assert.equal((await mia.call('POST', `/api/changes/${id}/redirect`, { text: 'Dalo de alta como AP de la planta 1' })).status, 200);
    await wait(() => ticketCalls().length, 'la ejecución con la indicación');
    await idle(t.id);
    const call = ticketCalls()[0];
    assert.ok(!(call.ctx.mcp?.allowedTools ?? []).includes('mcp__cmdb__crear'), 'sin escrituras directas');
    const fresh = db.prepare("SELECT * FROM connector_actions WHERE source_id = ? AND id != ?").all(t.id, id);
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].status, 'proposed', 'en autonomía total tampoco se hace solo: lo vuelve a ver una persona');
    assert.ok(!db.prepare("SELECT 1 AS x FROM approvals WHERE ticket_id = ? AND status IN ('approved', 'consumed')").get(t.id), 'ni se aprueba un plan solo');
    assert.ok(!db.prepare("SELECT 1 AS x FROM runs WHERE ticket_id = ? AND mode = 'act'").get(t.id), 'ni actúa');
    await mia.call('POST', `/api/changes/${fresh[0].id}/dismiss`);
  } finally {
    await root.call('POST', '/api/mcp/write', { on: false });
    db.prepare("UPDATE projects SET autonomy = 'proponer' WHERE id = ?").run(A.id);
  }
});

test('«pedir otra cosa» se deshace mientras el agente no se haya puesto con ello', async () => {
  const { t, ch } = await ticketWithProposal('Impresora');
  // El agente está ocupado con otra cosa: la indicación espera en la cola.
  const busyRun = randomUUID();
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at) VALUES (?, ?, 'sysadmin', 'running', ?)").run(busyRun, t.id, Date.now() - 1000);
  try {
    const r = await mia.call('POST', `/api/changes/${ch.id}/redirect`, { text: 'Mejor pregúntale antes al cliente' });
    assert.equal(r.status, 200);
    const job = db.prepare("SELECT * FROM jobs WHERE ticket_id = ? AND status = 'queued'").get(t.id);
    assert.equal(job.redirect_from, ch.id);
    const u = (await mia.call('GET', '/api/undo')).data.find((x) => x.entity_id === ch.id);
    assert.match(u.label, /Pediste otra cosa/);
    assert.equal((await mia.call('POST', `/api/undo/${u.id}`)).status, 200);
    const back = db.prepare('SELECT status, note FROM connector_actions WHERE id = ?').get(ch.id);
    assert.deepEqual({ ...back }, { status: 'proposed', note: '' });
    assert.equal(db.prepare('SELECT status FROM jobs WHERE id = ?').get(job.id).status, 'cancelled');
    assert.ok(!db.prepare("SELECT 1 AS x FROM ticket_comments WHERE ticket_id = ? AND body LIKE '%pregúntale antes%'").get(t.id), 'la indicación se retira');
  } finally {
    db.prepare("UPDATE runs SET status = 'failed', finished_at = ? WHERE id = ?").run(Date.now(), busyRun);
  }
  await mia.call('POST', `/api/changes/${ch.id}/dismiss`);
});

test('en el chat, pedir otra cosa sigue la conversación con la indicación', async () => {
  const conv = (await mia.call('POST', '/api/chat', { project_id: A.id })).data.conversation;
  const msg = randomUUID();
  db.prepare("INSERT INTO chat_messages (id, conversation_id, role, body, created_at) VALUES (?, ?, 'assistant', 'Te propongo esto:', ?)").run(msg, conv.id, Date.now());
  const act = randomUUID();
  db.prepare("INSERT INTO chat_actions (id, conversation_id, message_id, kind, title, payload, created_at) VALUES (?, ?, ?, 'connector_call', 'Dar de alta el switch', ?, ?)")
    .run(act, conv.id, msg, JSON.stringify({ connector_id: cmdb.id, connector_name: 'cmdb', tool: 'crear', arguments: { titulo: 'Switch' }, for_whom: 'Borja Suárez' }), Date.now());

  const item = (await mia.call('GET', '/api/inbox')).data.items.find((i) => i.key === `proposal:${act}`);
  assert.deepEqual(item.actions.map((a) => a.id), ['apply', 'always', 'howto', 'redirect', 'dismiss', 'never']); // + las respuestas de permisos recordados
  assert.equal(item.sentence, 'Crear en cmdb “Switch”');
  assert.equal(item.for_whom, 'Borja Suárez');
  assert.equal(item.origin.chat, true);

  assert.equal((await ana.call('POST', `/api/chat/actions/${act}/redirect`, { text: 'x' })).status, 404, 'la conversación es de otra persona');
  assert.equal((await mia.call('POST', `/api/chat/actions/${act}/redirect`, { text: '' })).status, 400);
  spy.calls = [];
  spy.script = null;
  const r = await mia.call('POST', `/api/chat/actions/${act}/redirect`, { text: 'Antes dime qué switches hay en la sala B' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'redirected');
  assert.equal(r.data.note, 'Antes dime qué switches hay en la sala B');
  await wait(() => db.prepare("SELECT status FROM chat_conversations WHERE id = ?").get(conv.id).status === 'idle', 'el IT Manager responde');
  const last = db.prepare("SELECT body FROM chat_messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at DESC, rowid DESC").get(conv.id);
  assert.equal(last.body, 'En lugar de «Dar de alta el switch», quiero esto: Antes dime qué switches hay en la sala B');
  const call = spy.calls.find((c) => c.prompt.startsWith('[[CHAT]]'));
  assert.ok(call.prompt.includes('NO acepta el cambio que propusiste'), 'con el cambio delante');
  assert.ok(call.prompt.includes('{"titulo":"Switch"}'));
  assert.ok(db.prepare("SELECT 1 AS x FROM events WHERE type = 'approval_redirected' AND entity_id = ?").get(act));

  // Un miembro sin responsabilidad, en su propia conversación, tampoco puede.
  const own = (await ana.call('POST', '/api/chat', { project_id: A.id })).data.conversation;
  const m2 = randomUUID();
  db.prepare("INSERT INTO chat_messages (id, conversation_id, role, body, created_at) VALUES (?, ?, 'assistant', 'x', ?)").run(m2, own.id, Date.now());
  const a2 = randomUUID();
  db.prepare("INSERT INTO chat_actions (id, conversation_id, message_id, kind, title, payload, created_at) VALUES (?, ?, ?, 'connector_call', 'x', ?, ?)")
    .run(a2, own.id, m2, JSON.stringify({ connector_id: cmdb.id, connector_name: 'cmdb', tool: 'crear', arguments: { titulo: 'y' } }), Date.now());
  assert.equal((await ana.call('POST', `/api/chat/actions/${a2}/redirect`, { text: 'otra cosa' })).status, 403);
});
