// La Bandeja, más digerible: una línea con lo que hay («14 avisos · 3 urgentes · 2 vencidos · 2 para hoy», cada cifra
// filtra), una lista compacta agrupada por cliente, persona, tipo o fecha, filtros detrás de «Filtrar» y acciones en bloque.
// «Tarjetas» sigue siendo la vista de siempre. Lo puro (cliente, persona, tipo, agrupar, filtrar) está en bandeja_vistas.js.
//
//   const v = TM.bandejaLista(env)   env: { itemCard(it), cardList(items), cardsView(items), openAviso(id), watchItem(id),
//                                           snoozeMenu(anchor, i), snoozeOptions(), extraFor(it), reload(ms), repaint() }
//   v.render(items, { tab, noun, before, after, empty })  → nodos de la pantalla (lista o tarjetas, la elección se recuerda)
//   v.decorate(node, it)                                  en una tarjeta, el cliente y la persona se vuelven enlaces que filtran
(function () {
  const BV = window.BandejaVistas;
  const SVG = {
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
    grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
    filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    check: '<path d="M5 12l5 5 9-10"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
  };
  const svg = (name, size = 14) => '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (SVG[name] || '') + '</svg>';
  const DIMS = [['clients', 'Cliente'], ['people', 'Persona'], ['types', 'Tipo']];
  const SEC = { cliente: 'persona', persona: 'cliente' };
  const ddmm = (t) => { const d = new Date(t); return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0'); };
  const firstSentence = (s, max = 160) => (window.Inbox && Inbox.firstSentence ? Inbox.firstSentence(s, max) : String(s || '').slice(0, max));

  window.TM.bandejaLista = function (env) {
    const { h, ui, api } = TM;
    const user = () => ((TM.state && TM.state.me) || {}).username || 'yo';
    const KEY = () => 'teamit.bandeja.vista.' + user();
    const FKEY = () => 'teamit.bandeja.filtros.' + user();
    const load = (store, key, def) => { try { return { ...def, ...(JSON.parse(store.getItem(key) || 'null') || {}) }; } catch { return { ...def }; } };
    const st = load(localStorage, KEY(), { view: 'lista', group: 'cliente', collapsed: {} });
    if (!['lista', 'tarjetas'].includes(st.view)) st.view = 'lista';
    if (!BV.GROUP_BY.some(([k]) => k === st.group)) st.group = 'cliente';
    let f = load(sessionStorage, FKEY(), BV.emptyFilters());
    const save = () => { try { localStorage.setItem(KEY(), JSON.stringify(st)); sessionStorage.setItem(FKEY(), JSON.stringify(f)); } catch { /* sin memoria: vale para esta vez */ } };
    const sel = new Set();     // claves elegidas para las acciones en bloque
    const open = new Set();    // filas abiertas
    const full = new Set();    // filas que enseñan la tarjeta entera
    const gone = new Set();    // hechas hace un momento: se esconden hasta que la bandeja se actualiza
    let searchOpen = !!f.q;
    let last = { items: [], o: {} };
    let ctx = { now: Date.now() };
    const fx = (it) => BV.facets(it, ctx);

    // Cajas que se repintan sin tocar la barra de herramientas (así el buscador no pierde el foco).
    const sumBox = h('div', { class: 'bl-sum' });
    const chipsBox = h('div', { class: 'bl-chips' });
    const contentBox = h('div', { class: 'bl-content' });
    const bulkBox = h('div', { class: 'bl-bulk', role: 'region', 'aria-label': 'Acciones en bloque' });

    /* ---------- filtros ---------- */
    function setF(patch) { f = { ...f, ...patch }; save(); update(); }
    function toggleIn(dim, key) { const s = new Set(f[dim] || []); s.has(key) ? s.delete(key) : s.add(key); setF({ [dim]: [...s] }); }
    const addIn = (dim, key) => { if (!(f[dim] || []).includes(key)) setF({ [dim]: [...(f[dim] || []), key] }); };
    const byClient = (it) => { const x = fx(it); if (x.clientKey !== BV.NONE) addIn('clients', x.clientKey); };
    const byPerson = (it) => { const x = fx(it); if (x.personKey !== BV.NONE) addIn('people', x.personKey); };
    const clear = () => { f = BV.emptyFilters(); searchOpen = false; save(); env.repaint(); };

    // Lo que hay después de los filtros de cliente, persona, tipo y texto (las cifras de la línea de arriba cuentan esto).
    const facetFiltered = (items) => BV.filterItems(items, { ...f, sev: [], overdue: false, today: false }, ctx);
    const visible = (items) => BV.filterItems(items, f, ctx).filter((it) => !gone.has(it.key));

    /* ---------- la línea de arriba ---------- */
    function sumLine(items, noun) {
      const base = facetFiltered(items).filter((it) => !gone.has(it.key));
      const s = BV.summary(base, ctx);
      const link = (text, on, run, cls = '') => h('button', { class: 'bl-n' + (on ? ' on' : '') + (cls ? ' ' + cls : ''), type: 'button', 'aria-pressed': String(on), onclick: run }, text);
      const parts = [link(s.total + ' ' + (s.total === 1 ? noun[0] : noun[1]), false, () => setF({ sev: [], overdue: false, today: false }), 'total')];
      const urgentOn = (f.sev || []).includes('urgent');
      if (s.urgent || urgentOn) parts.push(link(s.urgent + (s.urgent === 1 ? ' urgente' : ' urgentes'), urgentOn, () => setF({ sev: urgentOn ? [] : ['urgent'] }), 'bad'));
      if (s.overdue || f.overdue) parts.push(link(s.overdue + (s.overdue === 1 ? ' vencido' : ' vencidos'), f.overdue, () => setF({ overdue: !f.overdue }), 'bad'));
      if (s.today || f.today) parts.push(link(s.today + ' para hoy', f.today, () => setF({ today: !f.today })));
      const out = [];
      parts.forEach((p, i) => { if (i) out.push(h('span', { class: 'bl-sep', 'aria-hidden': 'true' }, '·')); out.push(p); });
      sumBox.replaceChildren(...out);
    }

    function tools(items) {
      const wrap = h('div', { class: 'bl-tools' });
      // Buscar: una lupa que se abre en un cuadro.
      if (searchOpen) {
        const inp = h('input', { class: 'input bl-q', type: 'search', placeholder: 'Buscar…', value: f.q || '', 'aria-label': 'Buscar en la bandeja', spellcheck: 'false', autocomplete: 'off' });
        inp.addEventListener('input', () => { f.q = inp.value; save(); update(); });
        inp.addEventListener('keydown', (e) => { if (e.key === 'Escape') { f.q = ''; searchOpen = false; save(); env.repaint(); } });
        inp.addEventListener('blur', () => { if (!inp.value.trim() && searchOpen) { searchOpen = false; f.q = ''; save(); setTimeout(() => env.repaint(), 0); } });
        wrap.append(inp);
        setTimeout(() => { if (document.activeElement !== inp && !inp.value) inp.focus(); }, 0);
      } else {
        wrap.append(h('button', { class: 'bl-ico', type: 'button', title: 'Buscar', 'aria-label': 'Buscar', html: svg('search', 15), onclick: () => { searchOpen = true; env.repaint(); } }));
      }
      const nf = DIMS.reduce((n, [d]) => n + (f[d] || []).length, 0);
      wrap.append(h('button', { class: 'bl-filter' + (nf ? ' on' : ''), type: 'button', title: 'Filtrar por cliente, persona o tipo', html: svg('filter', 14) + '<span>Filtrar' + (nf ? ' · ' + nf : '') + '</span>', onclick: (e) => filterPop(e.currentTarget, items) }));
      const g = ui.select(BV.GROUP_BY.map(([k, l]) => [k, l]), st.group, { onchange: (v) => { st.group = v; save(); update(); } });
      g.classList.add('bl-group-sel');
      g.setAttribute('aria-label', 'Agrupar');
      wrap.append(g);
      const seg = h('div', { class: 'bl-seg', role: 'group', 'aria-label': 'Ver como' });
      for (const [id, icon, label] of [['lista', 'list', 'Lista'], ['tarjetas', 'grid', 'Tarjetas']]) {
        seg.append(h('button', { class: 'bl-ico' + (st.view === id ? ' on' : ''), type: 'button', title: label, 'aria-label': 'Ver como ' + label.toLowerCase(), 'aria-pressed': String(st.view === id), html: svg(icon, 15),
          onclick: () => { if (st.view === id) return; st.view = id; sel.clear(); save(); env.repaint(); } }));
      }
      wrap.append(seg);
      return wrap;
    }

    // «Filtrar»: cliente, persona y tipo, con cuántos hay de cada uno; se marcan varios sin cerrar.
    function filterPop(anchor, items) {
      document.querySelectorAll('.bl-pop').forEach((p) => p._close());
      const pop = h('div', { class: 'menu bl-pop', role: 'dialog', 'aria-label': 'Filtrar' });
      const draw = () => {
        pop.replaceChildren();
        for (const [dim, label] of DIMS) {
          const opts = BV.options(items, dim, ctx);
          if (!opts.length) continue;
          pop.append(h('div', { class: 'mlabel' }, label));
          for (const o of opts) {
            const on = (f[dim] || []).includes(o.key);
            pop.append(h('div', { class: 'mi bl-opt' + (on ? ' on' : ''), role: 'menuitemcheckbox', 'aria-checked': String(on), tabindex: '0',
              onclick: () => { toggleIn(dim, o.key); draw(); anchorRefresh(); },
              onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleIn(dim, o.key); draw(); anchorRefresh(); } } },
            h('span', { class: 'bl-box', html: on ? svg('check', 11) : '' }), h('span', { class: 'grow ellipsis' }, o.label), h('span', { class: 'muted small' }, String(o.count))));
          }
        }
      };
      const anchorRefresh = () => { const nf = DIMS.reduce((n, [d]) => n + (f[d] || []).length, 0); anchor.classList.toggle('on', !!nf); anchor.lastChild.textContent = 'Filtrar' + (nf ? ' · ' + nf : ''); };
      draw();
      document.body.append(pop);
      const r = anchor.getBoundingClientRect();
      pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + 'px';
      pop.style.top = (r.bottom + pop.offsetHeight + 6 > innerHeight ? Math.max(8, r.top - pop.offsetHeight - 6) : r.bottom + 6) + 'px';
      const outside = (e) => { if (!pop.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) pop._close(); };
      const esc = (e) => { if (e.key === 'Escape') pop._close(); };
      pop._close = () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', esc); pop.remove(); };
      setTimeout(() => { document.addEventListener('mousedown', outside); document.addEventListener('keydown', esc); }, 0);
    }

    // Los filtros puestos, como chips que se quitan; solo si hay alguno.
    function chipsLine(items) {
      const names = {};
      for (const [dim] of DIMS) names[dim] = new Map(BV.options(items, dim, ctx).map((o) => [o.key, o.label]));
      const chips = [];
      const chip = (label, run) => chips.push(h('button', { class: 'bl-chip', type: 'button', title: 'Quitar este filtro', onclick: run }, h('span', null, label), h('span', { class: 'x', html: svg('x', 11) })));
      for (const [dim, label] of DIMS) {
        for (const k of f[dim] || []) chip(label + ': ' + (names[dim].get(k) || (k === '@me' ? 'Tú' : k === BV.NONE ? BV.FALLBACK[dim === 'clients' ? 'client' : dim === 'people' ? 'person' : 'type'] : k)), () => toggleIn(dim, k));
      }
      if (String(f.q || '').trim()) chip('«' + f.q.trim() + '»', () => { f.q = ''; searchOpen = false; save(); env.repaint(); });
      if ((f.sev || []).length) chip('Urgentes', () => setF({ sev: [] }));
      if (f.overdue) chip('Vencidos', () => setF({ overdue: false }));
      if (f.today) chip('Para hoy', () => setF({ today: false }));
      if (chips.length) chips.push(h('button', { class: 'bl-clear', type: 'button', onclick: clear }, 'Quitar filtros'));
      chipsBox.replaceChildren(...chips);
      chipsBox.hidden = !chips.length;
    }

    /* ---------- lista ---------- */
    function secondary(it, x) {
      const link = (text, run, title) => h('button', { class: 'bl-link', type: 'button', title, onclick: (e) => { e.stopPropagation(); run(it); } }, text);
      const c = x.clientKey !== BV.NONE ? link(x.client, byClient, 'Filtrar por ' + x.client) : null;
      const p = x.personKey !== BV.NONE ? link(x.person, byPerson, 'Filtrar por ' + x.person) : null;
      const want = SEC[st.group];
      if (want === 'persona') return p ? [p] : [];
      if (want === 'cliente') return c ? [c] : [];
      return c && p ? [c, h('span', { class: 'bl-sep' }, ' · '), p] : [c || p].filter(Boolean);
    }
    function dateCell(it, x) {
      if (x.overdue) return h('span', { class: 'bl-date bad' }, 'Vencido');
      if (x.bucket === 'hoy') return h('span', { class: 'bl-date bad' }, it.kind === 'meeting' && it.starts_at ? new Date(it.starts_at).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : 'Hoy');
      if (x.due != null) return h('span', { class: 'bl-date' }, ddmm(x.due));
      return h('span', { class: 'bl-date' });
    }
    function row(it) {
      const x = fx(it);
      const isOpen = open.has(it.key);
      const ck = h('input', { type: 'checkbox', 'aria-label': 'Elegir: ' + (it.title || '') });
      ck.checked = sel.has(it.key);
      ck.addEventListener('click', (e) => e.stopPropagation());
      ck.addEventListener('change', () => { ck.checked ? sel.add(it.key) : sel.delete(it.key); r.classList.toggle('sel', ck.checked); selChanged(); });
      const r = h('div', { class: 'bl-row sev-' + x.sev + (isOpen ? ' open' : '') + (sel.has(it.key) ? ' sel' : ''), role: 'button', tabindex: '0', 'aria-expanded': String(isOpen), dataset: { key: it.key } },
        h('label', { class: 'bl-ck', onclick: (e) => e.stopPropagation() }, ck),
        h('span', { class: 'bl-dot', title: BV.SEV_LABEL[x.sev], 'aria-label': BV.SEV_LABEL[x.sev], role: 'img' }),
        h('span', { class: 'bl-ttlw' }, h('span', { class: 'bl-ttl', title: it.title || '' }, it.title || ''),
          // Avisos vivos: lo que cambió desde que llegó se marca «Actualizado» (el detalle dice qué).
          it.updated ? h('span', { class: 'bl-upd', title: (Inbox.checkText(it) || {}).text || 'Puesto al día' }, 'Actualizado') : null),
        h('span', { class: 'bl-sec' }, secondary(it, x)),
        dateCell(it, x));
      const toggle = () => { open.has(it.key) ? (open.delete(it.key), full.delete(it.key)) : open.add(it.key); update(); };
      r.addEventListener('click', toggle);
      r.addEventListener('keydown', (e) => { if (e.target === r && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } });
      const out = [r];
      if (isOpen) out.push(detail(it, x));
      return out;
    }

    /* ---------- fila abierta: la pregunta, el contexto y las acciones ---------- */
    const noAgents = (a) => !(Array.isArray(a.agents) && a.agents.length);
    // «Atendido»: lo que da algo por hecho sin encargar nada (un aviso sin tareas, una reunión, un recordatorio).
    function attendOf(it) {
      const acts = it.actions || [];
      if (it.kind === 'notice') return acts.find((a) => a.id === 'accept' && noAgents(a)) || null;
      if (it.kind === 'meeting') return acts.find((a) => a.id === 'dismiss') || null;
      if (it.kind === 'reminder') return acts.find((a) => a.id === 'complete') || null;
      return null;
    }
    const canSnooze = (it) => it.kind === 'notice' || it.kind === 'meeting' || (it.kind === 'reminder' && (it.actions || []).some((a) => a.id === 'postpone'));
    async function run(it, a, btn, text) {
      // Lo que escribe en Gestión (dar el toque, comentar, pedir el cierre) se confirma en la tarjeta entera, con su texto editable.
      if (a.reply || a.redirect || a.confirm) { full.add(it.key); update(); return; }
      if (btn) btn.disabled = true;
      try {
        await Inbox.act(it, a, text);
        if (a.method === 'GO' || a.method === 'OPEN') { if (btn) btn.disabled = false; return; }
        gone.add(it.key); open.delete(it.key); sel.delete(it.key);
        update();
        TM.done((Inbox.DONE[a.id] || 'Hecho') + ': ' + (it.title || ''), it.id || it.ticket_id);
        TM.emit('change'); env.reload(900);
      } catch (e) { if (btn) btn.disabled = false; TM.toast(e.message, { kind: 'bad' }); }
    }
    function snoozeOne(anchor, it) {
      if (it.kind === 'reminder') {
        const a = (it.actions || []).find((x) => x.id === 'postpone');
        return ui.menu(anchor, [{ group: '¿Cuándo te lo recuerdo?' }, ...(a.choices || []).map((c) => ({ label: c.label, icon: 'clock', run: () => run(it, { ...a, body: c.body }) }))]);
      }
      env.snoozeMenu(anchor, env.watchItem(it.id) || it);
    }
    function detail(it, x) {
      if (full.has(it.key) || it.kind === 'question') {
        return h('div', { class: 'bl-detail bl-full' }, env.itemCard(it), full.has(it.key) ? h('button', { class: 'bl-less', type: 'button', onclick: () => { full.delete(it.key); update(); } }, 'Ver menos') : null);
      }
      const g = Inbox.glance(it, ctx.now);
      const question = g.decide || it.ask || g.tldr || it.title;
      // Una línea de contexto: por qué te aviso (avisos) o la frase de un vistazo; si no, la primera frase del texto.
      const context = it.why || g.tldr || firstSentence(it.body) || '';
      const acts = it.actions || [];
      const attend = attendOf(it);
      const prim = acts.find((a) => a.primary && !a.later) || null;
      const row1 = h('div', { class: 'bl-acts' });
      const btn = (label, cls, onclick, title) => { const b = h('button', { class: 'btn sm ' + cls, type: 'button', title: title || label }, label); b.addEventListener('click', (e) => { e.stopPropagation(); onclick(b, e); }); return b; };
      const short = (a) => (/^Marcar como atendido$/i.test(a.label) ? 'Atendido' : /^Encargar a un agente/i.test(a.label) ? 'Encargar a ' + (a.label.split(':')[1] || 'un agente').trim() : a.label);
      if (prim && prim !== attend) row1.append(btn(short(prim), 'primary', (b) => (Array.isArray(prim.choices) && prim.choices.length ? (full.add(it.key), update()) : run(it, prim, b)), prim.label));
      if (attend) row1.append(btn('Atendido', prim === attend || !prim ? 'primary' : 'soft', (b) => run(it, attend, b), it.kind === 'meeting' ? 'Listo: quitarla de la bandeja' : 'Darlo por atendido'));
      if (canSnooze(it)) row1.append(btn('Posponer', 'soft', (b) => snoozeOne(b, it)));
      const more = [];
      for (const a of acts) {
        if (a === prim || a === attend || a.later || a.id === 'snooze' || a.id === 'postpone' || a.reply) continue;
        more.push({ label: a.label, icon: a.id === 'dismiss' || a.id === 'reject' ? 'x' : a.id === 'assign' ? 'person' : 'chev', danger: a.id === 'dismiss' || a.id === 'reject', run: () => run(it, a, null) });
      }
      if (it.kind === 'notice' || it.kind === 'meeting') more.push({ label: 'Ver por qué', icon: 'eye', run: () => env.openAviso(it.id) });
      if ((it.kind === 'notice' || it.kind === 'meeting') && env.recheckOne) more.push({ label: 'Comprobar ahora', icon: 'sync', run: () => env.recheckOne(it.id) });
      for (const e of env.extraFor(it) || []) more.push({ label: e.title, icon: e.icon === 'out' ? 'out' : e.icon, run: e.run });
      more.push('-', { label: 'Ver la tarjeta entera', icon: 'list', run: () => { full.add(it.key); update(); } });
      row1.append(btn('Más', 'ghost bl-more', (b) => ui.menu(b, more)));
      return h('div', { class: 'bl-detail' },
        h('div', { class: 'bl-question selectable' }, question),
        context && context !== question ? h('div', { class: 'bl-context selectable', title: context }, context) : null,
        Inbox.checkLine ? Inbox.checkLine(it) : null,
        row1);
    }

    function groupHead(g) {
      const collapsed = (st.collapsed[st.group] || []).includes(g.key);
      const n = g.counts.urgent;
      const b = h('button', { class: 'bl-gh', type: 'button', 'aria-expanded': String(!collapsed), title: collapsed ? 'Mostrar' : 'Plegar' },
        h('b', null, g.label), h('span', { class: 'bl-gn' }, String(g.items.length)), n ? h('span', { class: 'bl-gu' }, ' · ' + n + (n === 1 ? ' urgente' : ' urgentes')) : null);
      b.onclick = () => {
        const s = new Set(st.collapsed[st.group] || []);
        s.has(g.key) ? s.delete(g.key) : s.add(g.key);
        st.collapsed[st.group] = [...s].slice(-200); save(); update();
      };
      return { head: b, collapsed };
    }

    function listView(items) {
      const groups = BV.groupItems(items, st.group, ctx);
      const box = h('div', { class: 'bl-list' + (sel.size ? ' has-sel' : '') });
      if (st.group === 'none') { box.append(h('div', { class: 'bl-rows' }, groups[0].items.map(row))); return box; }
      for (const g of groups) {
        const { head, collapsed } = groupHead(g);
        box.append(h('section', { class: 'bl-group' + (collapsed ? ' collapsed' : '') }, head, collapsed ? null : h('div', { class: 'bl-rows' }, g.items.map(row))));
      }
      return box;
    }
    function cardsGrouped(items) {
      if (st.group === 'none') return env.cardsView(items);
      return BV.groupItems(items, st.group, ctx).map((g) => {
        const { head, collapsed } = groupHead(g);
        return h('section', { class: 'bl-group bl-cards' + (collapsed ? ' collapsed' : '') }, head, collapsed ? null : env.cardList(g.items));
      });
    }

    /* ---------- en bloque ---------- */
    function selChanged() {
      const list = contentBox.querySelector('.bl-list');
      if (list) list.classList.toggle('has-sel', sel.size > 0);
      bulkBar();
    }
    function selected() { return last.items.filter((it) => sel.has(it.key)); }
    async function bulk(label, list, pick, extra = {}) {
      let ok = 0; const skipped = []; const failed = [];
      for (const it of list) {
        const a = pick(it);
        if (!a) { skipped.push(it); continue; }
        try { await Inbox.act(it, a); ok += 1; gone.add(it.key); sel.delete(it.key); open.delete(it.key); } catch (e) { failed.push(e.message); }
      }
      const parts = [ok + ' ' + label];
      if (skipped.length) parts.push(skipped.length + (skipped.length === 1 ? ' no se puede así' : ' no se pueden así') + (extra.why ? ' (' + extra.why + ')' : ''));
      if (failed.length) parts.push(failed.length + ' con error: ' + failed[0]);
      TM.toast(parts.join(' · '), { kind: failed.length ? 'bad' : 'ok' });
      update(); TM.emit('change'); env.reload(900);
    }
    const SNOOZE_PRESET = { 'En 1 hora': '1h', 'Mañana': 'tomorrow', 'El lunes': 'monday' };
    function bulkSnooze(anchor) {
      ui.menu(anchor, [{ group: 'Recuérdamelo' }, ...env.snoozeOptions().map(([label, d]) => ({ label, icon: 'clock', run: () => bulk('pospuestos', selected(), (it) => {
        if (it.kind === 'notice' || it.kind === 'meeting') return { method: 'POST', path: '/api/watch/items/' + it.id + '/snooze', body: { until: d.getTime() }, id: 'snooze' };
        const p = (it.actions || []).find((a) => a.id === 'postpone');
        return p && SNOOZE_PRESET[label] ? { ...p, body: { preset: SNOOZE_PRESET[label] } } : null;
      }, { why: 'solo avisos, reuniones y recordatorios' }) }))]);
    }
    function bulkBar() {
      const n = sel.size;
      bulkBox.hidden = !n;
      if (!n) return bulkBox.replaceChildren();
      const shown = visible(last.items);
      const all = shown.length > n && shown.some((it) => !sel.has(it.key));
      bulkBox.replaceChildren(
        h('span', { class: 'bl-bn' }, n + (n === 1 ? ' seleccionado' : ' seleccionados')),
        all ? h('button', { class: 'bl-link', type: 'button', onclick: () => { shown.forEach((it) => sel.add(it.key)); update(); } }, 'Elegir los ' + shown.length) : null,
        h('span', { class: 'grow' }),
        ui.btn('Atendidos', { small: true, primary: true, onclick: () => bulk('atendidos', selected(), attendOf, { why: 'piden algo más que darlo por atendido' }) }),
        ui.btn('Posponer', { small: true, onclick: (e) => bulkSnooze(e.currentTarget) }),
        ui.btn('Descartar', { small: true, ghost: true, onclick: async () => {
          const list = selected();
          const can = list.filter((it) => (it.actions || []).some((a) => a.id === 'dismiss'));
          if (!can.length) { TM.toast('Nada de lo elegido se puede descartar', { kind: 'bad' }); return; }
          const msg = can.length === list.length ? 'Se descartan ' + can.length + (can.length === 1 ? ' elemento.' : ' elementos.') : 'Se descartan ' + can.length + ' de los ' + list.length + ' elegidos (los demás no se descartan así).';
          if (!(await TM.confirm(msg + ' Los avisos descartados pasan a «Avisos anteriores».', { title: 'Descartar', ok: 'Descartar', danger: true }))) return;
          await bulk('descartados', list, (it) => (it.actions || []).find((a) => a.id === 'dismiss') || null);
        } }),
        h('button', { class: 'bl-ico', type: 'button', title: 'Quitar la selección', 'aria-label': 'Quitar la selección', html: svg('x', 14), onclick: () => { sel.clear(); update(); } }));
    }

    /* ---------- pintar ---------- */
    function update() {
      const { items, o } = last;
      ctx = { now: Date.now() };
      for (const k of [...sel]) if (!items.some((it) => it.key === k)) sel.delete(k);
      const shown = visible(items);
      contentBox.classList.toggle('lista', st.view === 'lista');
      sumLine(items, o.noun || ['elemento', 'elementos']);
      chipsLine(items);
      if (!items.length) contentBox.replaceChildren(o.empty || ui.card({ body: ui.empty('Nada aquí', '', { icon: 'check' }) }));
      else if (!shown.length) contentBox.replaceChildren(ui.card({ body: ui.empty('Nada con estos filtros', 'Prueba a quitar alguno.', { icon: 'filter', action: ui.btn('Quitar filtros', { small: true, onclick: clear }) }) }));
      else if (st.view === 'tarjetas') contentBox.replaceChildren(...[].concat(cardsGrouped(shown)));
      else contentBox.replaceChildren(listView(shown));
      if (st.view !== 'lista') sel.clear();
      bulkBar();
    }

    function render(items, o = {}) {
      // Lo hecho se esconde solo hasta que la bandeja deja de traerlo.
      for (const k of [...gone]) if (!items.some((it) => it.key === k)) gone.delete(k);
      last = { items, o };
      ctx = { now: Date.now() };
      const top = h('div', { class: 'bl-top' }, sumBox, tools(items));
      update();
      return [...(o.before || []), top, chipsBox, contentBox, ...(o.after || []), bulkBox];
    }

    // En una tarjeta: el cliente y la persona de la frase «por qué» (y el chip «De …») filtran al pulsarlos.
    function decorate(node, it) {
      if (!node || node.dataset.blDecorated) return node;
      node.dataset.blDecorated = '1';
      const x = fx(it);
      const targets = [];
      if (x.clientKey !== BV.NONE) targets.push([x.client, () => byClient(it)]);
      if (x.personKey !== BV.NONE && !x.mine) targets.push([x.person, () => byPerson(it)]);
      if (!targets.length) return node;
      const why = node.querySelector('.it-why span');
      if (why) {
        for (const [name, go] of targets) {
          const walker = document.createTreeWalker(why, NodeFilter.SHOW_TEXT);
          let t;
          while ((t = walker.nextNode())) {
            const at = t.data.indexOf(name);
            if (at < 0 || t.parentNode.classList.contains('bl-link')) continue;
            const after = t.splitText(at);
            after.splitText(name.length);
            const b = h('button', { class: 'bl-link', type: 'button', title: 'Filtrar por ' + name }, name);
            b.addEventListener('click', (e) => { e.stopPropagation(); go(); });
            after.replaceWith(b);
            break;
          }
        }
      }
      for (const c of node.querySelectorAll('.it-chip')) {
        const hit = targets.find(([name]) => c.textContent.includes(name));
        if (!hit || c.classList.contains('bl-chiplink')) continue;
        c.classList.add('bl-chiplink');
        c.setAttribute('role', 'button');
        c.title = 'Filtrar por ' + hit[0];
        c.addEventListener('click', (e) => { e.stopPropagation(); hit[1](); });
      }
      return node;
    }

    return { render, decorate, state: st };
  };
})();
