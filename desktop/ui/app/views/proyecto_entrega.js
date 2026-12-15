// Proyecto › Flujo de entrega: las 7 etapas (alcance, cliente en el hub, proyecto por miniaplicación, rellenar, revisión, plan
// en Gestión, hecho) con su evidencia, el plan en Gestión entero para confirmarlo o descartarlo, y «Relanzar con el flujo de
// entrega». TM.workDelivery.view(c) devuelve el nodo; TM.workDelivery.strip(d) la tira de la cabecera.
(function () {
  const T = () => window.TM;
  const STATE = { hecho: ['Hecha', 'ok'], en_curso: ['En marcha', 'info'], esperando: ['Espera tu confirmación', 'warn'], bloqueada: ['Necesita tu ayuda', 'danger'], pendiente: ['Pendiente', undefined] };

  /** La tira de la cabecera: 7 puntos y la etapa actual («Etapa 3/7 · Rellenando Intune (Especialista Intune)»). */
  function strip(d) {
    const { h } = T();
    const v = d.delivery;
    if (!v) return null;
    return h('div', { class: 'wd-strip', title: v.label },
      h('div', { class: 'wd-dots', 'aria-hidden': 'true' }, v.stages.map((s) => h('span', { class: 'wd-dot s-' + s.state + (s.n === v.stage && v.status !== 'hecho' ? ' cur' : '') }))),
      h('span', { class: 'wd-label ellipsis' }, v.label));
  }

  function view(c) {
    const { h, ui, api, icon } = T();
    const d = c.d;
    const box = h('div', { class: 'wd' });
    const base = 'work/' + d.id + '/delivery';
    let busy = false;

    async function run(path, ok, confirmText) {
      if (busy) return;
      if (confirmText && !(await T().confirm(confirmText.text, { ok: confirmText.ok, danger: !!confirmText.danger }))) return;
      busy = true;
      try {
        const r = await api(base + path, { method: 'POST', body: {} });
        if (r && r.status === 'fallido') T().toast('El plan no se pudo terminar: ' + r.error, { kind: 'bad' });
        else if (ok) T().toast(ok, { kind: 'ok' });
        c.reload();
      } catch (e) { T().toast(e.message, { kind: 'bad' }); }
      busy = false;
    }

    const relaunchBtn = (v) => c.canAct ? ui.btn(v ? 'Relanzar desde la etapa 1' : 'Relanzar con el flujo de entrega', {
      small: !!v, ghost: !!v, primary: !v, icon: 'refresh',
      onclick: () => run(v ? '/relaunch' : '/start', 'Flujo de entrega en marcha', {
        text: 'El proyecto vuelve a la etapa 1 (alcance) con el flujo de entrega. Las tareas de antes quedan como historia y lo que encontraron sirve de punto de partida. Nada se escribe en Gestión sin tu confirmación.',
        ok: 'Relanzar',
      }),
    }) : null;

    function stage(s, v) {
      const [label, tone] = STATE[s.state] || STATE.pendiente;
      const items = s.items.map((it) => h('div', { class: 'wd-item' },
        h('div', { class: 'row', style: 'gap:8px;min-width:0' },
          icon(it.verified ? 'check' : it.ticket && it.ticket.running ? 'activity' : 'clock', 13),
          h('span', { class: 'grow wd-iname' }, it.app_label ? it.app_label : it.name.replace(/^Etapa \d · /, '')),
          h('span', { class: 'muted small ellipsis wd-who' }, it.owner_name),
          it.ticket ? h('a', { class: 'small', onclick: () => c.openTask(it.ticket.id) }, 'Tarea') : null),
        it.checks.length ? h('div', { class: 'wd-checks' }, it.checks.map((k) => h('div', { class: 'wd-check' + (k.ok ? ' ok' : '') }, icon(k.ok ? 'check' : 'clock', 11), h('span', { class: 'selectable' }, String(k.why || '').replace(/^.*›\s*/, ''))))) : null));
      return h('div', { class: 'wd-stage' + (s.n === v.stage && v.status !== 'hecho' ? ' cur' : '') },
        h('div', { class: 'wd-sh' }, h('span', { class: 'wd-num' }, String(s.n)), h('b', { class: 'grow wd-stitle' }, s.label), ui.badge(label, tone, { dot: true })),
        items.length ? h('div', { class: 'wd-items' }, items) : s.n === 7 ? h('div', { class: 'muted small' }, v.status === 'hecho' ? 'Diseño escrito en el hub y plan creado en Gestión.' : 'Cuando el diseño tenga su evidencia en el hub y confirmes el plan en Gestión.') : null);
    }

    function plan(v) {
      const p = v.plan;
      if (!p) return null;
      const title = p.status === 'propuesto' ? 'Plan en Gestión: espera tu confirmación' : p.status === 'aplicado' ? 'Plan creado en Gestión' : p.status === 'fallido' ? 'El plan en Gestión no se pudo terminar' : 'Plan en Gestión';
      const done = new Set((p.results || []).map((r, i) => i));
      return h('div', { class: 'wd-plan' },
        h('div', { class: 'row', style: 'gap:8px' }, icon('ticket', 15), h('b', { class: 'grow' }, title),
          h('span', { class: 'muted small' }, p.changes.length + ' cambios')),
        p.status === 'propuesto' ? h('div', { class: 'muted small' }, 'Revisa cada cambio. Al confirmar, Teamit lo crea en Gestión con tu cuenta, en este orden. Hasta entonces no se escribe nada.') : null,
        p.error ? h('div', { class: 'small wd-err selectable' }, p.error) : null,
        h('ol', { class: 'wd-changes' }, p.changes.map((x, i) => h('li', { class: 'wd-change' + (x.tool === 'crear_fase' ? ' phase' : '') + (p.status !== 'propuesto' && done.has(i) ? ' ok' : '') },
          h('span', { class: 'wd-tool' }, x.tool), h('span', { class: 'selectable' }, x.title)))),
        p.status === 'propuesto' && c.canAct ? h('div', { class: 'row', style: 'gap:8px;justify-content:flex-end' },
          ui.btn('Descartar', { ghost: true, small: true, onclick: () => run('/plan/' + p.id + '/discard', 'Plan descartado', { text: '¿Descartar este plan? El IT Manager podrá proponer otro.', ok: 'Descartar' }) }),
          ui.btn('Confirmar y crear en Gestión', { primary: true, small: true, icon: 'check', onclick: () => run('/plan/' + p.id + '/confirm', 'Plan creado en Gestión', { text: 'Se crearán en Gestión, con tu cuenta, los ' + p.changes.length + ' cambios de la lista. ¿Seguir?', ok: 'Crear en Gestión' }) })) : null);
    }

    function draw(v) {
      if (!v) {
        box.replaceChildren(h('div', { class: 'wd-empty' },
          h('div', { class: 'grow' }, h('b', null, 'Flujo de entrega'),
            h('div', { class: 'muted small' }, 'Para estudios y diseños: alcance, cliente y proyecto en el hub, el diseño escrito con datos reales, revisión y un plan en Gestión que confirmas tú.')),
          relaunchBtn(null)));
        return;
      }
      const apps = v.apps.map((a) => a.label).join(', ');
      box.replaceChildren(
        h('div', { class: 'wd-head' },
          h('div', { class: 'grow', style: 'min-width:0' }, h('b', { class: 'wd-title ellipsis' }, v.label),
            h('div', { class: 'muted small ellipsis' }, (v.scope_decided ? 'Alcance: ' : 'Alcance propuesto (lo decide el IT Manager): ') + (apps || '—') + (v.hub.client ? ' · cliente en el hub: ' + v.hub.client : ''))),
          relaunchBtn(v)),
        plan(v) || '',
        h('div', { class: 'wd-stages' }, v.stages.map((s) => stage(s, v))),
        v.gaps && v.gaps.length ? h('div', { class: 'wd-gaps' }, h('div', { class: 'row', style: 'gap:6px' }, icon('bulb', 14), h('b', null, 'Datos que faltan (pedidos como mejora)')),
          h('ul', null, v.gaps.slice(0, 8).map((g) => h('li', { class: 'small selectable' }, g.missing)))) : '');
    }

    draw(d.delivery || null);
    api(base).then((r) => draw(r.pipeline)).catch(() => {});
    return box;
  }

  window.TM = window.TM || {};
  TM.workDelivery = { view, strip };
})();
