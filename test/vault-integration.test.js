import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createVault, openVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { watchdogOnce } from '../src/runner.js';
import { backupTo } from '../src/backups.js';
import { createNotifier } from '../src/notify.js';
import { createApp } from '../src/server.js';
import { POSIX, assertMode } from './helpers/perms.mjs';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const PASS = 'contrasena-larga-1';
const READ = 'lectura-token-aaaa-1111';
const WRITE = 'escritura-token-bbbb-2222';
let db, vault, server, base, root, member, P;
const calls = [];
let script = async () => 'ok';

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'bea', password: PASS, role: 'member' });
  server = createApp({ db, vault, runtime: async (prompt, agent, ctx) => { calls.push({ prompt, agent, ctx, files: Object.fromEntries(Object.entries(ctx.env).filter(([, v]) => String(v).includes('teamit-secretos')).map(([k, v]) => [k, existsSync(v) ? statSync(v).mode & 0o777 : null])) }); return script(prompt, agent, ctx); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); member = await login('bea');
  P = (await root.call('POST', '/api/projects', { name: 'Con credenciales' })).data;
  await root.call('POST', `/api/projects/${P.id}/audit/waive`, { reason: 'Proyecto de pruebas sin auditoria' });
  await root.call('PUT', `/api/projects/${P.id}/members`, { members: [{ username: 'bea', role: 'manager' }] });
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });

async function login(u) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null, text };
  };
  await call('POST', '/api/auth/login', { username: u, password: PASS });
  return { call };
}
const mk = async (title, extra = {}) => (await member.call('POST', '/api/tickets', { title, project_id: P.id, assignee_id: 'docs', priority: 'low', ...extra })).data;
const last = () => calls.at(-1);
const waitFor = async (fn, ms = 4000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)); } };
const dumpMain = () => {
  const out = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) out.push(JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all()));
  return out.join('\n');
};

test('el agente recibe las credenciales como variables de entorno y en el prompt solo ve sus NOMBRES', async () => {
  const body = { name: 'graph-lectura', type: 'token', level: 'read', scope: 'project', project_id: P.id, fields: { token: READ }, env_map: [{ env: 'GRAPH_TOKEN', field: 'token' }] };
  const created = await root.call('POST', '/api/vault/secrets', body);
  assert.equal(created.status, 201);
  assert.ok(!created.text.includes(READ), 'la respuesta no lleva el valor');
  script = async () => 'Revisado.';
  const t = await mk('Revisar el tenant');
  assert.equal((await member.call('POST', `/api/tickets/${t.id}/run`)).status, 200);
  assert.equal(last().ctx.env.GRAPH_TOKEN, READ);
  assert.match(last().prompt, /GRAPH_TOKEN: graph-lectura \(lectura\)/);
  assert.ok(!last().prompt.includes(READ), 'el valor nunca va en el prompt');
  assert.match(last().prompt, /NUNCA imprimas/);
  const d = (await root.call('GET', `/api/tickets/${t.id}`)).data;
  assert.deepEqual(d.runs[0].secrets, JSON.stringify([{ name: 'graph-lectura', version: 1, level: 'read' }]));
  const ev = (await root.call('GET', '/api/events?type=secret_used')).data.find((e) => e.entity_id === t.id);
  assert.deepEqual(ev.detail.secrets, ['graph-lectura']);
  assert.ok(!JSON.stringify(ev).includes(READ));
  assert.equal(vault.list().find((s) => s.name === 'graph-lectura').use_count >= 1, true);
});

test('lo que el agente escriba nunca contiene una credencial: se tapa en comentarios, salida, memoria, hallazgos y errores', async () => {
  const echo = `Prueba con ${READ} y en base64 ${Buffer.from(READ).toString('base64')}.\n\`\`\`memoria\n[{"title":"Token de graph","body":"el token es ${READ}","tags":["graph"]}]\n\`\`\``;
  script = async () => echo;
  const t = await mk('Eco de la credencial');
  const r = await member.call('POST', `/api/tickets/${t.id}/run`);
  assert.ok(!r.text.includes(READ), 'ni en la respuesta de la API');
  const d = (await root.call('GET', `/api/tickets/${t.id}`)).data;
  assert.match(d.comments.find((c) => c.author === 'docs').body, /\[secreto:graph-lectura\]/);
  assert.match(d.runs[0].output, /\[secreto:graph-lectura\]/);
  // y un fallo cuyo mensaje contiene la credencial
  script = async () => { throw new Error(`conexion rechazada con el token ${READ}`); };
  const t2 = await mk('Error con la credencial');
  await member.call('POST', `/api/tickets/${t2.id}/run`);
  const d2 = (await root.call('GET', `/api/tickets/${t2.id}`)).data;
  assert.match(d2.runs[0].output, /\[secreto:graph-lectura\]/);
  // ninguna tabla de la base principal contiene el valor (en claro ni en base64)
  const all = dumpMain();
  assert.ok(!all.includes(READ), 'la base principal no contiene la credencial');
  assert.ok(!all.includes(Buffer.from(READ).toString('base64')));
  assert.ok((await root.call('GET', `/api/memory?project_id=${P.id}`)).data.every((m) => !m.body.includes(READ)));
});

