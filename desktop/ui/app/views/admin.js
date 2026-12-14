// Administración: usuarios y entorno (cómo funciona esta instalación). Pantallas solo para administradores.
// Las credenciales (el almacén cifrado) tienen su propia pantalla: credenciales.js.
(function () {
  /* ================================================================ usuarios */
  TM.view('usuarios', {
    title: 'Usuarios', icon: 'users', group: 'Administración', order: 40, admin: true,
    async render(root, _param, ctx) {
      const { h, ui, api, state } = TM;
      const users = await api('users');
      const meId = state.me && state.me.id;

      const patchUser = async (u, body, msg) => {
        await api('users/' + u.id, { method: 'PATCH', body });
        TM.toast(msg, { kind: 'ok' });
        TM.refresh();
      };
      async function newUser() {
        const v = await TM.form({ title: 'Nuevo usuario', ok: 'Crear usuario', fields: [
          { name: 'username', label: 'Usuario', required: true, placeholder: 'Por ejemplo: ana.garcia', hint: 'Entre 3 y 40 letras, números, punto, guion o guion bajo.' },
          { name: 'password', label: 'Contraseña', type: 'password', required: true, hint: 'Como mínimo 12 caracteres. Pásasela por un canal seguro.' },
          { name: 'role', label: 'Qué puede hacer', type: 'select', value: 'member', options: [['member', 'Miembro: trabaja con las tareas de sus proyectos'], ['admin', 'Administrador: lo ve y lo configura todo']] },
        ], submit: async (o) => { await api('users', { method: 'POST', body: o }); return o; } });
        if (!v) return;
        TM.toast('Usuario ' + v.username + ' creado' + (v.role === 'member' ? '. Dale acceso a sus proyectos en Proyecto.' : ''), { kind: 'ok' });
        TM.refresh();
      }
      async function resetPw(u) {
        const v = await TM.form({ title: 'Nueva contraseña', sub: 'Para ' + u.username + '. Se cerrarán sus sesiones abiertas.', ok: 'Cambiar', fields: [
          { name: 'password', label: 'Contraseña nueva', type: 'password', required: true, hint: 'Como mínimo 12 caracteres.' },
          { name: 'repeat', label: 'Repítela', type: 'password', required: true },
        ], submit: async (o) => {
          if (o.password !== o.repeat) throw new Error('Las dos contraseñas no coinciden');
          await api('users/' + u.id, { method: 'PATCH', body: { password: o.password } });
          return true;
        } });
        if (v) TM.toast('Contraseña de ' + u.username + ' cambiada', { kind: 'ok' });
      }
      async function setRole(u, role, sel) {
        if (u.id === meId && role !== 'admin' && !(await TM.confirm('Dejarás de ser administrador y no podrás volver a esta pantalla. ¿Seguro?', { ok: 'Sí, quitármelo', danger: true }))) { sel.value = u.role; return; }
        try { await patchUser(u, { role }, u.username + ': ' + (role === 'admin' ? 'administrador' : 'miembro')); } catch (e) { sel.value = u.role; TM.toast(e.message, { kind: 'bad' }); }
      }
      async function delUser(u) {
        if (!(await TM.confirm('Se borra la cuenta de ' + u.username + ' y su acceso a los proyectos. No se puede deshacer.', { title: '¿Borrar a ' + u.username + '?', ok: 'Borrar', danger: true }))) return;
        try { await api('users/' + u.id, { method: 'DELETE' }); TM.toast('Usuario borrado', { kind: 'ok' }); TM.refresh(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      }

      const admins = users.filter((u) => u.role === 'admin' && !u.disabled).length;
      const table = ui.table([
        { label: 'Usuario', render: (u) => h('div', { class: 'row' }, ui.avatar({ id: u.id, name: u.username }), h('div', null,
          h('div', { style: 'font-weight:600' }, u.username, u.id === meId ? h('span', { class: 'muted small', style: 'font-weight:400' }, ' · tú') : null),
          h('div', { class: 'muted small' }, 'Alta ' + (TM.date(u.created_at) || '—')))) },
        { label: 'Papel', width: '230px', render: (u) => { const s = ui.select([['member', 'Miembro'], ['admin', 'Administrador']], u.role); s.onchange = () => setRole(u, s.value, s); return s; } },
        { label: 'Activo', width: '80px', render: (u) => ui.toggle(!u.disabled, async (on) => {
          if (!on && u.id === meId) throw new Error('No puedes desactivar tu propia cuenta');
          await api('users/' + u.id, { method: 'PATCH', body: { disabled: !on } });
          TM.toast(u.username + (on ? ' puede entrar' : ' ya no puede entrar'), { kind: 'ok' });
        }, { title: u.disabled ? 'Desactivado: no puede entrar' : 'Activo' }) },
        { label: 'Última entrada', width: '150px', render: (u) => h('span', { class: 'muted' }, u.last_login_at ? TM.ago(u.last_login_at) : 'Nunca') },
        { label: '', width: '50px', render: (u) => ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, [
          { label: 'Nueva contraseña', icon: 'lock', run: () => resetPw(u) },
          '-',
          { label: 'Borrar usuario', icon: 'trash', danger: true, run: () => delUser(u) },
        ]) }) },
      ], users);

      root.replaceChildren(
        ui.head('Usuarios', 'Quién puede entrar. Los miembros solo ven los proyectos a los que les das acceso; los administradores lo ven y lo configuran todo.',
          ui.btn('Nuevo usuario', { primary: true, icon: 'plus', onclick: newUser })),
        h('div', { class: 'adm' },
          h('div', { class: 'grid g3' },
            ui.stat('Usuarios', String(users.length)),
            ui.stat('Administradores', String(admins), admins === 1 ? 'Debe quedar al menos uno activo' : null),
            ui.stat('Desactivados', String(users.filter((u) => u.disabled).length))),
          ui.card({ class: 'adm-table', body: table }),
          ui.notice('El acceso a cada proyecto, y quién es su responsable, se da en Proyecto → Quién entra.', '', { icon: 'flag', action: ui.btn('Ir a Proyecto', { small: true, ghost: true, onclick: () => TM.go('proyecto', 'ajustes') }) })),
      );
      ctx.onChange(() => { if (!document.querySelector('.modal-wrap')) TM.refresh(); });
    },
  });

  // Credenciales: pantalla propia en credenciales.js.

  /* ================================================================ entorno */
  const MODEL_CHOICES = [
    ['auto', 'Automático: el más ligero que resuelve bien cada tarea'],
    ['haiku', 'Haiku: el más rápido y el que menos consume'],
    ['sonnet', 'Sonnet: equilibrado, para el día a día'],
    ['opus', 'Opus: máxima calidad, consume más'],
    ['other', 'Otro modelo (escribe su identificador)'],
  ];
  /** Cuándo se renueva una ventana del plan: «hoy, 16:10», «mañana, 09:00», «domingo, 19:00». */
  function renewText(ts) {
    const d = new Date(ts), now = new Date();
    const hm = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
    if (days <= 0) return 'hoy, ' + hm;
    if (days === 1) return 'mañana, ' + hm;
    if (days < 7) return d.toLocaleDateString('es-ES', { weekday: 'long' }) + ', ' + hm;
    return d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) + ', ' + hm;
  }
  const cap = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
  /** Uso del plan de Claude (suscripción): una barra por ventana, con cuándo se renueva. */
  function planUsage(b) {
    const { h, ui } = TM;
    const box = h('div', { class: 'col adm-plan' });
    if (b.hold) box.append(ui.notice(cap(b.hold.message) + '. Hasta entonces el equipo espera.', 'warn', { icon: 'clock' }));
    const u = b.usage;
    if (!u || !u.windows || !u.windows.length) { box.append(h('div', { class: 'muted small' }, 'El uso del plan se sabrá en cuanto un agente haga su primera llamada.')); return box; }
    for (const w of u.windows) {
      const pct = w.utilization == null ? null : Math.round(w.utilization * 100);
      box.append(h('div', { class: 'adm-plan-w' },
        h('div', { class: 'row' }, h('span', { class: 'grow' }, cap(w.name)), h('b', null, pct == null ? (w.status === 'rejected' ? 'Agotada' : 'Disponible') : pct + ' % usado')),
        pct == null ? null : ui.bar(pct / 100, pct > 90 ? 'var(--bad)' : pct > 70 ? 'var(--warn)' : 'var(--ok)'),
        w.resets_at ? h('div', { class: 'muted small' }, 'Se renueva ' + renewText(w.resets_at)) : null));
    }
    box.append(h('div', { class: 'muted small' }, 'Según Claude Code, ' + TM.datetime(u.at) + (u.overage ? ' · usando uso adicional' : '') + '.'));
    return box;
  }

  /** Espera a que Teamit se reinicie: primero tiene que caer el servidor antiguo y luego volver. */
  async function waitRestart() {
    const { h } = TM;
    const msg = h('p', null, 'Reiniciando Teamit para aplicar los cambios…');
    const overlay = h('div', { class: 'adm-restart' }, h('div', { class: 'adm-restart-box' }, h('span', { class: 'spinner' }), h('b', null, 'Un momento'), msg));
    document.body.append(overlay);
    const up = async () => { try { await TM.api('health'); return true; } catch { return false; } };
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 24 && await up(); i++) await pause(500);
    for (let i = 0; i < 120; i++) { if (await up()) { location.reload(); return; } await pause(1000); }
    msg.textContent = 'Teamit no ha vuelto a arrancar. Ábrelo de nuevo desde su icono y, si sigue sin funcionar, mira el registro (icono junto al reloj → Ver el registro).';
    overlay.querySelector('.spinner').remove();
    overlay.querySelector('.adm-restart-box').append(TM.ui.btn('Cerrar', { onclick: () => overlay.remove() }));
  }

  // La comprobación de Claude Code se recuerda mientras la aplicación esté abierta.
  let lastCheck = null;
  let loadedVersion = null;

  /**
   * Voz: transcribir (ElevenLabs Scribe o Groq Whisper, con cambio automático al otro si falla) y hablar con ElevenLabs
   * (respuestas cortas y «Modo conversación»). Las claves se guardan cifradas en el vault y nunca se vuelven a enseñar.
   */
  async function voiceCard() {
    const { h, ui, api } = TM;
    let v;
    try { v = await api('voice'); } catch (e) { return ui.card({ title: 'Voz', icon: 'mic', body: ui.notice('No se puede leer la configuración de voz: ' + e.message, 'bad') }); }
    const box = h('div', { class: 'col' });
    const status = h('div');
    const NAME = { elevenlabs: 'ElevenLabs', groq: 'Groq' };
    const fmt = (n) => Number(n || 0).toLocaleString('es-ES', { useGrouping: 'always' });
    const paintStatus = () => {
      const chain = v.stt_chain || [];
      const stt = !v.stt_on ? (chain.length ? 'La transcripción está apagada. ' : 'Sin clave para transcribir: se usa el dictado de Windows. ')
        : 'Transcribe ' + NAME[chain[0]] + (chain.length > 1 ? ' (si falla, ' + NAME[chain[1]] + '). ' : '. ');
      const tts = !v.configured ? 'Sin clave de ElevenLabs: Teamit no habla.' : !v.voice_id ? 'Falta elegir la voz de ElevenLabs.'
        : [v.tts_on ? 'Lee respuestas de hasta ' + v.max_chars + ' caracteres.' : '', v.conv_speak_on ? 'Habla en el «Modo conversación».' : ''].filter(Boolean).join(' ') || 'No lee respuestas en voz alta.';
      const ok = v.stt_on || v.tts_on || v.conv_speak_on;
      status.replaceChildren(ui.notice(h('div', null, h('b', null, ok ? 'Voz activa. ' : 'Voz sin configurar. '), stt, tts), ok ? 'ok' : 'warn', { icon: ok ? 'check' : 'key' }));
    };
    paintStatus();
    const row = (title, sub, ctl) => h('div', { class: 'row', style: 'gap:12px' }, h('div', { class: 'grow' }, h('div', { style: 'font-weight:600' }, title), h('div', { class: 'muted small' }, sub)), ctl);
    const section = (title, sub) => h('div', { style: 'margin-top:8px;padding-top:12px;border-top:1px solid var(--line)' }, h('div', { style: 'font-weight:700;font-size:14px' }, title), sub ? h('div', { class: 'muted small' }, sub) : null);

    // Claves: una por proveedor. Se escribe, se guarda y no se vuelve a ver nunca.
    function keyField(provider) {
      const meta = provider === 'groq'
        ? { label: 'Clave de Groq', field: 'groq_key', where: 'console.groq.com > API Keys', variable: 'TEAMIT_GROQ_KEY', src: () => v.groq && v.groq.key_source, help: 'Para transcribir con Whisper. Groq cobra un mínimo de 10 s por petición.' }
        : { label: 'Clave de ElevenLabs', field: 'key', where: 'ElevenLabs > Developers > API Keys', variable: 'TEAMIT_ELEVENLABS_KEY', src: () => v.key_source, help: 'Necesita permiso para Speech to Text, Text to Speech y Voices.' };
      const kin = ui.input({ type: 'password', placeholder: meta.src() === 'vault' ? 'Guardada (oculta). Escribe otra para cambiarla' : 'Pega aquí la clave (' + meta.where + ')' });
      kin.disabled = !v.can_store_key;
      const state = h('span', { class: 'muted small' });
      const drop = ui.btn('Quitar', { small: true, ghost: true, icon: 'trash', onclick: async () => {
        if (!(await TM.confirm('Se borra la clave del vault.' + (provider === 'groq' ? ' Si Groq era el elegido, se transcribe con ElevenLabs (si tiene clave).' : ' Teamit deja de hablar con ElevenLabs.'), { title: '¿Quitar la ' + meta.label.toLowerCase() + '?', ok: 'Quitar', danger: true }))) return;
        v = await api('voice', { method: 'PUT', body: { [meta.field]: null } });
        TM.toast('Clave quitada', { kind: 'ok' }); paintState(); paintStatus();
      } });
      const paintState = () => { state.textContent = meta.src() === 'vault' ? 'Guardada' : meta.src() === 'env' ? 'Viene de ' + meta.variable : 'Sin clave'; drop.disabled = meta.src() !== 'vault'; };
      const saveK = ui.btn('Guardar', { small: true, primary: true, icon: 'key', disabled: !v.can_store_key, onclick: async () => {
        const key = kin.value.trim();
        if (!key) throw new Error('Pega la clave primero');
        v = await api('voice', { method: 'PUT', body: { [meta.field]: key } });
        kin.value = ''; kin.placeholder = 'Guardada (oculta). Escribe otra para cambiarla';
        TM.toast(meta.label + ' guardada', { kind: 'ok' });
        paintState(); paintStatus(); if (provider === 'elevenlabs') loadVoices(true);
      } });
      kin.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveK.click(); } });
      paintState();
      return ui.field(meta.label, h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' }, h('div', { class: 'grow', style: 'min-width:220px' }, kin), saveK, drop, state),
        v.can_store_key ? 'Se guarda cifrada en el vault: nadie puede volver a verla, ni los agentes. ' + meta.help : 'El vault no está activo: la clave solo se puede dar con la variable ' + meta.variable + '.');
    }

    // Interruptores y ajustes (se guardan todos con «Guardar»).
    let enabled = !!v.enabled, stt = !!v.stt, tts = !!v.tts, fallback = !!v.stt_fallback, conversation = !!v.conversation;
    const providerSel = ui.select([['elevenlabs', 'ElevenLabs Scribe'], ['groq', 'Groq (Whisper)']], v.stt_provider);
    const groqModelSel = ui.select([['whisper-large-v3-turbo', 'whisper-large-v3-turbo · rápido y económico'], ['whisper-large-v3', 'whisper-large-v3 · más preciso']], v.groq_model);
    const groqModelField = ui.field('Modelo de Groq', groqModelSel);
    const paintProvider = () => { groqModelField.style.display = providerSel.value === 'groq' || fallback ? '' : 'none'; };
    providerSel.addEventListener('change', paintProvider);
    const TTS = { eleven_flash_v2_5: 'Flash v2.5 · la más rápida (recomendada para conversar)', eleven_turbo_v2_5: 'Turbo v2.5 · rápida', eleven_multilingual_v2: 'Multilingual v2 · más natural, más lenta' };
    const ttsModelSel = ui.select((v.tts_models || Object.keys(TTS)).map((m) => [m, TTS[m] || m]), v.tts_model);
    const speedIn = ui.input({ type: 'range', min: '0.7', max: '1.2', step: '0.05', value: v.tts_speed });
    speedIn.value = String(v.tts_speed); // después de min y max: si no, el navegador lo recorta al mínimo
    speedIn.classList.remove('input');
    speedIn.style.cssText = 'flex:1;min-width:140px;accent-color:var(--ac)';
    const speedOut = h('span', { class: 'muted small', style: 'min-width:44px;text-align:right;font-variant-numeric:tabular-nums' });
    const paintSpeed = () => { speedOut.textContent = Number(speedIn.value).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '×'; };
    speedIn.addEventListener('input', paintSpeed); paintSpeed();
    const maxIn = ui.input({ type: 'number', min: '20', max: String(v.hard_max_chars || 400), step: '10', value: v.max_chars });
    const convMaxIn = ui.input({ type: 'number', min: '100', max: String(v.hard_conv_max_chars || 1500), step: '50', value: v.conv_max_chars });
    const dailyIn = ui.input({ type: 'number', min: '1000', max: '1000000', step: '1000', value: v.daily_chars });
    const silenceIn = ui.input({ type: 'number', min: '600', max: '4000', step: '100', value: v.conv_silence_ms });

    // Voz
    const voiceSel = ui.select([['', v.voice_id ? (v.voice_name || v.voice_id) : 'Elige una voz…']], v.voice_id || '');
    let voices = [];
    const voiceNote = h('span', { class: 'muted small' });
    let preview = null;
    const playUrl = (u) => {
      if (!u) throw new Error('Esa voz no tiene muestra');
      if (preview) preview.pause();
      preview = new Audio(u); preview.play().catch(() => TM.toast('No se ha podido reproducir la muestra', { kind: 'bad' }));
    };
    const listen = ui.btn('Escuchar', { small: true, icon: 'play', onclick: async () => {
      const it = voices.find((x) => x.voice_id === voiceSel.value);
      playUrl(it && it.preview_url);
    } });
    // Solo voces de España (por defecto): las demás están a un clic.
    let onlySpain = localStorage.getItem('teamit.voz.soloEspana') !== '0';
    let customId = null; // un ID pegado a mano que no está en la lista
    const label = (x) => x.name + (x.labels && (x.labels.accent || x.labels.language) ? ' · ' + (x.labels.accent || x.labels.language) : '') + (x.category && x.category !== 'premade' ? ' (' + x.category + ')' : '');
    const spainSw = ui.btn('Ver todas', { small: true, ghost: true, onclick: () => { onlySpain = !onlySpain; localStorage.setItem('teamit.voz.soloEspana', onlySpain ? '1' : '0'); paintVoices(); } });
    function paintVoices() {
      const shown = onlySpain ? voices.filter((x) => x.spain || x.voice_id === v.voice_id) : voices;
      const opts = shown.map((x) => h('option', { value: x.voice_id }, label(x)));
      if (customId && !voices.some((x) => x.voice_id === customId)) opts.unshift(h('option', { value: customId }, 'ID ' + customId));
      else if (v.voice_id && !voices.some((x) => x.voice_id === v.voice_id)) opts.unshift(h('option', { value: v.voice_id }, v.voice_name || ('ID ' + v.voice_id)));
      voiceSel.replaceChildren(h('option', { value: '' }, 'Elige una voz…'), ...opts);
      voiceSel.value = customId || v.voice_id || '';
      const spain = voices.filter((x) => x.spain).length;
      voiceNote.textContent = !voices.length ? 'Tu cuenta no tiene voces: busca una de España en la biblioteca o pega su ID.'
        : onlySpain ? (spain ? spain + ' voces de España en tu cuenta.' : 'En tu cuenta no hay voces de España: búscalas abajo en la biblioteca o pega su ID.')
          : voices.length + ' voces de tu cuenta de ElevenLabs.';
      spainSw.textContent = onlySpain ? 'Ver todas' : 'Solo España';
    }
    async function loadVoices(fresh) {
      if (!v.configured) { voiceNote.textContent = 'Guarda la clave para ver las voces.'; return; }
      voiceNote.textContent = 'Cargando voces…';
      try {
        const r = await api('voice/voices' + (fresh ? '?fresh=1' : ''));
        voices = r.voices || [];
        paintVoices();
      } catch (e) { voiceNote.textContent = e.message; }
    }

    // Biblioteca de ElevenLabs: voces de España para añadir a la cuenta con un clic.
    const libBox = h('div', { class: 'col', style: 'gap:6px' });
    const libQ = ui.input({ placeholder: 'Buscar (opcional): mujer, narradora, cálida…' });
    const libFail = (e) => libBox.replaceChildren(h('div', { class: 'muted small' }, e.message));
    async function loadLibrary() {
      libBox.replaceChildren(h('div', { class: 'muted small' }, 'Buscando voces de España…'));
      const q = libQ.value.trim();
      const r = await api('voice/library' + (q ? '?q=' + encodeURIComponent(q) : ''));
      const list = r.voices || [];
      if (!list.length) { libBox.replaceChildren(h('div', { class: 'muted small' }, 'No hay voces de España con esa búsqueda.')); return; }
      libBox.replaceChildren(...list.map((x) => h('div', { class: 'row', style: 'gap:8px;padding:6px 0;border-top:1px solid var(--line)' },
        h('div', { class: 'grow', style: 'min-width:0' },
          h('div', { style: 'font-weight:600' }, x.name),
          h('div', { class: 'muted small' }, [x.accent, x.gender, x.age, x.descriptive, x.use_case].filter(Boolean).join(' · '))),
        ui.btn('Escuchar', { small: true, ghost: true, icon: 'play', onclick: () => playUrl(x.preview_url) }),
        ui.btn(x.added ? 'Usar' : 'Añadir y usar', { small: true, onclick: async () => {
          const a = await api('voice/library/add', { method: 'POST', body: { voice_id: x.voice_id, public_owner_id: x.public_owner_id, name: x.name, added: x.added } });
          await loadVoices(true);
          customId = null; v.voice_id = a.voice_id; v.voice_name = a.name; paintVoices();
          TM.toast('«' + x.name + '» lista. Pulsa «Guardar voz».', { kind: 'ok' });
        } }))));
    }
    const libDetails = h('details', null,
      h('summary', { style: 'cursor:pointer;font-weight:600' }, 'Voces de España en la biblioteca de ElevenLabs'),
      h('div', { class: 'row wrap', style: 'gap:8px;margin:8px 0' }, h('div', { class: 'grow', style: 'min-width:220px' }, libQ), ui.btn('Buscar', { small: true, onclick: () => loadLibrary().catch(libFail) })),
      libBox);
    libDetails.addEventListener('toggle', () => { if (libDetails.open && !libBox.childNodes.length) loadLibrary().catch(libFail); });
    libQ.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadLibrary().catch(libFail); } });

    // O el ID de una voz, pegado a mano (en ElevenLabs, en la ficha de la voz).
    const idIn = ui.input({ placeholder: 'Pega aquí el ID de la voz' });
    const useId = ui.btn('Usar este ID', { small: true, onclick: () => {
      const id = idIn.value.trim();
      if (!/^[A-Za-z0-9]{8,64}$/.test(id)) throw new Error('Ese ID no parece de ElevenLabs (letras y números, sin espacios)');
      customId = id; paintVoices();
      TM.toast('Pulsa «Guardar voz»: se comprueba que tu cuenta puede usarla.', { kind: 'ok' });
    } });

    const save = ui.btn('Guardar', { primary: true, onclick: async () => {
      const num = (el, lo, hi, what) => { const n = Number(el.value); if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(what + ' debe estar entre ' + fmt(lo) + ' y ' + fmt(hi)); return n; };
      const it = voices.find((x) => x.voice_id === voiceSel.value);
      const body = {
        enabled, stt, tts, stt_fallback: fallback, conversation, stt_provider: providerSel.value, groq_model: groqModelSel.value,
        tts_model: ttsModelSel.value, tts_speed: Number(speedIn.value),
        max_chars: num(maxIn, 20, v.hard_max_chars || 400, 'El máximo de caracteres de las respuestas cortas'),
        conv_max_chars: num(convMaxIn, 100, v.hard_conv_max_chars || 1500, 'El máximo por respuesta en el modo conversación'),
        daily_chars: num(dailyIn, 1000, 1000000, 'El tope diario por persona'),
        conv_silence_ms: num(silenceIn, 600, 4000, 'El silencio que cierra tu turno'),
      };
      if (voiceSel.value) { body.voice_id = voiceSel.value; body.voice_name = it ? it.name : (voiceSel.value === v.voice_id ? v.voice_name : null); } else if (voices.length) body.voice_id = null;
      if ((tts || conversation) && !body.voice_id && !v.voice_id && v.configured) throw new Error('Elige la voz con la que habla Teamit');
      v = await api('voice', { method: 'PUT', body });
      customId = null; idIn.value = ''; paintVoices();
      paintStatus(); paintUsage();
      TM.toast('Ajustes de voz guardados', { kind: 'ok' });
    } });
    const tryVoice = ui.btn('Probar voz', { icon: 'play', onclick: async () => {
      if (!v.conv_speak_on && !v.tts_on) throw new Error('Guarda primero con una voz elegida y el «Modo conversación» o las respuestas cortas encendidos');
      const r = await api('voice/speak', { method: 'POST', body: { text: 'Hola, soy el IT Manager de Teamit. Así sonaré cuando hablemos.', mode: v.conv_speak_on ? 'conversation' : 'short' } });
      if (preview) preview.pause();
      preview = new Audio('data:' + r.mime + ';base64,' + r.audio); await preview.play();
    } });

    // Consumo de hoy (de todo el equipo): transcripciones con su duración y caracteres hablados, por proveedor y modelo.
    const usageBox = h('div', { class: 'muted small', style: 'text-align:right' });
    function paintUsage() {
      const u = v.usage_today || [];
      if (!u.length) { usageBox.textContent = 'Hoy todavía no se ha usado la voz.'; return; }
      usageBox.replaceChildren('Hoy: ', ...u.map((x, i) => h('span', null, i ? ' · ' : '', h('b', null, NAME[x.provider] || x.provider), ' ',
        x.kind === 'stt' ? fmt(x.requests) + ' transcripciones (' + fmt(Math.round(x.audio_ms / 1000)) + ' s)' : fmt(x.chars) + ' caracteres hablados')));
    }
    paintUsage();

    box.append(
      status,
      row('Usar la voz', 'Interruptor general: transcribir y hablar.', ui.toggle(enabled, (x) => { enabled = x; })),
      section('Transcribir lo que dices', 'Teamit graba con el micrófono que elige cada persona y lo pasa a texto. Hasta 60 s por frase.'),
      row('Transcribir', 'Si está apagado, se usa el dictado de Windows.', ui.toggle(stt, (x) => { stt = x; })),
      h('div', { class: 'row wrap', style: 'gap:16px;align-items:flex-start' },
        h('div', { style: 'flex:1;min-width:220px' }, ui.field('Proveedor', providerSel, 'Cada uno necesita su clave.')),
        h('div', { style: 'flex:1;min-width:220px' }, groqModelField)),
      row('Si falla, probar con el otro', 'Clave rechazada, límite de peticiones o caída: se transcribe con el otro proveedor (si tiene clave) y se avisa de cuál se usó.', ui.toggle(fallback, (x) => { fallback = x; paintProvider(); })),
      keyField('groq'),
      keyField('elevenlabs'),
      section('Hablar contigo (ElevenLabs)', 'La voz con la que Teamit dice las respuestas.'),
      ui.field('Voz', h('div', { class: 'col', style: 'gap:8px' },
        h('div', { class: 'row wrap', style: 'gap:8px' }, h('div', { class: 'grow', style: 'min-width:220px' }, voiceSel), listen, spainSw, ui.btn('Recargar', { small: true, ghost: true, icon: 'refresh', onclick: () => loadVoices(true) })),
        voiceNote,
        h('div', { class: 'row wrap', style: 'gap:8px' }, h('div', { class: 'grow', style: 'min-width:220px' }, idIn), useId),
        libDetails)),
      h('div', { class: 'row wrap', style: 'gap:16px;align-items:flex-start' },
        h('div', { style: 'flex:1;min-width:220px' }, ui.field('Modelo de voz', ttsModelSel)),
        h('div', { style: 'flex:1;min-width:220px' }, ui.field('Velocidad', h('div', { class: 'row', style: 'gap:8px;align-items:center;min-height:34px' }, speedIn, speedOut)))),
      row('Modo conversación', 'En Conversación, botón de ondas: hablas, el IT Manager contesta en voz alta y vuelve a escucharte. Lo que haya que aprobar se aprueba en pantalla.', ui.toggle(conversation, (x) => { conversation = x; })),
      h('div', { class: 'row wrap', style: 'gap:16px;align-items:flex-start' },
        h('div', { style: 'flex:1;min-width:170px' }, ui.field('Máximo por respuesta', convMaxIn, 'Caracteres (por defecto 600).')),
        h('div', { style: 'flex:1;min-width:170px' }, ui.field('Tope diario por persona', dailyIn, 'Caracteres hablados (por defecto 20.000).')),
        h('div', { style: 'flex:1;min-width:170px' }, ui.field('Silencio que cierra tu turno', silenceIn, 'Milisegundos (por defecto 1.200).'))),
      row('Leer respuestas cortas', 'Fuera del modo conversación: las respuestas muy cortas a lo que se pregunta hablando, en la barra flotante y en Conversación.', ui.toggle(tts, (x) => { tts = x; })),
      ui.field('Máximo de una respuesta corta', maxIn, 'Caracteres; las más largas no se leen. Entre 20 y ' + (v.hard_max_chars || 400) + ' (por defecto 160).'),
      h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' }, save, tryVoice, h('div', { class: 'grow' }), usageBox),
    );
    paintProvider();
    loadVoices(false);
    return ui.card({ title: 'Voz', icon: 'mic', sub: 'Transcribir lo que se dice (ElevenLabs o Groq) y hablar con ElevenLabs. Cada persona elige su micrófono en Voz (menú de su usuario).', body: box });
  }

  TM.view('entorno', {
    title: 'Entorno', icon: 'gear', group: 'Administración', order: 44, admin: true,
    async render(root, _param, ctx) {
      const { h, ui, api } = TM;
      const [s, st] = await Promise.all([api('system').catch((e) => ({ error: e.message })), api('settings').catch(() => null)]);
      if (!loadedVersion && s.version) loadedVersion = s.version;
      const parts = [];

      /* esta instalación */
      if (!s.error) {
        const locked = s.locked || [];
        const lock = (k) => !s.can_save || locked.includes(k);
        const settings = s.settings || {};
        const b = s.billing || { mode: 'api', known: false };
        const c = s.claude;

        // Agentes: demostración o reales
        let runtime = settings.runtime === 'claude' ? 'claude' : 'mock';
        const choices = h('div', { class: 'adm-choices' }, [
          ['mock', 'Demostración', 'Respuestas de ejemplo para ver cómo funciona. No gasta nada.', 'play'],
          ['claude', 'Reales, con Claude Code', 'Razonan y trabajan de verdad con la sesión de Claude Code de este equipo.', 'spark'],
        ].map(([v, t, sub, ic]) => h('button', { class: 'adm-choice' + (runtime === v ? ' on' : ''), type: 'button', disabled: lock('runtime'),
          onclick: (e) => { runtime = v; choices.querySelectorAll('.adm-choice').forEach((x) => x.classList.toggle('on', x === e.currentTarget)); dirty(); } },
        h('span', { class: 'adm-choice-i' }, TM.icon(ic, 16)), h('span', null, h('b', null, t), h('span', { class: 'muted small' }, sub)))));
        const claudeLine = !c ? null : c.found
          ? h('div', { class: 'muted small' }, 'Claude Code está instalado en este equipo (versión ' + String(c.version).replace(/\s*\(Claude Code\)\s*$/, '') + ').')
          : ui.notice('No encuentro Claude Code en este equipo: instálalo, ábrelo una vez para iniciar sesión y vuelve aquí.', 'bad', { icon: 'x' });
        const checkNote = h('div');
        const paintCheck = () => {
          checkNote.replaceChildren(!lastCheck ? '' : lastCheck.ok
            ? ui.notice('Funciona: Claude Code ha respondido desde Teamit en ' + Math.max(1, Math.round(lastCheck.ms / 1000)) + ' s. Los agentes reales pueden trabajar en este equipo.', 'ok', { icon: 'check' })
            : ui.notice('No funciona: ' + lastCheck.error, 'bad', { icon: 'x' }));
        };
        paintCheck();
        const checkBtn = c && c.found ? ui.btn('Comprobar que funciona', { small: true, icon: 'check', title: 'Hace una llamada mínima real, como la de un agente', onclick: async () => {
          try { lastCheck = await api('system/check', { method: 'POST' }); } catch (e) { lastCheck = { ok: false, error: e.message }; }
          paintCheck();
        } }) : null;

        // Cómo se usa Claude: suscripción o pago por uso
        const billing = ui.select([['auto', 'Detectarlo solo (recomendado)'], ['subscription', 'Suscripción de Claude (Pro, Max, Team…)'], ['api', 'Pago por uso (clave de API)']], settings.billing || 'auto');
        billing.disabled = lock('billing');
        const subscription = () => (billing.value === 'auto' ? b.mode === 'subscription' : billing.value === 'subscription');
        const billingNote = h('div', { class: 'muted small' });
        const budget = ui.input({ type: 'number', min: '0', step: '1', placeholder: 'Sin límite', value: settings.budget_usd_month ?? '' });
        budget.disabled = lock('budget_usd_month');
        const budgetField = ui.field('Presupuesto mensual de todo el equipo (USD)', budget, 'Al agotarse, los agentes dejan de trabajar hasta el mes siguiente. Vacío = sin límite.');
        const loggedOut = b.auth && b.auth.logged_in === false;
        const paintBilling = () => {
          budgetField.hidden = subscription();
          billingNote.textContent = (subscription()
            ? 'Con suscripción no hay topes en dólares: cuenta el uso de tu plan, que vigila Claude Code. Si se agota, el equipo espera a que se renueve.'
            : 'Con pago por uso mandan los presupuestos en dólares: el del equipo, los de cada proyecto y los de cada agente.')
            + (billing.value === 'auto' ? (b.known ? ' Detectado por ' + b.source + '.' : ' Todavía no se sabe qué usa este equipo: se sabrá en la primera llamada a Claude Code.') : '');
        };
        billing.addEventListener('change', () => { paintBilling(); dirty(); });
        paintBilling();

        // Iniciar sesión en Claude Code desde aquí (abre una ventana con «claude auth login» en este equipo).
        const loginNote = h('div', { class: 'muted small' });
        const loginBox = loggedOut ? h('div', { class: 'col' },
          ui.notice('Claude Code no tiene la sesión iniciada en este equipo: hasta que entres, el IT Manager y los agentes no pueden trabajar.', 'bad', { icon: 'lock' }),
          h('div', { class: 'row wrap' },
            ui.btn('Iniciar sesión en Claude', { primary: true, icon: 'out', onclick: async () => {
              try {
                await api('system/claude-login', { method: 'POST' });
              } catch (e) { loginNote.textContent = 'Si no se abre, ejecuta «claude auth login» en una terminal de este equipo.'; throw e; }
              loginNote.textContent = 'Se ha abierto una ventana y tu navegador: entra con tu cuenta de Claude y, si te lo pide, pega el código en esa ventana.';
              for (let i = 0; i < 60; i++) { // hasta 5 minutos
                await new Promise((r) => setTimeout(r, 5000));
                if (!loginNote.isConnected) return;
                const now = await api('system?fresh=1').catch(() => null);
                if (now && now.billing && now.billing.auth && now.billing.auth.logged_in) { TM.toast('Sesión de Claude Code iniciada: los agentes ya pueden trabajar', { kind: 'ok' }); TM.refresh(); return; }
              }
              loginNote.textContent = 'No he visto la sesión iniciada. Si ya has entrado, pulsa «Ya he entrado: comprobar».';
            } }),
            ui.btn('Ya he entrado: comprobar', { onclick: async () => {
              const r = await api('system/check', { method: 'POST' }).catch((e) => ({ ok: false, error: e.message }));
              lastCheck = r;
              if (r.ok) { TM.toast('Claude Code ya tiene la sesión iniciada', { kind: 'ok' }); TM.refresh(); } else loginNote.textContent = 'Todavía no hay sesión. Termina de entrar en el navegador (y, si te lo pide, pega el código en la ventana).';
            } })),
          loginNote) : null;

        // Modelos
        const modelPicker = (key, label, help, autoText) => {
          const cur = settings[key] || 'auto';
          const known = ['auto', 'haiku', 'sonnet', 'opus'].includes(cur);
          const sel = ui.select(MODEL_CHOICES.map(([v, t]) => [v, v === 'auto' ? autoText : t]), known ? cur : 'other');
          const custom = ui.input({ placeholder: 'Por ejemplo: claude-sonnet-5-5', value: known ? '' : cur });
          sel.disabled = custom.disabled = lock(key);
          const paint = () => { custom.hidden = sel.value !== 'other'; };
          sel.addEventListener('change', () => { paint(); dirty(); }); custom.addEventListener('input', dirty); paint();
          return { box: ui.field(label, h('div', { class: 'col', style: 'gap:6px' }, sel, custom), help), value: () => (sel.value === 'other' ? custom.value.trim() || null : sel.value === 'auto' ? null : sel.value) };
        };
        const defModel = modelPicker('default_model', 'Modelo de los agentes', 'Lo usan los agentes que no tienen uno propio (se fija en Equipo, al editar un agente).', 'Automático (recomendado): el más ligero que resuelve bien cada tarea');
        const chatModel = modelPicker('chat_model', 'Modelo del chat', 'El que usa el IT Manager para contestarte en la conversación.', 'El mismo que el IT Manager');

        let autorun = !!settings.autorun;
        const autoToggle = ui.toggle(autorun, (v) => { autorun = v; dirty(); }, { disabled: lock('autorun') });
        budget.addEventListener('input', dirty);

        const save = ui.btn(s.supervised ? 'Guardar y reiniciar' : 'Guardar', { primary: true, disabled: true, onclick: async () => {
          const body = {};
          if (!lock('runtime')) body.runtime = runtime;
          if (!lock('budget_usd_month')) {
            const v = budget.value.trim() === '' ? null : Number(budget.value);
            if (v !== null && (!Number.isFinite(v) || v < 0)) throw new Error('El presupuesto debe ser un número mayor o igual que 0');
            body.budget_usd_month = v;
          }
          if (!lock('autorun')) body.autorun = autorun;
          if (!lock('billing')) body.billing = billing.value;
          if (!lock('default_model')) body.default_model = defModel.value();
          if (!lock('chat_model')) body.chat_model = chatModel.value();
          // Solo se avisa del gasto si hay gasto: con suscripción manda el uso del plan, no los dólares.
          const unknown = billing.value === 'auto' && !b.known;
          const warn = !subscription() && body.runtime === 'claude' && settings.runtime !== 'claude' && body.budget_usd_month == null;
          if (warn && !(await TM.confirm(unknown
            ? 'Todavía no se sabe si este equipo usa una suscripción de Claude o pago por uso (se sabrá en la primera llamada). Si es pago por uso, sin presupuesto mensual los agentes gastarán sin límite.'
            : 'Vas a activar los agentes reales con pago por uso y sin presupuesto mensual: trabajarán, y gastarán, sin límite.', { title: '¿Sin presupuesto?', ok: 'Continuar', danger: true }))) return;
          const r = await api('system/settings', { method: 'PUT', body });
          if (r.restarting) await waitRestart(); else { TM.toast(r.note || 'Guardado', { kind: 'ok' }); TM.refresh(); }
        } });
        function dirty() { save.disabled = !s.can_save; }

        const restart = s.supervised ? ui.btn('Reiniciar Teamit', { icon: 'refresh', onclick: async () => {
          if (!(await TM.confirm('Los trabajos en marcha se retoman al volver. Tarda unos segundos.', { title: '¿Reiniciar Teamit?', ok: 'Reiniciar' }))) return;
          await api('system/restart', { method: 'POST' });
          await waitRestart();
        } }) : null;

        parts.push(
          h('div', { class: 'adm-cols' },
            h('div', { class: 'col', style: 'gap:14px' },
              ui.card({ title: 'Agentes', icon: 'team', sub: 'Cómo trabaja el equipo en esta instalación.', body: h('div', { class: 'col' }, choices, claudeLine, checkBtn ? h('div', { class: 'row' }, checkBtn, h('span', { class: 'muted small' }, 'Hace una llamada mínima real, como la de un agente.')) : null, checkNote) }),
              ui.card({ title: 'Cómo usas Claude', icon: 'bolt', body: h('div', { class: 'col' }, billing, billingNote, loginBox, b.mode === 'subscription' ? planUsage(b) : null, budgetField) }),
            ),
            h('div', { class: 'col', style: 'gap:14px' },
              ui.card({ title: 'Modelos de IA', icon: 'spark', body: h('div', { class: 'form' }, defModel.box, chatModel.box) }),
              ui.card({ title: 'Trabajo automático', icon: 'play', body: h('div', { class: 'row' }, h('div', { class: 'grow' }, h('div', { style: 'font-weight:600' }, 'Empiezan solos lo pendiente'), h('div', { class: 'muted small' }, 'Los agentes cogen las tareas que tienen asignadas sin esperar a que se lo pidas.')), autoToggle) }),
            )),
          h('div', { class: 'card adm-savebar' },
            h('div', { class: 'grow muted small' }, s.can_save
              ? (locked.length ? 'Lo que aparece desactivado está fijado al arrancar con una variable de entorno. ' : '') + (s.supervised ? 'Al guardar, Teamit se reinicia unos segundos.' : 'Se aplica la próxima vez que arranque Teamit.')
              : 'Los ajustes de esta instalación se cambian con variables de entorno.'),
            restart, s.can_save ? save : null),
        );
      } else {
        parts.push(ui.notice('No se pueden leer los ajustes de esta instalación: ' + s.error, 'bad'));
      }

      /* acciones sin aislamiento: se explica qué supone; nunca se enciende desde aquí */
      const unsb = TM.equipoListo && TM.isAdmin() ? await TM.equipoListo.entorno().catch(() => null) : null;
      if (unsb) parts.push(ui.section('Seguridad de los agentes'), unsb);

      /* voz */
      parts.push(ui.section('Voz'), await voiceCard());

      /* detalles técnicos */
      if (st) {
        const sb = st.sandbox || {};
        const q = st.queue || {};
        const n = st.notifications || {};
        const sandboxText = sb.mode === 'none'
          ? 'Desactivado: los agentes corren en el servidor con un entorno mínimo. ' + (sb.unsandboxed_actions_allowed ? 'Pueden ejecutar órdenes en este PC (acciones sin aislamiento encendidas).' : 'No ejecutan órdenes en este PC: el trabajo aprobado se hace con los conectores.')
          : sb.mode + ' · imagen ' + sb.image + ' · red ' + (sb.network === 'proxy' ? 'sin red, con proxy filtrado' : sb.network === 'open' ? 'libre (inseguro)' : 'ninguna') + ' · ' + sb.memory + ' / ' + sb.cpus + ' CPU / ' + sb.pids + ' procesos';
        const backup = st.last_backup ? TM.datetime(st.last_backup) : (st.backups_every_hours ? 'Todavía ninguna' : 'Desactivadas');
        const notify = n.enabled
          ? h('span', { class: 'row wrap', style: 'gap:8px' }, h('span', null, 'Webhook a ' + n.host + ': ' + (n.sent || 0) + ' enviados' + (n.last_error ? ' (último error: ' + n.last_error + ')' : '')),
            ui.btn('Enviar prueba', { small: true, onclick: async () => { await api('notifications/test', { method: 'POST' }); TM.toast('Mensaje de prueba enviado', { kind: 'ok' }); } }))
          : 'Desactivados (se activan con TEAMIT_NOTIFY_WEBHOOK_URL)';
        parts.push(ui.section('Detalles técnicos', ui.btn('Descargar copia de seguridad', { small: true, ghost: true, icon: 'out', title: 'Se guarda en Descargas', onclick: async () => {
          const r = await TM.inv('save_backup');
          if (!r || !r.path) throw new Error((r && r.error) || 'No se ha podido descargar la copia');
          TM.toast('Copia guardada en ' + r.path, { kind: 'ok' });
        } })),
          ui.card({ body: ui.kv([
            ['Aislamiento', h('span', { class: sb.mode === 'none' ? 'adm-bad' : '' }, sandboxText)],
            ['Acciones', 'Solo con plan aprobado (modo ' + st.action_mode + '; la aprobación caduca a las ' + st.approval_ttl_hours + ' h)'],
            ['Cola', (q.running || 0) + ' en marcha, ' + (q.queued || 0) + ' en espera (máximo ' + (q.concurrency || '—') + ' a la vez)'],
            ['Tiempo máximo', (st.run_timeout_min || '—') + ' min por trabajo'],
            ['Última copia', backup],
            ['Avisos', notify],
            ['Ejecución', 'Runtime ' + st.runtime + ' · permisos de Claude Code: ' + st.permission_mode],
            ['Latido', st.autorun ? 'Cada ' + Math.round((st.heartbeat_ms || 0) / 1000) + ' s' : 'Desactivado'],
            ['Cookie solo HTTPS', st.cookie_secure ? 'Sí' : 'No'],
          ]) }));
      }

      /* versiones */
      const verNote = h('div');
      let deskVer = null;
      try { const a = window.__TAURI__ && window.__TAURI__.app; if (a && a.getVersion) deskVer = await a.getVersion(); } catch { /* sin versión */ }
      const checkVersion = async (manual) => {
        let v = null;
        try { v = (await api('health')).version || null; } catch { if (manual) TM.toast('Teamit no responde ahora mismo', { kind: 'bad' }); return; }
        if (v && loadedVersion && v !== loadedVersion) {
          verNote.replaceChildren(ui.notice('Teamit se ha actualizado a la versión ' + v + '. Recarga para ver lo nuevo.', 'blue', { icon: 'spark', action: ui.btn('Recargar', { small: true, primary: true, onclick: () => location.reload() }) }));
        } else if (manual) TM.toast('Estás en la última versión que hay instalada', { kind: 'ok' });
      };
      parts.push(ui.section('Versiones'), ui.card({ body: h('div', { class: 'col' },
        h('div', { class: 'row wrap' },
          ui.kv([['Teamit', (s.version || loadedVersion || '—') + (s.supervised ? ' · aplicación de escritorio' : '')], deskVer ? ['Teamit de escritorio', deskVer] : null, s.platform ? ['Sistema', s.platform] : null]),
          h('div', { class: 'grow' }), ui.btn('Comprobar', { small: true, icon: 'refresh', onclick: () => checkVersion(true) })),
        verNote) }));

      root.replaceChildren(
        ui.head('Entorno', 'Cómo funciona esta instalación: si los agentes son reales, cuánto pueden gastar y cómo está arrancado Teamit.'),
        h('div', { class: 'adm' }, parts),
      );
      checkVersion(false);
      ctx.poll(() => checkVersion(false), 60000);
    },
  });
})();
