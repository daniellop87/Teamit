// «Lo que sé de ti»: lo que Teamit ha aprendido de cómo trabajas y lo que le has dicho al IT Manager. Solo tuyo (ni los
// administradores lo ven). Agrupado por ámbito; cada cosa con su origen (Aprendido / Me lo dijiste), su motivo, cuántas
// veces se ha aplicado, y editar, pausar y borrar. Se abre desde el menú de tu cuenta (abajo a la izquierda), desde la
// paleta (Ctrl+K) y desde el aviso «He aprendido» de la Bandeja.
(function () {
  const { h, ui, api, icon } = TM;
  const DOMAIN_ICON = { recordatorios: 'bell', imputacion: 'clock', asignacion: 'users', chat: 'chat', general: 'spark' };
  const DOMAIN_SUB = {
    recordatorios: 'Qué avisos no quieres ver.',
    imputacion: 'Lo habitual con cada cliente: lo pongo de entrada en los borradores.',
    asignacion: 'A quién sueles asignar cada cosa: lo subo en las sugerencias.',
    chat: 'Cómo quieres que te hable el IT Manager.',
    general: 'Otras cosas que me has dicho.',
  };

  // Lo nuevo sigue marcado como «Nuevo» mientras la ventana esté abierta, aunque al verlo aquí ya cuente como visto.
  const fresh = new Set();

  function applied(p) {
    if (!p.times_applied) return 'Todavía sin aplicar';
    return 'Aplicado ' + (p.times_applied === 1 ? '1 vez' : p.times_applied + ' veces') + (p.last_applied ? ' · la última ' + TM.ago(p.last_applied) : '');
  }

  function row(p, reload) {
    const edit = async () => {
      const v = await TM.ask('Qué sé de ti', { title: 'Cambiar la preferencia', value: p.text, multiline: true, hint: 'Como mucho 300 caracteres. Nada de contraseñas ni secretos.' });
      if (v == null) return;
      try { await api('me/prefs/' + p.id, { method: 'PATCH', body: { text: v } }); TM.toast('Cambiada', { kind: 'ok' }); reload(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
    };
    const toggle = async () => {
      try { await api('me/prefs/' + p.id + '/' + (p.status === 'paused' ? 'resume' : 'pause'), { method: 'POST' }); TM.toast(p.status === 'paused' ? 'Vuelvo a aplicarla' : 'En pausa: no la aplico', { kind: 'ok' }); reload(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
    };
    const del = async () => {
      const ok = await TM.confirm(p.origin === 'learned' ? 'Lo olvido y no lo volveré a aprender con lo que ya hiciste: solo con lo que hagas a partir de ahora.' : 'Lo borro y el IT Manager deja de tenerlo en cuenta.', { title: '¿Olvidar esto?', ok: 'Olvidar', danger: true });
      if (!ok) return;
      try { await api('me/prefs/' + p.id, { method: 'DELETE' }); TM.toast('Olvidado', { kind: 'ok' }); reload(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
    };
    return h('div', { class: 'st-item' + (p.status === 'paused' ? ' off' : ''), dataset: { id: p.id } },
      h('span', { class: 'st-orig' }, icon(p.origin === 'learned' ? 'spark' : 'chat', 15)),
      h('div', { class: 'grow st-body' },
        h('div', { class: 'st-tags' },
          ui.badge(p.origin === 'learned' ? 'Aprendido' : 'Me lo dijiste', p.origin === 'learned' ? 'blue' : ''),
          p.origin === 'learned' && (!p.seen || fresh.has(p.id)) && p.status === 'active' ? ui.badge('Nuevo', 'ac') : null,
          p.status === 'paused' ? ui.badge('En pausa', 'warn') : null),
        h('div', { class: 'st-text selectable' }, p.text),
        p.evidence_text ? h('div', { class: 'st-ev' }, icon('activity', 13), h('span', null, p.evidence_text)) : null,
        h('div', { class: 'st-meta' }, applied(p))),
      h('div', { class: 'st-acts' },
        ui.iconBtn('edit', { title: 'Cambiar lo que dice', onclick: edit }),
        ui.iconBtn(p.status === 'paused' ? 'play' : 'pause', { title: p.status === 'paused' ? 'Volver a aplicarla' : 'Pausar', onclick: toggle }),
        ui.iconBtn('trash', { title: 'Olvidar', onclick: del })));
  }

  TM.view('sobre-ti', {
    title: 'Lo que sé de ti', icon: 'person', nav: false, wide: true,
    async render(root, _param, ctx) {
      const d = await api('me/prefs');
      const reload = () => TM.refresh();
      const forget = async () => {
        const v = await TM.ask('Escribe OLVIDAR para confirmarlo', { title: 'Olvidar todo lo que sé de ti', sub: 'Borra todas tus preferencias y todo lo que he ido apuntando de lo que haces. No se puede deshacer.', ok: 'Olvidar todo' });
        if (v == null) return;
        try { const r = await api('me/prefs/forget-all', { method: 'POST', body: { confirm: v.trim().toUpperCase() } }); TM.toast('Olvidado: ' + r.prefs + ' preferencias y ' + r.signals + ' señales', { kind: 'ok' }); reload(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      };
      const prefs = d.prefs || [];
      for (const p of d.news || []) fresh.add(p.id);
      const learned = prefs.filter((p) => p.origin === 'learned').length;
      const used = prefs.reduce((a, p) => a + (p.times_applied || 0), 0);
      const intro = h('div', { class: 'st-intro' },
        icon('lock', 16),
        h('div', { class: 'grow' },
          h('div', null, 'Aprendo de lo que haces: qué recordatorios descartas, a quién asignas cada cosa y cómo imputas a cada cliente. Cuando algo se repite casi siempre igual (al menos 4 veces y 3 de cada 4, contando más lo reciente) lo apunto aquí con su motivo. También guardo lo que le dices al IT Manager que prefieres.'),
          h('div', { class: 'muted small', style: 'margin-top:4px' }, 'Es privado: solo lo ves tú, ni siquiera los administradores. Puedes cambiar, pausar u olvidar cualquier cosa.')));
      const stats = h('div', { class: 'st-stats' },
        ui.stat('Cosas que sé', String(prefs.length), learned + ' aprendidas · ' + (prefs.length - learned) + ' dichas'),
        ui.stat('Veces aplicadas', String(used), 'en avisos, borradores y sugerencias'),
        ui.stat('Señales recogidas', String((d.signals && d.signals.total) || 0), 'se guardan ' + ((d.signals && d.signals.keep_days) || 180) + ' días'));
      const body = h('div', { class: 'col st-groups' });
      if (!prefs.length) {
        body.append(ui.card({ body: ui.empty('Todavía no sé nada de ti', 'Se irá llenando con el uso: cuando descartes siempre el mismo tipo de aviso, imputes a un cliente casi siempre igual o elijas a la misma persona para algo, lo verás aquí. También puedes decírselo al IT Manager: «los de Vytrus son PV y 1 h».', { icon: 'person' }) }));
      }
      for (const dom of d.domains || []) {
        const list = prefs.filter((p) => p.domain === dom.id);
        if (!list.length) continue;
        body.append(h('section', { class: 'st-group' },
          h('div', { class: 'st-gh' }, icon(DOMAIN_ICON[dom.id] || 'spark', 16), h('h2', null, dom.label), h('span', { class: 'muted small' }, String(list.length)), h('span', { class: 'grow muted small st-gsub' }, DOMAIN_SUB[dom.id] || '')),
          h('div', { class: 'st-list' }, list.map((p) => row(p, reload)))));
      }
      root.replaceChildren(
        ui.head('Lo que sé de ti', 'Lo que he aprendido de cómo trabajas y lo que me has dicho.', prefs.length || (d.signals && d.signals.total) ? ui.btn('Olvidar todo', { ghost: true, icon: 'trash', onclick: forget }) : null),
        intro, stats, body);
      // Al verlo aquí, el aviso «He aprendido» de la Bandeja ya está visto.
      for (const p of d.news || []) api('me/prefs/' + p.id + '/seen', { method: 'POST' }).catch(() => {});
      ctx.onChange(() => { if (!document.querySelector('.modal-wrap')) TM.refresh(); });
    },
  });
})();
