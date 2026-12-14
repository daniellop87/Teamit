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
import { MAX_CONTINUATIONS, mockRuntime, needsLocalShell } from '../src/runner.js';
import { approve, requestApproval } from '../src/approvals.js';
import { createRule } from '../src/permissions.js';

/**
 * El camino de un cambio en un conector cuando este equipo NO puede ejecutar órdenes locales (Windows, sin aislamiento):
 * propuesta → regla recordada (o plan aprobado) → lo hace Teamit → el resultado vuelve al agente, que sigue. Nunca pasa por
 * la fase «acción» ni falla con «Las acciones aprobadas solo se ejecutan aisladas». Conector de mentira, runtime de mentira.
 */

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const FAKE = join(import.meta.dirname, 'helpers', 'fake-mcp.mjs');
const PASS = 'contrasena-larga-1';
let db, vault, server, base, tmp, root, P, cmdb;

const spy = { calls: [], script: null };
// Como claudeRuntime en Windows: en modo plan funciona; cualquier otro modo («acción») se rechaza por falta de aislamiento.
const runtime = async (prompt, agent, ctx) => {
  spy.calls.push({ prompt, agent: agent.id, mode: ctx.permissionMode, ticket: ctx.runId });
  const out = spy.script ? await spy.script(prompt, agent, ctx) : null;
  return out ?? mockRuntime(prompt, agent, ctx);
};
runtime.nativeMcp = () => true;
runtime.preflight = ({ permissionMode }) => { if (permissionMode && permissionMode !== 'plan') throw new Error('Las acciones aprobadas solo se ejecutan aisladas'); };
const block = (name, list) => '```' + name + '\n' + JSON.stringify(list) + '\n```';

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-sinais-'));
  const desktop = join(tmp, 'Claude');
  mkdirSync(desktop);
  writeFileSync(join(desktop, 'claude_desktop_config.json'), JSON.stringify({ mcpServers: { cmdb: { command: process.execPath, args: [FAKE], env: { FAKE_MCP: '' } } } }));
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
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  server = createApp({ db, vault, runtime, settings: { runtime: 'claude' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root');
  P = (await root.call('POST', '/api/projects', { name: 'Cliente Windows' })).data;
  await root.call('POST', `/api/projects/${P.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  // Puede actuar, pero cada cambio lo decide una persona (o una regla): ni autonomía total ni interruptor de escritura.
  await root.call('PATCH', `/api/projects/${P.id}`, { autonomy: 'proponer' });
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
  for (let i = 0; i < 600; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 15)); }
  throw new Error(`no se cumplió: ${what}`);
};
const idle = (id) => wait(() => {
  const busy = db.prepare("SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status IN ('queued', 'running')").get(id);
  const t = db.prepare('SELECT status FROM tickets WHERE id = ?').get(id);
  return !busy && ['review', 'blocked', 'done'].includes(t.status);
}, 'el agente termina');
const changesOf = (id) => db.prepare("SELECT * FROM connector_actions WHERE source_type = 'ticket' AND source_id = ? ORDER BY created_at").all(id);
const comments = (id) => db.prepare('SELECT author, body FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at').all(id);
const runsOf = (id) => db.prepare('SELECT mode, status, output FROM runs WHERE ticket_id = ? ORDER BY started_at').all(id);
const promptsOf = (title) => spy.calls.filter((c) => !c.prompt.startsWith('[[') && c.prompt.includes(title));
// Un plan aprobado necesita la ejecución en la que se propuso.
const planRun = (ticketId) => { const id = randomUUID(); db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at, finished_at) VALUES (?, ?, 'sysadmin', 'succeeded', ?, ?)").run(id, ticketId, Date.now() - 1000, Date.now() - 900); return id; };
const newTicket = async (title) => (await root.call('POST', '/api/tickets', { title, description: 'Sala B.', assignee_id: 'sysadmin', priority: 'medium', project_id: P.id })).data;

test('needsLocalShell: el bloque ```shell_local o un bloque de consola; un plan de conectores, no', () => {
  assert.equal(needsLocalShell('1. Crear el CI en la CMDB'), false);
  assert.equal(needsLocalShell('Pasos:\n```cambios\n[]\n```'), false);
  assert.equal(needsLocalShell('```shell_local\n[{"motivo":"x"}]\n```'), true);
  assert.equal(needsLocalShell('```powershell\nRestart-Service x\n```'), true);
  assert.equal(needsLocalShell('```bash\nsystemctl restart x\n```'), true);
});

test('sin aislamiento: propuesta → regla recordada → lo hace Teamit → el agente sigue con el resultado', async () => {
  const rule = createRule(db, { effect: 'allow', kind: 'tool', agent_id: null, project_id: null, connector_id: cmdb.id, tool: 'crear', note: 'prueba' }, { actor: 'Daniel (preparar equipo)', access: { admin: true } });
  const title = 'Dar de alta el switch del CPD';
  spy.script = (prompt) => {
    if (prompt.startsWith('[[') || !prompt.includes(title)) return null;
    // Primera vuelta: propone el cambio. Segunda: ya ve el resultado en la conversación y termina.
    if (/Resultado: Creado: SW-CPD-01/.test(prompt)) return 'Comprobado: el switch SW-CPD-01 ya está en la CMDB. Terminado.';
    return 'Lo doy de alta.\n\n' + block('cambios', [{ connector: 'cmdb', tool: 'crear', arguments: { titulo: 'SW-CPD-01' }, title: 'Alta de SW-CPD-01', reason: 'Falta en el inventario' }]);
  };
  const t = await newTicket(title);
  assert.ok((await root.call('POST', `/api/tickets/${t.id}/run`)).status < 300);
  await idle(t.id);
  const [ch] = changesOf(t.id);
  assert.equal(ch.status, 'applied');
  assert.equal(ch.decided_by, `regla:${rule.id}`);
  const said = comments(t.id).map((c) => c.body).join('\n');
  assert.match(said, /Cambio aprobado y hecho: Alta de SW-CPD-01.*Resultado: Creado: SW-CPD-01/, 'el resultado queda en la conversación');
  assert.doesNotMatch(said, /solo se ejecutan aisladas|sin aislamiento/);
  const runs = runsOf(t.id);
  assert.deepEqual(runs.map((r) => [r.mode, r.status]), [['plan', 'succeeded'], ['plan', 'succeeded']], 'sigue con los resultados, nunca en «acción»');
  assert.match(promptsOf(title).at(-1).prompt, /Resultado: Creado: SW-CPD-01/, 'la segunda vuelta recibe el resultado');
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t.id).status, 'review');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM approvals WHERE ticket_id = ?').get(t.id).n, 0, 'sin plan para una fase «acción» imposible');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE ticket_id = ? AND status = 'failed'").get(t.id).n, 0);
  db.prepare('UPDATE permission_rules SET revoked_at = ? WHERE id = ?').run(Date.now(), rule.id);
});

