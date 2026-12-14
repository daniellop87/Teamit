// Pruebas de integración de punta a punta: servidor real por HTTP, sesiones de verdad, el trabajador en segundo plano
// y las rutas que usa Teamit de escritorio (bandeja, deshacer, niveles de autonomía, reuniones, cabecera local).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';
import { startsAt } from '../src/watch.js';
import { autonomyOf } from '../src/autonomy.js';
import { UNDO_WINDOW_MS } from '../src/undo.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
let db, server, base, root, ana, P;
const calls = [];
let script = async () => 'ok';

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  server = createApp({ db, runtime: async (prompt, agent, ctx) => { calls.push({ prompt, agent, ctx }); return script(prompt, agent, ctx); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root');
  ana = await login('ana');
  P = (await root.call('POST', '/api/projects', { name: 'Integración' })).data;
  await root.call('POST', `/api/projects/${P.id}/audit/waive`, { reason: 'Proyecto de pruebas sin auditoria' });
  await root.call('PUT', `/api/projects/${P.id}/members`, { members: [{ username: 'ana', role: 'member' }] });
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
const waitFor = async (fn, what = 'la condición', ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`no se cumplió: ${what}`); await new Promise((r) => setTimeout(r, 15)); }
};
const block = (name, items) => '\nResultado.\n```' + name + '\n' + JSON.stringify(items) + '\n```';
const ticket = (id) => db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
const mk = async (title, extra = {}) => (await root.call('POST', '/api/tickets', { title, project_id: P.id, assignee_id: 'sysadmin', priority: 'low', ...extra })).data;
const inbox = async (who = root) => (await who.call('GET', '/api/inbox')).data;

// ------------------------------------------------------------------ niveles de autonomía

test('autonomía: el nivel se guarda, se valida y manda sobre allow_actions', async () => {
  assert.equal(autonomyOf({ allow_actions: 0, autonomy: 'autonomo' }), 'consultar', 'sin acciones permitidas, solo consultan');
  assert.equal((await root.call('PATCH', `/api/projects/${P.id}`, { autonomy: 'temerario' })).status, 400);
  let p = (await root.call('PATCH', `/api/projects/${P.id}`, { autonomy: 'confiar' })).data;
  assert.equal(p.autonomy, 'confiar');
  assert.equal(p.allow_actions, true, 'confiar deja actuar');
  p = (await root.call('PATCH', `/api/projects/${P.id}`, { allow_actions: false })).data;
  assert.equal(p.autonomy, 'consultar', 'apagar las acciones baja a consultar');
  p = (await root.call('PATCH', `/api/projects/${P.id}`, { allow_actions: true })).data;
  assert.equal(p.autonomy, 'proponer', 'volver a encenderlas empieza pidiendo permiso');
  const list = (await root.call('GET', '/api/projects')).data;
  assert.equal(list.find((x) => x.id === P.id).autonomy, 'proponer');
});

test('autonomía «confiar»: lo de prioridad baja se aprueba y se hace solo; lo urgente espera a una persona', async () => {
  await root.call('PATCH', `/api/projects/${P.id}`, { autonomy: 'confiar' });
  script = async (prompt) => (/MODO ACTUAR|aprobad/i.test(prompt) && !/Propón/.test(prompt) ? 'Hecho: servicio reiniciado.' : 'Plan:\n1. Reiniciar el servicio\n2. Comprobar');
  const low = await mk('Reiniciar la cola de impresión', { priority: 'low' });
  const r = await root.call('POST', `/api/tickets/${low.id}/run`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.auto_approved, true);
  assert.equal(r.data.autonomy, 'confiar');
  const appr = db.prepare('SELECT * FROM approvals WHERE ticket_id = ?').get(low.id);
  assert.match(appr.decided_by, /^autonomia:/, 'queda registrado quién lo aprobó');
  await waitFor(() => db.prepare("SELECT 1 AS x FROM approvals WHERE ticket_id = ? AND status = 'consumed'").get(low.id), 'el plan aprobado solo se ejecuta');
  await waitFor(() => ['review', 'blocked'].includes(ticket(low.id).status) && !db.prepare("SELECT 1 AS x FROM jobs WHERE ticket_id = ? AND status IN ('queued','running')").get(low.id), 'termina de actuar');

  const urgent = await mk('Reiniciar el servidor de correo', { priority: 'urgent' });
  const u = await root.call('POST', `/api/tickets/${urgent.id}/run`);
  assert.equal(u.data.auto_approved, false);
  assert.equal(db.prepare('SELECT status FROM approvals WHERE ticket_id = ?').get(urgent.id).status, 'pending');
  const items = (await inbox()).items;
  assert.ok(items.some((i) => i.kind === 'approval' && i.ticket_id === urgent.id), 'lo urgente llega a la bandeja');
  await root.call('PATCH', `/api/projects/${P.id}`, { autonomy: 'proponer' });
});

// ------------------------------------------------------------------ deshacer

test('deshacer: mover una tarea se puede deshacer una vez, solo quien lo hizo y mientras nada haya cambiado', async () => {
  script = async () => 'ok';
  const t = await mk('Revisar copias de seguridad');
  db.prepare("UPDATE tickets SET status = 'review' WHERE id = ?").run(t.id);
  assert.equal((await root.call('PATCH', `/api/tickets/${t.id}`, { status: 'done' })).status, 200);
  const list = (await root.call('GET', '/api/undo')).data;
  const u = list.find((x) => x.entity_id === t.id);
  assert.ok(u && u.can_undo && u.expires_at - u.created_at === UNDO_WINDOW_MS);
  assert.match(u.label, /Moviste una tarea/);
  assert.equal((await ana.call('POST', `/api/undo/${u.id}`)).status, 404, 'otra persona no puede deshacerlo');
  const done = await root.call('POST', `/api/undo/${u.id}`);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(ticket(t.id).status, 'review');
  assert.equal((await root.call('POST', `/api/undo/${u.id}`)).status, 409, 'no se deshace dos veces');

  // Si la tarea ha cambiado después, no se pisa.
  await root.call('PATCH', `/api/tickets/${t.id}`, { status: 'done' });
  const u2 = (await root.call('GET', '/api/undo')).data.find((x) => x.entity_id === t.id && x.can_undo);
  db.prepare("UPDATE tickets SET status = 'todo' WHERE id = ?").run(t.id);
  const r = await root.call('POST', `/api/undo/${u2.id}`);
  assert.equal(r.status, 409);
  assert.match(r.data.error, /ha cambiado/);
  // Pasado el plazo, ya no.
  db.prepare('UPDATE undo_log SET created_at = ? WHERE id = ?').run(Date.now() - UNDO_WINDOW_MS - 1000, u2.id);
  assert.ok(!(await root.call('GET', '/api/undo')).data.some((x) => x.id === u2.id));
});

test('deshacer una respuesta a un agente: vuelve la pregunta y sale del hilo; si el agente ya la leyó, se dice', async () => {
  // Dos preguntas: contestar una no reanuda el ticket (falta la otra), así que deshacerla siempre llega a tiempo.
  script = async () => 'Necesito dos datos.' + block('mensaje', [
    { to: 'persona', body: '¿Lo hago ahora o por la noche?', options: ['Ahora', 'Por la noche'] },
    { to: 'persona', body: '¿Aviso a los usuarios?', options: ['Sí', 'No'] },
  ]);
  const t = await mk('Aplicar parches', { priority: 'medium' });
  await root.call('POST', `/api/tickets/${t.id}/run`);
  const qs = (await inbox()).items.filter((i) => i.kind === 'question' && i.ticket_id === t.id);
  assert.equal(qs.length, 2, 'las dos preguntas llegan a la bandeja');
  const q = qs.find((i) => /noche/.test(i.title + i.body));
  const a = await root.call('POST', `/api/questions/${q.id}/answer`, { answer: 'Por la noche' });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.resumed, false);
  assert.ok(a.data.undo_id);
  assert.equal((await root.call('POST', `/api/undo/${a.data.undo_id}`)).status, 200);
  const m = db.prepare('SELECT status, answer FROM messages WHERE id = ?').get(q.id);
  assert.equal(m.status, 'pending');
  assert.equal(m.answer, null);
  assert.ok(!db.prepare("SELECT 1 AS x FROM ticket_comments WHERE ticket_id = ? AND body LIKE '%Por la noche%'").get(t.id), 'la respuesta sale del hilo');
  assert.ok((await inbox()).items.some((i) => i.kind === 'question' && i.id === q.id), 'la pregunta vuelve a la bandeja');

  // Contestar las dos reanuda el ticket; cuando el agente ya ha seguido, deshacer lo dice y no toca nada.
  script = async () => 'Hecho.';
  await root.call('POST', `/api/questions/${q.id}/answer`, { answer: 'Por la noche' });
  const other = qs.find((i) => i.id !== q.id);
  const last = await root.call('POST', `/api/questions/${other.id}/answer`, { answer: 'Sí' });
  assert.equal(last.data.resumed, true);
  await waitFor(() => ticket(t.id).status === 'review', 'el agente sigue con las respuestas');
  const r = await root.call('POST', `/api/undo/${last.data.undo_id}`);
  assert.equal(r.status, 409);
  assert.match(r.data.error, /ya ha leído tu respuesta/);
  assert.equal(db.prepare('SELECT status FROM messages WHERE id = ?').get(other.id).status, 'answered');
});

