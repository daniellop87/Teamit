import { createHash } from 'node:crypto';
import { logEvent } from './events.js';

/**
 * Voz con ElevenLabs: transcribir lo que dices y leer en voz alta las respuestas MUY cortas del IT Manager.
 *   GET  /api/voice                 si está configurada y cómo (cualquier usuario). Nunca devuelve la clave.
 *   PUT  /api/voice                 guarda la clave y los ajustes (administradores)
 *   GET  /api/voice/voices          voces para elegir (administradores; se guardan 10 minutos)
 *   POST /api/voice/transcribe      { audio: base64, mime, duration_ms } → { text }   (cualquier usuario)
 *   POST /api/voice/speak           { text } → { audio: base64, mime }                (cualquier usuario; solo textos cortos)
 *
 * La clave vive cifrada en el vault como credencial de uso INTERNO (tipo service_key, nombre «elevenlabs»): la usa
 * Teamit y nunca llega a un agente. Sin vault, se puede dar con la variable TEAMIT_ELEVENLABS_KEY (solo lectura).
 * Los ajustes (no secretos) van en app_settings, clave «voice».
 */

export const ELEVEN_BASE = 'https://api.elevenlabs.io';
export const SECRET_NAME = 'elevenlabs';
const SETTINGS_KEY = 'voice';
export const HARD_MAX_CHARS = 400;
export const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIO_MS = 60_000;
const MAX_BODY = Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 64 * 1024; // base64 y algo de margen para el JSON
const VOICES_TTL = 10 * 60_000;
const MIMES = new Map([['audio/webm', 'webm'], ['audio/ogg', 'ogg'], ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/mpeg', 'mp3'], ['audio/mp4', 'm4a']]);

export const DEFAULTS = Object.freeze({
  enabled: true, stt: true, tts: false, voice_id: null, voice_name: null, max_chars: 160,
  stt_model: 'scribe_v2', tts_model: 'eleven_flash_v2_5', language: 'es',
});

const parse = (t, d) => { try { return JSON.parse(t); } catch { return d; } };
let voicesCache = null; // { sig, at, voices }
const usage = new Map(); // usuario|tipo → marcas de tiempo del último minuto

export function voiceSettings(db) {
  let row = null;
  try { row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SETTINGS_KEY); } catch { /* sin tabla */ }
  return { ...DEFAULTS, ...(row ? parse(row.value, {}) : {}) };
}

function saveSettings(db, next, actor) {
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by')
    .run(SETTINGS_KEY, JSON.stringify(next), Date.now(), actor);
}

const secretRow = (vault) => (vault ? vault.list().find((s) => s.name === SECRET_NAME && s.type === 'service_key') ?? null : null);

/** De dónde sale la clave: 'vault', 'env' o null. */
function keySource(vault, env) {
  const row = secretRow(vault);
  if (row && row.enabled !== false) return 'vault';
  if (env.TEAMIT_ELEVENLABS_KEY) return 'env';
  return null;
}

function readKey(vault, env, purpose, actor) {
  const row = secretRow(vault);
  if (row && row.enabled !== false) {
    const { fields } = vault.internal(SECRET_NAME, { purpose, actor });
    return fields.key;
  }
  if (env.TEAMIT_ELEVENLABS_KEY) return env.TEAMIT_ELEVENLABS_KEY;
  return null;
}

function view(db, vault, env, user) {
  const s = voiceSettings(db);
  const source = keySource(vault, env);
  const configured = !!source;
  const maxChars = Math.min(HARD_MAX_CHARS, Math.max(20, Number(s.max_chars) || DEFAULTS.max_chars));
  return {
    configured,
    key_source: source,
    can_store_key: !!vault,
    enabled: !!s.enabled,
    stt: !!s.stt,
    tts: !!s.tts,
    voice_id: s.voice_id,
    voice_name: s.voice_name,
    max_chars: maxChars,
    hard_max_chars: HARD_MAX_CHARS,
    stt_model: s.stt_model,
    tts_model: s.tts_model,
    // Lo que de verdad se usa ahora.
    stt_on: configured && !!s.enabled && !!s.stt,
    tts_on: configured && !!s.enabled && !!s.tts && !!s.voice_id,
    limits: { max_audio_ms: MAX_AUDIO_MS, max_audio_bytes: MAX_AUDIO_BYTES },
    admin: user.role === 'admin',
  };
}

/** Lee el cuerpo JSON con un tope propio (el audio no cabe en el tope general de 1 MB). */
async function readBig(req, h, max) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > max) throw new h.HttpError(413, 'El audio es demasiado grande (máximo 5 MB o 60 segundos)');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new h.HttpError(413, 'El audio es demasiado grande (máximo 5 MB o 60 segundos)');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new h.HttpError(400, 'JSON no válido'); }
}

