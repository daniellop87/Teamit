import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { heartbeatOnce, recoverOrphans, runTicket } from '../src/runner.js';
import { backupName, backupTo, listBackups, pruneBackups, startBackups, validateBackup } from '../src/backups.js';
import { createApp } from '../src/server.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';

let db;
const servers = [];

before(() => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
});
after(() => { for (const s of servers) { s.worker.shutdown(100); s.closeAllConnections(); s.close(); } });

/** Arranca una app con un runtime controlable por el test. */
async function boot(runtime, opts = {}) {
  const server = createApp({ insecureNoAuth: true, db, runtime, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return { server, base, call, worker: server.worker };
}
const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout esperando la condicion');
    await new Promise((r) => setTimeout(r, 15));
  }
};
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const abortable = (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('abortado'))));
const mkTicket = (call, title, assignee, extra = {}) => call('POST', '/api/tickets', { title, assignee_id: assignee, ...extra }).then((r) => r.data);

// ---------------------------------------------------------------- recuperacion de huerfanas

test('al arrancar se recuperan las ejecuciones que quedaron colgadas: ticket bloqueado, agente libre y aviso al que esperaba', async () => {
  const { call } = await boot(async () => 'ok');
  const t = await mkTicket(call, 'Se cayo el servidor', 'sysadmin');
  db.prepare("UPDATE tickets SET status = 'in_progress' WHERE id = ?").run(t.id);
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at) VALUES ('orfana-1', ?, 'sysadmin', 'running', ?)").run(t.id, Date.now());
  db.prepare("INSERT INTO jobs (id, ticket_id, status, priority, enqueued_by, enqueued_at, started_at) VALUES ('job-orf', ?, 'running', 2, 'system', ?, ?)").run(t.id, Date.now(), Date.now());
  // una consulta huerfana: el ticket que esperaba su respuesta debe enterarse
  const parent = await mkTicket(call, 'Espera respuesta', 'redes');
  db.prepare("UPDATE tickets SET status = 'in_progress' WHERE id = ?").run(parent.id);
  db.prepare("INSERT INTO tickets (id, title, status, priority, assignee_id, parent_id, project_id, created_at, updated_at) VALUES ('consulta-orf', 'Consulta', 'in_progress', 'medium', 'seguridad', ?, 'general', 1, 1)").run(parent.id);
  db.prepare("INSERT INTO runs (id, ticket_id, agent_id, status, started_at) VALUES ('orfana-2', 'consulta-orf', 'seguridad', 'running', ?)").run(Date.now());
  db.prepare("INSERT INTO messages (id, ticket_id, consulta_ticket_id, from_agent, to_agent, kind, body, wait, status, created_at) VALUES ('m-orf', ?, 'consulta-orf', 'redes', 'seguridad', 'consulta', 'pregunta', 1, 'pending', ?)").run(parent.id, Date.now());

  assert.equal(recoverOrphans(db), 2);
  const run1 = db.prepare("SELECT * FROM runs WHERE id = 'orfana-1'").get();
  assert.equal(run1.status, 'failed');
  assert.match(run1.output, /Interrumpida/);
  assert.ok(run1.finished_at);
  const ticket = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(ticket.status, 'blocked', 'no se reintenta a ciegas: decide una persona');
  assert.match(ticket.comments.at(-1).body, /servidor se reinicio/);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id = 'job-orf'").get().status, 'failed');
  const p = (await call('GET', `/api/tickets/${parent.id}`)).data;
  assert.equal(p.status, 'blocked', 'el que esperaba la consulta se entera');
  assert.equal(p.messages[0].status, 'failed');
  assert.ok((await call('GET', '/api/events?type=run_orphaned')).data.length >= 2);
  // el agente vuelve a estar libre (antes quedaba "ocupado" para siempre)
  const again = await mkTicket(call, 'Despues del reinicio', 'sysadmin', { priority: 'low' });
  assert.equal((await call('POST', `/api/tickets/${again.id}/run`)).status, 200);
  assert.equal(recoverOrphans(db), 0, 'idempotente');
});

