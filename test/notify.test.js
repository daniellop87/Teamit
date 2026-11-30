import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { logEvent } from '../src/events.js';
import { createNotifier, DEFAULT_NOTIFY_EVENTS } from '../src/notify.js';
import { createApp } from '../src/server.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
let db;
before(() => { db = openDb(':memory:'); migrate(db); seedDefaultTeam(db); });

const sink = () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; };
  return { sent, fetchImpl };
};
const tick = () => new Promise((r) => setTimeout(r, 20));
const mkTicket = (id, title, project = 'general') => db.prepare("INSERT INTO tickets (id, title, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, ?, 'todo', 'low', 'docs', ?, 1, 1)").run(id, title, project);

test('avisa de lo importante, sin planes ni datos sensibles, con texto apto para Slack/Teams/Discord', async () => {
  const { sent, fetchImpl } = sink();
  const n = createNotifier(db, { url: 'https://hooks.example.com/T000/B000/secreto-del-webhook', publicUrl: 'https://teamit.example.com', fetchImpl });
  mkTicket('t1', 'Reiniciar <!channel> el servicio @here');
  db.prepare("INSERT INTO approvals (id, ticket_id, project_id, agent_id, plan_run_id, plan_text, plan_hash, ticket_hash, created_at) VALUES ('ap1', 't1', 'general', 'docs', 'r', 'rm -rf / PLAN SECRETO', 'h', 'h', 1)").run();
  logEvent(db, { actor: 'agent:docs', type: 'approval_requested', entity_type: 'approval', entity_id: 'ap1', project_id: 'general' });
  await tick();
  assert.equal(sent.length, 1);
  const m = sent[0].body;
  assert.match(m.text, /^Aprobaci[oó]n pendiente en "General"/);
  assert.equal(m.content, m.text, 'sirve para Discord (content) y Slack/Teams (text)');
  assert.match(m.text, /https:\/\/teamit\.example\.com$/);
  assert.ok(!m.text.includes('PLAN SECRETO') && !m.text.includes('rm -rf'), 'nunca el contenido del plan');
  assert.ok(!m.text.includes('<') && !m.text.includes('>'), 'sin marcado de menciones');
  assert.ok(!/@here/.test(m.text), 'no se puede colar una mencion masiva');
  assert.equal(sent[0].init.redirect, 'error');
  assert.equal(sent[0].url, 'https://hooks.example.com/T000/B000/secreto-del-webhook');
  assert.ok(!JSON.stringify(n.status()).includes('secreto-del-webhook'), 'la URL (lleva un token) no se expone');
  assert.equal(n.status().host, 'hooks.example.com');
  n.stop();
});

test('solo se avisa de los eventos elegidos; los hallazgos solo si son graves; los demas no pasan', async () => {
  const { sent, fetchImpl } = sink();
  const n = createNotifier(db, { url: 'https://hooks.example.com/x', fetchImpl });
  const now = Date.now();
  db.prepare("INSERT INTO audit_findings (id, project_id, area, kind, title, severity, evidence, author, created_at, updated_at) VALUES ('fx1', 'general', 'seguridad', 'finding', 'RDP expuesto', 'critical', 'x', 'a', ?, ?), ('fx2', 'general', 'infra', 'finding', 'Doc antigua', 'low', 'x', 'a', ?, ?)").run(now, now, now, now);
  logEvent(db, { type: 'finding_created', entity_type: 'finding', entity_id: 'fx1', project_id: 'general' });
  logEvent(db, { type: 'finding_created', entity_type: 'finding', entity_id: 'fx2', project_id: 'general' });
  logEvent(db, { type: 'run_succeeded', entity_id: 't1', project_id: 'general' });
  logEvent(db, { type: 'memory_created', entity_id: 'm' });
  await tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /Hallazgo critical en "General" \(seguridad\): RDP expuesto/);
  n.stop();
  // con una lista propia
  const b = sink();
  const only = createNotifier(db, { url: 'https://hooks.example.com/x', events: ['audit_completed'], fetchImpl: b.fetchImpl });
  logEvent(db, { type: 'audit_completed', project_id: 'general', detail: { version: 2 } });
  logEvent(db, { type: 'run_failed', entity_id: 't1', project_id: 'general' });
  await tick();
  assert.equal(b.sent.length, 1);
  assert.match(b.sent[0].body.text, /Auditor[ií]a completada en "General" \(versi[oó]n 2\)/);
  only.stop();
  assert.ok(DEFAULT_NOTIFY_EVENTS.includes('approval_requested') && DEFAULT_NOTIFY_EVENTS.includes('budget_blocked'));
});