function rateLimit(h, user, kind, max) {
  const k = `${user.id}|${kind}`;
  const now = Date.now();
  const list = (usage.get(k) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= max) throw new h.HttpError(429, 'Demasiadas peticiones de voz seguidas: espera un minuto');
  list.push(now);
  usage.set(k, list);
}

/** Traduce una respuesta de error de ElevenLabs a un mensaje claro en castellano. */
async function elevenError(res, h) {
  let detail = null;
  try { const j = await res.json(); detail = j?.detail ?? j; } catch { /* sin cuerpo */ }
  const code = typeof detail === 'object' && detail ? String(detail.status ?? detail.code ?? '') : '';
  const msg = typeof detail === 'string' ? detail : typeof detail?.message === 'string' ? detail.message : Array.isArray(detail) ? detail.map((d) => d?.msg).filter(Boolean).join('; ') : '';
  if (code === 'quota_exceeded' || /quota/i.test(msg) || res.status === 402) return new h.HttpError(402, 'Se ha agotado la cuota de ElevenLabs de este mes: amplía el plan o espera a que se renueve.');
  if (res.status === 401 || res.status === 403) {
    if (code === 'missing_permissions' || /permission/i.test(msg)) return new h.HttpError(409, 'La clave de ElevenLabs no tiene permiso para esto: en ElevenLabs, dale acceso a «Speech to Text», «Text to Speech» y «Voices».');
    return new h.HttpError(409, 'ElevenLabs no acepta la clave: revisa que esté bien copiada y que siga activa (Entorno > Voz).');
  }
  if (res.status === 429) return new h.HttpError(429, 'ElevenLabs está saturado o has superado las peticiones simultáneas de tu plan: prueba en unos segundos.');
  if (res.status === 400 || res.status === 422) return new h.HttpError(422, `ElevenLabs no ha aceptado la petición${msg ? ': ' + msg.slice(0, 200) : ''}.`);
  return new h.HttpError(502, `ElevenLabs ha fallado (${res.status}). Prueba otra vez en un momento.`);
}

async function call(fetchImpl, h, url, init, timeoutMs) {
  try {
    return await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new h.HttpError(504, 'ElevenLabs tarda demasiado en responder: prueba otra vez.');
    throw new h.HttpError(502, 'No se ha podido conectar con ElevenLabs: revisa la conexión a internet de este equipo.');
  }
}