test('una ejecucion que sigue viva en este proceso no se toca', async () => {
  const gate = deferred();
  const { call } = await boot(async () => { await gate.promise; return 'terminada'; });
  const t = await mkTicket(call, 'Larga', 'docs', { priority: 'low' });
  const running = call('POST', `/api/tickets/${t.id}/run`);
  await waitFor(() => db.prepare("SELECT 1 AS x FROM runs WHERE ticket_id = ? AND status = 'running'").get(t.id));
  assert.equal(recoverOrphans(db), 0);
  assert.equal(db.prepare('SELECT status FROM runs WHERE ticket_id = ?').get(t.id).status, 'running');
  gate.resolve();
  assert.equal((await running).data.status, 'succeeded');
});

// ---------------------------------------------------------------- ejecucion en segundo plano

test('?async=1 encola y responde enseguida; el resultado queda en el trabajo y el ticket', async () => {
  const gate = deferred();
  const { call } = await boot(async () => { await gate.promise; return 'resultado'; });
  const t = await mkTicket(call, 'En segundo plano', 'docs', { priority: 'low' });
  const r = await call('POST', `/api/tickets/${t.id}/run?async=1`);
  assert.equal(r.status, 202);
  assert.equal(r.data.existing, false);
  const jobId = r.data.job.id;
  await waitFor(async () => (await call('GET', `/api/jobs/${jobId}`)).data.status === 'running');
  // mientras corre: el tablero lo muestra y no se duplica
  assert.equal((await call('GET', '/api/tickets?project_id=general')).data.find((x) => x.id === t.id).job_status, 'running');
  const dup = await call('POST', `/api/tickets/${t.id}/run?async=1`);
  assert.equal(dup.data.existing, true);
  assert.equal(dup.data.job.id, jobId);
  assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.job.id, jobId);
  gate.resolve();
  const job = await waitFor(async () => { const j = (await call('GET', `/api/jobs/${jobId}`)).data; return j.status === 'done' && j; });
  assert.ok(job.run_id && job.finished_at);
  const detail = (await call('GET', `/api/tickets/${t.id}`)).data;
  assert.equal(detail.status, 'review');
  assert.equal(detail.job, null);
  assert.equal((await call('POST', '/api/tickets/nope/run?async=1')).status, 404);
  assert.equal((await call('GET', '/api/jobs?status=done')).data.some((j) => j.id === jobId), true);
  // el modo sincrono sigue funcionando
  const t2 = await mkTicket(call, 'Sincrono', 'redes', { priority: 'low' });
  assert.equal((await call('POST', `/api/tickets/${t2.id}/run`)).data.status, 'succeeded');
});

