// Conversación con el IT Manager: a la izquierda las conversaciones, a la derecha el hilo y el cuadro para escribir.
// El IT Manager propone (tareas, especialistas, cambios en sistemas, evaluaciones) y la persona aprueba o descarta.
// La respuesta se ve según la escribe (espera larga a chat/<id>/live), se puede parar («Parar» o Esc) y lo que escribes
// mientras tanto espera en una cola (en el servidor: la ve igual la barra flotante) y se envía sola al terminar.
(function () {
  const LAST = 'teamit.chat.last';
  const MAX = 8000;
  const drafts = new Map(); // borradores por conversación ('' = nueva): sobreviven a los redibujados
  const infoCache = new Map(); // chat/info por proyecto
  const SUGGESTIONS = [
    { icon: 'board', title: 'Planificar un proyecto', hint: 'Lo divide en tareas y reparte cada una al agente adecuado.', text: 'Quiero planificar un proyecto: ' },
    { icon: 'design', title: 'Diseñar una solución', hint: 'Te propone una arquitectura con seguridad, copias y coste.', text: 'Quiero diseñar una solución para ' },
    { icon: 'audit', title: 'Evaluar un diseño que ya tengo', hint: 'Seguridad, coste, arquitectura, fiabilidad e infraestructura.', text: 'Tengo un diseño y quiero que lo evalúen los especialistas. Aquí está:\n\n' },
    { icon: 'bolt', title: 'Resolver un problema', hint: 'Lo analiza y propone los pasos para resolverlo.', text: 'Tengo este problema: ' },
  ];
  // Órdenes del chat, como en Claude Code: se escriben con «/» (con autocompletado) o se eligen en el menú «⋯».
  const COMMANDS = [
    { name: 'compact', args: '[instrucciones]', label: 'Resumir la conversación', hint: 'Resume lo anterior para seguir el hilo con menos contexto. Puedes decir en qué centrarse.', icon: 'list' },
    { name: 'clear', label: 'Contexto nuevo', hint: 'El IT Manager deja de ver lo anterior; aquí se sigue viendo, con una raya.', icon: 'refresh' },
    { name: 'context', label: 'Ver el contexto', hint: 'Cuánto ocupa la conversación y en qué.', icon: 'activity' },
    { name: 'model', label: 'Elegir modelo', hint: 'El modelo que usa el IT Manager en esta conversación.', icon: 'spark' },
    { name: 'cost', label: 'Tokens y coste', hint: 'Lo que lleva gastado esta conversación.', icon: 'clock' },
    { name: 'help', label: 'Ayuda: órdenes del chat', hint: 'Qué órdenes hay y para qué sirve cada una.', icon: 'chat' },
  ];
  const fmtN = (n) => Number(n || 0).toLocaleString('es-ES', { useGrouping: 'always' });
  const KIND = {
    create_tickets: { icon: 'board', label: 'Tareas para el equipo', go: 'Encargar al equipo' },
    create_agent: { icon: 'users', label: 'Nuevo especialista', go: 'Dar de alta' },
    connector_call: { icon: 'plug', label: 'Cambio en un sistema', go: 'Hacer este cambio' },
    start_review: { icon: 'design', label: 'Evaluación de diseño', go: 'Evaluar con los especialistas' },
    time_impute: { icon: 'clock', label: 'Imputar tiempo', go: 'Imputar' },
  };

  TM.view('conversacion', {
    title: 'Conversación', icon: 'chat', group: '', order: 2, full: true,
    async render(root, param, ctx) {
      const { h, ui, api, icon, state } = TM;
      const S = { list: [], listErr: null, conv: null, messages: [], actions: [], tool_calls: [], info: null, busy: false, seq: 0, loadingConv: false, running: new Set(), q: '', sig: '', fails: 0,
        live: { seq: 0, text: '', activity: '', turn_id: null }, queue: [], queuePaused: false, markers: [], ctxv: null };
      let alive = true;
      let thinkEl = null, streamEl = null, activityEl = null;
      let following = null; // conversación cuya respuesta se está siguiendo en directo
      let editingQ = null; // mensaje de la cola que se está editando

      const thinking = () => !!(S.conv && S.conv.status === 'thinking');
      const draftKey = () => (S.conv ? S.conv.id : '');
      const agentName = (id) => (TM.agent(id) || {}).name || id;
      const validProject = (id) => (id && state.projects.some((p) => p.id === id) ? id : null);
      const convPid = () => (S.conv ? S.conv.project_id || null : validProject(state.project));
      const setHash = (id) => { try { history.replaceState(null, '', '#/conversacion/' + (id ? encodeURIComponent(id) : 'nueva')); } catch { /* sin historial */ } };
      const timeOf = (ms) => {
        if (!ms) return '';
        const d = new Date(ms);
        return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : TM.datetime(ms);
      };

      /* ---------- esqueleto ---------- */
      const search = h('input', { class: 'cv-search', placeholder: 'Buscar conversación', 'aria-label': 'Buscar conversación', spellcheck: 'false', autocomplete: 'off',
        oninput: () => { S.q = search.value; paintList(); } });
      const listBox = h('div', { class: 'cv-items' });
      const side = h('aside', { class: 'cv-side', 'aria-label': 'Conversaciones' },
        h('div', { class: 'cv-side-h' }, h('b', null, 'Conversaciones'), ui.btn('Nueva', { small: true, icon: 'plus', title: 'Nueva conversación', onclick: () => newChat(true) })),
        h('label', { class: 'cv-searchbox' }, icon('search', 14), search),
        listBox);
      const headBox = h('div', { class: 'cv-head' });
      const bannerBox = h('div', { class: 'cv-banners' });
      const inner = h('div', { class: 'cv-inner' });
      const thread = h('div', { class: 'cv-thread', role: 'log', 'aria-live': 'polite' }, inner);
      const input = h('textarea', { class: 'cv-input', rows: 1, maxlength: String(MAX), 'aria-label': 'Mensaje para el IT Manager',
        placeholder: 'Escribe lo que necesitas, p. ej. «Quiero montar un servidor de ficheros»' });
      const sendBtn = h('button', { class: 'cv-send', type: 'button', title: 'Enviar (Intro)', 'aria-label': 'Enviar', onclick: () => send(input.value) }, icon('send', 17, 2.1));
      const stopBtn = h('button', { class: 'cv-stop', type: 'button', hidden: true, title: 'Parar la respuesta (Esc)', 'aria-label': 'Parar la respuesta', onclick: () => stopReply() }, icon('stop', 13, 2.2), 'Parar');
      const queueBox = h('div', { class: 'cv-queue', hidden: true, 'aria-label': 'Mensajes en cola' });
      // Lo que preguntas hablando puede contestarse en voz alta (solo respuestas muy cortas, con ElevenLabs).
      let voiceTyped = false;
      const micBtn = h('button', { class: 'voice-btn cv-mic', type: 'button', title: 'Hablar: lo que digas se escribe aquí (vuelve a pulsar para terminar)', 'aria-label': 'Hablar',
        onclick: () => (TM.listen ? TM.listen((text) => { voiceTyped = true; input.value = (input.value.trim() ? input.value.trimEnd() + ' ' : '') + text; input.dispatchEvent(new Event('input')); input.focus(); }, { button: micBtn }) : TM.toast('La voz no está disponible', { kind: 'bad' })) }, icon('mic', 15, 2.1));
      const V = window.TeamitVoice || null;
      const speakBtn = h('button', { class: 'voice-btn cv-mic cv-speak', type: 'button', hidden: true, onclick: () => { if (V) { V.setSpeakOn(!V.speakOn()); paintSpeak(); } } });
      function paintSpeak() {
        const on = !!V && V.speakOn();
        speakBtn.replaceChildren(icon(on ? 'volume' : 'mute', 15, 2));
        speakBtn.title = on ? 'Leer en voz alta las respuestas cortas a lo que preguntas hablando: sí (pulsa para silenciar)' : 'Leer en voz alta las respuestas cortas: no (pulsa para activarlo)';
        speakBtn.setAttribute('aria-label', speakBtn.title);
        speakBtn.style.opacity = on ? '' : '.55';
      }
      paintSpeak();
      /* ---------- «Modo conversación»: hablar con el IT Manager sin teclado ---------- */
      // Escucha (tu turno acaba al callarte), lo pasa a texto (ElevenLabs o Groq), se lo envía, dice la respuesta con
      // ElevenLabs y vuelve a escuchar. Si hablas mientras habla, se calla y te escucha. Nunca confirma nada por voz: lo que
      // haya que aprobar se aprueba aquí, con un clic.
      const CM = { on: false, phase: 'off', paused: false, muted: false, note: '', run: 0, cfg: null, waiter: null, waitFor: null, resume: null };
      const convBtn = h('button', { class: 'voice-btn cv-mic cv-conv', type: 'button', hidden: true, title: 'Modo conversación: hablas y el IT Manager te contesta en voz alta (Alt+C)', 'aria-label': 'Modo conversación',
        onclick: () => (CM.on ? convExit() : convEnter()) }, icon('wave', 15, 2));
      const convLevel = TM.levelBar ? TM.levelBar(96) : { el: h('span'), set() {} };
      const convDot = h('span', { class: 'cv-vb-dot' });
      const convLabel = h('b', { class: 'cv-vb-label' });
      const convNote = h('span', { class: 'cv-vb-note' });
      const vbBtn = (onclick) => h('button', { class: 'cv-vb-btn', type: 'button', onclick });
      const convPause = vbBtn(() => convPauseToggle());
      const convMute = vbBtn(() => convMuteToggle());
      const convOut = vbBtn(() => convExit());
      convOut.title = 'Salir del modo conversación (Alt+X)';
      convOut.append(icon('x', 13, 2.2), h('span', null, 'Salir'));
      const voiceBar = h('div', { class: 'cv-voicebar', hidden: true, role: 'status', 'aria-live': 'polite' },
        convDot, h('div', { class: 'cv-vb-text' }, convLabel, convNote), convLevel.el, h('div', { class: 'cv-vb-tools' }, convPause, convMute, convOut));
      const PHASES = {
        starting: ['Preparando el micrófono', ''],
        listening: ['Escuchando', () => 'Habla cuando quieras; al callarte ' + (((CM.cfg && CM.cfg.conv_silence_ms) || 1200) / 1000).toLocaleString('es-ES') + ' s, lo envío.'],
        thinking: ['Pensando', 'El IT Manager está respondiendo.'],
        speaking: ['Hablando', 'Si hablas, me callo y te escucho.'],
        paused: ['En pausa', 'Pulsa Reanudar (Alt+P) para seguir.'],
      };
      function paintConv() {
        voiceBar.hidden = !CM.on;
        convBtn.classList.toggle('on', CM.on);
        convBtn.setAttribute('aria-pressed', CM.on ? 'true' : 'false');
        if (!CM.on) return;
        voiceBar.dataset.phase = CM.phase;
        const [label, note] = PHASES[CM.phase] || ['', ''];
        convLabel.textContent = label;
        convNote.textContent = CM.note || (typeof note === 'function' ? note() : note);
        convLevel.el.style.visibility = CM.phase === 'listening' ? '' : 'hidden';
        convPause.replaceChildren(icon(CM.paused ? 'play' : 'pause', 13, 2.2), h('span', null, CM.paused ? 'Reanudar' : 'Pausar'));
        convPause.title = (CM.paused ? 'Seguir hablando' : 'Pausar: dejo de escuchar y de hablar') + ' (Alt+P)';
        const speakable = !!(CM.cfg && CM.cfg.conv_speak_on);
        convMute.replaceChildren(icon(CM.muted ? 'mute' : 'volume', 13, 2.2), h('span', null, CM.muted ? 'Solo texto' : 'Con voz'));
        convMute.title = !speakable ? 'Sin voz de ElevenLabs configurada: las respuestas solo se ven' : (CM.muted ? 'Las respuestas solo se ven: pulsa para que vuelva a hablar' : 'Las respuestas se dicen en voz alta: pulsa para silenciarlas') + ' (Alt+M)';
        convMute.disabled = !speakable;
        paintComposer();
      }
      const setPhase = (p) => { if (CM.phase !== p) { CM.phase = p; paintConv(); } };
      const convLive = (run) => CM.on && CM.run === run && alive && shell.isConnected;
      async function convEnter() {
        if (!V) return;
        const c = await V.config(true);
        if (!c.conv_on) { TM.toast('El «Modo conversación» no está disponible: hace falta una clave de ElevenLabs o de Groq para transcribir (Entorno > Voz).', { kind: 'bad', ms: 8000 }); return; }
        if (V.engineOf(c) !== 'teamit') { TM.toast('Esta ventana no puede grabar audio.', { kind: 'bad' }); return; }
        CM.cfg = c; CM.on = true; CM.paused = false; CM.muted = !c.conv_speak_on; CM.phase = 'starting';
        CM.note = c.conv_speak_on ? '' : 'Sin voz de ElevenLabs elegida: te contesto solo por escrito.';
        const run = ++CM.run;
        if (V.speaking()) V.silence();
        paintConv();
        convLoop(run);
      }
      function convExit() {
        if (!CM.on) return;
        CM.on = false; CM.run++; CM.phase = 'off'; CM.note = '';
        if (V) { V.cancel(); V.hush(); }
        convSettle(null);
        if (CM.resume) { CM.resume(); CM.resume = null; }
        paintConv(); paintComposer();
      }
      function convPauseToggle() {
        if (!CM.on) return;
        CM.paused = !CM.paused; CM.note = '';
        if (CM.paused) { V.cancel(); V.hush(); if (CM.phase !== 'thinking') setPhase('paused'); }
        else if (CM.resume) { CM.resume(); CM.resume = null; }
        paintConv();
      }
      function convMuteToggle() {
        if (!CM.on || !(CM.cfg && CM.cfg.conv_speak_on)) return;
        CM.muted = !CM.muted;
        if (CM.muted) V.hush();
        paintConv();
      }
      function convSettle(answer) { const r = CM.waiter; CM.waiter = null; CM.waitFor = null; if (r) r(answer); }
      // La respuesta a lo último que dijiste, en cuanto termina (applyData la ve llegar).
      function convAnswer() {
        const w = CM.waitFor;
        if (!w || !S.conv || w.conv !== S.conv.id || S.conv.status === 'thinking') return;
        const after = S.messages.slice(w.from);
        const lastUser = after.map((m) => m.role).lastIndexOf('user');
        if (lastUser < 0) return;
        const answer = after.slice(lastUser + 1).reverse().find((m) => m.role === 'assistant');
        if (answer) convSettle(answer);
      }
      const convSend = (text) => new Promise((resolve) => { CM.waiter = resolve; send(text, { voice: true }); });
      async function convLoop(run) {
        while (convLive(run)) {
          if (CM.paused) { setPhase('paused'); await new Promise((r) => { CM.resume = r; }); continue; }
          // Si el IT Manager todavía responde a otra cosa, se espera a que acabe.
          if (thinking() || S.busy || S.loadingConv) { setPhase('thinking'); await new Promise((r) => setTimeout(r, 400)); continue; }
          setPhase('listening');
          const r = await V.listen({ onLevel: convLevel.set, silenceMs: CM.cfg.conv_silence_ms, waitMs: 20000 });
          convLevel.set(0);
          if (!convLive(run) || CM.paused || r.cancelled) continue;
          if (!r.text) {
            if (r.silent) { CM.paused = true; CM.note = 'No te oigo: lo dejo en pausa. Pulsa Reanudar cuando quieras.'; paintConv(); continue; }
            if (/entendido/i.test(r.error || '')) { CM.note = r.error; paintConv(); continue; }
            TM.toast(r.error || 'No he podido escucharte', { kind: 'bad', ms: 9000 });
            convExit();
            break;
          }
          CM.note = r.fallback && r.provider_label ? 'Transcrito con ' + r.provider_label + (r.fallback_from_label ? ' porque ' + r.fallback_from_label + ' ha fallado.' : '.') : '';
          setPhase('thinking');
          const answer = await convSend(r.text);
          if (!convLive(run)) break;
          CM.note = '';
          if (!answer) { CM.paused = true; CM.note = 'No se ha podido enviar: lo dejo en pausa.'; paintConv(); continue; }
          if (CM.muted || CM.paused || !CM.cfg.conv_speak_on) continue;
          let say = answer.is_error ? 'No he podido responder. Te lo dejo en pantalla.' : (answer.spoken || V.spokenOf(answer.body, CM.cfg.conv_max_chars));
          // Lo que propone hay que aprobarlo aquí: la voz nunca lo confirma.
          const pending = S.actions.some((a) => a.message_id === answer.id && a.status === 'proposed');
          if (pending && !/confirm\w* en (la )?pantalla/i.test(say)) say += ' Necesito que lo confirmes en pantalla.';
          if (!say) continue;
          setPhase('speaking');
          const res = await V.say(say, { bargeIn: true });
          if (res === 'cap') { CM.muted = true; CM.note = 'Has llegado al tope diario de voz: sigo por escrito hasta mañana.'; paintConv(); }
          else if (res === 'error') { CM.note = 'No he podido hablar: ' + (V.lastSayError() || 'error de ElevenLabs') + '. Sigo escuchando.'; paintConv(); }
        }
      }
      if (V) V.config().then((c) => { speakBtn.hidden = !c.tts_on; convBtn.hidden = !(c.conv_on && V.engineOf(c) === 'teamit'); }).catch(() => {});
      const counter = h('span', { class: 'cv-count' });
      const hint = h('div', { class: 'cv-hint' });
      const composer = h('div', { class: 'cv-composer' },
        queueBox,
        voiceBar,
        h('div', { class: 'cv-box' }, input, h('div', { class: 'cv-box-tools' }, counter, speakBtn, convBtn, micBtn, stopBtn, sendBtn)),
        hint);
      const shell = h('div', { class: 'conv' }, side, h('section', { class: 'cv-main' }, headBox, bannerBox, thread, composer));

      input.addEventListener('input', () => { if (!input.value.trim()) voiceTyped = false; drafts.set(draftKey(), input.value); autogrow(); paintComposer(); slashIdx = 0; paintSlash(); });
      input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) slashBox.hidden = true; }, 120));
      input.addEventListener('keydown', (e) => {
        // Con la lista de órdenes abierta: flechas para elegir, Tab o Intro para usarla, Esc para cerrarla.
        if (!slashBox.hidden && slashList.length) {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); slashIdx = (slashIdx + (e.key === 'ArrowDown' ? 1 : -1) + slashList.length) % slashList.length; paintSlash(); return; }
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); slashBox.hidden = true; return; }
          if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !COMMANDS.some((c) => '/' + c.name === input.value.trim()))) { e.preventDefault(); pickSlash(slashList[slashIdx]); return; }
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); }
      });

      function autogrow() {
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 220) + 'px';
      }
      function paintComposer() {
        const len = input.value.length;
        const busyNow = thinking();
        // Mientras responde se puede seguir escribiendo: lo que envíes espera en la cola.
        sendBtn.disabled = !input.value.trim();
        sendBtn.classList.toggle('busy', S.busy);
        sendBtn.title = busyNow ? 'Añadir a la cola (Intro): se envía cuando termine' : 'Enviar (Intro)';
        sendBtn.setAttribute('aria-label', busyNow ? 'Añadir a la cola' : 'Enviar');
        stopBtn.hidden = !busyNow;
        stopBtn.disabled = S.live.activity === 'Parando…';
        counter.textContent = len > MAX * 0.8 ? len + ' / ' + MAX : '';
        counter.classList.toggle('over', len >= MAX);
        const h1 = CM.on ? 'Modo conversación: hablas y te contesto en voz alta. Alt+P pausa, Alt+M solo texto, Alt+X sale. Lo que haya que aprobar se aprueba aquí, con un clic: la voz no confirma nada.'
          : busyNow ? 'Puedes seguir escribiendo: lo que envíes espera en la cola. Esc o «Parar» corta la respuesta.' : 'Intro para enviar · Mayús + Intro para una línea nueva. El IT Manager propone y tú decides: no se crea nada hasta que lo apruebas.';
        if (hint.textContent !== h1) hint.textContent = h1;
      }
      function restoreDraft() {
        input.value = drafts.get(draftKey()) || '';
        autogrow(); paintComposer();
      }
      function focusInput() {
        const a = document.activeElement;
        if (!alive || !shell.isConnected) return;
        if (a && a !== document.body && a !== input && !shell.contains(a)) return;
        if (a && (a === search)) return;
        input.focus();
      }

      /* ---------- cabecera y avisos ---------- */
      async function loadInfo(pid, fresh) {
        const key = pid || '';
        if (!fresh && infoCache.has(key)) return infoCache.get(key);
        const info = await api('chat/info' + (pid ? '?project_id=' + encodeURIComponent(pid) : '')).catch(() => ({ demo: false, manager: null, connectors: [], login_needed: false }));
        infoCache.set(key, info);
        return info;
      }
      async function syncInfo(fresh) {
        const pid = convPid();
        const info = await loadInfo(pid, fresh);
        if (!alive || pid !== convPid()) return info;
        S.info = info;
        paintHead(); paintBanners();
        paintThread(true);
        return info;
      }

      let headKey = null, headInfo = null, listActive;
      function paintHead() {
        const cv = S.ctxv || {};
        const key = (S.conv ? S.conv.id + '|' + S.conv.title + '|' + (S.conv.model || '') : '') + '|' + convPid() + '|' + cv.percent + '|' + cv.tokens + '|' + (cv.breakdown ? cv.breakdown.conversation : '');
        if (key === headKey && headInfo === S.info) return;
        headKey = key; headInfo = S.info;
        const info = S.info || {};
        const m = info.manager || { id: 'it-manager', name: 'IT Manager' };
        const pid = convPid();
        const conns = info.connectors || [];
        const toggle = ui.iconBtn('chat', { title: 'Conversaciones', onclick: () => shell.classList.toggle('list-open') });
        toggle.classList.add('cv-toggle');
        headBox.replaceChildren(...[
          toggle,
          ui.avatar(m),
          h('div', { class: 'grow' },
            h('div', { class: 'cv-who' }, m.name || 'IT Manager', m.title ? h('span', { class: 'muted' }, ' · ' + m.title) : null),
            h('div', { class: 'cv-sub ellipsis' }, S.conv && S.conv.title ? S.conv.title : 'Cuéntame lo que necesitas, con tus palabras.')),
          h('span', { class: 'cv-chip', title: 'Proyecto de esta conversación' }, icon('flag', 13), pid ? TM.projectName(pid) : 'General'),
          conns.length ? h('span', { class: 'cv-chip opt', title: 'Puede consultar: ' + conns.map((c) => c.name).join(', ') }, icon('plug', 13), conns.length === 1 ? conns[0].name : conns.length + ' sistemas') : null,
          conns.length && info.auto_write ? h('span', { class: 'cv-chip warn opt', title: 'El IT Manager puede hacer cambios en estos sistemas' }, icon('bolt', 13), 'Puede hacer cambios') : null,
          S.conv ? meter() : null,
          menuBtn(),
          S.conv ? ui.iconBtn('trash', { title: 'Borrar esta conversación', onclick: () => removeConv(S.conv) }) : null,
        ].filter(Boolean));
      }

      /* ---------- contexto: medidor, menú «⋯» y órdenes ---------- */
      // «Contexto: 42 %»: lo que ocupó la última respuesta (tokens reales de la llamada) frente a la ventana del modelo.
      function ctxTooltip(cv) {
        if (!cv || cv.percent == null) return 'Cuánto ocupa la conversación en la memoria de trabajo del IT Manager. Se sabrá con la primera respuesta.';
        const b = cv.breakdown || {};
        return [
          'Contexto: ' + fmtN(cv.tokens) + ' de ' + fmtN(cv.window) + ' tokens (' + cv.percent + ' %)' + (cv.estimated ? ', estimado' : ''),
          '· Instrucciones del IT Manager: ' + fmtN(b.system),
          '· Herramientas y Claude Code: ' + fmtN(b.tools),
          '· Conversación: ' + fmtN(b.conversation) + (cv.summarized ? ' (con lo antiguo resumido)' : ''),
          cv.warn ? 'Casi lleno: al pasar del 70 % se resume solo lo antiguo. Puedes hacerlo ya con /compact.' : 'Al pasar del 70 % se resume solo lo antiguo para seguir el hilo.',
        ].join('\n');
      }
      function meter() {
        const cv = S.ctxv || {};
        const pct = cv.percent;
        const bar = h('span', { class: 'cv-meter-bar' }, h('i', { style: 'width:' + Math.max(0, Math.min(100, pct || 0)) + '%' }));
        return h('button', { type: 'button', class: 'cv-chip cv-meter' + (cv.warn ? ' warn' : ''), title: ctxTooltip(cv), 'aria-label': 'Contexto: ' + (pct == null ? 'sin datos todavía' : pct + ' %') + '. Ver el desglose',
          onclick: () => runCommand('context') }, bar, 'Contexto: ' + (pct == null ? '—' : pct + ' %'));
      }
      let menuEl = null;
      function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; document.removeEventListener('mousedown', outside, true); } }
      function outside(e) { if (menuEl && !menuEl.contains(e.target) && !(e.target.closest && e.target.closest('.cv-menu-btn'))) closeMenu(); }
      function menuBtn() {
        const b = ui.iconBtn('more', { title: 'Más: resumir, contexto nuevo, modelo, coste…', onclick: () => toggleMenu(b) });
        b.classList.add('cv-menu-btn');
        b.setAttribute('aria-haspopup', 'menu');
        return b;
      }
      function toggleMenu(b) {
        if (menuEl) { closeMenu(); return; }
        menuEl = h('div', { class: 'cv-menu', role: 'menu', onkeydown: (e) => {
          if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); b.focus(); }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const items = [...menuEl.querySelectorAll('button')];
            const i = items.indexOf(document.activeElement);
            items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
          }
        } }, COMMANDS.map((c) => h('button', { type: 'button', class: 'cv-menu-i', role: 'menuitem', title: c.hint,
          onclick: () => { closeMenu(); runCommand(c.name, '', { ask: true }); } }, h('span', { class: 'cv-menu-ic' }, icon(c.icon, 15)), h('span', { class: 'grow' }, h('b', null, c.label), h('span', null, '/' + c.name)))));
        headBox.append(menuEl);
        document.addEventListener('mousedown', outside, true);
        const first = menuEl.querySelector('button');
        if (first) first.focus();
      }

      const needConv = () => {
        if (S.conv) return true;
        TM.toast('Esta conversación aún no ha empezado: escribe primero un mensaje', { kind: 'bad' });
        return false;
      };
      const convApi = (path, o) => api('chat/' + encodeURIComponent(S.conv.id) + '/' + path, o);
      /** Ejecuta una orden («compact», «clear»…). `arg`: lo que va detrás (p. ej. las instrucciones de /compact). */
      async function runCommand(name, arg = '', o = {}) {
        closeMenu();
        if (name === 'help') return showHelp();
        if (!needConv()) return;
        const id = S.conv.id;
        const busyMsg = 'El IT Manager está respondiendo: espera a que termine o páralo';
        try {
          if (name === 'compact') {
            if (thinking()) { TM.toast(busyMsg, { kind: 'bad' }); return; }
            // Escrita («/compact» o «/compact céntrate en…») se hace ya; desde el menú se puede decir en qué centrarse.
            const focus = arg || (!o.ask ? '' : await TM.ask('En qué centrarse (opcional)', { title: 'Resumir la conversación', sub: 'Lo antiguo se resume para seguir el hilo con menos contexto. Los mensajes siguen aquí; al IT Manager le llega su resumen.', placeholder: 'Por ejemplo: las decisiones sobre Intune', required: false, ok: 'Resumir' }));
            if (focus === null) return;
            TM.toast('Resumiendo la conversación…');
            const d = await convApi('compact', { method: 'POST', body: { instructions: focus || '' } });
            if (!alive || !S.conv || S.conv.id !== id) return;
            S.sig = ''; applyData(d);
            TM.toast(d.compacted ? 'Conversación resumida para seguir el hilo' : 'Todavía no hay nada que resumir', { kind: d.compacted ? 'ok' : '' });
          } else if (name === 'clear') {
            if (thinking()) { TM.toast(busyMsg, { kind: 'bad' }); return; }
            if (!(await TM.confirm('El IT Manager dejará de ver lo anterior de esta conversación y empezará de cero. Los mensajes se siguen viendo aquí, con una raya.', { title: 'Contexto nuevo', ok: 'Empezar de cero' }))) return;
            const d = await convApi('clear', { method: 'POST' });
            if (!alive || !S.conv || S.conv.id !== id) return;
            S.sig = ''; applyData(d);
            TM.toast('Contexto nuevo: el IT Manager empieza de cero', { kind: 'ok' });
          } else if (name === 'context' || name === 'cost') {
            const r = await convApi('context');
            if (!alive) return;
            if (name === 'context') showContext(r); else showCost(r);
          } else if (name === 'model') {
            await chooseModel();
          }
        } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      }
      function kv(label, value, note) {
        return h('div', { class: 'cv-kv' }, h('span', null, label), h('b', null, value), note ? h('span', { class: 'muted small' }, note) : null);
      }
      function showContext(r) {
        const cv = r.context || {};
        const b = cv.breakdown || {};
        const parts = cv.percent == null ? h('p', { class: 'muted' }, 'Aún no hay datos: se sabrá con la primera respuesta del IT Manager.') : h('div', { class: 'cv-kvs' },
          h('div', { class: 'cv-meter-big' + (cv.warn ? ' warn' : '') }, h('i', { style: 'width:' + cv.percent + '%' })),
          kv('Ocupado', fmtN(cv.tokens) + ' de ' + fmtN(cv.window) + ' tokens', cv.percent + ' %' + (cv.estimated ? ' · estimado' : ' · de la última respuesta')),
          kv('Instrucciones del IT Manager', fmtN(b.system)),
          kv('Herramientas y Claude Code', fmtN(b.tools), cv.mcp_tools != null ? cv.mcp_tools + ' herramientas de sistemas cargadas' : null),
          kv('Conversación', fmtN(b.conversation), cv.summarized ? 'lo antiguo va resumido' : cv.recent_messages + ' mensajes'));
        return TM.modal({ title: 'Contexto de la conversación', sub: 'Lo que el IT Manager tiene delante al responder. Al pasar del 70 % se resume solo lo antiguo.', cancel: false,
          body: h('div', null, parts, cv.cleared ? h('p', { class: 'muted small' }, 'Esta conversación tiene un contexto nuevo (/clear): lo anterior no cuenta.') : null),
          actions: [{ label: 'Resumir ahora', run: () => { setTimeout(() => runCommand('compact', '', { ask: true }), 0); return true; } }, { label: 'Cerrar', primary: true, run: () => true }] });
      }
      function showCost(r) {
        const c = r.cost || {};
        const sub = c.billing === 'subscription' ? 'Con la suscripción de Claude no se paga por llamada: el coste es el equivalente en pago por uso.' : 'Lo que llevan gastado las respuestas y los resúmenes de esta conversación.';
        return TM.modal({ title: 'Tokens y coste', sub, cancel: false, body: h('div', { class: 'cv-kvs' },
          kv('Llamadas al modelo', fmtN(c.calls)),
          kv('Tokens de entrada', fmtN(c.input_tokens)),
          kv('Tokens de salida', fmtN(c.output_tokens)),
          kv('Coste', (c.cost_usd || 0).toLocaleString('es-ES', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }))),
        actions: [{ label: 'Cerrar', primary: true, run: () => true }] });
      }
      async function chooseModel() {
        const info = S.info || (await loadInfo(convPid()));
        const models = info.models || [{ id: '', label: 'El de la instalación' }];
        const sel = ui.select(models.map((m) => ({ value: m.id, label: m.label })), S.conv.model || '');
        const r = await TM.modal({ title: 'Modelo de esta conversación', sub: info.models_enabled ? 'Solo para esta conversación. Los demás chats y los agentes no cambian.' : 'En modo demostración no cambia nada: hace falta tener agentes reales.',
          body: ui.field('Modelo', sel), actions: [{ label: 'Guardar', primary: true, run: () => sel.value }] });
        if (r === null || r === undefined || !S.conv) return;
        const d = await convApi('model', { method: 'PUT', body: { model: r } });
        S.conv = { ...S.conv, model: d.model };
        paintHead();
        TM.toast(d.model ? 'Esta conversación usará ' + d.model : 'Esta conversación usará el modelo de la instalación', { kind: 'ok' });
      }
      function showHelp() {
        return TM.modal({ title: 'Órdenes del chat', sub: 'Escribe «/» en el cuadro de mensaje para verlas, o usa el menú «⋯» de arriba.', cancel: false,
          body: h('div', { class: 'cv-kvs' }, COMMANDS.map((c) => kv('/' + c.name + (c.args ? ' ' + c.args : ''), c.label, c.hint))),
          actions: [{ label: 'Cerrar', primary: true, run: () => true }] });
      }

      /* autocompletado al escribir «/» */
      const slashBox = h('div', { class: 'cv-slash', role: 'listbox', hidden: true, 'aria-label': 'Órdenes del chat' });
      composer.querySelector('.cv-box').append(slashBox);
      let slashIdx = 0, slashList = [];
      function slashMatches() {
        const v = input.value;
        const m = /^\/(\S*)$/.exec(v);
        if (!m) return [];
        const q = m[1].toLowerCase();
        return COMMANDS.filter((c) => c.name.startsWith(q) || c.label.toLowerCase().includes(q));
      }
      function paintSlash() {
        slashList = slashMatches();
        slashBox.hidden = !slashList.length;
        if (!slashList.length) { slashBox.replaceChildren(); return; }
        slashIdx = Math.min(slashIdx, slashList.length - 1);
        slashBox.replaceChildren(...slashList.map((c, i) => h('button', { type: 'button', class: 'cv-slash-i' + (i === slashIdx ? ' on' : ''), role: 'option', 'aria-selected': String(i === slashIdx),
          onmousedown: (e) => e.preventDefault(), onclick: () => pickSlash(c) },
        h('code', null, '/' + c.name), c.args ? h('span', { class: 'cv-slash-a' }, c.args) : null, h('span', { class: 'grow' }, c.label))));
      }
      function pickSlash(c) {
        slashBox.hidden = true;
        if (c.args) { input.value = '/' + c.name + ' '; drafts.set(draftKey(), input.value); autogrow(); paintComposer(); input.focus(); return; }
        input.value = ''; drafts.delete(draftKey()); autogrow(); paintComposer();
        runCommand(c.name);
      }
      /** ¿Es una orden? Devuelve { name, arg } o null (un texto que empieza por «/» pero no es una orden se envía tal cual). */
      function parseCommand(text) {
        const m = /^\/([a-záéíóú]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
        if (!m) return null;
        const c = COMMANDS.find((x) => x.name === m[1].toLowerCase());
        if (c) return { name: c.name, arg: (m[2] || '').trim() };
        return m[2] ? null : { unknown: m[1] };
      }

      function paintBanners() {
        const info = S.info || {};
        const out = [];
        if (info.login_needed && TM.claudeAuth) {
          if (!lastIsAuthCard()) out.push(TM.claudeAuth.card({ canFix: TM.isAdmin(), paused: true, compact: true, onBack: autoRetry }));
        } else if (info.login_needed) {
          out.push(ui.notice(h('div', null, h('b', null, 'Claude Code no tiene la sesión iniciada en este equipo. '), 'Hasta que entres, el IT Manager y los agentes no pueden trabajar.', h('div', { class: 'cv-login' }, loginControl())), 'warn', { icon: 'lock' }));
        }
        if (info.demo) {
          out.push(ui.notice(h('div', null, h('b', null, 'Modo demostración: '), 'respuestas de ejemplo. Para que el IT Manager razone de verdad hacen falta agentes reales.'), 'blue',
            { icon: 'spark', action: TM.isAdmin() ? ui.btn('Activarlos', { small: true, onclick: () => TM.go('entorno') }) : null }));
        }
        bannerBox.replaceChildren(...out);
        bannerBox.hidden = !out.length;
      }

      function loginControl() {
        if (!TM.isAdmin()) return h('span', { class: 'small' }, 'Pide a un administrador que inicie sesión, o ejecuta ', h('code', null, 'claude auth login'), ' en una terminal de este equipo.');
        const note = h('span', { class: 'small cv-note' });
        const loggedIn = async () => { const i = await syncInfo(true); return !i.login_needed; };
        const check = ui.btn('Ya he entrado: comprobar', { small: true, ghost: true, onclick: async () => {
          if (await loggedIn()) TM.toast('Claude Code ya tiene la sesión iniciada', { kind: 'ok' });
          else note.textContent = 'Todavía no hay sesión. Termina de entrar en el navegador y, si te lo pide, pega el código en la ventana.';
        } });
        const go = ui.btn('Iniciar sesión en Claude', { small: true, primary: true, onclick: async () => {
          await api('system/claude-login', { method: 'POST' });
          note.textContent = 'Se ha abierto una ventana y tu navegador: entra con tu cuenta de Claude. Esto se actualiza solo.';
          (async () => {
            for (let i = 0; i < 60; i++) { // hasta 5 minutos
              await new Promise((r) => setTimeout(r, 5000));
              if (!alive || !note.isConnected) return;
              if (await loggedIn().catch(() => false)) { TM.toast('Sesión iniciada: los agentes ya pueden trabajar', { kind: 'ok' }); return; }
            }
            if (note.isConnected) note.textContent = 'No he visto la sesión iniciada. Si ya has entrado, pulsa «Ya he entrado: comprobar».';
          })();
        } });
        return h('span', { class: 'row wrap', style: 'gap:8px;margin-top:8px' }, go, check, note);
      }

      /* ---------- lista de conversaciones ---------- */
      async function loadList() {
        try { S.list = await api('chat'); S.listErr = null; } catch (e) { S.listErr = e.message; }
      }
      function paintList() {
        const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
        const q = norm(S.q.trim());
        const rows = S.list.filter((c) => !q || norm(c.title).includes(q));
        const kids = [];
        if (S.listErr) kids.push(h('div', { class: 'cv-list-note bad' }, S.listErr));
        else if (!S.list.length) kids.push(h('div', { class: 'cv-list-note' }, 'Aún no hay conversaciones. Escribe a la derecha para empezar.'));
        else if (!rows.length) kids.push(h('div', { class: 'cv-list-note' }, 'Nada coincide con «' + S.q.trim() + '».'));
        const day = 86400000;
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const groupOf = (ms) => (ms >= today.getTime() ? 'Hoy' : ms >= today.getTime() - day ? 'Ayer' : ms >= today.getTime() - 6 * day ? 'Esta semana' : ms >= today.getTime() - 29 * day ? 'Este mes' : 'Antes');
        let g = null;
        for (const c of rows) {
          const gg = groupOf(c.updated_at || c.created_at || 0);
          if (gg !== g) { g = gg; kids.push(h('div', { class: 'cv-group' }, g)); }
          kids.push(convItem(c));
        }
        listBox.replaceChildren(...kids);
        listActive = S.conv ? S.conv.id : null;
      }
      function convItem(c) {
        const on = S.conv && S.conv.id === c.id;
        const pname = c.project_id && c.project_id !== state.project ? TM.projectName(c.project_id) : '';
        return h('div', { class: 'cv-item' + (on ? ' on' : ''), title: c.title, role: 'button', tabindex: '0',
          onclick: () => { shell.classList.remove('list-open'); if (!on) openConversation(c.id); },
          onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); openConversation(c.id); } } },
        h('div', { class: 'grow' },
          h('div', { class: 'cv-item-t ellipsis' }, c.title || 'Nueva conversación'),
          h('div', { class: 'cv-item-s ellipsis' }, c.status === 'thinking' ? [h('span', { class: 'cv-live' }), 'Respondiendo…'] : TM.ago(c.updated_at), pname ? ' · ' + pname : '')),
        h('button', { class: 'cv-del', type: 'button', title: 'Borrar la conversación', 'aria-label': 'Borrar la conversación', onclick: (e) => { e.stopPropagation(); removeConv(c); } }, icon('trash', 14)));
      }

      /* ---------- abrir, nueva, borrar ---------- */
      function applyData(d) {
        S.conv = d.conversation; S.messages = d.messages || []; S.actions = d.actions || []; S.tool_calls = d.tool_calls || [];
        S.queue = d.queue || []; S.queuePaused = !!d.queue_paused;
        S.markers = d.markers || []; S.ctxv = d.context || null;
        if (d.live) S.live = { seq: Math.max(S.live.seq, d.live.seq || 0), text: d.live.text || '', activity: d.live.activity || '', turn_id: d.live.turn_id || null };
        paintHead(); paintThread(); paintComposer(); paintQueue();
        speakAnswer();
        convAnswer();
        followLive();
        let changed = listActive !== S.conv.id;
        const i = S.list.findIndex((c) => c.id === S.conv.id);
        if (i >= 0 && (S.list[i].status !== S.conv.status || S.list[i].title !== S.conv.title)) { S.list[i] = { ...S.list[i], status: S.conv.status, title: S.conv.title }; changed = true; }
        if (changed) paintList();
      }

      // Si lo último lo preguntaste hablando, la respuesta (si es muy corta) se lee en voz alta al llegar.
      function speakAnswer() {
        if (!S.speakFor || !S.conv || S.speakFor.conv !== S.conv.id || S.conv.status === 'thinking') return;
        const after = S.messages.slice(S.speakFor.from);
        const lastUser = after.map((m) => m.role).lastIndexOf('user');
        const answer = after.slice(lastUser + 1).reverse().find((m) => m.role === 'assistant');
        S.speakFor = null;
        if (answer && !answer.is_error && alive && V) V.speakReply(answer.body);
      }

      async function openConversation(id, o = {}) {
        if (CM.on && (!S.conv || S.conv.id !== id)) convExit();
        const my = ++S.seq;
        S.loadingConv = true;
        inner.replaceChildren(ui.loading('Abriendo la conversación…'));
        let d;
        try { d = await api('chat/' + encodeURIComponent(id)); }
        catch (e) {
          if (my !== S.seq || !alive) return;
          S.loadingConv = false;
          if (localStorage.getItem(LAST) === id) localStorage.removeItem(LAST);
          if (!o.quiet) TM.toast(e.status === 404 ? 'Esa conversación ya no existe' : e.message, { kind: 'bad' });
          newChat(false);
          return;
        }
        if (my !== S.seq || !alive) return;
        S.loadingConv = false; S.sig = ''; S.fails = 0;
        S.live = { seq: 0, text: '', activity: '', turn_id: null }; editingQ = null;
        applyData(d);
        localStorage.setItem(LAST, id);
        setHash(id);
        restoreDraft();
        thread.scrollTop = thread.scrollHeight;
        syncInfo();
        focusInput();
      }

      function newChat(focus) {
        if (CM.on && S.conv) convExit();
        S.seq++; S.loadingConv = false;
        S.conv = null; S.messages = []; S.actions = []; S.tool_calls = []; S.sig = ''; S.markers = []; S.ctxv = null;
        S.queue = []; S.queuePaused = false; S.live = { seq: 0, text: '', activity: '', turn_id: null }; paintQueue();
        shell.classList.remove('list-open');
        setHash(null);
        paintHead(); paintThread(true); paintList(); restoreDraft();
        syncInfo();
        if (focus) input.focus();
      }

      async function removeConv(c) {
        if (!(await TM.confirm('¿Borrar la conversación «' + (c.title || 'Nueva conversación') + '»? No se puede deshacer.', { ok: 'Borrar', danger: true, title: 'Borrar conversación' }))) return;
        try {
          await api('chat/' + encodeURIComponent(c.id), { method: 'DELETE' });
          drafts.delete(c.id);
          if (localStorage.getItem(LAST) === c.id) localStorage.removeItem(LAST);
          S.list = S.list.filter((x) => x.id !== c.id);
          if (S.conv && S.conv.id === c.id) newChat(false); else paintList();
          TM.toast('Conversación borrada', { kind: 'ok' });
        } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      }

      /* ---------- enviar ---------- */
      // Lo que se envía mientras el anterior aún va de camino espera aquí y sale justo detrás (el servidor lo encola si toca).
      const backlog = [];
      async function send(raw, o = {}) {
        const text = String(raw || '').trim();
        if (!text || S.loadingConv) { if (o.voice) convSettle(null); return; }
        // «/compact», «/clear»…: se ejecutan aquí, no se envían al IT Manager.
        const cmd = text.startsWith('/') ? parseCommand(text) : null;
        if (cmd) {
          slashBox.hidden = true;
          if (cmd.unknown) { TM.toast('No conozco la orden /' + cmd.unknown + '. Escribe /help para ver las que hay.', { kind: 'bad' }); return; }
          input.value = ''; drafts.delete(draftKey()); autogrow(); paintComposer();
          runCommand(cmd.name, cmd.arg);
          return;
        }
        if (text.length > MAX) { TM.toast('El mensaje es demasiado largo (máximo ' + MAX + ' caracteres)', { kind: 'bad' }); return; }
        if (S.busy && o.voice) { convSettle(null); return; }
        if (S.busy) {
          backlog.push(text);
          input.value = ''; drafts.delete(draftKey()); autogrow(); paintComposer();
          return;
        }
        S.busy = true; paintComposer();
        const my = S.seq;
        const byVoice = voiceTyped; voiceTyped = false;
        S.speakFor = null;
        try {
          if (!S.conv) {
            const body = {};
            const pid = validProject(state.project);
            if (pid) body.project_id = pid;
            const d = await api('chat', { method: 'POST', body });
            if (my !== S.seq || !alive) return;
            drafts.delete('');
            S.conv = d.conversation; S.messages = []; S.actions = []; S.tool_calls = [];
            localStorage.setItem(LAST, S.conv.id);
            setHash(S.conv.id);
            S.list = [{ id: S.conv.id, title: S.conv.title, project_id: S.conv.project_id, status: 'thinking', created_at: S.conv.created_at, updated_at: Date.now() }, ...S.list];
          }
          if (byVoice && !o.voice) S.speakFor = { conv: S.conv.id, from: S.messages.length };
          if (o.voice) CM.waitFor = { conv: S.conv.id, from: S.messages.length };
          // Si está respondiendo, el mensaje va a la cola (lo decide el servidor): no se pinta como enviado.
          const toQueue = thinking() || S.queue.length > 0;
          if (!toQueue) {
            S.messages = [...S.messages, { id: 'pendiente', role: 'user', body: text, created_at: Date.now() }];
            S.conv = { ...S.conv, status: 'thinking' };
            S.live = { ...S.live, text: '', activity: 'Pensando…' };
          }
          input.value = ''; drafts.delete(S.conv.id); autogrow();
          paintHead(); paintThread(false, !toQueue); paintComposer();
          const d = await api('chat/' + encodeURIComponent(S.conv.id) + '/messages', { method: 'POST', body: o.voice ? { body: text, voice: true } : { body: text } });
          if (my !== S.seq || !alive) return;
          S.fails = 0;
          applyData(d);
          if (!toQueue) loadList().then(() => alive && paintList());
        } catch (e) {
          TM.toast(e.message, { kind: 'bad' });
          if (o.voice) convSettle(null);
          const rest = backlog.splice(0);
          if (my !== S.seq || !alive) return;
          if (!input.value) { input.value = [text, ...rest].join('\n\n'); if (S.conv) drafts.set(S.conv.id, input.value); autogrow(); }
          if (S.conv) {
            const d = await api('chat/' + encodeURIComponent(S.conv.id)).catch(() => null);
            if (my !== S.seq || !alive) return;
            if (d) applyData(d);
            else { S.messages = S.messages.filter((m) => m.id !== 'pendiente'); S.conv = { ...S.conv, status: 'idle' }; paintThread(true); }
          }
        } finally {
          S.busy = false;
          if (alive) paintComposer();
          if (alive && backlog.length && my === S.seq) send(backlog.shift());
        }
      }
      /* ---------- parar y la cola ---------- */
      async function stopReply() {
        if (!S.conv || !thinking() || S.live.activity === 'Parando…') return;
        const id = S.conv.id;
        S.live = { ...S.live, activity: 'Parando…' };
        paintLive(); paintComposer();
        try { await api('chat/' + encodeURIComponent(id) + '/stop', { method: 'POST' }); }
        catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      }
      async function queueCall(path, o, okText) {
        if (!S.conv) return;
        const id = S.conv.id;
        try {
          const r = await api('chat/' + encodeURIComponent(id) + '/' + path, o);
          if (!alive || !S.conv || S.conv.id !== id) return;
          if (r && Array.isArray(r.queue)) { S.queue = r.queue; if ('queue_paused' in r) S.queuePaused = !!r.queue_paused; paintQueue(); }
          if (okText) TM.toast(okText, { kind: 'ok' });
          followLive();
        } catch (e) {
          TM.toast(e.message, { kind: 'bad' });
          const d = await api('chat/' + encodeURIComponent(id)).catch(() => null);
          if (d && alive && S.conv && S.conv.id === id) applyData(d);
        }
      }
      const qPath = (q, extra) => 'queue/' + encodeURIComponent(q.id) + (extra || '');

      function paintQueue() {
        // Mientras editas uno, la cola no se redibuja (perderías lo que escribes); se pone al día al terminar.
        if (editingQ && S.queue.some((q) => q.id === editingQ)) return;
        editingQ = null;
        const n = S.queue.length;
        queueBox.hidden = !n;
        if (!n) { queueBox.replaceChildren(); return; }
        const head = h('div', { class: 'cv-queue-h' },
          h('span', null, S.queuePaused
            ? (n === 1 ? '1 mensaje en cola, en pausa: no se envía hasta que lo reanudes' : n + ' mensajes en cola, en pausa: no se envían hasta que los reanudes')
            : thinking() ? (n === 1 ? '1 mensaje en cola: se envía cuando termine' : n + ' mensajes en cola: se envían en orden cuando termine')
              : (n === 1 ? '1 mensaje en cola' : n + ' mensajes en cola')),
          S.queuePaused ? h('button', { class: 'cv-q-link', type: 'button', onclick: () => queueCall('resume', { method: 'POST' }) }, 'Reanudar') : null);
        queueBox.replaceChildren(head, ...S.queue.map((q, i) => queueChip(q, i)));
      }
      function queueChip(q, i) {
        const text = h('button', { class: 'cv-q-t', type: 'button', title: 'Pulsa para cambiar el texto' }, q.body);
        const now = h('button', { class: 'cv-q-b', type: 'button', title: thinking() ? 'Parar la respuesta y enviar este mensaje ya' : 'Enviar este mensaje ya',
          onclick: () => queueCall(qPath(q, '/now'), { method: 'POST' }) }, 'Enviar ahora');
        const del = h('button', { class: 'cv-q-x', type: 'button', title: 'Quitar de la cola', 'aria-label': 'Quitar de la cola',
          onclick: () => queueCall(qPath(q), { method: 'DELETE' }) }, icon('x', 13, 2));
        const el = h('div', { class: 'cv-q' }, h('span', { class: 'cv-q-n' }, String(i + 1)), text, now, del);
        text.onclick = () => editChip(q, el, text);
        return el;
      }
      function editChip(q, el, text) {
        editingQ = q.id;
        const box = h('textarea', { class: 'cv-q-in', rows: 1, maxlength: String(MAX), 'aria-label': 'Cambiar el mensaje en cola' });
        box.value = q.body;
        let done = false;
        const end = async (save) => {
          if (done) return;
          done = true;
          editingQ = null;
          const v = box.value.trim();
          if (save && v && v !== q.body) await queueCall(qPath(q), { method: 'PATCH', body: { body: v } });
          else paintQueue();
        };
        box.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); end(true); }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end(false); }
        });
        box.addEventListener('blur', () => end(true));
        box.addEventListener('input', () => { box.style.height = 'auto'; box.style.height = Math.min(box.scrollHeight, 140) + 'px'; });
        text.replaceWith(box);
        el.classList.add('editing');
        box.focus(); box.setSelectionRange(box.value.length, box.value.length);
        box.dispatchEvent(new Event('input'));
      }

      // Esc corta la respuesta (si no hay una ventana, un menú o un panel abiertos encima).
      const onKey = (e) => {
        if (e.key !== 'Escape' || e.defaultPrevented || !alive || !shell.isConnected || !thinking()) return;
        if (document.querySelector('.modal-wrap, .palette, .menu, .drawer')) return;
        e.preventDefault();
        stopReply();
      };
      document.addEventListener('keydown', onKey);
      // Modo conversación: Alt+C entra o sale, Alt+P pausa, Alt+M solo texto, Alt+X sale.
      const onConvKey = (e) => {
        if (!e.altKey || e.ctrlKey || e.metaKey || !alive || !shell.isConnected) return;
        if (document.querySelector('.modal-wrap, .palette')) return;
        const k = e.key.toLowerCase();
        if (k === 'c' && !convBtn.hidden) { e.preventDefault(); if (CM.on) convExit(); else convEnter(); }
        else if (CM.on && k === 'p') { e.preventDefault(); convPauseToggle(); }
        else if (CM.on && k === 'm') { e.preventDefault(); convMuteToggle(); }
        else if (CM.on && k === 'x') { e.preventDefault(); convExit(); }
      };
      document.addEventListener('keydown', onConvKey);

      async function retryLast() {
        if (!S.conv) return;
        const id = S.conv.id;
        try {
          const d = await api('chat/' + encodeURIComponent(id) + '/retry', { method: 'POST' });
          if (!alive || !S.conv || S.conv.id !== id) return;
          S.sig = ''; applyData(d);
        } catch (e) {
          // Versiones sin reintento en el servidor o algo raro: se vuelve a enviar la pregunta, como antes.
          if (e.status === 404 || e.status === 405) { const last = [...S.messages].reverse().find((m) => m.role === 'user'); if (last) send(last.body); }
          else TM.toast(e.message, { kind: 'bad' });
        }
      }
      // ¿Lo último es la tarjeta «La sesión de Claude ha caducado»? Entonces, al volver a conectar, se repite la pregunta sola.
      function lastIsAuthCard() { const m = S.messages[S.messages.length - 1]; return !!(m && m.role === 'assistant' && m.kind === 'auth_expired' && m.meta && m.meta.scope === 'runtime'); }
      function autoRetry() { if (alive && S.conv && !thinking() && lastIsAuthCard()) retryLast(); }
      const offAuthBack = TM.claudeAuth ? TM.claudeAuth.onBack(() => { infoCache.clear(); syncInfo(true); autoRetry(); }) : () => {};

      /* ---------- pedir otra cosa ---------- */
      // En la misma tarjeta: lo que escribas sigue la conversación y el IT Manager lo vuelve a estudiar.
      function redirectIn(a, row) {
        if (!row) return;
        const box = Inbox.redirectBox({
          who: 'el IT Manager',
          onCancel: () => { box.replaceWith(row); },
          onSend: async (text) => {
            const r = await api('chat/actions/' + encodeURIComponent(a.id) + '/redirect', { method: 'POST', body: { text } });
            const k = S.actions.findIndex((x) => x.id === a.id);
            if (k >= 0) S.actions[k] = r;
            TM.emit('change');
            if (S.conv) { const d = await api('chat/' + encodeURIComponent(S.conv.id)).catch(() => null); if (d && alive && S.conv && d.conversation.id === S.conv.id) { S.sig = ''; applyData(d); } }
            else paintThread(true);
          },
        });
        row.replaceWith(box);
        box.focusInput();
      }

      /* ---------- aprobar o descartar ---------- */
      async function runAction(a, verb) {
        if (verb === 'apply') { S.running.add(a.id); paintThread(true); }
        try {
          const r = await api('chat/actions/' + encodeURIComponent(a.id) + '/' + verb, { method: 'POST' });
          const k = S.actions.findIndex((x) => x.id === a.id);
          if (k >= 0) S.actions[k] = r;
          S.running.delete(a.id);
          paintThread(true);
          if (verb === 'dismiss') { TM.done('Propuesta descartada', a.id); return; }
          if (a.kind === 'create_agent') {
            TM.toast('Nuevo especialista en el equipo', { kind: 'ok' });
            await TM.loadBase().catch(() => {});
            // sus tareas pendientes en esta conversación pasan a ser suyas
            if (S.conv) { const d = await api('chat/' + encodeURIComponent(S.conv.id)).catch(() => null); if (d && alive && S.conv && d.conversation.id === S.conv.id) { S.sig = ''; applyData(d); } }
          } else if (a.kind === 'create_tickets') {
            TM.toast(r.result && r.result.started ? 'Tareas creadas: el equipo ya está trabajando' : 'Tareas creadas', { kind: 'ok', action: { label: 'Ver', run: () => TM.go('tablero') } });
          } else if (a.kind === 'time_impute') {
            TM.toast(r.status === 'applied' ? 'Imputado' : 'No se pudo imputar' + (r.error ? ': ' + r.error : ''), { kind: r.status === 'applied' ? 'ok' : 'bad', action: { label: 'Calendario', run: () => TM.go('tiempo', 'calendario') } });
          } else if (a.kind === 'connector_call') {
            TM.toast(r.status === 'applied' ? 'Cambio hecho' : 'No se pudo hacer el cambio' + (r.error ? ': ' + r.error : ''), { kind: r.status === 'applied' ? 'ok' : 'bad' });
          } else {
            TM.toast('Evaluación en marcha', { kind: 'ok', action: r.result && r.result.review_id ? { label: 'Ver', run: () => TM.go('disenos', r.result.review_id) } : null });
          }
          TM.emit('change');
        } catch (e) {
          TM.toast(e.message, { kind: 'bad' });
        } finally {
          if (S.running.delete(a.id) && alive) paintThread(true);
        }
      }

      /* ---------- el hilo ---------- */
      function signature() {
        return [S.conv ? S.conv.id : '', S.conv ? S.conv.status : '', S.messages.map((m) => m.id).join(','), S.actions.map((a) => a.id + ':' + a.status).join(','),
          S.tool_calls.map((t) => t.id + ':' + (t.message_id || '')).join(','), [...S.running].join(','), S.info ? 1 : 0, S.markers.map((x) => x.id).join(',')].join('|');
      }

      function paintThread(force, toBottom) {
        const sig = signature();
        if (!force && sig === S.sig) return;
        S.sig = sig;
        const near = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 140;
        // lo que la persona había desplegado sigue desplegado
        const opened = new Set([...inner.querySelectorAll('details[data-k]')].filter((d) => d.open).map((d) => d.dataset.k));
        const kids = [];
        if (!S.messages.length && !thinking()) kids.push(welcome());
        const lastIdx = S.messages.length - 1;
        // Las marcas (dónde se resumió o se empezó un contexto nuevo) van entre los mensajes, por su hora.
        const marks = [...S.markers];
        S.messages.forEach((m, i) => {
          while (marks.length && marks[0].created_at <= m.created_at) kids.push(markEl(marks.shift()));
          kids.push(m.role === 'user' ? userMsg(m) : botMsg(m, i === lastIdx));
        });
        for (const x of marks) kids.push(markEl(x));
        thinkEl = null;
        if (thinking()) kids.push(thinkingMsg());
        inner.replaceChildren(...kids);
        inner.querySelectorAll('details[data-k]').forEach((d) => { if (opened.has(d.dataset.k)) d.open = true; });
        if (toBottom === 'instant') thread.scrollTop = thread.scrollHeight;
        else if (near || toBottom) requestAnimationFrame(() => thread.scrollTo({ top: thread.scrollHeight, behavior: 'smooth' }));
      }

      function welcome() {
        const info = S.info || {};
        const pid = convPid();
        const conns = info.connectors || [];
        return h('div', { class: 'cv-welcome' },
          h('div', { class: 'cv-orb' }, icon('spark', 26, 1.6)),
          h('h1', null, '¿En qué te ayudo?'),
          h('p', null, 'Soy tu IT Manager. Cuéntame lo que necesitas con tus palabras: puedo diseñar una solución, planificar un proyecto y repartir el trabajo entre el equipo.'),
          h('p', { class: 'muted' }, pid ? 'Trabajamos en el proyecto «' + TM.projectName(pid) + '».' : 'No hay proyecto elegido: hablaremos en general.'),
          conns.length ? h('p', { class: 'muted' }, 'Puedo consultar tus sistemas: ' + conns.map((c) => c.name).join(', ') + '.')
            : TM.isAdmin() ? h('p', { class: 'muted' }, 'Para que consulte tus sistemas (Microsoft 365, CMDB, Docs…), conéctalos en ', h('a', { onclick: () => TM.go('integraciones') }, 'Integraciones'), '.') : null,
          h('div', { class: 'cv-sugs' }, SUGGESTIONS.map((x) => h('button', { type: 'button', class: 'cv-sug', onclick: () => {
            input.value = x.text; drafts.set(draftKey(), input.value); autogrow(); paintComposer();
            input.focus(); input.setSelectionRange(input.value.length, input.value.length);
          } }, h('span', { class: 'cv-sug-i' }, icon(x.icon, 16)), h('span', { class: 'grow' }, h('b', null, x.title), h('span', null, x.hint))))));
      }

      function markEl(x) {
        const d = x.detail || {};
        const compact = x.kind === 'compact';
        const text = compact ? 'Conversación resumida para seguir el hilo' : 'Contexto nuevo: el IT Manager no ve lo de arriba';
        const why = compact
          ? (d.auto ? (d.reason === 'demasiado_largo' ? 'Se resumió sola porque no cabía todo.' : 'Se resumió sola porque la conversación ocupaba mucho.') : 'La resumiste con /compact' + (d.focus ? ', centrada en «' + d.focus + '»' : '') + '.')
            + ' Los mensajes de arriba siguen aquí; al IT Manager le llega su resumen.'
          : 'Con /clear: lo de arriba se sigue viendo, pero el IT Manager empieza de cero.';
        return h('div', { class: 'cv-mark ' + x.kind, role: 'separator', title: why + ' (' + timeOf(x.created_at) + ')' },
          h('span', { class: 'cv-mark-t' }, icon(compact ? 'list' : 'refresh', 13), text));
      }

      function userMsg(m) {
        return h('div', { class: 'cv-msg user' + (m.id === 'pendiente' ? ' pending' : '') },
          h('div', { class: 'cv-col' },
            h('div', { class: 'cv-bubble selectable' }, m.body),
            h('div', { class: 'cv-meta' }, m.id === 'pendiente' ? 'Enviando…' : timeOf(m.created_at))));
      }

      function toolCalls(calls, live, key) {
        const systems = new Set(calls.map((t) => t.connector_name)).size;
        const summary = systems + (systems === 1 ? ' sistema' : ' sistemas') + ' · ' + calls.length + (calls.length === 1 ? ' consulta' : ' consultas');
        const tone = { ok: ['ok', 'correcta'], denied: ['warn', 'no permitida'], error: ['bad', 'con error'] };
        return h('details', { class: 'cv-tools', open: live || null, 'data-k': key || null },
          h('summary', null, icon('search', 13), h('span', null, live ? 'Consultando' : 'Lo que ha consultado'), h('span', { class: 'muted' }, summary), icon('down', 13)),
          h('div', { class: 'cv-tools-l' }, calls.map((t) => {
            const [tn, tl] = tone[t.status] || ['', t.status];
            const prev = t.status === 'ok' ? String(t.result_preview || '') : String(t.error || '');
            return h('div', { class: 'cv-tool' },
              h('div', { class: 'row', style: 'gap:8px' }, h('span', { class: 'cv-tool-n ellipsis' }, t.connector_name + ' › ' + t.tool), ui.badge(tl, tn)),
              prev ? h('div', { class: 'cv-tool-p mono selectable' }, prev.slice(0, 220) + (prev.length > 220 ? '…' : '')) : null);
          })));
      }

      // Pinta markdown en un contenedor sin rehacer lo que no ha cambiado: al escribir solo cambia el último bloque,
      // y así no parpadea ni se pierde lo que tengas seleccionado más arriba.
      function patchMd(target, text) {
        const fresh = ui.md(text);
        const a = [...target.childNodes], b = [...fresh.childNodes];
        b.forEach((n, i) => { if (!a[i]) target.append(n); else if (!a[i].isEqualNode(n)) a[i].replaceWith(n); });
        for (let i = b.length; i < a.length; i++) a[i].remove();
      }

      function botMsg(m, isLast) {
        const info = S.info || {};
        const mgr = info.manager || { id: 'it-manager', name: 'IT Manager' };
        const calls = S.tool_calls.filter((t) => t.message_id === m.id);
        const acts = S.actions.filter((a) => a.message_id === m.id);
        const col = h('div', { class: 'cv-col' });
        col.append(h('div', { class: 'cv-name' }, h('b', null, mgr.name || 'IT Manager'), h('span', { class: 'muted' }, timeOf(m.created_at))));
        if (calls.length) col.append(toolCalls(calls, false, 't' + m.id));
        if (m.is_error && m.kind === 'auth_expired' && m.meta && m.meta.scope === 'runtime' && TM.claudeAuth) {
          // La sesión de Claude ha caducado: no es un error que haya que leer, es algo que hay que hacer (volver a entrar).
          if (isLast && !thinking()) col.append(TM.claudeAuth.card({ canFix: TM.isAdmin(), onRetry: () => retryLast(), onBack: autoRetry }));
          else col.append(h('div', { class: 'cv-bubble muted small' }, icon('lock', 14), h('div', { class: 'grow' }, 'La sesión de Claude había caducado y no pude responder.')));
        } else if (m.is_error) {
          col.append(h('div', { class: 'cv-bubble bad selectable' }, icon('x', 14), h('div', { class: 'grow' }, m.body)));
          if (isLast && !thinking()) col.append(h('div', { class: 'cv-acts-row' }, ui.btn('Reintentar', { small: true, icon: 'refresh', onclick: () => retryLast() })));
        } else {
          // De un vistazo: el panel de la respuesta (si lo tiene) y, si el texto es largo, plegado debajo.
          if (m.panel && TM.panel) col.append(TM.panel.box({ panel: m.panel, source: m.panel_source, ctx: { reply: (text) => { input.value = text; input.dispatchEvent(new Event('input')); input.focus(); } } }));
          // La vista de la respuesta (bloque vista): piezas del catálogo, validadas otra vez al dibujar.
          if (m.vista && TM.vista) col.append(TM.vista.inline(m.vista));
          if (m.body) {
            const body = ui.md(m.body);
            body.classList.add('cv-md');
            if (m.panel && TM.panel && m.body.length > 600) {
              const chev = icon('chev', 13); chev.classList.add('chev');
              col.append(h('details', { class: 'pn-fold', 'data-k': 'pn' + m.id }, h('summary', null, chev, 'Ver el texto completo'), h('div', { class: 'pn-fold-b' }, body)));
            } else col.append(body);
          }
          if (m.interrupted) col.append(h('div', { class: 'cv-cut', title: 'Paraste esta respuesta antes de que terminara' }, '(interrumpido)'));
        }
        // Un conector cuya conexión ha caducado: la respuesta siguió sin él; aquí, el botón para volver a conectarlo.
        if (m.kind === 'auth_expired' && m.meta && m.meta.scope === 'connector' && TM.claudeAuth && isLast) for (const c of (m.meta.connectors || [])) col.append(TM.claudeAuth.connectorCard(c));
        for (const a of acts) col.append(actionCard(a));
        if (!m.is_error) {
          const copy = h('button', { class: 'cv-tool-btn', type: 'button', title: 'Copiar la respuesta', onclick: async () => {
            try {
              await copyText(m.body);
              copy.replaceChildren(icon('check', 14), 'Copiado'); copy.classList.add('done');
              setTimeout(() => { copy.replaceChildren(icon('copy', 14), 'Copiar'); copy.classList.remove('done'); }, 1600);
            } catch { TM.toast('No se ha podido copiar', { kind: 'bad' }); }
          } }, icon('copy', 14), 'Copiar');
          // «Hazme un panel» en las respuestas largas que no lo traen (una llamada pequeña; se guarda).
          const mk = !m.panel && TM.panel && String(m.body || '').length > 300 && S.conv
            ? TM.panel.makeBtn('chat', m.id, async () => { const d = await api('chat/' + encodeURIComponent(S.conv.id)); S.sig = ''; applyData(d); }) : null;
          col.append(h('div', { class: 'cv-msg-tools' }, copy, mk));
        }
        return h('div', { class: 'cv-msg bot' }, ui.avatar(mgr), col);
      }

      function thinkingMsg() {
        const info = S.info || {};
        const mgr = info.manager || { id: 'it-manager', name: 'IT Manager' };
        const live = S.tool_calls.filter((t) => !t.message_id);
        thinkEl = h('span', { class: 'cv-elapsed' });
        // Lo que lleva escrito (a trozos) y, debajo, una línea con lo que está haciendo.
        streamEl = h('div', { class: 'md selectable cv-md cv-stream' });
        patchMd(streamEl, S.live.text || '');
        streamEl.hidden = !S.live.text;
        activityEl = h('span', null, activityText(live));
        updateElapsed();
        return h('div', { class: 'cv-msg bot thinking' }, ui.avatar(mgr),
          h('div', { class: 'cv-col' },
            h('div', { class: 'cv-name' }, h('b', null, mgr.name || 'IT Manager')),
            live.length ? toolCalls(live, true) : null,
            streamEl,
            h('div', { class: 'cv-typing' }, h('span', { class: 'cv-dots' }, h('i'), h('i'), h('i')), activityEl, thinkEl)));
      }
      function activityText(live) {
        return S.live.activity || ((live || []).length ? 'Revisando lo que ha encontrado…' : 'Pensando…');
      }
      /** Solo lo que cambia mientras escribe: el texto y la línea de actividad (sin redibujar el hilo). */
      function paintLive() {
        if (!streamEl || !streamEl.isConnected) { paintThread(true); return; }
        const near = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 140;
        patchMd(streamEl, S.live.text || '');
        streamEl.hidden = !S.live.text;
        const a = activityText(S.tool_calls.filter((t) => !t.message_id));
        if (activityEl.textContent !== a) activityEl.textContent = a;
        if (near) thread.scrollTop = thread.scrollHeight;
      }
      function updateElapsed() {
        if (!thinkEl) return;
        const last = [...S.messages].reverse().find((m) => m.role === 'user');
        const s = last && last.created_at ? Math.max(0, Math.round((Date.now() - last.created_at) / 1000)) : 0;
        thinkEl.textContent = s >= 5 ? (s < 60 ? s + ' s' : Math.floor(s / 60) + ' min ' + String(s % 60).padStart(2, '0') + ' s') : '';
      }

      function actionCard(a) {
        const k = KIND[a.kind] || KIND.start_review;
        const p = a.payload || {};
        const res = a.result || {};
        const busy = S.running.has(a.id) || a.status === 'running';
        const body = [];
        const btns = [];
        let title = a.title;
        if (a.kind === 'create_tickets') {
          const ts = p.tickets || [];
          title = (ts.length === 1 ? '1 tarea' : ts.length + ' tareas') + ': ' + a.title;
          body.push(h('div', { class: 'cv-act-list' }, ts.map((t) => h('div', { class: 'cv-act-li' },
            t.assignee_id && !String(t.assignee_id).startsWith('nuevo:') ? ui.avatar(t.assignee_id, 'sm') : h('span', { class: 'cv-dot-empty' }),
            h('div', { class: 'grow' }, h('div', { class: 'ellipsis' }, t.title),
              h('div', { class: 'muted small ellipsis' }, !t.assignee_id ? 'Sin asignar' : String(t.assignee_id).startsWith('nuevo:') ? 'El nuevo especialista (aprueba antes su alta)' : agentName(t.assignee_id))),
            ui.badge(TM.PRIO[t.priority] || t.priority, TM.PRIO_TONE[t.priority] || '')))));
          if (a.status === 'applied') {
            const n = (res.ticket_ids || []).length;
            const wait = res.waiting || [];
            btns.push(h('span', { class: 'cv-ok' }, icon('check', 14), (n === 1 ? '1 tarea creada' : n + ' tareas creadas') + (res.started ? ' · el equipo ya está trabajando' : '')),
              // Trabajo de equipo: todo cuelga de un encargo con su ficha viva en Proyecto.
              res.work_id ? ui.btn('Ver proyecto', { small: true, icon: 'flag', title: res.work_name || 'El encargo en Proyecto', onclick: () => TM.go('proyecto', res.work_id) }) : null,
              ui.btn('Ver en el tablero', { small: true, ghost: true, onclick: () => TM.go('tablero') }));
            if (wait.length) body.push(h('div', { class: 'muted small' }, wait.length + (wait.length === 1 ? ' tarea no ha podido empezar: ' : ' tareas no han podido empezar: ') + (wait[0].reason || '')));
          }
        } else if (a.kind === 'create_agent') {
          body.push(h('div', { class: 'muted small' }, 'Especialista permanente · responde a ' + agentName(p.manager_id) + (p.department && TM.DEPT[p.department] ? ' · ' + TM.DEPT[p.department] : '')),
            h('details', { class: 'cv-more', 'data-k': a.id + '-0' }, h('summary', null, 'Qué hará'), h('div', { class: 'cv-pre selectable' }, p.role || '')));
          if (a.status === 'proposed') body.push(h('div', { class: 'muted small' }, 'Se añade al equipo de forma permanente (luego puedes editarlo o retirarlo). Lo aprueba un administrador. Las tareas que el IT Manager le haya propuesto aquí pasan a ser suyas.'));
          if (a.status === 'applied') btns.push(h('span', { class: 'cv-ok' }, icon('check', 14), 'Ya forma parte del equipo'), ui.btn('Ver en Equipo', { small: true, ghost: true, onclick: () => TM.go('equipo') }));
        } else if (a.kind === 'connector_call') {
          const args = Object.entries(p.arguments || {});
          // Qué va a pasar, en una frase; lo técnico, plegado en «Detalles».
          if (a.sentence) {
            body.push(h('div', { class: 'cv-act-sentence' }, a.sentence));
            if (a.for_whom) body.push(h('div', { class: 'muted small' }, 'Para: ' + a.for_whom));
            body.push(Inbox.rawDetails({ connector_name: p.connector_name, tool: p.tool, arguments: p.arguments }));
          } else {
            body.push(h('div', { class: 'muted small' }, 'Sistema: ' + (p.connector_name || '') + ' · Herramienta: ' + (p.tool || '')),
              args.length ? h('div', { class: 'cv-args' }, args.map(([key, v]) => h('div', { class: 'cv-arg' }, h('span', { class: 'muted' }, key), h('code', { class: 'selectable' }, typeof v === 'string' ? v : JSON.stringify(v)))))
                : h('div', { class: 'muted small' }, 'Sin argumentos'));
          }
          if (a.status === 'redirected' && a.note) body.push(h('div', { class: 'appr-note' }, h('b', null, 'Le pediste otra cosa: '), a.note));
          if (a.status === 'proposed') body.push(h('div', { class: 'muted small' }, 'Cambia algo en un sistema real. Lo aprueba un administrador o un responsable del proyecto.'));
          if (a.status === 'applied') {
            btns.push(h('span', { class: 'cv-ok' }, icon('check', 14), 'Hecho'));
            if (res.output) body.push(h('details', { class: 'cv-more', 'data-k': a.id + '-1' }, h('summary', null, 'Lo que respondió el sistema'), h('div', { class: 'cv-pre mono selectable' }, res.output)));
          }
          if (a.status === 'failed') body.push(h('div', { class: 'cv-err' }, 'No se pudo hacer: ' + (a.error || 'error desconocido')));
        } else {
          body.push(h('details', { class: 'cv-more', 'data-k': a.id + '-2' }, h('summary', null, 'Ver el diseño que se enviará'), ui.md(p.content || '')));
          if (p.budget_monthly != null) body.push(h('div', { class: 'muted small' }, 'Presupuesto mensual indicado: ' + p.budget_monthly));
          if (a.status === 'applied') btns.push(h('span', { class: 'cv-ok' }, icon('check', 14), 'Evaluación en marcha'), res.review_id ? ui.btn('Ver resultado', { small: true, ghost: true, onclick: () => TM.go('disenos', res.review_id) }) : null);
        }
        if (a.status === 'proposed' && !busy && a.kind === 'connector_call' && a.perm && TM.perm) {
          // Las tres respuestas (solo esta vez, no, recordar) con su ámbito, en la misma tarjeta.
          body.push(TM.perm.bar(a.perm, { onDone: async () => { const d = S.conv ? await api('chat/' + encodeURIComponent(S.conv.id)).catch(() => null) : null; if (d && alive && S.conv && d.conversation.id === S.conv.id) { S.sig = ''; applyData(d); } TM.emit('change'); }, labels: { once: 'Solo esta vez: ' + k.go.toLowerCase(), deny: 'No, descartar' } }));
          btns.push(ui.btn('Pedir otra cosa', { small: true, onclick: (e) => redirectIn(a, e.currentTarget.closest('.cv-act-b')) }));
        } else if (a.status === 'proposed' || busy) {
          const go = ui.btn(busy ? 'Haciéndolo…' : k.go, { small: true, primary: true, disabled: busy, onclick: () => runAction(a, 'apply') });
          if (busy) go.classList.add('busy');
          btns.unshift(go);
          if (!busy && a.kind === 'connector_call') btns.push(ui.btn('Pedir otra cosa', { small: true, onclick: (e) => redirectIn(a, e.currentTarget.closest('.cv-act-b')) }));
          if (!busy) btns.push(ui.btn('Descartar', { small: true, ghost: true, onclick: () => runAction(a, 'dismiss') }));
        }
        if (a.status === 'dismissed') btns.push(h('span', { class: 'muted small' }, 'Descartado'));
        if (a.status === 'redirected') btns.push(h('span', { class: 'muted small' }, 'Cambiado por ti'));
        if (a.status === 'failed' && a.kind !== 'connector_call') btns.push(h('span', { class: 'cv-err' }, a.error || 'No se pudo hacer'));
        return h('div', { class: 'cv-act ' + a.status + (busy ? ' running' : '') },
          h('div', { class: 'cv-act-h' }, h('span', { class: 'cv-act-i' }, icon(k.icon, 15)), h('div', { class: 'grow' }, h('div', { class: 'cv-act-k' }, k.label), h('div', { class: 'cv-act-t' }, title))),
          body,
          btns.filter(Boolean).length ? h('div', { class: 'cv-act-b' }, btns) : null);
      }

      async function copyText(text) {
        try { await navigator.clipboard.writeText(text); return; } catch { /* sin permiso: se copia a la antigua */ }
        const t = h('textarea', { style: 'position:fixed;left:-9999px;top:0' });
        t.value = text; document.body.append(t); t.select();
        const ok = document.execCommand('copy'); t.remove();
        if (!ok) throw new Error('copy');
      }

      /* ---------- en vivo ---------- */
      // Mientras responde (o queda algo en la cola), una espera larga a chat/<id>/live trae cada trozo en cuanto llega.
      // Cuando termina una respuesta o empieza otra, se recarga la conversación guardada.
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      function followLive() {
        if (!alive || !S.conv || following === S.conv.id) return;
        if (!(thinking() || (S.queue.length && !S.queuePaused))) return;
        follow(S.conv.id, S.seq);
      }
      async function follow(id, my) {
        following = id;
        const mine = () => alive && my === S.seq && S.conv && S.conv.id === id;
        try {
          while (mine()) {
            let v;
            try {
              v = await api('chat/' + encodeURIComponent(id) + '/live?since=' + S.live.seq + '&wait=20000');
              S.fails = 0;
            } catch (e) {
              if (!mine()) return;
              if (++S.fails === 5) TM.toast('No consigo saber si el IT Manager ha respondido: ' + e.message, { kind: 'bad' });
              await pause(Math.min(S.fails, 4) * 1500);
              continue;
            }
            if (!mine()) return;
            const was = thinking(), wasTurn = S.live.turn_id;
            S.live = { seq: v.seq, text: v.text || '', activity: v.activity || '', turn_id: v.turn_id || null };
            S.queue = v.queue || []; S.queuePaused = !!v.queue_paused;
            const now = v.status === 'thinking';
            if (was !== now || (now && wasTurn && v.turn_id && v.turn_id !== wasTurn)) {
              // Terminó (o empezó otra): lo guardado manda. Así lo que se vio en directo pasa a ser el mensaje final.
              const d = await api('chat/' + encodeURIComponent(id)).catch(() => null);
              if (!mine()) return;
              if (d) {
                S.sig = '';
                applyData(d);
                if (was && !thinking()) { loadList().then(() => alive && paintList()); focusInput(); }
              }
            } else {
              paintQueue(); paintLive(); paintComposer();
            }
            if (!thinking() && !(S.queue.length && !S.queuePaused)) return;
          }
        } finally {
          if (following === id) following = null;
        }
      }
      ctx.poll(updateElapsed, 1000);
      ctx.onChange(async () => {
        if (!alive) return;
        await loadList();
        if (!alive) return;
        paintList();
        // Otra ventana (la barra flotante) pudo empezar una respuesta o tocar la cola: se pone al día y se sigue en directo.
        if (S.conv && following !== S.conv.id && !S.busy && !S.loadingConv) {
          const id = S.conv.id, my = S.seq;
          const d = await api('chat/' + encodeURIComponent(id)).catch(() => null);
          if (d && alive && my === S.seq && S.conv && S.conv.id === id) applyData(d);
        }
      });

      /* ---------- arranque ---------- */
      root.replaceChildren(shell);
      paintHead(); paintBanners(); paintComposer();
      inner.replaceChildren(ui.loading());
      const asked = sessionStorage.getItem('teamit.ask');
      if (asked) sessionStorage.removeItem('teamit.ask');
      await loadList();
      if (!alive) return () => { offAuthBack(); convExit(); document.removeEventListener('keydown', onKey); document.removeEventListener('keydown', onConvKey); };
      paintList();
      if (asked && asked.trim()) {
        newChat(false);
        send(asked);
      } else if (param === 'nueva') {
        newChat(true);
      } else {
        const id = param || localStorage.getItem(LAST);
        if (id && (param || S.list.some((c) => c.id === id))) await openConversation(id, { quiet: !param });
        else newChat(true);
      }
      return () => { alive = false; offAuthBack(); convExit(); document.removeEventListener('keydown', onKey); document.removeEventListener('keydown', onConvKey); };
    },
  });
})();