/** Texto en limpio para decirlo: sin marcas de markdown ni espacios de más. */
export function speakable(text) {
  return String(text ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/\[(.+?)\]\(.+?\)/g, '$1').replace(/\*\*|__|`|^#+\s*/gm, '').replace(/\s+/g, ' ').trim();
}

// Voces en español de España: acento o idioma que lo dice (ElevenLabs lo marca como «peninsular», «castilian», «es-ES»…).
const SPAIN = /peninsular|castil|castellan|espa[nñ]a|spain|\bes[-_]es\b|iberian|madrid/i;
const SPANISH = /^es(\b|[-_])|spanish|espa[nñ]ol|castellano/i;
/** Cómo suena una voz: si es en español y si es de España, mirando etiquetas, idioma, acento y los idiomas verificados. */
export function voiceLang(v) {
  const labels = v && typeof v.labels === 'object' && v.labels ? v.labels : {};
  const verified = Array.isArray(v?.verified_languages) ? v.verified_languages : [];
  const bits = [labels.accent, labels.language, labels.locale, v?.accent, v?.language, v?.locale, ...verified.flatMap((l) => [l?.language, l?.accent, l?.locale])]
    .filter((x) => typeof x === 'string' && x);
  const spain = bits.some((x) => SPAIN.test(x));
  return { spain, spanish: spain || bits.some((x) => SPANISH.test(x)) };
}
const cleanVoiceId = (x) => (typeof x === 'string' && /^[A-Za-z0-9]{8,64}$/.test(x) ? x : null);
const httpsOrNull = (u) => (typeof u === 'string' && u.startsWith('https://') ? u : null);
const short = (x, n) => (typeof x === 'string' ? x.slice(0, n) : null);

export async function voiceApi({ db, vault, req, res, url, user, parts, env = process.env, fetch: fetchImpl = globalThis.fetch, h }) {
  const [resource, sub, sub2] = parts;
  if (resource !== 'voice') return false;
  const actor = `user:${user.username}`;
  const isAdmin = user.role === 'admin';
  const log = (kind, detail) => logEvent(db, { actor, type: 'voice_used', entity_type: 'voice', entity_id: kind, detail });

  if (!sub && req.method === 'GET') { h.send(res, 200, view(db, vault, env, user)); return true; }

  if (!sub && req.method === 'PUT') {
    if (!isAdmin) throw new h.HttpError(403, 'Solo los administradores configuran la voz');
    const b = await h.readJson(req);
    const cur = voiceSettings(db);
    const next = { ...cur };
    for (const k of ['enabled', 'stt', 'tts']) if (k in b) next[k] = !!b[k];
    if ('max_chars' in b) {
      const n = Number(b.max_chars);
      if (!Number.isInteger(n) || n < 20 || n > HARD_MAX_CHARS) throw new h.HttpError(400, `El máximo de caracteres para leer en voz alta debe estar entre 20 y ${HARD_MAX_CHARS}`);
      next.max_chars = n;
    }
    if ('voice_id' in b) {
      if (b.voice_id === null || b.voice_id === '') { next.voice_id = null; next.voice_name = null; } else {
        if (typeof b.voice_id !== 'string' || !/^[A-Za-z0-9]{8,64}$/.test(b.voice_id)) throw new h.HttpError(400, 'voice_id no es válido');
        next.voice_id = b.voice_id;
        next.voice_name = typeof b.voice_name === 'string' && b.voice_name.trim() ? b.voice_name.slice(0, 80) : null;
        if (!next.voice_name && b.voice_id !== cur.voice_id) {
          // Un ID pegado a mano: se comprueba que la cuenta puede usar esa voz y se trae su nombre.
          const key = readKey(vault, env, 'voz-voces', actor);
          if (key) {
            const r = await call(fetchImpl, h, `${ELEVEN_BASE}/v1/voices/${b.voice_id}`, { headers: { 'xi-api-key': key, accept: 'application/json' } }, 15_000);
            if (r.status === 404 || r.status === 400) throw new h.HttpError(400, 'Esa voz no está en tu cuenta de ElevenLabs. Si es de la biblioteca, búscala aquí en «Voces de España» y pulsa «Usar», o añádela en ElevenLabs a «Mis voces».');
            if (!r.ok) throw await elevenError(r, h);
            const j = await r.json().catch(() => ({}));
            next.voice_name = short(j.name, 80);
          }
        }
      }
    }
    for (const [k, re] of [['stt_model', /^[a-z0-9_]{3,40}$/], ['tts_model', /^[a-z0-9_]{3,40}$/]]) {
      if (k in b) { if (typeof b[k] !== 'string' || !re.test(b[k])) throw new h.HttpError(400, `${k} no es válido`); next[k] = b[k]; }
    }
    let keyChange = null;
    if ('key' in b) {
      const key = b.key === null ? '' : String(b.key).trim();
      if (key && !/^[A-Za-z0-9_-]{20,200}$/.test(key)) throw new h.HttpError(400, 'Eso no parece una clave de ElevenLabs (se copia de ElevenLabs > Developers > API Keys)');
      if (!vault) throw new h.HttpError(409, 'El vault de secretos no está activo en este servidor: no hay dónde guardar la clave cifrada. Usa la variable TEAMIT_ELEVENLABS_KEY.');
      const row = secretRow(vault);
      if (key) {
        if (row) vault.setValue(row.id, { key }, { actor, reason: 'clave de ElevenLabs', replace: true });
        else if (vault.list().some((s) => s.name === SECRET_NAME)) throw new h.HttpError(409, `Ya hay en Credenciales un secreto llamado «${SECRET_NAME}» de otro tipo: cámbiale el nombre y vuelve a guardar la clave.`);
        else vault.create({ name: SECRET_NAME, type: 'service_key', scope: 'global', level: 'read', description: 'Clave de ElevenLabs para la voz de Teamit. Uso interno: nunca llega a un agente.', params: { service: 'elevenlabs' }, fields: { key } }, actor);
        keyChange = 'set';
      } else if (row) { vault.remove(row.id, actor); keyChange = 'removed'; }
      voicesCache = null;
    }
    saveSettings(db, next, actor);
    logEvent(db, { actor, type: 'voice_settings_changed', entity_type: 'voice', detail: { keys: Object.keys(b).filter((k) => k !== 'key'), key: keyChange } });
    h.send(res, 200, view(db, vault, env, user));
    return true;
  }

  if (sub === 'voices' && req.method === 'GET') {
    if (!isAdmin) throw new h.HttpError(403, 'Solo para administradores');
    const key = readKey(vault, env, 'voz-voces', actor);
    if (!key) throw new h.HttpError(409, 'Falta la clave de ElevenLabs: guárdala en Entorno > Voz.');
    const sig = createHash('sha256').update(key).digest('hex').slice(0, 16);
    const fresh = url.searchParams.get('fresh') === '1';
    if (!fresh && voicesCache && voicesCache.sig === sig && Date.now() - voicesCache.at < VOICES_TTL) { h.send(res, 200, { voices: voicesCache.voices, cached: true }); return true; }
    const r = await call(fetchImpl, h, `${ELEVEN_BASE}/v2/voices?page_size=100&sort=name&sort_direction=asc`, { headers: { 'xi-api-key': key, accept: 'application/json' } }, 15_000);
    if (!r.ok) throw await elevenError(r, h);
    const j = await r.json().catch(() => ({}));
    const voices = (Array.isArray(j.voices) ? j.voices : []).filter((v) => v && typeof v.voice_id === 'string').map((v) => ({
      voice_id: v.voice_id, name: String(v.name ?? v.voice_id).slice(0, 80), category: v.category ?? null,
      preview_url: typeof v.preview_url === 'string' && v.preview_url.startsWith('https://') ? v.preview_url : null,
      labels: v.labels && typeof v.labels === 'object' ? Object.fromEntries(Object.entries(v.labels).slice(0, 8).map(([a, c]) => [String(a).slice(0, 30), String(c).slice(0, 40)])) : {},
      ...voiceLang(v),
    }));
    voices.sort((a, b) => (b.spain - a.spain) || (b.spanish - a.spanish));
    voicesCache = { sig, at: Date.now(), voices };
    h.send(res, 200, { voices, cached: false });
    return true;
  }

  // Biblioteca de ElevenLabs: voces en español de España para añadir a la cuenta.
  if (sub === 'library' && !sub2 && req.method === 'GET') {
    if (!isAdmin) throw new h.HttpError(403, 'Solo para administradores');
    const key = readKey(vault, env, 'voz-voces', actor);
    if (!key) throw new h.HttpError(409, 'Falta la clave de ElevenLabs: guárdala en Entorno > Voz.');
    const q = String(url.searchParams.get('q') ?? '').trim().slice(0, 60);
    const qs = new URLSearchParams({ page_size: '100', language: 'es', sort: 'usage_character_count_1y' });
    if (q) qs.set('search', q);
    const r = await call(fetchImpl, h, `${ELEVEN_BASE}/v1/shared-voices?${qs}`, { headers: { 'xi-api-key': key, accept: 'application/json' } }, 15_000);
    if (!r.ok) throw await elevenError(r, h);
    const j = await r.json().catch(() => ({}));
    const voices = (Array.isArray(j.voices) ? j.voices : [])
      .filter((v) => v && cleanVoiceId(v.voice_id) && typeof v.public_owner_id === 'string' && /^[A-Za-z0-9]{8,80}$/.test(v.public_owner_id))
      .map((v) => ({
        voice_id: v.voice_id, public_owner_id: v.public_owner_id, name: String(v.name ?? v.voice_id).slice(0, 80),
        accent: short(v.accent, 40), gender: short(v.gender, 20), age: short(v.age, 20), descriptive: short(v.descriptive, 40), use_case: short(v.use_case, 40),
        description: short(v.description, 200), preview_url: httpsOrNull(v.preview_url), added: !!v.is_added_by_user, ...voiceLang(v),
      }))
      .filter((v) => v.spain)
      .slice(0, 60);
    h.send(res, 200, { voices });
    return true;
  }
  if (sub === 'library' && sub2 === 'add' && req.method === 'POST') {
    if (!isAdmin) throw new h.HttpError(403, 'Solo para administradores');
    const b = await h.readJson(req);
    const voiceId = cleanVoiceId(b.voice_id);
    const owner = typeof b.public_owner_id === 'string' && /^[A-Za-z0-9]{8,80}$/.test(b.public_owner_id) ? b.public_owner_id : null;
    if (!voiceId || !owner) throw new h.HttpError(400, 'Falta la voz de la biblioteca');
    const name = (typeof b.name === 'string' && b.name.trim() ? b.name.trim() : 'Voz de España').slice(0, 60);
    const key = readKey(vault, env, 'voz-voces', actor);
    if (!key) throw new h.HttpError(409, 'Falta la clave de ElevenLabs: guárdala en Entorno > Voz.');
    let id = voiceId;
    if (!b.added) {
      const r = await call(fetchImpl, h, `${ELEVEN_BASE}/v1/voices/add/${owner}/${voiceId}`, { method: 'POST', headers: { 'xi-api-key': key, accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ new_name: name }) }, 15_000);
      if (!r.ok) throw await elevenError(r, h);
      const j = await r.json().catch(() => ({}));
      id = cleanVoiceId(j.voice_id) ?? voiceId;
    }
    voicesCache = null;
    logEvent(db, { actor, type: 'voice_settings_changed', entity_type: 'voice', detail: { keys: ['library_add'] } });
    h.send(res, 200, { voice_id: id, name });
    return true;
  }

  if (sub === 'transcribe' && req.method === 'POST') {
    const s = view(db, vault, env, user);
    if (!s.configured) throw new h.HttpError(409, 'Falta la clave de ElevenLabs: un administrador la guarda en Entorno > Voz.');
    if (!s.stt_on) throw new h.HttpError(409, 'La transcripción con ElevenLabs está apagada (Entorno > Voz).');
    const b = await readBig(req, h, MAX_BODY);
    const mime = String(b.mime ?? '').split(';')[0].trim().toLowerCase();
    const ext = MIMES.get(mime);
    if (!ext) throw new h.HttpError(400, 'Formato de audio no admitido (webm, ogg, wav, mp3 o m4a)');
    if (typeof b.audio !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(b.audio)) throw new h.HttpError(400, 'audio debe ir en base64');
    const dur = Number(b.duration_ms ?? 0);
    if (Number.isFinite(dur) && dur > MAX_AUDIO_MS + 1000) throw new h.HttpError(413, 'El audio dura más de 60 segundos: habla en frases más cortas');
    const audio = Buffer.from(b.audio, 'base64');
    if (audio.length > MAX_AUDIO_BYTES) throw new h.HttpError(413, 'El audio es demasiado grande (máximo 5 MB o 60 segundos)');
    if (audio.length < 800) throw new h.HttpError(400, 'No se ha grabado nada: revisa el micrófono');
    rateLimit(h, user, 'stt', 30);
    const key = readKey(vault, env, 'voz-transcribir', actor);
    const form = new FormData();
    form.append('model_id', s.stt_model || DEFAULTS.stt_model);
    form.append('language_code', 'es');
    form.append('tag_audio_events', 'false');
    form.append('file', new Blob([audio], { type: mime }), `voz.${ext}`);
    const t0 = Date.now();
    try {
      const r = await call(fetchImpl, h, `${ELEVEN_BASE}/v1/speech-to-text`, { method: 'POST', headers: { 'xi-api-key': key, accept: 'application/json' }, body: form }, 25_000);
      if (!r.ok) throw await elevenError(r, h);
      const j = await r.json().catch(() => ({}));
      const text = String(j.text ?? '').replace(/\s+/g, ' ').trim();
      log('transcribe', { ok: true, ms: Date.now() - t0, bytes: audio.length, audio_ms: Number.isFinite(dur) ? Math.round(dur) : null, chars: text.length });
      h.send(res, 200, { text });
    } catch (e) {
      log('transcribe', { ok: false, ms: Date.now() - t0, bytes: audio.length, status: e.status ?? null, error: String(e.message).slice(0, 160) });
      throw e;
    }
    return true;
  }

  if (sub === 'speak' && req.method === 'POST') {
    const s = view(db, vault, env, user);
    if (!s.configured) throw new h.HttpError(409, 'Falta la clave de ElevenLabs: un administrador la guarda en Entorno > Voz.');
    if (!s.tts_on) throw new h.HttpError(409, s.tts && !s.voice_id ? 'Falta elegir la voz de ElevenLabs (Entorno > Voz).' : 'La lectura en voz alta con ElevenLabs está apagada (Entorno > Voz).');
    const b = await h.readJson(req);
    const text = speakable(b.text);
    if (!text) throw new h.HttpError(400, 'No hay nada que leer');
    if (text.length > s.max_chars) throw new h.HttpError(422, `Solo se leen en voz alta las respuestas muy cortas (hasta ${s.max_chars} caracteres); esta tiene ${text.length}.`);
    rateLimit(h, user, 'tts', 30);
    const key = readKey(vault, env, 'voz-leer', actor);
    const t0 = Date.now();
    try {
      const r = await call(fetchImpl, h, `${ELEVEN_BASE}/v1/text-to-speech/${encodeURIComponent(s.voice_id)}?output_format=mp3_44100_64`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify({ text, model_id: s.tts_model || DEFAULTS.tts_model, language_code: 'es' }),
      }, 20_000);
      if (!r.ok) throw await elevenError(r, h);
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length) throw new h.HttpError(502, 'ElevenLabs no ha devuelto audio');
      log('speak', { ok: true, ms: Date.now() - t0, chars: text.length, bytes: buf.length });
      h.send(res, 200, { audio: buf.toString('base64'), mime: 'audio/mpeg', chars: text.length });
    } catch (e) {
      log('speak', { ok: false, ms: Date.now() - t0, chars: text.length, status: e.status ?? null, error: String(e.message).slice(0, 160) });
      throw e;
    }
    return true;
  }
  return false;
}

/** Solo para las pruebas: vacía la caché de voces y los contadores. */
export function resetVoiceState() { voicesCache = null; usage.clear(); }
