// Voz: Groq como opción para transcribir, cambio al otro proveedor si falla, «Modo conversación» con ElevenLabs y el tope
// diario. Nunca se llama a Groq ni a ElevenLabs de verdad: fetch está simulado.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createApp } from '../src/server.js';
import { resetVoiceState, retryable, GROQ_STT_URL } from '../src/api_voice.js';
import { VOICE_HOSTS, isVoiceUrl } from '../src/netsafe.js';
import { egressAllowList } from '../src/sandbox.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const PASS = 'contrasena-larga-1';
const ELEVEN = 'sk_' + 'e1e2e3e4'.repeat(6);
const GROQ = 'gsk_' + 'g9h8i7j6'.repeat(6);
let db, vault, server, base, root, member;
const calls = [];
let reply = null;
const logs = [];
const origLog = { log: console.log, error: console.error, warn: console.warn };

const jsonRes = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });
const fakeFetch = async (url, init = {}) => {
  calls.push({ url: String(url), init });
  if (reply) { const r = reply(String(url), init); if (r) return r; }
  if (String(url) === GROQ_STT_URL) return jsonRes(200, { text: ' hola  desde Groq ', x_groq: { id: 'req_1' } });
  if (String(url).includes('/v1/speech-to-text')) return jsonRes(200, { text: 'hola desde ElevenLabs' });
  if (String(url).includes('/v1/text-to-speech/')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([73, 68, 51, 4, 0, 0, 1, 2]).buffer };
  return jsonRes(404, {});
};

before(async () => {
  // Lo que se escriba en la consola durante las pruebas se guarda para comprobar que ninguna clave aparece.
  for (const k of Object.keys(origLog)) console[k] = (...a) => { logs.push(a.map(String).join(' ')); };
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {}, fetch: fakeFetch });
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'bea', password: PASS, role: 'member' });
  server = createApp({ db, vault, fetch: fakeFetch, runtime: async () => 'ok' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); member = await login('bea');
});
after(() => {
  Object.assign(console, origLog);
  server.worker.shutdown(100); server.closeAllConnections(); server.close();
});
beforeEach(() => { calls.length = 0; reply = null; resetVoiceState(); });

async function login(u) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* no JSON */ }
    return { status: res.status, data, text };
  };
  await call('POST', '/api/auth/login', { username: u, password: PASS });
  return { call };
}
const audio = (bytes = 4000) => Buffer.alloc(bytes, 7).toString('base64');
const transcribe = (who = member) => who.call('POST', '/api/voice/transcribe', { audio: audio(), mime: 'audio/webm;codecs=opus', duration_ms: 2500 });

test('la red de la voz: solo ElevenLabs y Groq por HTTPS, y nunca en la red de los agentes', () => {
  assert.ok(VOICE_HOSTS.includes('api.groq.com'));
  assert.ok(VOICE_HOSTS.includes('api.elevenlabs.io'));
  assert.equal(isVoiceUrl(GROQ_STT_URL), true);
  assert.equal(isVoiceUrl('http://api.groq.com/openai/v1/audio/transcriptions'), false);
  assert.equal(isVoiceUrl('https://api.groq.com.evil.example/x'), false);
  assert.equal(isVoiceUrl('https://user:pw@api.groq.com/x'), false);
  const agents = egressAllowList({ env: {} });
  assert.ok(!agents.includes('api.groq.com') && !agents.includes('api.elevenlabs.io'));
});

test('los miembros no cambian los ajustes ni las claves de voz', async () => {
  for (const body of [{ groq_key: GROQ }, { stt_provider: 'groq' }, { daily_chars: 50_000 }, { conversation: false }]) {
    assert.equal((await member.call('PUT', '/api/voice', body)).status, 403);
  }
  assert.ok(!vault.list().some((s) => s.name === 'groq'));
});

