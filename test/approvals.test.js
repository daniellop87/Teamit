import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { ensureAuditTeam } from '../src/audit.js';
import { actionMode } from '../src/approvals.js';
import { createApp } from '../src/server.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
let db, server, base, root, mgr, wrk, out, X, Y;
const calls = [];
let script = async () => 'Plan de acciones:\n1. Reiniciar el servicio web\n2. Comprobar el estado';

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  for (const [u, r] of [['root', 'admin'], ['mgr', 'member'], ['wrk', 'member'], ['out', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, runtime: async (prompt, agent, ctx) => { calls.push({ prompt, agent, ctx }); return script(prompt, agent, ctx); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); mgr = await login('mgr'); wrk = await login('wrk'); out = await login('out');
  X = await project('Con acciones', true);
  Y = await project('Solo lectura', false);
  await root.call('PUT', `/api/projects/${X.id}/members`, { members: [{ username: 'mgr', role: 'manager' }, { username: 'wrk', role: 'member' }] });
  await root.call('PUT', `/api/projects/${Y.id}/members`, { members: [{ username: 'wrk', role: 'member' }] });
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });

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
async function project(name, allow) {
  const p = (await root.call('POST', '/api/projects', { name })).data;
  await root.call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Proyecto de pruebas sin auditoria' });
  if (allow) await root.call('PATCH', `/api/projects/${p.id}`, { allow_actions: true });
  return p;
}
const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)); }
};
const mk = async (title, project_id, extra = {}) => (await wrk.call('POST', '/api/tickets', { title, project_id, assignee_id: 'docs', priority: 'low', ...extra })).data;
const detail = async (id) => (await root.call('GET', `/api/tickets/${id}`)).data;
const runSync = (id) => wrk.call('POST', `/api/tickets/${id}/run`);
const lastCall = () => calls.at(-1);
const waitActRun = (ticketId, n = 1) => waitFor(async () => (await detail(ticketId)).runs.filter((r) => r.mode === 'act' && r.status !== 'running').length >= n);

test('sin acciones permitidas el proyecto es solo lectura, y los ajustes globales de permisos no lo cambian', async () => {
  process.env.TEAMIT_ACTION_MODE = 'bypassPermissions';
  process.env.TEAMIT_PERMISSION_MODE = 'bypassPermissions';
  try {
    const t = await mk('Solo lectura', Y.id);
    assert.equal((await runSync(t.id)).status, 200);
    assert.equal(lastCall().ctx.permissionMode, 'plan');
    assert.equal((await root.call('GET', `/api/approvals?ticket_id=${t.id}`)).data.length, 0);
    assert.equal((await detail(t.id)).runs[0].mode, 'plan');
    assert.doesNotMatch(lastCall().prompt, /MODO PLAN|MODO ACCI[OÓ]N/);
  } finally { delete process.env.TEAMIT_ACTION_MODE; delete process.env.TEAMIT_PERMISSION_MODE; }
});

test('con acciones permitidas, toda ejecucion empieza en modo plan y genera una aprobacion pendiente con el plan exacto', async () => {
  const t = await mk('Reiniciar el servicio web', X.id, { description: 'El sitio no responde' });
  const r = await runSync(t.id);
  assert.equal(r.status, 200);
  assert.equal(r.data.mode, 'plan');
  assert.ok(r.data.approval_requested);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  assert.match(lastCall().prompt, /MODO PLAN/);
  const d = await detail(t.id);
  assert.equal(d.status, 'review');
  assert.equal(d.approval.status, 'pending');
  assert.ok(d.comments.some((c) => /pendiente de aprobaci[oó]n/.test(c.body)));
  const a = (await root.call('GET', `/api/approvals/${d.approval.id}`)).data;
  assert.match(a.plan_text, /Reiniciar el servicio web/);
  assert.equal(a.plan_hash.length, 64);
  assert.equal(a.agent_id, 'docs');
  const list = (await wrk.call('GET', `/api/approvals?project_id=${X.id}&status=pending`)).data;
  assert.equal(list.find((x) => x.id === a.id).ticket_title, 'Reiniciar el servicio web');
  assert.ok(list[0].plan_preview.length <= 600);
  assert.ok((await root.call('GET', '/api/stats?project_id=' + X.id)).data.approvals.pending >= 1);
  // sin aprobar, volver a ejecutar sigue siendo plan y SUSTITUYE la aprobacion anterior
  await runSync(t.id);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  const all = (await root.call('GET', `/api/approvals?ticket_id=${t.id}`)).data;
  assert.equal(all.filter((x) => x.status === 'pending').length, 1);
  assert.equal(all.filter((x) => x.status === 'cancelled').length, 1);
});

