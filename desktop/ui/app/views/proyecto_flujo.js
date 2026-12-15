// Proyecto › Flujo: los pasos del trabajo (quién, con qué fuentes, qué entrega y cuándo se da por hecho), en qué orden van,
// las mejoras que propone el equipo y «Relanzar según el flujo». TM.workFlow.view(c) devuelve el nodo de la pestaña.
// El diagrama lo dibuja el catálogo de vistas (diagram.flow, SVG propio, sin librerías); la edición es una lista.
(function () {
  const T = () => window.TM;
  const STATUS = {
    hecho: ['Hecho', 'ok'], revision: ['Por comprobar', 'warn'], en_curso: ['En marcha', 'blue'], bloqueado: ['Bloqueado', 'bad'], pendiente: ['Pendiente', ''],
  };
  const TONE = { hecho: 'ok', revision: 'warn', en_curso: 'info', bloqueado: 'danger', pendiente: undefined };
  const CRIT = { persona: 'Lo confirma una persona', tarea: 'Tarea hecha con evidencia', diseno_hub: 'Diseño escrito en el hub', huecos: 'Huecos del diseño revisados' };
  const critLabel = (c) => { const t = String(c); if (CRIT[t]) return CRIT[t]; const m = /^([a-z]+):(.+)$/i.exec(t); return m ? 'Ha usado ' + m[2] + (m[1] === 'src' ? '' : ' (' + ({ cmdb: 'CMDB', hub: 'hub', gestion: 'Gestión', docs: 'Docs' }[m[1]] || m[1]) + ')') : t; };
  const DIFF_ICON = { add: 'plus', change: 'edit', del: 'trash' };

  function view(c) {
    const { h, ui, api, icon } = T();
    const d = c.d;
    const box = h('div', { class: 'wf' });
    // El flujo de entrega (estudios y diseños): sus etapas, el plan en Gestión y «Relanzar con el flujo de entrega».
    const delivery = T().workDelivery ? T().workDelivery.view(c) : '';
    const base = 'work/' + d.id + '/flow';
    const call = async (path, method, body, ok) => {
      try {
        c.flow = await api(base + path, { method, body });
        if (ok) T().toast(ok, { kind: 'ok' });
        draw();
        c.reload();
        return c.flow;
      } catch (e) { T().toast(e.message, { kind: 'bad' }); return null; }
    };

    function owners() {
      const team = d.team.filter((m) => m.kind === 'agent').map((m) => [m.id, m.name]);
      const rest = (T().state.agents || []).filter((a) => !team.some(([id]) => id === a.id)).map((a) => [a.id, a.name + ' (fuera del equipo)']);
      return [['persona', 'Una persona (tú)'], ...team, ...rest];
    }

    async function editStep(s, v) {
      const num = new Map(v.steps.map((x) => [x.id, x.n]));
      const r = await T().form({ title: s ? 'Paso ' + s.n : 'Nuevo paso', ok: s ? 'Guardar' : 'Añadir', fields: [
        { name: 'name', label: 'Nombre', value: s ? s.name : '', required: true },
        { name: 'goal', label: 'Objetivo', type: 'textarea', value: s ? s.goal : '' },
        { name: 'owner', label: 'Responsable', type: 'select', options: owners(), value: s ? s.owner : 'persona' },
        { name: 'sources', label: 'Fuentes y herramientas', type: 'textarea', value: s ? s.sources.join('\n') : '', hint: 'Una por línea: CMDB, Diseñador de Migración IT, Docs…' },
        { name: 'output', label: 'Entregable', value: s ? s.output : '' },
        { name: 'criteria', label: 'Se da por hecho cuando', type: 'textarea', value: s ? s.criteria.join('\n') : '', hint: 'Uno por línea. Códigos que Teamit comprueba solo: tarea, persona, diseno_hub, huecos, src:<herramienta>.' },
        { name: 'deps', label: 'Va después de los pasos', value: s ? s.depends_on.map((id) => num.get(id)).filter(Boolean).join(', ') : '', hint: 'Números separados por comas. Vacío: puede empezar ya.' },
      ] });
      if (!r) return;
      const byNum = new Map(v.steps.map((x) => [x.n, x.id]));
      const deps = String(r.deps || '').split(/[,\s]+/).map(Number).filter((n) => byNum.has(n)).map((n) => byNum.get(n));
      const body = { name: r.name, goal: r.goal, owner: r.owner, sources: String(r.sources || '').split('\n'), output: r.output, criteria: String(r.criteria || '').split('\n'), depends_on: deps };
      if (s) await call('/steps/' + s.id, 'PATCH', body, 'Paso guardado');
      else await call('/steps', 'POST', body, 'Paso añadido');
    }

    async function fromText(v) {
      const r = await T().form({ title: 'Del texto a pasos', ok: 'Convertir en pasos', fields: [
        { name: 'text', label: 'Pasos', type: 'textarea', required: true, hint: 'Uno por línea («1. Inventario en la CMDB», «2. Diseño en el hub»…). Cada paso va después del anterior; el responsable se adivina y lo puedes cambiar.' },
        ...(v.steps.length && !v.flow?.launched_at ? [{ name: 'replace', label: 'Sustituir', type: 'checkbox', check: 'Quitar los pasos que hay ahora', value: false }] : []),
      ] });
      if (r) await call('/text', 'POST', { text: r.text, replace: !!r.replace }, 'Pasos añadidos');
    }

    async function useTemplate(v, id) {
      if (v.steps.length && !(await T().confirm('Se cambian los ' + v.steps.length + ' pasos actuales por los de la plantilla. ¿Seguir?', { ok: 'Aplicar la plantilla' }))) return;
      await call('/template', 'POST', { template_id: id }, 'Plantilla aplicada: ajústala antes de relanzar');
    }

    function head(v) {
      const n = v.steps.length, done = v.steps.filter((s) => s.verified).length;
      const tplSel = ui.select([['', 'Elegir una plantilla…'], ...v.templates.map((t) => [t.id, t.name + ' (' + t.steps + ' pasos)' + (t.id === v.suggested ? ' · recomendada' : '')])], '', {
        onchange: (id) => { if (id) useTemplate(v, id); } });
      tplSel.disabled = !c.canAct || !!v.flow?.launched_at;
      tplSel.title = v.flow?.launched_at ? 'El flujo ya está en marcha: edítalo paso a paso' : 'Cambiar todos los pasos por los de una plantilla';
      const launch = ui.btn(v.flow?.launched_at ? 'Relanzar según el flujo' : 'Lanzar según el flujo', { primary: true, icon: 'play', disabled: !c.canAct || !n || v.blind.length > 0,
        title: v.blind.length ? 'Antes arregla: ' + v.blind.join('; ') : 'Crea las tareas de los pasos listos, en orden, y las pone en marcha',
        onclick: async () => { const r = await call('/launch', 'POST', {}); if (r) T().toast(r.started ? (r.started === 1 ? 'Una tarea en marcha' : r.started + ' tareas en marcha') : 'No hay pasos listos ahora mismo', { kind: 'ok' }); } });
      return h('div', { class: 'card wf-head' },
        h('div', { class: 'row wrap', style: 'gap:10px' },
          h('div', { class: 'grow', style: 'min-width:0' },
            h('h2', { class: 'wf-title' }, v.flow?.name || 'Flujo de trabajo'),
            h('div', { class: 'muted small' }, n ? done + ' de ' + n + ' pasos comprobados' + (v.flow?.launched_at ? ' · en marcha desde ' + T().ago(v.flow.launched_at) : ' · sin lanzar') : 'Todavía sin pasos')),
          c.canAct ? tplSel : null,
          c.canAct ? ui.btn('Del texto a pasos', { ghost: true, icon: 'list', onclick: () => fromText(v) }) : null,
          c.canAct ? ui.btn('Añadir paso', { ghost: true, icon: 'plus', onclick: () => editStep(null, v) }) : null,
          c.canAct ? launch : null),
        n ? h('div', { class: 'wk-prog' }, ui.bar(done / n, done === n ? 'var(--ok)' : null), h('b', null, Math.round((done / n) * 100) + '%')) : null,
        v.blind.length ? ui.notice('Iría a ciegas: ' + v.blind.join('; ') + '. Arréglalo en Resumen › «Qué depende de ti».', 'warn', { icon: 'plug', action: ui.btn('Ir al resumen', { small: true, onclick: () => c.setTab('resumen') }) }) : null);
    }

    function proposals(v) {
      if (!v.proposals.length) return null;
      return ui.card({ title: 'Mejoras propuestas al flujo', icon: 'bulb', sub: 'El equipo propone cambiar el flujo. Nada cambia hasta que lo aceptes.',
        body: h('div', { class: 'wf-props' }, v.proposals.map((p) => h('div', { class: 'wf-prop' },
          h('div', { class: 'row', style: 'gap:8px' }, p.agent_id ? T().ui.avatar(p.agent_id, 'xs') : null, h('b', { class: 'grow ellipsis' }, (p.agent || 'El equipo') + (p.summary ? ': ' + p.summary : '')), h('span', { class: 'muted small' }, T().ago(p.at))),
          h('div', { class: 'wf-diff' }, p.diff.map((x) => h('div', { class: 'wf-d ' + x.kind }, icon(DIFF_ICON[x.kind] || 'edit', 12), h('span', { class: 'selectable' }, x.text)))),
          c.canAct ? h('div', { class: 'row', style: 'gap:6px' },
            ui.btn('Aceptar', { small: true, primary: true, icon: 'check', onclick: () => call('/proposals/' + p.id + '/accept', 'POST', {}, 'Flujo cambiado') }),
            ui.btn('Rechazar', { small: true, ghost: true, icon: 'x', onclick: () => call('/proposals/' + p.id + '/reject', 'POST', {}, 'Propuesta rechazada') })) : null))) });
    }

    function diagram(v) {
      if (v.steps.length < 2 || !T().vista) return null;
      const spec = { v: 1, blocks: [{ type: 'diagram.flow', props: { direction: 'LR',
        nodes: v.steps.map((s) => ({ id: 'p' + s.n, label: s.n + '. ' + s.name, sub: s.owner_name || '', tone: TONE[s.status] })),
        edges: v.steps.flatMap((s) => s.depends_on.map((id) => v.steps.find((x) => x.id === id)).filter(Boolean).map((x) => ({ from: 'p' + x.n, to: 'p' + s.n }))) } }] };
      const open = c.ui.open.has('wf-diagram');
      const slot = h('div', null, open ? T().vista.render(spec, { showTitle: false }) : null);
      return h('details', { class: 'card wf-diag', open, ontoggle: (e) => {
        if (e.target.open) { c.ui.open.add('wf-diagram'); if (!slot.firstChild) slot.append(T().vista.render(spec, { showTitle: false })); } else c.ui.open.delete('wf-diagram');
      } }, h('summary', null, icon('chev', 13), 'Ver como diagrama'), slot);
    }

    function stepRow(s, v, i) {
      const [label, tone] = STATUS[s.status] || [s.status, ''];
      const deps = s.depends_on.map((id) => v.steps.find((x) => x.id === id)).filter(Boolean);
      const move = (dir) => { const ids = v.steps.map((x) => x.id); const j = i + dir; [ids[i], ids[j]] = [ids[j], ids[i]]; call('/reorder', 'POST', { ids }); };
      return h('div', { class: 'wf-step s-' + s.status, 'data-id': s.id },
        h('div', { class: 'wf-shead' },
          h('span', { class: 'wf-n' }, String(s.n)),
          h('div', { class: 'grow', style: 'min-width:0' },
            h('div', { class: 'wf-sname selectable' }, s.name),
            h('div', { class: 'muted small ellipsis' }, [deps.length ? 'Después de ' + deps.map((x) => x.n).join(', ') : 'Puede empezar ya', s.ticket ? 'Tarea: ' + s.ticket.title : ''].filter(Boolean).join(' · '))),
          h('span', { class: 'wp-who' }, s.owner && s.owner !== 'persona' ? T().ui.avatar(s.owner, 'xs') : h('span', { class: 'wk-person sm' }, icon('person', 12)), h('span', { class: 'ellipsis' }, s.owner === 'persona' ? 'Persona' : s.owner_name || s.owner || 'Sin responsable')),
          T().ui.badge(label, tone, { dot: true }),
          c.canAct ? h('div', { class: 'wf-tools' },
            T().ui.iconBtn('up', { title: 'Subir', size: 14, onclick: () => i > 0 && move(-1) }),
            T().ui.iconBtn('down', { title: 'Bajar', size: 14, onclick: () => i < v.steps.length - 1 && move(1) }),
            T().ui.iconBtn('edit', { title: 'Editar el paso', size: 14, onclick: () => editStep(s, v) }),
            T().ui.iconBtn('trash', { title: 'Quitar el paso', size: 14, onclick: async () => { if (await T().confirm('¿Quitar el paso «' + s.name + '»? Los que iban después pasan a depender de lo que dependía este.', { ok: 'Quitar', danger: true })) call('/steps/' + s.id, 'DELETE', undefined, 'Paso quitado'); } })) : null),
        s.goal ? h('div', { class: 'small selectable wf-goal' }, s.goal) : null,
        h('div', { class: 'wf-grid small' },
          h('div', null, h('span', { class: 'muted' }, 'Fuentes'), s.sources.length ? h('div', { class: 'row wrap', style: 'gap:4px' }, s.sources.map((x) => h('span', { class: 'wf-chip' }, x))) : h('div', { class: 'muted' }, '—')),
          h('div', null, h('span', { class: 'muted' }, 'Entregable'), h('div', { class: 'selectable' }, s.output || '—')),
          h('div', null, h('span', { class: 'muted' }, 'Se da por hecho cuando'), h('div', { class: 'wf-checks' }, s.checks.length ? s.checks.map((k) => h('div', { class: 'wf-check' + (k.ok ? ' ok' : ''), title: k.why || '' }, icon(k.ok ? 'check' : 'clock', 12), h('span', null, critLabel(k.criterion)), k.why && !k.ok ? h('span', { class: 'muted' }, ' · ' + k.why) : null))
            : s.criteria.map((k) => h('div', { class: 'wf-check' }, icon('clock', 12), critLabel(k)))))),
        h('div', { class: 'row wrap', style: 'gap:6px' },
          s.ticket ? h('a', { class: 'small', onclick: () => c.openTask(s.ticket.id) }, 'Ver la tarea') : null,
          c.canAct && s.owner === 'persona' && !s.verified && s.ready ? T().ui.btn('Dar el paso por hecho', { small: true, primary: true, icon: 'check', onclick: async () => {
            const note = await T().ask('Qué has hecho o comprobado (queda como evidencia)', { multiline: true, ok: 'Dar por hecho' });
            if (note != null) call('/steps/' + s.id + '/confirm', 'POST', { note }, 'Paso dado por hecho');
          } }) : null));
    }

    function draw() {
      const v = c.flow;
      if (!v) { box.replaceChildren(T().ui.loading()); return; }
      if (!v.steps.length) {
        const tpl = v.templates.find((t) => t.id === v.suggested) || v.templates[0];
        box.replaceChildren(delivery, head(v), proposals(v) || '', T().ui.card({ body: T().ui.empty('Este proyecto todavía no tiene flujo',
          'Un flujo dice qué pasos hay, quién hace cada uno, con qué fuentes y cuándo está hecho. El equipo trabaja siguiéndolo y el progreso cuenta los pasos comprobados.',
          { icon: 'list', action: c.canAct ? h('div', { class: 'row wrap', style: 'gap:8px;justify-content:center' },
            tpl ? T().ui.btn('Usar «' + tpl.name + '»', { primary: true, icon: 'check', onclick: () => useTemplate(v, tpl.id) }) : null,
            T().ui.btn('Escribir los pasos', { ghost: true, icon: 'list', onclick: () => fromText(v) })) : null }) }));
        return;
      }
      box.replaceChildren(delivery, head(v), proposals(v) || '', diagram(v) || '', h('div', { class: 'wf-steps' }, v.steps.map((s, i) => stepRow(s, v, i))),
        h('div', { class: 'muted small' }, 'Si un agente ve que a un paso le falta algo, lo propone aquí arriba como mejora. Si no se puede hacer por falta de una herramienta, lo pide como mejora de herramienta.'));
    }

    draw();
    api(base).then((v) => { c.flow = v; draw(); }).catch((e) => { if (!c.flow) box.replaceChildren(T().ui.empty('No se ha podido cargar el flujo', e.message, { icon: 'list' })); });
    return box;
  }

  window.TM = window.TM || {};
  TM.workFlow = { view };
})();