test('la cola limita la concurrencia, serializa por agente y respeta prioridades', async () => {
  const starts = [];
  const gates = new Map();
  let active = 0;
  let maxActive = 0;
  const bySysadmin = { n: 0, max: 0 };
  const currentTitle = (prompt) => /Ticket: (.+)/.exec(prompt)[1];
  const runtime = async (prompt, agent) => {
    const title = currentTitle(prompt);
    active += 1; maxActive = Math.max(maxActive, active);
    if (agent.id === 'sysadmin') { bySysadmin.n += 1; bySysadmin.max = Math.max(bySysadmin.max, bySysadmin.n); }
    starts.push(`${agent.id}:${title}`);
    const g = deferred();
    gates.set(title, g);
    await g.promise;
    active -= 1;
    if (agent.id === 'sysadmin') bySysadmin.n -= 1;
    return 'ok';
  };
  const { call, worker } = await boot(runtime, { concurrency: 2 });
  const mk = (title, agent, priority) => mkTicket(call, title, agent, { priority });
  const a1 = await mk('A1', 'sysadmin', 'low');
  const a2 = await mk('A2', 'sysadmin', 'urgent');
  const b = await mk('B', 'redes', 'low');
  const c = await mk('C', 'docs', 'high');
  const d = await mk('D', 'seguridad', 'urgent');
  for (const t of [a1, a2, b, c, d]) await call('POST', `/api/tickets/${t.id}/run?async=1`);
  await waitFor(() => starts.length === 2);
  assert.deepEqual(starts.slice(0, 2).sort(), ['redes:B', 'sysadmin:A1']); // A2 espera: su agente esta ocupado
  assert.deepEqual(worker.status(), { concurrency: 2, queued: 3, running: 2 });
  const detailA2 = (await call('GET', `/api/tickets/${a2.id}`)).data;
  assert.equal(detailA2.queue_position, 1, 'A2 (urgente) sale primero');
  assert.equal((await call('GET', `/api/tickets/${c.id}`)).data.queue_position, 3);
  gates.get('A1').resolve(); // queda libre sysadmin: entre A2 (urgente, mas antiguo) y D (urgente) gana A2
  await waitFor(() => starts.length === 3);
  assert.equal(starts[2], 'sysadmin:A2');
  gates.get('B').resolve(); // se libera un hueco: D (urgente) antes que C (alta)
  await waitFor(() => starts.length === 4);
  assert.equal(starts[3], 'seguridad:D');
  gates.get('A2').resolve();
  await waitFor(() => starts.length === 5);
  assert.equal(starts[4], 'docs:C');
  gates.get('D').resolve();
  gates.get('C').resolve();
  await waitFor(() => worker.status().running === 0 && worker.status().queued === 0);
  assert.ok(maxActive <= 2, `concurrencia maxima ${maxActive}`);
  assert.equal(bySysadmin.max, 1, 'un agente nunca ejecuta dos tickets a la vez');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'done' AND ticket_id IN (?, ?, ?, ?, ?)").get(a1.id, a2.id, b.id, c.id, d.id).n, 5);
});

test('un trabajo que no puede empezar (auditoria pendiente) falla con el motivo y no toca el ticket; el latido no lo vuelve a encolar', async () => {
  delete process.env.TEAMIT_REQUIRE_AUDIT;
  try {
    const { call, worker } = await boot(async () => 'ok');
    const p = (await call('POST', '/api/projects', { name: 'Sin auditar' })).data;
    const t = await mkTicket(call, 'Bloqueado por auditoria', 'sysadmin', { project_id: p.id });
    const r = await call('POST', `/api/tickets/${t.id}/run?async=1`);
    const job = await waitFor(async () => { const j = (await call('GET', `/api/jobs/${r.data.job.id}`)).data; return j.status === 'failed' && j; });
    assert.match(job.error, /auditor[ií]a inicial/);
    assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.status, 'todo');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ?').get(t.id).n, 0);
    assert.equal((await call('GET', `/api/tickets/${t.id}`)).data.last_failed_job.id, job.id);
    assert.equal(heartbeatOnce(db, worker), 0, 'el latido ve que no es ejecutable y no gasta');
  } finally {
    process.env.TEAMIT_REQUIRE_AUDIT = '0';
  }
});

// ---------------------------------------------------------------- cancelacion y apagado

