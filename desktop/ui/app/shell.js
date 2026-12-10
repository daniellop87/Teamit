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
        side.append(h('a', { class: 'nav', dataset: { view: v.name }, href: '#/' + v.name }, icon(v.icon, 17), h('span', { class: 'grow ellipsis' }, v.title), h('span', { class: 'count', id: 'count-' + v.name, hidden: true })));
      }
    }
    const me = state.me || {};
    side.append(h('div', { class: 'foot' },
      h('span', { class: 'me' }, TM.initials(me.username || '?')),
      h('div', { class: 'grow' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, me.username || 'Teamit'), h('div', { class: 'muted small' }, me.role === 'admin' ? 'Administración' : 'Miembro')),
      ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, [
        { label: 'Cambiar mi contraseña', icon: 'lock', run: changePassword },
        { label: 'Abrir la versión web', icon: 'out', run: () => inv('open_web', { path: '/' }) },
        '-',
        { label: 'Barra flotante', icon: 'chat', hint: 'Ctrl+Espacio', run: () => inv('show_surface', { name: 'hud' }) },
        { label: 'Misiones', icon: 'inbox', hint: 'Ctrl+Mayús+Espacio', run: () => inv('show_surface', { name: 'panel' }) },
      ]) }),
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
    items.push('-', { label: 'Ajustes del proyecto', icon: 'gear', run: () => TM.go('proyecto') });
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
  let listening = false;
  // Con «onText», lo dictado va a quien lo pide (el compositor de la conversación abierta) en vez de a una conversación nueva.
  async function listen(onText) {
    if (listening) return;
    if (typeof onText !== 'function') onText = null;
    listening = true;
    const b = $('#voice'); b.classList.add('rec');
    const t = TM.toast('Te escucho…', { ms: 15000 });
    let r = {};
    try { r = (await inv('voice_listen')) || {}; } catch (e) { r = { error: String(e) }; }
    listening = false; b.classList.remove('rec'); t.remove();
    if (r.text) (onText || askManager)(r.text); else TM.toast(r.error || 'No te he oído', { kind: 'bad' });
  }
  TM.listen = listen;
  $('#voice').append(icon('mic', 15, 2.1));
  $('#voice').onclick = listen;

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
      $('#logo').classList.toggle('live', (box.running || []).length > 0);
      TM.emit('inbox', box);
    } catch { /* sin conexión: lo dice cada pantalla */ }
  }
  TM.on('change', counts);

  /* ---------- arranque ---------- */
  async function boot() {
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