test('Groq: la clave se guarda cifrada como uso interno y nunca sale en la API, el registro ni la consola', async () => {
  assert.equal((await root.call('PUT', '/api/voice', { groq_key: 'corta' })).status, 400);
  const r = await root.call('PUT', '/api/voice', { groq_key: GROQ, stt_provider: 'groq', groq_model: 'whisper-large-v3' });
  assert.equal(r.status, 200);
  assert.equal(r.data.groq.configured, true);
  assert.equal(r.data.groq.key_source, 'vault');
  assert.equal(r.data.stt_provider, 'groq');
  assert.equal(r.data.stt_on, true);
  assert.deepEqual(r.data.stt_chain, ['groq']);
  const sec = vault.list().find((s) => s.name === 'groq');
  assert.equal(sec.type, 'service_key');
  for (const path of ['/api/voice', '/api/vault/secrets']) {
    for (const who of [root, member]) assert.ok(!(await who.call('GET', path)).text.includes(GROQ), `${path} no enseña la clave`);
  }
  const run = await vault.forRun({ projectId: 'general', agentId: 'it-manager', mode: 'act', connectorIds: [], runId: 'r-groq' });
  assert.ok(!JSON.stringify(run.env ?? {}).includes(GROQ));
  run.cleanup?.();
  assert.equal((await root.call('PUT', '/api/voice', { groq_model: 'whisper-1' })).status, 400);
  assert.equal((await root.call('PUT', '/api/voice', { stt_provider: 'openai' })).status, 400);
  const ev = db.prepare("SELECT detail FROM events WHERE type = 'voice_settings_changed'").all();
  assert.ok(ev.some((e) => JSON.parse(e.detail).groq_key === 'set'));
  assert.ok(ev.every((e) => !e.detail.includes(GROQ)));
});

test('Groq: petición multipart compatible con OpenAI (fichero, modelo, idioma, formato) y Bearer', async () => {
  await root.call('PUT', '/api/voice', { stt_provider: 'groq', groq_model: 'whisper-large-v3-turbo', language: 'es' });
  const r = await transcribe();
  assert.equal(r.status, 200);
  assert.equal(r.data.text, 'hola desde Groq');
  assert.equal(r.data.provider, 'groq');
  assert.equal(r.data.provider_label, 'Groq');
  assert.equal(r.data.model, 'whisper-large-v3-turbo');
  assert.equal(r.data.fallback, false);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, `Bearer ${GROQ}`);
  assert.equal(init.headers['xi-api-key'], undefined);
  assert.equal(init.redirect, 'error');
  assert.ok(init.body instanceof FormData);
  assert.equal(init.body.get('model'), 'whisper-large-v3-turbo');
  assert.equal(init.body.get('language'), 'es');
  assert.equal(init.body.get('response_format'), 'json');
  const file = init.body.get('file');
  assert.equal(file.size, 4000);
  assert.equal(file.type, 'audio/webm');
  assert.equal(file.name, 'voz.webm');
  assert.ok(!r.text.includes(GROQ));
  // Queda el consumo con proveedor y modelo, sin el texto ni el audio.
  const u = db.prepare("SELECT * FROM voice_usage WHERE kind = 'stt' AND provider = 'groq'").get();
  assert.equal(u.username, 'bea');
  assert.equal(u.model, 'whisper-large-v3-turbo');
  assert.equal(u.audio_ms, 2500);
  const ev = db.prepare("SELECT detail FROM events WHERE type = 'voice_used' AND entity_id = 'transcribe' ORDER BY rowid DESC").get();
  const d = JSON.parse(ev.detail);
  assert.equal(d.provider, 'groq');
  assert.equal(d.model, 'whisper-large-v3-turbo');
  assert.ok(!ev.detail.includes('hola'));
});