test('sin aislamiento: lo mismo ya hecho no se vuelve a hacer y las vueltas automáticas tienen tope', async () => {
  const rule = createRule(db, { effect: 'allow', kind: 'tool', agent_id: null, project_id: null, connector_id: cmdb.id, tool: 'crear' }, { actor: 'prueba', access: { admin: true } });
  const title = 'Inventario que se repite';
  let n = 0;
  spy.script = (prompt) => {
    if (prompt.startsWith('[[') || !prompt.includes(title)) return null;
    n += 1; // siempre propone algo nuevo: sin tope seguiría para siempre
    return block('cambios', [{ connector: 'cmdb', tool: 'crear', arguments: { titulo: `E-${n}` }, title: `Alta E-${n}`, reason: 'x' }]);
  };
  const t = await newTicket(title);
  await root.call('POST', `/api/tickets/${t.id}/run`);
  await idle(t.id);
  assert.equal(runsOf(t.id).length, 1 + MAX_CONTINUATIONS, 'como mucho las vueltas permitidas');
  // Repetir exactamente lo ya hecho no lo hace otra vez (no crea el elemento dos veces) y no relanza.
  spy.script = (prompt) => (prompt.includes(title) ? block('cambios', [{ connector: 'cmdb', tool: 'crear', arguments: { titulo: 'E-1' }, title: 'Alta E-1', reason: 'x' }]) : null);
  db.prepare("UPDATE tickets SET status = 'todo' WHERE id = ?").run(t.id);
  db.prepare("INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, 'root', 'Sigue, por favor', ?)").run(randomUUID(), t.id, Date.now());
  const before = changesOf(t.id).length;
  await root.call('POST', `/api/tickets/${t.id}/run`);
  await idle(t.id);
  assert.equal(changesOf(t.id).length, before, 'no se propone ni se hace dos veces');
  db.prepare('UPDATE permission_rules SET revoked_at = ? WHERE id = ?').run(Date.now(), rule.id);
});