test('cancelar: un trabajo en cola se descarta y una ejecucion en curso se aborta, queda registrada y libera al agente', async () => {
  const seen = [];
  const { call, worker } = await boot(async (prompt, _a, ctx) => { seen.push(prompt); await abortable(ctx.signal); });
  const x = await mkTicket(call, 'Ejecutandose', 'sysadmin', { priority: 'low' });
  const y = await mkTicket(call, 'En cola', 'sysadmin', { priority: 'low' });
  await call('POST', `/api/tickets/${x.id}/run?async=1`);
  await waitFor(() => seen.length === 1);
  await call('POST', `/api/tickets/${y.id}/run?async=1`);
  assert.equal((await call('GET', `/api/tickets/${y.id}`)).data.job.status, 'queued');
  assert.equal((await call('POST', `/api/tickets/${y.id}/cancel`)).data.cancelled, true);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE ticket_id = ?").get(y.id).status, 'cancelled');
  assert.equal((await call('POST', `/api/tickets/${x.id}/cancel`)).data.cancelled, true);
  await waitFor(() => worker.status().running === 0);
  const run = db.prepare('SELECT * FROM runs WHERE ticket_id = ?').get(x.id);
  assert.equal(run.status, 'failed');
  assert.match(run.output, /Ejecuci[oó]n cancelada/);
  assert.equal((await call('GET', `/api/tickets/${x.id}`)).data.status, 'blocked');
  assert.equal(db.prepare('SELECT status FROM jobs WHERE ticket_id = ?').get(x.id).status, 'cancelled');
  assert.equal(seen.length, 1, 'lo cancelado en cola nunca llego a ejecutarse');
  assert.equal((await call('POST', `/api/tickets/${x.id}/cancel`)).data.cancelled, false, 'nada que cancelar');
  assert.ok((await call('GET', '/api/events?type=run_cancelled')).data.length >= 2);
  // el agente quedo libre
  const next = await mkTicket(call, 'Siguiente', 'sysadmin', { priority: 'low' });
  const done = await runTicket(db, async () => 'ok', next.id);
  assert.equal(done.status, 'succeeded');
});