test('Groq sin ElevenLabs: si Groq falla y no hay otro, el error en castellano y sin la clave', async () => {
  const cases = [
    [401, { error: { message: `Invalid API Key ${GROQ}`, type: 'invalid_request_error' } }, 409, /Groq no acepta la clave/],
    [429, { error: { message: 'Rate limit reached', type: 'tokens' } }, 429, /Groq ha llegado al límite/],
    [503, { error: { message: 'Service unavailable' } }, 502, /Groq ha fallado \(503\)/],
    [400, { error: { message: 'file is empty', type: 'invalid_request_error' } }, 422, /Groq no ha aceptado la petición: file is empty/],
  ];
  for (const [status, body, want, re] of cases) {
    reply = (url) => (url === GROQ_STT_URL ? jsonRes(status, body) : null);
    const r = await transcribe();
    assert.equal(r.status, want, re.source);
    assert.match(r.data.error, re);
    assert.ok(!r.text.includes(GROQ), 'la clave nunca vuelve, ni aunque el proveedor la repita');
  }
  const fails = db.prepare("SELECT detail FROM events WHERE type = 'voice_used' AND detail LIKE '%\"ok\":false%'").all();
  assert.ok(fails.length >= 4);
  assert.ok(fails.every((e) => !e.detail.includes(GROQ)));
});

test('elegir proveedor: ElevenLabs o Groq según el ajuste, y el otro solo si falla', async () => {
  await root.call('PUT', '/api/voice', { key: ELEVEN });
  await root.call('PUT', '/api/voice', { stt_provider: 'elevenlabs', stt_fallback: true });
  let r = await transcribe();
  assert.equal(r.data.provider, 'elevenlabs');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.elevenlabs\.io\/v1\/speech-to-text$/);
  assert.equal(calls[0].init.body.get('model_id'), 'scribe_v2');
  calls.length = 0;
  await root.call('PUT', '/api/voice', { stt_provider: 'groq' });
  r = await transcribe();
  assert.equal(r.data.provider, 'groq');
  assert.equal(calls.length, 1);
  const v = await member.call('GET', '/api/voice');
  assert.deepEqual(v.data.stt_chain, ['groq', 'elevenlabs']);
});

test('cambio al otro proveedor con 401, 429, 5xx o sin red; no con audio malo ni si está apagado', async () => {
  await root.call('PUT', '/api/voice', { stt_provider: 'groq', stt_fallback: true });
  for (const [mk, status] of [[() => jsonRes(401, { error: { message: 'bad key' } }), 401], [() => jsonRes(429, {}), 429], [() => jsonRes(500, {}), 500], [() => jsonRes(498, {}), 498], [() => { throw new TypeError('fetch failed'); }, null]]) {
    calls.length = 0;
    reply = (url) => (url === GROQ_STT_URL ? mk() : null);
    const r = await transcribe();
    assert.equal(r.status, 200, String(status));
    assert.equal(r.data.provider, 'elevenlabs');
    assert.equal(r.data.fallback, true);
    assert.equal(r.data.fallback_from, 'groq');
    assert.equal(r.data.fallback_from_label, 'Groq');
    assert.deepEqual(calls.map((c) => new URL(c.url).hostname), ['api.groq.com', 'api.elevenlabs.io']);
  }
  // Audio que el proveedor no acepta: no se prueba con el otro (fallaría igual y gastaría dos veces).
  calls.length = 0;
  reply = (url) => (url === GROQ_STT_URL ? jsonRes(400, { error: { message: 'invalid audio' } }) : null);
  assert.equal((await transcribe()).status, 422);
  assert.equal(calls.length, 1);
  // Los dos fallan: se dice.
  reply = () => jsonRes(503, {});
  const both = await transcribe();
  assert.equal(both.status, 502);
  assert.match(both.data.error, /Groq ha fallado y ElevenLabs también/);
  // Sin el cambio automático: solo el elegido.
  await root.call('PUT', '/api/voice', { stt_fallback: false });
  calls.length = 0;
  reply = (url) => (url === GROQ_STT_URL ? jsonRes(429, {}) : null);
  assert.equal((await transcribe()).status, 429);
  assert.equal(calls.length, 1);
  // Sin clave del elegido pero con cambio permitido: va directo al otro.
  await root.call('PUT', '/api/voice', { stt_fallback: true, groq_key: null });
  calls.length = 0; reply = null;
  const r = await transcribe();
  assert.equal(r.data.provider, 'elevenlabs');
  assert.equal(calls.length, 1);
  assert.ok(retryable({ upstream: 502 }) && retryable({ network: true }) && !retryable({ upstream: 422 }) && !retryable(null));
});

