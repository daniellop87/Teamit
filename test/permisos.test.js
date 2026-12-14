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
import { requestApproval } from '../src/approvals.js';
import {
  classifyPlan, classifySecret, classifyTool, criticalReason, createRule, decide, listRules, matchingRules,
} from '../src/permissions.js';
import { changeRequest, planRequest, secretRequest, vmRequest } from '../src/permission_requests.js';
import { buildInbox } from '../src/inbox.js';
import { getPrompt } from '../src/prompts.js';

/**
 * Permisos recordados: «solo esta vez», «no» y «recordar» en cada petición de acceso de un agente, con un único motor de reglas.
 */

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const FAKE = join(import.meta.dirname, 'helpers', 'fake-mcp.mjs');
const PASS = 'contrasena-larga-1';
let db, vault, server, base, tmp, root, ana, mia, ben, A, B, cmdb;

const spy = { calls: [], script: null };
const runtime = async (prompt, agent, ctx) => {
  spy.calls.push({ prompt, agent: agent.id, ctx });
  const out = spy.script ? await spy.script(prompt, agent, ctx) : null;
  return out ?? mockRuntime(prompt, agent, ctx);
};
runtime.nativeMcp = () => true;
const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';
const ticketRuns = (id) => spy.calls.filter((c) => !c.prompt.startsWith('[[') && c.ctx?.ticket?.id === id).length;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-perm-'));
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
  A = (await root.call('POST', '/api/projects', { name: 'Cliente A' })).data;
  B = (await root.call('POST', '/api/projects', { name: 'Cliente B' })).data;
  for (const p of [A, B]) await root.call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }, { username: 'mia', role: 'manager' }] });
  await root.call('PUT', `/api/projects/${B.id}/members`, { members: [{ username: 'ben', role: 'member' }] });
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
const propose = (tool, titulo, args = {}) => 'He mirado el inventario. Propongo este cambio.\n\n' + block('cambios', [
  { connector: 'cmdb', tool, arguments: { titulo, ...args }, title: `${tool} «${titulo}»`, reason: 'Hace falta' },
]);
async function newTicket(who, project, titulo, tool = 'crear', agent = 'sysadmin') {
  spy.script = (prompt) => (prompt.startsWith('[[') ? null : propose(tool, titulo));
  const t = (await who.call('POST', '/api/tickets', { title: `Inventariar ${titulo}`, description: 'Sala B.', assignee_id: agent, priority: 'medium', project_id: project.id })).data;
  return t;
}
async function runAndWait(who, t) {
  assert.ok((await who.call('POST', `/api/tickets/${t.id}/run`)).status < 300);
  await idle(t.id);
}
const pending = (t) => db.prepare("SELECT * FROM connector_actions WHERE source_type = 'ticket' AND source_id = ? AND status = 'proposed'").all(t.id);
const allOf = (t) => db.prepare("SELECT * FROM connector_actions WHERE source_type = 'ticket' AND source_id = ?").all(t.id);
const answer = (who, body) => who.call('POST', '/api/permisos/responder', body);
const events = (type) => db.prepare('SELECT * FROM events WHERE type = ?').all(type);
const ruleOf = (id) => db.prepare('SELECT * FROM permission_rules WHERE id = ?').get(id);

