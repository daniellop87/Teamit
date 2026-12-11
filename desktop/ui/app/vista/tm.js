// Las vistas dentro de la aplicación (TM.vista): el contexto de validación de quien mira (pedido una vez al servidor),
// dibujar, la caja de una vista en el chat (Copiar, Guardar en «Mis artefactos», Abrir en grande), copiar e imprimir.
//
//   TM.vista.render(spec, opts)        → elemento (valida otra vez con el contexto del servidor)
//   TM.vista.inline(spec, { title })   → caja para el chat
//   TM.vista.open(spec, { title, sub }) → la vista en grande (panel lateral ancho)
//   TM.vista.save(spec, { kind, title }) → Promise<artefacto> (pide el título: ese es el «sí»)
//   TM.vista.copy(spec, 'md'|'text'), TM.vista.print(el)
(function (V) {
  if (typeof TM === 'undefined') return;
  const { h, ui, api } = TM;
  // Iconos del catálogo de las vistas (más que los de la aplicación).
  const icon = (n, size) => V.dom.icon(n, size || 16);
  const iconBtn = (n, title, onclick) => h('button', { class: 'icon-btn', title, 'aria-label': title, type: 'button', onclick }, icon(n, 16));
  const btn = (label, n, onclick, o = {}) => { const b = ui.btn(label, { ...o, onclick }); b.prepend(icon(n, o.small ? 13 : 15)); return b; };
  let ctxP = null;
  let ctxNow = { hosts: [], isAdmin: false, providers: {} };

  /** El contexto de validación de quien mira (hosts permitidos, si es administradora y sus proveedores). */
  function loadCtx() {
    if (!ctxP) {
      ctxP = api('vistas/manifest').then((m) => { ctxNow = m.ctx || ctxNow; return m; }).catch((e) => { ctxP = null; throw e; });
    }
    return ctxP;
  }
  const ctx = () => ({ ...ctxNow, isAdmin: TM.isAdmin() && !!ctxNow.isAdmin });

  /** Dibuja ya con lo que se sabe y, cuando llega el contexto del servidor, otra vez si hacía falta (datos vivos). */
  function render(spec, opts = {}) {
    const wrap = h('div', { class: 'vs-host' });
    const draw = () => wrap.replaceChildren(V.renderVista(spec, { ...opts, ctx: opts.ctx || ctx() }));
    draw();
    if (!opts.ctx && !ctxP) loadCtx().then(draw).catch(() => {});
    else if (!opts.ctx) ctxP.then((m) => { if (m && hasData(spec)) draw(); }).catch(() => {});
    return wrap;
  }
  const hasData = (spec) => { let any = false; try { V.walk(spec && spec.blocks, (b) => { if (b.data) any = true; }); } catch { /* sin bloques */ } return any; };

  async function copy(spec, as = 'md') {
    const text = as === 'text' ? V.toText(spec) : V.toMarkdown(spec);
    try { await navigator.clipboard.writeText(text); TM.toast(as === 'text' ? 'Texto copiado' : 'Copiado como Markdown', { kind: 'ok' }); } catch { TM.toast('No se ha podido copiar', { kind: 'bad' }); }
  }
  function print(el) {
    const target = el && (el.classList.contains('vs-root') ? el : el.querySelector('.vs-root'));
    if (!target) return;
    target.classList.add('vs-print-target');
    document.body.classList.add('vs-printing');
    const done = () => { target.classList.remove('vs-print-target'); document.body.classList.remove('vs-printing'); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.print();
  }
  /** Guarda en «Mis artefactos». Pedir el título es la confirmación (se puede cancelar). */
  async function save(spec, o = {}) {
    const title = await TM.ask('Título', { title: 'Guardar en Mis artefactos', value: o.title || spec.title || 'Vista', ok: 'Guardar' });
    if (title == null) return null;
    const kinds = V.ARTIFACT_KINDS || {};
    const kind = o.kind && kinds[o.kind] ? o.kind : spec.intent ? 'report' : 'document';
    const r = await api('vistas/artifacts', { method: 'POST', body: { kind, title: String(title).trim() || 'Vista', spec } });
    TM.toast('Guardado en Mis artefactos', { kind: 'ok' });
    return r;
  }
  function copyMenu(spec) {
    return (e) => ui.menu(e.currentTarget, [
      { label: 'Copiar como Markdown', run: () => copy(spec, 'md') },
      { label: 'Copiar como texto', run: () => copy(spec, 'text') },
    ]);
  }

  /** La vista en grande, en el panel lateral ancho. */
  function open(spec, o = {}) {
    let view = null;
    const tools = h('div', { class: 'row', style: 'gap:6px' },
      btn('Copiar', 'copy', copyMenu(spec), { small: true, ghost: true }),
      btn('Imprimir o PDF', 'printer', () => print(view), { small: true, ghost: true }),
      o.saved ? null : btn('Guardar', 'bookmark', () => save(spec, o), { small: true }));
    TM.drawer({ title: o.title || spec.title || 'Vista', sub: o.sub, width: 'min(1100px, 92vw)', actions: tools, render(body) { view = render(spec, { showTitle: false }); body.append(view); } });
  }

  /** La caja de una vista en una respuesta del chat. */
  function inline(spec, o = {}) {
    if (!spec || !Array.isArray(spec.blocks)) return h('div');
    const view = render(spec, { showTitle: false });
    const top = h('div', { class: 'vs-inline-h' },
      h('span', { class: 'vs-inline-t' }, icon('chart-bar', 14), h('span', { class: 'ellipsis' }, o.title || spec.title || 'Vista')),
      h('span', { class: 'grow' }),
      iconBtn('copy', 'Copiar', copyMenu(spec)),
      iconBtn('bookmark', 'Guardar en Mis artefactos', () => save(spec, o).catch((e) => TM.toast(e.message, { kind: 'bad' }))),
      iconBtn('arrow-up-right', 'Abrir en grande', () => open(spec, o)));
    return h('div', { class: 'vs-inline' }, top, view);
  }

  TM.vista = { render, inline, open, save, copy, print, loadCtx, ctx, icon, iconBtn, btn, copyMenu };
})(typeof TeamitVista !== 'undefined' ? TeamitVista : (window.TeamitVista = window.TeamitVista || {}));