// ------------------------------------------------------------------ vigilancias, reuniones y deshacer desde la bandeja

test('reuniones y avisos: la tarjeta de reunión se despierta 15 minutos antes, y descartar un aviso se deshace desde la bandeja', async () => {
  const soon = new Date(Date.now() + 10 * 60_000).toISOString();
  const later = new Date(Date.now() + 3 * 3600_000).toISOString();
  script = async (prompt) => (String(prompt).startsWith('[[WATCH]]')
    ? 'Revisión.' + block('avisos', [
      { source_key: 'ev-1', severity: 'normal', title: 'Comité con DAKS', starts_at: soon, who: 'Inés · DAKS', ask: 'Llevar la fecha de migración', action: 'Repasar incidencias', source: 'calendario', link: 'https://teams.example/reunion', summary: 's', research: 'r', proposal: 'p', tickets: [] },
      { source_key: 'ev-2', severity: 'normal', title: 'Revisión trimestral', starts_at: later, who: 'Luis · ACME', ask: 'x', action: 'y', source: 'calendario', summary: 's', research: 'r', proposal: 'p', tickets: [] },
      { source_key: 'ev-3', severity: 'normal', title: 'Mala fecha', starts_at: 'mañana a las 5', summary: 's', research: 'r', proposal: 'p', tickets: [] },
      { source_key: 'mail-1', severity: 'urgent', title: 'El VPN no conecta', who: 'Marta', owner: 'root', mine: true, owner_kind: 'user', ask: 'Revisar el VPN', action: 'Encargar a redes', summary: 's', research: 'r', proposal: 'p', tickets: [{ title: 'Revisar VPN', description: 'd', assignee_id: 'sysadmin', priority: 'high' }] },
    ])
    : 'ok');
  const w = (await root.call('POST', '/api/watch', { name: 'Mis reuniones', instructions: 'Revisa mi calendario y prepárame las reuniones.', interval_minutes: 60 })).data;
  // El IT Manager digiere los avisos: «Pregúntame» en esta vigilancia (lo urgente y tuyo te interrumpe como tarjeta) y el
  // parte del día ya abierto, para ver ahí lo demás.
  assert.equal((await root.call('PUT', `/api/manager/watches/${w.id}`, { mode: 'ask' })).status, 200);
  assert.equal((await root.call('PUT', '/api/manager/settings', { briefing_times: ['00:00'] })).status, 200);
  assert.equal((await root.call('POST', `/api/watch/${w.id}/run`)).status < 300, true);
  await waitFor(() => db.prepare('SELECT COUNT(*) AS n FROM watch_items WHERE watch_id = ?').get(w.id).n === 4, 'llegan los avisos');
  assert.equal(startsAt('mañana a las 5'), null);
  const box = await inbox();
  const m1 = box.items.find((i) => i.title === 'Comité con DAKS');
  const m2 = box.items.find((i) => i.title === 'Revisión trimestral');
  const bad = box.briefing.proposals.find((i) => i.title === 'Mala fecha');
  assert.equal(m1.kind, 'meeting');
  assert.equal(m1.soon, true);
  assert.match(m1.key, /:soon$/, 'la clave cambia: el escritorio levanta la mano');
  assert.equal(m1.severity, 'normal');
  assert.equal(m1.actions[0].id, 'open');
  assert.equal(m1.actions[0].path, 'https://teams.example/reunion');
  assert.equal(m2.kind, 'meeting');
  assert.equal(m2.severity, 'info', 'una reunión lejana no interrumpe');
  assert.ok(bad, 'sin una hora válida, es un aviso normal: va al parte del día (no te interrumpe)');
  assert.ok(!box.items.some((i) => i.title === 'Mala fecha'));
  assert.equal(box.items[0].severity, 'urgent', 'lo urgente primero');

  // Descartar el aviso urgente con la acción que trae la bandeja, y deshacerlo.
  const vpn = box.items.find((i) => i.title === 'El VPN no conecta');
  const dismiss = vpn.actions.find((x) => x.id === 'dismiss');
  assert.equal((await root.call(dismiss.method, dismiss.path, dismiss.body)).status, 200);
  assert.ok(!(await inbox()).items.some((i) => i.id === vpn.id));
  const u = (await root.call('GET', '/api/undo')).data.find((x) => x.entity_id === vpn.id);
  assert.match(u.label, /Descartaste un aviso: «El VPN no conecta»/);
  assert.equal((await root.call('POST', `/api/undo/${u.id}`)).status, 200);
  assert.ok((await inbox()).items.some((i) => i.id === vpn.id), 'vuelve a la bandeja');

  // Encargar y deshacer antes de que el equipo empiece (el trabajador está parado): las tareas desaparecen.
  await server.worker.shutdown(0);
  const accept = (await inbox()).items.find((i) => i.id === vpn.id).actions.find((x) => x.id === 'accept');
  const acc = await root.call(accept.method, accept.path, accept.body);
  assert.equal(acc.status, 200, JSON.stringify(acc.data));
  const ids = acc.data.item.result.ticket_ids; // La tarjeta usa la acción del aviso (POST …/act): devuelve el aviso en «item».
  assert.equal(ids.length, 1);
  const ua = (await root.call('GET', '/api/undo')).data.find((x) => x.entity_id === vpn.id && x.can_undo);
  const ru = await root.call('POST', `/api/undo/${ua.id}`);
  assert.equal(ru.status, 200, JSON.stringify(ru.data));
  assert.equal(ticket(ids[0]), undefined, 'la tarea creada se retira');
  assert.equal(db.prepare('SELECT status FROM watch_items WHERE id = ?').get(vpn.id).status, 'new');
  assert.ok((await inbox()).items.some((i) => i.id === vpn.id), 'y el aviso vuelve a esperar tu decisión');
});

