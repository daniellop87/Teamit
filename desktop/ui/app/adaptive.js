// Vistas adaptativas en pantalla: «Lo importante ahora» (Hoy) y el resumen de arriba de la Bandeja. El servidor decide qué
// enseñar (GET /api/vistas/adaptive/:slot; ver src/vista_adaptive.js): aquí solo se dibuja la vista ya validada, con su
// cabecera (de dónde sale y «Recomponer», con el cupo a la vista).
//
//   TM.adaptive.box(slot, { onResult(r) })  → el bloque; box.refresh() lo vuelve a pedir (el servidor decide si recompone)
//
// También registra las acciones «client» de otras pantallas que pueden salir en una vista (vista/actions.js): la carga
// del equipo, «Te esperan en Gestión» y los avisos en lote. Ninguna escribe sola: «Hacer esto» abre la confirmación de
// «Te esperan» (con el código del servidor) y lo que escribe en lote pasa por la confirmación de la vista.
(function (V) {
  if (typeof TM === 'undefined' || !V || !V.registerClient) return;
  const { h, api, icon } = TM;

  /* ---------- acciones «client» ---------- */
  V.registerClient('team_open', () => { TM.go('personas'); });
  V.registerClient('team_person', (args) => { if (TM.teamLoad) TM.teamLoad.open(args.id, args.kind || 'tickets'); else TM.go('personas', args.id); });
  V.registerClient('team_refresh', () => { if (TM.teamLoad) TM.teamLoad.refresh(() => TM.emit('change')); });
  V.registerClient('pendientes_open', (args) => { TM.go('te-esperan', args.id || null); });
  V.registerClient('pendientes_ask', async (args) => {
    const r = await api('pendientes/items/' + encodeURIComponent(args.id) + '/ask', { method: 'POST', body: {} });
    TM.go('conversacion', r.conversation_id);
  });
  // Nunca se hace desde aquí: se abre la confirmación de «Te esperan» (el cambio exacto y el código del servidor).
  V.registerClient('pendientes_do', async (args) => {
    if (!TM.pendientes || !TM.pendientes.confirmDo) { TM.go('te-esperan', args.id); return true; }
    await TM.pendientes.confirmDo(args.id);
    for (const k of Object.keys(last)) delete last[k]; // si se hizo, lo de arriba ya no vale
    return true;
  });
  V.registerClient('avisos_show', async (args) => {
    const ids = (args.ids || []).slice(0, 50);
    if (ids.length === 1) { TM.go('bandeja', ids[0]); return true; }
    TM.drawer({
      title: args.title || 'Avisos', sub: ids.length + ' avisos', width: 'min(560px, 94vw)',
      render: async (body) => {
        body.append(TM.ui.loading('Cargando…'));
        const items = (await Promise.all(ids.map((id) => api('watch/items/' + encodeURIComponent(id)).catch(() => null)))).filter((x) => x && x.status === 'new');
        body.replaceChildren(items.length ? h('div', { class: 'list' }, items.map((i) => h('div', { class: 'li click', onclick: () => { TM.closeDrawer(true); TM.go('bandeja', i.id); } },
          icon(i.severity === 'urgent' ? 'alert' : 'bell', 14), h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, i.title), h('div', { class: 'muted small ellipsis' }, i.watch_name || '')),
          h('span', { class: 'muted small' }, TM.ago(i.created_at))))) : TM.ui.empty('Ya no queda ninguno', 'Estos avisos ya están decididos.', { icon: 'check' }));
      },
    });
    return true;
  });

  /* ---------- el bloque ---------- */
  const TITLE = { hoy: 'Lo importante ahora', bandeja: 'Por dónde empezar' };
  const FRESH_MS = 20000;
  const last = {}; // slot → { r, at }: lo último, para dibujar sin esperar cuando la pantalla se rehace (Hoy, cada minuto)
  const money = (n) => (Number(n) || 0).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 3 }) + ' $';

  // Tras una acción que escribe (posponer en lote, aceptar…), las pantallas se vuelven a pedir, y esta también (sin lo
  // guardado). Pedir los datos de una pieza (POST vistas/data) no escribe nada: no cuenta, o la pantalla no pararía.
  const READS = /^vistas\/(data|validate)$/;
  const vapi = (path, o) => api(path, o).then((r) => {
    if (o && o.method && o.method !== 'GET' && !READS.test(path)) { for (const k of Object.keys(last)) delete last[k]; setTimeout(() => TM.emit('change'), 50); }
    return r;
  });

  function sourceText(r) {
    if (r.source === 'modelo') return 'Compuesto con IA ' + TM.ago(r.composed_at);
    if (r.source === 'cache') return 'Compuesto con IA (guardado) ' + TM.ago(r.composed_at);
    return 'Vista sencilla, sin IA';
  }

  function box(slot, o = {}) {
    const wrap = h('section', { class: 'ad-box ad-' + slot, 'aria-label': TITLE[slot] || 'Vista' });
    let busy = false;
    function paint(r) {
      if (!r || !r.spec) { wrap.replaceChildren(); wrap.hidden = true; if (o.onResult) o.onResult(r || null); return; }
      wrap.hidden = false;
      const u = r.usage || {};
      const capText = (u.used || 0) + ' de ' + (u.per_day || 30) + ' hoy · tope ' + money(u.max_usd) + ' cada una';
      const recompose = h('button', { class: 'ad-link', type: 'button', disabled: busy || (u.used >= u.per_day),
        title: u.used >= u.per_day ? 'Ya has usado las ' + u.per_day + ' de hoy: se enseña la vista sencilla' : 'Vuelve a componer esta vista con IA ahora (' + capText + ')',
        onclick: () => load(true) }, icon('refresh', 12), busy ? 'Recomponiendo…' : 'Recomponer');
      const head = h('div', { class: 'ad-h' },
        h('span', { class: 'ad-t' }, icon('spark', 14), TITLE[slot] || 'Vista'),
        h('span', { class: 'ad-src', title: r.why || '' }, sourceText(r)),
        h('span', { class: 'grow' }),
        h('span', { class: 'ad-cap', title: 'Composiciones con IA de hoy y tope de gasto de cada una' }, capText),
        recompose);
      const view = TM.vista.render(r.spec, { showTitle: false, api: vapi });
      wrap.replaceChildren(head, h('div', { class: 'ad-body' }, view));
      if (o.onResult) o.onResult(r);
    }
    async function load(force) {
      if (busy) return;
      const prev = last[slot];
      if (!force && prev && Date.now() - prev.at < FRESH_MS) { paint(prev.r); return; }
      busy = !!force;
      if (force && last[slot]) paint(last[slot].r);
      try {
        const r = await api('vistas/adaptive/' + slot + (force ? '/recompose' : ''), force ? { method: 'POST', body: {} } : undefined);
        last[slot] = { r, at: Date.now() };
        busy = false;
        if (force && r.source === 'reserva' && r.why) TM.toast(r.why);
        paint(r);
      } catch (e) {
        busy = false;
        if (last[slot]) paint(last[slot].r);
        else { wrap.hidden = false; wrap.replaceChildren(h('div', { class: 'ad-h' }, h('span', { class: 'ad-t' }, icon('spark', 14), TITLE[slot] || 'Vista'), h('span', { class: 'ad-src' }, 'No se ha podido preparar: ' + e.message))); }
      }
    }
    if (last[slot]) paint(last[slot].r);
    else { wrap.hidden = slot === 'bandeja'; if (slot === 'hoy') wrap.replaceChildren(h('div', { class: 'ad-h' }, h('span', { class: 'ad-t' }, icon('spark', 14), TITLE[slot]), h('span', { class: 'ad-src' }, 'Mirando qué importa ahora…'))); }
    load(false);
    wrap.refresh = () => load(false);
    return wrap;
  }
  /** Lo último que se supo de una pantalla (para decidir, sin esperar, cómo dibujar lo de debajo). */
  const lastOf = (slot) => (last[slot] ? last[slot].r : null);

  TM.adaptive = { box, last: lastOf };
})(typeof TeamitVista !== 'undefined' ? TeamitVista : window.TeamitVista);
