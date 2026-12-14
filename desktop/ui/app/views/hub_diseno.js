// El hub de diseño en la aplicación: la tarjeta de Diseños (si está conectado, sus canales y cuántos diseños hay en cada
// uno), la sección del mapa de Cerebro («Qué le afecta») y la pestaña «Mejoras pedidas» de Cerebro (lo que el equipo de
// agentes echa en falta en el hub, con su cuenta, sus ejemplos, su estado y «Copiar como petición»).
(function () {
  const { h, ui, api, icon } = TM;
  const nf = (n) => Number(n || 0).toLocaleString('es-ES');
  const STATUS = { nueva: ['Nueva', 'blue'], aceptada: ['Aceptada', 'ok'], descartada: ['Descartada', ''], hecha: ['Hecha', 'vio'] };

  async function copyText(text, what) {
    try { await navigator.clipboard.writeText(text); TM.toast(what + ' copiada', { kind: 'ok' }); }
    catch {
      const t = ui.textarea({ value: text, rows: 14, code: true });
      TM.modal({ title: what, sub: 'Cópiala y pégala donde haga falta.', wide: true, body: t, cancel: false, actions: [{ label: 'Cerrar', run: () => true }] });
      setTimeout(() => t.select(), 60);
    }
  }

  /* ---------------------------------------------------------------- Diseños: el hub */

  /** La tarjeta del hub para la pantalla Diseños. `box` se repinta sola al actualizar. */
  async function hubCard(box) {
    let d;
    try { d = await api('design-hub'); } catch (e) { box.replaceChildren(ui.notice(e.message, 'bad', { icon: 'x' })); return; }
    const admin = TM.isAdmin && TM.isAdmin();
    const paint = (busy) => {
      if (!d.hub || !d.connected) {
        box.replaceChildren(ui.card({ class: 'hub-card', title: 'Hub de diseño', icon: 'design', right: ui.badge(d.hub ? 'No se puede usar' : 'Sin conectar', 'warn', { dot: true }),
          sub: 'Las herramientas con las que el equipo diseña: «' + d.name + '».',
          body: h('div', { class: 'col', style: 'gap:10px' },
            ui.notice(d.hub ? 'Está en Integraciones, pero no se puede usar: ' + d.hub.reason.toLowerCase() + '. Mientras tanto, los agentes dicen que falta en vez de improvisar el diseño.' : 'El hub de diseño no está conectado. Mientras no lo esté, cuando alguien pida un diseño los agentes dirán que falta y cómo conectarlo, en vez de improvisarlo.', 'warn', { icon: 'flag' }),
            h('div', null, h('b', { class: 'small' }, 'Cómo conectarlo'), h('ol', { class: 'small', style: 'margin:6px 0 0 18px;padding:0' }, d.how_to_connect.map((s) => h('li', null, s)))),
            ui.btn('Abrir Integraciones', { small: true, icon: 'out', onclick: () => TM.go('integraciones') })) }));
        return;
      }
      const present = d.channels.filter((c) => c.present);
      const when = d.status_at ? 'Comprobado ' + TM.ago(d.status_at) : 'Sin comprobar todavía';
      const chips = h('div', { class: 'hub-chans', style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px' }, present.map((c) => h('div', { class: 'card', style: 'padding:8px 10px;display:flex;flex-direction:column;gap:2px', title: c.what },
        h('div', { class: 'row', style: 'gap:6px' }, h('span', { class: 'dot-s', style: 'width:8px;height:8px;border-radius:50%;background:' + (c.ok === false ? 'var(--bad)' : c.ok ? 'var(--ok)' : 'var(--tx4)') }), h('b', { class: 'grow ellipsis small' }, c.label), h('span', { class: 'mono muted small' }, c.id)),
        h('div', { class: 'muted small' }, c.projects == null ? (c.ok === false ? (c.detail || 'No responde') : 'Diseños: —') : nf(c.projects) + (c.projects === 1 ? ' diseño' : ' diseños')))));
      const restricted = (d.agents || []).filter((a) => !a.allowed);
      box.replaceChildren(ui.card({ class: 'hub-card', title: 'Hub de diseño', icon: 'design',
        right: h('div', { class: 'row', style: 'gap:6px' }, ui.badge('Conectado', 'ok', { dot: true }), admin ? ui.btn('Comprobar', { small: true, ghost: true, icon: 'refresh', disabled: busy, onclick: () => refresh() }) : null),
        sub: 'Los agentes diseñan aquí: «' + d.hub.name + '», ' + present.length + ' canales. ' + when + '.' + (d.status_error ? ' ' + d.status_error : ''),
        body: h('div', { class: 'col', style: 'gap:10px' },
          chips,
          admin && d.hub.reads_pending && d.hub.reads_pending.length ? ui.notice(nf(d.hub.reads_pending.length) + ' herramientas del hub que solo leen (resúmenes, huecos, valores válidos…) piden aprobación cada vez. Si las dejas como consulta, los agentes leen el diseño sin pedir permiso; lo que escribe en el hub sigue pidiendo aprobación.', 'blue', { icon: 'flag', action: ui.btn('Dejarlas como consulta', { small: true, onclick: async () => { d = await api('design-hub/reads', { method: 'POST' }); TM.toast('Hecho: las consultas del hub ya no piden aprobación', { kind: 'ok' }); paint(); } }) }) : null,
          admin && restricted.length ? ui.notice('Sus ajustes de Cerebro no dejan usar el hub a: ' + restricted.map((a) => a.name).join(', ') + '.', 'warn', { icon: 'lock', action: ui.btn('Abrir el mapa', { small: true, onclick: () => TM.go('cerebro', 'mapa') }) }) : null,
          admin && d.requests ? ui.notice('El equipo pide ' + nf(d.requests) + (d.requests === 1 ? ' mejora' : ' mejoras') + ' para el hub.', 'blue', { icon: 'spark', action: ui.btn('Ver', { small: true, onclick: () => TM.go('cerebro', 'mejoras') }) }) : null) }));
    };
    const refresh = async () => {
      paint(true);
      try { d = await api('design-hub/refresh', { method: 'POST' }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      paint(false);
    };
    paint(false);
    // Lo de estado_canales se guarda una hora: si es más viejo, se vuelve a preguntar en segundo plano (solo administradores).
    if (admin && d.connected && d.stale) refresh();
  }

  /* ---------------------------------------------------------------- Cerebro › mapa */

  /** La sección «Hub de diseño» de una entrada del mapa (null si no le afecta). */
  function mapSection(e, onchange) {
    const x = e.design_hub;
    if (!x) return null;
    const body = !x.connected
      ? h('div', { class: 'muted small' }, 'Sin conectar (' + String(x.reason || '').toLowerCase() + '): no recibe la habilidad ni la regla del hub; si le piden un diseño, dirá que falta el hub y cómo conectarlo.')
      : h('div', { class: 'col', style: 'gap:6px' },
        h('div', { class: 'cb-badges' }, ui.badge(x.name, 'ok', { dot: true }), ui.badge(x.channels.length + ' canales'),
          x.skill ? ui.badge('Habilidad «Diseñar con el hub» · ' + (x.skill === 'siempre' ? 'siempre' : 'bajo demanda'), 'blue') : ui.badge('Sin la habilidad del hub', 'warn'),
          x.allowed ? ui.badge(nf(x.count) + (x.restricted ? ' de ' + nf(x.total) : '') + ' herramientas permitidas') : ui.badge('Sus ajustes no le dejan usarlo', 'bad')),
        h('div', { class: 'muted small' }, 'Diseña en el hub: lo que escribe en él sigue pidiendo aprobación como cualquier cambio. Si le falta algo, lo pide en «Mejoras pedidas».'),
        !x.allowed && x.target ? h('div', null, ui.btn('Permitirle el hub', { small: true, icon: 'check', onclick: async () => { await api('design-hub/allow/' + encodeURIComponent(x.target), { method: 'POST' }); TM.toast('Hecho: ya puede usar el hub', { kind: 'ok' }); onchange && onchange(); } })) : null);
    return body;
  }

  /* ---------------------------------------------------------------- Cerebro › Mejoras pedidas */

  async function mejorasTab(body) {
    body.replaceChildren(ui.loading());
    let list = (await api('tool-requests')).requests;
    let filter = 'nueva';
    // Abrir la pestaña es haberlas visto: el elemento de la Bandeja desaparece hasta que el equipo pida algo nuevo.
    api('tool-requests/seen', { method: 'POST' }).catch(() => {});
    const top = h('div', { class: 'row wrap', style: 'gap:10px;margin-bottom:10px' });
    const box = h('div', { class: 'col', style: 'gap:10px' });
    body.replaceChildren(
      h('div', { class: 'muted small', style: 'margin-bottom:10px;max-width:880px' }, 'Lo que el equipo de agentes echa en falta en el hub de diseño al diseñar: una herramienta, un campo, un valor de una lista, un análisis, un límite o una respuesta confusa. Las parecidas se juntan y se cuentan. «Copiar como petición» deja la especificación lista para pegar en la sesión que mantiene el hub.'),
      top, box);
    const counts = () => Object.fromEntries(Object.keys(STATUS).map((k) => [k, list.filter((r) => r.status === k).length]));
    function paintTop() {
      const c = counts();
      top.replaceChildren(ui.chips([{ id: 'todas', label: 'Todas · ' + list.length }, ...Object.keys(STATUS).map((k) => ({ id: k, label: STATUS[k][0] + ' · ' + c[k] }))], filter, (id) => { filter = id; paintList(); }));
    }
    function card(r) {
      const s = r.suggestion || {};
      const st = STATUS[r.status] || [r.status, ''];
      const sel = ui.select(Object.keys(STATUS).map((k) => [k, STATUS[k][0]]), r.status, { onchange: async (v) => {
        try { const nr = await api('tool-requests/' + r.id, { method: 'PATCH', body: { status: v } }); list = list.map((x) => (x.id === r.id ? nr : x)); TM.toast('Marcada como ' + STATUS[v][0].toLowerCase(), { kind: 'ok' }); paintTop(); paintList(); }
        catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      } });
      sel.style.width = '140px';
      return ui.card({ class: 'tr-card', body: h('div', { class: 'col', style: 'gap:8px' },
        h('div', { class: 'row wrap', style: 'gap:8px' }, ui.badge(st[0], st[1], { dot: true }), ui.badge(r.channel_label), ui.badge(r.kind_label, 'vio'),
          r.blocking ? ui.badge(r.waiting && r.waiting.length ? 'Bloquea ' + r.waiting.length + (r.waiting.length === 1 ? ' tarea' : ' tareas') : 'Bloquea', 'warn') : null,
          h('b', { class: 'grow selectable', style: 'min-width:240px' }, r.blocking ? r.headline : r.missing),
          h('span', { class: 'muted small', title: 'Veces que lo ha pedido el equipo' }, 'Pedida ' + nf(r.occurrences) + (r.occurrences === 1 ? ' vez' : ' veces') + ' · ' + TM.ago(r.last_at))),
        h('div', { class: 'small selectable' }, h('b', null, 'Por qué importa: '), r.why),
        (s.nombre || s.entrada || s.salida) ? h('div', { class: 'small selectable' }, h('b', null, 'Propuesta: '), s.nombre ? h('span', { class: 'mono' }, s.nombre) : null,
          s.entrada ? h('div', { class: 'muted' }, 'Entrada: ' + s.entrada) : null, s.salida ? h('div', { class: 'muted' }, 'Salida: ' + s.salida) : null) : null,
        r.example ? h('div', { class: 'small selectable' }, h('b', null, 'Ejemplo: '), r.example) : null,
        r.tried && r.tried.length ? h('div', { class: 'small selectable' }, h('b', null, 'Lo que probó: '), r.tried.join('; ')) : null,
        r.sightings && r.sightings.length ? h('details', null, h('summary', { class: 'small' }, 'Quién y dónde (' + r.sightings.length + ')'),
          h('div', { class: 'col', style: 'gap:4px;margin-top:6px' }, r.sightings.map((x) => h('div', { class: 'small row wrap', style: 'gap:6px' },
            h('b', null, x.agent || 'Un agente'), h('span', { class: 'muted' }, x.where === 'ticket' ? 'en el ticket' : x.where === 'chat' ? 'en el chat' : ''),
            x.link ? h('a', { href: x.link }, x.ticket_title || (x.where === 'chat' ? 'conversación' : 'abrir')) : null,
            h('span', { class: 'muted' }, TM.ago(x.created_at)), x.why && x.why !== r.why ? h('div', { class: 'muted', style: 'flex-basis:100%' }, x.why) : null)))) : null,
        h('div', { class: 'row wrap', style: 'gap:8px' }, sel, h('span', { class: 'grow' }),
          r.blocking && ['nueva', 'aceptada'].includes(r.status) ? ui.btn('Ya está añadido', { small: true, primary: true, icon: 'check', onclick: async () => {
            try { const out = await api('tool-requests/' + r.id + '/added', { method: 'POST', body: {} }); list = list.map((x) => (x.id === r.id ? out.request : x)); TM.toast(out.done, { kind: 'ok' }); TM.emit('change'); paintTop(); paintList(); }
            catch (e) { TM.toast(e.message, { kind: 'bad' }); }
          } }) : null,
          r.blocking && ['nueva', 'aceptada'].includes(r.status) && TM.howTo ? ui.btn('No se puede, alternativa…', { small: true, ghost: true, icon: 'route', onclick: () => TM.howTo('gap', r.id, { onDone: async () => { list = (await api('tool-requests')).requests; paintTop(); paintList(); } }) }) : null,
          ui.btn('Copiar como petición', { small: true, icon: 'copy', onclick: async () => { const sp = await api('tool-requests/' + r.id + '/spec'); await copyText(sp.text, 'Petición'); } }))) });
    }
    function paintList() {
      const rows = list.filter((r) => filter === 'todas' || r.status === filter);
      if (!list.length) { box.replaceChildren(ui.card({ body: ui.empty('El equipo no ha pedido nada todavía', 'Cuando a un agente le falte algo en el hub de diseño para hacer mejor un diseño, aparecerá aquí.', { icon: 'spark' }) })); return; }
      if (!rows.length) { box.replaceChildren(ui.card({ body: ui.empty('Nada con ese estado', null, { icon: 'filter' }) })); return; }
      box.replaceChildren(...rows.map(card));
    }
    paintTop();
    paintList();
  }

  TM.hubDiseno = { hubCard, mapSection, mejorasTab };
})();