test('flujo completo: aprobar -> se ejecuta con permisos de actuacion y el plan aprobado -> se gasta; la siguiente vuelve a plan', async () => {
  const t = await mk('Aplicar el parche', X.id);
  script = async () => 'Plan:\n1. apt-get install -y parche\n2. systemctl restart app';
  await runSync(t.id);
  const approvalId = (await detail(t.id)).approval.id;
  // quien trabaja pero no es responsable no puede aprobar; un ajeno ni siquiera lo ve
  assert.equal((await wrk.call('POST', `/api/approvals/${approvalId}/approve`, {})).status, 403);
  assert.equal((await out.call('POST', `/api/approvals/${approvalId}/approve`, {})).status, 404);
  assert.equal((await detail(t.id)).approval.status, 'pending');
  script = async (_p, _a, ctx) => `Hecho en modo ${ctx.permissionMode}`;
  const ok = await mgr.call('POST', `/api/approvals/${approvalId}/approve`, { note: 'Adelante, en la ventana de mantenimiento' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, 'approved');
  assert.equal(ok.data.decided_by, 'user:mgr');
  assert.ok(ok.data.expires_at > Date.now() + 23 * 3_600_000, 'caduca en 24 h');
  await waitActRun(t.id);
  assert.equal(lastCall().ctx.permissionMode, 'acceptEdits');
  assert.match(lastCall().prompt, /MODO ACCI[OÓ]N/);
  assert.match(lastCall().prompt, /apt-get install -y parche/);
  assert.match(lastCall().prompt, /Ejecuta SOLO lo aprobado/);
  assert.match(lastCall().prompt, /mgr ha aprobado/);
  const d = await detail(t.id);
  const act = d.runs.find((r) => r.mode === 'act');
  assert.equal(act.approval_id, approvalId);
  assert.equal(d.status, 'review');
  const used = (await root.call('GET', `/api/approvals/${approvalId}`)).data;
  assert.equal(used.status, 'consumed');
  assert.equal(used.consumed_run_id, act.id);
  assert.equal(d.runs.find((r) => r.mode === 'plan').outcome, 'good', 'el plan aprobado cuenta como bueno para aprender');
  const types = new Set((await root.call('GET', '/api/events?limit=300')).data.map((e) => e.type));
  for (const e of ['approval_requested', 'approval_approved', 'approval_consumed', 'run_acting']) assert.ok(types.has(e), e);
  // un solo uso: ejecutar otra vez vuelve a ser plan
  script = async () => 'Plan nuevo';
  await runSync(t.id);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  assert.equal((await detail(t.id)).approval.status, 'pending');
});

test('rechazar exige motivo, devuelve el ticket a "Por hacer" con el motivo y enseña al sistema', async () => {
  const t = await mk('Borrar logs', X.id);
  script = async () => 'Plan: borrar /var/log/*';
  await runSync(t.id);
  const id = (await detail(t.id)).approval.id;
  assert.equal((await mgr.call('POST', `/api/approvals/${id}/reject`, {})).status, 400);
  assert.equal((await mgr.call('POST', `/api/approvals/${id}/reject`, { reason: 'no' })).status, 400);
  assert.equal((await wrk.call('POST', `/api/approvals/${id}/reject`, { reason: 'demasiado agresivo' })).status, 403);
  const r = await mgr.call('POST', `/api/approvals/${id}/reject`, { reason: 'Demasiado agresivo: conserva los logs de seguridad' });
  assert.equal(r.data.status, 'rejected');
  const d = await detail(t.id);
  assert.equal(d.status, 'todo');
  assert.match(d.comments.at(-1).body, /Plan rechazado por mgr: Demasiado agresivo/);
  assert.equal(d.runs[0].outcome, 'bad');
  assert.equal((await mgr.call('POST', `/api/approvals/${id}/approve`, {})).status, 409, 'ya decidida');
  assert.equal((await mgr.call('POST', `/api/approvals/${id}/revoke`, {})).status, 409);
});

test('revocar una aprobacion vigente antes de que se use: la siguiente ejecucion vuelve a plan', async () => {
  const t = await mk('Cambiar la configuracion', X.id);
  script = async () => 'Plan: editar config';
  await runSync(t.id);
  const id = (await detail(t.id)).approval.id;
  await mgr.call('POST', `/api/approvals/${id}/approve`, { run: false });
  assert.equal((await mgr.call('POST', `/api/approvals/${id}/revoke`, { reason: 'Cambio de planes' })).data.status, 'revoked');
  await runSync(t.id);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
});

test('una aprobacion caduca, y deja de valer si el ticket cambia o si el plan guardado se manipula', async () => {
  script = async () => 'Plan: hacer algo';
  // caducada
  const t1 = await mk('Caduca', X.id);
  await runSync(t1.id);
  const a1 = (await detail(t1.id)).approval.id;
  await mgr.call('POST', `/api/approvals/${a1}/approve`, { run: false });
  db.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, a1);
  await runSync(t1.id);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  assert.equal((await root.call('GET', `/api/approvals/${a1}`)).data.status, 'expired');
  // el ticket cambia despues de proponerse el plan -> no se puede aprobar
  const t2 = await mk('Cambia antes de aprobar', X.id, { description: 'version 1' });
  await runSync(t2.id);
  const a2 = (await detail(t2.id)).approval.id;
  await wrk.call('PATCH', `/api/tickets/${t2.id}`, { description: 'version 2: ahora tambien borra la base de datos' });
  assert.equal((await mgr.call('POST', `/api/approvals/${a2}/approve`, {})).status, 409);
  // el ticket cambia despues de aprobar -> la aprobacion ya no vale
  const t3 = await mk('Cambia despues de aprobar', X.id, { description: 'version 1' });
  await runSync(t3.id);
  const a3 = (await detail(t3.id)).approval.id;
  await mgr.call('POST', `/api/approvals/${a3}/approve`, { run: false });
  await wrk.call('PATCH', `/api/tickets/${t3.id}`, { title: 'Cambia despues de aprobar (ampliado)' });
  await runSync(t3.id);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  assert.equal((await root.call('GET', `/api/approvals/${a3}`)).data.status, 'expired');
  // el plan guardado se manipula en la base despues de aprobar
  const t4 = await mk('Manipulado', X.id);
  await runSync(t4.id);
  const a4 = (await detail(t4.id)).approval.id;
  await mgr.call('POST', `/api/approvals/${a4}/approve`, { run: false });
  db.prepare("UPDATE approvals SET plan_text = 'rm -rf /' WHERE id = ?").run(a4);
  await runSync(t4.id);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  assert.equal((await root.call('GET', `/api/approvals/${a4}`)).data.status, 'expired');
});

