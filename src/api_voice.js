import { createHash } from 'node:crypto';
import { logEvent } from './events.js';
import { clipSentences } from './voice_spoken.js';
import { VOICE_HOSTS, isVoiceUrl } from './netsafe.js';

/**
 * Voz de Teamit: transcribir lo que dices (ElevenLabs Scribe o Groq Whisper) y hablar contigo (ElevenLabs).
 *   GET  /api/voice                 si está configurada y cómo (cualquier usuario). Nunca devuelve una clave.
 *   PUT  /api/voice                 guarda las claves y los ajustes (administradores)
 *   GET  /api/voice/voices          voces de ElevenLabs para elegir (administradores; se guardan 10 minutos)
 *   POST /api/voice/transcribe      { audio: base64, mime, duration_ms } → { text, provider, model, fallback }  (cualquier usuario)
 *   POST /api/voice/speak           { text, mode: 'short'|'conversation' } → { audio: base64, mime }          (cualquier usuario)
 *
 * Transcribir: el proveedor elegido (stt_provider) y, si falla (sin clave, 401, 429, 5xx, red) y está permitido
 * (stt_fallback), el otro si tiene clave. La respuesta dice cuál se usó.
 * Hablar: solo ElevenLabs. «short»: respuestas muy cortas (max_chars). «conversation»: el «Modo conversación» del chat, con
 * su propio tope por respuesta (conv_max_chars) y un tope diario de caracteres por persona (daily_chars).
 *
 * Las claves viven cifradas en el vault como credenciales de uso INTERNO (tipo service_key, nombres «elevenlabs» y «groq»):
 * las usa Teamit y nunca llegan a un agente, a una respuesta de la API ni al registro. Sin vault, se pueden dar con las
 * variables TEAMIT_ELEVENLABS_KEY y TEAMIT_GROQ_KEY (solo lectura). Los ajustes (no secretos) van en app_settings, «voice».
 * Lo que se gasta (peticiones, segundos de audio, caracteres) va a voice_usage, por persona, día, proveedor y modelo.
 */