test('plan aprobado con solo escrituras en conectores: no falla en «acción»; se hace por los conectores y lo crítico sigue preguntando', async () => {
  const title = 'Alta de las impresoras de la planta 2';
  const t = await newTicket(title);
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id);
  // Un plan de solo conectores que una persona aprobó (p. ej. antes de pasar a este equipo).
  const aid = requestApproval(db, { ticket, runId: planRun(t.id), plan: '1. Dar de alta IMP-201 en la CMDB.\n2. Borrar la ficha vieja IMP-OLD.' });
  approve(db, aid, 'user:root', 'Adelante');
  spy.script = (prompt) => {
    if (prompt.startsWith('[[') || !prompt.includes(title)) return null;
    if (/PLAN APROBADO/.test(prompt)) {
      return 'Sigo el plan.\n\n' + block('cambios', [
        { connector: 'cmdb', tool: 'crear', arguments: { titulo: 'IMP-201' }, title: 'Alta IMP-201', reason: 'Paso 1 del plan' },
        { connector: 'cmdb', tool: 'borrar', arguments: { id: 'IMP-OLD' }, title: 'Borrar IMP-OLD', reason: 'Paso 2 del plan' },
      ]);
    }
    return 'Revisado.';
  };
  const r = await root.call('POST', `/api/tickets/${t.id}/run`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.mode, 'plan', 'no entra en «acción»');
  assert.equal(r.data.plan_applied, 1);
  await idle(t.id);
  const [made, removed] = changesOf(t.id);
  assert.equal(made.status, 'applied', 'lo ordinario se hace como aprobado con el plan');
  assert.match(made.decided_by, /root \(plan aprobado\)/);
  assert.equal(removed.status, 'proposed', 'borrar es crítico: sigue esperando a una persona');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(aid).status, 'consumed');
  assert.ok(db.prepare("SELECT 1 AS x FROM events WHERE type = 'run_acting_connectors' AND entity_id = ?").get(t.id));
  assert.doesNotMatch(comments(t.id).map((c) => c.body).join('\n'), /solo se ejecutan aisladas|no puede ejecutar acciones/);
  assert.equal(runsOf(t.id).filter((x) => x.mode === 'act').length, 0);
  await root.call('POST', `/api/changes/${removed.id}/dismiss`);
});

test('plan aprobado que SÍ necesita la consola: no se gasta, se explica una sola vez y no se reintenta en bucle', async () => {
  const title = 'Reiniciar el servicio de impresión';
  const t = await newTicket(title);
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id);
  const aid = requestApproval(db, { ticket, runId: planRun(t.id), plan: '1. Reiniciar el servicio:\n```powershell\nRestart-Service spooler\n```' });
  approve(db, aid, 'user:root', 'Adelante');
  for (let i = 0; i < 2; i++) {
    db.prepare("UPDATE tickets SET status = 'todo' WHERE id = ?").run(t.id);
    const r = await root.call('POST', `/api/tickets/${t.id}/run`);
    assert.equal(r.status, 409);
  }
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(aid).status, 'approved', 'la aprobación sigue para cuando haya aislamiento');
  assert.equal(comments(t.id).filter((c) => /sin aislamiento/.test(c.body)).length, 1, 'una sola explicación');
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id = ?').get(t.id).status, 'review', 'con su estudio hecho, queda para revisar (no «Por hacer» eterno)');
});