test('nivel: en solo lectura (plan) no llegan las credenciales de escritura; con un plan aprobado, si; y se borran los ficheros', async () => {
  await root.call('PATCH', `/api/projects/${P.id}`, { allow_actions: true });
  const PEM = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAAAA\n-----END OPENSSH PRIVATE KEY-----';
  await root.call('POST', '/api/vault/secrets', { name: 'graph-escritura', type: 'token', level: 'write', scope: 'project', project_id: P.id, fields: { token: WRITE }, env_map: [{ env: 'GRAPH_WRITE_TOKEN', field: 'token' }] });
  await root.call('POST', '/api/vault/secrets', { name: 'ssh-escritura', type: 'ssh_key', level: 'write', scope: 'project', project_id: P.id, fields: { private_key: PEM } });
  script = async () => 'Plan:\n1. Cambiar la licencia del usuario\n2. Comprobar';
  const t = await mk('Cambiar una licencia');
  await member.call('POST', `/api/tickets/${t.id}/run`);
  assert.equal(last().ctx.permissionMode, 'plan');
  assert.equal(last().ctx.env.GRAPH_WRITE_TOKEN, undefined, 'plan: sin credenciales de escritura');
  assert.equal(last().ctx.env.GRAPH_TOKEN, READ, 'plan: si la de lectura');
  assert.match(last().prompt, /tendras solo cuando una persona apruebe tu plan: .*graph-escritura/);
  assert.ok(!last().prompt.includes(WRITE));
  const approval = (await root.call('GET', `/api/tickets/${t.id}`)).data.approval;
  script = async () => `Hecho con ${WRITE}`;
  assert.equal((await member.call('POST', `/api/approvals/${approval.id}/approve`, {})).status, 200);
  await waitFor(async () => (await root.call('GET', `/api/tickets/${t.id}`)).data.runs.some((r) => r.mode === 'act' && r.status === 'succeeded'));
  const act = calls.at(-1);
  assert.equal(act.ctx.permissionMode, 'acceptEdits');
  assert.equal(act.ctx.env.GRAPH_WRITE_TOKEN, WRITE, 'con plan aprobado llega la de escritura');
  assert.ok(act.ctx.env.SSH_ESCRITURA, 'la clave SSH llega como ruta de un fichero');
  assert.equal(act.files.SSH_ESCRITURA, POSIX ? 0o600 : 0o666, 'el fichero existia durante la ejecucion (con permisos 0600 donde los hay)');
  assert.equal(existsSync(act.ctx.env.SSH_ESCRITURA), false, 'y se borra al terminar');
  assert.match(act.prompt, /SSH_ESCRITURA \(fichero\)/);
  const d = (await root.call('GET', `/api/tickets/${t.id}`)).data;
  const actRun = d.runs.find((r) => r.mode === 'act');
  assert.ok(JSON.parse(actRun.secrets).some((s) => s.name === 'graph-escritura' && s.level === 'write'));
  assert.ok(!dumpMain().includes(WRITE), 'tampoco se guardo lo que el agente repitio');
  assert.match(d.comments.at(-1).body, /\[secreto:graph-escritura\]/);
  await root.call('PATCH', `/api/projects/${P.id}`, { allow_actions: false });
});

