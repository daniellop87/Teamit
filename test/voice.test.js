// Voz con ElevenLabs: transcribir y leer respuestas cortas. Nunca se llama a ElevenLabs de verdad: fetch está simulado.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createApp } from '../src/server.js';
import { resetVoiceState, voiceLang } from '../src/api_voice.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const PASS = 'contrasena-larga-1';
const KEY = 'sk_' + 'a1b2c3d4'.repeat(6);
const LOCAL = 'prueba-local-0123456789abcdef';
let db, vault, server, base, root, member;
const calls = [];
let reply = null; // (url, init) => respuesta simulada

const jsonRes = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });
const fakeFetch = async (url, init = {}) => {
  calls.push({ url: String(url), init });
  if (reply) return reply(String(url), init);
  if (String(url).includes('/v1/speech-to-text')) return jsonRes(200, { text: '  hola   Teamit  ', language_code: 'es' });
  if (String(url).includes('/v1/text-to-speech/')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([73, 68, 51, 4, 0, 0, 1, 2]).buffer };
  if (String(url).includes('/v2/voices')) return jsonRes(200, { voices: [{ voice_id: 'VozEspanola0001', name: 'Lucía', category: 'premade', preview_url: 'https://example.com/p.mp3', labels: { accent: 'es' } }, { voice_id: 'OtraVoz00000002', name: 'Mario', preview_url: 'http://inseguro/p.mp3' }] });
  return jsonRes(404, {});
};

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const vdb = openDb(':memory:');
  migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {}, fetch: fakeFetch });
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'bea', password: PASS, role: 'member' });
  server = createApp({ db, vault, fetch: fakeFetch, runtime: async () => 'ok', app: { localToken: LOCAL } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); member = await login('bea');
});
after(() => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); });
beforeEach(() => { calls.length = 0; reply = null; resetVoiceState(); });

async function login(u) {
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* no JSON */ }
    return { status: res.status, data, text };
  };
  if (u) await call('POST', '/api/auth/login', { username: u, password: PASS });
  return { call };
}
const audio = (bytes = 4000) => Buffer.alloc(bytes, 7).toString('base64');

test('sin clave: dice qué falta, no llama a ElevenLabs y los miembros no pueden configurarla', async () => {
  const v = await member.call('GET', '/api/voice');
  assert.equal(v.status, 200);
  assert.equal(v.data.configured, false);
  assert.equal(v.data.stt_on, false);
  assert.equal(v.data.admin, false);
  const t = await member.call('POST', '/api/voice/transcribe', { audio: audio(), mime: 'audio/webm' });
  assert.equal(t.status, 409);
  assert.match(t.data.error, /Falta la clave de ElevenLabs/);
  const s = await member.call('POST', '/api/voice/speak', { text: 'Hola' });
  assert.equal(s.status, 409);
  assert.match(s.data.error, /Falta la clave de ElevenLabs/);
  assert.equal(calls.length, 0);
  assert.equal((await member.call('PUT', '/api/voice', { key: KEY })).status, 403);
  assert.equal((await member.call('GET', '/api/voice/voices')).status, 403);
  assert.equal((await (await login(null)).call('GET', '/api/voice')).status, 401);
  assert.equal((await (await login(null)).call('POST', '/api/voice/transcribe', { audio: audio(), mime: 'audio/webm' })).status, 401);
});

