// Memoria: lo que el equipo aprende (hechos, lecciones, procedimientos, decisiones) y el grafo que lo relaciona
// con el proyecto, los agentes, sus habilidades y los conectores.
TM.view('memoria', {
  title: 'Memoria', icon: 'memory', group: 'Equipo y sistemas', order: 22,
  async render(root, _param, ctx) {
    const { h, ui, api, icon } = TM;
    const p = TM.project();
    const admin = TM.isAdmin();
    const KIND = { leccion: ['Lección', 'ac'], hecho: ['Hecho', 'blue'], procedimiento: ['Procedimiento', 'ok'], decision: ['Decisión', 'vio'], entidad: ['Entidad', ''] };
    const author = (a) => (a === 'humano' ? 'Una persona' : a === 'sistema' ? 'Teamit' : (TM.agent(a) || {}).name || a);

    const addBtn = ui.btn('Añadir recuerdo', { primary: true, icon: 'plus', onclick: () => add() });
    const head = ui.head('Memoria', 'Lo que el equipo aprende. Los agentes solo escriben en la memoria de su proyecto; lo que apruebas o devuelves ajusta la confianza de cada recuerdo.', p ? addBtn : null);
    if (!p) {
      root.replaceChildren(head, ui.card({ body: ui.empty('Elige un proyecto', 'La memoria se consulta desde un proyecto: verás la suya y la global. Elige uno arriba.', { icon: 'memory' }) }));
      return;
    }

    const st = { tab: 'list', q: '', archived: false, kind: '' };
    let mems = [];
    const listBox = h('div', { class: 'mem-list' });
    const countLine = h('div', { class: 'muted small' });

    /* ---------- recuerdos ---------- */
    async function loadList() {
      const q = st.q.trim();
      mems = await api('memory?project_id=' + encodeURIComponent(p.id) + (q ? '&q=' + encodeURIComponent(q) : '&status=' + (st.archived ? 'archived' : 'active')));
      drawList();
    }
    function drawList() {
      const list = st.kind ? mems.filter((m) => m.kind === st.kind) : mems;
      countLine.textContent = list.length ? list.length + (list.length === 1 ? ' recuerdo' : ' recuerdos') + (st.q.trim() ? ' para «' + st.q.trim() + '»' : '') : '';
      if (!list.length) {
        listBox.replaceChildren(ui.card({ body: st.q.trim() || st.kind
          ? ui.empty('Sin resultados', 'Prueba con otras palabras o quita el filtro.', { icon: 'search' })
          : st.archived ? ui.empty('Nada archivado', 'Los recuerdos que se archivan, a mano o porque dejan de usarse, aparecen aquí.', { icon: 'memory' })
            : ui.empty('La memoria está vacía', 'Se irá llenando a medida que el equipo trabaje. También puedes añadir lo que quieras que sepan.', { icon: 'memory', action: addBtn.cloneNode(true) }) }));
        const a = listBox.querySelector('.empty .btn'); if (a) a.onclick = () => add();
        return;
      }
      listBox.replaceChildren(...list.map(memCard));
    }
    function memCard(m) {
      const [kl, kt] = KIND[m.kind] || [m.kind, ''];
      return h('div', { class: 'card hover click mem-card' + (m.pinned ? ' pinned' : '') + (m.status === 'archived' ? ' archived' : ''), onclick: () => openMem(m) },
        h('div', { class: 'row', style: 'align-items:flex-start' },
          h('div', { class: 'grow' },
            h('div', { class: 'row wrap', style: 'gap:6px;margin-bottom:6px' }, ui.badge(kl, kt),
              m.scope === 'global' ? ui.badge('Global', 'blue') : null, m.pinned ? h('span', { class: 'mem-pin', title: 'Fijado: no decae ni se archiva solo' }, icon('flag', 13)) : null),
            h('div', { class: 'mem-title' }, m.title),
            m.body ? h('div', { class: 'muted mem-clamp' }, m.body) : null),
          h('div', { class: 'row', style: 'gap:2px', onclick: (e) => e.stopPropagation() },
            ui.iconBtn('more', { title: 'Más acciones', onclick: (e) => ui.menu(e.currentTarget, menuItems(m)) }))),
        h('div', { class: 'mem-meta' },
          h('div', { class: 'mem-conf', title: 'Confianza ' + Math.round(m.confidence * 100) + ' %' }, ui.bar(m.confidence, confColor(m.confidence)), h('span', null, Math.round(m.confidence * 100) + ' %')),
          h('span', null, author(m.author)), h('span', null, 'usado ' + m.uses + (m.uses === 1 ? ' vez' : ' veces')), h('span', null, TM.ago(m.updated_at))));
    }
    const confColor = (c) => (c >= 0.75 ? 'var(--ok)' : c >= 0.45 ? 'var(--blue)' : 'var(--warn)');
    function menuItems(m) {
      return [
        { label: 'Abrir', icon: 'eye', run: () => openMem(m) },
        { label: 'Editar', icon: 'edit', run: () => edit(m) },
        { label: m.pinned ? 'Soltar' : 'Fijar', icon: 'flag', run: () => patch(m, { pinned: !m.pinned }, m.pinned ? 'Recuerdo soltado' : 'Recuerdo fijado').catch(bad) },
        { label: m.status === 'active' ? 'Archivar' : 'Restaurar', icon: m.status === 'active' ? 'inbox' : 'undo', run: () => patch(m, { status: m.status === 'active' ? 'archived' : 'active' }, m.status === 'active' ? 'Recuerdo archivado' : 'Recuerdo restaurado').catch(bad) },
        ...(admin ? ['-', { label: 'Borrar', icon: 'trash', danger: true, run: () => del(m).catch(bad) }] : []),
      ];
    }
    const bad = (e) => TM.toast(e.message, { kind: 'bad' });

    async function patch(m, body, msg) {
      await api('memory/' + m.id, { method: 'PATCH', body });
      TM.done(msg || 'Recuerdo guardado', m.id);
      TM.closeDrawer();
      await loadList();
      if (st.tab === 'graph') loadGraph().catch(() => {});
    }
    async function del(m) {
      if (!await TM.confirm('«' + m.title + '» desaparece de la memoria del equipo.', { title: '¿Borrar este recuerdo?', ok: 'Borrar', danger: true })) return;
      await api('memory/' + m.id, { method: 'DELETE' });
      TM.done('Recuerdo borrado', m.id);
      TM.closeDrawer();
      await loadList();
      if (st.tab === 'graph') loadGraph().catch(() => {});
    }
    const kindOpts = Object.entries(KIND).filter(([k]) => k !== 'entidad').map(([k, [l]]) => [k, l]);
    async function add() {
      const fields = [
        { name: 'kind', label: 'Tipo', type: 'select', options: kindOpts, value: 'leccion' },
        ...(admin ? [{ name: 'scope', label: 'Para quién', type: 'select', options: [['project', 'Este proyecto (' + p.name + ')'], ['global', 'Global: todos los proyectos']], value: 'project' }] : []),
        { name: 'title', label: 'Título', required: true, placeholder: 'Lo esencial, en una frase' },
        { name: 'body', label: 'Detalle', type: 'textarea', placeholder: 'Contexto, pasos, por qué… (opcional)', rows: 5 },
      ];
      const v = await TM.form({ title: 'Añadir un recuerdo', sub: 'Lo que el equipo debería saber a partir de ahora.', fields, ok: 'Guardar',
        submit: (x) => { if (x.title.length > 200) throw new Error('El título es demasiado largo (máximo 200)'); return api('memory', { method: 'POST', body: { kind: x.kind, scope: x.scope || 'project', project_id: p.id, title: x.title, body: x.body } }); } });
      if (!v) return;
      TM.toast('Recuerdo guardado', { kind: 'ok' });
      st.archived = false;
      drawFilters();
      await loadList();
      if (st.tab === 'graph') loadGraph().catch(() => {});
    }
    async function edit(m) {
      const fields = [
        { name: 'kind', label: 'Tipo', type: 'select', options: Object.entries(KIND).map(([k, [l]]) => [k, l]), value: m.kind },
        ...(admin ? [{ name: 'scope', label: 'Para quién', type: 'select', options: [['project', 'Este proyecto (' + p.name + ')'], ['global', 'Global: todos los proyectos']], value: m.scope }] : []),
        { name: 'title', label: 'Título', required: true, value: m.title },
        { name: 'body', label: 'Detalle', type: 'textarea', value: m.body, rows: 7 },
      ];
      const v = await TM.form({ title: 'Editar el recuerdo', fields, ok: 'Guardar' });
      if (!v) return;
      const body = { kind: v.kind, title: v.title, body: v.body };
      if (admin && v.scope !== m.scope) { body.scope = v.scope; body.project_id = p.id; }
      await patch(m, body, 'Recuerdo actualizado').catch(bad);
    }
    function openMem(m) {
      const [kl, kt] = KIND[m.kind] || [m.kind, ''];
      TM.drawer({
        title: m.title, sub: kl + ' · ' + (m.scope === 'global' ? 'global' : 'de este proyecto') + (m.status === 'archived' ? ' · archivado' : ''),
        actions: [ui.btn('Editar', { small: true, ghost: true, icon: 'edit', onclick: () => edit(m) })],
        render(b) {
          const rel = h('div', { class: 'muted' }, ui.loading());
          b.append(
            h('div', { class: 'row wrap', style: 'gap:8px' },
              ui.btn(m.pinned ? 'Soltar' : 'Fijar', { small: true, icon: 'flag', onclick: () => patch(m, { pinned: !m.pinned }, m.pinned ? 'Recuerdo soltado' : 'Recuerdo fijado') }),
              ui.btn(m.status === 'active' ? 'Archivar' : 'Restaurar', { small: true, icon: m.status === 'active' ? 'inbox' : 'undo', onclick: () => patch(m, { status: m.status === 'active' ? 'archived' : 'active' }, m.status === 'active' ? 'Recuerdo archivado' : 'Recuerdo restaurado') }),
              admin ? ui.btn('Borrar', { small: true, danger: true, icon: 'trash', onclick: () => del(m) }) : null),
            m.body ? ui.card({ body: ui.md(m.body) }) : h('div', { class: 'muted' }, 'Sin detalle.'),
            ui.kv([
              ['Tipo', ui.badge(kl, kt)],
              ['Confianza', h('div', { class: 'mem-conf wide' }, ui.bar(m.confidence, confColor(m.confidence)), h('span', null, Math.round(m.confidence * 100) + ' %'))],
              ['Quién lo aprendió', h('span', { class: 'row', style: 'gap:8px' }, TM.agent(m.author) ? ui.avatar(m.author, 'sm') : null, author(m.author))],
              ['Uso', 'usado ' + m.uses + (m.uses === 1 ? ' vez' : ' veces') + (m.last_used_at ? ' · la última ' + TM.ago(m.last_used_at) : '')],
              ['Fijado', m.pinned ? 'Sí: no decae ni se archiva solo' : 'No'],
              (m.tags || []).length ? ['Etiquetas', h('div', { class: 'row wrap', style: 'gap:5px' }, m.tags.map((t) => ui.badge(t)))] : null,
              ['Creado', TM.datetime(m.created_at)],
              ['Último cambio', TM.datetime(m.updated_at)],
            ]),
            ui.section('Relacionado'), rel);
          api('memory/' + m.id).then((full) => {
            const edges = full.edges || [];
            if (!edges.length) { rel.replaceChildren('No está enlazado con otros recuerdos.'); return; }
            const byId = new Map(mems.map((x) => [x.id, x]));
            rel.replaceChildren(h('div', { class: 'list' }, edges.map((e) => {
              const other = e.from_id === m.id ? e.to_id : e.from_id;
              const o = byId.get(other);
              return h('div', { class: 'li' + (o ? ' click' : ''), onclick: o ? () => openMem(o) : null }, icon('link', 14), h('span', { class: 'muted small' }, e.relation), h('div', { class: 'grow ellipsis', style: 'color:var(--tx)' }, o ? o.title : 'Otro recuerdo'));
            })));
          }).catch(() => rel.replaceChildren(''));
        },
      });
    }

    const search = ui.input({ placeholder: 'Buscar en la memoria…', value: st.q, onkeydown: (e) => { if (e.key === 'Enter') { st.q = search.value; loadList().catch(bad); } else if (e.key === 'Escape' && search.value) { search.value = ''; st.q = ''; loadList().catch(bad); } } });
    const filters = h('div', { class: 'row wrap mem-filters' });
    function drawFilters() {
      const searching = !!st.q.trim();
      filters.replaceChildren(
        ui.chips([{ id: '', label: 'Todos' }, ...Object.entries(KIND).map(([id, [label]]) => ({ id, label }))], st.kind, (v) => { st.kind = v; drawList(); }),
        h('div', { class: 'grow' }),
        searching ? h('span', { class: 'muted small' }, 'Buscando en todo lo activo') : ui.chips([{ id: 'active', label: 'Activos' }, { id: 'archived', label: 'Archivados' }], st.archived ? 'archived' : 'active', (v) => { st.archived = v === 'archived'; loadList().catch(bad); }));
    }
    const listPage = h('div', { class: 'col', style: 'gap:12px' },
      h('div', { class: 'mem-search' }, icon('search', 15), search,
        ui.btn('Buscar', { small: true, onclick: async () => { st.q = search.value; drawFilters(); await loadList(); } })),
      filters, countLine, listBox);
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') setTimeout(drawFilters, 0); });

    /* ---------- grafo ---------- */
    const TYPES = { project: ['Proyecto', 'var(--ac)'], agent: ['Agente', 'var(--blue)'], skill: ['Habilidad', 'var(--ok)'], connector: ['Conector', 'var(--warn)'], memory: ['Recuerdo', 'var(--vio)'] };
    const NS = 'http://www.w3.org/2000/svg';
    const svgEl = (tag, attrs = {}, text) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text != null) n.textContent = text; return n; };
    const W = 1000, H = 600;
    const svg = svgEl('svg', { class: 'mem-graph', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'xMidYMid meet' });
    const graphInfo = h('div', { class: 'muted small' });
    let vb = { x: 0, y: 0, w: W, h: H };
    const setVb = () => svg.setAttribute('viewBox', vb.x + ' ' + vb.y + ' ' + vb.w + ' ' + vb.h);
    // Zoom con la rueda (hacia el puntero) y arrastrar para moverse.
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      const k = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      const nw = Math.min(W * 3, Math.max(W / 6, vb.w * k)), f = nw / vb.w;
      const mx = vb.x + ((e.clientX - r.left) / r.width) * vb.w, my = vb.y + ((e.clientY - r.top) / r.height) * vb.h;
      vb = { x: mx - (mx - vb.x) * f, y: my - (my - vb.y) * f, w: nw, h: vb.h * f };
      setVb();
    }, { passive: false });
    let drag = null;
    svg.addEventListener('mousedown', (e) => { if (e.button === 0) { drag = { x: e.clientX, y: e.clientY, vx: vb.x, vy: vb.y, moved: false }; svg.classList.add('grabbing'); } });
    const onMove = (e) => {
      if (!drag) return;
      const r = svg.getBoundingClientRect();
      const dx = (e.clientX - drag.x) * (vb.w / r.width), dy = (e.clientY - drag.y) * (vb.h / r.height);
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3) drag.moved = true;
      vb.x = drag.vx - dx; vb.y = drag.vy - dy; setVb();
    };
    const onUp = () => { if (drag) setTimeout(() => { drag = null; }, 0); svg.classList.remove('grabbing'); };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    const resetView = () => { vb = { x: 0, y: 0, w: W, h: H }; setVb(); };

    async function loadGraph() {
      const g = await api('graph?project_id=' + encodeURIComponent(p.id));
      drawGraph(g);
    }
    function drawGraph(g) {
      svg.replaceChildren();
      if (!g.nodes.length) { graphInfo.textContent = 'Todavía no hay nada que relacionar.'; return; }
      // Disposición por fuerzas, como en la web: repulsión entre nodos, muelles en las aristas y algo de gravedad al centro.
      const nodes = g.nodes.map((n, i) => ({ ...n, x: W / 2 + Math.cos(i * 2.4) * (60 + i * 3), y: H / 2 + Math.sin(i * 2.4) * (40 + i * 2), vx: 0, vy: 0 }));
      const idx = new Map(nodes.map((n) => [n.id, n]));
      const edges = g.edges.map((e) => ({ ...e, a: idx.get(e.from), b: idx.get(e.to) })).filter((e) => e.a && e.b);
      for (let it = 0; it < 240; it++) {
        for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i], b = nodes[j]; let dx = a.x - b.x, dy = a.y - b.y; const d2 = dx * dx + dy * dy + 0.01, d = Math.sqrt(d2), f = 2600 / d2;
          dx /= d; dy /= d; a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
        }
        for (const e of edges) { const dx = e.b.x - e.a.x, dy = e.b.y - e.a.y, d = Math.sqrt(dx * dx + dy * dy) + 0.01, f = (d - 75) * 0.02; e.a.vx += dx / d * f; e.a.vy += dy / d * f; e.b.vx -= dx / d * f; e.b.vy -= dy / d * f; }
        for (const n of nodes) { n.vx += (W / 2 - n.x) * 0.002; n.vy += (H / 2 - n.y) * 0.002; n.x = Math.min(W - 24, Math.max(24, n.x + n.vx)); n.y = Math.min(H - 24, Math.max(24, n.y + n.vy)); n.vx *= 0.6; n.vy *= 0.6; }
      }
      const gEdges = svgEl('g', { class: 'mem-edges' });
      for (const e of edges) {
        const l = svgEl('line', { x1: e.a.x, y1: e.a.y, x2: e.b.x, y2: e.b.y, 'stroke-width': (0.6 + Math.min(3, e.weight || 1) * 0.6).toFixed(2) });
        l.append(svgEl('title', {}, e.relation || ''));
        e.el = l; gEdges.append(l);
      }
      const gNodes = svgEl('g');
      const byMem = new Map(mems.map((m) => [m.id, m]));
      for (const n of nodes) {
        const r = n.type === 'project' ? 13 : n.type === 'agent' ? 9 : n.type === 'memory' ? 4 + 5 * (n.confidence || 0.5) : 7;
        const [tl, color] = TYPES[n.type] || [n.type, 'var(--tx3)'];
        const grp = svgEl('g', { class: 'mem-node t-' + n.type });
        grp.append(svgEl('title', {}, tl + ': ' + n.label + (n.type === 'memory' ? ' (confianza ' + Math.round((n.confidence || 0) * 100) + ' %)' : '')));
        const c = svgEl('circle', { cx: n.x, cy: n.y, r });
        c.style.fill = color;
        if (n.type === 'memory') c.style.fillOpacity = String(0.35 + 0.65 * (n.confidence || 0));
        grp.append(c);
        if (n.type !== 'memory') grp.append(svgEl('text', { x: n.x + r + 4, y: n.y + 4 }, String(n.label).slice(0, 26)));
        // Al pasar por encima se resaltan sus relaciones.
        grp.addEventListener('mouseenter', () => { svg.classList.add('focus'); for (const e of edges) if (e.a === n || e.b === n) e.el.classList.add('on'); grp.classList.add('on'); });
        grp.addEventListener('mouseleave', () => { svg.classList.remove('focus'); for (const e of edges) e.el.classList.remove('on'); grp.classList.remove('on'); });
        if (n.type === 'memory') {
          grp.style.cursor = 'pointer';
          grp.addEventListener('click', () => {
            if (drag && drag.moved) return;
            const id = n.id.slice('memory:'.length);
            const m = byMem.get(id);
            if (m) openMem(m); else api('memory/' + id).then(openMem).catch(bad);
          });
        } else if (n.type === 'agent') {
          grp.style.cursor = 'pointer';
          grp.addEventListener('click', () => { if (!(drag && drag.moved)) TM.go('equipo', n.id.slice('agent:'.length)); });
        }
        gNodes.append(grp);
      }
      svg.append(gEdges, gNodes);
      const count = (t) => nodes.filter((n) => n.type === t).length;
      graphInfo.textContent = count('memory') + ' recuerdos, ' + count('agent') + ' agentes, ' + count('skill') + ' habilidades, ' + count('connector') + ' conectores · ' + edges.length + ' relaciones';
    }
    const legend = h('div', { class: 'mem-legend' }, Object.values(TYPES).map(([l, c]) => h('span', null, h('i', { style: 'background:' + c }), l)), h('span', { class: 'muted' }, 'Recuerdo más opaco y grande = más confianza'));
    const graphPage = h('div', { class: 'col', style: 'gap:12px' },
      h('div', { class: 'row wrap' }, legend, h('div', { class: 'grow' }), ui.btn('Centrar', { small: true, ghost: true, icon: 'refresh', onclick: resetView })),
      h('div', { class: 'card mem-graph-card' }, svg, h('div', { class: 'mem-hint muted small' }, 'Rueda para acercar · arrastra para moverte · pulsa un recuerdo para abrirlo')),
      graphInfo);

    /* ---------- montaje ---------- */
    const page = h('div');
    const tabs = ui.tabs([{ id: 'list', label: 'Recuerdos' }, { id: 'graph', label: 'Grafo' }], st.tab, (id) => { st.tab = id; show(); });
    function show() {
      if (st.tab === 'graph') { page.replaceChildren(graphPage); svg.replaceChildren(); graphInfo.replaceChildren(ui.loading('Dibujando el grafo…')); loadGraph().catch((e) => { graphInfo.textContent = e.message; }); }
      else page.replaceChildren(listPage);
    }
    drawFilters();
    await loadList();
    root.replaceChildren(head, h('div', { class: 'section', style: 'margin-top:0' }, tabs), page);
    show();

    // En vivo: no se repinta mientras se escribe en la búsqueda.
    ctx.onChange(() => {
      if (document.activeElement === search) return;
      loadList().catch(() => {});
      if (st.tab === 'graph' && !drag) loadGraph().catch(() => {});
    });
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
  },
});
