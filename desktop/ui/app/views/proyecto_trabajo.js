// Proyecto › encargos del equipo: cuando el IT Manager monta un equipo y reparte tareas, aquí se ve el encargo entero.
// TM.workView.list(root, ctx): los encargos del proyecto con su estado y progreso (y el acceso a los ajustes).
// TM.workView.detail(root, id, ctx): la ficha viva: cabecera (estado, progreso, siguiente paso, lo que te espera), Equipo,
// Tareas (lista o tablero), Reflexiones y hallazgos, Entregables y Actividad. Desde las tareas, los hallazgos, los
// entregables y la tarjeta de cada agente se le da las gracias, se marca «sigue así» o se le pide un ajuste.
// TM.workView.feedbackDialog(...) también lo usa la ficha del agente en Equipo.
(function () {
  const STATE_TONE = { planning: '', in_progress: 'blue', blocked: 'bad', waiting: 'warn', review: 'vio', done: 'ok' };
  const KIND = {
    resumen: { label: 'Resumen', many: 'Resúmenes', icon: 'bulb' },
    hallazgo: { label: 'Hallazgo', many: 'Hallazgos', icon: 'eye' },
    decision: { label: 'Decisión', many: 'Decisiones', icon: 'check' },
    riesgo: { label: 'Riesgo', many: 'Riesgos', icon: 'alert' },
    pregunta: { label: 'Pregunta abierta', many: 'Preguntas abiertas', icon: 'chat' },
    pendiente: { label: 'Pendiente', many: 'Pendientes', icon: 'list' },
    aprendizaje: { label: 'Aprendizaje', many: 'Aprendizajes', icon: 'memory' },
  };
  const LEVEL_TONE = { alto: 'bad', medio: 'warn', bajo: '' };
  const FB = {
    gracias: { label: 'Dar las gracias', short: 'Gracias', icon: 'heart', ok: 'Dar las gracias', ph: 'Qué te ha gustado (opcional). Por ejemplo: que contrastara la CMDB con la documentación.', sub: 'Lo tendrá en cuenta en sus próximos trabajos.' },
    sigue_asi: { label: 'Esto me gusta, sigue así', short: 'Sigue así', icon: 'star', ok: 'Guardar', ph: 'Qué quieres que siga haciendo (opcional).', sub: 'Pasa a «Lo que le gusta» en su ficha y entra en sus instrucciones.' },
    ajuste: { label: 'Ajustar', short: 'Ajustar', icon: 'tune', ok: 'Pedir el ajuste', ph: 'Qué quieres que haga distinto a partir de ahora. Por ejemplo: pon los riesgos al principio del informe.', sub: 'Lo aplicará a partir de ahora. Lo puedes cambiar o borrar en su ficha.' },
  };
  const COLS = [['todo', 'Por hacer'], ['in_progress', 'En marcha'], ['blocked', 'Bloqueado'], ['review', 'En revisión'], ['done', 'Terminado']];
  const colOf = (t) => (t.running || t.queued ? 'in_progress' : t.status === 'backlog' ? 'todo' : t.status);

  const when = (ms) => (ms ? TM.ago(ms) : '—');

  /** Ventana para reconocer o ajustar. target: { agent_id, agent, kind, target_kind, target_id, target_title, work_id }. Devuelve lo guardado o null. */
  function feedbackDialog(target) {
    const { h, ui, api } = TM;
    let kind = target.kind || 'gracias';
    const note = ui.textarea({ rows: 4, placeholder: FB[kind].ph });
    const hint = h('div', { class: 'muted small' }, FB[kind].sub);
    const seg = ui.chips(Object.entries(FB).map(([id, f]) => ({ id, label: f.short })), kind, (id) => { kind = id; note.placeholder = FB[id].ph; hint.textContent = FB[id].sub; });
    const about = target.target_title ? h('div', { class: 'wk-fb-about' }, TM.icon(target.target_kind === 'ticket' ? 'board' : target.target_kind === 'note' ? 'bulb' : 'doc', 14), h('span', { class: 'ellipsis' }, target.target_title)) : null;
    return TM.modal({
      title: (target.agent || 'El agente'),
      sub: 'Como a un compañero: lo que hace bien y lo que prefieres que haga distinto.',
      body: h('div', { class: 'col' }, about, seg, note, hint),
      actions: [{ label: 'Guardar', primary: true, run: async () => {
        const text = note.value.trim();
        if (kind === 'ajuste' && !text) throw new Error('Escribe qué quieres que haga distinto');
        const body = { agent_id: target.agent_id, kind, note: text, target_kind: target.target_kind || 'agent', target_id: target.target_id || '', target_title: target.target_title || '' };
        const saved = target.work_id ? await api('work/' + target.work_id + '/feedback', { method: 'POST', body }) : await api('feedback', { method: 'POST', body });
        TM.toast(kind === 'ajuste' ? (target.agent || 'El agente') + ' lo aplicará a partir de ahora' : (target.agent || 'El agente') + ' lo tendrá en cuenta', { kind: 'ok' });
        return saved;
      } }],
    });
  }

  /** Los tres botones (iconos) de reconocer y ajustar. */
  function fbButtons(base, { liked = false, onDone } = {}) {
    const { h } = TM;
    const b = (kind) => h('button', {
      class: 'wk-fb' + (kind !== 'ajuste' && liked && kind === 'gracias' ? ' on' : ''), type: 'button', title: FB[kind].label, 'aria-label': FB[kind].label,
      onclick: async (e) => { e.stopPropagation(); const r = await feedbackDialog({ ...base, kind }); if (r && onDone) onDone(r); },
    }, TM.icon(FB[kind].icon, 14));
    return h('span', { class: 'wk-fbs' }, b('gracias'), b('sigue_asi'), b('ajuste'));
  }

  function stateBadge(w) { return TM.ui.badge(w.label, STATE_TONE[w.state] || '', { dot: true }); }

  /* ---------------------------------------------------------------- lista */

  async function list(root, ctx, settings) {
    const { h, ui, api } = TM;
    const p = TM.project();
    if (!p) return settings(root, ctx);
    root.replaceChildren(ui.loading());
    let rows = [];
    try { rows = await api('work?project_id=' + encodeURIComponent(p.id)); } catch (e) { rows = []; }
    const head = ui.head(p.name, 'Los encargos del equipo: quién hace qué, en qué estado están y lo que van encontrando.',
      [ui.btn('Ajustes del proyecto', { icon: 'gear', onclick: () => TM.go('proyecto', 'ajustes') }),
        TM.isAdmin() ? ui.btn('Nuevo proyecto', { icon: 'plus', onclick: () => TM.go('proyecto', 'nuevo') }) : null]);
    const card = (w) => h('button', { class: 'wk-item', type: 'button', onclick: () => TM.go('proyecto', w.id) },
      h('div', { class: 'wk-item-top' },
        h('div', { class: 'grow' }, h('div', { class: 'wk-item-name ellipsis' }, w.name), h('div', { class: 'muted small ellipsis' }, w.goal || 'Sin objetivo escrito')),
        stateBadge(w)),
      h('div', { class: 'wk-prog' }, ui.bar(w.progress / 100, w.state === 'done' ? 'var(--ok)' : null), h('span', { class: 'muted small' }, w.progress + '%')),
      h('div', { class: 'row', style: 'gap:8px' },
        h('div', { class: 'wk-faces' }, (w.team || []).slice(0, 6).map((a) => ui.avatar(a.id, 'sm'))),
        h('span', { class: 'muted small grow ellipsis' }, (w.counts.total === 1 ? '1 tarea' : w.counts.total + ' tareas') + ' · ' + w.counts.done + ' terminadas'),
        w.waiting_you ? ui.badge(w.waiting_you === 1 ? 'Te espera 1 cosa' : 'Te esperan ' + w.waiting_you, 'warn') : null,
        h('span', { class: 'muted small' }, when(w.last_activity))));
    root.replaceChildren(head,
      rows.length
        ? h('div', { class: 'wk-list' }, rows.map(card))
        : ui.card({ body: ui.empty('Todavía no hay encargos de equipo', 'Pídele al IT Manager en la conversación que monte un equipo para algo (un estudio, una migración, un diseño). En cuanto apruebes su plan, el encargo aparece aquí con su equipo, sus tareas y lo que vayan encontrando.', {
          icon: 'team', action: h('div', { class: 'row' }, ui.btn('Ir a la conversación', { primary: true, icon: 'chat', onclick: () => TM.go('conversacion') }), ui.btn('Ajustes del proyecto', { ghost: true, icon: 'gear', onclick: () => TM.go('proyecto', 'ajustes') })) }) }));
    ctx.onChange(() => { if (location.hash === '#/proyecto') TM.refresh(); });
  }

  /* ---------------------------------------------------------------- ficha */

  async function detail(root, id, ctx) {
    const { h, ui, api, icon } = TM;
    let d = null, tab = 'resumen', taskView = sessionStorage.getItem('teamit.wk.tasks') || 'lista';
    let noteFilter = 'todo', noteAgent = '';
    root.replaceChildren(ui.loading());
    const box = h('div', { class: 'wk' });
    const P = () => TM.workPanel;
    // Contexto que comparten las pestañas del panel (proyecto_panel.js): el detalle vivo, acciones y estado de la pantalla.
    const c = {
      get d() { return d; }, get canAct() { return !!d.can_edit; }, get canFeedback() { return !!d.can_feedback; },
      reload: () => reload(), repaint: () => paint(), openTask: (tid) => openTask(tid), openDoc: (x) => openDoc(x),
      setTab: (id) => { tab = id; paint(); if (document.getElementById('main')) document.getElementById('main').scrollTop = 0; },
      fbButtons, fbBase: (a, e) => fbBase(a, e), ui: { open: new Set(), sel: {}, impFilter: 'todas', boardFilter: 'todas', boardAgent: '', dockOpen: false },
    };
    let dock = null;

    async function load() {
      try { d = await api('work/' + encodeURIComponent(id)); } catch (e) {
        root.replaceChildren(ui.head('Proyecto'), ui.card({ body: ui.empty(e.status === 404 ? 'Este encargo no existe o no tienes acceso' : 'No se ha podido cargar', e.status === 404 ? null : e.message, { icon: 'flag', action: ui.btn('Volver a los encargos', { onclick: () => TM.go('proyecto') }) }) }));
        return false;
      }
      return true;
    }
    // Al volver a leer el encargo, también la conversación abierta (los mensajes nuevos se añaden sin mover el scroll).
    const reload = async () => {
      if (!(await load())) return;
      paint();
      if (c.chat && !c.chat.busy) c.chat.load();
      const p = c.ui.chatWith && c.privChats && c.privChats[c.ui.chatWith];
      if (p && !p.busy) p.load();
    };
    const fbBase = (agentId, extra = {}) => ({ agent_id: agentId, agent: (TM.agent(agentId) || {}).name || agentId, work_id: d.id, ...extra });

    function header() {
      const meta = [
        ['Cliente', d.client || '—'],
        ['Empezó', d.started_at ? TM.date(d.started_at) : '—'],
        ['Última actividad', when(d.last_activity)],
        ['Lo pidió', d.created_by || '—'],
        ['En', d.project.name],
      ];
      const waiting = d.waiting.length && tab !== 'resumen' && tab !== 'panel'
        ? h('div', { class: 'wk-wait' }, h('div', { class: 'wk-wait-h' }, icon('bell', 15), h('b', null, d.waiting.length === 1 ? 'Te espera 1 cosa' : 'Te esperan ' + d.waiting.length + ' cosas')),
          h('div', { class: 'list' }, d.waiting.map((x) => h('div', { class: 'li click', onclick: () => { location.hash = x.link; } },
            icon(x.kind === 'aprobacion' ? 'check' : 'chat', 14), h('div', { class: 'grow ellipsis' }, x.title), h('span', { class: 'muted small' }, x.agent), icon('chev', 13)))))
        : null;
      const goal = h('div', { class: 'wk-goal selectable' }, d.goal || 'Sin objetivo escrito.');
      return h('div', { class: 'card wk-head' },
        h('div', { class: 'row wk-crumb' }, h('a', { onclick: () => TM.go('proyecto') }, icon('back', 13), 'Encargos de ' + d.project.name),
          h('span', { class: 'grow' }),
          d.conversation_id ? ui.btn('Abrir la conversación', { small: true, ghost: true, icon: 'chat', onclick: () => TM.go('conversacion', d.conversation_id) }) : null,
          d.can_edit ? ui.iconBtn('edit', { title: 'Cambiar el nombre, el cliente o el objetivo', onclick: edit }) : null),
        h('div', { class: 'wk-title' }, h('h1', { class: 'selectable' }, d.name), stateBadge(d)),
        goal,
        h('div', { class: 'wk-headgrid' },
          h('div', { class: 'col', style: 'gap:8px' },
            h('div', { class: 'wk-prog lg' }, ui.bar(d.progress / 100, d.state === 'done' ? 'var(--ok)' : null), h('b', null, d.progress + '%')),
            h('div', { class: 'wk-counts muted small' }, [
              d.counts.total + (d.counts.total === 1 ? ' tarea' : ' tareas'), d.counts.done + ' terminadas',
              d.counts.in_progress ? d.counts.in_progress + ' en marcha' : '', d.counts.review ? d.counts.review + ' en revisión' : '',
              d.counts.blocked ? d.counts.blocked + ' bloqueadas' : '', d.counts.todo ? d.counts.todo + ' por hacer' : '',
            ].filter(Boolean).join(' · ')),
            d.delivery && TM.workDelivery ? TM.workDelivery.strip(d)
              : h('div', { class: 'wk-next' }, icon('send', 14), h('span', null, h('b', null, 'Siguiente paso: '), d.next_step))),
          h('dl', { class: 'wk-meta' }, meta.map(([k, v]) => [h('dt', null, k), h('dd', { class: 'ellipsis' }, v)]))),
        waiting);
    }

    async function edit() {
      const v = await TM.form({ title: 'Encargo', ok: 'Guardar', fields: [
        { name: 'name', label: 'Nombre', value: d.name, required: true },
        { name: 'client', label: 'Cliente', value: d.client },
        { name: 'goal', label: 'Objetivo', type: 'textarea', value: d.goal },
        { name: 'archived', label: 'Archivado (deja de salir en la lista)', type: 'checkbox', value: !!d.archived_at },
      ] });
      if (!v) return;
      await api('work/' + d.id, { method: 'PATCH', body: v });
      TM.toast('Guardado', { kind: 'ok' });
      reload();
    }

    /* equipo */
    function team() {
      const cards = d.team.map((m) => h('div', { class: 'wk-member' },
        h('div', { class: 'row', style: 'gap:10px;align-items:flex-start' }, ui.avatar(m.id, 'lg'),
          h('div', { class: 'grow' },
            h('a', { class: 'wk-mname ellipsis', onclick: () => TM.go('equipo', m.id), title: 'Ver la ficha de ' + m.name }, m.name),
            h('div', { class: 'muted small ellipsis' }, m.title)),
          m.lead ? ui.badge('Coordina', 'ac') : null),
        h('div', { class: 'wk-role' }, m.role || '—'),
        h('div', { class: 'wk-doing' + (m.now ? ' on' : '') }, m.now ? h('span', { class: 'spinner team-spin' }) : icon(m.queued ? 'clock' : m.open ? 'board' : 'check', 13), h('span', { class: 'ellipsis' }, m.doing || '—')),
        m.tasks.length ? h('div', { class: 'wk-mtasks' }, m.tasks.slice(0, 4).map((t) => h('div', { class: 'wk-mtask', title: t.title, onclick: () => openTask(t.id) },
          h('span', { class: 'wk-sdot s-' + t.status }), h('span', { class: 'ellipsis' }, (t.kind === 'consulta' && !/^consulta/i.test(t.title) ? 'Consulta: ' : '') + t.title))),
        m.tasks.length > 4 ? h('div', { class: 'muted small' }, '+' + (m.tasks.length - 4) + ' más') : null) : null,
        h('div', { class: 'wk-mfoot' },
          h('span', { class: 'muted small grow' }, m.tasks.length ? m.done + ' de ' + m.tasks.length + ' terminadas' : ''),
          m.liked ? h('span', { class: 'wk-liked', title: 'Reconocimientos' }, icon('heart', 12), String(m.liked)) : null,
          d.can_feedback ? fbButtons(fbBase(m.id, { target_kind: 'agent', target_title: '' }), { onDone: reload }) : null)));
      const people = d.people.map((p) => h('div', { class: 'wk-member person' },
        h('div', { class: 'row', style: 'gap:10px' }, h('span', { class: 'wk-person' }, icon('person', 18)),
          h('div', { class: 'grow' }, h('div', { class: 'wk-mname' }, p.name), h('div', { class: 'muted small' }, 'Persona'))),
        h('div', { class: 'wk-role' }, p.role),
        h('div', { class: 'wk-doing' }, icon(d.waiting.length ? 'bell' : 'check', 13), h('span', null, d.waiting.length ? (d.waiting.length === 1 ? 'Tiene 1 cosa pendiente' : 'Tiene ' + d.waiting.length + ' cosas pendientes') : 'Nada pendiente'))));
      return h('div', { class: 'wk-team' }, cards, people);
    }

    /* tareas */
    function taskRow(t, depth) {
      const deps = t.depends_on.map((x) => d.tasks.find((y) => y.id === x)).filter(Boolean);
      const kindLbl = t.kind === 'consulta' ? 'Consulta de ' + (t.asked_by || 'otro agente') : t.kind === 'delegada' ? 'Delegada' : null;
      const more = h('div', { class: 'wk-tmore', hidden: true },
        t.result ? h('div', { class: 'selectable' }, t.result) : h('div', { class: 'muted' }, t.status === 'done' ? 'Sin resumen.' : 'Todavía sin resultado.'),
        deps.length ? h('div', { class: 'muted small' }, (t.waits_on.length ? 'Espera la respuesta de: ' : 'Depende de: ') + deps.map((x) => '«' + x.title + '» (' + x.assignee + ')').join(', ')) : null,
        h('div', { class: 'row wrap', style: 'gap:6px' }, ui.btn('Abrir en el tablero', { small: true, ghost: true, icon: 'board', onclick: () => TM.go('tablero', t.id) }),
          d.can_feedback && t.assignee_id ? fbButtons(fbBase(t.assignee_id, { target_kind: 'ticket', target_id: t.id, target_title: t.title }), { liked: t.liked, onDone: reload }) : null));
      const row = h('div', { class: 'wk-task', 'data-id': t.id, style: depth ? '--d:' + depth : null },
        h('div', { class: 'wk-trow', onclick: () => { more.hidden = !more.hidden; row.classList.toggle('open', !more.hidden); } },
          t.running ? h('span', { class: 'spinner team-spin' }) : h('span', { class: 'wk-sdot s-' + t.status }),
          h('div', { class: 'grow', style: 'min-width:0' },
            h('div', { class: 'ellipsis wk-ttitle' }, t.title),
            h('div', { class: 'muted small ellipsis' }, [kindLbl, t.started_at ? 'Empezó ' + TM.ago(t.started_at) : 'Sin empezar', t.ended_at ? 'terminó ' + TM.ago(t.ended_at) : '', t.result ? t.result : ''].filter(Boolean).join(' · '))),
          t.liked ? h('span', { class: 'wk-liked', title: 'Le has dado las gracias' }, icon('heart', 12)) : null,
          t.assignee_id ? h('span', { class: 'wk-owner' }, ui.avatar(t.assignee_id, 'sm'), h('span', { class: 'ellipsis' }, t.assignee)) : h('span', { class: 'muted small' }, 'Sin asignar'),
          ui.status(t.running ? 'in_progress' : t.status)),
        more);
      return row;
    }
    function tasks() {
      const seg = ui.chips([{ id: 'lista', label: 'Lista' }, { id: 'tablero', label: 'Tablero' }], taskView, (v) => { taskView = v; sessionStorage.setItem('teamit.wk.tasks', v); paint(); });
      let body;
      if (taskView === 'tablero') {
        body = h('div', { class: 'wk-board' }, COLS.map(([c, label]) => {
          const ts = d.tasks.filter((t) => colOf(t) === c);
          return h('div', { class: 'wk-bcol' }, h('div', { class: 'wk-bh' }, h('span', { class: 'wk-sdot s-' + c }), h('b', null, label), h('span', { class: 'team-count' }, String(ts.length))),
            ts.map((t) => h('div', { class: 'wk-bcard', onclick: () => openTask(t.id) },
              h('div', { class: 'wk-bt' }, t.title),
              h('div', { class: 'row', style: 'gap:6px' }, ui.avatar(t.assignee_id || '?', 'sm'), h('span', { class: 'muted small ellipsis grow' }, t.assignee || 'Sin asignar'), t.running ? h('span', { class: 'spinner team-spin' }) : null))));
        }));
      } else {
        const kids = (pid) => d.tasks.filter((t) => t.parent_id === pid);
        const out = [];
        const walk = (t, depth) => { out.push(taskRow(t, depth)); for (const k of kids(t.id)) walk(k, Math.min(depth + 1, 3)); };
        const roots = d.tasks.filter((t) => !t.parent_id || !d.tasks.some((x) => x.id === t.parent_id));
        for (const r of roots) walk(r, 0);
        body = h('div', { class: 'wk-tasks' }, out.length ? out : ui.empty('Sin tareas todavía', null, { icon: 'board' }));
      }
      return h('div', { class: 'col' }, h('div', { class: 'row' }, h('span', { class: 'muted small grow' }, 'Cada tarea con quién la hace, en qué estado está y su resultado. Pulsa una para ver más.'), seg), body);
    }
    function openTask(tid) {
      tab = 'tareas'; taskView = 'lista'; sessionStorage.setItem('teamit.wk.tab', tab); paint();
      const el = box.querySelector('.wk-task[data-id="' + tid + '"]');
      if (el) { el.querySelector('.wk-trow').click(); el.scrollIntoView({ block: 'center' }); }
    }

    /* reflexiones y hallazgos */
    function insights() {
      const kinds = ['todo', ...Object.keys(KIND).filter((k) => d.insights.some((n) => n.kind === k))];
      const agents = [...new Map(d.insights.filter((n) => n.agent_id).map((n) => [n.agent_id, n.agent])).entries()];
      const chips = ui.chips(kinds.map((k) => ({ id: k, label: k === 'todo' ? 'Todo' : KIND[k].many })), noteFilter, (v) => { noteFilter = v; paint(); });
      const sel = ui.select([['', 'Todos los agentes'], ...agents], noteAgent, { onchange: (v) => { noteAgent = v; paint(); } });
      const shown = d.insights.filter((n) => (noteFilter === 'todo' || n.kind === noteFilter) && (!noteAgent || n.agent_id === noteAgent));
      const item = (n) => h('div', { class: 'wk-note k-' + n.kind },
        h('span', { class: 'wk-nicon' }, icon(KIND[n.kind]?.icon || 'spark', 15)),
        h('div', { class: 'grow', style: 'min-width:0' },
          h('div', { class: 'row', style: 'gap:6px' }, h('span', { class: 'wk-nkind' }, KIND[n.kind]?.label || n.kind), n.level ? ui.badge(n.level, LEVEL_TONE[n.level] || '') : null),
          n.title ? h('div', { class: 'wk-ntitle selectable' }, n.title) : null,
          n.body ? h('div', { class: 'wk-nbody selectable' }, n.body) : null,
          h('div', { class: 'wk-nmeta muted small' }, n.agent_id ? ui.avatar(n.agent_id, 'xs') : null, h('span', { class: 'ellipsis' }, [n.agent, n.task ? '«' + n.task + '»' : '', TM.ago(n.at)].filter(Boolean).join(' · ')))),
        d.can_feedback && n.agent_id ? fbButtons(fbBase(n.agent_id, { target_kind: 'note', target_id: n.id, target_title: n.title || n.body }), { liked: n.liked, onDone: reload }) : null);
      return h('div', { class: 'col' },
        h('div', { class: 'row wrap wk-filters' }, chips, h('span', { class: 'grow' }), sel),
        h('div', { class: 'muted small' }, 'Lo que los agentes escriben como resultado: resúmenes, hallazgos, decisiones, riesgos y preguntas abiertas. No es su razonamiento interno.'),
        shown.length ? h('div', { class: 'wk-notes' }, shown.map(item)) : ui.empty('Todavía no hay nada aquí', 'En cuanto un agente entregue su trabajo, lo que cuente aparece aquí.', { icon: 'bulb' }));
    }

    /* entregables */
    async function openDoc(x) {
      let doc;
      try { doc = await api('work/' + d.id + '/docs/' + x.run_id); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
      TM.modal({ title: doc.title, sub: (x.agent ? x.agent + ' · ' : '') + doc.task + (doc.at ? ' · ' + TM.datetime(doc.at) : ''), wide: true, body: h('div', { class: 'wk-doc' }, ui.md(doc.body)), actions: [{ label: 'Cerrar', run: () => true }], cancel: false });
    }
    function deliverables() {
      const IC = { documento: 'doc', diseno: 'design', cambio: 'refresh' };
      const LB = { documento: 'Documento', diseno: 'Diseño (hub)', cambio: 'Cambio hecho' };
      const links = P().linksSection(c);
      if (!d.deliverables.length) return h('div', { class: 'col' }, ui.empty('Todavía no hay entregables', 'Los documentos que escriban, los diseños del hub y los cambios que hagan aparecerán aquí.', { icon: 'doc' }), links);
      return h('div', { class: 'col' }, links, h('div', { class: 'list wk-dels' }, d.deliverables.map((x) => h('div', { class: 'li wk-del' },
        h('span', { class: 'wk-nicon' }, icon(IC[x.kind] || 'doc', 15)),
        h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, x.title),
          h('div', { class: 'muted small ellipsis' }, [LB[x.kind], x.sub, x.agent, when(x.at)].filter(Boolean).join(' · '))),
        x.liked ? h('span', { class: 'wk-liked', title: 'Le has dado las gracias' }, icon('heart', 12)) : null,
        x.kind === 'documento' ? ui.btn('Abrir', { small: true, icon: 'eye', onclick: () => openDoc(x) }) : x.link ? ui.btn('Ver', { small: true, ghost: true, icon: 'chev', onclick: () => { location.hash = x.link; } }) : null,
        d.can_feedback && x.agent_id ? fbButtons(fbBase(x.agent_id, { target_kind: 'deliverable', target_id: x.id, target_title: x.title }), { liked: x.liked, onDone: reload }) : null))));
    }

    /* actividad */
    function activity() {
      if (!d.feed.length) return ui.empty('Sin actividad todavía', null, { icon: 'activity' });
      return h('div', { class: 'wk-feed' }, d.feed.map((x) => h('div', { class: 'wk-fi k-' + x.kind },
        x.agent_id ? ui.avatar(x.agent_id, 'sm') : h('span', { class: 'wk-person sm' }, icon('person', 13)),
        h('div', { class: 'grow', style: 'min-width:0' }, h('span', { class: 'wk-fwho' }, x.who), ' ', h('span', { class: x.kind === 'acuse' || x.kind === 'coordinacion' ? 'wk-ack' : '' }, x.text)),
        h('span', { class: 'muted small wk-ftime', title: TM.datetime(x.at) }, TM.ago(x.at)))));
    }

    /** Lo que la persona estaba escribiendo (campos data-keep) y dónde tenía el cursor: se conserva al repintar. */
    function snapshot() {
      const out = { vals: {}, focus: null };
      for (const el of box.querySelectorAll('[data-keep]')) {
        if (el.closest('.wp-dock')) continue;
        out.vals[el.dataset.keep] = el.value;
        if (el === document.activeElement) out.focus = { key: el.dataset.keep, s: el.selectionStart, e: el.selectionEnd };
      }
      return out;
    }
    function restore(snap) {
      for (const el of box.querySelectorAll('[data-keep]')) {
        if (el.closest('.wp-dock')) continue;
        const v = snap.vals[el.dataset.keep];
        if (v != null && v !== '' && !el.value) el.value = v;
        if (snap.focus && snap.focus.key === el.dataset.keep) { try { el.focus(); el.setSelectionRange(snap.focus.s, snap.focus.e); } catch (e) { /* sin selección */ } }
      }
    }
    const typing = () => { const a = document.activeElement; return !!(a && box.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && !a.closest('.wp-dock') && (a.value || '').length); };

    function paint() {
      if (!d) return;
      const wait = d.summary.depends.length;
      const tabs = [
        { id: 'resumen', label: 'Resumen', count: wait || '' },
        { id: 'panel', label: 'Hallazgos y decisiones', count: d.panel.decisiones.length + d.panel.necesitan.length || '' },
        { id: 'flujo', label: 'Flujo', count: d.flow && d.flow.steps.length ? d.flow.steps.filter((s) => s.verified).length + '/' + d.flow.steps.length : '' },
        { id: 'tablero', label: 'Tablero', count: d.tasks.length },
        { id: 'tareas', label: 'Tareas', count: d.tasks.length },
        { id: 'conversacion', label: 'Conversación', count: '' },
        { id: 'equipo', label: 'Equipo', count: d.team.length + d.people.length },
        { id: 'entregables', label: 'Entregables', count: d.deliverables.length },
        { id: 'conectores', label: 'Conectores', count: '' },
        { id: 'hallazgos', label: 'Reflexiones', count: d.insights.length },
        { id: 'actividad', label: 'Actividad', count: '' },
      ];
      const scroller = document.getElementById('main');
      const y = scroller ? scroller.scrollTop : 0;
      const snap = snapshot();
      const body = h('div', { class: 'wk-body' });
      const seq = (paint.n = (paint.n || 0) + 1);
      // Las conversaciones se reutilizan (no se vuelven a crear): al volver a colocarlas recuperan su scroll.
      const put = (node) => { if (seq === paint.n) { body.replaceChildren(node); restore(snap); if (scroller) scroller.scrollTop = y; if (c.chatViews) c.chatViews.forEach((v) => v.reattach()); } };
      if (!c.chat) c.chat = P().chatState(c), c.chat.load();
      if (!dock) dock = P().dock(c);
      const sync = () => (tab === 'resumen' ? P().resumen(c) : tab === 'panel' ? P().panel(c) : tab === 'tablero' ? P().board(c) : tab === 'tareas' ? tasks() : tab === 'conversacion' ? P().chat(c) : tab === 'flujo' ? TM.workFlow.view(c)
        : tab === 'hallazgos' ? insights() : tab === 'entregables' ? deliverables() : tab === 'actividad' ? activity() : tab === 'conectores' ? null : team());
      const tabsEl = ui.tabs(tabs, tab, (v) => { tab = v; paint(); });
      box.replaceChildren(header(), tabsEl, body, tab === 'conversacion' ? null : dock);
      // Al entrar en la conversación, las pestañas suben arriba del todo: la lista y el compositor caben enteros a 1366×768.
      if (tab === 'conversacion' && paint.last !== 'conversacion') requestAnimationFrame(() => { if (tabsEl.isConnected) tabsEl.scrollIntoView({ block: 'start' }); });
      paint.last = tab;
      if (!root.contains(box)) root.replaceChildren(box);
      if (tab === 'conectores') { body.replaceChildren(ui.loading()); P().connectors(c).then(put); } else put(sync());
    }

    if (!(await load())) return;
    paint();
    // En vivo: cada cambio en Teamit (y cada 15 s por si acaso) vuelve a leer el encargo, sin perder la pestaña ni el scroll.
    let t = null;
    const soon = () => { clearTimeout(t); t = setTimeout(() => { if (!document.querySelector('.modal-wrap') && !box.querySelector('.wk-task.open') && !typing() && !(c.chat && c.chat.busy)) reload(); }, 600); };
    ctx.onChange(soon);
    ctx.poll(soon, 15000);
  }

  TM.workView = { list, detail, feedbackDialog, FB };
})();
