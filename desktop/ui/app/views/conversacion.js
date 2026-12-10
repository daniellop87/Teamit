// Conversación con el IT Manager: a la izquierda las conversaciones, a la derecha el hilo y el cuadro para escribir.
// El IT Manager propone (tareas, especialistas, cambios en sistemas, evaluaciones) y la persona aprueba o descarta.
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
  const KIND = {
    create_tickets: { icon: 'board', label: 'Tareas para el equipo', go: 'Encargar al equipo' },
    create_agent: { icon: 'users', label: 'Nuevo especialista', go: 'Dar de alta' },
    connector_call: { icon: 'plug', label: 'Cambio en un sistema', go: 'Hacer este cambio' },
    start_review: { icon: 'design', label: 'Evaluación de diseño', go: 'Evaluar con los especialistas' },
  };

  TM.view('conversacion', {
    title: 'Conversación', icon: 'chat', group: '', order: 2, full: true,
    async render(root, param, ctx) {
      const { h, ui, api, icon, state } = TM;
      const S = { list: [], listErr: null, conv: null, messages: [], actions: [], tool_calls: [], info: null, busy: false, seq: 0, loadingConv: false, running: new Set(), q: '', sig: '', fails: 0 };
      let alive = true;
      let thinkEl = null;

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
      if (V) V.config().then((c) => { speakBtn.hidden = !c.tts_on; }).catch(() => {});
      const counter = h('span', { class: 'cv-count' });
      const composer = h('div', { class: 'cv-composer' },
        h('div', { class: 'cv-box' }, input, h('div', { class: 'cv-box-tools' }, counter, speakBtn, micBtn, sendBtn)),
        h('div', { class: 'cv-hint' }, 'Intro para enviar · Mayús + Intro para una línea nueva. El IT Manager propone y tú decides: no se crea nada hasta que lo apruebas.'));
      const shell = h('div', { class: 'conv' }, side, h('section', { class: 'cv-main' }, headBox, bannerBox, thread, composer));

      input.addEventListener('input', () => { if (!input.value.trim()) voiceTyped = false; drafts.set(draftKey(), input.value); autogrow(); paintComposer(); });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); }
      });

      function autogrow() {
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 220) + 'px';
      }
      function paintComposer() {
        const len = input.value.length;
        sendBtn.disabled = S.busy || thinking() || !input.value.trim();
        sendBtn.classList.toggle('busy', S.busy);
        counter.textContent = len > MAX * 0.8 ? len + ' / ' + MAX : '';
        counter.classList.toggle('over', len >= MAX);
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
        const key = (S.conv ? S.conv.id + '|' + S.conv.title : '') + '|' + convPid();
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
          S.conv ? ui.iconBtn('trash', { title: 'Borrar esta conversación', onclick: () => removeConv(S.conv) }) : null,
        ].filter(Boolean));
      }

      function paintBanners() {
        const info = S.info || {};
        const out = [];
        if (info.login_needed) {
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
        paintHead(); paintThread(); paintComposer();
        speakAnswer();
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
        applyData(d);
        localStorage.setItem(LAST, id);
        setHash(id);
        restoreDraft();
        thread.scrollTop = thread.scrollHeight;
        syncInfo();
        focusInput();
      }

      function newChat(focus) {
        S.seq++; S.loadingConv = false;
        S.conv = null; S.messages = []; S.actions = []; S.tool_calls = []; S.sig = '';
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
      async function send(raw) {
        const text = String(raw || '').trim();
        if (!text || S.busy || thinking() || S.loadingConv) return;
        if (text.length > MAX) { TM.toast('El mensaje es demasiado largo (máximo ' + MAX + ' caracteres)', { kind: 'bad' }); return; }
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
          if (byVoice) S.speakFor = { conv: S.conv.id, from: S.messages.length };
          S.messages = [...S.messages, { id: 'pendiente', role: 'user', body: text, created_at: Date.now() }];
          S.conv = { ...S.conv, status: 'thinking' };
          input.value = ''; drafts.delete(S.conv.id); autogrow();
          paintHead(); paintThread(false, true); paintComposer();
          const d = await api('chat/' + encodeURIComponent(S.conv.id) + '/messages', { method: 'POST', body: { body: text } });
          if (my !== S.seq || !alive) return;
          S.fails = 0;
          applyData(d);
          loadList().then(() => alive && paintList());
        } catch (e) {
          TM.toast(e.message, { kind: 'bad' });
          if (my !== S.seq || !alive) return;
          if (!input.value) { input.value = text; if (S.conv) drafts.set(S.conv.id, text); autogrow(); }
          if (S.conv) {
            const d = await api('chat/' + encodeURIComponent(S.conv.id)).catch(() => null);
            if (my !== S.seq || !alive) return;
            if (d) applyData(d);
            else { S.messages = S.messages.filter((m) => m.id !== 'pendiente'); S.conv = { ...S.conv, status: 'idle' }; paintThread(true); }
          }
        } finally {
          S.busy = false;
          if (alive) paintComposer();
        }
      }
      function retryLast() {
        const last = [...S.messages].reverse().find((m) => m.role === 'user');
        if (last) send(last.body);
      }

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
          S.tool_calls.map((t) => t.id + ':' + (t.message_id || '')).join(','), [...S.running].join(','), S.info ? 1 : 0].join('|');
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
        S.messages.forEach((m, i) => kids.push(m.role === 'user' ? userMsg(m) : botMsg(m, i === lastIdx)));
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

      function botMsg(m, isLast) {
        const info = S.info || {};
        const mgr = info.manager || { id: 'it-manager', name: 'IT Manager' };
        const calls = S.tool_calls.filter((t) => t.message_id === m.id);
        const acts = S.actions.filter((a) => a.message_id === m.id);
        const col = h('div', { class: 'cv-col' });
        col.append(h('div', { class: 'cv-name' }, h('b', null, mgr.name || 'IT Manager'), h('span', { class: 'muted' }, timeOf(m.created_at))));
        if (calls.length) col.append(toolCalls(calls, false, 't' + m.id));
        if (m.is_error) {
          col.append(h('div', { class: 'cv-bubble bad selectable' }, icon('x', 14), h('div', { class: 'grow' }, m.body)));
          if (isLast && !thinking()) col.append(h('div', { class: 'cv-acts-row' }, ui.btn('Reintentar', { small: true, icon: 'refresh', onclick: () => retryLast() })));
        } else {
          const body = ui.md(m.body);
          body.classList.add('cv-md');
          col.append(body);
        }
        for (const a of acts) col.append(actionCard(a));
        if (!m.is_error) {
          const copy = h('button', { class: 'cv-tool-btn', type: 'button', title: 'Copiar la respuesta', onclick: async () => {
            try {
              await copyText(m.body);
              copy.replaceChildren(icon('check', 14), 'Copiado'); copy.classList.add('done');
              setTimeout(() => { copy.replaceChildren(icon('copy', 14), 'Copiar'); copy.classList.remove('done'); }, 1600);
            } catch { TM.toast('No se ha podido copiar', { kind: 'bad' }); }
          } }, icon('copy', 14), 'Copiar');
          col.append(h('div', { class: 'cv-msg-tools' }, copy));
        }
        return h('div', { class: 'cv-msg bot' }, ui.avatar(mgr), col);
      }

      function thinkingMsg() {
        const info = S.info || {};
        const mgr = info.manager || { id: 'it-manager', name: 'IT Manager' };
        const live = S.tool_calls.filter((t) => !t.message_id);
        thinkEl = h('span', { class: 'cv-elapsed' });
        updateElapsed();
        return h('div', { class: 'cv-msg bot thinking' }, ui.avatar(mgr),
          h('div', { class: 'cv-col' },
            h('div', { class: 'cv-name' }, h('b', null, mgr.name || 'IT Manager')),
            live.length ? toolCalls(live, true) : null,
            h('div', { class: 'cv-typing' }, h('span', { class: 'cv-dots' }, h('i'), h('i'), h('i')), h('span', null, live.length ? 'Revisando lo que ha encontrado…' : 'Pensando…'), thinkEl)));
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
        if (a.status === 'proposed' || busy) {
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
      let ticking = false;
      async function tick() {
        updateElapsed();
        if (!alive || ticking || !S.conv || !thinking() || S.busy || S.loadingConv) return;
        ticking = true;
        const id = S.conv.id, my = S.seq;
        try {
          const d = await api('chat/' + encodeURIComponent(id));
          if (!alive || my !== S.seq || !S.conv || S.conv.id !== id) return;
          S.fails = 0;
          const wasThinking = thinking();
          applyData(d);
          if (wasThinking && !thinking()) {
            loadList().then(() => alive && paintList());
            focusInput();
          }
        } catch (e) {
          if (++S.fails === 5) TM.toast('No consigo saber si el IT Manager ha respondido: ' + e.message, { kind: 'bad' });
        } finally { ticking = false; }
      }
      ctx.poll(tick, 1200);
      ctx.onChange(async () => {
        if (!alive) return;
        await loadList();
        if (!alive) return;
        paintList();
        if (S.conv && !thinking() && !S.busy && !S.loadingConv) {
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
      if (!alive) return () => {};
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
      return () => { alive = false; };
    },
  });
})();
