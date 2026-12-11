// Dibuja una vista ya validada: renderVista(spec, opts) → elemento. Nada de lo que viene de la IA entra como HTML: todo es
// textContent (dom.js). Las acciones solo se lanzan si están en el registro (actions.js), se vuelven a validar con lo que
// haya escrito la persona y, si escriben, SIEMPRE piden confirmación en pantalla antes.
//
// opts: { ctx (hosts, isAdmin, providers), demo (galería: las acciones que salen fuera no se lanzan), showTitle,
//         api(path, {method, body}), confirm(text, o) → Promise<bool>, toast(text, o), fetchData(block) → Promise<props> }
(function (V) {
  'use strict';
  const { el, icon, illus, tip, fmtNum, withUnit, colorOf, md, toCsv, downloadText, TONE_ICON, TONE_CLASS } = V.dom;
  const R = {};
  const TM = () => (typeof window !== 'undefined' && window.TM) || null;

  /* ================================================================ contexto de dibujo */

  function makeRc(spec, opts) {
    const tm = TM();
    const rc = {
      spec, opts, ctx: opts.ctx || {}, demo: !!opts.demo,
      blocks: new Map(), // id → { setFilter, setQuery, csv }
      form: makeForm(),
      api: opts.api || (tm && tm.api) || null,
      confirm: opts.confirm || (tm && ((t, o) => tm.confirm(t, o))) || (async () => false),
      toast: opts.toast || (tm && tm.toast) || (() => {}),
      fetchData: opts.fetchData || null,
    };
    // Sin fetchData propio, los datos vivos se piden al servidor (con los permisos de quien mira). En demostración, nunca.
    if (!rc.fetchData && rc.api && !rc.demo) {
      rc.fetchData = (b) => rc.api('vistas/data', { method: 'POST', body: { provider: b.data.provider, params: b.data.params || {}, type: b.type } }).then((r) => (r && r.props) || {});
    }
    return rc;
  }
  function makeForm(parent) {
    const fields = new Map();
    return {
      parent,
      add(name, f) { fields.set(name, f); if (parent) parent.add(name, f); },
      values() { const o = {}; for (const [k, f] of fields) o[k] = f.get(); return o; },
      get(name) { const f = fields.get(name); if (f) return f.get(); return parent ? parent.get(name) : undefined; },
      has(name) { return fields.has(name); },
      validate(names) { let ok = true; for (const [k, f] of fields) if ((!names || names.includes(k)) && f.validate && !f.validate()) ok = false; return ok; },
    };
  }

  /* ================================================================ acciones */

  /**
   * Manejadores de las acciones «client» que viven en otras pantallas (Personas, «Te esperan», la Bandeja…):
   * V.registerClient('team_person', (args, rc, action) => …). Reciben los argumentos ya validados.
   */
  const CLIENTS = {};
  V.CLIENTS = CLIENTS;
  V.registerClient = function (name, fn) {
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(name) || typeof fn !== 'function') throw new Error('manejador no válido: ' + name);
    CLIENTS[name] = fn;
  };
  const ITEM_ROUTE = { ticket: 'tablero', aviso: 'bandeja', recordatorio: 'recordatorios', conversacion: 'conversacion', artefacto: 'artefactos' };
  /** Resuelve {"$field"} y {"$row"} y vuelve a validar los argumentos con el esquema de la acción. */
  function resolveArgs(a, rc, scope) {
    const raw = {};
    for (const k of Object.keys(a.args || {})) {
      const v = a.args[k];
      if (v && typeof v === 'object' && v.$field) raw[k] = rc.form.get(v.$field);
      else if (v && typeof v === 'object' && v.$row) raw[k] = scope && scope.row ? scope.row[v.$row] : undefined;
      else raw[k] = v;
    }
    return V.checkArgs(V.ACTIONS[a.id], raw, rc.ctx);
  }
  /** Lanza una acción del registro. Devuelve true si se ha hecho. */
  async function runAction(a, rc, scope) {
    const def = V.ACTIONS[a.id];
    if (!def || !V.actionAllowed(def, rc.ctx)) { rc.toast('Esa acción no está disponible', { kind: 'bad' }); return false; }
    const chk = resolveArgs(a, rc, scope);
    if (!chk.ok) { rc.toast('Falta información: ' + chk.issues.join(', '), { kind: 'bad' }); return false; }
    const args = chk.args;
    // selfConfirm: la acción abre ella misma la confirmación de su pantalla (p. ej. «Te esperan»: el cambio exacto y el
    // código del servidor). Solo vale si hay quien la abra (un manejador registrado); si no, la confirmación de siempre.
    const own = def.writes && def.selfConfirm && def.run === 'client' && typeof CLIENTS[def.client] === 'function' && !rc.demo;
    if (def.writes && !own) {
      const ok = await rc.confirm(V.confirmText(def, args), { title: a.label || def.label, ok: a.label || def.label });
      if (!ok) return false;
    }
    if (rc.demo && (def.run === 'api' || ['save', 'pin', 'chat', 'navigate', 'item', 'link'].includes(def.client) || CLIENTS[def.client])) {
      rc.toast('Es un ejemplo: en una vista de verdad, aquí se haría «' + (a.label || def.label) + '»', { kind: 'ok' });
      return true;
    }
    try {
      if (def.run === 'api') {
        if (!rc.api) throw new Error('Aquí no se puede hacer');
        const req = V.actionRequest(def, args);
        await rc.api(req.path, { method: req.method, body: req.body });
        rc.toast((a.label || def.label) + ': hecho', { kind: 'ok' });
        return true;
      }
      const tm = TM();
      switch (def.client) {
        case 'navigate': if (tm) tm.go(args.route, args.param); return true;
        case 'item': if (tm) tm.go(ITEM_ROUTE[args.kind] || 'hoy', args.id); return true;
        case 'link': if (args.url.charAt(0) === '#') location.hash = args.url; else if (tm) tm.inv('open_url', { url: args.url }); return true;
        case 'filter': { const b = rc.blocks.get(args.target); if (b && b.setFilter) b.setFilter(args.field, args.value == null ? [] : [args.value]); return true; }
        case 'chat': if (tm && tm.askManager) tm.askManager(args.text); return true;
        case 'copy': {
          const text = args.text || (args.as === 'markdown' ? V.toMarkdown(rc.spec) : V.toText(rc.spec));
          await navigator.clipboard.writeText(text);
          rc.toast('Copiado', { kind: 'ok' });
          return true;
        }
        case 'csv': { const b = rc.blocks.get(args.target); if (!b || !b.csv) throw new Error('No hay datos que exportar'); const c = b.csv(); downloadText(toCsv(c.head, c.rows), (args.name || 'datos') + '.csv'); rc.toast('CSV descargado y copiado', { kind: 'ok' }); return true; }
        case 'print': printVista(rc); return true;
        case 'save': case 'pin': {
          if (!rc.api) throw new Error('Aquí no se puede guardar');
          await rc.api('vistas/artifacts', { method: 'POST', body: { kind: args.kind || (rc.spec.intent ? 'report' : 'document'), title: args.title || rc.spec.title || 'Vista', spec: rc.spec, pinned: def.client === 'pin' } });
          rc.toast(def.client === 'pin' ? 'Fijada en Mis artefactos' : 'Guardada en Mis artefactos', { kind: 'ok' });
          return true;
        }
        default:
          // Las acciones de otras pantallas (V.registerClient): navegan o abren su propia confirmación; nunca escriben solas.
          if (typeof CLIENTS[def.client] === 'function') return (await CLIENTS[def.client](args, rc, a)) !== false;
          return false;
      }
    } catch (e) {
      rc.toast((e && e.message) || 'No se ha podido hacer', { kind: 'bad' });
      return false;
    }
  }
  function printVista(rc) {
    if (!rc.root || typeof document === 'undefined') return;
    rc.root.classList.add('vs-print-target');
    document.body.classList.add('vs-printing');
    const done = () => { rc.root.classList.remove('vs-print-target'); document.body.classList.remove('vs-printing'); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.print();
    setTimeout(done, 1500);
  }
  /** Un botón de acción (con su icono y su variante). */
  function actionButton(a, rc, o) {
    o = o || {};
    const def = V.ACTIONS[a.id];
    const variant = o.variant || a.variant || (def && def.writes ? 'secondary' : 'ghost');
    const b = el('button', { type: 'button', class: 'vs-btn ' + variant + (o.size ? ' ' + o.size : '') + (o.full ? ' full' : ''), 'aria-label': o.label || a.label || (def && def.label) || null },
      a.icon || o.icon ? icon(o.icon || a.icon, o.size === 'sm' ? 13 : 15) : null, el('span', null, o.label || a.label || (def && def.label) || a.id));
    if (def && def.writes) b.setAttribute('data-writes', '');
    b.addEventListener('click', async () => {
      if (b.classList.contains('busy')) return;
      b.classList.add('busy'); b.disabled = true;
      try { await (o.run ? o.run() : runAction(a, rc, o.scope)); } finally { b.classList.remove('busy'); b.disabled = false; }
    });
    return b;
  }
  function actionRow(actions, rc, scope, cls) {
    if (!actions || !actions.length) return null;
    return el('div', { class: 'vs-actions' + (cls ? ' ' + cls : '') }, actions.map((a, i) => actionButton(a, rc, { scope, size: 'sm', variant: a.variant || (i === 0 ? 'secondary' : 'ghost') })));
  }

  /* ================================================================ bloques */

  /**
   * Un gráfico al ancho real de su hueco: se dibuja a 600 y, en cuanto se sabe cuánto mide, otra vez a ese ancho (y al
   * cambiar el tamaño de la ventana). Así el texto sale a su tamaño en una tarjeta estrecha y en una pantalla ancha.
   */
  function fitChart(b, p, rc) {
    let w = 600;
    const draw = () => V.charts.render[b.type](p, b, rc, w);
    const first = draw();
    if (typeof ResizeObserver === 'undefined' || typeof requestAnimationFrame === 'undefined') return first;
    const box = el('div', { class: 'vs-fit' }, first);
    let pend = 0;
    const ro = new ResizeObserver(() => {
      if (pend) return;
      pend = requestAnimationFrame(() => {
        pend = 0;
        if (!box.isConnected) { ro.disconnect(); return; }
        const s = box.querySelector('svg.vs-svg');
        const pe = s && s.parentElement;
        if (!pe) return;
        const cs = getComputedStyle(pe);
        const avail = pe.clientWidth - parseFloat(cs.paddingLeft || 0) - parseFloat(cs.paddingRight || 0);
        const target = Math.max(300, Math.min(960, Math.round(avail)));
        if (avail > 0 && Math.abs(target - w) > 24) { w = target; box.replaceChildren(draw()); }
      });
    });
    ro.observe(box);
    return box;
  }

  /** Dibuja un bloque. Nunca lanza: si algo falla, sale una nota en su sitio. */
  function block(b, rc) {
    try {
      const p = b.props || {};
      if (p.state && p.state !== 'ready') return stateBox(b, p);
      if (b.data && rc.fetchData && !b._loaded) return dataBlock(b, rc);
      let node;
      if (R[b.type]) node = R[b.type](p, b, rc);
      else if (V.charts && V.charts.render[b.type]) node = V.charts.FIT.includes(b.type) ? fitChart(b, p, rc) : V.charts.render[b.type](p, b, rc);
      else if (V.diagrams && V.diagrams.render[b.type]) node = V.diagrams.render[b.type](p, b, rc);
      else return el('div', { class: 'vs-state error' }, icon('x', 14), 'Pieza desconocida');
      if (p.ariaLabel && node.setAttribute) node.setAttribute('aria-label', p.ariaLabel);
      if (b.id && node.setAttribute) node.setAttribute('data-vs-id', b.id);
      // las acciones de los bloques que no son botones van debajo
      if (b.actions && b.actions.length && !OWN_ACTIONS.has(b.type)) {
        if ((b.type.startsWith('chart.') || b.type.startsWith('diagram.')) && b.id && !rc.blocks.has(b.id)) rc.blocks.set(b.id, { csv: () => chartCsv(p) });
        return el('div', { class: 'vs-with-actions' }, node, actionRow(b.actions, rc));
      }
      if ((b.type.startsWith('chart.')) && b.id && !rc.blocks.has(b.id)) rc.blocks.set(b.id, { csv: () => chartCsv(p) });
      return node;
    } catch (e) {
      if (typeof console !== 'undefined') console.error('vista', b && b.type, e);
      return el('div', { class: 'vs-state error' }, icon('x', 14), 'Esta pieza no se ha podido dibujar');
    }
  }
  const OWN_ACTIONS = new Set(['actionbar', 'button', 'buttongroup', 'splitbutton', 'form', 'stepper', 'confirm', 'table', 'list']);
  function chartCsv(p) {
    if (p.items) return { head: ['', p.unit || 'Valor'], rows: p.items.map((i) => [i.label, i.value]) };
    if (p.categories && p.series) return { head: ['', ...p.series.map((s) => s.name)], rows: p.categories.map((c, j) => [c, ...p.series.map((s) => s.values[j])]) };
    return { head: [], rows: [] };
  }
  function blocks(list, rc) { return (list || []).map((b) => block(b, rc)); }

  function stateBox(b, p) {
    if (p.state === 'loading') return el('div', { class: 'vs-state loading', 'aria-busy': 'true' }, el('span', { class: 'vs-skel w60' }), el('span', { class: 'vs-skel w90' }), el('span', { class: 'vs-skel w40' }), el('span', { class: 'vs-sr' }, p.stateText || 'Cargando…'));
    if (p.state === 'empty') return el('div', { class: 'vs-state empty' }, icon('inbox', 18), el('span', null, p.stateText || 'No hay nada que enseñar todavía'));
    return el('div', { class: 'vs-state error', role: 'alert' }, icon('x', 16), el('span', null, p.stateText || 'No se han podido cargar los datos'));
  }
  /** Bloque con datos de un proveedor: primero «cargando», luego se valida lo que llega y se dibuja. */
  function dataBlock(b, rc) {
    const slot = el('div', { class: 'vs-slot' }, stateBox(b, { state: 'loading' }));
    Promise.resolve().then(() => rc.fetchData(b)).then((patch) => {
      const merged = { type: b.type, id: b.id, props: Object.assign({}, b.props, patch || {}), actions: b.actions };
      const r = V.validateVista({ blocks: [merged] }, rc.ctx);
      if (!r.spec) { slot.replaceChildren(stateBox(b, { state: 'empty', stateText: 'No hay datos para enseñar aquí' })); return; }
      const nb = r.spec.blocks[0];
      nb._loaded = true;
      slot.replaceChildren(block(nb, rc));
    }).catch((e) => slot.replaceChildren(stateBox(b, { state: 'error', stateText: (e && e.message) || undefined })));
    return slot;
  }

  /* ================================================================ composición */

  const gapOf = (g) => ({ sm: 'sm', md: 'md', lg: 'lg' }[g] || 'md');
  R.grid = (p, b, rc) => el('div', { class: 'vs-grid c' + (p.columns || 2) + ' gap-' + gapOf(p.gap) }, blocks(p.children, rc));
  R.stack = (p, b, rc) => el('div', { class: 'vs-stack gap-' + gapOf(p.gap) + ' al-' + (p.align || 'stretch') }, blocks(p.children, rc));
  R.split = (p, b, rc) => el('div', { class: 'vs-split r' + String(p.ratio || '1:1').replace(':', '-') }, blocks((p.children || []).slice(0, 2), rc).map((n) => el('div', { class: 'vs-split-c' }, n)));
  R.section = (p, b, rc) => {
    const head = el('div', { class: 'vs-section-h' }, p.icon ? icon(p.icon, 16) : null, el('div', { class: 'grow' }, el('h3', null, p.title), p.sub ? el('div', { class: 'vs-sub' }, p.sub) : null));
    const body = el('div', { class: 'vs-section-b' }, blocks(p.children, rc));
    if (!p.collapsible) return el('section', { class: 'vs-section' }, head, body);
    const d = el('details', { class: 'vs-section collapsible', open: !p.collapsed }, el('summary', null, head, icon('down', 14, 'vs-chev')), body);
    return d;
  };
  let uid = 0;
  R.tabs = (p, b, rc) => {
    const id = 'vst' + (++uid);
    const tabs = p.tabs || [];
    const bar = el('div', { class: 'vs-tabs', role: 'tablist' });
    const panes = tabs.map((t, i) => el('div', { class: 'vs-tabpane', role: 'tabpanel', id: id + '-p' + i, 'aria-labelledby': id + '-t' + i, hidden: i !== 0 }, blocks(t.children, rc)));
    const btns = tabs.map((t, i) => el('button', { type: 'button', class: 'vs-tab' + (i === 0 ? ' on' : ''), role: 'tab', id: id + '-t' + i, 'aria-selected': String(i === 0), 'aria-controls': id + '-p' + i, tabindex: i === 0 ? '0' : '-1' }, t.icon ? icon(t.icon, 14) : null, t.label));
    const select = (i) => { btns.forEach((x, j) => { x.classList.toggle('on', i === j); x.setAttribute('aria-selected', String(i === j)); x.setAttribute('tabindex', i === j ? '0' : '-1'); }); panes.forEach((pn, j) => { pn.hidden = i !== j; }); };
    btns.forEach((x, i) => { x.addEventListener('click', () => select(i)); x.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { const n = (i + (e.key === 'ArrowRight' ? 1 : btns.length - 1)) % btns.length; select(n); btns[n].focus(); } }); bar.appendChild(x); });
    return el('div', { class: 'vs-tabbox' }, bar, panes);
  };
  R.accordion = (p, b, rc) => el('div', { class: 'vs-accordion' }, (p.items || []).map((it) => el('details', { class: 'vs-acc', open: !!it.open },
    el('summary', null, el('div', { class: 'grow' }, el('b', null, it.title), it.sub ? el('div', { class: 'vs-sub' }, it.sub) : null), icon('down', 14, 'vs-chev')),
    el('div', { class: 'vs-acc-b' }, blocks(it.children, rc)))));
  R.columns = (p, b, rc) => el('div', { class: 'vs-columns n' + (p.items || []).length }, (p.items || []).map((it) => el('div', { class: 'vs-col pr-' + (it.priority || 'normal') },
    it.title ? el('div', { class: 'vs-col-h' }, it.title) : null, blocks(it.children, rc))));
  R.actionbar = (p, b, rc) => el('div', { class: 'vs-actionbar al-' + (p.align || 'end') + (p.sticky ? ' sticky' : '') },
    p.text ? el('span', { class: 'vs-actionbar-t' }, p.text) : null,
    el('div', { class: 'vs-actions' }, (b.actions || []).map((a, i) => actionButton(a, rc, { variant: a.variant || (i === (b.actions.length - 1) ? 'primary' : 'ghost') }))));

  /* ================================================================ texto */

  R.heading = (p) => {
    const tag = 'h' + Math.min(4, (p.level || 2) + 1);
    return el('div', { class: 'vs-heading l' + (p.level || 2) }, p.icon ? el('span', { class: 'vs-heading-i' }, icon(p.icon, p.level === 1 ? 20 : 16)) : null, el('div', { class: 'grow' }, el(tag, null, p.text), p.sub ? el('div', { class: 'vs-sub' }, p.sub) : null));
  };
  R.paragraph = (p, b, rc) => { const n = md(p.text, rc.ctx); n.classList.add('vs-p'); if (p.muted) n.classList.add('muted'); if (p.size) n.classList.add('sz-' + p.size); return n; };
  R.callout = (p, b, rc) => {
    const tone = p.tone || 'info';
    return el('div', { class: 'vs-callout ' + (TONE_CLASS[tone] || ''), role: tone === 'danger' || tone === 'warn' ? 'alert' : 'note' },
      el('span', { class: 'vs-callout-i' }, icon(p.icon || TONE_ICON[tone], 15)),
      el('div', { class: 'grow' }, p.title ? el('b', { class: 'vs-callout-t' }, p.title) : el('span', { class: 'vs-sr' }, { info: 'Nota', ok: 'Bien', warn: 'Atención', danger: 'Importante', neutral: 'Nota' }[tone]), md(p.text, rc.ctx)));
  };
  R.quote = (p, b, rc) => el('figure', { class: 'vs-quote' }, el('blockquote', null, md(p.text, rc.ctx)), p.cite ? el('figcaption', null, '— ' + p.cite) : null);
  R.kv = (p) => el('dl', { class: 'vs-kv' + (p.columns === 2 ? ' two' : '') }, (p.items || []).map((i) => el('div', { class: 'vs-kv-r' }, el('dt', null, i.label), el('dd', { class: (i.mono ? 'mono ' : '') + (i.tone ? 'tone-' + (TONE_CLASS[i.tone] || '') : '') }, i.tone && i.tone !== 'neutral' ? icon(TONE_ICON[i.tone], 12) : null, typeof i.value === 'boolean' ? (i.value ? 'Sí' : 'No') : i.value == null ? '—' : typeof i.value === 'number' ? fmtNum(i.value) : i.value))));
  R.deflist = (p, b, rc) => el('dl', { class: 'vs-deflist' }, (p.items || []).map((i) => el('div', null, el('dt', null, i.term), el('dd', null, md(i.def, rc.ctx)))));
  R.code = (p, b, rc) => {
    const copy = el('button', { type: 'button', class: 'vs-btn ghost sm', 'aria-label': 'Copiar' }, icon('copy', 13), el('span', null, 'Copiar'));
    copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(p.code); rc.toast('Copiado', { kind: 'ok' }); } catch (e) { rc.toast('No se ha podido copiar: selecciónalo a mano', { kind: 'bad' }); } });
    return el('div', { class: 'vs-code' }, el('div', { class: 'vs-code-h' }, el('span', null, p.title || (p.lang && p.lang !== 'text' ? p.lang : 'Código')), copy), el('pre', { tabindex: '0' }, el('code', null, p.code)));
  };
  const STEP = { todo: ['Por hacer', ''], doing: ['En curso', 'info'], done: ['Hecho', 'ok'], blocked: ['Bloqueado', 'bad'] };
  R.steps = (p, b, rc) => el('ol', { class: 'vs-steps' }, (p.items || []).map((it, i) => {
    const [lab, tone] = STEP[it.status || 'todo'];
    return el('li', { class: 'vs-step st-' + (it.status || 'todo') },
      el('span', { class: 'vs-step-n ' + tone, 'aria-hidden': 'true' }, it.status === 'done' ? icon('check', 13) : it.status === 'blocked' ? icon('x', 13) : String(i + 1)),
      el('div', { class: 'grow' }, el('div', { class: 'vs-step-t' }, el('b', null, it.title), it.status && it.status !== 'todo' ? el('span', { class: 'vs-pill ' + tone }, lab) : null), it.text ? md(it.text, rc.ctx) : null));
  }));
  R.checklist = (p) => {
    const items = p.items || [];
    const count = el('span', { class: 'vs-sub' });
    const upd = (box) => { const n = box.querySelectorAll ? box.querySelectorAll('input:checked').length : items.filter((i) => i.done).length; count.textContent = n + ' de ' + items.length; };
    const list = el('ul', { class: 'vs-checklist' });
    const box = el('div', { class: 'vs-checkbox-wrap' }, p.title ? el('div', { class: 'vs-row' }, el('b', { class: 'grow' }, p.title), count) : null, list);
    items.forEach((it) => {
      const cb = el('input', { type: 'checkbox', checked: !!it.done });
      cb.addEventListener('change', () => upd(box));
      list.appendChild(el('li', null, el('label', null, cb, el('span', null, it.text))));
    });
    count.textContent = items.filter((i) => i.done).length + ' de ' + items.length;
    return box;
  };
  R.why = (p, b, rc) => el('details', { class: 'vs-why', open: !!p.open }, el('summary', null, icon('help', 14), el('span', null, p.title || '¿Por qué te enseño esto?')),
    el('div', { class: 'vs-why-b' }, md(p.text, rc.ctx), p.points && p.points.length ? el('ul', null, p.points.map((x) => el('li', null, x))) : null, p.source ? el('div', { class: 'vs-sub' }, 'Fuente: ' + p.source) : null));

  /* ================================================================ datos */

  function delta(p) {
    if (p.delta == null) return null;
    const up = p.delta > 0, flat = p.delta === 0;
    const good = flat ? null : p.good ? (p.good === 'up') === up : null;
    const tone = good == null ? '' : good ? 'ok' : 'bad';
    return el('span', { class: 'vs-delta ' + tone }, flat ? icon('minus', 12) : icon(up ? 'arrow-up' : 'arrow-down', 12),
      (up ? '+' : '') + fmtNum(p.delta) + (p.deltaLabel ? ' ' + p.deltaLabel : ''),
      el('span', { class: 'vs-sr' }, good == null ? '' : good ? ' (bien)' : ' (mal)'));
  }
  function kpiBody(p, cls) {
    const tone = p.tone ? TONE_CLASS[p.tone] : '';
    return el('div', { class: 'vs-kpi ' + (cls || '') + (tone ? ' tone-' + tone : '') },
      el('div', { class: 'vs-kpi-l' }, p.icon ? icon(p.icon, 14) : null, el('span', null, p.label), tone ? el('span', { class: 'vs-dot ' + tone, 'aria-hidden': 'true' }) : null),
      el('div', { class: 'vs-kpi-row' }, el('div', { class: 'vs-kpi-v' }, typeof p.value === 'number' ? fmtNum(p.value) : p.value, p.unit ? el('small', null, p.unit) : null),
        p.trend && p.trend.length > 1 ? V.charts.sparkline(p.trend, { label: 'Tendencia de ' + p.label }) : null),
      delta(p) || (tone ? el('span', { class: 'vs-delta ' + tone }, icon(TONE_ICON[p.tone], 12), { ok: 'Bien', warn: 'Atención', bad: 'Mal', info: '' }[tone] || '') : null));
  }
  R.kpi = (p) => kpiBody(p);
  R.stats = (p) => el('div', { class: 'vs-stats n' + (p.items || []).length }, (p.items || []).map((i) => kpiBody(i, 'in-group')));
  R.progress = (p) => {
    const max = p.max || 100, ratio = Math.max(0, Math.min(1, (p.value || 0) / max));
    const tone = p.tone ? TONE_CLASS[p.tone] : '';
    return el('div', { class: 'vs-progress' + (tone ? ' tone-' + tone : '') },
      el('div', { class: 'vs-row' }, el('span', { class: 'grow' }, p.label || ''), el('b', null, p.max ? fmtNum(p.value) + ' / ' + withUnit(max, p.unit) : withUnit(p.value, p.unit || '%'))),
      el('div', { class: 'vs-bar', role: 'progressbar', 'aria-valuenow': String(p.value), 'aria-valuemin': '0', 'aria-valuemax': String(max), 'aria-label': p.label || 'Progreso' }, el('i', { style: 'width:' + (ratio * 100).toFixed(1) + '%' })),
      p.sub ? el('div', { class: 'vs-sub' }, p.sub) : null);
  };
  R.meter = (p) => {
    const min = p.min || 0, max = p.max == null ? 100 : p.max, v = Math.max(min, Math.min(max, p.value));
    const downGood = p.good === 'down';
    let tone = 'ok';
    if (p.bad != null && (downGood ? p.value >= p.bad : p.value <= p.bad)) tone = 'bad';
    else if (p.warn != null && (downGood ? p.value >= p.warn : p.value <= p.warn)) tone = 'warn';
    if (p.warn == null && p.bad == null) tone = 'info';
    const S = 140, r = 56, cx = S / 2, cy = 72;
    const ang = (x) => Math.PI + ((x - min) / (max - min || 1)) * Math.PI;
    const pt = (a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    const arcD = (a0, a1) => { const [x0, y0] = pt(a0), [x1, y1] = pt(a1); return 'M' + x0.toFixed(1) + ',' + y0.toFixed(1) + 'A' + r + ',' + r + ' 0 ' + (a1 - a0 > Math.PI ? 1 : 0) + ' 1 ' + x1.toFixed(1) + ',' + y1.toFixed(1); };
    const s = V.dom.svg;
    const root = s('svg', { viewBox: '0 0 ' + S + ' 84', width: S, height: 84, role: 'img', 'aria-label': (p.label || 'Medidor') + ': ' + withUnit(p.value, p.unit) });
    root.appendChild(s('path', { d: arcD(Math.PI, 2 * Math.PI - 0.0001), class: 'vs-meter-bg' }));
    if (v > min) root.appendChild(s('path', { d: arcD(Math.PI, ang(v)), class: 'vs-meter-fg ' + tone }));
    for (const th of [p.warn, p.bad]) if (th != null && th > min && th < max) { const [x0, y0] = [cx + (r - 9) * Math.cos(ang(th)), cy + (r - 9) * Math.sin(ang(th))], [x1, y1] = [cx + (r + 9) * Math.cos(ang(th)), cy + (r + 9) * Math.sin(ang(th))]; root.appendChild(s('line', { x1: x0, y1: y0, x2: x1, y2: y1, class: 'vs-meter-th' })); }
    root.appendChild(s('text', { x: cx, y: cy - 6, 'text-anchor': 'middle', class: 'vs-meter-v', text: fmtNum(p.value) + (p.unit ? (p.unit === '%' ? ' %' : ' ' + p.unit) : '') }));
    return el('div', { class: 'vs-meter' }, root, el('div', { class: 'vs-meter-l' }, el('span', null, p.label || ''), tone !== 'info' ? el('span', { class: 'vs-pill ' + tone }, icon(TONE_ICON[{ ok: 'ok', warn: 'warn', bad: 'danger' }[tone]], 11), { ok: 'Bien', warn: 'Atención', bad: 'Mal' }[tone]) : null));
  };
  R.sparkline = (p) => el('div', { class: 'vs-sparkbox' }, el('span', { class: 'vs-sub' }, p.label || ''), V.charts.sparkline(p.values, { w: 140, h: 34, label: p.label }), el('b', null, withUnit(p.values[p.values.length - 1], p.unit)));

  /* ---------- tabla ---------- */
  const STATUS_TONE = (s) => { const x = String(s || '').toLowerCase(); if (/hecho|cerrad|resuelt|ok|correct|done|activo/.test(x)) return 'ok'; if (/bloque|caíd|caid|error|fall|urgent|vencid|crít|crit/.test(x)) return 'bad'; if (/curso|pend|espera|riesgo|revis|aviso|warn/.test(x)) return 'warn'; if (/nuevo|abiert/.test(x)) return 'info'; return ''; };
  function pill(text, tone) { return el('span', { class: 'vs-pill ' + (tone || '') }, tone ? el('i', { class: 'vs-dot ' + tone, 'aria-hidden': 'true' }) : null, text); }
  function cellNode(v, c) {
    if (v == null || v === '') return '—';
    if (c.type === 'status') return pill(String(v), STATUS_TONE(v));
    if (c.type === 'tag') return el('span', { class: 'vs-tag' }, String(v));
    if (c.type === 'num') return typeof v === 'number' ? fmtNum(v) : String(v);
    if (c.type === 'date') { const d = V.util.cleanDateTime(v); return d ? new Date(d.length > 10 ? d : d + 'T00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: '2-digit' }) : String(v); }
    if (typeof v === 'boolean') return v ? 'Sí' : 'No';
    return String(v);
  }
  R.table = (p, b, rc) => {
    const rows = p.rows || [];
    const cols = p.columns && p.columns.length ? p.columns : Object.keys(rows[0] || {}).slice(0, 12).map((k) => ({ key: k, label: k, type: typeof (rows[0] || {})[k] === 'number' ? 'num' : 'text' }));
    const rowActions = (b.actions || []).filter((a) => Object.values(a.args || {}).some((v) => v && v.$row));
    const tableActions = (b.actions || []).filter((a) => !rowActions.includes(a));
    const st = { sort: null, dir: 1, q: '', filters: {}, page: 0 };
    const size = p.pageSize || 10;
    const box = el('div', { class: 'vs-tablebox' });
    const tbody = el('tbody');
    const pager = el('div', { class: 'vs-pager' });
    const ths = cols.map((c, i) => {
      const th = el('th', { scope: 'col', class: (c.type === 'num' ? 'num' : '') + (c.align ? ' al-' + c.align : ''), 'aria-sort': 'none' });
      if (p.sortable !== false) {
        const btn = el('button', { type: 'button', class: 'vs-sort' }, c.label || c.key, icon('down', 11, 'vs-sort-i'));
        btn.addEventListener('click', () => { if (st.sort === c.key) st.dir = -st.dir; else { st.sort = c.key; st.dir = 1; } ths.forEach((t, j) => t.setAttribute('aria-sort', j === i ? (st.dir > 0 ? 'ascending' : 'descending') : 'none')); st.page = 0; draw(); });
        th.appendChild(btn);
      } else th.textContent = c.label || c.key;
      return th;
    });
    const visible = () => {
      let rs = rows.slice();
      const q = st.q.trim().toLowerCase();
      if (q) rs = rs.filter((r) => cols.some((c) => String(r[c.key] == null ? '' : r[c.key]).toLowerCase().includes(q)));
      for (const [f, vals] of Object.entries(st.filters)) if (vals && vals.length) rs = rs.filter((r) => vals.includes(String(r[f])));
      if (st.sort) rs.sort((a, x) => { const u = a[st.sort], v = x[st.sort]; if (u == null) return 1; if (v == null) return -1; return (typeof u === 'number' && typeof v === 'number' ? u - v : String(u).localeCompare(String(v), 'es', { numeric: true })) * st.dir; });
      return rs;
    };
    function draw() {
      const rs = visible();
      const pages = Math.max(1, Math.ceil(rs.length / size));
      st.page = Math.min(st.page, pages - 1);
      const slice = rs.slice(st.page * size, st.page * size + size);
      tbody.replaceChildren(...(slice.length ? slice.map((r) => el('tr', null, cols.map((c) => el('td', { class: (c.type === 'num' ? 'num' : '') + (c.type === 'mono' ? ' mono' : '') + (c.align ? ' al-' + c.align : '') }, cellNode(r[c.key], c))), rowActions.length ? el('td', { class: 'vs-row-acts' }, rowActions.map((a) => actionButton(a, rc, { scope: { row: r }, size: 'sm', variant: 'ghost' }))) : null))
        : [el('tr', null, el('td', { colspan: String(cols.length + (rowActions.length ? 1 : 0)), class: 'vs-td-empty' }, rows.length ? 'Nada coincide con el filtro' : 'No hay filas'))]));
      pager.replaceChildren();
      if (pages > 1) {
        const prev = el('button', { type: 'button', class: 'vs-btn ghost sm', 'aria-label': 'Página anterior', disabled: st.page === 0 }, icon('back', 13));
        const next = el('button', { type: 'button', class: 'vs-btn ghost sm', 'aria-label': 'Página siguiente', disabled: st.page >= pages - 1 }, icon('chev', 13));
        prev.addEventListener('click', () => { st.page--; draw(); });
        next.addEventListener('click', () => { st.page++; draw(); });
        pager.append(el('span', { class: 'vs-sub' }, (st.page * size + 1) + '–' + Math.min(rs.length, st.page * size + size) + ' de ' + rs.length), prev, next);
      } else if (rs.length !== rows.length) pager.append(el('span', { class: 'vs-sub' }, rs.length + ' de ' + rows.length));
    }
    const csv = () => ({ head: cols.map((c) => c.label || c.key), rows: visible().map((r) => cols.map((c) => r[c.key])) });
    if (b.id) rc.blocks.set(b.id, { setFilter: (f, vals) => { st.filters[f] = vals; st.page = 0; draw(); }, setQuery: (q) => { st.q = q; st.page = 0; draw(); }, csv });
    const tools = el('div', { class: 'vs-table-tools' });
    if (p.title) tools.appendChild(el('b', { class: 'grow' }, p.title)); else tools.appendChild(el('span', { class: 'grow' }));
    if (p.filterable) { const inp = el('input', { type: 'search', class: 'vs-input sm', placeholder: 'Filtrar…', 'aria-label': 'Filtrar la tabla' }); inp.addEventListener('input', () => { st.q = inp.value; st.page = 0; draw(); }); tools.appendChild(inp); }
    if (p.csv) { const c = el('button', { type: 'button', class: 'vs-btn ghost sm' }, icon('download', 13), el('span', null, 'CSV')); c.addEventListener('click', () => { const d = csv(); downloadText(toCsv(d.head, d.rows), (p.title || 'tabla').replace(/[^\wáéíóúñü -]+/gi, '').trim().replace(/\s+/g, '-').toLowerCase() + '.csv'); rc.toast('CSV descargado y copiado', { kind: 'ok' }); }); tools.appendChild(c); }
    for (const a of tableActions) tools.appendChild(actionButton(a, rc, { size: 'sm' }));
    if (tools.childNodes.length > 1) box.appendChild(tools);
    box.appendChild(el('div', { class: 'vs-table-w', tabindex: '0', role: 'region', 'aria-label': p.title || 'Tabla' }, el('table', { class: 'vs-table' + (p.dense ? ' dense' : '') }, el('thead', null, el('tr', null, ths, rowActions.length ? el('th', { class: 'vs-sr' }, 'Acciones') : null)), tbody)));
    box.appendChild(pager);
    draw();
    return box;
  };

  /* ---------- listas ---------- */
  function filterable(b, rc, items, draw, keyText) {
    const st = { q: '', filters: {} };
    const apply = () => draw(items.filter((it) => (!st.q || keyText(it).toLowerCase().includes(st.q.toLowerCase())) && Object.entries(st.filters).every(([f, vals]) => !vals || !vals.length || vals.includes(String(it[f])))));
    if (b.id) rc.blocks.set(b.id, { setFilter: (f, vals) => { st.filters[f] = vals; apply(); }, setQuery: (q) => { st.q = q; apply(); }, csv: () => ({ head: Object.keys(items[0] || {}), rows: items.map((i) => Object.values(i)) }) });
    apply();
  }
  R.list = (p, b, rc) => {
    const ul = el('ul', { class: 'vs-list' });
    const rowActions = (b.actions || []).filter((a) => Object.values(a.args || {}).some((v) => v && v.$row));
    const other = (b.actions || []).filter((a) => !rowActions.includes(a));
    const items = p.items || [];
    filterable(b, rc, items, (vis) => ul.replaceChildren(...(vis.length ? vis.map((it) => {
      const linkOk = it.link && V.util.cleanUrl(it.link, rc.ctx);
      const li = el('li', { class: 'vs-li' + (linkOk ? ' click' : ''), tabindex: linkOk ? '0' : null },
        el('span', { class: 'vs-li-i ' + (TONE_CLASS[it.tone] || '') }, icon(it.icon || (it.tone ? TONE_ICON[it.tone] : 'chev'), 15)),
        el('div', { class: 'grow' }, el('div', { class: 'vs-li-t' }, it.title), it.sub ? el('div', { class: 'vs-sub' }, it.sub) : null),
        it.meta ? el('span', { class: 'vs-li-m' }, it.meta) : null,
        it.badge ? pill(it.badge, TONE_CLASS[it.tone] || '') : null,
        rowActions.length ? el('div', { class: 'vs-row-acts' }, rowActions.map((a) => actionButton(a, rc, { scope: { row: it }, size: 'sm', variant: 'ghost' }))) : null,
        linkOk ? icon('chev', 14, 'vs-li-go') : null);
      if (linkOk) { const go = () => { if (linkOk.charAt(0) === '#') location.hash = linkOk; else { const tm = TM(); if (tm) tm.inv('open_url', { url: linkOk }); } }; li.addEventListener('click', go); li.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); }); }
      return li;
    }) : [el('li', { class: 'vs-li empty' }, 'Nada coincide')])), (it) => it.title + ' ' + (it.sub || '') + ' ' + (it.meta || ''));
    return el('div', { class: 'vs-listbox' }, p.title ? el('div', { class: 'vs-list-h' }, p.title) : null, ul, actionRow(other, rc));
  };
  R.compactlist = (p, b, rc) => {
    const ul = el('ul', { class: 'vs-clist' });
    filterable(b, rc, p.items || [], (vis) => ul.replaceChildren(...(vis.length ? vis.map((it) => el('li', { class: TONE_CLASS[it.tone] ? 'tone-' + TONE_CLASS[it.tone] : '' }, it.tone && it.tone !== 'neutral' ? el('span', { class: 'vs-dot ' + TONE_CLASS[it.tone], 'aria-hidden': 'true' }) : el('span', { class: 'vs-dot', 'aria-hidden': 'true' }), el('span', { class: 'grow' }, it.text), it.meta ? el('span', { class: 'vs-li-m' }, it.meta) : null)) : [el('li', { class: 'empty' }, 'Nada coincide')])), (it) => it.text + ' ' + (it.meta || ''));
    return ul;
  };
  const fmtDate = (s, withTime) => { if (!s) return ''; const d = new Date(s.length > 10 ? s : s + 'T00:00'); return d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) + (withTime && s.length > 10 ? ' ' + s.slice(11, 16) : ''); };
  R.timeline = (p, b, rc) => {
    const ol = el('ol', { class: 'vs-timeline' });
    const items = (p.items || []).slice().sort((a, x) => (a.date < x.date ? -1 : 1));
    filterable(b, rc, items, (vis) => ol.replaceChildren(...vis.map((it) => el('li', { class: 'tone-' + (TONE_CLASS[it.tone] || 'none') },
      el('span', { class: 'vs-tl-dot', 'aria-hidden': 'true' }, it.icon ? icon(it.icon, 12) : it.tone && it.tone !== 'neutral' ? icon(TONE_ICON[it.tone], 11) : null),
      el('div', { class: 'grow' }, el('div', { class: 'vs-tl-d' }, fmtDate(it.date, true)), el('div', { class: 'vs-tl-t' }, it.title), it.text ? el('div', { class: 'vs-sub' }, it.text) : null)))), (it) => it.title + ' ' + (it.text || ''));
    return ol;
  };
  const DOW = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
  const iso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  R.agenda = (p) => {
    const events = (p.events || []).slice().sort((a, x) => (a.start < x.start ? -1 : 1));
    const base = new Date((p.date || (events[0] && events[0].start.slice(0, 10)) || iso(new Date())) + 'T00:00');
    const mode = p.mode || 'week';
    const ev = (e) => el('div', { class: 'vs-ev tone-' + (TONE_CLASS[e.tone] || 'none'), title: e.title }, e.start.length > 10 && !e.allDay ? el('b', null, e.start.slice(11, 16)) : null, el('span', null, e.title));
    const on = (d) => events.filter((e) => e.start.slice(0, 10) === iso(d) || (e.end && e.start.slice(0, 10) < iso(d) && e.end.slice(0, 10) >= iso(d)));
    const today = iso(new Date());
    if (mode === 'day') {
      const list = on(base);
      return el('div', { class: 'vs-agenda day' }, el('div', { class: 'vs-agenda-h' }, base.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })), list.length ? list.map((e) => el('div', { class: 'vs-ev-row' }, el('span', { class: 'vs-ev-time' }, e.allDay || e.start.length <= 10 ? 'Todo el día' : e.start.slice(11, 16) + (e.end && e.end.length > 10 ? '–' + e.end.slice(11, 16) : '')), ev(e))) : el('div', { class: 'vs-sub' }, 'Nada este día'));
    }
    if (mode === 'month') {
      const first = new Date(base.getFullYear(), base.getMonth(), 1);
      const start = new Date(first); start.setDate(1 - ((first.getDay() + 6) % 7));
      const cells = [];
      for (let i = 0; i < 42; i++) {
        const d = new Date(start); d.setDate(start.getDate() + i);
        if (i >= 35 && d.getMonth() !== base.getMonth()) break;
        const es = on(d);
        cells.push(el('div', { class: 'vs-mcell' + (d.getMonth() !== base.getMonth() ? ' out' : '') + (iso(d) === today ? ' today' : '') }, el('span', { class: 'vs-mday' }, String(d.getDate())), es.slice(0, 2).map(ev), es.length > 2 ? el('span', { class: 'vs-more' }, '+' + (es.length - 2)) : null));
      }
      return el('div', { class: 'vs-agenda month' }, el('div', { class: 'vs-agenda-h' }, base.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' })), el('div', { class: 'vs-mgrid' }, DOW.map((d) => el('div', { class: 'vs-dow' }, d)), cells));
    }
    const mon = new Date(base); mon.setDate(base.getDate() - ((base.getDay() + 6) % 7));
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(mon); d.setDate(mon.getDate() + i); return d; });
    return el('div', { class: 'vs-agenda week' }, el('div', { class: 'vs-wgrid' }, days.map((d) => el('div', { class: 'vs-wcol' + (iso(d) === today ? ' today' : '') + (d.getDay() % 6 === 0 ? ' weekend' : '') },
      el('div', { class: 'vs-wh' }, el('span', null, d.toLocaleDateString('es-ES', { weekday: 'short' })), el('b', null, String(d.getDate()))), on(d).map(ev)))));
  };
  R.kanban = (p) => el('div', { class: 'vs-kanban', role: 'list' }, (p.columns || []).map((c) => el('div', { class: 'vs-kcol', role: 'listitem' },
    el('div', { class: 'vs-kcol-h' }, c.tone && c.tone !== 'neutral' ? el('span', { class: 'vs-dot ' + TONE_CLASS[c.tone] }) : null, el('b', { class: 'grow' }, c.title), el('span', { class: 'vs-count' }, String((c.cards || []).length))),
    (c.cards || []).map((k) => el('div', { class: 'vs-kcard' + (k.tone ? ' tone-' + TONE_CLASS[k.tone] : '') }, el('div', null, k.title), k.sub ? el('div', { class: 'vs-sub' }, k.sub) : null, k.tags && k.tags.length ? el('div', { class: 'vs-tags' }, k.tags.map((t) => el('span', { class: 'vs-tag' }, t))) : null)))));
  function treeNodes(items) {
    return el('ul', { class: 'vs-tree', role: 'group' }, items.map((it) => {
      const label = el('span', { class: 'vs-tree-l' }, icon(it.icon || (it.children ? 'folder' : 'file'), 14), el('span', null, it.label), it.meta ? el('span', { class: 'vs-li-m' }, it.meta) : null, it.tone && it.tone !== 'neutral' ? el('span', { class: 'vs-dot ' + TONE_CLASS[it.tone], 'aria-label': it.tone }) : null);
      if (!it.children) return el('li', { role: 'treeitem' }, label);
      return el('li', { role: 'treeitem' }, el('details', { open: true }, el('summary', null, icon('chev', 12, 'vs-tree-c'), label), treeNodes(it.children)));
    }));
  }
  R.tree = (p) => { const t = treeNodes(p.items || []); t.setAttribute('role', 'tree'); return el('div', { class: 'vs-treebox' }, p.title ? el('b', null, p.title) : null, t); };

  /* ---------- tarjetas ---------- */
  const initials = (n) => String(n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  const HUES = [24, 200, 152, 280, 340, 48, 112, 228];
  const hue = (s) => { let x = 0; for (const c of String(s || 'x')) x = (x * 31 + c.charCodeAt(0)) >>> 0; return HUES[x % HUES.length]; };
  const avatar = (name, cls) => el('span', { class: 'vs-avatar ' + (cls || ''), title: name, style: 'background:hsl(' + hue(name) + ' 45% 34%)' }, initials(name));
  const PERSON = { available: ['Disponible', 'ok'], busy: ['Ocupado', 'warn'], away: ['Fuera', ''], off: ['Desconectado', ''] };
  R.person = (p) => el('div', { class: 'vs-card vs-person' },
    el('div', { class: 'vs-row' }, avatar(p.name, 'lg'), el('div', { class: 'grow' }, el('b', null, p.name), p.role ? el('div', { class: 'vs-sub' }, p.role) : null), p.status ? pill(PERSON[p.status][0], PERSON[p.status][1]) : null),
    p.note ? el('div', { class: 'vs-card-note' }, p.note) : null,
    p.meta && p.meta.length ? el('dl', { class: 'vs-kv compact' }, p.meta.map((m) => el('div', { class: 'vs-kv-r' }, el('dt', null, m.label), el('dd', null, m.value == null ? '—' : String(m.value))))) : null,
    p.tags && p.tags.length ? el('div', { class: 'vs-tags' }, p.tags.map((t) => el('span', { class: 'vs-tag' }, t))) : null);
  const PRIO = { low: ['Baja', ''], medium: ['Media', 'info'], high: ['Alta', 'warn'], urgent: ['Urgente', 'bad'] };
  R.ticket = (p, b, rc) => {
    const linkOk = p.link && V.util.cleanUrl(p.link, rc.ctx);
    const card = el('div', { class: 'vs-card vs-ticket' + (p.tone ? ' tone-' + TONE_CLASS[p.tone] : '') },
      el('div', { class: 'vs-row' }, icon('ticket', 15, 'vs-muted'), p.ref ? el('span', { class: 'vs-ref mono' }, '#' + p.ref) : null, el('span', { class: 'grow' }), p.priority ? pill(PRIO[p.priority][0], PRIO[p.priority][1]) : null, p.status ? pill(p.status, STATUS_TONE(p.status)) : null),
      el('div', { class: 'vs-card-t' }, p.title),
      el('div', { class: 'vs-card-m' }, p.client ? el('span', null, icon('building', 12), p.client) : null, p.assignee ? el('span', null, icon('person', 12), p.assignee) : null, p.due ? el('span', null, icon('calendar', 12), fmtDate(p.due)) : null, p.sla ? el('span', { class: 'sla' }, icon('clock', 12), p.sla) : null));
    if (linkOk) { card.classList.add('click'); card.setAttribute('tabindex', '0'); card.addEventListener('click', () => { if (linkOk.charAt(0) === '#') location.hash = linkOk; else { const tm = TM(); if (tm) tm.inv('open_url', { url: linkOk }); } }); }
    return card;
  };
  const progressBar = (v, tone) => el('div', { class: 'vs-bar thin' + (tone ? ' tone-' + tone : ''), role: 'progressbar', 'aria-valuenow': String(v), 'aria-valuemin': '0', 'aria-valuemax': '100' }, el('i', { style: 'width:' + Math.max(0, Math.min(100, v)) + '%' }));
  R.project = (p) => el('div', { class: 'vs-card vs-project' },
    el('div', { class: 'vs-row' }, icon('board', 15, 'vs-muted'), el('b', { class: 'grow' }, p.name), p.status ? pill(p.status, STATUS_TONE(p.status)) : null),
    p.client ? el('div', { class: 'vs-sub' }, p.client) : null,
    p.progress != null ? el('div', { class: 'vs-row' }, el('div', { class: 'grow' }, progressBar(p.progress, p.tone ? TONE_CLASS[p.tone] : '')), el('b', { class: 'vs-num' }, fmtNum(p.progress) + ' %')) : null,
    el('div', { class: 'vs-card-m' }, p.open != null ? el('span', null, p.open + ' abiertas') : null, p.done != null ? el('span', null, p.done + ' hechas') : null, p.owner ? el('span', null, icon('person', 12), p.owner) : null, p.due ? el('span', null, icon('calendar', 12), fmtDate(p.due)) : null));
  const RISK = { low: ['Riesgo bajo', 'ok'], medium: ['Riesgo medio', 'warn'], high: ['Riesgo alto', 'bad'] };
  R.horizon = (p) => el('div', { class: 'vs-card vs-horizon' },
    el('div', { class: 'vs-row' }, icon('horizon', 15, 'vs-muted'), el('b', { class: 'grow' }, p.title), p.risk ? pill(RISK[p.risk][0], RISK[p.risk][1]) : null),
    el('div', { class: 'vs-card-m' }, p.stage ? el('span', { class: 'vs-tag' }, p.stage) : null, p.client ? el('span', null, icon('building', 12), p.client) : null, p.owner ? el('span', null, icon('person', 12), p.owner) : null, p.due ? el('span', null, icon('calendar', 12), fmtDate(p.due)) : null),
    p.progress != null ? el('div', { class: 'vs-row' }, el('div', { class: 'grow' }, progressBar(p.progress)), el('b', { class: 'vs-num' }, fmtNum(p.progress) + ' %')) : null);
  const HEALTH = { ok: ['Bien', 'ok'], warn: ['Atención', 'warn'], bad: ['Mal', 'bad'] };
  R.client = (p) => el('div', { class: 'vs-card vs-client' },
    el('div', { class: 'vs-row' }, el('span', { class: 'vs-avatar sq', style: 'background:hsl(' + hue(p.name) + ' 35% 30%)' }, initials(p.name)), el('div', { class: 'grow' }, el('b', null, p.name), p.sector ? el('div', { class: 'vs-sub' }, p.sector) : null), p.health ? pill(HEALTH[p.health][0], HEALTH[p.health][1]) : null),
    el('div', { class: 'vs-card-m' }, p.contact ? el('span', null, icon('person', 12), p.contact) : null, p.tickets != null ? el('span', null, icon('ticket', 12), p.tickets + ' tickets') : null),
    p.note ? el('div', { class: 'vs-card-note' }, p.note) : null,
    p.tags && p.tags.length ? el('div', { class: 'vs-tags' }, p.tags.map((t) => el('span', { class: 'vs-tag' }, t))) : null);
  R.avatars = (p) => {
    const max = p.max || 5, people = p.people || [];
    return el('div', { class: 'vs-avatars' }, p.label ? el('span', { class: 'vs-sub' }, p.label) : null,
      el('div', { class: 'vs-avatars-r', role: 'list', 'aria-label': people.map((x) => x.name).join(', ') }, people.slice(0, max).map((x) => avatar(x.name)), people.length > max ? el('span', { class: 'vs-avatar more', title: people.slice(max).map((x) => x.name).join(', ') }, '+' + (people.length - max)) : null));
  };
  R.tags = (p) => el('div', { class: 'vs-tags' }, (p.items || []).map((t) => el('span', { class: 'vs-tag' + (t.color ? ' colored' : ''), style: t.color ? '--vs-tag:' + colorOf(0, t.color) : null }, t.color ? el('i', { 'aria-hidden': 'true' }) : null, t.text)));
  R.status = (p) => el('div', { class: 'vs-status ' + (TONE_CLASS[p.tone] || '') }, el('span', { class: 'vs-status-i' }, icon(TONE_ICON[p.tone || 'neutral'], 14)), el('div', null, el('b', null, p.label), p.sub ? el('div', { class: 'vs-sub' }, p.sub) : null));

  /** Diferencias por líneas (subsecuencia común más larga). Pura: la prueban los tests. */
  function lineDiff(a, b) {
    const A = String(a || '').split('\n'), B = String(b || '').split('\n');
    const n = A.length, m = B.length;
    if (n * m > 40000) return [...A.map((t) => ({ op: '-', t })), ...B.map((t) => ({ op: '+', t }))];
    const L = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const out = [];
    let i = 0, j = 0;
    while (i < n && j < m) { if (A[i] === B[j]) { out.push({ op: ' ', t: A[i] }); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: '-', t: A[i++] }); else out.push({ op: '+', t: B[j++] }); }
    while (i < n) out.push({ op: '-', t: A[i++] });
    while (j < m) out.push({ op: '+', t: B[j++] });
    return out;
  }
  R.diff = (p) => {
    const lines = lineDiff(p.before, p.after);
    const add = lines.filter((l) => l.op === '+').length, del = lines.filter((l) => l.op === '-').length;
    return el('div', { class: 'vs-diff' }, el('div', { class: 'vs-diff-h' }, el('b', { class: 'grow' }, p.title || 'Antes y después'), el('span', { class: 'vs-pill ok' }, '+' + add + ' añadidas'), el('span', { class: 'vs-pill bad' }, '−' + del + ' quitadas')),
      el('pre', { class: 'vs-diff-b', tabindex: '0' }, lines.map((l) => el('div', { class: 'vs-diff-l ' + (l.op === '+' ? 'add' : l.op === '-' ? 'del' : '') }, el('span', { class: 'vs-diff-op', 'aria-label': l.op === '+' ? 'añadida' : l.op === '-' ? 'quitada' : 'igual' }, l.op === ' ' ? ' ' : l.op === '+' ? '+' : '−'), el('span', null, l.t || ' ')))));
  };
  R.compare = (p) => {
    const cols = p.columns || [];
    const cell = (v) => (v === true ? el('span', { class: 'vs-yes' }, icon('check', 14), el('span', { class: 'vs-sr' }, 'Sí')) : v === false ? el('span', { class: 'vs-no' }, icon('minus', 14), el('span', { class: 'vs-sr' }, 'No')) : v == null ? '—' : typeof v === 'number' ? fmtNum(v) : String(v));
    return el('div', { class: 'vs-compare' }, p.title ? el('b', { class: 'vs-compare-t' }, p.title) : null, el('div', { class: 'vs-table-w', tabindex: '0', role: 'region', 'aria-label': p.title || 'Comparativa' }, el('table', { class: 'vs-table compare' },
      el('thead', null, el('tr', null, el('th', null, ''), cols.map((c, i) => el('th', { scope: 'col', class: i === p.highlight ? 'hl' : null }, c, i === p.highlight ? el('span', { class: 'vs-pill ok sm' }, 'Recomendada') : null)))),
      el('tbody', null, (p.rows || []).map((r) => el('tr', null, el('th', { scope: 'row' }, r.label), cols.map((_, i) => el('td', { class: i === p.highlight ? 'hl' : null }, cell((r.values || [])[i])))))))));
  };
  R.empty = (p) => el('div', { class: 'vs-empty' }, p.illustration ? illus(p.illustration, 'sm') : el('span', { class: 'vs-empty-g' }, icon(p.icon || 'inbox', 20)), el('b', null, p.title), p.text ? el('div', { class: 'vs-sub' }, p.text) : null);

  /* ================================================================ interacción */

  R.button = (p, b, rc) => {
    const a = (b.actions || [])[0];
    if (!a) return el('button', { type: 'button', class: 'vs-btn ' + (p.variant || 'secondary'), disabled: true }, p.icon ? icon(p.icon, 15) : null, p.label);
    return actionButton(a, rc, { label: p.label, icon: p.icon, variant: p.variant || 'secondary', size: p.size === 'sm' ? 'sm' : p.size === 'lg' ? 'lg' : '', full: p.full });
  };
  R.buttongroup = (p, b, rc) => el('div', { class: 'vs-btngroup al-' + (p.align || 'start'), role: 'group' }, (b.actions || []).map((a) => actionButton(a, rc, { size: p.size === 'sm' ? 'sm' : '', variant: a.variant || 'secondary' })));
  R.splitbutton = (p, b, rc) => {
    const acts = b.actions || [];
    if (!acts.length) return el('span');
    const main = actionButton(acts[0], rc, { label: p.label, icon: p.icon, variant: p.variant || 'secondary' });
    const more = el('button', { type: 'button', class: 'vs-btn ' + (p.variant || 'secondary') + ' vs-split-more', 'aria-label': 'Más opciones', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('down', 14));
    const menu = el('div', { class: 'vs-menu', role: 'menu', hidden: true }, acts.slice(1).map((a) => { const it = el('button', { type: 'button', role: 'menuitem', class: 'vs-menu-i' }, a.icon ? icon(a.icon, 14) : null, a.label || (V.ACTIONS[a.id] || {}).label); it.addEventListener('click', () => { menu.hidden = true; more.setAttribute('aria-expanded', 'false'); runAction(a, rc); }); return it; }));
    more.addEventListener('click', () => { menu.hidden = !menu.hidden; more.setAttribute('aria-expanded', String(!menu.hidden)); });
    return el('div', { class: 'vs-splitbtn' }, main, acts.length > 1 ? more : null, menu);
  };
  R.link = (p, b, rc) => {
    const u = V.util.cleanUrl(p.url, rc.ctx);
    if (!u) return el('span', null, p.label);
    const a = el('a', { class: 'vs-link', href: u.charAt(0) === '#' ? u : null, role: 'link', tabindex: '0' }, p.icon ? icon(p.icon, 14) : null, el('span', null, p.label), u.charAt(0) === '#' ? null : icon('out', 12));
    a.addEventListener('click', (e) => { e.preventDefault(); if (rc.demo && u.charAt(0) !== '#') { rc.toast('Es un ejemplo: abriría ' + u, { kind: 'ok' }); return; } if (u.charAt(0) === '#') location.hash = u; else { const tm = TM(); if (tm) tm.inv('open_url', { url: u }); } });
    return a;
  };
  const targetFilter = (rc, p, vals) => { if (!p.target) return; const t = rc.blocks.get(p.target); if (t && t.setFilter) t.setFilter(p.field || 'value', vals); };
  R.segmented = (p, b, rc) => {
    const opts = p.options || [];
    let cur = p.value != null ? p.value : (opts[0] || {}).value;
    const wrap = el('div', { class: 'vs-seg', role: 'radiogroup', 'aria-label': p.label || 'Opciones' });
    const btns = opts.map((o) => { const x = el('button', { type: 'button', role: 'radio', class: 'vs-seg-i' + (o.value === cur ? ' on' : ''), 'aria-checked': String(o.value === cur) }, o.label || o.value); x.addEventListener('click', () => { cur = o.value; btns.forEach((y, i) => { y.classList.toggle('on', opts[i].value === cur); y.setAttribute('aria-checked', String(opts[i].value === cur)); }); targetFilter(rc, p, [cur]); }); return x; });
    btns.forEach((x) => wrap.appendChild(x));
    if (p.field) rc.form.add(p.field, { get: () => cur });
    return el('div', { class: 'vs-ctl' }, p.label ? el('span', { class: 'vs-ctl-l' }, p.label) : null, wrap);
  };
  R.chips = (p, b, rc) => {
    const set = new Set(p.value || []);
    const wrap = el('div', { class: 'vs-chips', role: 'group', 'aria-label': p.label || 'Filtros' });
    const opts = p.options || [];
    const btns = opts.map((o) => { const x = el('button', { type: 'button', class: 'vs-chip' + (set.has(o.value) ? ' on' : ''), 'aria-pressed': String(set.has(o.value)) }, o.label || o.value); x.addEventListener('click', () => {
      if (p.multi) { if (set.has(o.value)) set.delete(o.value); else set.add(o.value); } else { const was = set.has(o.value); set.clear(); if (!was) set.add(o.value); }
      btns.forEach((y, i) => { y.classList.toggle('on', set.has(opts[i].value)); y.setAttribute('aria-pressed', String(set.has(opts[i].value))); });
      targetFilter(rc, p, [...set]);
    }); return x; });
    btns.forEach((x) => wrap.appendChild(x));
    return el('div', { class: 'vs-ctl' }, p.label ? el('span', { class: 'vs-ctl-l' }, p.label) : null, wrap);
  };
  R.search = (p, b, rc) => {
    const inp = el('input', { type: 'search', class: 'vs-input', placeholder: p.placeholder || 'Buscar…', 'aria-label': p.label || p.placeholder || 'Buscar' });
    inp.addEventListener('input', () => { const t = p.target && rc.blocks.get(p.target); if (t && t.setQuery) t.setQuery(inp.value); });
    return el('label', { class: 'vs-search' }, icon('search', 14), inp);
  };

  /* ---------- campos ---------- */
  const PATTERN = { email: [/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'Escribe un correo válido'], phone: [/^\+?[\d\s().-]{6,20}$/, 'Escribe un teléfono válido'], ref: [/^[A-Za-z0-9._#-]{1,40}$/, 'Solo letras, números y . _ # -'] };
  let fid = 0;
  function field(p, control, rc, get, check) {
    const id = 'vsf' + (++fid);
    const err = el('div', { class: 'vs-field-err', role: 'alert', hidden: true });
    if (control.setAttribute && !control.getAttribute('id')) control.setAttribute('id', id);
    const wrap = el('div', { class: 'vs-field' + (p.disabled ? ' disabled' : '') },
      el('label', { class: 'vs-field-l', for: id }, p.label, p.required ? el('span', { class: 'vs-req', 'aria-hidden': 'true' }, ' *') : null),
      control, p.hint ? el('div', { class: 'vs-sub' }, p.hint) : null, err);
    if (p.required && control.setAttribute) control.setAttribute('aria-required', 'true');
    const validate = () => {
      const v = get();
      let msg = '';
      if (p.required && (v == null || v === '' || v === false || (Array.isArray(v) && !v.length))) msg = 'Hace falta';
      else if (check) msg = check(v) || '';
      err.textContent = msg; err.hidden = !msg;
      if (control.setAttribute) control.setAttribute('aria-invalid', msg ? 'true' : 'false');
      return !msg;
    };
    if (p.name) rc.form.add(p.name, { get, validate });
    return wrap;
  }
  R['field.text'] = (p, b, rc) => {
    const c = el('input', { type: p.pattern === 'email' ? 'email' : p.pattern === 'phone' ? 'tel' : 'text', class: 'vs-input', placeholder: p.placeholder || null, maxlength: String(p.maxLength || 200), value: p.value || '', disabled: p.disabled, autocomplete: 'off' });
    return field(p, c, rc, () => c.value.trim(), (v) => (v && p.pattern && !PATTERN[p.pattern][0].test(v) ? PATTERN[p.pattern][1] : ''));
  };
  R['field.textarea'] = (p, b, rc) => {
    const c = el('textarea', { class: 'vs-input', rows: String(p.rows || 4), placeholder: p.placeholder || null, maxlength: String(p.maxLength || 2000), disabled: p.disabled });
    c.value = p.value || '';
    return field(p, c, rc, () => c.value.trim());
  };
  R['field.number'] = (p, b, rc) => {
    const c = el('input', { type: 'number', class: 'vs-input', min: p.min != null ? String(p.min) : null, max: p.max != null ? String(p.max) : null, step: p.step != null ? String(p.step) : null, value: p.value != null ? String(p.value) : '', disabled: p.disabled, inputmode: 'decimal' });
    const wrap = p.unit ? el('div', { class: 'vs-input-u' }, c, el('span', null, p.unit)) : c;
    const get = () => (c.value === '' ? null : Number(c.value));
    return field(p, wrap, rc, get, (v) => (v == null ? '' : !Number.isFinite(v) ? 'No es un número' : p.min != null && v < p.min ? 'Como mínimo ' + fmtNum(p.min) : p.max != null && v > p.max ? 'Como máximo ' + fmtNum(p.max) : ''));
  };
  R['field.select'] = (p, b, rc) => {
    const c = el('select', { class: 'vs-input', disabled: p.disabled });
    if (!p.value || p.placeholder) c.appendChild(el('option', { value: '' }, p.placeholder || 'Elige…'));
    for (const o of p.options || []) c.appendChild(el('option', { value: o.value }, o.label || o.value));
    c.value = p.value || '';
    return field(p, c, rc, () => c.value);
  };
  R['field.multiselect'] = (p, b, rc) => {
    const set = new Set(p.value || []);
    const box = el('div', { class: 'vs-multi', role: 'group' }, (p.options || []).map((o) => { const cb = el('input', { type: 'checkbox', checked: set.has(o.value), disabled: p.disabled }); cb.addEventListener('change', () => { if (cb.checked) set.add(o.value); else set.delete(o.value); }); return el('label', { class: 'vs-check' }, cb, el('span', null, o.label || o.value)); }));
    return field(p, box, rc, () => [...set]);
  };
  R['field.date'] = (p, b, rc) => {
    const c = el('input', { type: 'date', class: 'vs-input', value: p.value || '', min: p.min || null, max: p.max || null, disabled: p.disabled });
    return field(p, c, rc, () => c.value, (v) => (v && !V.util.cleanDate(v) ? 'Fecha no válida' : p.min && v && v < p.min ? 'Desde el ' + p.min : p.max && v && v > p.max ? 'Hasta el ' + p.max : ''));
  };
  R['field.time'] = (p, b, rc) => {
    const c = el('input', { type: 'time', class: 'vs-input', value: p.value || '', min: p.min || null, max: p.max || null, disabled: p.disabled });
    return field(p, c, rc, () => c.value, (v) => (v && !V.util.cleanTime(v) ? 'Hora no válida' : ''));
  };
  R['field.checkbox'] = (p, b, rc) => {
    const cb = el('input', { type: 'checkbox', checked: !!p.value, disabled: p.disabled });
    return field(p, el('label', { class: 'vs-check' }, cb, el('span', null, p.text || p.label)), rc, () => !!cb.checked);
  };
  R['field.radio'] = (p, b, rc) => {
    const name = 'vsr' + (++fid);
    let cur = p.value || '';
    const box = el('div', { class: 'vs-radios', role: 'radiogroup' }, (p.options || []).map((o) => { const r = el('input', { type: 'radio', name, value: o.value, checked: o.value === cur, disabled: p.disabled }); r.addEventListener('change', () => { if (r.checked) cur = o.value; }); return el('label', { class: 'vs-check' }, r, el('span', null, o.label || o.value)); }));
    return field(p, box, rc, () => cur);
  };
  R['field.switch'] = (p, b, rc) => {
    let on = !!p.value;
    const sw = el('button', { type: 'button', role: 'switch', class: 'vs-switch' + (on ? ' on' : ''), 'aria-checked': String(on), disabled: p.disabled });
    sw.addEventListener('click', () => { on = !on; sw.classList.toggle('on', on); sw.setAttribute('aria-checked', String(on)); });
    return field(p, sw, rc, () => on);
  };
  R['field.slider'] = (p, b, rc) => {
    const min = p.min != null ? p.min : 0, max = p.max != null ? p.max : 100;
    const c = el('input', { type: 'range', class: 'vs-range', min: String(min), max: String(max), step: String(p.step || 1), value: String(p.value != null ? p.value : min), disabled: p.disabled });
    const out = el('output', { class: 'vs-range-v' }, withUnit(Number(c.value), p.unit));
    c.addEventListener('input', () => { out.textContent = withUnit(Number(c.value), p.unit); });
    return field(p, el('div', { class: 'vs-range-w' }, c, out), rc, () => Number(c.value));
  };
  R.form = (p, b, rc) => {
    const sub = Object.create(rc);
    sub.form = makeForm(rc.form);
    const body = el('div', { class: 'vs-form-b' }, blocks(p.children, sub));
    const a = (b.actions || [])[0];
    const foot = el('div', { class: 'vs-form-f' });
    if (a) foot.appendChild(actionButton(a, sub, { label: p.submitLabel || a.label, variant: 'primary', run: async () => { if (!sub.form.validate()) { rc.toast('Revisa los campos marcados', { kind: 'bad' }); return; } await runAction(a, sub); } }));
    const f = el('form', { class: 'vs-form', novalidate: true }, p.title ? el('div', { class: 'vs-form-t' }, p.title) : null, body, foot);
    f.addEventListener('submit', (e) => e.preventDefault());
    return f;
  };
  R.stepper = (p, b, rc) => {
    const steps = p.steps || [];
    const sub = Object.create(rc);
    sub.form = makeForm(rc.form);
    let cur = 0;
    const forms = steps.map(() => null);
    const panes = steps.map((s, i) => { const prev = sub.form; const f = makeForm(prev); forms[i] = f; const sc = Object.create(sub); sc.form = f; return el('div', { class: 'vs-step-pane', hidden: i !== 0 }, blocks(s.children, sc)); });
    const dots = el('ol', { class: 'vs-stepper-h' }, steps.map((s, i) => el('li', { class: i === 0 ? 'on' : '' }, el('span', { class: 'vs-step-n' }, String(i + 1)), el('span', null, s.title))));
    const back = el('button', { type: 'button', class: 'vs-btn ghost' }, icon('back', 14), el('span', null, 'Atrás'));
    const next = el('button', { type: 'button', class: 'vs-btn primary' }, el('span', null, 'Siguiente'), icon('chev', 14));
    const show = () => {
      panes.forEach((pn, i) => { pn.hidden = i !== cur; });
      Array.from(dots.children).forEach((li, i) => { li.className = i < cur ? 'done' : i === cur ? 'on' : ''; });
      back.disabled = cur === 0;
      next.firstChild.textContent = cur === steps.length - 1 ? (p.finishLabel || 'Terminar') : 'Siguiente';
    };
    back.addEventListener('click', () => { if (cur > 0) { cur--; show(); } });
    next.addEventListener('click', async () => {
      if (!forms[cur].validate()) { rc.toast('Revisa los campos marcados', { kind: 'bad' }); return; }
      if (cur < steps.length - 1) { cur++; show(); return; }
      const a = (b.actions || [])[0];
      if (a) await runAction(a, sub);
    });
    show();
    return el('div', { class: 'vs-stepper' }, dots, panes, el('div', { class: 'vs-form-f' }, back, next));
  };
  R.confirm = (p, b, rc) => {
    const a = (b.actions || [])[0];
    const btn = el('button', { type: 'button', class: 'vs-btn ' + (p.tone === 'danger' ? 'danger' : 'secondary') }, p.icon ? icon(p.icon, 15) : null, el('span', null, p.label));
    btn.addEventListener('click', async () => {
      const def = a && V.ACTIONS[a.id];
      // si la acción escribe, manda su propia confirmación (la del registro, no la que haya escrito la IA)
      if (!def || !def.writes) { const ok = await rc.confirm(p.text, { title: p.title || p.label, ok: p.label, danger: p.tone === 'danger' }); if (!ok || !a) return; }
      await runAction(a, rc);
    });
    return btn;
  };
  R.toast = (p, b, rc) => {
    if (p.trigger === 'mount' && !rc.demo) { setTimeout(() => rc.toast(p.text, { kind: p.tone === 'bad' ? 'bad' : p.tone === 'ok' ? 'ok' : '' }), 50); return el('span', { class: 'vs-sr', role: 'status' }, p.text); }
    const btn = el('button', { type: 'button', class: 'vs-btn ghost' }, icon('bell', 14), el('span', null, p.label || 'Enseñar el aviso'));
    btn.addEventListener('click', () => rc.toast(p.text, { kind: p.tone === 'bad' ? 'bad' : p.tone === 'ok' ? 'ok' : '' }));
    return btn;
  };
  R.help = (p) => {
    const id = 'vsh' + (++fid);
    const btn = el('button', { type: 'button', class: 'vs-help', 'aria-describedby': id, 'aria-label': p.label || 'Ayuda' }, icon('help', 14), p.label ? el('span', null, p.label) : null);
    const bubble = el('span', { class: 'vs-help-b', role: 'tooltip', id }, p.text);
    return el('span', { class: 'vs-help-w' }, btn, bubble);
  };
  R.icon = (p) => el('span', { class: 'vs-iconbox ' + (p.size || 'md') + (p.tone ? ' tone-' + TONE_CLASS[p.tone] : '') }, icon(p.name, p.size === 'lg' ? 28 : p.size === 'sm' ? 14 : 20), p.label ? el('span', null, p.label) : null);
  R.illustration = (p) => el('div', { class: 'vs-illusbox' }, illus(p.name, p.size || 'md'), p.title ? el('b', null, p.title) : null, p.text ? el('div', { class: 'vs-sub' }, p.text) : null);

  /* ================================================================ la vista entera */

  /**
   * Dibuja una vista. Si spec no está validada, la valida antes (con opts.ctx). Devuelve siempre un elemento: con
   * avisos de lo que se ha quitado si opts.showIssues.
   */
  function renderVista(spec, opts) {
    opts = opts || {};
    let s = spec, issues = [];
    if (!opts.trusted) { const r = V.validateVista(spec, opts.ctx || {}); s = r.spec; issues = r.issues; }
    const root = el('div', { class: 'vs-root lay-' + ((s && s.layout) || 'page') });
    if (!s) { root.appendChild(el('div', { class: 'vs-state error', role: 'alert' }, icon('x', 16), el('span', null, 'Esta vista no se puede enseñar' + (issues.length ? ': ' + issues[0] : '')))); return root; }
    const rc = makeRc(s, opts);
    rc.root = root;
    if (s.title && opts.showTitle !== false) root.appendChild(el('div', { class: 'vs-title' }, el('h2', null, s.title), s.intent && opts.showIntent ? el('div', { class: 'vs-sub' }, s.intent) : null));
    for (const b of s.blocks) root.appendChild(block(b, rc));
    if (opts.showIssues && issues.length) root.appendChild(el('details', { class: 'vs-issues' }, el('summary', null, issues.length + (issues.length === 1 ? ' cosa quitada al validar' : ' cosas quitadas al validar')), el('ul', null, issues.map((i) => el('li', null, i)))));
    root._vs = { spec: s, issues, rc };
    return root;
  }

  V.renderVista = renderVista;
  V.render = { block, runAction, resolveArgs, lineDiff, R, makeRc };
})(typeof TeamitVista !== 'undefined' ? TeamitVista : (window.TeamitVista = window.TeamitVista || {}));