test('guardar la clave: cifrada en el vault como uso interno, nunca se devuelve ni llega a un agente', async () => {
  const bad = await root.call('PUT', '/api/voice', { key: 'corta' });
  assert.equal(bad.status, 400);
  const r = await root.call('PUT', '/api/voice', { key: KEY, stt: true, tts: true, max_chars: 120 });
  assert.equal(r.status, 200);
  assert.equal(r.data.configured, true);
  assert.equal(r.data.key_source, 'vault');
  assert.equal(r.data.tts_on, false, 'sin voz elegida no se lee nada');
  assert.ok(!r.text.includes(KEY));
  for (const path of ['/api/voice', '/api/vault/secrets']) assert.ok(!(await root.call('GET', path)).text.includes(KEY), `${path} no enseña la clave`);
  const sec = vault.list().find((s) => s.name === 'elevenlabs');
  assert.equal(sec.type, 'service_key');
  // Ninguna ejecución de un agente la recibe, ni aunque se le conceda.
  const run = await vault.forRun({ projectId: 'general', agentId: 'it-manager', mode: 'act', connectorIds: [], runId: 'r1' });
  assert.ok(!JSON.stringify(run.env ?? {}).includes(KEY));
  assert.ok(!(run.used ?? []).some((u) => String(u.name ?? u).includes('elevenlabs')));
  run.cleanup?.();
  // límites de los ajustes
  assert.equal((await root.call('PUT', '/api/voice', { max_chars: 401 })).status, 400);
  assert.equal((await root.call('PUT', '/api/voice', { max_chars: 5 })).status, 400);
  assert.equal((await root.call('PUT', '/api/voice', { voice_id: 'no válido!' })).status, 400);
  // El registro de cambios no lleva la clave.
  const ev = db.prepare("SELECT detail FROM events WHERE type = 'voice_settings_changed'").all();
  assert.ok(ev.length >= 1);
  assert.ok(ev.every((e) => !e.detail.includes(KEY)));
});

test('voces: lista para elegir, con caché, y solo enlaces https', async () => {
  const a = await root.call('GET', '/api/voice/voices');
  assert.equal(a.status, 200);
  assert.equal(a.data.voices.length, 2);
  assert.equal(a.data.voices[0].preview_url, 'https://example.com/p.mp3');
  assert.equal(a.data.voices[1].preview_url, null);
  assert.equal(calls[0].init.headers['xi-api-key'], KEY);
  assert.match(calls[0].url, /^https:\/\/api\.elevenlabs\.io\/v2\/voices/);
  const b = await root.call('GET', '/api/voice/voices');
  assert.equal(b.data.cached, true);
  assert.equal(calls.length, 1, 'la segunda vez sale de la caché');
  assert.ok(!a.text.includes(KEY));
});

test('transcribir: cualquier usuario, multipart con el modelo y español, y queda en el registro sin el audio', async () => {
  const r = await member.call('POST', '/api/voice/transcribe', { audio: audio(), mime: 'audio/webm;codecs=opus', duration_ms: 2500 });
  assert.equal(r.status, 200);
  assert.equal(r.data.text, 'hola Teamit');
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, 'https://api.elevenlabs.io/v1/speech-to-text');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['xi-api-key'], KEY);
  assert.ok(init.body instanceof FormData);
  assert.equal(init.body.get('model_id'), 'scribe_v2');
  assert.equal(init.body.get('language_code'), 'es');
  const file = init.body.get('file');
  assert.equal(file.size, 4000);
  assert.equal(file.type, 'audio/webm');
  const ev = db.prepare("SELECT * FROM events WHERE type = 'voice_used' AND entity_id = 'transcribe' ORDER BY at DESC").get();
  assert.equal(ev.actor, 'user:bea');
  const d = JSON.parse(ev.detail);
  assert.equal(d.ok, true);
  assert.equal(d.bytes, 4000);
  assert.ok(!ev.detail.includes('hola'), 'el registro no guarda lo que dijiste');
  // Sin el registro genérico duplicado.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type LIKE 'voice.%'").get().n, 0);
});

