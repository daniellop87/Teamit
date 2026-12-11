// «Mis artefactos»: lo que cada persona guarda de las vistas (documentos, informes, listas, resúmenes y comparativas).
// Solo los suyos. Abrir, renombrar, duplicar, fijar, copiar (texto o Markdown), imprimir o guardar como PDF y borrar.
TM.view('artefactos', {
  title: 'Mis artefactos', icon: 'design', group: 'Trabajo', order: 9,
  async render(root, param) {
    const { h, ui, api } = TM;
    const V = window.TeamitVista;
    const VT = TM.vista;
    if (!V || !VT) { root.replaceChildren(ui.empty('No disponible', 'Falta el catálogo de vistas.')); return; }
    const KINDS = V.ARTIFACT_KINDS || {};
    const kindLabel = (k) => (KINDS[k] || {}).label || k;

    async function rename(a) {
      const t = await TM.ask('Título', { title: 'Cambiar el título', value: a.title, ok: 'Guardar' });
      if (t == null || !String(t).trim()) return null;
      const r = await api('vistas/artifacts/' + encodeURIComponent(a.id), { method: 'PATCH', body: { title: String(t).trim() } });
      TM.toast('Título cambiado', { kind: 'ok' });
      return r;
    }
    async function duplicate(a) {
      const r = await api('vistas/artifacts/' + encodeURIComponent(a.id) + '/duplicate', { method: 'POST' });
      TM.toast('Duplicado', { kind: 'ok' });
      return r;
    }
    async function pin(a) {
      const r = await api('vistas/artifacts/' + encodeURIComponent(a.id), { method: 'PATCH', body: { pinned: !a.pinned } });
      TM.toast(r.pinned ? 'Fijado arriba' : 'Ya no está fijado', { kind: 'ok' });
      return r;
    }
    async function remove(a) {
      if (!(await TM.confirm('Se borra «' + a.title + '» de Mis artefactos. No se puede deshacer.', { title: '¿Borrar el artefacto?', ok: 'Borrar', danger: true }))) return false;
      await api('vistas/artifacts/' + encodeURIComponent(a.id), { method: 'DELETE' });
      TM.toast('Borrado', { kind: 'ok' });
      return true;
    }
    const menu = (a, after) => (e) => {
      e.stopPropagation();
      ui.menu(e.currentTarget, [
        { label: 'Cambiar el título', run: () => rename(a).then((r) => r && after()).catch((x) => TM.toast(x.message, { kind: 'bad' })) },
        { label: 'Duplicar', run: () => duplicate(a).then(after).catch((x) => TM.toast(x.message, { kind: 'bad' })) },
        { label: a.pinned ? 'Quitar de arriba' : 'Fijar arriba', run: () => pin(a).then(after).catch((x) => TM.toast(x.message, { kind: 'bad' })) },
        '-',
        { label: 'Borrar', danger: true, run: () => remove(a).then((ok) => ok && (param ? TM.go('artefactos') : after())).catch((x) => TM.toast(x.message, { kind: 'bad' })) },
      ]);
    };

    /* ---------- uno abierto ---------- */
    if (param) {
      root.replaceChildren(ui.loading());
      let a;
      try { a = await api('vistas/artifacts/' + encodeURIComponent(param)); } catch (e) {
        root.replaceChildren(ui.head('Mis artefactos'), ui.card({ body: ui.empty('No se encuentra', 'Este artefacto no existe o no es tuyo.', { action: ui.btn('Volver a Mis artefactos', { onclick: () => TM.go('artefactos') }) }) }));
        return;
      }
      const reload = () => TM.go('artefactos', a.id);
      const view = a.spec ? VT.render(a.spec, { showTitle: false }) : ui.empty('No se puede enseñar', 'La vista guardada ya no pasa la validación.');
      const tools = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
        VT.btn('Volver', 'back', () => TM.go('artefactos'), { ghost: true, small: true }),
        a.spec ? VT.btn('Copiar', 'copy', VT.copyMenu(a.spec), { ghost: true, small: true }) : null,
        a.spec ? VT.btn('Imprimir o PDF', 'printer', () => VT.print(view), { ghost: true, small: true }) : null,
        VT.iconBtn('more', 'Más acciones', menu(a, reload)));
      root.replaceChildren(
        ui.head(a.title, kindLabel(a.kind) + ' · guardado ' + TM.ago(a.created_at) + (a.updated_at !== a.created_at ? ' · cambiado ' + TM.ago(a.updated_at) : ''), tools),
        h('div', { class: 'vs-artifact' }, view));
      return;
    }

    /* ---------- la lista ---------- */
    const st = { kind: '', q: '' };
    let list = [];
    const box = h('div', { class: 'vs-art-grid' });
    const count = h('div', { class: 'muted small' });
    async function load() {
      try { list = (await api('vistas/artifacts')).artifacts || []; } catch (e) { box.replaceChildren(ui.card({ body: ui.empty('No se ha podido cargar', e.message) })); return; }
      draw();
    }
    function draw() {
      const q = st.q.trim().toLowerCase();
      const shown = list.filter((a) => (!st.kind || a.kind === st.kind) && (!q || a.title.toLowerCase().includes(q)));
      count.textContent = shown.length ? shown.length + (shown.length === 1 ? ' artefacto' : ' artefactos') : '';
      if (!list.length) {
        box.replaceChildren(ui.card({ body: h('div', { class: 'vs-art-empty' }, V.dom.illus('vacio-datos', 'md'), h('b', null, 'Aún no has guardado nada'),
          h('div', { class: 'muted' }, 'Cuando el IT Manager te dibuje algo en el chat (una tabla, un gráfico, un plan…), pulsa «Guardar en Mis artefactos» y aparecerá aquí.')) }));
        return;
      }
      if (!shown.length) { box.replaceChildren(ui.card({ body: ui.empty('Sin resultados', 'Prueba con otras palabras o quita el filtro.', { icon: 'search' }) })); return; }
      box.replaceChildren(...shown.map((a) => h('div', { class: 'card hover click vs-art-card' + (a.pinned ? ' pinned' : ''), onclick: () => TM.go('artefactos', a.id) },
        h('div', { class: 'vs-art-top' }, VT.icon((KINDS[a.kind] || {}).icon || 'file', 18), ui.badge(kindLabel(a.kind)), a.pinned ? h('span', { class: 'vs-art-pin', title: 'Fijado arriba' }, VT.icon('pin', 13)) : null,
          h('span', { class: 'grow' }), h('span', { onclick: (e) => e.stopPropagation() }, VT.iconBtn('more', 'Más acciones', menu(a, load)))),
        h('div', { class: 'vs-art-title' }, a.title),
        h('div', { class: 'muted small' }, 'Cambiado ' + TM.ago(a.updated_at) + (a.types && a.types.length ? ' · ' + a.types.join(', ') : '')))));
    }
    const kinds = [{ id: '', label: 'Todos' }, ...Object.entries(KINDS).map(([id, k]) => ({ id, label: k.label }))];
    root.replaceChildren(
      ui.head('Mis artefactos', 'Lo que guardas de las vistas del IT Manager: solo lo ves tú.'),
      h('div', { class: 'row wrap', style: 'gap:10px;margin-bottom:12px' },
        ui.chips(kinds, '', (k) => { st.kind = k; draw(); }),
        h('span', { class: 'grow' }),
        ui.input({ placeholder: 'Buscar por título…', oninput: (e) => { st.q = e.target.value; draw(); } }), count),
      box);
    box.replaceChildren(ui.loading());
    load();
  },
});
