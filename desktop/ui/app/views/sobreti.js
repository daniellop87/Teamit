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

  /* ---------- Diario de aprendizaje (src/aprendizaje.js) ---------- */
  const usd = (n) => (Number(n) || 0).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 3 }) + ' USD';
  const dayLabel = (day) => { const [y, m, d] = String(day).split('-').map(Number); const t = new Date(y, m - 1, d); return t.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' }); };
  const TYPE = {
    leccion: ['spark', 'Aprendido', 'blue'], refuerzo: ['refresh', 'Confirmado', ''], fusion: ['copy', 'Juntado', ''], retirada: ['pause', 'En pausa', 'warn'], nota: ['flag', 'Nota', ''],
  };
  const STAGE = { done: 'Revisado con el modelo', 'sin modelo': 'Sin modelo: solo reglas', tope: 'Tope de gasto alcanzado: solo reglas', 'sin evidencia': 'Poco que revisar: solo reglas', fallo: 'El modelo no respondió: solo reglas' };
  const bad = (e) => TM.toast(e.message, { kind: 'bad' });

  function itemRow(it, d, focus) {
    const [ic, label, tone] = TYPE[it.type] || ['spark', it.type, ''];
    const off = it.status === 'forgotten';
    const forget = async () => {
      const ok = await TM.confirm(it.type === 'leccion' ? 'Lo olvido: dejo de tenerlo en cuenta y no lo vuelvo a aprender con lo que ya hiciste.' : 'Deshago lo que hice con esto.', { title: '¿Olvidar esto?', ok: 'Olvidar', danger: true });
      if (!ok) return;
      try { await api('me/aprendizaje/items/' + it.id + '/forget', { method: 'POST' }); TM.toast('Olvidado', { kind: 'ok' }); TM.refresh(); } catch (e) { bad(e); }
    };
    const fix = async () => {
      const v = await TM.ask('Cómo es en realidad', { title: 'Corregir lo aprendido', value: it.text, multiline: true, hint: 'Como mucho 240 caracteres. Lo corrijo también en «Lo que sé».' });
      if (v == null) return;
      try { await api('me/aprendizaje/items/' + it.id, { method: 'PATCH', body: { text: v } }); TM.toast('Corregido', { kind: 'ok' }); TM.refresh(); } catch (e) { bad(e); }
    };
    const team = async () => {
      try { await api('me/aprendizaje/items/' + it.id + '/apply-team', { method: 'POST' }); TM.toast('Guardado en la memoria del equipo', { kind: 'ok' }); TM.refresh(); } catch (e) { bad(e); }
    };
    return h('div', { class: 'st-item' + (off ? ' off' : '') + (focus === it.id ? ' ap-focus' : ''), dataset: { id: it.id } },
      h('span', { class: 'st-orig' }, icon(ic, 15)),
      h('div', { class: 'grow st-body' },
        h('div', { class: 'st-tags' },
          ui.badge(label, tone),
          it.scope === 'equipo' ? ui.badge(it.status === 'pending_admin' ? 'Equipo · falta tu «sí»' : 'Equipo', 'vio') : null,
          ui.badge(it.origin === 'modelo' ? 'Con el modelo' : 'Por reglas', ''),
          it.status === 'corrected' ? ui.badge('Corregido', 'ok') : null,
          off ? ui.badge('Olvidado', '') : null),
        h('div', { class: 'st-text selectable' }, it.text),
        it.evidence ? h('div', { class: 'st-ev' }, icon('activity', 13), h('span', null, it.evidence)) : null,
        h('div', { class: 'st-meta' }, 'Confianza ' + Math.round((it.confidence || 0) * 100) + ' %')),
      off ? null : h('div', { class: 'st-acts' },
        d.admin && it.status === 'pending_admin' ? ui.btn('Aplicar al equipo', { small: true, icon: 'team', onclick: team }) : null,
        it.type === 'leccion' || it.type === 'nota' ? ui.iconBtn('edit', { title: 'Corregir', onclick: fix }) : null,
        ui.iconBtn('trash', { title: 'Olvidar', onclick: forget })));
  }

  function diario(d, focus) {
    const days = (d.days || []).filter((x) => x.items.length || x.stage_b);
    if (!days.length) return ui.card({ body: ui.empty('Todavía no hay diario', 'Cada día laborable, a las ' + d.settings.at_time + ', repaso lo que has hecho ese día y apunto aquí lo que aprendo, con su motivo. Solo si ha habido actividad.', { icon: 'calendar' }) });
    return h('div', { class: 'col ap-days' }, days.map((x) => {
      const ev = x.evidence || {};
      const bits = [ev.senales ? ev.senales + (ev.senales === 1 ? ' decisión' : ' decisiones') : '', ev.deshacer ? ev.deshacer + ' deshechas' : '', ev.dichas ? ev.dichas + ' dichas en el chat' : '', x.dropped ? x.dropped + ' descartadas por no ser claras' : ''].filter(Boolean);
      return h('section', { class: 'st-group' },
        h('div', { class: 'st-gh' }, icon('calendar', 16), h('h2', null, dayLabel(x.day)), h('span', { class: 'grow muted small st-gsub' }, [STAGE[x.stage_b] || x.stage_b, bits.join(' · '), usd(x.cost_usd)].filter(Boolean).join(' · '))),
        x.items.length ? h('div', { class: 'st-list' }, x.items.map((it) => itemRow(it, d, focus))) : h('div', { class: 'muted small ap-none' }, 'Ese día no aprendí nada nuevo.'));
    }));
  }

  function dudaCard(q) {
    const answer = async (body) => {
      try { await api('me/aprendizaje/dudas/' + q.id + '/answer', { method: 'POST', body }); TM.toast(body.option === q.options.length - 1 ? 'Vale, no lo apunto' : 'Apuntado en «Lo que sé»', { kind: 'ok' }); TM.emit('change'); TM.refresh(); } catch (e) { bad(e); }
    };
    if (q.status !== 'pending') {
      return h('div', { class: 'st-item off' }, h('span', { class: 'st-orig' }, icon('check', 15)),
        h('div', { class: 'grow st-body' }, h('div', { class: 'st-text' }, q.question), h('div', { class: 'st-ev' }, icon('chat', 13), h('span', null, q.status === 'answered' ? 'Respondiste: «' + q.answer + '»' : q.status === 'skipped' ? 'No lo sabías o te daba igual' : 'Caducó sin respuesta'))));
    }
    const input = ui.input({ placeholder: 'O escríbelo con tus palabras…' });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && input.value.trim()) answer({ answer: input.value.trim() }); });
    return h('div', { class: 'st-item ap-duda' }, h('span', { class: 'st-orig' }, icon('chat', 15)),
      h('div', { class: 'grow st-body' },
        h('div', { class: 'st-text' }, q.question),
        q.why ? h('div', { class: 'st-ev' }, icon('activity', 13), h('span', null, q.why)) : null,
        h('div', { class: 'ap-opts' }, q.options.map((o, i) => ui.btn(o, { small: true, ghost: i === q.options.length - 1, onclick: () => answer({ option: i }) }))),
        h('div', { class: 'row ap-free' }, input, ui.btn('Responder', { small: true, primary: true, icon: 'send', onclick: () => (input.value.trim() ? answer({ answer: input.value.trim() }) : input.focus()) })),
        h('div', { class: 'st-meta' }, 'Caduca ' + TM.ago(q.expires_at).replace(/^hace /, 'en '))));
  }

  function dudas(d) {
    const list = d.dudas || [];
    const pend = list.filter((q) => q.status === 'pending');
    const done = list.filter((q) => q.status !== 'pending');
    return h('div', { class: 'col' },
      h('div', { class: 'st-intro' }, icon('chat', 16), h('div', { class: 'grow' },
        'Cuando lo que haces no me deja claro qué prefieres, te pregunto. Como mucho ' + d.caps.max_dudas_dia + ' al día, sin interrumpirte: esperan aquí y en la Bandeja, y caducan a los ' + d.caps.duda_days + ' días. Lo que respondas manda sobre lo que aprendo.')),
      pend.length ? h('div', { class: 'st-list', style: 'margin-top:14px' }, pend.map(dudaCard)) : ui.card({ style: 'margin-top:14px', body: ui.empty('No tengo dudas', 'Si algo no me queda claro, te lo preguntaré aquí.', { icon: 'check' }) }),
      done.length ? h('section', { class: 'st-group' }, h('div', { class: 'st-gh' }, icon('clock', 16), h('h2', null, 'Respondidas hace poco')), h('div', { class: 'st-list' }, done.map(dudaCard))) : null);
  }

  function propuestas(d) {
    const list = d.propuestas || [];
    if (!list.length) return ui.card({ body: ui.empty('Sin propuestas', 'Si veo que algo falla a menudo y una frase más en las instrucciones de un agente o en una habilidad lo evitaría, te lo propongo aquí. Nunca se aplica solo.', { icon: 'design' }) });
    return h('div', { class: 'col' },
      h('div', { class: 'st-intro' }, icon('lock', 16), h('div', { class: 'grow' }, 'Las propuestas nunca se aplican solas. «Aceptar» crea un borrador en Cerebro, y solo pasa a usarse cuando un administrador lo activa allí.')),
      list.map((p) => {
        const act = async (what) => {
          try { await api('me/aprendizaje/propuestas/' + p.id + '/' + what, { method: 'POST' }); TM.toast(what === 'accept' ? 'Borrador creado en Cerebro: actívalo allí si te convence' : 'Descartada', { kind: 'ok' }); TM.refresh(); } catch (e) { bad(e); }
        };
        const diff = h('div', { class: 'ap-diff selectable' }, (p.diff || []).map((l) => h('div', { class: 'ap-dl ' + (l.op === '+' ? 'add' : l.op === '-' ? 'del' : '') }, h('span', { class: 'ap-op' }, l.op === ' ' ? '' : l.op), h('span', null, l.line || ' '))));
        return h('section', { class: 'st-group' },
          h('div', { class: 'st-gh' }, icon(p.target_kind === 'skill' ? 'memory' : 'person', 16), h('h2', null, p.target_label || p.target_id),
            ui.badge(p.status === 'pending' ? 'Pendiente' : p.status === 'accepted' ? 'Borrador en Cerebro' : 'Descartada', p.status === 'accepted' ? 'ok' : p.status === 'pending' ? 'blue' : '')),
          h('div', { class: 'card ap-prop' },
            p.reason ? h('div', { class: 'st-ev', style: 'margin-bottom:10px' }, icon('activity', 13), h('span', null, p.reason)) : null,
            diff,
            p.status === 'pending' ? h('div', { class: 'row', style: 'gap:8px;margin-top:12px' },
              d.admin ? ui.btn('Aceptar como borrador', { small: true, primary: true, icon: 'check', onclick: () => act('accept') }) : null,
              ui.btn('Descartar', { small: true, ghost: true, icon: 'x', onclick: () => act('discard') })) : null));
      }));
  }

  function semana(d) {
    const w = d.semana;
    if (!w) return ui.card({ body: ui.empty('Aún no hay resumen de la semana', 'Los viernes, después del diario, junto lo repetido, dejo en pausa lo que ya no usas y te cuento en unas líneas lo que he aprendido.', { icon: 'calendar' }) });
    return h('div', { class: 'col' },
      h('section', { class: 'st-group', style: 'margin-top:4px' },
        h('div', { class: 'st-gh' }, icon('spark', 16), h('h2', null, 'Esta semana he aprendido'), h('span', { class: 'grow muted small st-gsub' }, dayLabel(w.day) + ' · ' + usd(w.cost_usd))),
        h('div', { class: 'card ap-week' }, (w.report || []).map((l) => h('a', { class: 'ap-wl', href: l.link || '#/sobre-ti' }, icon('chev', 13), h('span', null, l.text))))),
      (w.items || []).length ? h('section', { class: 'st-group' },
        h('div', { class: 'st-gh' }, icon('copy', 16), h('h2', null, 'Lo que ordené'), h('span', { class: 'grow muted small st-gsub' }, 'Se puede deshacer')),
        h('div', { class: 'st-list' }, w.items.map((it) => itemRow(it, d)))) : null);
  }

  function ajustes(d) {
    const s = d.settings;
    const time = ui.input({ type: 'time', value: s.at_time });
    const cap = ui.input({ type: 'number', value: String(s.daily_cap_usd), min: 0, max: d.caps.day_usd, step: 0.01 });
    const save = async (body) => { try { await api('me/aprendizaje/ajustes', { method: 'PUT', body }); TM.toast('Guardado', { kind: 'ok' }); TM.refresh(); } catch (e) { bad(e); } };
    const costs = d.costs || [];
    return h('div', { class: 'ap-cols' },
      h('div', { class: 'card ap-set' },
        h('div', { class: 'row ap-line' }, h('div', { class: 'grow' }, h('b', null, 'Aprender cada día'), h('div', { class: 'muted small' }, 'Los días laborables, solo si has hecho algo. Los viernes, además, ordeno lo de la semana.')),
          ui.toggle(s.enabled, (on) => save({ enabled: on }))),
        ui.field('A qué hora', time, 'Repaso el día a esta hora (20:30 de serie).'),
        ui.field('Tope de gasto al día', cap, 'Entre 0 y ' + usd(d.caps.day_usd) + '. Cada repaso gasta como mucho ' + usd(d.caps.run_usd) + ' (los viernes, ' + usd(d.caps.week_usd) + ' más). Con 0, solo reglas, sin modelo.'),
        h('div', { class: 'row', style: 'justify-content:flex-end' }, ui.btn('Guardar', { primary: true, onclick: () => save({ at_time: time.value, daily_cap_usd: Number(cap.value) }) }))),
      h('div', { class: 'card ap-set' },
        h('div', { class: 'row ap-line' }, h('div', { class: 'grow' }, h('b', null, 'Gasto por día'), h('div', { class: 'muted small' }, 'Hoy: ' + usd(d.spent_today) + '. Cuenta en el presupuesto como cualquier otra llamada.'))),
        costs.length ? ui.table([{ label: 'Día', render: (r) => dayLabel(r.day) }, { label: 'Gasto', class: 'num', render: (r) => usd(r.usd) }], costs) : h('div', { class: 'muted small' }, 'Todavía sin gasto.')));
  }

  TM.view('sobre-ti', {
    title: 'Lo que sé de ti', icon: 'person', nav: false, wide: true,
    async render(root, param, ctx) {
      const [tab0, focus] = String(param || '').split('/');
      const tab = ['diario', 'dudas', 'propuestas', 'semana', 'ajustes'].includes(tab0) ? tab0 : 'sabe';
      const [d, a] = await Promise.all([api('me/prefs'), api('me/aprendizaje').catch(() => null)]);
      const reload = () => TM.refresh();
      const forget = async () => {
        const v = await TM.ask('Escribe OLVIDAR para confirmarlo', { title: 'Olvidar todo lo que sé de ti', sub: 'Borra todas tus preferencias y todo lo que he ido apuntando de lo que haces. No se puede deshacer.', ok: 'Olvidar todo' });
        if (v == null) return;
        try { const r = await api('me/prefs/forget-all', { method: 'POST', body: { confirm: v.trim().toUpperCase() } }); TM.toast('Olvidado: ' + r.prefs + ' preferencias y ' + r.signals + ' señales', { kind: 'ok' }); reload(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      };
      const prefs = d.prefs || [];
      for (const p of d.news || []) fresh.add(p.id);
      const learned = prefs.filter((p) => p.origin === 'learned').length;
      const used = prefs.reduce((x, p) => x + (p.times_applied || 0), 0);
      const pendD = a ? (a.dudas || []).filter((q) => q.status === 'pending').length : 0;
      const pendP = a ? (a.propuestas || []).filter((p) => p.status === 'pending').length : 0;
      const tabs = ui.tabs([
        { id: 'sabe', label: 'Lo que sé', count: prefs.length || '' },
        ...(a ? [
          { id: 'diario', label: 'Diario' },
          { id: 'dudas', label: 'Dudas', count: pendD || '' },
          ...(a.admin || (a.propuestas || []).length ? [{ id: 'propuestas', label: 'Propuestas', count: pendP || '' }] : []),
          { id: 'semana', label: 'Esta semana' },
          { id: 'ajustes', label: 'Ajustes' },
        ] : []),
      ], tab, (id) => TM.go('sobre-ti', id === 'sabe' ? null : id));
      let content;
      if (tab === 'diario') content = diario(a, focus);
      else if (tab === 'dudas') content = dudas(a);
      else if (tab === 'propuestas') content = propuestas(a);
      else if (tab === 'semana') content = semana(a);
      else if (tab === 'ajustes') content = ajustes(a);
      else {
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
        content = h('div', null, intro, stats, body);
        // Al verlo aquí, el aviso «He aprendido» de la Bandeja ya está visto.
        for (const p of d.news || []) api('me/prefs/' + p.id + '/seen', { method: 'POST' }).catch(() => {});
      }
      root.replaceChildren(
        ui.head('Lo que sé de ti', 'Lo que he aprendido de cómo trabajas, lo que me has dicho y lo que aprendo cada día.', tab === 'sabe' && (prefs.length || (d.signals && d.signals.total)) ? ui.btn('Olvidar todo', { ghost: true, icon: 'trash', onclick: forget }) : null),
        tabs, h('div', { class: 'ap-tab' }, content));
      if (focus) { const el = root.querySelector('[data-id="' + CSS.escape(focus) + '"]'); if (el) el.scrollIntoView({ block: 'center' }); }
      ctx.onChange(() => { if (!document.querySelector('.modal-wrap') && !(document.activeElement && /INPUT|TEXTAREA/.test(document.activeElement.tagName))) TM.refresh(); });
    },
  });
})();
