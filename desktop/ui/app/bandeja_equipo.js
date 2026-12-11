// «Solo lo mío» en la Bandeja: lo del equipo en segundo plano («Del equipo», plegado y agrupado por persona), el
// «Resumen del equipo» del día, «Qué me interrumpe», el interruptor de cada vigilancia y la oferta de silenciar una
// vigilancia ruidosa. Todo autocontenido: las pantallas lo llaman con una línea y le pasan cómo pintar una tarjeta.
(() => {
  const TM = window.TM;
  const opened = new Set(); // lo desplegado (sobrevive a los repintados)
  let foldOpen = false;
  const cosas = (n) => n + (n === 1 ? ' cosa' : ' cosas');

  /** «Del equipo» (y encima, si lo hay, el «Resumen del equipo»). box: la respuesta de /api/inbox. o.itemCard pinta una tarjeta. */
  function section(box, o = {}) {
    const { h, ui, icon } = TM;
    const team = (box && box.team) || { total: 0, people: [] };
    const digest = ((box && box.items) || []).find((i) => i.kind === 'digest');
    const out = [];
    if (o.open) foldOpen = true;
    if (digest) out.push(digestCard(digest, o));
    if (!team.total) return out;
    const fold = h('details', { class: 'inbox-v-fold card eq-fold', open: foldOpen },
      h('summary', null, icon('users', 15), 'Del equipo', h('span', { class: 'muted' }, String(team.total)),
        h('span', { class: 'muted small eq-sub' }, 'En segundo plano: no te interrumpe')),
      h('div', { class: 'eq-people' }, team.people.map((p) => person(p, o))));
    fold.addEventListener('toggle', () => { foldOpen = fold.open; });
    out.push(fold);
    if (o.open) setTimeout(() => fold.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
    return out;
  }

  function person(p, o) {
    const { h } = TM;
    const d = h('details', { class: 'eq-person', open: opened.has(p.name) },
      h('summary', null,
        h('span', { class: 'eq-av', 'aria-hidden': 'true' }, TM.initials(p.name)),
        h('b', { class: 'eq-name' }, p.name),
        h('span', { class: 'muted small eq-n' }, cosas(p.count) + (p.urgent ? ' · ' + p.urgent + (p.urgent === 1 ? ' urgente' : ' urgentes') : '')),
        h('span', { class: 'grow ellipsis eq-top', title: p.top && p.top.title }, p.top ? p.top.title : '')),
      h('div', { class: 'ix ix-grid eq-items' }, opened.has(p.name) && o.itemCard ? p.items.map((it) => o.itemCard(it)) : []));
    // Las tarjetas (con «Dar el toque», «Asignar»…) se pintan al desplegar.
    d.addEventListener('toggle', () => {
      if (d.open) { opened.add(p.name); const box = d.querySelector('.eq-items'); if (box && !box.children.length && o.itemCard) box.replaceChildren(...p.items.map((it) => o.itemCard(it))); }
      else opened.delete(p.name);
    });
    return d;
  }

  function digestCard(dg, o) {
    const { h, ui, icon, api } = TM;
    return h('div', { class: 'card eq-digest' },
      h('div', { class: 'row' }, h('span', { class: 'inbox-v-ic' }, icon('users', 16)), h('b', { class: 'grow' }, 'Resumen del equipo'),
        h('span', { class: 'muted small' }, TM.ago(dg.created_at))),
      h('ul', { class: 'eq-lines selectable' }, (dg.lines || []).map((l) => h('li', null, l))),
      h('div', { class: 'row' },
        ui.btn('Ver el equipo', { small: true, primary: true, onclick: () => { foldOpen = true; if (o.repaint) o.repaint(); } }),
        ui.btn('Visto', { small: true, ghost: true, onclick: async () => {
          try { await api('avisos/digest/' + dg.id + '/seen', { method: 'POST', body: {} }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
          TM.emit('change'); if (o.reload) o.reload();
        } })));
  }

  /** La oferta «¿Que deje de interrumpirte?» (una sola vez por vigilancia). */
  function offer(box, o = {}) {
    const { h, ui, api } = TM;
    const of = box && box.offer;
    if (!of) return [];
    const answer = async (accept) => {
      try { await api('avisos/offer/' + of.watch_id, { method: 'POST', body: { accept } }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
      if (accept) TM.toast('«' + of.watch_name + '» ya no te interrumpe: sus avisos siguen en la Bandeja', { kind: 'ok' });
      TM.emit('change'); if (o.reload) o.reload();
    };
    return [ui.notice('Has descartado o pospuesto ' + of.count + ' cosas del equipo de «' + of.watch_name + '» esta semana. ¿Dejo que te interrumpa?', 'blue', {
      icon: 'bell', action: h('div', { class: 'row', style: 'gap:6px' },
        ui.btn('Que no me interrumpa', { small: true, primary: true, onclick: () => answer(true) }),
        ui.btn('Déjalo así', { small: true, ghost: true, onclick: () => answer(false) })),
    })];
  }

  const LEVELS = [
    ['mine', 'Solo lo mío', 'Lo asignado a ti, lo que te escriben a ti y lo que solo tú decides'],
    ['approval', 'Lo mío y lo que necesita mi aprobación', 'Además, lo del equipo que espera tu visto bueno'],
    ['all', 'Todo', 'Como antes: también lo del equipo de las vigilancias que te interrumpen'],
  ];

  /** El botón «Qué me interrumpe» de la cabecera: un menú con los tres niveles y la hora del resumen. */
  function levelButton(box, o = {}) {
    const { ui, api } = TM;
    const s = (box && box.settings) || { level: 'mine', digest_time: '08:30' };
    const save = async (patch, msg) => {
      try { await api('avisos/settings', { method: 'PUT', body: patch }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
      TM.toast(msg, { kind: 'ok' }); TM.emit('change'); if (o.reload) o.reload();
    };
    const cur = LEVELS.find((l) => l[0] === s.level) || LEVELS[0];
    return ui.btn(cur[1], { ghost: true, icon: 'bell', title: 'Qué me interrumpe', onclick: (e) => ui.menu(e.currentTarget, [
      { group: 'Qué me interrumpe' },
      ...LEVELS.map(([id, label, hint]) => ({ label: (id === s.level ? '✓ ' : '') + label, hint, run: () => save({ level: id }, 'Te interrumpe: ' + label.toLowerCase()) })),
      '-',
      { label: 'Hora del resumen del equipo…', icon: 'clock', hint: s.digest_time, run: () => digestTime(s, save) },
    ]) });
  }

  async function digestTime(s, save) {
    const { ui } = TM;
    const inp = ui.input({ type: 'time', value: s.digest_time || '08:30' });
    const v = await TM.modal({ title: 'Resumen del equipo', sub: 'Llega una vez al día, de lunes a viernes, solo si hay algo nuevo del equipo.', body: ui.field('Hora', inp),
      actions: [{ label: 'Guardar', primary: true, run: () => { if (!/^\d{2}:\d{2}$/.test(inp.value)) throw new Error('Elige una hora'); return inp.value; } }] });
    if (typeof v === 'string') save({ digest_time: v }, 'El resumen llegará a las ' + v);
  }

  /** «Esta vigilancia me interrumpe» en la ficha de una vigilancia. */
  function watchToggle(w, o = {}) {
    const { h, ui, api } = TM;
    return h('div', { class: 'row eq-watch-int' },
      ui.toggle(w.interrupts, async (on) => {
        await api('watch/' + w.id, { method: 'PUT', body: { interrupts: on } });
        TM.toast(on ? '«' + w.name + '» te interrumpe' : '«' + w.name + '» ya no te interrumpe: sus avisos siguen en la Bandeja', { kind: 'ok' });
        TM.emit('change'); if (o.reload) o.reload();
      }, { title: 'Esta vigilancia me interrumpe' }),
      h('span', { class: 'small' }, 'Esta vigilancia me interrumpe'),
      h('span', { class: 'muted small' }, '· ' + (w.interrupts ? 'según «Qué me interrumpe»'
        : w.interrupts_set ? 'apagada: sus avisos se quedan en la Bandeja sin interrumpirte'
          : 'de serie en las del equipo: lo tuyo te avisa; lo de los demás, en segundo plano')));
  }

  TM.bandejaEquipo = { section, offer, levelButton, watchToggle };
})();