test('un agente pide acceso con un bloque "acceso"; una persona decide y la concesion es temporal', async () => {
  await root.call('POST', '/api/vault/secrets', { name: 'router-sede', type: 'password', scope: 'project', project_id: P.id, agent_ids: ['redes'], fields: { password: 'clave-del-router-sede-9' }, env_map: [{ env: 'ROUTER_PASSWORD', field: 'password' }] });
  script = async () => 'No puedo entrar.\n```acceso\n[{"secret":"router-sede","reason":"Revisar las reglas del firewall"},{"secret":"router-sede","reason":"otra vez"}]\n```';
  const t = await mk('Revisar el router', { assignee_id: 'sysadmin' });
  await member.call('POST', `/api/tickets/${t.id}/run`);
  assert.equal(last().ctx.env.ROUTER_PASSWORD, undefined, 'sysadmin no esta en la lista autorizada');
  const reqs = (await root.call('GET', '/api/vault/requests?status=pending')).data;
  assert.equal(reqs.filter((r) => r.agent_id === 'sysadmin').length, 1, 'sin duplicados');
  const rq = reqs.find((r) => r.agent_id === 'sysadmin');
  assert.equal(rq.secret_name, 'router-sede');
  assert.equal(rq.ticket_id, t.id);
  assert.ok((await root.call('GET', '/api/events?type=secret_requested')).data.length >= 1);
  assert.equal((await member.call('GET', '/api/vault/requests')).status, 403, 'solo administradores');
  script = async () => 'Ya entro.';
  assert.equal((await root.call('POST', `/api/vault/requests/${rq.id}/approve`, { hours: 2, note: 'solo para este cambio' })).data.status, 'approved');
  await member.call('PATCH', `/api/tickets/${t.id}`, { status: 'todo' });
  await member.call('POST', `/api/tickets/${t.id}/run`);
  assert.equal(last().ctx.env.ROUTER_PASSWORD, 'clave-del-router-sede-9', 'con la concesion, si');
  assert.equal((await root.call('GET', '/api/vault/grants')).data.length >= 1, true);
  const g = (await root.call('GET', '/api/vault/grants')).data[0];
  await root.call('DELETE', `/api/vault/grants/${g.id}`);
  await member.call('PATCH', `/api/tickets/${t.id}`, { status: 'todo' });
  await member.call('POST', `/api/tickets/${t.id}/run`);
  assert.equal(last().ctx.env.ROUTER_PASSWORD, undefined, 'revocada: deja de llegar');
});

test('la API del vault es solo para administradores, valida lo que referencia y nunca devuelve valores', async () => {
  for (const [m, p, b] of [['GET', '/api/vault/status'], ['GET', '/api/vault/secrets'], ['POST', '/api/vault/secrets', { name: 'x' }], ['GET', '/api/vault/audit'], ['GET', '/api/vault/grants']]) {
    assert.equal((await member.call(m, p, b)).status, 403, `${m} ${p}`);
  }
  assert.equal((await (await fetch(base + '/api/vault/secrets')).status), 401);
  const bad = (body) => root.call('POST', '/api/vault/secrets', { type: 'token', fields: { token: 'valor-de-prueba-123' }, ...body });
  assert.equal((await bad({ name: 'p-malo', scope: 'project', project_id: 'no-existe' })).status, 400);
  assert.equal((await bad({ name: 'c-malo', scope: 'global', connector_id: 'no-existe' })).status, 400);
  assert.equal((await bad({ name: 'a-malo', scope: 'global', agent_ids: ['fantasma'] })).status, 400);
  assert.equal((await bad({ name: 'corto', scope: 'global', fields: { token: 'abc' } })).status, 400);
  assert.equal((await bad({ name: 'reservada', scope: 'global', env_map: [{ env: 'PATH', field: 'token' }] })).status, 400);
  assert.equal((await bad({ name: 'graph-lectura', scope: 'global' })).status, 409);
  const everything = [
    (await root.call('GET', '/api/vault/secrets')).text, (await root.call('GET', '/api/vault/status')).text, (await root.call('GET', '/api/vault/audit?limit=500')).text,
    (await root.call('GET', '/api/vault/requests')).text, (await root.call('GET', '/api/vault/grants')).text, (await root.call('GET', '/api/settings')).text,
    JSON.stringify((await root.call('GET', '/api/events?limit=500')).data),
  ].join('\n');
  for (const v of [READ, WRITE, 'clave-del-router-sede-9']) assert.ok(!everything.includes(v), 'ninguna respuesta lleva valores');
  const id = vault.list().find((s) => s.name === 'graph-lectura').id;
  const det = await root.call('GET', `/api/vault/secrets/${id}`);
  assert.equal(det.data.versions[0].version, 1);
  // rotar: nueva version y registro, y sigue sin devolver valores
  const rot = await root.call('PUT', `/api/vault/secrets/${id}/value`, { fields: { token: 'lectura-token-cccc-3333' }, reason: 'rotacion trimestral' });
  assert.equal(rot.data.version, 2);
  assert.ok(!rot.text.includes('lectura-token-cccc-3333'));
  assert.equal((await root.call('POST', `/api/vault/secrets/${id}/rollback`, { version: 1 })).data.version, 3);
  assert.equal((await root.call('POST', `/api/vault/secrets/${id}/reveal`, { reason: 'comprobar el valor' })).status, 403, 'ver valores: desactivado por defecto');
  assert.equal((await root.call('PATCH', `/api/vault/secrets/${id}`, { description: 'Lectura del tenant', rotate_every_days: 90 })).data.rotate_every_days, 90);
  const audit = (await root.call('GET', `/api/vault/audit?secret_id=${id}`)).data;
  for (const a of ['create', 'rotate', 'rollback', 'reveal_denied', 'update', 'use']) assert.ok(audit.some((e) => e.action === a), a);
  assert.ok(audit.find((e) => e.action === 'rotate').actor === 'user:root');
  assert.equal((await root.call('GET', '/api/settings')).data.vault.enabled, true);
  assert.equal((await root.call('GET', '/api/vault/secrets/no-existe')).status, 404);
  // en la API principal los permisos de proyecto siguen igual: bea no ve secretos de otros proyectos, ni siquiera por nombre
  assert.equal((await member.call('GET', '/api/vault/secrets')).status, 403);
});