test('el tiempo de vida de las aprobaciones y el modo de actuacion son configurables; un modo invalido no se usa', async () => {
  assert.equal(actionMode({}), 'acceptEdits');
  assert.equal(actionMode({ TEAMIT_ACTION_MODE: 'bypassPermissions' }), 'bypassPermissions');
  assert.equal(actionMode({ TEAMIT_ACTION_MODE: 'cualquier-cosa' }), 'acceptEdits');
  process.env.TEAMIT_APPROVAL_TTL_HOURS = '2';
  process.env.TEAMIT_ACTION_MODE = 'bypassPermissions';
  try {
    const t = await mk('Configurable', X.id);
    script = async () => 'Plan';
    await runSync(t.id);
    const id = (await detail(t.id)).approval.id;
    const ap = await mgr.call('POST', `/api/approvals/${id}/approve`, {});
    assert.ok(ap.data.expires_at < Date.now() + 2 * 3_600_000 + 5000 && ap.data.expires_at > Date.now() + 3_600_000);
    await waitActRun(t.id);
    assert.equal(lastCall().ctx.permissionMode, 'bypassPermissions');
  } finally { delete process.env.TEAMIT_APPROVAL_TTL_HOURS; delete process.env.TEAMIT_ACTION_MODE; }
});

test('cerrar o devolver el ticket anula sus aprobaciones vivas', async () => {
  script = async () => 'Plan';
  const t = await mk('Se cierra', X.id);
  await runSync(t.id);
  const id = (await detail(t.id)).approval.id;
  await wrk.call('PATCH', `/api/tickets/${t.id}`, { status: 'done' });
  assert.equal((await root.call('GET', `/api/approvals/${id}`)).data.status, 'cancelled');
  const t2 = await mk('Se devuelve', X.id);
  await runSync(t2.id);
  const id2 = (await detail(t2.id)).approval.id;
  await wrk.call('PATCH', `/api/tickets/${t2.id}`, { status: 'todo' });
  assert.equal((await root.call('GET', `/api/approvals/${id2}`)).data.status, 'cancelled');
});