// ------------------------------------------------------------------ escritorio: cabecera local

test('escritorio: la cabecera local solo vale con el token correcto, desde esta máquina y sin Origin', async () => {
  const TOKEN = 'token-local-de-pruebas-0123456789';
  const s2 = createApp({ db, runtime: async () => 'ok', app: { localToken: TOKEN } });
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  try {
    const ok = await fetch(`${b2}/api/inbox`, { headers: { 'x-teamit-desktop': TOKEN } });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.ok(Array.isArray(body.items) && body.counts && Array.isArray(body.running));
    assert.equal((await fetch(`${b2}/api/inbox`, { headers: { 'x-teamit-desktop': 'otro' } })).status, 401);
    assert.equal((await fetch(`${b2}/api/inbox`)).status, 401);
    const fromWeb = await fetch(`${b2}/api/inbox`, { headers: { 'x-teamit-desktop': TOKEN, origin: 'https://malo.example' } });
    assert.notEqual(fromWeb.status, 200, 'una página web no puede usar la cabecera');
    const undo = await fetch(`${b2}/api/undo`, { headers: { 'x-teamit-desktop': TOKEN } });
    assert.equal(undo.status, 200, 'deshacer también funciona desde el escritorio');
  } finally {
    await s2.worker?.shutdown(50); s2.closeAllConnections(); s2.close();
  }
});
