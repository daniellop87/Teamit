// «Catálogo» (administración): las piezas con las que la IA compone las vistas. Galería con cada pieza dibujada con sus
// ejemplos y su JSON, iconos, ilustraciones, acciones, proveedores de datos y un área de pruebas (validar, dibujar y
// componer con el modelo barato).
TM.view('catalogo', {
  title: 'Catálogo', icon: 'design', group: 'Administración', order: 47, admin: true,
  async render(root, param) {
    const { h, ui, api } = TM;
    const V = window.TeamitVista;
    const VT = TM.vista;
    if (!V || !VT) { root.replaceChildren(ui.empty('No disponible', 'Falta el catálogo de vistas.')); return; }
    let manifest = null;
    try { manifest = await VT.loadCtx(); } catch { manifest = null; }
    const ctx = VT.ctx();
    const comps = Object.values(V.COMPONENTS);
    const tabs = [
      { id: 'piezas', label: 'Piezas', count: comps.length },
      { id: 'iconos', label: 'Iconos', count: Object.keys(V.ICONS).length },
      { id: 'dibujos', label: 'Ilustraciones', count: Object.keys(V.ILLUSTRATIONS).length },
      { id: 'acciones', label: 'Acciones', count: Object.keys(V.ACTIONS).length },
      { id: 'datos', label: 'Datos', count: Object.keys(ctx.providers || {}).length },
      { id: 'probar', label: 'Probar' },
    ];
    const tab = tabs.some((t) => t.id === param) ? param : 'piezas';
    const body = h('div', { class: 'vs-cat' });
    const json = (o) => JSON.stringify(o, null, 2);
    const copyText = (text, what) => navigator.clipboard.writeText(text).then(() => TM.toast(what + ' copiado', { kind: 'ok' })).catch(() => TM.toast('No se ha podido copiar', { kind: 'bad' }));

    /* ---------- piezas ---------- */
    function piezas() {
      const st = { fam: '', q: '' };
      const list = h('div', { class: 'vs-cat-list' });
      const fams = [{ id: '', label: 'Todas' }, ...Object.entries(V.FAMILIES).map(([id, label]) => ({ id, label: label + ' · ' + comps.filter((c) => c.family === id).length }))];
      const propLine = (c) => Object.keys(c.props || {}).filter((k) => !['state', 'stateText', 'ariaLabel'].includes(k)).map((k) => ((c.req || []).includes(k) ? k + '*' : k)).join(', ');
      function card(c) {
        const pre = h('pre', { class: 'vs-cat-json', hidden: true }, json(c.examples && c.examples.length === 1 ? c.examples[0] : c.examples));
        const demo = h('div', { class: 'vs-cat-demo' });
        // Se dibujan por tandas (son muchas): la galería abre rápido y sigue dibujando sin bloquear.
        const draw = () => { if (demo.dataset.done) return; demo.dataset.done = '1'; demo.replaceChildren(...(c.examples || []).map((ex) => VT.render({ v: 1, blocks: [ex] }, { demo: true, showTitle: false, ctx: { ...ctx, isAdmin: true } }))); };
        pending.push(draw);
        return h('section', { class: 'card vs-cat-card', id: 'pieza-' + c.type.replace(/\./g, '-') },
          h('div', { class: 'vs-cat-h' },
            h('div', { class: 'grow' }, h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, h('b', null, c.title), h('code', { class: 'vs-cat-type' }, c.type), ui.badge(V.FAMILIES[c.family]), c.bind ? ui.badge('datos vivos', 'blue', { title: 'Admite data: { provider, params }' }) : null),
              h('div', { class: 'muted small', style: 'margin-top:3px' }, c.desc)),
            h('div', { class: 'row', style: 'gap:4px' },
              VT.iconBtn('code', 'Ver el JSON', () => { pre.hidden = !pre.hidden; }),
              VT.iconBtn('copy', 'Copiar el JSON', () => copyText(json(c.examples[0]), 'JSON')))),
          h('div', { class: 'vs-cat-props small' }, h('span', { class: 'muted' }, 'Props: '), propLine(c) || '—'),
          demo, pre);
      }
      function draw() {
        const q = st.q.trim().toLowerCase();
        const shown = comps.filter((c) => (!st.fam || c.family === st.fam) && (!q || (c.type + ' ' + c.title + ' ' + c.desc).toLowerCase().includes(q)));
        pending = [];
        const gen = ++drawGen;
        // Por familias, cada una con su título; dentro, en dos columnas.
        const groups = Object.keys(V.FAMILIES).map((f) => [f, shown.filter((c) => c.family === f)]).filter(([, cs]) => cs.length);
        list.replaceChildren(...(shown.length
          ? groups.map(([f, cs]) => h('div', { class: 'vs-cat-fam' }, h('div', { class: 'nav-group' }, V.FAMILIES[f] + ' · ' + cs.length), h('div', { class: 'vs-cat-cols' + (f === 'diagram' ? ' one' : '') }, ...cs.map(card))))
          : [ui.card({ body: ui.empty('Sin resultados', 'Prueba con otras palabras.', { icon: 'search' }) })]));
        const next = () => { if (gen !== drawGen) return; pending.splice(0, 8).forEach((f) => f()); if (pending.length) setTimeout(next, 16); };
        next();
      }
      let pending = [], drawGen = 0;
      draw();
      return h('div', null,
        h('div', { class: 'row wrap', style: 'gap:10px;margin-bottom:12px' }, ui.chips(fams, '', (f) => { st.fam = f; draw(); }), h('span', { class: 'grow' }),
          ui.input({ placeholder: 'Buscar pieza…', oninput: (e) => { st.q = e.target.value; draw(); } })),
        list);
    }

    /* ---------- iconos e ilustraciones ---------- */
    function iconos() {
      const grid = h('div');
      let q = '';
      const GROUPS = { ui: 'Interfaz', it: 'IT e infraestructura', trabajo: 'Trabajo', graficos: 'Gráficos', ficheros: 'Ficheros' };
      function draw() {
        grid.replaceChildren(...Object.entries(V.ICON_GROUPS).map(([g, names]) => {
          const shown = names.filter((n) => !q || n.includes(q));
          if (!shown.length) return null;
          return h('div', { class: 'vs-cat-group' }, h('div', { class: 'nav-group' }, (GROUPS[g] || g) + ' · ' + shown.length),
            h('div', { class: 'vs-icon-grid' }, ...shown.map((n) => h('button', { class: 'vs-icon-tile', type: 'button', title: 'Copiar «' + n + '»', onclick: () => copyText(n, 'Nombre') }, VT.icon(n, 22), h('span', null, n)))));
        }).filter(Boolean));
      }
      draw();
      return h('div', null, h('div', { class: 'row', style: 'margin-bottom:12px' }, ui.input({ placeholder: 'Buscar icono…', oninput: (e) => { q = e.target.value.trim().toLowerCase(); draw(); } })), grid);
    }
    function dibujos() {
      return h('div', { class: 'vs-illus-grid' }, ...Object.entries(V.ILLUSTRATIONS).map(([n, d]) =>
        h('button', { class: 'card vs-illus-tile', type: 'button', title: 'Copiar «' + n + '»', onclick: () => copyText(n, 'Nombre') }, V.dom.illus(n, 'md'), h('b', null, d.title), h('code', { class: 'small' }, n))));
    }

    /* ---------- acciones y datos ---------- */
    function acciones() {
      const rows = Object.values(V.ACTIONS).map((a) => h('tr', null,
        h('td', null, h('code', null, a.id)), h('td', null, h('div', null, a.label), h('div', { class: 'muted small' }, a.desc)),
        h('td', null, Object.keys(a.args || {}).map((k) => ((a.req || []).includes(k) ? k + '*' : k)).join(', ') || '—'),
        h('td', null, a.writes ? ui.badge('Escribe', 'warn', { title: 'Siempre con confirmación visual' }) : ui.badge('Lee')),
        h('td', { class: 'small' }, a.writes ? a.confirm : '—'),
        h('td', null, a.permission === 'admin' ? ui.badge('Admin', 'vio') : 'Todos')));
      return ui.card({ body: h('div', { class: 'vs-cat-table' }, h('table', { class: 'vs-table' }, h('thead', null, h('tr', null, ...['Acción', 'Qué hace', 'Datos', 'Tipo', 'Confirmación', 'Quién'].map((t) => h('th', null, t)))), h('tbody', null, ...rows))) });
    }
    function datos() {
      const ps = Object.entries(ctx.providers || {});
      if (!ps.length) return ui.card({ body: ui.empty('Sin proveedores', manifest ? 'No hay proveedores de datos para ti.' : 'No se ha podido leer el catálogo del servidor.') });
      return ui.card({ body: h('div', { class: 'vs-cat-table' }, h('table', { class: 'vs-table' },
        h('thead', null, h('tr', null, ...['Proveedor', 'Qué trae', 'Parámetros', 'Campos', 'Quién'].map((t) => h('th', null, t)))),
        h('tbody', null, ...ps.map(([id, p]) => h('tr', null, h('td', null, h('code', null, id)), h('td', null, p.desc),
          h('td', { class: 'small' }, Object.entries(p.params || {}).map(([k, s]) => k + ' (' + s + ')').join(', ') || '—'),
          h('td', { class: 'small' }, (p.fields || []).join(', ') || '—'), h('td', null, p.permission === 'admin' ? ui.badge('Admin', 'vio') : 'Cada cual lo suyo')))))) });
    }

    /* ---------- área de pruebas ---------- */
    function probar() {
      const sample = { v: 1, title: 'Semana del equipo', layout: 'page', blocks: [
        { type: 'grid', props: { columns: 3, children: [
          { type: 'kpi', props: { label: 'Tickets abiertos', value: 26, delta: -3, good: 'down', icon: 'ticket' } },
          { type: 'kpi', props: { label: 'Horas imputadas', value: 31.5, unit: 'h', icon: 'clock' } },
          { type: 'kpi', props: { label: 'Avisos urgentes', value: 2, icon: 'bell' } }] } },
        { type: 'chart.bar', props: { title: 'Tickets por estado', items: [{ label: 'Por hacer', value: 9 }, { label: 'En curso', value: 7 }, { label: 'Revisión', value: 4 }, { label: 'Bloqueado', value: 2 }] } },
        { type: 'actionbar', props: { text: '¿Te lo recuerdo?', align: 'between' }, actions: [{ id: 'reminder.create', label: 'Recordármelo el lunes', args: { title: 'Revisar la semana', due: '2026-12-14' } }] }] };
      const ta = ui.textarea({ value: json(sample), rows: 18, code: true });
      const out = h('div', { class: 'vs-cat-out' });
      const info = h('div', { class: 'muted small' });
      let last = null;
      const show = (r, extra) => {
        last = r.spec;
        info.replaceChildren(r.issues && r.issues.length ? h('details', { class: 'vs-issues', open: true }, h('summary', null, r.issues.length + (r.issues.length === 1 ? ' cosa quitada al validar' : ' cosas quitadas al validar')), h('ul', null, ...r.issues.map((i) => h('li', null, i)))) : h('span', null, r.spec ? 'Válida: sin nada que quitar.' : ''), extra || null);
        out.replaceChildren(r.spec ? VT.render(r.spec, { demo: true, trusted: true }) : ui.empty('No vale', (r.issues && r.issues[0]) || 'No hay nada que dibujar.'));
      };
      async function validate() {
        let raw;
        try { raw = JSON.parse(ta.value); } catch (e) { show({ spec: null, issues: ['El JSON no se puede leer: ' + e.message] }); return; }
        const local = V.validateVista(raw, ctx);
        const server = await api('vistas/validate', { method: 'POST', body: { spec: raw } });
        show(server, local.issues.length !== server.issues.length ? h('div', null, 'Aviso: la pantalla y el servidor no quitan lo mismo (' + local.issues.length + ' / ' + server.issues.length + ').') : null);
      }
      const intent = ui.input({ placeholder: 'Qué quieres ver (p. ej. «cómo va mi semana»)' });
      const context = ui.textarea({ placeholder: 'Datos para la vista (JSON o texto). Opcional.', rows: 4 });
      async function compose() {
        if (!intent.value.trim()) { TM.toast('Escribe qué quieres ver', { kind: 'bad' }); return; }
        let c = context.value.trim();
        try { c = c ? JSON.parse(c) : null; } catch { /* va como texto */ }
        const r = await api('vistas/compose', { method: 'POST', body: { intent: intent.value.trim(), context: c } });
        ta.value = json(r.spec);
        const SRC = { modelo: 'Hecha por el modelo', cache: 'De la caché (sin coste)', reserva: 'Vista de reserva, sin modelo' };
        show({ spec: r.spec, issues: r.issues || [] }, h('div', null, (SRC[r.source] || r.source) + (r.cost_usd ? ' · ' + r.cost_usd.toFixed(4) + ' $' : '') + (r.why ? ' · ' + r.why : '')));
      }
      const max = manifest ? manifest.max_usd : 0.03;
      // El ejemplo sale dibujado nada más entrar.
      setTimeout(() => { validate().catch(() => {}); }, 0);
      return h('div', { class: 'vs-cat-play' },
        h('div', { class: 'vs-cat-play-l' },
          ui.card({ title: 'Vista en JSON', body: h('div', { class: 'col', style: 'gap:10px' }, ta, h('div', { class: 'row wrap', style: 'gap:8px' },
            ui.btn('Validar y dibujar', { primary: true, onclick: validate }),
            ui.btn('Guardar en Mis artefactos', { onclick: () => (last ? VT.save(last) : TM.toast('Valida antes la vista', { kind: 'bad' })) }))) }),
          ui.card({ title: 'Componer con IA', sub: 'Una llamada a un modelo barato, sin herramientas, con tope de ' + String(max).replace('.', ',') + ' $. Si no sale, una vista de reserva.', body: h('div', { class: 'col', style: 'gap:10px' }, intent, context, h('div', null, ui.btn('Componer', { onclick: compose }))) })),
        h('div', { class: 'vs-cat-play-r' }, ui.card({ title: 'Resultado', body: h('div', { class: 'col', style: 'gap:10px' }, info, out) })));
    }

    const VIEWS = { piezas, iconos, dibujos, acciones, datos, probar };
    const s = manifest && manifest.summary;
    root.replaceChildren(
      ui.head('Catálogo', 'Las piezas con las que la IA monta las vistas: nunca escribe HTML ni inventa acciones; todo pasa por aquí y se valida.' + (s ? ' Versión ' + s.version + '.' : '')),
      ui.tabs(tabs, tab, (id) => { body.replaceChildren(VIEWS[id]()); history.replaceState(null, '', '#/catalogo/' + id); }),
      body);
    body.replaceChildren(VIEWS[tab]());
  },
});
