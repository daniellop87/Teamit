// Hoy: de un vistazo, lo que te espera, lo que está en marcha, la carga del equipo, las próximas reuniones y el estado del proyecto.
// Es la pantalla de referencia del estilo: cabecera, una barra para pedir, dos columnas y tarjetas sobrias.
TM.view('hoy', {
  title: 'Hoy', icon: 'home', order: 1, wide: true,
  async render(root, _param, ctx) {
    const { h, ui, api, state, icon } = TM;
    const p = TM.project();
    const [box, tickets, audit] = await Promise.all([
      api('inbox?open=1'),
      p ? api('tickets?project_id=' + encodeURIComponent(p.id)).catch(() => []) : [],
      p ? api('projects/' + p.id + '/audit').catch(() => null) : null,
    ]);
    // Panel del día: solo datos (tareas, avisos, recordatorios, visitas, horas), sin IA.
    const dayPanel = TM.panel ? await api('panels/today' + (p ? '?project_id=' + encodeURIComponent(p.id) : '')).then((r) => r.panel).catch(() => null) : null;
    const me = state.me || {};
    const hour = new Date().getHours();
    const hello = hour < 7 ? 'Buenas noches' : hour < 14 ? 'Buenos días' : hour < 21 ? 'Buenas tardes' : 'Buenas noches';
    const c = box.counts || {};
    const pulse = [
      c.urgent ? c.urgent + (c.urgent === 1 ? ' urgente' : ' urgentes') : '',
      c.questions ? c.questions + (c.questions === 1 ? ' pregunta' : ' preguntas') : '',
      (c.waiting || 0) - (c.urgent || 0) - (c.questions || 0) > 0 ? ((c.waiting - (c.urgent || 0) - (c.questions || 0)) + ' te esperan') : '',
      box.running.length ? box.running.length + ' en marcha' : '',
    ].filter(Boolean).join(' · ') || 'Todo tranquilo. El equipo vigila por ti.';

    // Pedir algo: escribe o habla.
    const q = h('input', { class: 'ask-input', placeholder: 'Pide algo al IT Manager…', 'aria-label': 'Pide algo al IT Manager',
      onkeydown: (e) => { if (e.key === 'Enter' && q.value.trim()) TM.askManager(q.value.trim()); } });
    const askBar = h('div', { class: 'ask-bar' }, icon('spark', 18), q,
      h('button', { class: 'voice-btn', title: 'Hablar', onclick: () => TM.listen() }, icon('mic', 15, 2.1)),
      ui.btn('Preguntar', { primary: true, onclick: () => q.value.trim() ? TM.askManager(q.value.trim()) : q.focus() }));

    const items = (box.items || []);
    const meetings = items.filter((i) => i.kind === 'meeting');
    const waiting = items.filter((i) => i.kind !== 'meeting' && i.severity !== 'info' && !i.quiet);
    const review = items.filter((i) => i.kind !== 'meeting' && i.kind !== 'gestion' && i.severity === 'info');

    const waitCol = h('div', { class: 'ix ix-grid' });
    if (!waiting.length) waitCol.append(ui.card({ body: ui.empty('Nada te espera', 'Cuando el equipo necesite algo de ti, aparecerá aquí y te levantará la mano.', { icon: 'check' }) }));
    // El título abre el detalle: el aviso en la Bandeja o la tarea en el tablero.
    const openOf = (it) => (it.kind === 'notice' || it.kind === 'meeting' ? () => TM.go('bandeja', it.id) : it.ticket_id ? () => TM.go('tablero', it.ticket_id) : null);
    for (const it of waiting.slice(0, 8)) waitCol.append(h('div', { class: 'card item-card' + (it.severity === 'urgent' ? ' inbox-v-urgent' : '') }, Inbox.render(it, { compact: true, view: () => TM.go('bandeja'), open: openOf(it), onDone: (label) => TM.done(label || 'Hecho') })));
    if (waiting.length > 8) waitCol.append(ui.btn('Ver las ' + waiting.length, { ghost: true, onclick: () => TM.go('bandeja') }));

    const right = h('div', { class: 'col', style: 'gap:14px' });
    // Administradores: si el equipo no está listo para trabajar solo, un aviso con el botón para prepararlo.
    const prep = TM.equipoListo ? await TM.equipoListo.banner().catch(() => null) : null;
    if (prep) right.append(prep);
    // Mi tiempo: lo de hoy, en pequeño (solo si hay algo registrado).
    // Recordatorios: lo de hoy y lo vencido, en pequeño.
    const remCard = TM.remindersToday ? await TM.remindersToday().catch(() => null) : null;
    if (remCard) right.append(remCard);
    const timeCard = TM.timeToday ? await TM.timeToday().catch(() => null) : null;
    if (timeCard) right.append(timeCard);
    if (meetings.length) {
      right.append(ui.card({ title: 'Próximas reuniones', icon: 'calendar', body: h('div', { class: 'list' }, meetings.slice(0, 4).map((m) => h('div', { class: 'li click', onclick: () => TM.go('bandeja') },
        h('div', { class: 'meet-time' + (m.soon ? ' soon' : '') }, Inbox.until(m.starts_at)),
        h('div', { class: 'grow' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, m.title), h('div', { class: 'muted small ellipsis' }, m.from || m.ask || ''))))) }));
    }
    right.append(ui.card({ title: 'En marcha', icon: 'bolt', right: box.running.length ? ui.badge(String(box.running.length), 'ac') : null,
      body: box.running.length ? h('div', { class: 'list' }, box.running.slice(0, 8).map((r) => h('div', { class: 'li click', onclick: () => TM.go('tablero', r.ticket_id) },
        ui.avatar(r.who, 'sm'), h('div', { class: 'grow ellipsis' }, r.title), r.status === 'running' ? h('span', { class: 'spinner', style: 'width:12px;height:12px' }) : ui.badge('En cola')))) :
        h('div', { class: 'muted' }, 'Nadie está trabajando ahora mismo.') }));

    if (p) {
      const by = (s) => tickets.filter((t) => s.includes(t.status)).length;
      const open = by(['todo', 'in_progress', 'review', 'blocked', 'backlog']);
      right.append(ui.card({ title: p.name, sub: 'Proyecto actual', icon: 'flag', right: ui.btn('Ajustes', { small: true, ghost: true, onclick: () => TM.go('proyecto', 'ajustes') }), body: h('div', { class: 'col' },
        h('div', { class: 'grid g3' },
          h('div', null, h('div', { class: 'muted small' }, 'Abiertas'), h('div', { class: 'big' }, String(open))),
          h('div', null, h('div', { class: 'muted small' }, 'En revisión'), h('div', { class: 'big' }, String(by(['review'])))),
          h('div', null, h('div', { class: 'muted small' }, 'Bloqueadas'), h('div', { class: 'big', style: by(['blocked']) ? 'color:var(--bad)' : null }, String(by(['blocked']))))),
        h('div', { class: 'row wrap', style: 'gap:6px' },
          ui.badge('Autonomía: ' + ({ consultar: 'solo consultan', proponer: 'piden permiso', confiar: 'confías en lo sencillo', autonomo: 'actúan solos' }[p.autonomy] || p.autonomy), p.autonomy === 'autonomo' ? 'warn' : 'blue'),
          audit && audit.project && audit.project.audit_status === 'pending' ? ui.badge('Sin auditar', 'warn') : null),
      ) }));
      if (audit && audit.project && audit.project.audit_status === 'pending') {
        right.append(ui.notice('Este proyecto está sin auditar: los agentes no harán trabajo normal hasta completar la auditoría inicial o eximirla.', 'warn', { icon: 'audit', action: ui.btn('Auditar', { small: true, onclick: () => TM.go('auditoria') }) }));
      }
    } else if (TM.isAdmin()) {
      right.append(ui.notice('Todavía no hay ningún proyecto. Todo el trabajo va dentro de uno (un cliente, una sede, un sistema).', 'blue', { action: ui.btn('Crear proyecto', { small: true, primary: true, onclick: () => TM.go('proyecto', 'nuevo') }) }));
    }
    if (review.length) {
      right.append(ui.card({ title: 'Para revisar', icon: 'check', right: ui.badge(String(review.length)), body: h('div', { class: 'list' }, review.slice(0, 5).map((r) => h('div', { class: 'li click', onclick: () => r.ticket_id ? TM.go('tablero', r.ticket_id) : TM.go('bandeja') },
        ui.avatar(r.who, 'sm'), h('div', { class: 'grow ellipsis' }, r.title), h('span', { class: 'muted small' }, TM.ago(r.created_at))))) }));
    }

    // «Lo importante ahora»: la vista que compone la IA con piezas del catálogo (o la sencilla, sin IA) a partir de un
    // resumen de la situación (app/adaptive.js, src/vista_adaptive.js). Si ya enseña la carga del equipo, «Equipo ahora»
    // queda en una línea (se despliega con «Ver detalle») para no decir lo mismo dos veces.
    const covers = (r) => !!(r && r.covers && r.covers.team);
    const team = TM.teamLoad ? TM.teamLoad.widget({ compact: covers(TM.adaptive && TM.adaptive.last('hoy')) }) : null;
    const adaptive = TM.adaptive ? TM.adaptive.box('hoy', { onResult: (r) => { if (team && team.setCompact) team.setCompact(covers(r)); } }) : null;

    root.replaceChildren(
      h('div', { class: 'hello' }, h('div', { class: 'muted small date' }, new Date().toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })),
        h('h1', null, hello + ', ' + (me.username || '')), h('div', { class: 'pulse-line' }, h('span', { class: 'pdot' + (c.urgent ? ' urgent' : c.waiting ? ' wait' : box.running.length ? ' busy' : '') }), pulse)),
      askBar,
      // Sesión de Claude caducada: una sola tarjeta, solo para quien puede arreglarlo; el equipo espera en pausa.
      TM.claudeAuth ? TM.claudeAuth.notice() : null,
      adaptive,
      dayPanel ? h('div', { class: 'today-panel' }, TM.panel.box({ panel: dayPanel, source: 'agente', title: 'Panel del día' })) : null,
      // Equipo ahora: la carga del equipo en Gestión (pieza propia, se refresca sola; ver app/teamload.js).
      team,
      h('div', { class: 'today' }, h('div', null, ui.section('Te espera', h('div', { class: 'row', style: 'gap:6px' }, c.gestion ? ui.btn('Gestión · ' + c.gestion, { small: true, ghost: true, icon: 'ticket', title: 'Te esperan en Gestión', onclick: () => TM.go('te-esperan') }) : null, waiting.length ? ui.btn('Bandeja', { small: true, ghost: true, icon: 'inbox', onclick: () => TM.go('bandeja') }) : null)), waitCol), h('div', null, ui.section('El equipo'), right)),
    );
    ctx.onChange(() => TM.refresh());
    ctx.poll(() => { if (!document.querySelector('.item input:focus')) TM.refresh(); }, 60000);
  },
});