test('Modo conversación: textos más largos con su propio tope, velocidad de la voz y tope diario por persona', async () => {
  await root.call('PUT', '/api/voice', { tts: false, voice_id: 'VozEspanola0001', voice_name: 'Lucía', conversation: true, conv_max_chars: 300, tts_speed: 1.1, daily_chars: 1000 });
  const v = (await member.call('GET', '/api/voice')).data;
  assert.equal(v.conv_on, true);
  assert.equal(v.conv_speak_on, true);
  assert.equal(v.tts_on, false, 'las respuestas cortas siguen apagadas');
  assert.equal(v.daily_chars, 1000);
  // Respuesta corta normal: apagada. En conversación: sí.
  assert.equal((await member.call('POST', '/api/voice/speak', { text: 'Hola' })).status, 409);
  const long = 'Tienes tres incidencias abiertas. La más urgente es la del servidor de ficheros. Te lo dejo en pantalla. ' + 'Más texto que no cabe. '.repeat(20);
  const ok = await member.call('POST', '/api/voice/speak', { text: long, mode: 'conversation' });
  assert.equal(ok.status, 200);
  const body = JSON.parse(calls.at(-1).init.body);
  assert.ok(body.text.length <= 300);
  assert.match(body.text, /^Tienes tres incidencias abiertas\..*\.$/, 'se corta en una frase entera');
  assert.deepEqual(body.voice_settings, { speed: 1.1 });
  assert.equal(body.language_code, 'es');
  assert.equal(ok.data.daily_chars, 1000);
  // El tope diario: lo que lleva hoy más lo nuevo.
  const used = db.prepare("SELECT SUM(chars) AS n FROM voice_usage WHERE kind = 'tts' AND username = 'bea'").get().n;
  assert.equal(used, body.text.length);
  let last;
  for (let i = 0; i < 10; i++) { last = await member.call('POST', '/api/voice/speak', { text: 'x'.repeat(200) + '.', mode: 'conversation' }); if (last.status !== 200) break; }
  assert.equal(last.status, 429);
  assert.match(last.data.error, /tope diario de voz \(1\.000 caracteres/);
  const after = db.prepare("SELECT SUM(chars) AS n FROM voice_usage WHERE kind = 'tts' AND username = 'bea'").get().n;
  assert.ok(after <= 1000);
  // El tope es de cada persona: el administrador sigue pudiendo.
  assert.equal((await root.call('POST', '/api/voice/speak', { text: 'Hola.', mode: 'conversation' })).status, 200);
  // Límites de los ajustes.
  assert.equal((await root.call('PUT', '/api/voice', { conv_max_chars: 5000 })).status, 400);
  assert.equal((await root.call('PUT', '/api/voice', { tts_speed: 2 })).status, 400);
  assert.equal((await root.call('PUT', '/api/voice', { daily_chars: 10 })).status, 400);
  assert.equal((await root.call('PUT', '/api/voice', { conv_silence_ms: 100 })).status, 400);
  // Un modelo sin idioma forzado no recibe language_code (ElevenLabs lo rechazaría).
  await root.call('PUT', '/api/voice', { tts_model: 'eleven_multilingual_v2', daily_chars: 20000 });
  await root.call('POST', '/api/voice/speak', { text: 'Hola.', mode: 'conversation' });
  assert.equal(JSON.parse(calls.at(-1).init.body).language_code, undefined);
  // Apagado el modo conversación, no habla en ese modo.
  await root.call('PUT', '/api/voice', { conversation: false });
  assert.equal((await member.call('POST', '/api/voice/speak', { text: 'Hola.', mode: 'conversation' })).status, 409);
  // El consumo de hoy (solo administradores) dice proveedor y modelo.
  const adm = (await root.call('GET', '/api/voice')).data;
  assert.ok(adm.usage_today.some((u) => u.kind === 'tts' && u.provider === 'elevenlabs'));
  assert.equal((await member.call('GET', '/api/voice')).data.usage_today, undefined);
});

test('ninguna clave aparece en la consola', () => {
  assert.ok(logs.every((l) => !l.includes(GROQ) && !l.includes(ELEVEN)));
});