test('limite de ritmo, sin repetidos y resumen de lo omitido', async () => {
  const { sent, fetchImpl } = sink();
  const n = createNotifier(db, { url: 'https://hooks.example.com/x', events: ['run_failed'], fetchImpl, max: 3, windowMs: 120 });
  for (let i = 0; i < 6; i++) { mkTicket(`tr${i}`, `Ticket ${i}`); logEvent(db, { type: 'run_failed', entity_id: `tr${i}`, project_id: 'general' }); }
  await tick();
  assert.equal(sent.length, 3, 'maximo 3 por ventana');
  assert.equal(n.status().dropped, 3);
  logEvent(db, { type: 'run_failed', entity_id: 'tr0', project_id: 'general' }); // repetido: se ignora
  await tick();
  assert.equal(sent.length, 3);
  await new Promise((r) => setTimeout(r, 140));
  mkTicket('trN', 'Nuevo tras la ventana');
  logEvent(db, { type: 'run_failed', entity_id: 'trN', project_id: 'general' });
  await tick();
  assert.equal(sent.length, 4);
  assert.match(sent[3].body.text, /\+3 avisos omitidos/);
  n.stop();
});

test('intentos de acceso fallidos: solo se avisa cuando parece un ataque (5 seguidos al mismo usuario)', async () => {
  const { sent, fetchImpl } = sink();
  const n = createNotifier(db, { url: 'https://hooks.example.com/x', events: ['login_failed'], fetchImpl });
  for (let i = 0; i < 4; i++) logEvent(db, { actor: 'anon:1.2.3.4', type: 'login_failed', detail: { username: 'admin' } });
  await tick();
  assert.equal(sent.length, 0);
  logEvent(db, { actor: 'anon:1.2.3.4', type: 'login_failed', detail: { username: 'admin' } });
  await tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /5 intentos de acceso fallidos para el usuario "admin"/);
  n.stop();
});

test('un fallo de entrega se registra sin romper nada; la URL debe ser segura', async () => {
  const n = createNotifier(db, { url: 'https://hooks.example.com/x', events: ['run_failed'], fetchImpl: async () => { throw new Error('conexion rechazada'); } });
  mkTicket('tf', 'Falla el envio');
  logEvent(db, { type: 'run_failed', entity_id: 'tf', project_id: 'general' });
  await tick();
  assert.equal(n.status().last_error, 'conexion rechazada');
  assert.equal((await n.test()).ok, false);
  n.stop();
  assert.throws(() => createNotifier(db, { url: 'http://169.254.169.254/latest' }), /no esta permitido/);
  assert.throws(() => createNotifier(db, { url: 'esto no es una url' }), /no es una URL valida/);
});

test('prueba del canal desde la API: solo admin, y explica si no hay canal', async () => {
  const { sent, fetchImpl } = sink();
  const n = createNotifier(db, { url: 'https://hooks.example.com/x', fetchImpl });
  const withN = createApp({ insecureNoAuth: true, db, runtime: async () => 'ok', notifier: n });
  const without = createApp({ insecureNoAuth: true, db, runtime: async () => 'ok' });
  for (const s of [withN, without]) await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const call = async (s, method, path) => { const r = await fetch(`http://127.0.0.1:${s.address().port}${path}`, { method }); return { status: r.status, data: await r.json() }; };
  const ok = await call(withN, 'POST', '/api/notifications/test');
  assert.equal(ok.status, 200);
  assert.match(sent.at(-1).body.text, /Prueba de notificaciones/);
  assert.equal((await call(withN, 'GET', '/api/settings')).data.notifications.enabled, true);
  assert.equal((await call(without, 'POST', '/api/notifications/test')).status, 409);
  assert.equal((await call(without, 'GET', '/api/settings')).data.notifications.enabled, false);
  n.stop();
  for (const s of [withN, without]) { s.worker.shutdown(50); s.closeAllConnections(); s.close(); }
});