test('apagado ordenado: lo que esta en marcha se aborta y queda registrado (no como huerfano)', async () => {
  const started = deferred();
  const { call, worker } = await boot(async (_p, _a, ctx) => { started.resolve(); await abortable(ctx.signal); });
  const t = await mkTicket(call, 'Al apagar', 'docs', { priority: 'low' });
  await call('POST', `/api/tickets/${t.id}/run?async=1`);
  await started.promise;
  await worker.shutdown(2000);
  const run = db.prepare('SELECT * FROM runs WHERE ticket_id = ?').get(t.id);
  assert.equal(run.status, 'failed');
  assert.match(run.output, /apagado del servidor/);
  assert.equal(recoverOrphans(db), 0);
  // tras el apagado no se empieza nada nuevo
  const t2 = await mkTicket(call, 'Tras apagar', 'redes', { priority: 'low' });
  await call('POST', `/api/tickets/${t2.id}/run?async=1`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(db.prepare("SELECT status FROM jobs WHERE ticket_id = ?").get(t2.id).status, 'queued');
});

test('la cola sobrevive a un reinicio: los trabajos pendientes se retoman al arrancar', async () => {
  const mkdb = openDb(':memory:');
  migrate(mkdb);
  seedDefaultTeam(mkdb);
  mkdb.prepare("INSERT INTO tickets (id, title, status, priority, assignee_id, project_id, created_at, updated_at) VALUES ('t-pend', 'Pendiente', 'todo', 'low', 'docs', 'general', 1, 1)").run();
  mkdb.prepare("INSERT INTO jobs (id, ticket_id, status, priority, enqueued_by, enqueued_at) VALUES ('j-pend', 't-pend', 'queued', 3, 'system', 1)").run();
  const server = createApp({ insecureNoAuth: true, db: mkdb, runtime: async () => 'retomado' });
  servers.push(server);
  await waitFor(() => mkdb.prepare("SELECT status FROM jobs WHERE id = 'j-pend'").get().status === 'done');
  assert.equal(mkdb.prepare("SELECT status FROM tickets WHERE id = 't-pend'").get().status, 'review');
});

test('latido: encola lo ejecutable, no duplica, respeta el enfriamiento tras un fallo y salta agentes retirados', async () => {
  const { call, worker } = await boot(async () => 'ok');
  db.prepare("UPDATE tickets SET status = 'done' WHERE status = 'todo'").run(); // limpiar ruido de otros tests
  const ok = await mkTicket(call, 'Ejecutable', 'docs', { priority: 'low' });
  const failed = await mkTicket(call, 'Fallo reciente', 'redes', { priority: 'low' });
  db.prepare("INSERT INTO jobs (id, ticket_id, status, priority, enqueued_by, enqueued_at, finished_at, error) VALUES ('j-fail', ?, 'failed', 2, 'system', ?, ?, 'x')").run(failed.id, Date.now(), Date.now());
  const retired = await mkTicket(call, 'Agente retirado', 'seguridad', { priority: 'low' });
  db.prepare("UPDATE agents SET retired_at = ? WHERE id = 'seguridad'").run(Date.now());
  try {
    assert.equal(heartbeatOnce(db, worker), 1, 'solo el ejecutable');
    assert.equal(heartbeatOnce(db, worker), 0, 'no se duplica');
    await waitFor(() => db.prepare("SELECT status FROM tickets WHERE id = ?").get(ok.id).status === 'review');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE ticket_id = ?').get(retired.id).n, 0);
    // pasado el enfriamiento, el que fallo se reintenta
    assert.equal(heartbeatOnce(db, worker, { now: Date.now() + 6 * 60_000 }), 1);
  } finally {
    db.prepare("UPDATE agents SET retired_at = NULL WHERE id = 'seguridad'").run();
  }
});

test('el tiempo maximo de una ejecucion es configurable', async () => {
  process.env.TEAMIT_RUN_TIMEOUT_MIN = '3';
  let seen;
  try {
    const { call } = await boot(async (_p, _a, ctx) => { seen = ctx.timeoutMs; return 'ok'; });
    await call('POST', `/api/tickets/${(await mkTicket(call, 'Timeout', 'docs', { priority: 'low' })).id}/run`);
    assert.equal(seen, 180_000);
  } finally {
    delete process.env.TEAMIT_RUN_TIMEOUT_MIN;
  }
});

// ---------------------------------------------------------------- avisos en vivo

test('el flujo /api/stream avisa de los cambios y de la cola', async () => {
  const { base, call } = await boot(async () => 'ok');
  const ctl = new AbortController();
  const res = await fetch(base + '/api/stream', { signal: ctl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const readUntil = async (re) => {
    const end = Date.now() + 3000;
    while (!re.test(buf)) {
      if (Date.now() > end) throw new Error('sin evento: ' + buf);
      const { value } = await reader.read();
      buf += dec.decode(value);
    }
  };
  await readUntil(/retry: 3000/);
  await call('POST', '/api/projects', { name: 'Avisa' });
  await readUntil(/event: change[\s\S]*"resource":"projects"/);
  const t = await mkTicket(call, 'Por la cola', 'docs', { priority: 'low' });
  await call('POST', `/api/tickets/${t.id}/run?async=1`);
  await readUntil(/"type":"job_done"/);
  ctl.abort();
});

// ---------------------------------------------------------------- copias de seguridad

test('copia en caliente: consistente, sin sesiones, con permisos 0600 y validable; se rechazan los ficheros que no son una copia', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-'));
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'ana', 'h', 'admin', 1)").run();
  db.prepare("INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('tok', 'u1', 1, 9999999999999)").run();
  const file = backupTo(db, join(dir, 'c.db'));
  assert.equal((readFileSync(file).subarray(0, 15)).toString(), 'SQLite format 3');
  assert.equal(statModeOk(file), true);
  const copy = new DatabaseSync(file, { readOnly: true });
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0, 'las sesiones no viajan en la copia');
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
  assert.ok(copy.prepare('SELECT COUNT(*) AS n FROM agents').get().n >= 10);
  copy.close();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1, 'la base viva conserva sus sesiones');
  assert.equal(validateBackup(file).ok, true);
  writeFileSync(join(dir, 'texto.db'), 'esto no es sqlite');
  assert.equal(validateBackup(join(dir, 'texto.db')).ok, false);
  const vacia = join(dir, 'vacia.db');
  new DatabaseSync(vacia).exec('CREATE TABLE x (a)');
  assert.match(validateBackup(vacia).reason, /no parece una base de Teamit/);
});

