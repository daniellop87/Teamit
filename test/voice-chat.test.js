// «Modo conversación» con el IT Manager: lo que se dice en voz alta (bloque ```voz o resumen sin markdown ni tablas) y
// que la voz nunca confirma un cambio. El modelo es de mentira: nunca se llama a Claude, a Gestión ni a ElevenLabs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { mockRuntime } from '../src/runner.js';
import { voiceTurnRules, streamVisible } from '../src/chat.js';
import { CONFIRM_ON_SCREEN, ON_SCREEN, clipSentences, extractVoz, plainForSpeech, sentences, spokenVersion, stripVoz } from '../src/voice_spoken.js';
import { getPrompt, PROMPTS } from '../src/prompts.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
let db, server, base, ana;
const spy = { prompts: [], reply: null, gate: null };
const runtime = async (prompt, agent, ctx) => {
  if (prompt.startsWith('[[CHAT]]')) {
    spy.prompts.push({ prompt, ctx });
    if (spy.gate) await spy.gate;
    return spy.reply ?? mockRuntime(prompt, agent, ctx);
  }
  return mockRuntime(prompt, agent, ctx);
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  server = createApp({ db, runtime, settings: { runtime: 'mock' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  await call('POST', '/api/auth/login', { username: 'ana', password: PASS });
  ana = { call };
});
after(() => { server.worker?.shutdown(100); server.closeAllConnections(); server.close(); });

const idle = async (id) => {
  for (let i = 0; i < 300; i++) {
    const { data } = await ana.call('GET', `/api/chat/${id}`);
    if (data.conversation.status === 'idle') return data;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('el IT Manager no terminó de responder');
};
const newConv = async () => (await ana.call('POST', '/api/chat', {})).data.conversation.id;

/* ---------- lo que se dice ---------- */

test('bloque ```voz: se dice ese texto, limpio, y no se ve en pantalla', () => {
  const out = 'He revisado **SRV-01**.\n\n| Disco | Uso |\n|---|---|\n| C: | 92 % |\n\n```voz\nEl disco C del **SRV-01** está al 92 %. Te lo dejo en pantalla.\n```';
  assert.equal(extractVoz(out), 'El disco C del **SRV-01** está al 92 %. Te lo dejo en pantalla.');
  assert.doesNotMatch(stripVoz(out), /```voz/);
  assert.doesNotMatch(streamVisible(out), /voz|Te lo dejo/, 'mientras se escribe tampoco se ve');
  assert.doesNotMatch(streamVisible('Hola.\n```voz\nEl disco'), /El disco/, 'ni a medias');
  const s = spokenVersion({ output: out });
  assert.equal(s.source, 'voz');
  assert.equal(s.text, 'El disco C del SRV-01 está al 92 %. Te lo dejo en pantalla.');
});

test('sin bloque: resumen determinista de 1 a 3 frases, sin markdown, tablas, enlaces ni código', () => {
  const visible = [
    '## Estado del servidor',
    'He revisado el servidor **SRV-01** con [la ficha](https://cmdb.example/ci/1). Tiene el disco al 92 %, p. ej. los logs ocupan 40 GB. Te propongo limpiarlos.',
    '',
    '| Disco | Uso |',
    '|---|---|',
    '| C: | 92 % |',
    '',
    '```powershell',
    'Remove-Item C:\\logs\\* -Recurse',
    '```',
    '- Paso uno', '- Paso dos', '- Paso tres',
    'Y una cuarta frase que no se dice.',
  ].join('\n');
  const s = spokenVersion({ visible });
  assert.equal(s.source, 'resumen');
  assert.equal(s.more, true);
  assert.doesNotMatch(s.text, /\*\*|\||```|https?:|Remove-Item|Estado del servidor|#/);
  assert.match(s.text, /^He revisado el servidor SRV-01 con la ficha\. Tiene el disco al 92 %, p\. ej\. los logs ocupan 40 GB\. Te propongo limpiarlos\./);
  assert.ok(s.text.endsWith(ON_SCREEN));
  assert.ok(sentences(s.text).length <= 4);
  // Una respuesta corta se dice entera, sin «Te lo dejo en pantalla».
  assert.deepEqual(spokenVersion({ visible: 'Hecho. Ya está en marcha.' }), { text: 'Hecho. Ya está en marcha.', source: 'resumen', more: false });
  // Nunca pasa del tope.
  const long = spokenVersion({ visible: 'Frase larga de prueba número uno con bastante texto. '.repeat(30), maxChars: 200 });
  assert.ok(long.text.length <= 200, long.text);
  assert.equal(plainForSpeech('Mira #/tickets/abc y <b>esto</b>'), 'Mira y esto.');
  assert.equal(clipSentences('Uno. Dos. Tres.', 9), 'Uno. Dos.');
});

test('si propone algo que hay que aprobar, pide confirmarlo en pantalla (una vez)', () => {
  assert.equal(spokenVersion({ visible: 'Te propongo crear la incidencia.', needsConfirm: true }).text, `Te propongo crear la incidencia. ${CONFIRM_ON_SCREEN}`);
  const out = 'Propuesta lista.\n```voz\nTengo la incidencia preparada. Necesito que lo confirmes en pantalla.\n```';
  assert.equal(spokenVersion({ output: out, needsConfirm: true }).text, 'Tengo la incidencia preparada. Necesito que lo confirmes en pantalla.');
});

test('las reglas del turno de voz: nunca escribe ni confirma por texto', () => {
  assert.deepEqual(voiceTurnRules({ voice: true }), { write: false, confirmByText: false, timeTurn: true, spoken: true });
  assert.deepEqual(voiceTurnRules({}), { write: true, confirmByText: true, timeTurn: true, spoken: false });
  assert.equal(voiceTurnRules({ proposeOnly: true }).write, false);
  assert.equal(PROMPTS.get('chat.voz').area, 'IT Manager');
  assert.equal(PROMPTS.get('chat.voz.seguridad').locked, true, 'la barrera no se puede editar');
  assert.match(getPrompt(db, 'chat.voz.seguridad'), /confirmes en pantalla/);
});

/* ---------- en el chat ---------- */

test('en Modo conversación: el prompt lleva las reglas de voz, la respuesta guarda lo que se dice y las acciones quedan propuestas', async () => {
  spy.prompts = [];
  spy.reply = [
    'He preparado la incidencia para la impresora.',
    '```acciones',
    JSON.stringify([{ type: 'create_tickets', tickets: [{ title: 'Revisar la impresora de recepción', description: 'No imprime desde ayer', assignee_id: 'it-manager', priority: 'medium' }] }]),
    '```',
    '```voz',
    'Tengo lista la incidencia de la impresora.',
    '```',
  ].join('\n');
  const id = await newConv();
  const before = db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n;
  const sent = await ana.call('POST', `/api/chat/${id}/messages`, { body: 'Abre una incidencia para la impresora', voice: true });
  assert.equal(sent.status, 202);
  const d = await idle(id);
  const p = spy.prompts.at(-1).prompt;
  assert.match(p, /Modo conversación/);
  assert.match(p, /```voz/);
  assert.match(p, /no confirma nada/);
  const answer = d.messages.at(-1);
  assert.equal(answer.role, 'assistant');
  assert.doesNotMatch(answer.body, /```voz|Tengo lista/);
  assert.equal(answer.spoken, `Tengo lista la incidencia de la impresora. ${CONFIRM_ON_SCREEN}`);
  assert.ok(d.actions.length >= 1);
  assert.ok(d.actions.every((a) => a.status === 'proposed'), 'nada se aprueba solo');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n, before, 'no se ha creado nada');

  // Escribiendo, sin voz: ni reglas de voz ni texto hablado.
  spy.reply = 'Hola, dime.';
  await ana.call('POST', `/api/chat/${id}/messages`, { body: 'Hola' });
  const d2 = await idle(id);
  assert.doesNotMatch(spy.prompts.at(-1).prompt, /Modo conversación/);
  assert.equal(d2.messages.at(-1).spoken, null);
});

test('en Modo conversación un «sí» dicho en voz alta no imputa tiempo: pide confirmarlo en pantalla', async () => {
  spy.reply = null;
  const id = await newConv();
  const now = Date.now();
  const msg = randomUUID();
  db.prepare("INSERT INTO chat_messages (id, conversation_id, role, body, created_at) VALUES (?, ?, 'assistant', 'Preparado: 45 min en #18615 hoy. ¿Lo imputo?', ?)").run(msg, id, now);
  const act = randomUUID();
  db.prepare("INSERT INTO chat_actions (id, conversation_id, message_id, kind, title, payload, created_at) VALUES (?, ?, ?, 'time_impute', 'Imputar 45 min', ?, ?)")
    .run(act, id, msg, JSON.stringify({ entry_ids: [], ready: true, items: [] }), now);
  const n = spy.prompts.length;
  const sent = await ana.call('POST', `/api/chat/${id}/messages`, { body: 'Sí', voice: true });
  assert.equal(sent.status, 202);
  const d = await idle(id);
  assert.equal(db.prepare('SELECT status FROM chat_actions WHERE id = ?').get(act).status, 'proposed');
  const answer = d.messages.at(-1);
  assert.match(answer.body, /confirmes en pantalla/);
  assert.match(answer.spoken, /confirmes en pantalla/);
  assert.equal(spy.prompts.length, n, 'ni siquiera pasa por el modelo');
});

test('en Modo conversación no se encola: si está respondiendo, 409', async () => {
  let open;
  spy.gate = new Promise((r) => { open = r; });
  spy.reply = 'Respuesta.';
  const id = await newConv();
  await ana.call('POST', `/api/chat/${id}/messages`, { body: 'Primera pregunta' });
  const busy = await ana.call('POST', `/api/chat/${id}/messages`, { body: 'Otra', voice: true });
  assert.equal(busy.status, 409);
  open(); spy.gate = null;
  const d = await idle(id);
  assert.equal(d.queue.length, 0);
});
