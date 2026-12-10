// Lo común a «la mano» y al panel: hablar con Teamit, cómo se llama cada cosa que te espera y cómo se responde.
// Cada elemento de /api/inbox ya trae sus acciones con su ruta: aquí no hace falta saber de cada tipo.
(function () {
  const T = window.__TAURI__ && window.__TAURI__.core;
  const inv = (c, a) => (T ? T.invoke(c, a) : Promise.resolve(null));

  async function api(path, { method = 'GET', body } = {}) {
    const r = T ? await T.invoke('api', { method, path, body: body ?? null }) : { status: 0, data: {} };
    const j = (r && r.data) || {};
    if (!r || r.status === 0) { const e = new Error(j.error || 'No hay conexión con Teamit. ¿Está abierto?'); e.status = 0; throw e; }
    if (r.status === 401) { const e = new Error('Entra en Teamit para ver lo que te espera.'); e.status = 401; e.login = true; throw e; }
    if (r.status >= 400) { const e = new Error(j.error || 'Teamit respondió ' + r.status); e.status = r.status; throw e; }
    return j;
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };

  // Qué hace cada tipo, en una frase corta junto al nombre de quien lo pide.
  const VERB = {
    question: 'te pregunta', approval: 'pide permiso', change: 'quiere cambiar algo', vm: 'pide una máquina',
    proposal: 'te propuso', notice: 'ha visto algo', blocked: 'se ha atascado', review: 'ha terminado', meeting: 'te prepara una reunión',
  };

  /** «en 12 min», «ahora», «hace 5 min»: para lo que tiene hora (reuniones). */
  function until(ms) {
    const m = Math.round((ms - Date.now()) / 60000);
    if (m > 90) return 'a las ' + new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    if (m > 0) return 'en ' + m + ' min';
    if (m > -2) return 'ahora';
    return 'empezó hace ' + -m + ' min';
  }

  // Cada agente con su color, siempre el mismo: lo reconoces de un vistazo.
  const HUES = [24, 200, 152, 280, 340, 48, 112, 228];
  function hue(id) { let h = 0; for (const c of String(id || 'x')) h = (h * 31 + c.charCodeAt(0)) >>> 0; return HUES[h % HUES.length]; }
  function orb(who, size = 34) {
    const name = (who && who.name) || 'Teamit';
    const h = hue(who && who.id);
    const ini = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
    return '<span class="orb" style="--h:' + h + ';width:' + size + 'px;height:' + size + 'px;font-size:' + Math.round(size * 0.36) + 'px" aria-hidden="true">' + esc(ini) + '</span>';
  }

  function ago(ms) {
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return 'ahora';
    if (s < 3600) return 'hace ' + Math.floor(s / 60) + ' min';
    if (s < 86400) return 'hace ' + Math.floor(s / 3600) + ' h';
    return 'hace ' + Math.floor(s / 86400) + ' d';
  }

  /** Ejecuta una acción del elemento. Para responder a una pregunta, `text` es la respuesta. */
  async function act(item, action, text) {
    // Abrir algo de fuera (el enlace de la reunión): lo abre Windows, no Teamit.
    if (action.method === 'OPEN') { await inv('open_url', { url: action.path }); return; }
    const body = action.reply ? { answer: text } : action.body;
    const path = action.path.startsWith('/api/') ? action.path : '/api/' + action.path.replace(/^\//, '');
    await api(path, { method: action.method, body });
    setTimeout(() => inv('refresh_inbox'), 1400);
  }

  const DONE = {
    answer: 'Respuesta enviada', approve: 'Aprobado', reject: 'Rechazado', apply: 'Hecho', dismiss: 'Descartado',
    accept: 'Encargado al equipo', snooze: 'Vuelve en 1 hora', done: 'Dado por bueno', redo: 'Vuelve a la cola', retry: 'Reintentando', open: 'Abierto',
  };

  /** Lo último que has hecho sobre este elemento y que todavía se puede deshacer. */
  async function lastUndo(item) {
    try {
      const list = await api('/api/undo');
      return list.find((u) => u.can_undo && (u.entity_id === item.id || u.entity_id === item.ticket_id)) || null;
    } catch { return null; }
  }

  /**
   * Dibuja un elemento: quién, qué pide, qué propone y cómo se responde.
   * opts: { orbSize, live, head (html extra a la derecha), later(), view(), onDone(texto), onFocus(), onBlur() }
   */
  function render(item, opts = {}) {
    const box = el('<div class="item" style="--h:' + hue(item.who && item.who.id) + '"></div>');
    const who = item.who || {};
    const when = item.starts_at ? '<span class="' + (item.soon ? 'urg soon' : '') + '">' + esc(until(item.starts_at)) + '</span>' : '';
    const meta = [item.from ? 'de ' + esc(item.from) : '', item.severity === 'urgent' ? '<span class="urg">Urgente</span>' : '', when, item.reminder ? 'vuelve' : '', item.starts_at ? '' : ago(item.created_at)].filter(Boolean).join(' · ');
    box.append(el('<div class="head">' + orb(who, opts.orbSize || 34).replace('class="orb"', 'class="orb' + (opts.live ? ' live' : '') + '"') +
      '<div class="who"><div><b>' + esc(who.name || 'Teamit') + '</b> ' + esc(VERB[item.kind] || '') + '</div><div class="meta">' + meta + '</div></div>' + (opts.head || '') + '</div>'));
    box.append(el('<div class="ttl">' + esc(item.title) + '</div>'));
    if (item.context && item.kind !== 'question') box.append(el('<div class="ctx">' + esc(item.context) + '</div>'));
    if (item.context && item.kind === 'question') box.append(el('<div class="ctx">En «' + esc(item.context) + '»</div>'));
    const text = [item.ask, item.body].filter(Boolean).join('\n');
    if (text) box.append(el('<div class="sub">' + esc(text) + '</div>'));
    if (item.proposal) box.append(el('<div class="prop">' + esc(item.proposal) + '</div>'));

    const err = el('<div class="err" hidden></div>');
    const finish = async (label, action) => {
      box.querySelectorAll('.opts, .reply, .acts, .err').forEach((n) => n.remove());
      const done = el('<div class="done"><span class="ok">✓</span><span class="grow">' + esc(label) + '</span></div>');
      box.append(done);
      opts.onDone && opts.onDone(label);
      if (action.method === 'OPEN') return;
      // Un toque y se deshace, mientras nada haya avanzado.
      const u = await lastUndo(item);
      if (!u) return;
      const b = el('<button class="undo">Deshacer</button>');
      b.onclick = async () => {
        b.disabled = true;
        try { await api('/api/undo/' + u.id, { method: 'POST' }); done.innerHTML = '<span class="ok">↶</span><span class="grow">Deshecho: vuelve a estar pendiente</span>'; setTimeout(() => inv('refresh_inbox'), 600); opts.onUndo && opts.onUndo(); }
        catch (e) { b.remove(); done.append(el('<span class="meta">' + esc(e.message) + '</span>')); }
      };
      done.append(b);
    };
    const run = async (action, textValue, btn) => {
      if (btn) btn.disabled = true;
      err.hidden = true;
      try { await act(item, action, textValue); finish(DONE[action.id] || 'Hecho', action); }
      catch (e) { err.textContent = e.message; err.hidden = false; if (btn) btn.disabled = false; }
    };

    const reply = (item.actions || []).find((a) => a.reply);
    if (reply) {
      if (item.options && item.options.length) {
        const o = el('<div class="opts"></div>');
        for (const opt of item.options) {
          const b = el('<button class="opt"></button>'); b.textContent = opt;
          b.onclick = () => run(reply, opt, b);
          o.append(b);
        }
        box.append(o);
      }
      const r = el('<div class="reply"><input placeholder="Escribe tu respuesta…" aria-label="Tu respuesta a ' + esc(who.name || '') + '">' +
        '<button class="send" aria-label="Enviar respuesta"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button></div>');
      const input = r.querySelector('input');
      const send = () => { if (input.value.trim()) run(reply, input.value.trim(), r.querySelector('.send')); else input.focus(); };
      r.querySelector('.send').onclick = send;
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); if (e.key === 'Escape') { input.blur(); opts.onBlur && opts.onBlur(); } });
      input.addEventListener('mousedown', () => opts.onFocus && opts.onFocus());
      input.addEventListener('focus', () => opts.onFocus && opts.onFocus());
      box.append(r);
    }

    const acts = el('<div class="acts"></div>');
    let first = true;
    for (const a of item.actions || []) {
      if (a.reply) continue;
      const b = el('<button class="btn"></button>');
      b.className = 'btn ' + (a.primary && first ? 'primary' : 'soft');
      if (a.primary) first = false;
      b.textContent = a.label;
      b.onclick = () => run(a, null, b);
      acts.append(b);
    }
    if (opts.later) { const b = el('<button class="btn ghost push">Luego</button>'); b.onclick = opts.later; acts.append(b); }
    if (opts.view !== false) {
      const b = el('<button class="btn ghost' + (opts.later ? '' : ' push') + '">Ver</button>');
      b.onclick = () => { opts.view ? opts.view() : 0; inv('open_teamit', { path: '/' + (String(item.link || '').startsWith('#/') ? item.link : '#/avisos') }); };
      acts.append(b);
    }
    box.append(acts, err);
    return box;
  }

  window.Inbox = { T, inv, api, esc, el, VERB, orb, ago, until, act, DONE, hue, render, lastUndo };
})();