test('si se desactivan las acciones del proyecto, ni se aprueba ni se actua; solo un admin cambia el ajuste', async () => {
  script = async () => 'Plan';
  const Z = await project('Efimero', true);
  await root.call('PUT', `/api/projects/${Z.id}/members`, { members: [{ username: 'mgr', role: 'manager' }] });
  const t = (await mgr.call('POST', '/api/tickets', { title: 'En Z', project_id: Z.id, assignee_id: 'docs', priority: 'low' })).data;
  await mgr.call('POST', `/api/tickets/${t.id}/run`);
  const id = (await detail(t.id)).approval.id;
  assert.equal((await mgr.call('PATCH', `/api/projects/${Z.id}`, { allow_actions: false })).status, 403, 'ni el responsable cambia este ajuste');
  await mgr.call('POST', `/api/approvals/${id}/approve`, { run: false });
  await root.call('PATCH', `/api/projects/${Z.id}`, { allow_actions: false });
  await mgr.call('POST', `/api/tickets/${t.id}/run`);
  assert.equal(lastCall().ctx.permissionMode, 'plan', 'aprobada pero el proyecto ya no permite actuar');
  const t2 = (await mgr.call('POST', '/api/tickets', { title: 'Otro en Z', project_id: Z.id, assignee_id: 'docs', priority: 'low' })).data;
  await root.call('PATCH', `/api/projects/${Z.id}`, { allow_actions: true });
  await mgr.call('POST', `/api/tickets/${t2.id}/run`);
  const id2 = (await detail(t2.id)).approval.id;
  await root.call('PATCH', `/api/projects/${Z.id}`, { allow_actions: false });
  assert.equal((await mgr.call('POST', `/api/approvals/${id2}/approve`, {})).status, 409);
});

test('si no se puede lanzar la ejecucion al aprobar, la aprobacion vuelve a quedar pendiente', async () => {
  script = async () => 'Plan';
  const t = await mk('Agente retirado', X.id);
  await runSync(t.id);
  const id = (await detail(t.id)).approval.id;
  db.prepare("UPDATE tickets SET status = 'done' WHERE id = ?").run(t.id); // fuerza el fallo de encolado
  const r = await mgr.call('POST', `/api/approvals/${id}/approve`, {});
  assert.equal(r.status, 409);
  assert.match(r.data.error, /No se pudo lanzar/);
  assert.equal((await root.call('GET', `/api/approvals/${id}`)).data.status, 'pending');
});

test('las auditorias, las consultas entre agentes y las tareas de subagentes se tratan por separado', async () => {
  // auditoria: nunca pide aprobacion ni actua, aunque el proyecto permita acciones
  const AUD = (await root.call('POST', '/api/projects', { name: 'Auditable con acciones' })).data;
  await root.call('PATCH', `/api/projects/${AUD.id}`, { allow_actions: true });
  const started = (await root.call('POST', `/api/projects/${AUD.id}/audit/start`)).data;
  script = async () => 'Revision hecha';
  await root.call('POST', `/api/tickets/${started.tickets[0].id}/run`);
  assert.equal((await root.call('GET', `/api/approvals?project_id=${AUD.id}`)).data.length, 0);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  // consulta entre agentes: es una respuesta, no una accion
  const t = await mk('Con consulta', X.id);
  script = async (_p, agent) => (agent.id === 'docs' ? 'Pregunto.\n```mensaje\n[{"to":"redes","body":"Que rango tiene la VLAN?"}]\n```' : 'VLAN 20');
  await runSync(t.id);
  const consulta = (await detail(t.id)).subtickets[0];
  await root.call('POST', `/api/tickets/${consulta.id}/run`);
  assert.equal((await root.call('GET', `/api/approvals?ticket_id=${consulta.id}`)).data.length, 0, 'una consulta no pide aprobacion');
  // los hijos de otros tipos (subagentes) si piden la suya, porque pueden proponer acciones
  const child = (await root.call('POST', '/api/tickets', { title: 'Tarea delegada', project_id: X.id, assignee_id: 'sysadmin', priority: 'low' })).data;
  script = async () => 'Plan: actuar';
  await root.call('POST', `/api/tickets/${child.id}/run`);
  assert.equal((await root.call('GET', `/api/approvals?ticket_id=${child.id}`)).data.length, 1);
});

test('las aprobaciones respetan el aislamiento entre proyectos', async () => {
  const t = await mk('Visible solo en X', X.id);
  script = async () => 'Plan';
  await runSync(t.id);
  const id = (await detail(t.id)).approval.id;
  assert.equal((await out.call('GET', `/api/approvals/${id}`)).status, 404);
  assert.deepEqual((await out.call('GET', '/api/approvals')).data, []);
  assert.equal((await out.call('GET', `/api/approvals?project_id=${X.id}`)).status, 404);
  assert.equal((await wrk.call('GET', `/api/approvals/${id}`)).status, 200);
  assert.ok((await wrk.call('GET', '/api/approvals')).data.every((a) => a.project_id === X.id || a.project_id === Y.id));
});