test('transcribir desde Teamit de escritorio (código local), sin sesión propia', async () => {
  const r = await fetch(base + '/api/voice/transcribe', { method: 'POST', headers: { 'content-type': 'application/json', 'x-teamit-desktop': LOCAL }, body: JSON.stringify({ audio: audio(), mime: 'audio/ogg' }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).text, 'hola Teamit');
  const wrong = await fetch(base + '/api/voice/transcribe', { method: 'POST', headers: { 'content-type': 'application/json', 'x-teamit-desktop': 'otro-codigo-0123456789abcdef' }, body: JSON.stringify({ audio: audio(), mime: 'audio/ogg' }) });
  assert.equal(wrong.status, 401);
});

test('transcribir: topes de tamaño y duración, formato y audio vacío', async () => {
  const big = await member.call('POST', '/api/voice/transcribe', { audio: audio(5 * 1024 * 1024 + 10), mime: 'audio/webm' });
  assert.equal(big.status, 413);
  const long = await member.call('POST', '/api/voice/transcribe', { audio: audio(), mime: 'audio/webm', duration_ms: 90_000 });
  assert.equal(long.status, 413);
  assert.match(long.data.error, /60 segundos/);
  assert.equal((await member.call('POST', '/api/voice/transcribe', { audio: audio(), mime: 'video/mp4' })).status, 400);
  assert.equal((await member.call('POST', '/api/voice/transcribe', { audio: audio(100), mime: 'audio/webm' })).status, 400);
  assert.equal((await member.call('POST', '/api/voice/transcribe', { audio: 'no es base64 ###', mime: 'audio/webm' })).status, 400);
  assert.equal(calls.length, 0);
});

test('errores de ElevenLabs en castellano: clave, cuota, saturación y red', async () => {
  const cases = [
    [() => jsonRes(401, { detail: { status: 'invalid_api_key', message: 'Invalid API key' } }), 409, /no acepta la clave/],
    [() => jsonRes(401, { detail: { status: 'quota_exceeded', message: 'This request exceeds your quota' } }), 402, /cuota/],
    [() => jsonRes(429, { detail: { status: 'too_many_concurrent_requests' } }), 429, /saturado/],
    [() => { throw new TypeError('fetch failed'); }, 502, /conectar con ElevenLabs/],
  ];
  for (const [fn, status, re] of cases) {
    reply = fn;
    const r = await member.call('POST', '/api/voice/transcribe', { audio: audio(), mime: 'audio/webm' });
    assert.equal(r.status, status, re.source);
    assert.match(r.data.error, re);
    assert.ok(!r.text.includes(KEY));
  }
  const fails = db.prepare("SELECT detail FROM events WHERE type = 'voice_used' AND detail LIKE '%\"ok\":false%'").all();
  assert.ok(fails.length >= 4);
});

test('leer en voz alta: solo respuestas cortas, con la voz elegida, y nunca más de 400 caracteres', async () => {
  // Apagado o sin voz: no se lee.
  await root.call('PUT', '/api/voice', { tts: false });
  assert.equal((await member.call('POST', '/api/voice/speak', { text: 'Hola' })).status, 409);
  await root.call('PUT', '/api/voice', { tts: true, voice_id: null });
  const novoice = await member.call('POST', '/api/voice/speak', { text: 'Hola' });
  assert.equal(novoice.status, 409);
  assert.match(novoice.data.error, /elegir la voz/);
  const set = await root.call('PUT', '/api/voice', { tts: true, voice_id: 'VozEspanola0001', voice_name: 'Lucía', max_chars: 60 });
  assert.equal(set.data.tts_on, true);
  assert.equal(set.data.voice_name, 'Lucía');

  const ok = await member.call('POST', '/api/voice/speak', { text: '**Hecho.** Ya está en marcha.' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.mime, 'audio/mpeg');
  assert.ok(Buffer.from(ok.data.audio, 'base64').length > 0);
  const { url, init } = calls.at(-1);
  assert.match(url, /^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\/VozEspanola0001\?output_format=mp3_/);
  const body = JSON.parse(init.body);
  assert.equal(body.text, 'Hecho. Ya está en marcha.');
  assert.equal(body.model_id, 'eleven_flash_v2_5');
  assert.equal(init.headers['xi-api-key'], KEY);

  const n = calls.length;
  const long = await member.call('POST', '/api/voice/speak', { text: 'x'.repeat(61) });
  assert.equal(long.status, 422);
  assert.match(long.data.error, /muy cortas/);
  assert.equal(calls.length, n, 'lo largo ni se envía');
  assert.equal((await member.call('POST', '/api/voice/speak', { text: '   ' })).status, 400);
  // El tope duro: ni el administrador puede subirlo de 400.
  await root.call('PUT', '/api/voice', { max_chars: 400 });
  assert.equal((await member.call('POST', '/api/voice/speak', { text: 'y'.repeat(401) })).status, 422);
  const ev = db.prepare("SELECT detail FROM events WHERE type = 'voice_used' AND entity_id = 'speak' AND detail LIKE '%\"ok\":true%'").get();
  assert.ok(ev && !ev.detail.includes('marcha'), 'el registro no guarda el texto');
});

test('voces de España: se reconocen por acento, idioma o idiomas verificados', () => {
  assert.deepEqual(voiceLang({ labels: { accent: 'peninsular' } }), { spain: true, spanish: true });
  assert.deepEqual(voiceLang({ labels: { accent: 'american' } }), { spain: false, spanish: false });
  assert.deepEqual(voiceLang({ labels: { language: 'es', accent: 'mexican' } }), { spain: false, spanish: true });
  assert.deepEqual(voiceLang({ verified_languages: [{ language: 'es', locale: 'es-ES' }] }), { spain: true, spanish: true });
  assert.deepEqual(voiceLang({ accent: 'castilian spanish' }), { spain: true, spanish: true });
});

test('biblioteca: busca en español, deja solo las de España y añade la elegida a la cuenta', async () => {
  reply = (url) => {
    if (url.includes('/v1/shared-voices')) return jsonRes(200, { voices: [
      { voice_id: 'VozEspana00001', public_owner_id: 'Duenio00000001', name: 'Marina', accent: 'peninsular', language: 'es', preview_url: 'https://example.com/m.mp3' },
      { voice_id: 'VozMexico00001', public_owner_id: 'Duenio00000002', name: 'Lupita', accent: 'mexican', language: 'es' },
    ] });
    if (url.includes('/v1/voices/add/')) return jsonRes(200, { voice_id: 'VozEspana00001' });
    return jsonRes(404, {});
  };
  assert.equal((await member.call('GET', '/api/voice/library')).status, 403);
  const l = await root.call('GET', '/api/voice/library?q=narradora');
  assert.equal(l.status, 200);
  assert.deepEqual(l.data.voices.map((v) => v.name), ['Marina']);
  assert.match(calls[0].url, /\/v1\/shared-voices\?.*language=es/);
  assert.match(calls[0].url, /search=narradora/);
  const a = await root.call('POST', '/api/voice/library/add', { voice_id: 'VozEspana00001', public_owner_id: 'Duenio00000001', name: 'Marina' });
  assert.equal(a.status, 200);
  assert.equal(a.data.voice_id, 'VozEspana00001');
  assert.match(calls.at(-1).url, /\/v1\/voices\/add\/Duenio00000001\/VozEspana00001$/);
  assert.equal(JSON.parse(calls.at(-1).init.body).new_name, 'Marina');
  assert.equal((await root.call('POST', '/api/voice/library/add', { voice_id: '../x', public_owner_id: 'Duenio00000001' })).status, 400);
});

test('ID de voz pegado a mano: se comprueba en la cuenta y se guarda con su nombre', async () => {
  reply = (url) => {
    if (url.endsWith('/v1/voices/IdManual000001')) return jsonRes(200, { voice_id: 'IdManual000001', name: 'Lucía (España)' });
    if (url.includes('/v1/voices/')) return jsonRes(404, { detail: { status: 'voice_not_found' } });
    return jsonRes(404, {});
  };
  const ok = await root.call('PUT', '/api/voice', { voice_id: 'IdManual000001' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.voice_id, 'IdManual000001');
  assert.equal(ok.data.voice_name, 'Lucía (España)');
  const bad = await root.call('PUT', '/api/voice', { voice_id: 'NoEstaEnCuenta01' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /no está en tu cuenta/);
});

test('quitar la clave: deja de estar configurada y la credencial desaparece del vault', async () => {
  const r = await root.call('PUT', '/api/voice', { key: null });
  assert.equal(r.status, 200);
  assert.equal(r.data.configured, false);
  assert.ok(!vault.list().some((s) => s.name === 'elevenlabs'));
});