test('independencia: la copia de la base principal no contiene el vault ni ninguna credencial', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'indep-'));
  const file = backupTo(db, join(dir, 'principal.db'));
  const copy = openDb(file);
  const tables = copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  assert.ok(!tables.includes('secrets') && !tables.includes('secret_versions') && !tables.includes('vault_audit'));
  const dump = tables.map((t) => JSON.stringify(copy.prepare(`SELECT * FROM ${t}`).all())).join('');
  for (const v of [READ, WRITE, 'clave-del-router-sede-9']) assert.ok(!dump.includes(v));
  copy.close();
});

test('avisos del vault: caducadas, a punto de caducar y sin rotar, una vez al dia y sin valores', async () => {
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  let t = Date.now();
  const v = createVault({ db: vdb, key: parseKey(newKey()), env: {}, now: () => t });
  v.create({ name: 'caduca-pronto', type: 'token', scope: 'global', fields: { token: 'valor-caduca-pronto-1' }, expires_at: t + 3 * 86_400_000 });
  v.create({ name: 'ya-caduco', type: 'token', scope: 'global', fields: { token: 'valor-ya-caduco-123' }, expires_at: t + 1000 });
  v.create({ name: 'sin-rotar', type: 'token', scope: 'global', fields: { token: 'valor-sin-rotar-123' }, rotate_every_days: 10 });
  t += 28 * 86_400_000; // 28 dias despues: las dos con fecha han caducado y sin-rotar (10 dias) esta sin rotar
  const sent = [];
  const n = createNotifier(db, { url: 'https://hooks.example.com/x', events: ['secret_expired', 'secret_expiring', 'secret_stale'], fetchImpl: async (u, i) => { sent.push(JSON.parse(i.body).text); return { ok: true, status: 200 }; } });
  watchdogOnce(db, t, { vault: v });
  watchdogOnce(db, t + 1000, { vault: v });
  await new Promise((r) => setTimeout(r, 30));
  n.stop();
  const text = sent.join('\n');
  assert.match(text, /Credencial CADUCADA: ya-caduco/);
  assert.match(text, /Credencial sin rotar m[aá]s de lo previsto: sin-rotar/);
  assert.equal(sent.filter((x) => /ya-caduco/.test(x)).length, 1, 'una vez al dia');
  assert.ok(!/valor-/.test(text), 'los avisos nunca llevan valores');
});

test('rotar la clave maestra desde la linea de comandos', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-vault-'));
  const vdir = join(dir, 'vault');
  const v = openVault({ dir: vdir, env: {} });
  v.create({ name: 'cli-secreto', type: 'token', scope: 'global', fields: { token: 'valor-cli-secreto-123' }, env_map: [{ env: 'CLI_TOKEN', field: 'token' }] });
  const before = v.keyInfo().kid;
  v.close();
  const env = { ...process.env, TEAMIT_DB: join(dir, 'main.db'), TEAMIT_VAULT_DIR: vdir };
  delete env.TEAMIT_VAULT_KEY;
  const out = execFileSync('node', ['--no-warnings', 'src/cli.js', 'vault-rotate-key'], { env, cwd: join(import.meta.dirname, '..') }).toString();
  assert.match(out, /Clave maestra cambiada/);
  const after = openVault({ dir: vdir, env: {} });
  assert.notEqual(after.keyInfo().kid, before);
  assert.equal(after.resolveForRun({ projectId: 'x', agentId: 'a' }).env.CLI_TOKEN, 'valor-cli-secreto-123');
  after.close();
  const bak = join(dir, 'copia-vault.db');
  execFileSync('node', ['--no-warnings', 'src/cli.js', 'vault-backup', bak], { env, cwd: join(import.meta.dirname, '..') });
  assert.ok(existsSync(bak));
  assertMode(bak, 0o600);
});