function statModeOk(file) {
  return (execFileSync('stat', ['-c', '%a', file]).toString().trim() === '600');
}

test('copias automaticas: crean una si hace falta, no repiten, y solo conservan las ultimas', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-auto-'));
  const logs = [];
  const first = startBackups(db, { dir, everyMs: 3_600_000, keep: 2, log: (m) => logs.push(m) });
  assert.equal(listBackups(dir).length, 1);
  assert.ok(first.last() > Date.now() - 5000);
  first.stop();
  startBackups(db, { dir, everyMs: 3_600_000, keep: 2 }).stop();
  assert.equal(listBackups(dir).length, 1, 'ya hay una reciente: no se repite');
  // poda: se conservan las N mas recientes
  for (let i = 1; i <= 4; i++) {
    const f = backupTo(db, join(dir, backupName(new Date(Date.UTC(2026, 0, i)))));
    utimesSync(f, new Date(Date.UTC(2026, 0, i)), new Date(Date.UTC(2026, 0, i)));
  }
  assert.equal(listBackups(dir).length, 5);
  assert.equal(pruneBackups(dir, 2), 3);
  assert.equal(listBackups(dir).length, 2);
  // desactivadas
  const off = startBackups(db, { dir: join(dir, 'nada'), everyMs: 0 });
  assert.equal(off.last(), null);
  assert.equal(existsSync(join(dir, 'nada')), false);
});

test('GET /api/backup entrega la copia como descarga y deja constancia', async () => {
  const { base, call } = await boot(async () => 'ok');
  const res = await fetch(base + '/api/backup');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="teamit-\d{8}-\d{6}\.db"/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.subarray(0, 15).toString(), 'SQLite format 3');
  assert.ok((await call('GET', '/api/events?type=backup_downloaded')).data.length >= 1);
  assert.equal((await call('GET', '/api/health')).data.ok, true);
});

test('restaurar desde la linea de comandos: valida la copia, conserva la base anterior y no toca nada si la copia es mala', () => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-'));
  const dbFile = join(dir, 'data', 'teamit.db');
  const run = (args, extra = {}) => execFileSync('node', ['--no-warnings', 'src/cli.js', ...args], {
    env: { ...process.env, TEAMIT_DB: dbFile, TEAMIT_NEW_PASSWORD: 'contrasena-larga-1', ...extra }, cwd: join(import.meta.dirname, '..'),
  }).toString();
  const users = () => { const d = new DatabaseSync(dbFile, { readOnly: true }); const n = d.prepare('SELECT COUNT(*) AS n FROM users').get().n; d.close(); return n; };
  run(['create-user', 'ana', 'admin']);
  const copia = join(dir, 'copia.db');
  run(['backup-db', copia]);
  run(['create-user', 'bob', 'member']);
  assert.equal(users(), 2);
  const out = run(['restore-db', copia]);
  assert.match(out, /Base restaurada/);
  assert.equal(users(), 1, 'vuelve al estado de la copia');
  assert.ok(readdirSync(join(dir, 'data')).some((f) => f.includes('antes-de-restaurar')), 'la anterior se conserva');
  // copia invalida: se rechaza y la base queda igual
  writeFileSync(join(dir, 'mala.db'), 'basura');
  assert.throws(() => execFileSync('node', ['--no-warnings', 'src/cli.js', 'restore-db', join(dir, 'mala.db')], { env: { ...process.env, TEAMIT_DB: dbFile }, cwd: join(import.meta.dirname, '..'), stdio: 'pipe' }));
  assert.equal(users(), 1);
});
