// Conversaciones privadas con un agente dentro del proyecto de trabajo: solo las ve quien las abre (ni otras personas, ni
// un administrador, ni los demás agentes), solo contesta ese agente, y lo que se aporta o decide queda en el proyecto.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { createWork } from '../src/work.js';
import { listMessages, privateThreads, settled, suggestOf } from '../src/work_chat.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const SECRETO = 'la contraseña del wifi de invitados la cambia Marta los lunes';
let db, base, server, root, ana, ben, A, w;
const spy = { prompts: [], reply: (agentId) => `Respuesta de ${agentId}.` };
const runtime = async (prompt, agent) => {
  if (String(prompt).startsWith('[[PROYECTO]]')) { spy.prompts.push({ agent: agent.id, prompt }); return spy.reply(agent.id, prompt); }
  return 'Hecho.';
};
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
const ticket = (title, assignee) => {
  const id = randomUUID();
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, work_id, created_at, updated_at) VALUES (?, ?, '', 'in_progress', 'medium', ?, ?, ?, 1, 1)").run(id, title, assignee, A.id, w.id);
  return id;
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, runtime, settings: { runtime: 'mock' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); ana = await login('ana'); ben = await login('ben');
  A = (await root.call('POST', '/api/projects', { name: 'Clientes' })).data;
  await root.call('POST', `/api/projects/${A.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }, { username: 'ben', role: 'member' }] });
  w = createWork(db, { projectId: A.id, name: 'Agora · Red de invitados', goal: 'Revisar la red de invitados', createdBy: 'ana' });
  ticket('Revisar la wifi de invitados', 'redes');
  ticket('Revisar licencias de Microsoft 365', 'm365');
});
after(async () => { await settled(); server.worker?.shutdown(100); server.closeAllConnections(); server.close(); });

test('privado con un agente: solo contesta ese agente, con todo el contexto del proyecto, sin reparto', async () => {
  spy.prompts = [];
  const r = await ana.call('POST', `/api/work/${w.id}/chat`, { body: `Para que lo sepas: ${SECRETO}`, private_agent: 'redes' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.replies.length, 1);
  await settled(w.id);
  assert.deepEqual(spy.prompts.map((p) => p.agent), ['redes'], 'sin reparto: solo el agente del privado');
  assert.match(spy.prompts[0].prompt, /conversación PRIVADA contigo/);
  assert.match(spy.prompts[0].prompt, /Tareas del proyecto:/);
  assert.match(spy.prompts[0].prompt, /Equipo del proyecto \(por si otro lo sabe mejor\)/);
  const mine = (await ana.call('GET', `/api/work/${w.id}/chat?with=redes`)).data;
  assert.equal(mine.messages.length, 2);
  assert.equal(mine.messages[1].body, 'Respuesta de redes.');
  assert.deepEqual(mine.private.map((t) => t.agent_id), ['redes']);
});

test('nadie más lo ve: ni la conversación del equipo, ni otra persona, ni un administrador, ni otro agente', async () => {
  const team = (await ana.call('GET', `/api/work/${w.id}/chat`)).data;
  assert.ok(!team.messages.some((m) => m.body.includes(SECRETO)), 'no sale en la conversación del equipo');
  for (const who of [ben, root]) {
    const other = (await who.call('GET', `/api/work/${w.id}/chat?with=redes`)).data;
    assert.equal(other.messages.length, 0);
    assert.equal(other.private.length, 0);
  }
  assert.deepEqual(privateThreads(db, w.id, { username: 'ben' }), []);
  assert.deepEqual(listMessages(db, w.id, { privateWith: 'redes' }), [], 'sin persona no hay privado');
  // Otro agente que contesta en el equipo no recibe nada del privado en su contexto.
  spy.prompts = [];
  await ana.call('POST', `/api/work/${w.id}/chat`, { body: '@m365 ¿cómo van las licencias de Microsoft 365?' });
  await settled(w.id);
  assert.ok(spy.prompts.length >= 1);
  for (const p of spy.prompts) assert.ok(!p.prompt.includes(SECRETO), `el privado no llega a ${p.agent}`);
  const feed = (await ana.call('GET', `/api/work/${w.id}/feed`)).data.items;
  assert.ok(!JSON.stringify(feed).includes(SECRETO), 'ni a la actividad');
});

test('lo que se aporta en privado queda como aporte del proyecto, marcado «aportado en conversación privada»', async () => {
  const nid = randomUUID();
  db.prepare("INSERT INTO work_notes (id, work_id, agent_id, kind, title, body, key, created_at, importance, status) VALUES (?, ?, 'redes', 'faltante', 'Rango DHCP de la red de invitados', 'No aparece en phpIPAM ni en la CMDB', ?, ?, 60, 'open')").run(nid, w.id, `k-${nid}`, Date.now());
  const r = await ana.call('POST', `/api/work/${w.id}/chat`, { body: 'El rango DHCP de la red de invitados es 10.20.0.0/24 en la sede central', private_agent: 'redes' });
  assert.equal(r.data.recorded?.kind, 'aporte');
  await settled(w.id);
  const aporte = db.prepare("SELECT body FROM work_notes WHERE work_id = ? AND kind = 'aporte' ORDER BY created_at DESC").get(w.id);
  assert.match(aporte.body, /10\.20\.0\.0\/24/);
  assert.match(aporte.body, /aportado en conversación privada/);
  assert.equal(db.prepare('SELECT status FROM work_notes WHERE id = ?').get(nid).status, 'resolved');
});

test('«esto lo sabe X»: el agente sugiere a otro compañero y la persona puede preguntarle', async () => {
  assert.deepEqual(suggestOf('No lo sé.\nPREGUNTA_A: m365', [{ id: 'm365', name: 'Especialista M365' }]), { text: 'No lo sé.', suggest: { agent_id: 'm365', name: 'Especialista M365' } });
  assert.equal(suggestOf('PREGUNTA_A: nadie', [{ id: 'm365', name: 'X' }]).suggest, null);
  spy.reply = (agentId) => (agentId === 'redes' ? 'Eso lo lleva otro compañero.\nPREGUNTA_A: m365' : `Respuesta de ${agentId}.`);
  await ana.call('POST', `/api/work/${w.id}/chat`, { body: '¿Cuántas licencias E3 tienen?', private_agent: 'redes' });
  await settled(w.id);
  const last = (await ana.call('GET', `/api/work/${w.id}/chat?with=redes`)).data.messages.at(-1);
  assert.equal(last.body, 'Eso lo lleva otro compañero.');
  assert.equal(last.meta.suggest.agent_id, 'm365');
  spy.reply = (agentId) => `Respuesta de ${agentId}.`;
});

test('solo con agentes del equipo del proyecto y solo quien puede escribir en él', async () => {
  assert.equal((await ana.call('POST', `/api/work/${w.id}/chat`, { body: 'hola', private_agent: 'docs' })).status, 404);
  assert.equal((await ben.call('POST', `/api/work/${w.id}/chat`, { body: 'hola', private_agent: 'redes' })).status, 403);
});
