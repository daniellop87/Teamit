// Voz de Teamit de escritorio, compartida por la barra flotante (hud.html) y la aplicación (app.html).
//
//   TeamitVoice.config(fresh)        → GET /api/voice (cacheado 30 s): qué proveedores hay (ElevenLabs, Groq) y qué está encendido.
//   TeamitVoice.engine()             → 'teamit' (grabar aquí y que Teamit lo transcriba con ElevenLabs o Groq) o 'windows'
//                                       (dictado de Windows).
//   TeamitVoice.listen({ onLevel })  → { text, provider_label, fallback… } o { error, hint }. Graba con el micrófono elegido y
//                                       se para solo al callarte (≈1,2 s, o lo que diga silenceMs) o a los 30 s.
//                                       TeamitVoice.stop() lo para antes.
//   TeamitVoice.record({ ms, onLevel }) → graba sin transcribir (para «Probar»). Devuelve { blob, mime, ms, heard }.
//   TeamitVoice.mics() / micId() / setMic(id)   micrófonos y el elegido (localStorage: lo comparten todas las ventanas).
//   TeamitVoice.meter(stream, onLevel) → medidor de nivel (0..1) de un micrófono abierto. Devuelve la función para pararlo.
//   TeamitVoice.speakOn() / setSpeakOn(v)       el altavoz: si se leen en voz alta las respuestas.
//   TeamitVoice.speakReply(texto)    → 'spoken' | 'long' | 'off' | 'unavailable'. Solo lee respuestas MUY cortas con ElevenLabs.
//   TeamitVoice.WINDOWS_HINT          qué revisar si el dictado de Windows no te oye.
//   «Modo conversación» (chat con el IT Manager):
//   TeamitVoice.say(texto, { bargeIn }) → 'done' | 'barge' | 'stopped' | 'cap' | 'error'. Dice el texto con ElevenLabs: la
//                                       primera frase sola (empieza a sonar antes) y el resto mientras suena. Si hablas
//                                       encima (bargeIn), se calla y devuelve 'barge'. TeamitVoice.hush() lo para.
//   TeamitVoice.spokenOf(texto, max) → la versión hablada de una respuesta (1 a 3 frases, sin markdown ni tablas) cuando
//                                       el servidor no la trae.
(function () {
  const T = (window.__TAURI__ && window.__TAURI__.core) || window.TeamitWeb || null; // TeamitWeb: en el navegador (web.js)
  const inv = (c, a) => (T ? T.invoke(c, a) : Promise.resolve(null));
  const MIC = 'teamit.voice.mic';
  const SPEAK = 'teamit.voice.speak';
  const WINDOWS_HINT = !window.__TAURI__ && window.TeamitWeb
    ? 'En el navegador, la voz funciona con ElevenLabs o Groq (lo configura tu administrador en Entorno) y desde una dirección segura: https o este mismo equipo.'
    : 'Con el dictado de Windows se usa el micrófono predeterminado de Windows y hace falta tener activado «Reconocimiento de voz en línea». '
    + 'Revisa Configuración de Windows > Privacidad y seguridad > Voz (actívalo) y Sistema > Sonido > Entrada (elige ahí tu micrófono y comprueba que la barra se mueve al hablar). '
    + 'Si tu administrador configura ElevenLabs o Groq, podrás elegir el micrófono dentro de Teamit.';

  async function api(path, { method = 'GET', body } = {}) {
    const r = T ? await T.invoke('api', { method, path, body: body === undefined ? null : body }) : { status: 0, data: {} };
    const j = (r && r.data) || {};
    if (!r || r.status === 0) { const e = new Error(j.error || 'No hay conexión con Teamit. ¿Está abierto?'); e.status = 0; throw e; }
    if (r.status >= 400) { const e = new Error(j.error || 'Teamit respondió ' + r.status); e.status = r.status; throw e; }
    return j;
  }

  /* ---------- configuración ---------- */
  let cfg = null, cfgAt = 0;
  async function config(fresh) {
    if (!fresh && cfg && Date.now() - cfgAt < 30000) return cfg;
    try { cfg = await api('/api/voice'); cfgAt = Date.now(); } catch { cfg = cfg || { configured: false, stt_on: false, tts_on: false }; cfgAt = Date.now() - 20000; }
    return cfg;
  }
  const engineOf = (c) => (c && c.stt_on && navigator.mediaDevices && window.MediaRecorder ? 'teamit' : 'windows');
  /** Con quién se transcribe: «Groq», «ElevenLabs» o «Groq (si falla, ElevenLabs)». */
  const sttLabel = (c) => {
    if (!c || !c.stt_chain || !c.stt_chain.length) return '';
    const L = { elevenlabs: 'ElevenLabs', groq: 'Groq' };
    return L[c.stt_chain[0]] + (c.stt_chain.length > 1 ? ' (si falla, ' + L[c.stt_chain[1]] + ')' : '');
  };
  async function engine(fresh) { return engineOf(await config(fresh)); }

  /* ---------- micrófonos ---------- */
  const micId = () => localStorage.getItem(MIC) || '';
  const setMic = (id) => { if (id) localStorage.setItem(MIC, id); else localStorage.removeItem(MIC); };
  async function mics() {
    if (!navigator.mediaDevices) return [];
    let list = await navigator.mediaDevices.enumerateDevices();
    // Sin permiso todavía, Windows no da los nombres: se pide un momento el micrófono y se vuelve a mirar.
    if (list.some((d) => d.kind === 'audioinput' && !d.label)) {
      try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach((t) => t.stop()); list = await navigator.mediaDevices.enumerateDevices(); } catch { /* sin permiso: sin nombres */ }
    }
    return list.filter((d) => d.kind === 'audioinput').map((d) => ({ id: d.deviceId, label: d.label || 'Micrófono', isDefault: d.deviceId === 'default' }));
  }

  function micError(e) {
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError') return 'Windows no deja a Teamit usar el micrófono. Actívalo en Configuración de Windows > Privacidad y seguridad > Micrófono, con «Permitir que las aplicaciones de escritorio accedan al micrófono».';
    if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'No se encuentra el micrófono. Conéctalo o elige otro en Voz (menú de tu usuario, abajo a la izquierda).';
    if (n === 'NotReadableError') return 'El micrófono está ocupado por otro programa o no responde. Ciérralo o elige otro micrófono.';
    return 'No se ha podido abrir el micrófono' + (e && e.message ? ': ' + e.message : '.');
  }

  async function openMic() {
    const want = micId();
    const constraints = (id) => ({ audio: { ...(id ? { deviceId: { exact: id } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    try { return await navigator.mediaDevices.getUserMedia(constraints(want)); }
    catch (e) {
      // El micrófono elegido ya no está (desenchufado): se usa el predeterminado y se olvida la elección.
      if (want && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) { setMic(''); return navigator.mediaDevices.getUserMedia(constraints('')); }
      throw e;
    }
  }

  /** Medidor de nivel: llama a onLevel(0..1, rms) unas 20 veces por segundo. */
  function meter(stream, onLevel) {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser(); an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    const timer = setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      onLevel(Math.min(1, rms * 6), rms);
    }, 50);
    return () => { clearInterval(timer); try { src.disconnect(); } catch { /* ya */ } ctx.close().catch(() => {}); };
  }

  /* ---------- grabar ---------- */
  let current = null; // grabación en marcha: { stop }
  const recording = () => !!current;
  function stop() { if (current) current.stop(); }
  /** Para la grabación y la tira (no se transcribe): pausar o salir del «Modo conversación». */
  function cancel() { if (current) current.cancel(); }

  /**
   * Graba del micrófono elegido. Sin `ms`, se para al callarte (1,2 s de silencio tras hablar), si no hablas en 8 s, o a los
   * `maxMs` (30 s). Con `ms`, graba ese tiempo exacto (prueba). Devuelve { blob, mime, ms, heard }.
   */
  async function record({ ms = 0, maxMs = 30000, silenceMs = 1200, waitMs = 8000, onLevel } = {}) {
    if (current) throw new Error('Ya estoy escuchando');
    if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error('Esta ventana no puede grabar audio.');
    let stream;
    try { stream = await openMic(); } catch (e) { throw new Error(micError(e)); }
    inv('voice_busy', { on: true }); // la escucha de «Oye Teamit» suelta el micrófono mientras tanto
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 48000 } : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const t0 = Date.now();
    let heard = false, quietSince = 0, floor = 0, samples = 0, discarded = false;
    return await new Promise((resolve, reject) => {
      let stopMeter = () => {}, hardStop = null;
      const finish = () => { if (rec.state !== 'inactive') rec.stop(); };
      current = { stop: finish, cancel: () => { discarded = true; finish(); } };
      rec.onstop = () => {
        stopMeter(); clearTimeout(hardStop);
        stream.getTracks().forEach((t) => t.stop());
        current = null;
        inv('voice_busy', { on: false });
        const type = (rec.mimeType || mime || 'audio/webm').split(';')[0];
        resolve({ blob: new Blob(discarded ? [] : chunks, { type }), mime: type, ms: Date.now() - t0, heard: heard && !discarded, discarded });
      };
      rec.onerror = (e) => { stopMeter(); stream.getTracks().forEach((t) => t.stop()); current = null; inv('voice_busy', { on: false }); reject(new Error('Fallo al grabar: ' + ((e.error && e.error.message) || 'desconocido'))); };
      try {
        stopMeter = meter(stream, (level, rms) => {
          if (onLevel) try { onLevel(level); } catch { /* el dibujo no para la grabación */ }
          const t = Date.now() - t0;
          // Ruido de fondo: los primeros 300 ms. Hablar: claramente por encima del fondo.
          if (t < 300) { floor = (floor * samples + rms) / (samples + 1); samples++; return; }
          const speech = Math.max(0.012, Math.min(floor * 3, 0.05)); // si ya hablabas al empezar, el «fondo» no sube el listón de más
          if (rms > speech) { heard = true; quietSince = 0; }
          else if (heard && rms < speech * 0.7) { quietSince = quietSince || Date.now(); if (!ms && Date.now() - quietSince > silenceMs) finish(); }
          if (!ms && !heard && t > waitMs) finish();
        });
      } catch { /* sin medidor: se para por tiempo o con un segundo clic */ }
      rec.start(250);
      hardStop = setTimeout(finish, ms || maxMs);
    });
  }

  const toBase64 = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error('No se ha podido leer el audio'));
    r.readAsDataURL(blob);
  });

  let lastStt = null; // con quién se transcribió lo último: { provider_label, fallback, fallback_from_label }
  async function transcribe(rec) {
    const audio = await toBase64(rec.blob);
    const r = await api('/api/voice/transcribe', { method: 'POST', body: { audio, mime: rec.mime, duration_ms: rec.ms } });
    lastStt = { provider: r.provider || null, provider_label: r.provider_label || null, model: r.model || null, fallback: !!r.fallback, fallback_from_label: r.fallback_from_label || null };
    return String(r.text || '').trim();
  }

  /** Escucha una frase con el motor que toque. `onState('recording'|'transcribing')`. */
  async function listen({ onLevel, onState, silenceMs, waitMs } = {}) {
    const eng = await engine();
    if (eng === 'windows') {
      if (onState) onState('recording');
      let r = {};
      try { r = (await inv('voice_listen')) || {}; } catch (e) { r = { error: String(e) }; }
      if (r.text) return { text: r.text, engine: eng };
      const miss = !r.error || /oído|micrófono|Reconocimiento de voz/i.test(r.error);
      return { error: r.error || 'No te he oído.', hint: miss ? WINDOWS_HINT : null, engine: eng };
    }
    try {
      if (onState) onState('recording');
      const rec = await record({ onLevel, ...(silenceMs ? { silenceMs } : {}), ...(waitMs ? { waitMs } : {}) });
      if (rec.discarded) return { error: 'Cancelado', cancelled: true, engine: eng };
      if (!rec.heard || rec.blob.size < 800) return { error: 'No te he oído. Comprueba en Voz (menú de tu usuario) que el micrófono elegido es el bueno y que la barra se mueve al hablar.', silent: true, engine: eng };
      if (onState) onState('transcribing');
      const text = await transcribe(rec);
      return text ? { text, engine: eng, ...(lastStt || {}) } : { error: 'No he entendido nada. Prueba otra vez, un poco más cerca del micrófono.', engine: eng };
    } catch (e) { return { error: e.message, engine: eng }; }
  }

  /* ---------- leer en voz alta ---------- */
  const speakOn = () => localStorage.getItem(SPEAK) !== '0';
  const setSpeakOn = (v) => { localStorage.setItem(SPEAK, v ? '1' : '0'); if (!v) silence(); };
  let audioEl = null;
  function silence() { if (audioEl) { try { audioEl.pause(); } catch { /* ya */ } audioEl = null; } }
  const speaking = () => !!(audioEl && !audioEl.paused && !audioEl.ended);
  function plain(text) {
    return String(text || '').replace(/```[\s\S]*?```/g, ' ').split('\n').filter((l) => !/^\s*\|/.test(l)).join(' ')
      .replace(/\[(.+?)\]\(.+?\)/g, '$1').replace(/\*\*|__|`|#+\s/g, '').replace(/\s+/g, ' ').trim();
  }
  /**
   * Lee con ElevenLabs una respuesta SOLO si es muy corta (lo que diga el administrador, 160 caracteres por defecto).
   * 'unavailable': ElevenLabs no lee en esta instalación (quien llama puede usar las voces de Windows);
   * 'long': no se lee porque es larga; 'off': el altavoz está apagado; 'spoken': se está leyendo; 'error': falló.
   */
  async function speakReply(text) {
    const c = await config();
    if (!c.tts_on) return 'unavailable';
    if (!speakOn()) return 'off';
    const t = plain(text);
    if (!t || t.length > c.max_chars) return 'long';
    try {
      const r = await api('/api/voice/speak', { method: 'POST', body: { text: t } });
      silence();
      audioEl = new Audio('data:' + (r.mime || 'audio/mpeg') + ';base64,' + r.audio);
      await audioEl.play();
      return 'spoken';
    } catch { return 'error'; }
  }

  /* ---------- «Modo conversación» ---------- */
  const ON_SCREEN = 'Te lo dejo en pantalla.';
  const sentencesOf = (t) => (String(t || '').match(/[^.!?…]+(?:[.!?…]+|$)/g) || []).map((x) => x.trim()).filter(Boolean);
  /** Versión hablada de una respuesta, si el servidor no la trae: 1 a 3 frases sin markdown ni tablas, y «Te lo dejo en pantalla» si hay más. */
  function spokenOf(text, max = 600) {
    const raw = String(text || '');
    const lines = raw.replace(/```[\s\S]*?(```|$)/g, '\n').split('\n')
      .filter((l) => !/^\s*\|/.test(l) && !/^\s{0,3}#{1,6}\s/.test(l) && !/^\s*(-{3,}|\*{3,})\s*$/.test(l))
      .map((l) => l.replace(/^\s*(?:[-*+•]|\d{1,2}[.)])\s+/, '').trim()).filter(Boolean)
      .map((l) => (/[.!?…:;]$/.test(l) ? l : l + '.'));
    const t = lines.join(' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\bhttps?:\/\/\S+/g, '').replace(/#\/[\w/%-]+/g, '')
      .replace(/\*\*|__|~~|`/g, '').replace(/\s+([.,;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
    const all = sentencesOf(t);
    const out = [];
    let len = 0;
    for (const x of all) { if (out.length >= 3 || len + x.length + 1 > max - ON_SCREEN.length - 1) break; out.push(x); len += x.length + 1; }
    if (!out.length && all.length) out.push(all[0].slice(0, Math.max(40, max - ON_SCREEN.length - 2)) + '…');
    const rich = /^\s*\|/m.test(raw) || raw.includes('```') || (raw.match(/^\s*(?:[-*+•]|\d{1,2}[.)])\s+/gm) || []).length >= 3;
    return (out.join(' ') + (rich || out.length < all.length ? ' ' + ON_SCREEN : '')).trim();
  }
  // Partes para decir: la primera frase sola (suena enseguida) y el resto, en una o dos peticiones más.
  function partsOf(text) {
    const all = sentencesOf(text);
    if (all.length <= 1) return all;
    const rest = all.slice(1).join(' ');
    return [all[0], rest];
  }
  let sayAudio = null, sayCancel = null, lastSayError = null;
  function hush() { if (sayCancel) sayCancel('stopped'); }
  const saying = () => !!sayCancel;
  /**
   * Escucha mientras Teamit habla: si la persona habla encima (claramente por encima del fondo y un rato, para que no
   * salte con el propio altavoz), llama a onSpeech. Devuelve la función para pararlo y soltar el micrófono.
   */
  async function bargeWatch(onSpeech) {
    if (!navigator.mediaDevices) return () => {};
    const stream = await openMic();
    inv('voice_busy', { on: true });
    const t0 = Date.now();
    let floor = 0, n = 0, loudSince = 0, fired = false;
    const stopLevel = meter(stream, (_l, rms) => {
      const t = Date.now() - t0;
      if (t < 350) { floor = (floor * n + rms) / (n + 1); n++; return; }
      const loud = rms > Math.max(0.035, Math.min(floor * 4, 0.09));
      if (loud) { loudSince = loudSince || Date.now(); if (!fired && Date.now() - loudSince > 280) { fired = true; onSpeech(); } } else loudSince = 0;
    });
    return () => { stopLevel(); stream.getTracks().forEach((tr) => tr.stop()); inv('voice_busy', { on: false }); };
  }
  async function fetchSpeech(text) {
    const r = await api('/api/voice/speak', { method: 'POST', body: { text, mode: 'conversation' } });
    return 'data:' + (r.mime || 'audio/mpeg') + ';base64,' + r.audio;
  }
  /** Dice un texto en el «Modo conversación». Ver arriba los resultados posibles. */
  async function say(text, { bargeIn = true, onSpeaking } = {}) {
    hush(); silence();
    const parts = partsOf(text);
    if (!parts.length) return 'done';
    let result = 'done', cancelled = false, stopWatch = null;
    const done = new Promise((resolve) => {
      sayCancel = (why) => { if (cancelled) return; cancelled = true; result = why; if (sayAudio) { try { sayAudio.pause(); } catch { /* ya */ } } resolve(); };
    });
    try {
      let next = fetchSpeech(parts[0]);
      next.catch(() => {});
      if (bargeIn) stopWatch = await bargeWatch(() => sayCancel && sayCancel('barge')).catch(() => null);
      for (let i = 0; i < parts.length && !cancelled; i++) {
        const url = await Promise.race([next, done.then(() => null)]);
        if (cancelled || !url) break;
        next = i + 1 < parts.length ? fetchSpeech(parts[i + 1]) : null;
        if (next) next.catch(() => {});
        sayAudio = new Audio(url);
        if (i === 0 && onSpeaking) try { onSpeaking(); } catch { /* el dibujo no para la voz */ }
        await Promise.race([new Promise((resolve, reject) => {
          sayAudio.onended = resolve;
          sayAudio.onerror = () => reject(new Error('No se ha podido reproducir la voz'));
          sayAudio.play().catch(reject);
        }), done]);
      }
    } catch (e) {
      if (!cancelled) { lastSayError = e.message; result = e.status === 429 && /tope diario/i.test(e.message) ? 'cap' : 'error'; }
    } finally {
      if (stopWatch) stopWatch();
      sayAudio = null; sayCancel = null;
    }
    return result;
  }

  window.TeamitVoice = { config, engine, engineOf, sttLabel, listen, record, transcribe, stop, cancel, recording, mics, micId, setMic, meter, openMic, micError, speakOn, setSpeakOn, speakReply, silence, speaking, plain, WINDOWS_HINT,
    say, hush, saying, spokenOf, lastSayError: () => lastSayError, lastConfig: () => cfg };
})();