export const ELEVEN_BASE = 'https://api.elevenlabs.io';
export const GROQ_BASE = 'https://api.groq.com';
export const GROQ_STT_URL = `${GROQ_BASE}/openai/v1/audio/transcriptions`;
/** Los únicos destinos de red de la voz (netsafe.js). */
export { VOICE_HOSTS };
export const SECRET_NAME = 'elevenlabs';
export const GROQ_SECRET_NAME = 'groq';
export const PROVIDERS = Object.freeze({
  elevenlabs: { secret: SECRET_NAME, env: 'TEAMIT_ELEVENLABS_KEY', label: 'ElevenLabs', where: 'ElevenLabs > Developers > API Keys' },
  groq: { secret: GROQ_SECRET_NAME, env: 'TEAMIT_GROQ_KEY', label: 'Groq', where: 'console.groq.com > API Keys' },
});
const SETTINGS_KEY = 'voice';
export const HARD_MAX_CHARS = 400;
export const HARD_CONV_MAX_CHARS = 1500;
export const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIO_MS = 60_000;
export const GROQ_MODELS = Object.freeze(['whisper-large-v3-turbo', 'whisper-large-v3']);
export const TTS_MODELS = Object.freeze(['eleven_flash_v2_5', 'eleven_turbo_v2_5', 'eleven_multilingual_v2']);
const MAX_BODY = Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 64 * 1024; // base64 y algo de margen para el JSON
const VOICES_TTL = 10 * 60_000;
const MIMES = new Map([['audio/webm', 'webm'], ['audio/ogg', 'ogg'], ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/mpeg', 'mp3'], ['audio/mp4', 'm4a']]);

export const DEFAULTS = Object.freeze({
  enabled: true, stt: true, tts: false, voice_id: null, voice_name: null, max_chars: 160,
  stt_model: 'scribe_v2', tts_model: 'eleven_flash_v2_5', language: 'es',
  // Transcribir: con quién y si se prueba el otro cuando falla.
  stt_provider: 'elevenlabs', stt_fallback: true, groq_model: 'whisper-large-v3-turbo',
  // Hablar: velocidad de la voz y «Modo conversación».
  tts_speed: 1, conversation: true, conv_max_chars: 600, daily_chars: 20_000, conv_silence_ms: 1200,
});

const parse = (t, d) => { try { return JSON.parse(t); } catch { return d; } };
let voicesCache = null; // { sig, at, voices }
const usage = new Map(); // usuario|tipo → marcas de tiempo del último minuto
const otherOf = (p) => (p === 'groq' ? 'elevenlabs' : 'groq');
const labelOf = (p) => PROVIDERS[p]?.label ?? p;

export function voiceSettings(db) {
  let row = null;
  try { row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SETTINGS_KEY); } catch { /* sin tabla */ }
  return { ...DEFAULTS, ...(row ? parse(row.value, {}) : {}) };
}

function saveSettings(db, next, actor) {
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by')
    .run(SETTINGS_KEY, JSON.stringify(next), Date.now(), actor);
}

const secretRow = (vault, provider = 'elevenlabs') => {
  const name = PROVIDERS[provider].secret;
  return vault ? vault.list().find((s) => s.name === name && s.type === 'service_key') ?? null : null;
};

/** De dónde sale la clave de un proveedor: 'vault', 'env' o null. */
function keySource(vault, env, provider = 'elevenlabs') {
  const row = secretRow(vault, provider);
  if (row && row.enabled !== false) return 'vault';
  if (env[PROVIDERS[provider].env]) return 'env';
  return null;
}

function readKey(vault, env, purpose, actor, provider = 'elevenlabs') {
  const row = secretRow(vault, provider);
  if (row && row.enabled !== false) {
    const { fields } = vault.internal(PROVIDERS[provider].secret, { purpose, actor });
    return fields.key;
  }
  return env[PROVIDERS[provider].env] || null;
}

/* ---------- consumo ---------- */

const dayOf = (ms = Date.now()) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function recordUsage(db, username, kind, provider, model, { chars = 0, audioMs = 0, bytes = 0 } = {}) {
  try {
    db.prepare(`INSERT INTO voice_usage (day, username, kind, provider, model, requests, chars, audio_ms, bytes, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      ON CONFLICT (day, username, kind, provider, model) DO UPDATE SET requests = requests + 1, chars = chars + excluded.chars, audio_ms = audio_ms + excluded.audio_ms, bytes = bytes + excluded.bytes, updated_at = excluded.updated_at`)
      .run(dayOf(), username, kind, provider, model, Math.max(0, Math.round(chars)), Math.max(0, Math.round(audioMs)), Math.max(0, Math.round(bytes)), Date.now());
  } catch { /* el consumo es un extra: nunca rompe la voz */ }
}

/** Caracteres hablados hoy por una persona. */
export function spokenToday(db, username) {
  try { return Number(db.prepare("SELECT COALESCE(SUM(chars), 0) AS n FROM voice_usage WHERE day = ? AND username = ? AND kind = 'tts'").get(dayOf(), username).n) || 0; } catch { return 0; }
}

function usageToday(db) {
  try {
    return db.prepare('SELECT kind, provider, model, SUM(requests) AS requests, SUM(chars) AS chars, SUM(audio_ms) AS audio_ms, COUNT(DISTINCT username) AS people FROM voice_usage WHERE day = ? GROUP BY kind, provider, model ORDER BY kind, provider')
      .all(dayOf()).map((r) => ({ kind: r.kind, provider: r.provider, model: r.model, requests: Number(r.requests), chars: Number(r.chars), audio_ms: Number(r.audio_ms), people: Number(r.people) }));
  } catch { return []; }
}

/* ---------- lo que se enseña ---------- */

const clampInt = (x, lo, hi, d) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };

function view(db, vault, env, user) {
  const s = voiceSettings(db);
  const eleven = keySource(vault, env, 'elevenlabs');
  const groq = keySource(vault, env, 'groq');
  const has = { elevenlabs: !!eleven, groq: !!groq };
  const provider = s.stt_provider === 'groq' ? 'groq' : 'elevenlabs';
  // El orden en que se intenta transcribir: el elegido y, si se permite, el otro. Solo los que tienen clave.
  const chain = [provider, ...(s.stt_fallback ? [otherOf(provider)] : [])].filter((p) => has[p]);
  const maxChars = Math.min(HARD_MAX_CHARS, Math.max(20, Number(s.max_chars) || DEFAULTS.max_chars));
  const convMax = clampInt(s.conv_max_chars, 100, HARD_CONV_MAX_CHARS, DEFAULTS.conv_max_chars);
  const daily = clampInt(s.daily_chars, 1000, 1_000_000, DEFAULTS.daily_chars);
  const sttOn = !!s.enabled && !!s.stt && chain.length > 0;
  const voiceReady = !!eleven && !!s.enabled && !!s.voice_id;
  return {
    configured: !!eleven, // ElevenLabs (lo que ya había: las pantallas antiguas lo miran)
    key_source: eleven,
    groq: { configured: !!groq, key_source: groq },
    can_store_key: !!vault,
    enabled: !!s.enabled,
    stt: !!s.stt,
    tts: !!s.tts,
    voice_id: s.voice_id,
    voice_name: s.voice_name,
    max_chars: maxChars,
    hard_max_chars: HARD_MAX_CHARS,
    stt_provider: provider,
    stt_provider_label: labelOf(provider),
    stt_fallback: !!s.stt_fallback,
    stt_chain: chain,
    stt_model: s.stt_model,
    groq_model: GROQ_MODELS.includes(s.groq_model) ? s.groq_model : DEFAULTS.groq_model,
    groq_models: GROQ_MODELS,
    language: /^[a-z]{2}$/.test(String(s.language)) ? s.language : 'es',
    tts_model: s.tts_model,
    tts_models: TTS_MODELS,
    tts_speed: Math.min(1.2, Math.max(0.7, Number(s.tts_speed) || 1)),
    conversation: !!s.conversation,
    conv_max_chars: convMax,
    hard_conv_max_chars: HARD_CONV_MAX_CHARS,
    daily_chars: daily,
    conv_silence_ms: clampInt(s.conv_silence_ms, 600, 4000, DEFAULTS.conv_silence_ms),
    // Lo que de verdad se usa ahora.
    stt_on: sttOn,
    tts_on: voiceReady && !!s.tts,
    conv_on: sttOn && !!s.conversation,
    conv_speak_on: voiceReady && !!s.conversation,
    spoken_today: spokenToday(db, user.username),
    limits: { max_audio_ms: MAX_AUDIO_MS, max_audio_bytes: MAX_AUDIO_BYTES },
    admin: user.role === 'admin',
    ...(user.role === 'admin' ? { usage_today: usageToday(db) } : {}),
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

/** Un error del proveedor con el estado que devolvió (para decidir si se prueba el otro). */
const upstreamError = (h, status, message, upstream) => Object.assign(new h.HttpError(status, message), { upstream });
const scrub = (text, key) => (key && typeof text === 'string' ? text.split(key).join('***') : text);

/** Traduce una respuesta de error de ElevenLabs a un mensaje claro en castellano. */
async function elevenError(res, h, key = null) {
  let detail = null;
  try { const j = await res.json(); detail = j?.detail ?? j; } catch { /* sin cuerpo */ }
  const code = typeof detail === 'object' && detail ? String(detail.status ?? detail.code ?? '') : '';
  const msg = scrub(typeof detail === 'string' ? detail : typeof detail?.message === 'string' ? detail.message : Array.isArray(detail) ? detail.map((d) => d?.msg).filter(Boolean).join('; ') : '', key);
  const s = res.status;
  if (code === 'quota_exceeded' || /quota/i.test(msg) || s === 402) return upstreamError(h, 402, 'Se ha agotado la cuota de ElevenLabs de este mes: amplía el plan o espera a que se renueve.', s);
  if (s === 401 || s === 403) {
    if (code === 'missing_permissions' || /permission/i.test(msg)) return upstreamError(h, 409, 'La clave de ElevenLabs no tiene permiso para esto: en ElevenLabs, dale acceso a «Speech to Text», «Text to Speech» y «Voices».', s);
    return upstreamError(h, 409, 'ElevenLabs no acepta la clave: revisa que esté bien copiada y que siga activa (Entorno > Voz).', s);
  }
  if (s === 429) return upstreamError(h, 429, 'ElevenLabs está saturado o has superado las peticiones simultáneas de tu plan: prueba en unos segundos.', s);
  if (s === 400 || s === 422) return upstreamError(h, 422, `ElevenLabs no ha aceptado la petición${msg ? ': ' + msg.slice(0, 200) : ''}.`, s);
  return upstreamError(h, 502, `ElevenLabs ha fallado (${s}). Prueba otra vez en un momento.`, s);
}

/** Lo mismo para Groq: { error: { message, type } } (https://console.groq.com/docs/errors). */
async function groqError(res, h, key = null) {
  let err = null;
  try { const j = await res.json(); err = j?.error ?? j; } catch { /* sin cuerpo */ }
  const msg = scrub(typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : '', key);
  const s = res.status;
  if (s === 401) return upstreamError(h, 409, 'Groq no acepta la clave: revisa que esté bien copiada y que siga activa (Entorno > Voz).', s);
  if (s === 403) return upstreamError(h, 409, 'La clave de Groq no tiene permiso para transcribir audio (o la cuenta está limitada): revísalo en console.groq.com.', s);
  if (s === 413) return upstreamError(h, 413, 'Groq dice que el audio es demasiado grande: habla en frases más cortas.', s);
  if (s === 429) return upstreamError(h, 429, 'Groq ha llegado al límite de peticiones de tu plan: prueba en unos segundos.', s);
  if (s === 400 || s === 422) return upstreamError(h, 422, `Groq no ha aceptado la petición${msg ? ': ' + msg.slice(0, 200) : ''}.`, s);
  return upstreamError(h, 502, `Groq ha fallado (${s}${s === 498 ? ', sin capacidad ahora mismo' : ''}). Prueba otra vez en un momento.`, s);
}

async function call(fetchImpl, h, url, init, timeoutMs, label = 'ElevenLabs') {
  // Solo se habla con los servidores de la voz, por HTTPS.
  if (!isVoiceUrl(url)) throw new h.HttpError(500, 'Destino de voz no permitido');
  try {
    return await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw Object.assign(new h.HttpError(504, `${label} tarda demasiado en responder: prueba otra vez.`), { network: true });
    throw Object.assign(new h.HttpError(502, `No se ha podido conectar con ${label}: revisa la conexión a internet de este equipo.`), { network: true });
  }
}

/** Cuándo merece la pena probar con el otro proveedor: clave rechazada, cuota, saturación (498: Groq sin capacidad), caída o red. No con audio malo. */
export const retryable = (e) => !!e && (e.network === true || [401, 402, 403, 429, 498].includes(e.upstream) || Number(e.upstream) >= 500);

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

/* ---------- transcribir con cada proveedor ---------- */

async function sttEleven({ fetchImpl, h, key, audio, mime, ext, model, language }) {
  const form = new FormData();
  form.append('model_id', model || DEFAULTS.stt_model);
  form.append('language_code', language);
  form.append('tag_audio_events', 'false');
  form.append('file', new Blob([audio], { type: mime }), `voz.${ext}`);
  const r = await call(fetchImpl, h, `${ELEVEN_BASE}/v1/speech-to-text`, { method: 'POST', headers: { 'xi-api-key': key, accept: 'application/json' }, body: form }, 25_000, 'ElevenLabs');
  if (!r.ok) throw await elevenError(r, h, key);
  const j = await r.json().catch(() => ({}));
  return String(j.text ?? '');
}

/** Groq: endpoint compatible con OpenAI. multipart con file, model, language y response_format; Authorization: Bearer. */
async function sttGroq({ fetchImpl, h, key, audio, mime, ext, model, language }) {
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mime }), `voz.${ext}`);
  form.append('model', model || DEFAULTS.groq_model);
  form.append('language', language);
  form.append('response_format', 'json');
  form.append('temperature', '0');
  const r = await call(fetchImpl, h, GROQ_STT_URL, { method: 'POST', headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, body: form }, 25_000, 'Groq');
  if (!r.ok) throw await groqError(r, h, key);
  const j = await r.json().catch(() => ({}));
  return String(j.text ?? '');
}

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
    for (const k of ['enabled', 'stt', 'tts', 'stt_fallback', 'conversation']) if (k in b) next[k] = !!b[k];
    if ('max_chars' in b) {
      const n = Number(b.max_chars);
      if (!Number.isInteger(n) || n < 20 || n > HARD_MAX_CHARS) throw new h.HttpError(400, `El máximo de caracteres para leer en voz alta debe estar entre 20 y ${HARD_MAX_CHARS}`);
      next.max_chars = n;
    }
    const ints = [
      ['conv_max_chars', 100, HARD_CONV_MAX_CHARS, 'El máximo de caracteres por respuesta en «Modo conversación»'],
      ['daily_chars', 1000, 1_000_000, 'El tope diario de caracteres hablados por persona'],
      ['conv_silence_ms', 600, 4000, 'El silencio que cierra tu turno (en milisegundos)'],
    ];
    for (const [k, lo, hi, what] of ints) {
      if (!(k in b)) continue;
      const n = Number(b[k]);
      if (!Number.isInteger(n) || n < lo || n > hi) throw new h.HttpError(400, `${what} debe estar entre ${lo.toLocaleString('es-ES', { useGrouping: 'always' })} y ${hi.toLocaleString('es-ES', { useGrouping: 'always' })}`);
      next[k] = n;
    }
    if ('tts_speed' in b) {
      const n = Number(b.tts_speed);
      if (!Number.isFinite(n) || n < 0.7 || n > 1.2) throw new h.HttpError(400, 'La velocidad de la voz debe estar entre 0,7 y 1,2');
      next.tts_speed = Math.round(n * 100) / 100;
    }
    if ('stt_provider' in b) {
      if (!['elevenlabs', 'groq'].includes(b.stt_provider)) throw new h.HttpError(400, 'Proveedor para transcribir no válido (elevenlabs o groq)');
      next.stt_provider = b.stt_provider;
    }
    if ('groq_model' in b) {
      if (!GROQ_MODELS.includes(b.groq_model)) throw new h.HttpError(400, `Modelo de Groq no válido (${GROQ_MODELS.join(' o ')})`);
      next.groq_model = b.groq_model;
    }
    if ('language' in b) {
      if (typeof b.language !== 'string' || !/^[a-z]{2}$/.test(b.language)) throw new h.HttpError(400, 'El idioma va en dos letras (es, ca, en…)');
      next.language = b.language;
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
            if (!r.ok) throw await elevenError(r, h, key);
            const j = await r.json().catch(() => ({}));
            next.voice_name = short(j.name, 80);
          }
        }
      }
    }
    for (const [k, re] of [['stt_model', /^[a-z0-9_]{3,40}$/], ['tts_model', /^[a-z0-9_]{3,40}$/]]) {
      if (k in b) { if (typeof b[k] !== 'string' || !re.test(b[k])) throw new h.HttpError(400, `${k} no es válido`); next[k] = b[k]; }
    }
    // Claves: «key» es la de ElevenLabs (como siempre) y «groq_key» la de Groq. null o '' la quita.
    const keyChange = {};
    for (const [field, provider] of [['key', 'elevenlabs'], ['groq_key', 'groq']]) {
      if (!(field in b)) continue;
      const P = PROVIDERS[provider];
      const key = b[field] === null ? '' : String(b[field]).trim();
      if (key && !/^[A-Za-z0-9_-]{20,200}$/.test(key)) throw new h.HttpError(400, `Eso no parece una clave de ${P.label} (se copia de ${P.where})`);
      if (!vault) throw new h.HttpError(409, `El vault de secretos no está activo en este servidor: no hay dónde guardar la clave cifrada. Usa la variable ${P.env}.`);
      const row = secretRow(vault, provider);
      if (key) {
        if (row) vault.setValue(row.id, { key }, { actor, reason: `clave de ${P.label}`, replace: true });
        else if (vault.list().some((s) => s.name === P.secret)) throw new h.HttpError(409, `Ya hay en Credenciales un secreto llamado «${P.secret}» de otro tipo: cámbiale el nombre y vuelve a guardar la clave.`);
        else vault.create({ name: P.secret, type: 'service_key', scope: 'global', level: 'read', description: `Clave de ${P.label} para la voz de Teamit. Uso interno: nunca llega a un agente.`, params: { service: provider }, fields: { key } }, actor);
        keyChange[provider] = 'set';
      } else if (row) { vault.remove(row.id, actor); keyChange[provider] = 'removed'; }
      if (provider === 'elevenlabs') voicesCache = null;
    }
    saveSettings(db, next, actor);
    logEvent(db, { actor, type: 'voice_settings_changed', entity_type: 'voice', detail: { keys: Object.keys(b).filter((k) => k !== 'key' && k !== 'groq_key'), key: keyChange.elevenlabs ?? null, groq_key: keyChange.groq ?? null } });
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
    if (!r.ok) throw await elevenError(r, h, key);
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
    if (!r.ok) throw await elevenError(r, h, key);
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
      if (!r.ok) throw await elevenError(r, h, key);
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
    const settings = voiceSettings(db);
    if (!s.stt_chain.length) throw new h.HttpError(409, `Falta la clave de ${labelOf(s.stt_provider)}: un administrador la guarda en Entorno > Voz.`);
    if (!s.stt_on) throw new h.HttpError(409, 'La transcripción de voz está apagada (Entorno > Voz).');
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
    const audioMs = Number.isFinite(dur) ? Math.round(dur) : null;
    const failed = []; // { provider, status }
    for (let i = 0; i < s.stt_chain.length; i++) {
      const provider = s.stt_chain[i];
      const model = provider === 'groq' ? s.groq_model : (settings.stt_model || DEFAULTS.stt_model);
      const t0 = Date.now();
      try {
        const key = readKey(vault, env, 'voz-transcribir', actor, provider);
        if (!key) throw Object.assign(new h.HttpError(409, `Falta la clave de ${labelOf(provider)}.`), { upstream: 401 });
        const raw = await (provider === 'groq' ? sttGroq : sttEleven)({ fetchImpl, h, key, audio, mime, ext, model, language: s.language });
        const text = raw.replace(/\s+/g, ' ').trim();
        const from = failed[0]?.provider ?? null;
        log('transcribe', { ok: true, provider, model, fallback_from: from, ms: Date.now() - t0, bytes: audio.length, audio_ms: audioMs, chars: text.length });
        recordUsage(db, user.username, 'stt', provider, model, { audioMs: audioMs ?? 0, bytes: audio.length });
        h.send(res, 200, {
          text, provider, provider_label: labelOf(provider), model, fallback: i > 0,
          ...(from ? { fallback_from: from, fallback_from_label: labelOf(from), fallback_reason: failed[0].status } : {}),
        });
        return true;
      } catch (e) {
        log('transcribe', { ok: false, provider, model, ms: Date.now() - t0, bytes: audio.length, status: e.status ?? null, upstream: e.upstream ?? null, error: String(e.message).slice(0, 160) });
        if (i < s.stt_chain.length - 1 && retryable(e)) { failed.push({ provider, status: e.upstream ?? e.status ?? null }); continue; }
        if (failed.length) throw Object.assign(new h.HttpError(e.status ?? 502, `${labelOf(failed[0].provider)} ha fallado y ${labelOf(provider)} también: ${e.message}`), { upstream: e.upstream });
        throw e;
      }
    }
    return true;
  }

  if (sub === 'speak' && req.method === 'POST') {
    const s = view(db, vault, env, user);
    const settings = voiceSettings(db);
    const b = await h.readJson(req);
    const conversation = b.mode === 'conversation';
    if (!s.configured) throw new h.HttpError(409, 'Falta la clave de ElevenLabs: un administrador la guarda en Entorno > Voz.');
    if (conversation) {
      if (!s.conv_speak_on) throw new h.HttpError(409, !s.voice_id ? 'Falta elegir la voz de ElevenLabs (Entorno > Voz).' : 'El «Modo conversación» está apagado (Entorno > Voz).');
    } else if (!s.tts_on) throw new h.HttpError(409, s.tts && !s.voice_id ? 'Falta elegir la voz de ElevenLabs (Entorno > Voz).' : 'La lectura en voz alta con ElevenLabs está apagada (Entorno > Voz).');
    let text = speakable(b.text);
    if (!text) throw new h.HttpError(400, 'No hay nada que leer');
    if (conversation) {
      if (text.length > s.conv_max_chars) text = clipSentences(text, s.conv_max_chars);
    } else if (text.length > s.max_chars) throw new h.HttpError(422, `Solo se leen en voz alta las respuestas muy cortas (hasta ${s.max_chars} caracteres); esta tiene ${text.length}.`);
    // Tope diario por persona: lo hablado hoy más esto no puede pasar de daily_chars.
    const used = spokenToday(db, user.username);
    if (used + text.length > s.daily_chars) {
      throw Object.assign(new h.HttpError(429, `Has llegado al tope diario de voz (${s.daily_chars.toLocaleString('es-ES', { useGrouping: 'always' })} caracteres hablados). Sigo por escrito hasta mañana.`), { cap: true });
    }
    rateLimit(h, user, 'tts', conversation ? 60 : 30);
    const key = readKey(vault, env, 'voz-leer', actor);
    const model = settings.tts_model || DEFAULTS.tts_model;
    const body = { text, model_id: model };
    // Forzar el idioma solo lo admiten los modelos v2.5 (con los demás, ElevenLabs da error).
    if (/_v2_5$/.test(model)) body.language_code = s.language;
    if (s.tts_speed !== 1) body.voice_settings = { speed: s.tts_speed };
    const t0 = Date.now();
    try {
      const r = await call(fetchImpl, h, `${ELEVEN_BASE}/v1/text-to-speech/${encodeURIComponent(s.voice_id)}?output_format=mp3_44100_64`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify(body),
      }, 20_000);
      if (!r.ok) throw await elevenError(r, h, key);
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length) throw new h.HttpError(502, 'ElevenLabs no ha devuelto audio');
      log('speak', { ok: true, provider: 'elevenlabs', model, mode: conversation ? 'conversation' : 'short', ms: Date.now() - t0, chars: text.length, bytes: buf.length });
      recordUsage(db, user.username, 'tts', 'elevenlabs', model, { chars: text.length, bytes: buf.length });
      h.send(res, 200, { audio: buf.toString('base64'), mime: 'audio/mpeg', chars: text.length, spoken_today: used + text.length, daily_chars: s.daily_chars });
    } catch (e) {
      log('speak', { ok: false, provider: 'elevenlabs', model, mode: conversation ? 'conversation' : 'short', ms: Date.now() - t0, chars: text.length, status: e.status ?? null, error: String(e.message).slice(0, 160) });
      throw e;
    }
    return true;
  }
  return false;
}

/** Solo para las pruebas: vacía la caché de voces y los contadores. */
export function resetVoiceState() { voicesCache = null; usage.clear(); }