test('«solo esta vez»: el cambio se hace, no queda ninguna regla y la tarea sigue', async () => {
  const t = await newTicket(mia, A, 'Switch 1');
  await runAndWait(mia, t);
  const [ch] = pending(t);
  assert.ok(ch);
  const before = db.prepare('SELECT COUNT(*) AS n FROM permission_rules').get().n;
  const r = await answer(mia, { kind: 'change', id: ch.id, decision: 'once' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.rule, null);
  assert.equal(db.prepare('SELECT status FROM connector_actions WHERE id = ?').get(ch.id).status, 'applied');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM permission_rules').get().n, before);
  assert.ok(events('permission_answered').some((e) => JSON.parse(e.detail).decision === 'once'), 'queda en el registro');
  assert.equal(r.data.resumed, true, 'la tarea que esperaba vuelve a la cola');
});

test('«no»: el cambio se descarta, el agente recibe un aviso de no autorizado y no queda regla', async () => {
  const t = await newTicket(mia, A, 'Switch 2');
  await runAndWait(mia, t);
  const [ch] = pending(t);
  const r = await answer(mia, { kind: 'change', id: ch.id, decision: 'deny' });
  assert.equal(r.status, 200);
  assert.equal(db.prepare('SELECT status FROM connector_actions WHERE id = ?').get(ch.id).status, 'dismissed');
  assert.ok(db.prepare("SELECT 1 AS x FROM ticket_comments WHERE ticket_id = ? AND body LIKE 'NO AUTORIZADO%'").get(t.id), 'el agente lo sabe');
  assert.equal(listRules(db, { admin: true }).length, 0);
});

test('«recordar»: la siguiente vez se hace sin preguntar, queda en el registro como «permitido por regla» y no avisa a nadie', async () => {
  const t1 = await newTicket(mia, A, 'Switch 3');
  await runAndWait(mia, t1);
  const [ch] = pending(t1);
  const r = await answer(mia, { kind: 'change', id: ch.id, decision: 'always' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await idle(t1.id); // la tarea que esperaba vuelve a la cola y, ya con la regla, el cambio pasa solo
  const rule = ruleOf(r.data.rule.id);
  const usesBefore = rule.uses;
  assert.deepEqual([rule.effect, rule.kind, rule.agent_id, rule.project_id, rule.connector_id, rule.tool], ['allow', 'tool', 'sysadmin', A.id, cmdb.id, 'crear'], 'el ámbito más estrecho');
  assert.equal(rule.created_by, 'user:mia');
  const t2 = await newTicket(mia, A, 'Switch 4');
  await runAndWait(mia, t2);
  assert.equal(pending(t2).length, 0, 'nada pendiente: no se pregunta');
  const [done] = allOf(t2);
  assert.equal(done.status, 'applied');
  assert.equal(done.decided_by, `regla:${rule.id}`);
  assert.equal(ruleOf(rule.id).uses, usesBefore + 1);
  assert.ok(ruleOf(rule.id).last_used_at);
  const ev = events('permission_rule_allowed').filter((e) => JSON.parse(e.detail).rule === rule.id);
  assert.equal(ev.length, usesBefore + 1, 'permitido por regla, en el registro');
  const inbox = (await mia.call('GET', '/api/inbox')).data.items;
  assert.ok(!inbox.some((i) => i.key === `change:${done.id}`), 'ni tarjeta en la Bandeja');
});

test('sin fugas: otro agente, otro proyecto u otra herramienta siguen preguntando', async () => {
  // otro agente en el mismo proyecto
  const other = db.prepare("SELECT id FROM agents WHERE id <> 'sysadmin' AND id NOT IN ('it-manager') LIMIT 1").get().id;
  const t1 = await newTicket(mia, A, 'Otro agente', 'crear', other);
  await runAndWait(mia, t1);
  assert.equal(pending(t1).length, 1, 'otro agente: pregunta');
  // otro proyecto
  const t2 = await newTicket(root, B, 'Otro proyecto');
  await runAndWait(root, t2);
  assert.equal(pending(t2).length, 1, 'otro proyecto: pregunta');
  // otra herramienta (destructiva) del mismo conector
  const t3 = await newTicket(mia, A, 'Otra herramienta', 'borrar');
  await runAndWait(mia, t3);
  assert.equal(pending(t3).length, 1, 'otra herramienta: pregunta');
  for (const t of [t1, t2, t3]) for (const c of pending(t)) await root.call('POST', `/api/changes/${c.id}/dismiss`);
});

test('revocar: deja de aplicarse al instante; solo quien puede, puede revocar', async () => {
  const [rule] = listRules(db, { admin: true });
  assert.ok(rule);
  assert.equal((await ana.call('DELETE', `/api/permisos/reglas/${rule.id}`)).status, 403, 'un miembro sin responsabilidad no revoca');
  assert.equal((await ben.call('DELETE', `/api/permisos/reglas/${rule.id}`)).status, 403);
  const r = await mia.call('DELETE', `/api/permisos/reglas/${rule.id}`);
  assert.equal(r.status, 200);
  assert.ok(ruleOf(rule.id).revoked_at);
  assert.ok(events('permission_rule_revoked').length >= 1);
  const t = await newTicket(mia, A, 'Tras revocar');
  await runAndWait(mia, t);
  assert.equal(pending(t).length, 1, 'otra vez pregunta');
  await root.call('POST', `/api/changes/${pending(t)[0].id}/dismiss`);
});

test('«no, nunca»: una regla de «no» frena el cambio con motivo y se lo dice al agente', async () => {
  const t1 = await newTicket(mia, A, 'Switch 5');
  await runAndWait(mia, t1);
  const [ch] = pending(t1);
  const r = await answer(mia, { kind: 'change', id: ch.id, decision: 'never' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(ruleOf(r.data.rule.id).effect, 'deny');
  await idle(t1.id);
  const deniedBefore = events('permission_rule_denied').length;
  const t2 = await newTicket(mia, A, 'Switch 6');
  await runAndWait(mia, t2);
  const [blocked] = allOf(t2);
  assert.equal(blocked.status, 'dismissed');
  assert.equal(blocked.decided_by, `regla:${r.data.rule.id}`);
  assert.ok(db.prepare("SELECT 1 AS x FROM ticket_comments WHERE ticket_id = ? AND body LIKE 'NO AUTORIZADO%'").get(t2.id));
  assert.equal(events('permission_rule_denied').length, deniedBefore + 1);
  await mia.call('DELETE', `/api/permisos/reglas/${r.data.rule.id}`);
});

test('quién puede crear: ámbitos amplios solo un administrador; un miembro, nada', async () => {
  const t = await newTicket(mia, A, 'Switch 7');
  await runAndWait(mia, t);
  const [ch] = pending(t);
  const wide = await answer(mia, { kind: 'change', id: ch.id, decision: 'always', scope: { agent: 'any' } });
  assert.equal(wide.status, 403, 'cualquier agente: administrador');
  const allProjects = await answer(mia, { kind: 'change', id: ch.id, decision: 'always', scope: { project: 'all' } });
  assert.equal(allProjects.status, 403, 'todos los proyectos: administrador');
  assert.equal((await answer(ana, { kind: 'change', id: ch.id, decision: 'always' })).status, 403, 'miembro sin responsabilidad');
  assert.equal((await answer(ben, { kind: 'change', id: ch.id, decision: 'once' })).status, 404, 'quien no ve el proyecto no lo ve');
  assert.equal(db.prepare("SELECT status FROM connector_actions WHERE id = ?").get(ch.id).status, 'proposed', 'nada cambió');
  const manual = await ana.call('POST', '/api/permisos/reglas', { effect: 'allow', kind: 'tool', agent_id: 'sysadmin', project_id: A.id, connector_id: cmdb.id, tool: 'crear' });
  assert.equal(manual.status, 403);
  const okAdmin = await answer(root, { kind: 'change', id: ch.id, decision: 'always', scope: { agent: 'any', project: 'all', action: 'all' }, expiry: '30d' });
  assert.equal(okAdmin.status, 200, JSON.stringify(okAdmin.data));
  const rule = ruleOf(okAdmin.data.rule.id);
  assert.deepEqual([rule.agent_id, rule.project_id, rule.tool], [null, null, null]);
  assert.ok(rule.expires_at > Date.now());
  await root.call('DELETE', `/api/permisos/reglas/${rule.id}`);
});

test('caducidad: una regla vencida deja de valer', async () => {
  const t = await newTicket(mia, A, 'Switch 8');
  await runAndWait(mia, t);
  const [ch] = pending(t);
  const r = await answer(mia, { kind: 'change', id: ch.id, decision: 'always', expiry: '30d' });
  assert.equal(r.status, 200);
  const id = r.data.rule.id;
  assert.ok(ruleOf(id).expires_at > Date.now());
  const req = changeRequest(db, { agent_id: 'sysadmin', project_id: A.id, connector_id: cmdb.id, tool: 'crear', arguments: {} });
  assert.equal(decide(db, req).decision, 'allow');
  assert.equal(decide(db, req, Date.now() + 31 * 86_400_000).decision, 'ask', 'a los 31 días ya no vale');
  db.prepare('UPDATE permission_rules SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, id);
  assert.equal(decide(db, req).decision, 'ask');
  assert.equal(matchingRules(db, req).length, 0);
});

test('límites duros: lo crítico nunca se recuerda como «siempre» y la tarjeta solo ofrece «solo esta vez» y «no»', async () => {
  const t = await newTicket(mia, A, 'Borrar inventario', 'borrar');
  await runAndWait(mia, t);
  const [ch] = pending(t);
  const r = await answer(mia, { kind: 'change', id: ch.id, decision: 'always' });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /no se puede recordar/i);
  assert.equal((await answer(mia, { kind: 'change', id: ch.id, decision: 'never' })).status, 409, 'tampoco un «nunca» recordado');
  const list = (await mia.call('GET', `/api/changes?ticket_id=${t.id}&status=proposed`)).data;
  assert.equal(list[0].perm.rememberable, false);
  assert.ok(list[0].perm.critical.why);
  const item = (await mia.call('GET', '/api/inbox')).data.items.find((i) => i.key === `change:${ch.id}`);
  assert.deepEqual(item.actions.map((a) => a.id).filter((x) => x === 'apply' || x === 'dismiss' || x === 'always' || x === 'never'), ['apply', 'dismiss']);
  // a mano tampoco: el administrador no puede dejar un «permitir siempre» de una herramienta destructiva
  const manual = await root.call('POST', '/api/permisos/reglas', { effect: 'allow', kind: 'tool', agent_id: 'sysadmin', project_id: A.id, connector_id: cmdb.id, tool: 'borrar' });
  assert.equal(manual.status, 409);
  // una vez, sí
  assert.equal((await answer(mia, { kind: 'change', id: ch.id, decision: 'once' })).status, 200);
});

test('clases críticas: borrar, masivo, dinero, credenciales, permisos, auditoría, asignar, prioridad alta y máquinas', () => {
  const k = (name, args) => classifyTool({ name }, args).sort().join(',');
  assert.match(k('delete_user'), /destructive/);
  assert.match(k('bulk_update'), /mass/);
  assert.match(k('refund_payment'), /financial/);
  assert.match(k('rotate_secret'), /credentials/);
  assert.match(k('set_role'), /permissions/);
  assert.match(k('audit_log_disable'), /audit/);
  assert.deepEqual(classifyTool({ name: 'crear' }), [], 'crear algo normal no es crítico');
  assert.deepEqual(classifyTool({ name: 'buscar' }), []);
  assert.ok(classifyTool({ name: 'crear', destructive: true }).includes('destructive'), 'la marca del conector manda');
  assert.ok(classifyPlan({ priority: 'urgent', text: 'x' }).includes('priority'));
  assert.deepEqual(classifyPlan({ priority: 'medium', text: 'x' }), []);
  assert.ok(classifySecret({ type: 'ssh_key' }).length > 0, 'una clave SSH es una sesión en una máquina');
  assert.ok(criticalReason(['destructive']).why);
});

test('un bloqueo del administrador gana a una regla de «permitir»', async () => {
  const t = await newTicket(mia, A, 'Switch 9');
  await runAndWait(mia, t);
  const [ch] = pending(t);
  const r = await answer(mia, { kind: 'change', id: ch.id, decision: 'always' });
  assert.equal(r.status, 200);
  const req = () => changeRequest(db, { agent_id: 'sysadmin', project_id: A.id, connector_id: cmdb.id, tool: 'crear', arguments: {} });
  assert.equal(decide(db, req()).decision, 'allow');
  await root.call('PUT', `/api/mcp/${cmdb.id}/tools/crear`, { policy: 'off' }); // el administrador la quita
  const blocked = req();
  assert.ok(blocked.blocked, 'el motor ve el bloqueo');
  assert.equal(decide(db, blocked).decision, 'ask');
  assert.ok(decide(db, blocked).blocked);
  // y con el proyecto en «solo consulta», los planes tampoco se aprueban solos
  await root.call('PUT', `/api/mcp/${cmdb.id}/tools/crear`, { policy: 'approve' });
  await mia.call('DELETE', `/api/permisos/reglas/${r.data.rule.id}`);
  const [leftover] = pending(t); if (leftover) await root.call('POST', `/api/changes/${leftover.id}/dismiss`);
});

test('duplicados: dos peticiones idénticas pendientes son una sola tarjeta', async () => {
  spy.script = (prompt) => (prompt.startsWith('[[') ? null : propose('crear', 'Repetido'));
  const t = (await mia.call('POST', '/api/tickets', { title: 'Inventariar Repetido', description: 'x', assignee_id: 'sysadmin', priority: 'medium', project_id: A.id })).data;
  await runAndWait(mia, t);
  await runAndWait(mia, t);
  const rows = pending(t);
  assert.equal(rows.length, 1, 'una sola tarjeta');
  assert.equal(rows[0].repeats, 1, 'cuenta las veces que insistió');
  const card = (await mia.call('GET', `/api/changes?ticket_id=${t.id}&status=proposed`)).data[0];
  assert.equal(card.id, rows[0].id);
  await mia.call('POST', `/api/changes/${rows[0].id}/dismiss`);
});

test('la tarjeta dice qué se pide: agente, acción, conector, proyecto y lo que cambiaría', async () => {
  const t = await newTicket(mia, A, 'Tarjeta clara');
  await runAndWait(mia, t);
  const [c] = (await mia.call('GET', `/api/changes?ticket_id=${t.id}&status=proposed`)).data;
  const p = c.perm;
  assert.equal(p.kind, 'change');
  assert.equal(p.rememberable, true);
  assert.ok(p.agent?.name && p.action && p.project?.name === 'Cliente A');
  assert.deepEqual(p.expiries.map((e) => e.id).filter((x) => x === 'forever' || x === '30d'), ['forever', '30d']);
  assert.ok(p.expiries.every((e) => e.id !== 'project_end'), 'sin proyecto de trabajo no se ofrece «hasta que acabe»');
  assert.deepEqual(p.can_widen, { agent: false, project: false }, 'un responsable de proyecto no ve «cualquier agente»');
  const adminView = (await root.call('GET', `/api/changes?ticket_id=${t.id}&status=proposed`)).data[0].perm;
  assert.deepEqual(adminView.can_widen, { agent: true, project: true });
  await mia.call('POST', `/api/changes/${c.id}/dismiss`);
});

test('reglas a mano, edición de ámbito, caducidad y de «permitir» a «no», todo con registro', async () => {
  const created = await mia.call('POST', '/api/permisos/reglas', { effect: 'allow', kind: 'tool', agent_id: 'sysadmin', project_id: A.id, connector_id: cmdb.id, tool: 'crear', note: 'Alta de equipos' });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.id;
  const dup = await mia.call('POST', '/api/permisos/reglas', { effect: 'allow', kind: 'tool', agent_id: 'sysadmin', project_id: A.id, connector_id: cmdb.id, tool: 'crear' });
  assert.equal(dup.data.id, id, 'una igual no se duplica');
  const edited = await mia.call('PATCH', `/api/permisos/reglas/${id}`, { effect: 'deny' });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  const live = (await mia.call('GET', '/api/permisos/reglas')).data;
  assert.equal(live.filter((r) => r.state === 'active' && r.effect === 'deny').length, 1);
  assert.ok(live[0].sentence && live[0].scope, 'frase llana y ámbito');
  assert.equal((await ben.call('GET', '/api/permisos/reglas')).data.length, 0, 'ben no ve las reglas del proyecto A');
  assert.equal((await ana.call('PATCH', `/api/permisos/reglas/${edited.data.id}`, { effect: 'allow' })).status, 403);
  const agent = (await mia.call('GET', '/api/permisos/agente/sysadmin')).data;
  assert.ok(Array.isArray(agent) && agent.some((r) => r.effect === 'deny'), 'la ficha del agente lista lo que le toca');
  assert.ok(events('permission_rule_edited').length >= 1);
  await mia.call('DELETE', `/api/permisos/reglas/${edited.data.id}`);
});

test('planes: una regla aprueba o rechaza sola, salvo los de prioridad alta', async () => {
  await wait(() => !db.prepare("SELECT 1 AS x FROM jobs WHERE status IN ('queued', 'running')").get(), 'sin tareas en marcha');
  for (const r of listRules(db, { admin: true })) if (r.state === 'active') await root.call('DELETE', `/api/permisos/reglas/${r.id}`);
  const mkPlan = (priority) => {
    const id = randomUUID();
    db.prepare("INSERT INTO tickets (id, title, description, status, priority, project_id, assignee_id, created_at, updated_at) VALUES (?, 'Plan', 'x', 'todo', ?, ?, 'sysadmin', 1, 1)").run(id, priority, A.id);
    return db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  };
  db.prepare('UPDATE projects SET allow_actions = 1 WHERE id = ?').run(A.id);
  const ticket = mkPlan('medium');
  const urgent = mkPlan('urgent');
  const ap = db.prepare('SELECT * FROM approvals WHERE id = ?').get(requestApproval(db, { ticket, runId: 'run-x', plan: 'Reiniciar el servicio X' }));
  const apUrgent = db.prepare('SELECT * FROM approvals WHERE id = ?').get(requestApproval(db, { ticket: urgent, runId: 'run-x', plan: 'Reiniciar el servicio X' }));
  assert.equal(decide(db, planRequest(db, ap, ticket)).decision, 'ask');
  assert.equal((await root.call('POST', '/api/permisos/reglas', { effect: 'allow', kind: 'plan', agent_id: 'sysadmin', project_id: A.id })).status, 201);
  assert.equal(decide(db, planRequest(db, ap, ticket)).decision, 'allow');
  assert.equal(decide(db, planRequest(db, apUrgent, urgent)).decision, 'ask', 'prioridad alta: siempre una persona');
  const withoutAgent = await root.call('POST', '/api/permisos/reglas', { effect: 'allow', kind: 'plan', project_id: A.id });
  assert.equal(withoutAgent.status, 400, 'un «permitir» de planes exige agente y proyecto');
  // «solo esta vez» y «no» sobre planes
  const once = await answer(mia, { kind: 'plan', id: ap.id, decision: 'once' });
  assert.equal(once.status, 200, JSON.stringify(once.data));
  assert.ok(['approved', 'consumed'].includes(db.prepare('SELECT status FROM approvals WHERE id = ?').get(ap.id).status));
  const no = await answer(mia, { kind: 'plan', id: apUrgent.id, decision: 'deny', reason: 'No toques ese servicio' });
  assert.equal(no.status, 200, JSON.stringify(no.data));
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(apUrgent.id).status, 'rejected');
  assert.equal((await answer(mia, { kind: 'plan', id: apUrgent.id, decision: 'always' })).status, 409);
  for (const r of listRules(db, { admin: true })) await root.call('DELETE', `/api/permisos/reglas/${r.id}`);
});

test('máquinas: una regla se salta la aprobación; el ámbito se ciñe a la plantilla', () => {
  const req = (template, agent = 'sysadmin', project = A.id) => vmRequest(db, { projectId: project, agentId: agent, template });
  createRule(db, { effect: 'allow', kind: 'vm', agent_id: 'sysadmin', project_id: A.id, target: 'linux-pruebas' }, { actor: 'user:root', access: { admin: true } });
  assert.equal(decide(db, req('linux-pruebas')).decision, 'allow');
  assert.equal(decide(db, req('windows-server')).decision, 'ask', 'otra plantilla');
  assert.equal(decide(db, req('linux-pruebas', 'sysadmin', B.id)).decision, 'ask', 'otro proyecto');
  assert.equal(decide(db, req('linux-pruebas', 'otro-agente')).decision, 'ask', 'otro agente');
  createRule(db, { effect: 'deny', kind: 'vm', agent_id: 'sysadmin', project_id: A.id, target: 'linux-pruebas' }, { actor: 'user:root', access: { admin: true } });
  assert.equal(decide(db, req('linux-pruebas')).decision, 'deny', 'un «no» gana a un «sí»');
  for (const r of listRules(db, { admin: true })) db.prepare('UPDATE permission_rules SET revoked_at = 1 WHERE id = ?').run(r.id);
});

test('credenciales: solo esta vez (1 hora), no y recordar; solo administradores; lo crítico no se recuerda', async () => {
  vault.create({ name: 'portal-proveedor', type: 'web_login', level: 'read', scope: 'project', project_id: A.id, fields: { password: 'clave-larga-123' }, params: { login_url: 'https://portal.example.com/login', username: 'tecnico' } });
  const ask = () => vault.createRequest({ agent_id: 'sysadmin', project_id: A.id, secret: 'portal-proveedor', reason: 'Entrar al portal' });
  const q1 = ask();
  assert.equal((await answer(mia, { kind: 'secret', id: q1, decision: 'once' })).status, 403, 'un responsable de proyecto no decide credenciales');
  const once = await answer(root, { kind: 'secret', id: q1, decision: 'once' });
  assert.equal(once.status, 200, JSON.stringify(once.data));
  assert.equal(vault.request(q1).status, 'approved');
  const g = vault.grants().find((x) => x.request_id === q1);
  assert.ok(g && !g.forever && g.expires_at - Date.now() <= 3_600_000 + 5000, 'una hora');
  const q2 = ask();
  const no = await answer(root, { kind: 'secret', id: q2, decision: 'deny' });
  assert.equal(no.status, 200);
  assert.equal(vault.request(q2).status, 'rejected');
  const q3 = ask();
  const always = await answer(root, { kind: 'secret', id: q3, decision: 'always' });
  assert.equal(always.status, 200, JSON.stringify(always.data));
  assert.equal(vault.grants().find((x) => x.request_id === q3)?.forever, true);
  const rule = ruleOf(always.data.rule.id);
  assert.deepEqual([rule.kind, rule.target, rule.agent_id, rule.project_id], ['secret', 'portal-proveedor', 'sysadmin', A.id]);
  // el motor la encuentra y una distinta no
  assert.equal(decide(db, secretRequest({ agentId: 'sysadmin', projectId: A.id, secret: { name: 'portal-proveedor' } })).decision, 'allow');
  assert.equal(decide(db, secretRequest({ agentId: 'sysadmin', projectId: A.id, secret: { name: 'otra' } })).decision, 'ask');
  assert.equal(decide(db, secretRequest({ agentId: 'sysadmin', projectId: B.id, secret: { name: 'portal-proveedor' } })).decision, 'ask');
  // revocar la regla retira también la concesión
  assert.equal((await root.call('DELETE', `/api/permisos/reglas/${rule.id}`)).status, 200);
  assert.equal(vault.grants().find((x) => x.request_id === q3), undefined, 'revocada la regla, la concesión cae');
  // una clave SSH da una sesión en una máquina: solo esta vez
  vault.create({ name: 'ssh-servidor', type: 'ssh_key', level: 'write', scope: 'project', project_id: A.id, fields: { private_key: 'clave-privada-falsa-1234' }, params: { host: 'h', username: 'u' } });
  const q4 = vault.createRequest({ agent_id: 'sysadmin', project_id: A.id, secret: 'ssh-servidor', reason: 'Entrar' });
  const sshAlways = await answer(root, { kind: 'secret', id: q4, decision: 'always' });
  assert.equal(sshAlways.status, 409, JSON.stringify(sshAlways.data));
  assert.equal((await answer(root, { kind: 'secret', id: q4, decision: 'deny' })).status, 200);
});

test('Bandeja: cada petición ofrece las respuestas y una regla usada no genera tarjeta', async () => {
  const t = await newTicket(mia, A, 'Para la bandeja');
  await runAndWait(mia, t);
  const [c] = pending(t);
  const item = (await mia.call('GET', '/api/inbox')).data.items.find((i) => i.key === `change:${c.id}`);
  assert.deepEqual(item.actions.map((a) => a.id), ['apply', 'always', 'howto', 'redirect', 'dismiss', 'never']);
  const always = item.actions.find((a) => a.id === 'always');
  assert.equal(always.path, '/api/permisos/responder');
  assert.deepEqual(always.choices.map((x) => x.body.expiry), ['forever', '30d']);
  assert.equal(item.actions.find((a) => a.id === 'apply').body.decision, 'once');
  assert.equal(item.actions.find((a) => a.id === 'never').body.decision, 'never');
  await mia.call('POST', `/api/changes/${c.id}/dismiss`);
});

test('el prompt explica a los agentes cómo pedir permiso y qué hacer ante un «no autorizado»', () => {
  const text = getPrompt(db, 'tickets.permisos');
  assert.match(text, /NO AUTORIZADO/);
  assert.match(text, /no (vuelvas|lo repitas)/i);
});
