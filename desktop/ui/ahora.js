// «Ahora»: lo que Teamit cree que estás haciendo, para confirmarlo o corregirlo con un clic, cuánto llevas (y ajustarlo) y,
// con eso, actualizar la incidencia o crear una en Gestión. Sirve igual en la ventanita de la tira (ahora.html), en «Mi tiempo»
// y en Hoy. Nada se escribe en Gestión hasta que pulsas el botón del formulario: tu clic es la aprobación.
(() => {
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
      else if (k === 'value') n.value = v;
      else if (v === true) n.setAttribute(k, '');
      else n.setAttribute(k, v);
    }
    const add = (c) => { if (c == null || c === false) return; if (Array.isArray(c)) c.forEach(add); else n.append(c instanceof Node ? c : document.createTextNode(String(c))); };
    kids.forEach(add);
    return n;
  };
  const fmt = (min) => { min = Math.max(0, Math.round(min || 0)); if (min < 60) return min + ' min'; const h = Math.floor(min / 60), m = min % 60; return h + ' h' + (m ? ' ' + m + ' min' : ''); };
  const SOURCE = { title: 'por el título de la ventana', rule: 'de lo que le corregiste antes', meeting: 'por la reunión', teamit: 'por lo que hiciste en Teamit', client: 'por el cliente', model: 'con IA, sin seguridad', user: 'porque lo dijiste tú' };
  const altText = (a) => '#' + a.ticket_ref + (a.ticket_title ? ' · ' + a.ticket_title : '') + (a.client ? ' · ' + a.client : '');

  /**
   * Monta «Ahora» en `root`. opts.api(method, path, body) → datos (lanza con .message si falla); opts.flush() (opcional) manda
   * antes las muestras pendientes; opts.compact: una sola línea (Hoy), que se abre entera con «Cambiar».
   */
  function mount(root, opts = {}) {
    const st = { data: null, sel: null, view: 'main', results: null, busy: false, err: '', done: '', compact: !!opts.compact };
    const api = opts.api;

    async function load(flush) {
      try { if (flush && opts.flush) await opts.flush(); } catch { /* lo que haya */ }
      try { st.data = await api('GET', '/api/time/now'); st.err = ''; } catch (e) { st.err = e.message; }
      st.sel = st.data && st.data.current ? st.data.current.minutes : null;
      draw();
    }
    async function send(body, okText) {
      st.busy = true; st.err = ''; draw();
      try {
        const cur = st.data.current;
        const minutes = st.sel !== cur.minutes ? st.sel : undefined;
        st.data = await api('POST', '/api/time/now', { block_ids: cur.block_ids, minutes, ...body });
        st.sel = st.data.current ? st.data.current.minutes : null;
        st.done = okText; st.results = null;
        if (opts.onChange) opts.onChange(st.data);
      } catch (e) { st.err = e.message; }
      st.busy = false; draw();
    }

    function timeRow(cur) {
      const input = el('input', { class: 'ah-min', type: 'number', min: '0', max: '960', step: '5', value: String(st.sel), title: 'Minutos', onchange: (e) => { const v = Math.round(Number(e.target.value)); if (Number.isFinite(v) && v >= 0 && v <= 960) { st.sel = v; draw(); } } });
      const chip = (label, fn) => el('button', { class: 'ah-chip', type: 'button', onclick: () => { st.sel = Math.max(0, Math.min(960, fn(st.sel))); draw(); } }, label);
      const changed = st.sel !== cur.minutes;
      return el('div', { class: 'ah-time' },
        el('div', { class: 'ah-lab' }, 'Tiempo dedicado'),
        el('div', { class: 'ah-took' }, el('b', null, '~' + fmt(st.sel)), changed ? el('span', { class: 'ah-mut' }, '  (Teamit midió ' + fmt(cur.measured_min) + ')') : el('span', { class: 'ah-mut' }, '  ¿No cuadra? Ajústalo:')),
        el('div', { class: 'ah-chips' }, chip('−15 min', (v) => v - 15), chip('+15 min', (v) => v + 15), chip('30 min', () => 30), chip('1 h', () => 60), input, el('span', { class: 'ah-mut' }, 'min')));
    }

    function pickList(list, emptyText) {
      if (!list || !list.length) return emptyText ? el('div', { class: 'ah-mut ah-pad' }, emptyText) : null;
      return el('div', { class: 'ah-list' }, list.map((a) => el('button', { class: 'ah-alt', type: 'button', disabled: st.busy, title: altText(a), onclick: () => send({ action: 'assign', ticket_ref: a.ticket_ref, ticket_title: a.ticket_title, client: a.client }, 'Puesto en #' + a.ticket_ref + '. La próxima vez irá solo.') },
        el('span', { class: 'ah-ref' }, '#' + a.ticket_ref), el('span', { class: 'ah-alt-t' }, [a.ticket_title, a.client].filter(Boolean).join(' · ') || 'Ticket'), a.why ? el('span', { class: 'ah-why' }, a.why) : null)));
    }

    function search() {
      let timer = null;
      const q = el('input', { class: 'ah-search', placeholder: 'Buscar un ticket o escribir su número…', 'aria-label': 'Buscar un ticket' });
      q.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const v = q.value.trim();
          if (!v) { st.results = null; drawResults(); return; }
          try { st.results = (await api('GET', '/api/time/tickets?q=' + encodeURIComponent(v))).tickets; } catch { st.results = []; }
          drawResults();
        }, 220);
      });
      q.addEventListener('keydown', (e) => {
        const v = q.value.trim().replace(/^#/, '');
        if (e.key === 'Enter' && /^\d{3,10}$/.test(v)) send({ action: 'assign', ticket_ref: v }, 'Puesto en #' + v + '.');
      });
      const box = el('div', { class: 'ah-results' });
      const drawResults = () => box.replaceChildren(...[pickList(st.results, st.results && !st.results.length ? 'No conozco ese ticket. Si sabes su número, escríbelo y pulsa Intro.' : '')].filter(Boolean));
      drawResults();
      return [q, box];
    }

    function suggestion(sg) {
      if (!sg) return null;
      if (sg.kind === 'update') {
        return el('div', { class: 'ah-sug' }, el('div', null, '¿Apuntar en la incidencia #' + sg.ticket_ref + ' lo que has hecho?'),
          el('button', { class: 'ah-btn', type: 'button', onclick: () => { st.view = 'update'; draw(); } }, 'Actualizar incidencia'));
      }
      return el('div', { class: 'ah-sug' }, el('div', null, 'Trabajo' + (sg.client ? ' de ' + sg.client : '') + ' sin incidencia.'),
        el('button', { class: 'ah-btn', type: 'button', onclick: () => { st.view = 'create'; draw(); } }, 'Crear incidencia'));
    }

    function draw() {
      const d = st.data;
      if (st.view === 'update' && d && d.suggestion) return root.replaceChildren(updateForm(api, { ...d.suggestion, minutes: st.sel ?? d.suggestion.minutes }, { onDone: done, onCancel: back }));
      if (st.view === 'create' && d && d.suggestion) return root.replaceChildren(createForm(api, { ...d.suggestion, minutes: st.sel ?? d.suggestion.minutes }, { onDone: done, onCancel: back }));
      const cur = d && d.current;
      if (!d) return root.replaceChildren(el('div', { class: 'ah ah-pad ah-mut' }, st.err || 'Cargando…'));
      if (!cur) {
        return root.replaceChildren(el('div', { class: 'ah' + (st.compact ? ' compact' : '') }, el('div', { class: 'ah-mut' + (st.compact ? '' : ' ah-pad') }, 'Ahora mismo no hay actividad registrada.')));
      }
      const where = [cur.app, cur.title].filter(Boolean).join(' · ');
      const kicker = cur.personal ? 'Marcado como personal' : cur.confirmed ? 'Apuntado en' : cur.guess ? 'Teamit cree que es' : 'Todavía sin ticket';
      const head = el('div', { class: 'ah-head' },
        el('span', { class: 'ah-dot' + (cur.confirmed ? ' ok' : cur.ask ? ' ask' : '') }),
        el('div', { class: 'ah-what' },
          st.compact ? null : el('div', { class: 'ah-lab' }, kicker),
          el('div', { class: 'ah-t' }, cur.guess || cur.confirmed ? (cur.text || 'Sin ticket') : 'No sé a qué ticket va'),
          el('div', { class: 'ah-s' }, cur.personal ? 'No cuenta ni se imputa' : cur.confirmed ? 'Confirmado por ti' + (where ? ' · ' + where : '') : cur.guess ? 'Lo deduce ' + (SOURCE[cur.guess.match_source] || 'sin confirmar') + (where ? ' · ' + where : '') : where ? 'Estás en ' + where : '')));
      if (st.compact) {
        return root.replaceChildren(el('div', { class: 'ah compact' }, el('div', { class: 'ah-line' }, el('span', { class: 'ah-mut' }, 'Ahora:'), head,
          el('span', { class: 'ah-mut ah-nw' }, '~' + fmt(cur.minutes)),
          !cur.confirmed && cur.guess ? el('button', { class: 'ah-btn primary sm', type: 'button', disabled: st.busy, onclick: () => send({ action: 'confirm' }, 'Confirmado') }, 'Sí') : null,
          el('button', { class: 'ah-btn sm', type: 'button', onclick: () => { st.compact = false; draw(); } }, 'Cambiar'))));
      }
      const [q, results] = search();
      const body = el('div', { class: 'ah' },
        head,
        cur.personal ? null : timeRow(cur),
        el('div', { class: 'ah-acts' },
          cur.guess && !cur.personal ? el('button', { class: 'ah-btn primary', type: 'button', disabled: st.busy || (cur.confirmed && st.sel === cur.minutes), onclick: () => send({ action: 'confirm' }, cur.confirmed ? 'Tiempo guardado' : 'Confirmado. Lo recordaré.') }, cur.confirmed ? 'Guardar tiempo' : '✓ Sí, es esto') : null,
          cur.personal ? null : el('button', { class: 'ah-btn ghost', type: 'button', disabled: st.busy, title: 'No cuenta como trabajo y no se imputa', onclick: () => send({ action: 'personal' }, 'Fuera: no cuenta ni se imputa.') }, 'No es trabajo')),
        st.done ? el('div', { class: 'ah-ok' }, st.done) : null,
        st.err ? el('div', { class: 'ah-err' }, st.err) : null,
        suggestion(d.suggestion),
        el('div', { class: 'ah-lab' }, cur.guess ? '¿No es eso? Elige el ticket' : '¿A qué ticket va? Elígelo'),
        pickList(d.alternatives, 'Aún no hay tickets de hoy ni recientes.'),
        q, results);
      root.replaceChildren(body);
    }
    function back() { st.view = 'main'; draw(); }
    function done(text) { st.view = 'main'; st.done = text; load(false); if (opts.onChange) opts.onChange(st.data); }

    load(true);
    return { refresh: (flush) => load(flush), state: st };
  }

  /* ---------- formularios: nada se escribe hasta pulsar su botón ---------- */

  /** Nota interna en la incidencia (comentar_ticket de Gestión) y, si quieres, el tiempo en la misma nota. */
  function updateForm(api, sg, { onDone, onCancel } = {}) {
    const note = el('textarea', { class: 'ah-in', rows: '4' }); note.value = sg.note || '';
    const imp = el('input', { type: 'checkbox' });
    const err = el('div', { class: 'ah-err', hidden: true });
    const go = el('button', { class: 'ah-btn primary', type: 'button', onclick: async () => {
      err.hidden = true; go.disabled = true;
      try {
        const r = await api('POST', '/api/time/incident', { action: 'update', ticket_ref: sg.ticket_ref, ticket_title: sg.ticket_title, client: sg.client, note: note.value.trim(), impute: imp.checked, minutes: sg.minutes, day: sg.day, block_ids: sg.block_ids });
        if (r.status !== 'applied') throw new Error(r.error || 'No se ha podido');
        onDone && onDone(imp.checked ? 'Nota añadida y ' + fmt(sg.minutes) + ' imputados en #' + sg.ticket_ref + '. No se puede deshacer desde Teamit.' : 'Nota interna añadida en #' + sg.ticket_ref + '.');
      } catch (e) { err.textContent = e.message; err.hidden = false; go.disabled = false; }
    } }, 'Añadir nota interna');
    return el('div', { class: 'ah ah-form' },
      el('div', { class: 'ah-t' }, 'Actualizar incidencia #' + sg.ticket_ref),
      el('div', { class: 'ah-mut' }, (sg.ticket_title ? sg.ticket_title + ' · ' : '') + 'Nota interna (el cliente no la ve), con Gestión BandIT.'),
      el('label', { class: 'ah-f' }, 'Lo que has hecho', note),
      el('label', { class: 'ah-check' }, imp, 'Imputar también ' + fmt(sg.minutes)),
      err,
      el('div', { class: 'ah-acts' }, go, el('button', { class: 'ah-btn ghost', type: 'button', onclick: () => onCancel && onCancel() }, 'Cancelar')));
  }

  /**
   * Crear incidencia en Gestión BandIT con lo que revisas. Los desplegables (cliente, nivel, categoría, tipo de actuación…)
   * salen de Gestión; si no se pueden cargar, los escribes tú. Nunca se rellenan con valores inventados.
   */
  function createForm(api, sg, { onDone, onCancel, bare = false } = {}) {
    const title = bare ? null : el('div', { class: 'ah-t' }, 'Crear incidencia');
    const wrap = el('div', { class: 'ah ah-form' }, title, el('div', { class: 'ah-mut' }, 'Cargando los valores de Gestión…'));
    (async () => {
      let opt = null, missing = null;
      try { const r = await api('GET', '/api/time/incident/options'); opt = r.options; missing = r.missing; } catch (e) { missing = { reason: e.message }; }
      const o = opt || {};
      const lists = [];
      const field = (label, name, list, value, o2 = {}) => {
        let c;
        if (list && list.length && list.length <= 60) {
          c = el('select', { class: 'ah-in', name }, el('option', { value: '' }, o2.optional ? '(sin indicar)' : 'Elige…'), list.map((v) => el('option', { value: v }, v)));
          c.value = list.includes(value) ? value : '';
        } else {
          const id = 'ah-dl-' + name;
          c = el('input', { class: 'ah-in', name, list: list && list.length ? id : null, value: value || '', placeholder: list && list.length ? 'Escribe para buscar' : 'Tal como está en Gestión' });
          if (list && list.length) lists.push(el('datalist', { id }, list.map((v) => el('option', { value: v }))));
        }
        return el('label', { class: 'ah-f' }, label + (o2.optional ? '' : ' *'), c);
      };
      const known = (list, v) => (list && list.length ? (list.includes(v) ? v : '') : v);
      const f = {
        organization: field('Cliente', 'organization', o.organizations, known(o.organizations, sg.client || '')),
        subject: el('label', { class: 'ah-f' }, 'Asunto *', el('input', { class: 'ah-in', name: 'subject', value: sg.subject || '' })),
        description: el('label', { class: 'ah-f' }, 'Descripción', (() => { const t = el('textarea', { class: 'ah-in', name: 'description', rows: '3' }); t.value = sg.description || ''; return t; })()),
        group: field('Nivel', 'group', o.groups, ''),
        category_main: field('Categoría', 'category_main', o.categories, ''),
        action_type: field('Tipo de actuación', 'action_type', o.action_types, ''),
        on_site: field('Presencial', 'on_site', o.on_site, '', { optional: true }),
      };
      const imp = el('input', { type: 'checkbox' });
      const err = el('div', { class: 'ah-err', hidden: true });
      const val = (k) => { const c = f[k].querySelector('input, select, textarea'); return c ? c.value.trim() : ''; };
      const go = el('button', { class: 'ah-btn primary', type: 'button', disabled: !!(missing && !opt && /crear_ticket|Gestión BandIT activo|desactivadas/.test(missing.reason || '')), onclick: async () => {
        err.hidden = true;
        const fields = Object.fromEntries(Object.keys(f).map((k) => [k, val(k)]).filter(([, v]) => v));
        const lack = [['organization', 'Cliente'], ['subject', 'Asunto'], ['group', 'Nivel'], ['category_main', 'Categoría'], ['action_type', 'Tipo de actuación']].filter(([k]) => !fields[k]).map(([, l]) => l);
        if (lack.length) { err.textContent = 'Falta: ' + lack.join(', '); err.hidden = false; return; }
        go.disabled = true;
        try {
          const r = await api('POST', '/api/time/incident', { action: 'create', fields, impute: imp.checked, minutes: sg.minutes, day: sg.day, block_ids: sg.block_ids });
          if (r.status !== 'created') throw new Error(r.error || 'Gestión no la ha creado');
          onDone && onDone((r.ticket_ref ? 'Incidencia #' + r.ticket_ref + ' creada en Gestión.' : 'Incidencia creada en Gestión.') + (r.imputed ? (r.imputed.status === 'applied' ? ' ' + fmt(sg.minutes) + ' imputados.' : ' El tiempo no se ha podido imputar: ' + (r.imputed.error || '')) : '') + (r.note ? ' ' + r.note : ''));
        } catch (e) { err.textContent = e.message; err.hidden = false; go.disabled = false; }
      } }, 'Crear incidencia en Gestión');
      wrap.replaceChildren(
        ...(title ? [title] : []),
        el('div', { class: 'ah-mut' }, 'En Gestión BandIT, a tu nombre. Revisa los campos: no se crea nada hasta que pulses el botón.'),
        ...(missing ? [el('div', { class: 'ah-warn' }, missing.reason + (opt ? '' : ' Escribe los valores tal como están en Gestión.'))] : []),
        f.organization, f.subject, f.description,
        el('div', { class: 'ah-grid' }, f.group, f.category_main, f.action_type, f.on_site),
        ...(sg.minutes ? [el('label', { class: 'ah-check' }, imp, 'Imputar ' + fmt(sg.minutes) + ' en la incidencia nueva')] : []),
        err,
        el('div', { class: 'ah-acts' }, go, el('button', { class: 'ah-btn ghost', type: 'button', onclick: () => onCancel && onCancel() }, 'Cancelar')),
        ...lists);
    })();
    return wrap;
  }

  window.Ahora = { mount, createForm, updateForm, fmt };
})();
