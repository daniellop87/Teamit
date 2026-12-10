// La aplicación en el navegador. Teamit de escritorio habla con el servidor por su programa (comandos de Tauri, con el
// código local del equipo); en un navegador no hay programa: este fichero hace de puente con la misma forma
// (window.TeamitWeb.invoke / .event.listen), con fetch al mismo servidor y la cookie de sesión. En el escritorio no hace nada.
//
//   TeamitWeb.invoke(cmd, args)   «api» → { status, data } (fetch del mismo origen, con la cookie); open_url,
//                                 open_teamit, save_backup, voice_listen → su equivalente web; el resto (ventanas,
//                                 barra flotante, atajos globales, la mano) no existe en el navegador y no hace nada.
//   TeamitWeb.event.listen('teamit-change', fn)       cambios en vivo por /api/stream
//   TeamitWeb.ready                                    se cumple cuando hay sesión; mientras, pantalla de entrada
//   TeamitWeb.logout()                                 cierra la sesión y vuelve a la entrada
//
// Primer arranque: el icono de Teamit abre esta página con #instalar=<código de un solo uso> y aquí se crea la cuenta.
(function () {
  if (window.__TAURI__) return;
  const root = document.documentElement;
  root.classList.add('web');
  // Icono y manifiesto (public/): solo en el navegador, el escritorio no los tiene.
  for (const [rel, href] of [['icon', '/icon.svg'], ['manifest', '/manifest.webmanifest']]) {
    const l = document.createElement('link'); l.rel = rel; l.href = href; document.head.append(l);
  }

  // El código de instalación se quita de la dirección enseguida: ni queda en el historial ni lo ve el enrutador.
  let setupToken = null;
  const takeToken = () => {
    const m = /^#instalar=([A-Za-z0-9_-]{16,200})$/.exec(location.hash);
    if (m) { setupToken = m[1]; history.replaceState(null, '', location.pathname + location.search); }
    return !!m;
  };
  takeToken();
  // Este escuchador va antes que el de la aplicación: sin sesión no deja que dibuje pantallas (pedirían datos sin permiso).
  window.addEventListener('hashchange', (e) => {
    if (ready) { takeToken(); return; }
    e.stopImmediatePropagation();
    if (/^#instalar=/.test(location.hash)) location.reload(); // al cargar se recoge el código y se quita de la dirección
  });

  async function call(method, path, body) {
    const o = { method: method || 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } };
    if (body !== undefined && body !== null && o.method !== 'GET') { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(body); }
    let r;
    try { r = await fetch(path, o); } catch { return { status: 0, data: { error: 'No hay conexión con Teamit. ¿Está en marcha el servidor?' } }; }
    let data = {};
    try { data = await r.json(); } catch { /* sin cuerpo */ }
    return { status: r.status, data };
  }

  /* ---------- abrir fuera ---------- */
  function openUrl(url) {
    let u;
    try { u = new URL(String(url || ''), location.href); } catch { return; }
    if (u.origin === location.origin && u.hash.startsWith('#/')) { location.hash = u.hash; return; }
    if (!/^https?:$/.test(u.protocol)) return;
    // Pestaña nueva sin acceso a esta. Si el navegador la bloquea (llega tras una espera), se ofrece el enlace.
    const w = window.open('', '_blank');
    if (w) { w.opener = null; w.location.href = u.href; return; }
    if (window.TM && TM.toast) TM.toast(TM.h('span', null, 'El navegador ha bloqueado la ventana nueva. ', TM.h('a', { href: u.href, target: '_blank', rel: 'noopener noreferrer' }, 'Abrir el enlace')), { ms: 15000 });
  }
  function goHash(path) {
    const hash = String(path || '').replace(/^\/+/, '');
    if (/^#\/[\w\-/%.]*$/.test(hash)) location.hash = hash;
  }

  /* ---------- comandos ---------- */
  let ready = false;
  async function invoke(cmd, a = {}) {
    switch (cmd) {
      case 'api': {
        const r = await call(a.method, a.path, a.body);
        if (r.status === 401 && ready && !/^\/api\/auth\//.test(a.path)) gate('login', 'Tu sesión ha terminado. Vuelve a entrar.');
        return r;
      }
      case 'open_url': openUrl(a.url); return null;
      case 'open_teamit': goHash(a.path); return null;
      case 'voice_listen': return { error: 'En este navegador no se puede dictar con el micrófono.' };
      case 'save_backup': {
        // La descarga la hace el navegador con la cookie de sesión (solo administradores; el servidor lo comprueba).
        const link = document.createElement('a');
        link.href = '/api/backup'; link.download = '';
        document.body.append(link); link.click(); link.remove();
        return { path: 'las descargas del navegador' };
      }
      default: return null; // ventanas, barra flotante, atajos globales, la mano…: solo en el escritorio
    }
  }

  /* ---------- cambios en vivo ---------- */
  const changeFns = [];
  let stream = null;
  function startStream() {
    if (stream || !window.EventSource || !changeFns.length) return;
    stream = new EventSource('/api/stream');
    stream.addEventListener('change', () => changeFns.forEach((fn) => { try { fn(); } catch (e) { console.error(e); } }));
  }
  const event = {
    listen(name, fn) {
      if (name === 'teamit-change' && typeof fn === 'function') { changeFns.push(fn); if (ready) startStream(); }
      return Promise.resolve(() => {});
    },
  };

  /* ---------- entrada y primera cuenta ---------- */
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids) if (c != null && c !== false) n.append(c);
    return n;
  };
  const field = (label, input) => el('label', { class: 'field' }, el('span', { class: 'lbl', text: label }), input);

  let gateEl = null;
  function gate(kind, note) {
    if (stream) { stream.close(); stream = null; }
    ready = false;
    root.classList.add('gated');
    if (gateEl) gateEl.remove();
    const err = el('div', { class: 'gate-err', role: 'alert', hidden: true });
    const fail = (t) => { err.textContent = t; err.hidden = false; };
    let form;
    if (kind === 'setup' && setupToken) {
      const user = el('input', { class: 'input', name: 'username', value: 'admin', autocomplete: 'username', required: true, pattern: '[A-Za-z0-9._\\-]{3,40}', title: 'Entre 3 y 40 letras, números, punto, guion o guion bajo' });
      const pass = el('input', { class: 'input', name: 'password', type: 'password', autocomplete: 'new-password', minlength: '12', required: true });
      const pass2 = el('input', { class: 'input', name: 'password2', type: 'password', autocomplete: 'new-password', minlength: '12', required: true });
      form = el('form', { class: 'gate-form', id: 'setupForm' },
        field('Usuario', user), field('Contraseña', pass), el('div', { class: 'gate-hint', text: 'Como mínimo 12 caracteres.' }), field('Repite la contraseña', pass2),
        err, el('button', { class: 'btn primary lg', type: 'submit', text: 'Crear la cuenta y entrar' }));
      form.addEventListener('submit', async (e) => {
        e.preventDefault(); err.hidden = true;
        if (pass.value !== pass2.value) return fail('Las dos contraseñas no coinciden.');
        const r = await call('POST', '/api/setup', { token: setupToken, username: user.value.trim(), password: pass.value });
        if (r.status >= 200 && r.status < 300) { setupToken = null; location.reload(); return; }
        fail(r.data.error || 'No se ha podido crear la cuenta.');
      });
      gateEl = screen('Bienvenido a Teamit', 'Crea tu cuenta de administrador. Solo se guarda en este equipo.', form);
    } else if (kind === 'setup') {
      gateEl = screen('Bienvenido a Teamit', null, el('p', { class: 'gate-sub', text: 'Teamit está instalado pero todavía no tiene ninguna cuenta. Para crearla, abre Teamit desde su icono (menú Inicio o junto al reloj): así se comprueba que eres tú quien está delante de este equipo.' }),
        el('button', { class: 'btn lg', type: 'button', text: 'Volver a comprobar', onclick: () => location.reload() }));
    } else {
      const user = el('input', { class: 'input', name: 'username', autocomplete: 'username', required: true });
      const pass = el('input', { class: 'input', name: 'password', type: 'password', autocomplete: 'current-password', required: true });
      const btn = el('button', { class: 'btn primary lg', type: 'submit', text: 'Entrar' });
      form = el('form', { class: 'gate-form', id: 'loginForm' }, field('Usuario', user), field('Contraseña', pass), err, btn);
      form.addEventListener('submit', async (e) => {
        e.preventDefault(); err.hidden = true; btn.disabled = true;
        const r = await call('POST', '/api/auth/login', { username: user.value.trim(), password: pass.value });
        btn.disabled = false;
        if (r.status === 200) { location.reload(); return; }
        pass.value = ''; pass.focus();
        fail(r.data.error || 'No se ha podido entrar.');
      });
      gateEl = screen('Entrar en Teamit', note || 'Tu equipo de IT formado por agentes de IA.', form);
      if (note) gateEl.querySelector('.gate-sub').classList.add('warn');
    }
    document.body.append(gateEl);
    setTimeout(() => { const f = gateEl && gateEl.querySelector('input'); if (f) f.focus(); }, 30);
  }
  function screen(title, sub, ...body) {
    return el('div', { class: 'gate', role: 'main' },
      el('div', { class: 'gate-card' },
        el('div', { class: 'gate-brand' }, el('span', { class: 'logo' }), el('span', { text: 'Teamit' })),
        el('h1', { text: title }),
        sub ? el('p', { class: 'gate-sub', text: sub }) : null,
        ...body));
  }

  async function logout() {
    await call('POST', '/api/auth/logout');
    location.reload();
  }

  /* ---------- arranque ---------- */
  // Se cumple con la sesión abierta; sin ella se queda pendiente (la entrada recarga la página al entrar).
  const whenReady = (async () => {
    const s = await call('GET', '/api/auth/session');
    if (s.status === 0) { ready = true; return true; } // sin servidor: lo dice la propia aplicación, con su botón de reintentar
    if (s.status === 200 && s.data && s.data.user) {
      ready = true;
      startStream();
      return true;
    }
    const st = await call('GET', '/api/setup');
    const needed = st.status === 200 && st.data && st.data.needed;
    const show = () => gate(needed ? 'setup' : 'login', !needed && setupToken ? 'Esta instalación ya tiene una cuenta: entra con ella.' : null);
    if (document.body) show(); else document.addEventListener('DOMContentLoaded', show);
    return new Promise(() => {});
  })();

  // Sin dictado de Windows, el botón de hablar solo aparece si la voz puede ir por ElevenLabs desde este navegador.
  whenReady.then(async () => {
    root.classList.add('no-voice');
    try { if (window.TeamitVoice && (await window.TeamitVoice.engine()) === 'elevenlabs') root.classList.remove('no-voice'); } catch { /* sin voz */ }
  });

  // En pantallas estrechas el lateral se abre con un botón y se cierra al elegir.
  document.addEventListener('DOMContentLoaded', () => {
    const top = document.getElementById('top');
    if (!top) return;
    const b = el('button', { id: 'navToggle', class: 'icon-btn', type: 'button', title: 'Secciones', 'aria-label': 'Secciones' });
    b.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
    b.onclick = () => root.classList.toggle('nav-open');
    top.prepend(b);
    window.addEventListener('hashchange', () => root.classList.remove('nav-open'));
    const scrim = document.getElementById('scrim');
    if (scrim) scrim.addEventListener('click', () => root.classList.remove('nav-open'));
  });

  window.TeamitWeb = { web: true, invoke, event, ready: whenReady, logout };
})();
