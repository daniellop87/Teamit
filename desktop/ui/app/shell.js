// El marco de la aplicación: lateral, selector de proyecto, paleta de órdenes (Ctrl+K), voz, botones de la ventana,
// contadores en vivo y arranque.
(function () {
  const { h, ui, icon, api, inv, state, $ } = TM;
  const GROUPS = ['', 'Trabajo', 'Equipo y sistemas', 'Administración'];

  /* ---------- lateral ---------- */
  function buildNav() {
    const side = $('#side');
    side.replaceChildren();
    const all = [...TM.views.values()].filter((v) => v.nav !== false && (!v.admin || TM.isAdmin()));
    for (const g of GROUPS) {
      const vs = all.filter((v) => (v.group || '') === g).sort((a, b) => a.order - b.order);
      if (!vs.length) continue;
      if (g) side.append(h('div', { class: 'nav-group' }, g));
      for (const v of vs) {
        side.append(h('a', { class: 'nav', dataset: { view: v.name }, href: '#/' + v.name, title: v.navTitle ? v.title : null }, icon(v.icon, 17), h('span', { class: 'grow ellipsis' }, v.navTitle || v.title), h('span', { class: 'count', id: 'count-' + v.name, hidden: true })));
      }
    }
    const me = state.me || {};
    side.append(h('div', { class: 'foot' },
      h('span', { class: 'me' }, TM.initials(me.username || '?')),
      h('div', { class: 'grow' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, me.username || 'Teamit'), h('div', { class: 'muted small' }, me.role === 'admin' ? 'Administración' : 'Miembro')),
      ui.iconBtn('more', { title: 'Más', onclick: async (e) => { const anchor = e.currentTarget; const track = TM.web ? null : await inv('time_tracking').catch(() => null); ui.menu(anchor, [
        // Lo que sé de ti: personal y privado, por eso vive en tu cuenta y no en el lateral.
        { label: 'Lo que sé de ti', icon: 'person', run: () => TM.go('sobre-ti') },
        { label: 'Cambiar mi contraseña', icon: 'lock', run: changePassword },
        { label: 'Voz y micrófono', icon: 'mic', run: () => voiceSettings() },
        '-',
        // En el navegador no hay ventanas propias del escritorio (barra flotante, misiones), pero sí sesión que cerrar.
        ...(TM.web ? [{ label: 'Cerrar sesión', icon: 'out', run: () => window.TeamitWeb.logout() }] : [
          { label: 'Barra flotante', icon: 'chat', hint: 'Ctrl+Espacio', run: () => inv('show_surface', { name: 'hud' }) },
          { label: 'Misiones', icon: 'inbox', hint: 'Ctrl+Mayús+Espacio', run: () => inv('show_surface', { name: 'panel' }) },
          // Mi tiempo: parar y reanudar el seguimiento de la ventana activa (solo Windows).
          ...(track && track.available ? [{ label: track.paused ? 'Reanudar seguimiento' : 'Pausar seguimiento', icon: track.paused ? 'play' : 'pause', run: async () => {
            await inv('time_tracking', { paused: !track.paused });
            TM.toast(track.paused ? 'Seguimiento del tiempo reanudado' : 'Seguimiento en pausa: no se registra nada', { kind: 'ok' });
            if (TM.parse().name === 'tiempo') TM.refresh();
          } }] : []),
        ]),
      ]); } }),
    ));
    const { name } = TM.parse();
    document.querySelectorAll('.nav').forEach((a) => a.classList.toggle('on', a.dataset.view === name));
  }

  async function changePassword() {
    const v = await TM.form({ title: 'Cambiar mi contraseña', ok: 'Cambiar', fields: [
      { name: 'current', label: 'Contraseña actual', type: 'password', required: true },
      { name: 'new', label: 'Contraseña nueva', type: 'password', required: true, hint: 'Como mínimo 12 caracteres. Se cerrarán tus otras sesiones.' },
    ] });
    if (!v) return;
    try { await api('auth/password', { method: 'POST', body: v }); TM.toast('Contraseña cambiada', { kind: 'ok' }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
  }

  /* ---------- proyecto ---------- */
  function paintProject() {
    const p = TM.project();
    $('#projectName').textContent = p ? p.name : 'Sin proyecto';
  }
  $('#projectPick').onclick = (e) => {
    const items = [{ group: 'Proyectos' }, ...state.projects.map((p) => ({ label: p.name, on: p.id === state.project, icon: p.id === state.project ? 'check' : null, run: () => TM.setProject(p.id) }))];
    items.push('-', { label: 'Ajustes del proyecto', icon: 'gear', run: () => TM.go('proyecto', 'ajustes') });
    if (TM.isAdmin()) items.push({ label: 'Nuevo proyecto', icon: 'plus', run: () => TM.go('proyecto', 'nuevo') });
    ui.menu(e.currentTarget, items);
  };
  TM.on('project', paintProject);
  TM.on('base', paintProject);

  /* ---------- paleta de órdenes ---------- */
  let palette = null;
  function openPalette(prefill = '') {
    if (palette) return;
    const input = h('input', { placeholder: 'Ir a…, buscar una tarea o pedir algo al IT Manager', 'aria-label': 'Buscar o pedir algo' });
    const list = h('div', { class: 'pl' });
    palette = h('div', { class: 'palette', role: 'dialog' }, input, list);
    const scrim = h('div', { class: 'modal-wrap', style: 'background:rgba(5,5,7,.45)' });
    const close = () => { scrim.remove(); palette.remove(); palette = null; };
    scrim.onclick = close;
    document.body.append(scrim, palette);
    let items = [], sel = 0, tickets = null;
    const base = () => {
      const nav = [...TM.views.values()].filter((v) => v.nav !== false && (!v.admin || TM.isAdmin())).map((v) => ({ group: 'Ir a', label: v.title, icon: v.icon, run: () => TM.go(v.name) }));
      const acts = [
        { group: 'Hacer', label: 'Nueva tarea', icon: 'plus', run: () => TM.go('tablero', 'nueva') },
        { group: 'Hacer', label: 'Hablar', icon: 'mic', hint: 'Ctrl+Alt+Espacio', run: () => listen() },
        { group: 'Hacer', label: 'Voz y micrófono', icon: 'gear', run: () => voiceSettings() },
        { group: 'Ir a', label: 'Lo que sé de ti', icon: 'person', run: () => TM.go('sobre-ti') },
        { group: 'Hacer', label: 'Nueva conversación con el IT Manager', icon: 'chat', run: () => TM.go('conversacion', 'nueva') },
        { group: 'Hacer', label: 'Nueva vigilancia', icon: 'eye', run: () => TM.go('bandeja', 'vigilancias') },
        ...state.projects.filter((p) => p.id !== state.project).map((p) => ({ group: 'Proyecto', label: 'Cambiar a ' + p.name, icon: 'flag', run: () => TM.setProject(p.id) })),
      ];
      return [...nav, ...acts];
    };
    const paint = () => {
      const q = input.value.trim().toLowerCase();
      const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      const nq = norm(q);
      items = base().filter((i) => !q || norm(i.label).includes(nq));
      if (tickets && q.length > 1) items.push(...tickets.filter((t) => norm(t.title).includes(nq)).slice(0, 8).map((t) => ({ group: 'Tareas', label: t.title, icon: 'board', hint: TM.STATUS[t.status], run: () => TM.go('tablero', t.id) })));
      if (q) items.push({ group: 'Preguntar', label: 'Preguntar al IT Manager: «' + input.value.trim() + '»', icon: 'spark', run: () => askManager(input.value.trim()) });
      sel = Math.min(sel, Math.max(0, items.length - 1));
      list.replaceChildren();
      let g = null;
      items.forEach((it, i) => {
        if (it.group !== g) { g = it.group; list.append(h('div', { class: 'pg' }, g)); }
        list.append(h('div', { class: 'pi' + (i === sel ? ' on' : ''), onmousemove: () => { if (sel !== i) { sel = i; paint(); } }, onclick: () => { close(); it.run(); } }, icon(it.icon, 16), h('span', { class: 'ellipsis' }, it.label), it.hint ? h('span', { class: 'k' }, it.hint) : null));
      });
      list.querySelector('.pi.on')?.scrollIntoView({ block: 'nearest' });
    };
    input.addEventListener('input', () => { sel = 0; paint(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { close(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); paint(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); paint(); }
      else if (e.key === 'Enter') { e.preventDefault(); const it = items[sel]; if (it) { close(); it.run(); } }
    });
    input.value = prefill;
    paint(); input.focus();
    if (state.project) api('tickets?project_id=' + encodeURIComponent(state.project)).then((t) => { tickets = t; if (palette) paint(); }).catch(() => {});
  }
  function askManager(text) { sessionStorage.setItem('teamit.ask', text); TM.go('conversacion', 'nueva'); }
  TM.askManager = askManager;
  TM.palette = openPalette;
  $('#search').prepend(icon('search', 15));
  $('#search').onclick = () => openPalette();

  /* ---------- voz ---------- */
  const V = window.TeamitVoice;
  let listening = false;
  /** Medidor de nivel pequeño (barra horizontal). Devuelve { el, set(0..1) }. */
  function levelBar(width = 120) {
    const fill = h('span', { style: 'display:block;height:100%;width:0;background:var(--ac, #3B82F6);border-radius:3px;transition:width .06s linear' });
    const el = h('span', { class: 'voice-level', style: `display:inline-block;vertical-align:middle;width:${width}px;height:6px;border-radius:3px;background:rgba(127,127,127,.25);overflow:hidden` }, fill);
    return { el, set: (l) => { fill.style.width = Math.round(Math.min(1, l) * 100) + '%'; } };
  }
  // Con «onText», lo dictado va a quien lo pide (el compositor de la conversación abierta) en vez de a una conversación nueva.
  // Si ya está escuchando, otra pulsación termina (cuando transcribe Teamit, con ElevenLabs o Groq).
  async function listen(onText, o = {}) {
    if (listening) { V.stop(); return null; }
    if (typeof onText !== 'function') onText = null;
    listening = true;
    const b = $('#voice'); b.classList.add('rec');
    if (o.button) o.button.classList.add('rec');
    const meter = levelBar();
    const label = h('span', null, 'Te escucho… ');
    let t = null, r;
    try {
      const eng = await V.engine();
      t = TM.toast(h('span', null, label, eng === 'teamit' ? meter.el : null, eng === 'teamit' ? h('span', { class: 'muted small' }, ' Calla un momento o vuelve a pulsar para terminar.') : null), { ms: 35000 });
      r = await V.listen({ onLevel: meter.set, onState: (st) => { if (st === 'transcribing') label.textContent = 'Pasando a texto… '; } });
    } catch (e) {
      r = { error: (e && e.message) || 'No he podido escuchar' };
    } finally {
      listening = false; b.classList.remove('rec'); if (o.button) o.button.classList.remove('rec'); if (t) t.remove();
    }
    if (r.text) {
      // Si el proveedor elegido falló y lo pasó a texto el otro, se dice (una línea, sin molestar).
      if (r.fallback && r.provider_label) TM.toast('Transcrito con ' + r.provider_label + (r.fallback_from_label ? ' porque ' + r.fallback_from_label + ' ha fallado' : ''), { ms: 4000 });
      (onText || askManager)(r.text); return r;
    }
    TM.toast(r.hint ? h('div', null, h('div', null, r.error || 'No te he oído'), h('div', { class: 'small', style: 'margin-top:4px;opacity:.85' }, r.hint), h('a', { href: '#', style: 'color:inherit;text-decoration:underline', onclick: (e) => { e.preventDefault(); voiceSettings(); } }, 'Abrir los ajustes de voz')) : (r.error || 'No te he oído'), { kind: 'bad', ms: r.hint ? 15000 : 7000 });
    return r;
  }
  TM.listen = listen;
  TM.levelBar = levelBar;
  $('#voice').append(icon('mic', 15, 2.1));
  $('#voice').onclick = () => listen();

  /* ---------- ajustes de voz (cada persona, en su equipo) ---------- */
  async function voiceSettings() {
    const c = await V.config(true);
    const eng = V.engineOf(c);
    const engineBox = h('div');
    const paintEngine = () => engineBox.replaceChildren(eng === 'teamit'
      ? ui.notice(h('div', null, h('b', null, 'Se usa ' + V.sttLabel(c) + '. '), 'Graba Teamit con el micrófono que elijas aquí y ' + (c.stt_provider_label || 'el proveedor') + ' lo pasa a texto.' + (c.tts_on ? ' Las respuestas muy cortas (hasta ' + c.max_chars + ' caracteres) se pueden leer en voz alta con ElevenLabs.' : '') + (c.conv_on ? ' En Conversación tienes el «Modo conversación» para hablar con el IT Manager sin tocar el teclado.' : '')), 'ok', { icon: 'check' })
      : ui.notice(h('div', null, h('b', null, TM.web ? 'La voz no está disponible aquí. ' : 'Se usa el dictado de Windows. '), V.WINDOWS_HINT), 'warn', { icon: 'mic' }));
    paintEngine();

    // Micrófono
    const sel = ui.select([['', 'Predeterminado de Windows']], V.micId());
    const meter = levelBar(220);
    const levelNote = h('span', { class: 'muted small' }, '');
    let stopTest = null;
    const stopMeter = () => { if (stopTest) { stopTest(); stopTest = null; } meter.set(0); };
    const startMeter = async () => {
      stopMeter();
      if (!navigator.mediaDevices) { levelNote.textContent = 'Esta ventana no puede usar el micrófono.'; return; }
      try {
        const stream = await V.openMic();
        let peak = 0;
        const stopLevel = V.meter(stream, (l) => { meter.set(l); peak = Math.max(peak * 0.97, l); levelNote.textContent = peak > 0.12 ? 'Te oigo bien.' : peak > 0.03 ? 'Te oigo flojo: acércate o sube el volumen de entrada en Windows.' : 'No llega sonido: habla para comprobarlo.'; });
        stopTest = () => { stopLevel(); stream.getTracks().forEach((tr) => tr.stop()); };
      } catch (e) { levelNote.textContent = V.micError(e); }
    };
    const fill = async () => {
      try {
        const list = await V.mics();
        sel.replaceChildren(h('option', { value: '' }, 'Predeterminado de Windows'), ...list.filter((m) => !m.isDefault && m.id !== 'communications').map((m) => h('option', { value: m.id }, m.label)));
        sel.value = list.some((m) => m.id === V.micId()) ? V.micId() : '';
      } catch (e) { levelNote.textContent = V.micError(e); }
    };
    sel.addEventListener('change', () => { V.setMic(sel.value); if (eng === 'teamit') startMeter(); });

    // Probar: graba 3 s y enseña lo que ha entendido.
    const out = h('div', { class: 'muted small' });
    const probe = ui.btn('Probar (3 s)', { icon: 'mic', onclick: async () => {
      stopMeter();
      out.textContent = 'Habla ahora…';
      try {
        if (eng === 'teamit') {
          const rec = await V.record({ ms: 3000, onLevel: meter.set });
          meter.set(0);
          if (!rec.heard) { out.textContent = 'No he oído nada en esos 3 segundos: revisa el micrófono elegido y el volumen de entrada de Windows.'; return; }
          out.textContent = 'Pasando a texto…';
          const text = await V.transcribe(rec);
          out.replaceChildren(text ? h('span', null, 'He entendido: ', h('b', null, '«' + text + '»')) : 'No he entendido nada. Prueba otra vez, un poco más cerca.');
        } else {
          const r = (await inv('voice_listen')) || {};
          out.replaceChildren(r.text ? h('span', null, 'He entendido: ', h('b', null, '«' + r.text + '»')) : h('span', null, (r.error || 'No te he oído.') + ' ', h('span', null, V.WINDOWS_HINT)));
        }
      } catch (e) { out.textContent = e.message; }
      finally { if (eng === 'teamit' && sel.isConnected) startMeter(); }
    } });

    // Altavoz
    const speak = ui.toggle(V.speakOn(), (v) => V.setSpeakOn(v));
    const micBox = eng === 'teamit'
      ? h('div', { class: 'col' }, ui.field('Micrófono', sel, 'Se guarda en este equipo y vale para la barra flotante y la aplicación.'), h('div', { class: 'row', style: 'gap:10px;align-items:center' }, meter.el, levelNote))
      : TM.web ? null : h('div', { class: 'muted small' }, 'El dictado de Windows no deja elegir micrófono desde Teamit: usa el predeterminado de Windows (Configuración > Sistema > Sonido > Entrada).');
    const body = h('div', { class: 'col', style: 'gap:14px;min-width:min(520px,80vw)' },
      engineBox,
      micBox,
      TM.web && eng !== 'teamit' ? null : h('div', { class: 'row wrap', style: 'gap:10px;align-items:center' }, probe, out),
      TM.web && !c.tts_on ? null : h('div', { class: 'row', style: 'gap:10px;align-items:center' }, h('div', { class: 'grow' }, h('div', { style: 'font-weight:600' }, 'Leer en voz alta las respuestas'), h('div', { class: 'muted small' }, c.tts_on ? 'Solo las respuestas muy cortas a lo que preguntas hablando (hasta ' + c.max_chars + ' caracteres), con ElevenLabs.' : 'A lo que preguntas hablando en la barra flotante, con las voces de Windows.')), speak),
      TM.isAdmin() ? h('div', { class: 'muted small' }, 'La voz (claves de ElevenLabs y Groq, voz y límites) se configura en ', h('a', { href: '#/entorno', onclick: () => { stopMeter(); document.querySelector('.modal-wrap')?.remove(); } }, 'Entorno'), '.') : null,
    );
    if (eng === 'teamit') { fill().then(startMeter); }
    await TM.modal({ title: 'Voz', sub: 'Micrófono, cómo se pasa a texto lo que dices y si se leen las respuestas.', body, cancel: false, actions: [{ label: 'Hecho', primary: true, run: () => true }] });
    stopMeter();
  }
  TM.voiceSettings = voiceSettings;

  /* ---------- ventana ---------- */
  $('#wmin').onclick = () => inv('win_ctl', { action: 'min' });
  $('#wmax').onclick = () => inv('win_ctl', { action: 'max' });
  $('#wclose').onclick = () => inv('win_ctl', { action: 'close' });
  document.querySelectorAll('[data-tauri-drag-region]').forEach((n) => n.addEventListener('dblclick', () => inv('win_ctl', { action: 'max' })));

  /* ---------- atajos ---------- */
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
    else if (e.key === 'Escape' && !document.querySelector('.modal-wrap, .palette, .menu')) TM.closeDrawer();
    else if (e.key === 'Escape') TM.closeMenus();
    else if (e.altKey && /^[1-9]$/.test(e.key)) { const links = [...document.querySelectorAll('.nav')]; const a = links[Number(e.key) - 1]; if (a) { e.preventDefault(); location.hash = a.getAttribute('href'); } }
  });
  $('#scrim').onclick = () => TM.closeDrawer();

  /* ---------- contadores ---------- */
  function setCount(view, n, tone = '') {
    const c = document.getElementById('count-' + view); if (!c) return;
    c.hidden = !n; c.textContent = n > 99 ? '99+' : String(n || ''); c.className = 'count' + (tone ? ' ' + tone : '');
  }
  async function counts() {
    try {
      const box = await api('inbox');
      const c = box.counts || {};
      state.counts = c;
      setCount('bandeja', c.waiting, c.urgent ? 'urgent' : c.waiting ? 'hot' : '');
      const decide = (box.items || []).filter((i) => ['approval', 'change', 'vm'].includes(i.kind)).length;
      setCount('aprobaciones', decide, decide ? 'hot' : '');
      setCount('recordatorios', c.reminders || 0, '');
      // «Te esperan en Gestión»: lo tuyo cuenta desde que entra (como en Gestión); lo de otros, no.
      setCount('te-esperan', c.gestion || 0, c.gestion ? 'hot' : '');
      $('#logo').classList.toggle('live', (box.running || []).length > 0);
      TM.emit('inbox', box);
    } catch { /* sin conexión: lo dice cada pantalla */ }
  }
  TM.on('change', counts);

  /* ---------- arranque ---------- */
  async function boot() {
    // En el navegador, primero la sesión (sin ella, web.js enseña la entrada y esto no sigue).
    if (TM.web) await window.TeamitWeb.ready;
    try { await TM.loadBase(); }
    catch (e) {
      $('#view').replaceChildren(ui.empty('No hay conexión con Teamit', e.message, { icon: 'plug', action: ui.btn('Reintentar', { primary: true, icon: 'refresh', onclick: () => location.reload() }) }));
      buildNav();
      return;
    }
    buildNav();
    paintProject();
    await TM.render();
    counts();
    setInterval(counts, 15000);
  }
  // Lo llama el programa al abrir la ventana con un destino (#/tablero/<id>...).
  window.appOpen = (hash) => { if (hash && hash !== location.hash) location.hash = hash; };
  window.appListen = listen;
  boot();
})();
