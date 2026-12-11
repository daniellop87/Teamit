// Tablero: lo que ve el equipo (avisos) y el trabajo encargado (tareas) en columnas, de izquierda a derecha.
// Las tarjetas se arrastran entre columnas (con el ratón, sin depender del arrastre del sistema) y llevan a mano
// la siguiente acción. La ficha de cada tarea se abre en el panel lateral (#/tablero/<id>).
TM.view('tablero', {
  title: 'Tablero', icon: 'board', group: '', order: 4, wide: true,
  async render(root, param, ctx) {
    const { h, ui, api, icon } = TM;
    const p = TM.project();
    if (!p) {
      root.replaceChildren(ui.head('Tablero'), ui.empty('Elige un proyecto', 'El tablero enseña el trabajo de un proyecto. Elige uno arriba o crea el primero.', {
        icon: 'board', action: TM.isAdmin() ? ui.btn('Crear proyecto', { primary: true, icon: 'plus', onclick: () => TM.go('proyecto', 'nuevo') }) : null,
      }));
      return;
    }

    /* ---------- constantes y ayudas ---------- */
    const COLS = [
      { key: 'inbox', label: 'Por revisar', hint: 'Lo que han visto las vigilancias. Encárgalo a un agente, asígnalo a una persona o descártalo.' },
      { key: 'todo', label: 'Por hacer', hint: 'Pendiente de empezar.', status: 'todo', has: (t) => (t.status === 'todo' || t.status === 'backlog') && !t.job_status },
      { key: 'doing', label: 'En curso', hint: 'Un agente está con ello.', status: 'in_progress', has: (t) => t.status === 'in_progress' || ((t.status === 'todo' || t.status === 'backlog') && !!t.job_status) },
      { key: 'waiting', label: 'Esperándote', hint: 'Necesita tu revisión o está bloqueado.', status: 'review', has: (t) => t.status === 'review' || t.status === 'blocked' },
      { key: 'done', label: 'Hecho', hint: 'Terminado.', status: 'done', has: (t) => t.status === 'done' },
    ];
    const PRIO_N = { urgent: 0, high: 1, medium: 2, low: 3 };
    const SEV = { urgent: ['Urgente', 'bad'], normal: ['Requiere atención', 'warn'], info: ['Para tu información', 'blue'] };
    const CHANGE_ST = { proposed: ['Propuesto', 'warn'], running: ['Haciéndose', 'ac'], applied: ['Hecho', 'ok'], failed: ['Falló', 'bad'], dismissed: ['Descartado', ''], redirected: ['Cambiado por ti', 'blue'] };
    const MSG_KIND = { consulta: 'consulta', aviso: 'aviso', pregunta: 'pregunta' };
    const MSG_ST = { pending: 'pendiente', answered: 'respondida', failed: 'falló', delivered: 'entregada' };
    const aname = (id) => (TM.agent(id) || {}).name || (id ? id : 'Sin asignar');
    const liveAgents = () => TM.state.agents.filter((a) => !a.retired_at);
    const canDecide = () => TM.isAdmin() || (TM.project() || {}).my_role === 'manager';
    const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
    const toLocal = (ms) => { if (!ms) return ''; const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
    const bad = (e) => TM.toast(e.message, { kind: 'bad' });
    const openUrl = (url) => TM.inv('open_url', { url });
    const firstSentence = (text, max = 140) => {
      const t = String(text || '').replace(/\s+/g, ' ').replace(/^\s*(\d+[.)]|[-*•])\s*/, '').trim();
      const cut = (t.match(/^.+?[.!?](\s|$)/) || [t])[0].trim();
      return cut.length > max ? cut.slice(0, max - 1).trimEnd() + '…' : cut;
    };
    function whenFuture(ts) {
      const d = new Date(ts), now = new Date();
      const hm = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
      const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
      const diff = Math.round((day(d) - day(now)) / 86400000);
      if (diff === 0) return 'hoy a las ' + hm;
      if (diff === 1) return 'mañana a las ' + hm;
      return d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' + hm;
    }

    // De dónde viene cada cosa y el botón que abre ese origen en su sistema.
    const originBadge = (k) => (TM.ORIGINS[k] ? ui.badge(TM.ORIGINS[k], '', { title: 'Origen: ' + TM.ORIGINS[k] }) : null);
    function originLabel(k, link) {
      if (k === 'gestion') return /\/proyecto\//.test(link) ? 'Abrir el proyecto' : 'Abrir la incidencia';
      if (k === 'outlook') return 'Abrir el correo';
      return 'Abrir en ' + (TM.ORIGINS[k] || 'su sistema');
    }
    const originBtn = (k, link, o = {}) => (/^https:\/\//.test(link || '')
      ? ui.btn(originLabel(k, link), { small: o.small, ghost: !o.solid, icon: 'out', onclick: (e) => { e.stopPropagation(); openUrl(link); } })
      : null);
    function dueTag(t) {
      if (!t.due_at || t.status === 'done') return null;
      const late = t.due_at < Date.now();
      return h('span', { class: 'tk-due' + (late ? ' late' : ''), title: TM.datetime(t.due_at) }, icon('clock', 12), late ? 'SLA vencido' : 'Vence ' + TM.datetime(t.due_at));
    }
    function avisoBrief(i) {
      const b = i.brief || {};
      const tk = i.tickets || [];
      return {
        who: b.who || '',
        ask: b.ask || firstSentence(i.summary),
        action: b.action || (tk.length ? 'Encargar: ' + firstSentence(tk[0].title, 110) : firstSentence(i.proposal)),
        source: b.source || (/correo/i.test(i.watch_name || '') ? 'outlook' : /ticket|incidencia|proyecto|tarea|t[ée]cnico/i.test(i.watch_name || '') ? 'gestion' : ''),
        link: b.link || '',
      };
    }

    /* ---------- datos ---------- */
    let tickets = [], avisos = [], asks = new Set(), perms = new Set();
    const f = { q: '', agent: '', origin: '', urgent: false };
    let drag = null, justDragged = false, pendingReload = false, alive = true;
    async function load() {
      const [tk, watch, box] = await Promise.all([
        api('tickets?project_id=' + encodeURIComponent(p.id)),
        api('watch').catch(() => null),
        api('inbox').catch(() => null),
      ]);
      tickets = tk || [];
      const now = Date.now();
      avisos = ((watch && watch.items) || []).filter((i) => i.status === 'new' && !(i.snoozed_until && i.snoozed_until > now) && (!i.project_id || i.project_id === p.id));
      asks = new Set(); perms = new Set();
      for (const it of (box && box.items) || []) {
        if (!it.ticket_id) continue;
        if (it.kind === 'question') asks.add(it.ticket_id);
        if (it.kind === 'approval') perms.add(it.ticket_id);
      }
    }
    let loading = null, again = false;
    function reload() {
      if (!alive) return Promise.resolve();
      if (drag) { pendingReload = true; return Promise.resolve(); }
      if (loading) { again = true; return loading; }
      loading = load().then(() => { if (alive && !drag) renderBoard(); }).catch(() => {}).finally(() => { loading = null; if (again) { again = false; reload(); } });
      return loading;
    }

    /* ---------- acciones del tablero ---------- */
    async function move(t, colKey) {
      const col = COLS.find((c) => c.key === colKey);
      if (!col || !col.status || col.has(t) || t.status === col.status) return;
      const prev = t.status;
      t.status = col.status; renderBoard();
      try {
        await api('tickets/' + t.id, { method: 'PATCH', body: { status: col.status } });
        TM.done('«' + t.title + '» → ' + col.label, t.id);
      } catch (e) { t.status = prev; renderBoard(); bad(e); }
      reload();
      if (openId === t.id) drawTicket(true);
    }
    async function runTicket(t) {
      try { await api('tickets/' + t.id + '/run?async=1', { method: 'POST' }); TM.toast(t.assignee_id ? 'Encargado a ' + aname(t.assignee_id) : 'En marcha', { kind: 'ok' }); } catch (e) { bad(e); }
      reload();
    }
    async function cancelTicket(t) {
      try { await api('tickets/' + t.id + '/cancel', { method: 'POST' }); TM.toast('Cancelado', { kind: 'ok' }); } catch (e) { bad(e); }
      reload();
    }
    async function avisoAct(i, verb) {
      try {
        const r = await api('watch/items/' + i.id + '/' + verb, { method: 'POST' });
        const ids = (r && r.result && r.result.ticket_ids) || [];
        TM.done(verb === 'dismiss' ? 'Aviso descartado' : ids.length ? (r.result.started ? 'Encargado: el agente ya está trabajando' : 'Tareas creadas') : 'Marcado como atendido', i.id);
      } catch (e) { bad(e); }
      reload();
    }
    function talk(i) {
      TM.closeDrawer();
      TM.askManager('Sobre este aviso: «' + i.title + '». ' + (i.why || '') + ' ' + (i.summary || '') + '\n\nPropuesta: ' + (i.proposal || '(sin propuesta)') + '\n\nAyúdame a decidir qué hacer.');
    }
    async function snooze(i, until) {
      try {
        const r = await api('watch/items/' + i.id + '/snooze', { method: 'POST', body: { until } });
        TM.done('Pospuesto: te lo recuerdo ' + whenFuture(r.snoozed_until || until), i.id);
      } catch (e) { bad(e); }
      reload();
    }
    function snoozeMenu(anchor, i) {
      const now = new Date();
      const at = (d, hh) => { const x = new Date(d); x.setHours(hh, 0, 0, 0); return x.getTime(); };
      const opts = [['En 1 hora', now.getTime() + 3600000], ['En 3 horas', now.getTime() + 3 * 3600000]];
      if (now.getHours() < 16) opts.push(['Esta tarde', at(now, 17)]);
      const tomorrow = at(new Date(now.getTime() + 86400000), 9);
      opts.push(['Mañana', tomorrow]);
      const monday = new Date(at(now, 9)); monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7));
      if (monday.getTime() - tomorrow > 86400000) opts.push(['El lunes', monday.getTime()]);
      opts.push(['La semana que viene', at(new Date(now.getTime() + 7 * 86400000), 9)]);
      ui.menu(anchor, [{ group: 'Recuérdamelo' }, ...opts.map(([label, ms]) => ({ label, hint: whenFuture(ms), run: () => snooze(i, ms) })), '-',
        { label: 'Otra fecha…', icon: 'calendar', run: async () => {
          const inp = h('input', { class: 'input', type: 'datetime-local', min: toLocal(Date.now() + 120000) });
          const ms = await TM.modal({ title: '¿Cuándo te lo recuerdo?', body: ui.field('Fecha y hora', inp), actions: [{ label: 'Posponer', primary: true, run: () => { if (!inp.value) throw new Error('Elige la fecha y la hora'); return new Date(inp.value).getTime(); } }] });
          if (typeof ms === 'number') snooze(i, ms);
        } }]);
    }

    /* ---------- arrastrar entre columnas (con el puntero) ---------- */
    let board = null;
    function canDrop(d, col) {
      if (d.kind === 'aviso') return col.key === 'todo';
      return !!col.status && !col.has(d.t) && d.t.status !== col.status;
    }
    function dragStart(e, d, card) {
      if (e.button !== 0 || e.target.closest('button, a, input, select, textarea')) return;
      const sx = e.clientX, sy = e.clientY;
      const rect = card.getBoundingClientRect();
      const ox = sx - rect.left, oy = sy - rect.top;
      const main = TM.$('#main');
      let ghost = null, over = null, lx = sx, ly = sy, scroller = null;
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKey, true);
        clearInterval(scroller);
        if (!ghost) return;
        ghost.remove(); card.classList.remove('dragging');
        if (board) { board.classList.remove('dragging'); board.querySelectorAll('.board-col').forEach((c) => c.classList.remove('can', 'drop')); }
        justDragged = true; setTimeout(() => { justDragged = false; }, 60);
        drag = null;
        if (pendingReload) { pendingReload = false; reload(); }
      };
      const onMove = (ev) => {
        lx = ev.clientX; ly = ev.clientY;
        if (!ghost) {
          if (Math.hypot(lx - sx, ly - sy) < 6) return;
          drag = d;
          ghost = card.cloneNode(true);
          ghost.classList.add('tk-ghost'); ghost.style.width = rect.width + 'px';
          document.body.append(ghost);
          card.classList.add('dragging'); board.classList.add('dragging');
          board.querySelectorAll('.board-col').forEach((c) => { const col = COLS.find((x) => x.key === c.dataset.col); if (col && canDrop(d, col)) c.classList.add('can'); });
          // Al acercarse a los bordes, la página y el tablero se desplazan solos.
          scroller = setInterval(() => {
            const r = main.getBoundingClientRect();
            if (ly < r.top + 60) main.scrollTop -= 14; else if (ly > r.bottom - 60) main.scrollTop += 14;
            const b = board.getBoundingClientRect();
            if (lx < b.left + 50) board.scrollLeft -= 14; else if (lx > b.right - 50) board.scrollLeft += 14;
          }, 16);
        }
        ghost.style.left = (lx - ox) + 'px'; ghost.style.top = (ly - oy) + 'px';
        const el = document.elementFromPoint(lx, ly);
        const col = el && el.closest('.board-col.can');
        if (col !== over) { if (over) over.classList.remove('drop'); over = col || null; if (over) over.classList.add('drop'); }
      };
      const onUp = () => {
        const target = ghost && over ? over.dataset.col : null;
        cleanup();
        if (!target) return;
        if (d.kind === 'ticket') move(d.t, target);
        else if (target === 'todo') avisoAct(d.i, 'accept');
      };
      const onCancel = () => { over = null; cleanup(); };
      const onKey = (ev) => { if (ev.key === 'Escape' && ghost) { ev.stopPropagation(); over = null; cleanup(); } };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKey, true);
    }

    /* ---------- tarjetas ---------- */
    function ticketCard(t) {
      const running = t.job_status === 'running', queued = t.job_status === 'queued';
      const fresh = (t.status === 'todo' || t.status === 'backlog') && !t.job_status;
      const acts = [];
      if (fresh && t.assignee_id) acts.push(ui.btn('Ejecutar', { small: true, icon: 'play', onclick: (e) => { e.stopPropagation(); return runTicket(t); } }));
      if (t.status === 'review') acts.push(ui.btn('Aprobar', { small: true, icon: 'check', onclick: (e) => { e.stopPropagation(); return move(t, 'done'); } }), ui.btn('Ver', { small: true, ghost: true, onclick: (e) => { e.stopPropagation(); openTicket(t.id); } }));
      if (t.status === 'blocked') acts.push(ui.btn('Desbloquear', { small: true, onclick: (e) => { e.stopPropagation(); openTicket(t.id); } }));
      const link = originBtn(t.origin, t.origin_link, { small: true });
      if (link) acts.push(link);
      const more = ui.iconBtn('more', { title: 'Más', size: 15 });
      more.classList.add('tk-more');
      more.onclick = (e) => {
        e.stopPropagation();
        const cur = COLS.find((c) => c.has && c.has(t));
        ui.menu(more, [
          { label: 'Abrir', icon: 'eye', run: () => openTicket(t.id) },
          fresh ? { label: 'Ejecutar', icon: 'play', run: () => runTicket(t) } : null,
          t.job_status ? { label: 'Cancelar el trabajo', icon: 'stop', danger: true, run: () => cancelTicket(t) } : null,
          { group: 'Mover a' },
          ...COLS.filter((c) => c.status && c !== cur && c.status !== t.status).map((c) => ({ label: c.label, icon: 'chev', run: () => move(t, c.key) })),
        ].filter(Boolean));
      };
      const card = h('div', { class: 'tk p-' + t.priority + (running ? ' live' : ''), dataset: { id: t.id }, tabindex: '0', role: 'button', 'aria-label': t.title,
        onclick: () => { if (!justDragged) openTicket(t.id); },
        onkeydown: (e) => { if (e.key === 'Enter') openTicket(t.id); } },
        more,
        h('div', { class: 'tk-tags' },
          originBadge(t.origin),
          t.priority === 'urgent' || t.priority === 'high' ? ui.prio(t.priority) : null,
          t.status === 'blocked' ? ui.badge('Bloqueado', 'bad') : t.status === 'review' ? ui.badge('Revisar', 'vio') : t.status === 'backlog' ? ui.badge('Backlog') : null,
          running ? h('span', { class: 'badge ac' }, h('span', { class: 'spinner tk-spin' }), 'Trabajando') : queued ? ui.badge('En cola') : null,
          asks.has(t.id) ? ui.badge('Espera tu respuesta', 'warn', { title: 'Un agente te ha hecho una pregunta' }) : null,
          perms.has(t.id) ? ui.badge('Pide permiso', 'vio', { title: 'Hay un plan esperando aprobación' }) : null),
        h('div', { class: 'tk-title' }, t.title),
        h('div', { class: 'tk-foot' }, t.assignee_id ? ui.avatar(t.assignee_id, 'sm') : null, h('span', { class: 'ellipsis' + (t.assignee_id ? '' : ' muted') }, aname(t.assignee_id)), dueTag(t)),
        acts.length ? h('div', { class: 'tk-acts' }, acts) : null);
      card.addEventListener('pointerdown', (e) => dragStart(e, { kind: 'ticket', t }, card));
      return card;
    }
    function avisoCard(i) {
      const b = avisoBrief(i);
      const sev = SEV[i.severity] || SEV.normal;
      const line = (label, text) => (text ? h('div', { class: 'tk-line' }, h('b', null, label), h('span', null, text)) : null);
      const stop = (fn) => (e) => { e.stopPropagation(); return fn(e); };
      const open = () => TM.openAviso(i, { onChange: reload, talk: TM.askManager ? talk : null });
      // Lo mismo que en la Bandeja: por qué avisa y cada acción con su nombre. El título y las líneas se leen enteros.
      const card = h('div', { class: 'tk aviso sev-' + (i.severity || 'normal'), tabindex: '0', role: 'button', 'aria-label': 'Ver por qué: ' + i.title,
        onclick: () => { if (!justDragged) open(); } },
        h('div', { class: 'tk-tags' }, ui.badge(sev[0], sev[1], { dot: true }), originBadge(b.source),
          i.reminded_at ? ui.badge('Recordatorio', 'blue', { title: 'Lo pospusiste y ha vuelto' }) : null,
          i.updated ? ui.badge('Actualizado', 'blue', { title: i.check_note || 'Puesto al día con lo último de su origen' }) : null),
        h('div', { class: 'tk-title' }, i.title),
        b.who ? h('div', { class: 'tk-foot' }, ui.avatar({ id: 'p:' + b.who, name: b.who }, 'sm'), h('span', { class: 'ellipsis', title: b.who }, b.who), h('span', { class: 'tk-due', title: TM.datetime(i.created_at) }, TM.ago(i.created_at))) : null,
        TM.avisoWhy(i),
        // Avisos vivos: cuándo se comprobó en su origen y qué cambió.
        window.Inbox && Inbox.checkLine ? Inbox.checkLine({ check: i.checked_at ? { at: i.checked_at, state: i.check_state, note: i.check_note, changes: i.check_changes || [] } : null }) : null,
        line('Te piden', b.ask), line('Propone', b.action),
        // Las preguntas y los botones son los del aviso (los eligió el IT Manager, o los de reserva): los mismos que en la Bandeja.
        (i.acciones || []).length ? TM.avisoQuestions(i, { onChange: reload }) : null,
        (i.acciones || []).length
          ? h('div', { class: 'tk-acts' },
            TM.avisoButtons(i, { compact: true, onChange: reload }),
            ui.btn('Ver por qué', { small: true, ghost: true, icon: 'eye', onclick: stop(open) }),
            TM.askManager ? ui.iconBtn('chat', { title: 'Hablarlo con el IT Manager', size: 14, onclick: stop(() => talk(i)) }) : null)
          : h('div', { class: 'tk-acts' },
            ui.btn(TM.avisoAgentLabel(i), { small: true, icon: 'check', title: (i.tickets || []).length ? 'Crea las tareas propuestas y un agente se pone a trabajar' : 'No hay tareas propuestas: lo da por atendido', onclick: stop(() => avisoAct(i, 'accept')) }),
            ui.btn('Asignar a una persona', { small: true, icon: 'person', title: 'Dárselo a alguien del equipo: incidencia en Gestión o un recordatorio para ti', onclick: stop(() => TM.avisoAssign(i, { onChange: reload })) }),
            ui.btn('Posponer', { small: true, ghost: true, icon: 'clock', onclick: stop((e) => snoozeMenu(e.currentTarget, i)) }),
            ui.btn('Descartar', { small: true, ghost: true, icon: 'x', title: 'Archivarlo sin hacer nada (se puede deshacer)', onclick: stop(() => avisoAct(i, 'dismiss')) }),
            ui.btn('Ver por qué', { small: true, ghost: true, icon: 'eye', onclick: stop(open) }),
            originBtn(b.source, b.link, { small: true }),
            TM.askManager ? ui.iconBtn('chat', { title: 'Hablarlo con el IT Manager', size: 14, onclick: stop(() => talk(i)) }) : null));
      card.addEventListener('pointerdown', (e) => dragStart(e, { kind: 'aviso', i }, card));
      return card;
    }

    /* ---------- dibujar ---------- */
    const match = (text, prio, assignee, origin) => {
      if (f.origin && origin !== f.origin) return false;
      if (f.urgent && !(prio === 'urgent' || prio === 'high')) return false;
      if (f.agent && assignee !== f.agent) return false;
      return !f.q || text.toLowerCase().includes(f.q.toLowerCase());
    };
    const countEl = h('span', { class: 'muted small' });
    const clearBtn = ui.btn('Quitar filtros', { small: true, ghost: true, icon: 'x', onclick: () => {
      f.q = ''; f.agent = ''; f.origin = ''; f.urgent = false;
      search.value = ''; agentSel.value = ''; originSel.value = ''; urgentChip.classList.remove('on');
      renderBoard();
    } });
    function renderBoard() {
      if (!board) return;
      const shownAv = avisos.filter((i) => match(i.title + ' ' + (i.summary || ''), i.severity === 'urgent' ? 'urgent' : 'medium', '', avisoBrief(i).source));
      const shown = tickets.filter((t) => match(t.title + ' ' + (t.description || ''), t.priority, t.assignee_id, t.origin || ''));
      let total = 0;
      const cols = COLS.map((c) => {
        let cards, n;
        if (c.key === 'inbox') { cards = shownAv.map(avisoCard); n = cards.length; }
        else {
          let list = shown.filter(c.has).sort((a, b) => (PRIO_N[a.priority] - PRIO_N[b.priority]) || (b.created_at - a.created_at));
          n = list.length;
          if (c.key === 'done') list = list.sort((a, b) => (b.updated_at || b.created_at) - (a.updated_at || a.created_at)).slice(0, 20);
          cards = list.map(ticketCard);
        }
        total += n;
        return h('section', { class: 'board-col col-' + c.key, dataset: { col: c.key } },
          h('div', { class: 'board-col-h' }, h('h3', null, c.label), h('span', { class: 'n' }, String(n))),
          h('div', { class: 'board-col-hint' }, c.hint),
          cards.length ? cards : h('div', { class: 'board-empty' }, c.key === 'inbox' ? 'Nada nuevo' : 'Vacío'),
          c.key === 'done' && n > 20 ? h('div', { class: 'muted small', style: 'text-align:center' }, 'Se ven las 20 últimas') : null);
      });
      board.replaceChildren(...cols);
      const filtered = f.q || f.agent || f.origin || f.urgent;
      countEl.textContent = filtered ? total + (total === 1 ? ' tarjeta' : ' tarjetas') : '';
      clearBtn.hidden = !filtered;
    }

    /* ---------- ficha de la tarea (panel lateral) ---------- */
    let openId = null, dctx = null, cur = null, jobTimer = null, current = null;
    const openDetails = new Set();
    function typing(body) {
      const a = document.activeElement;
      if (a && body.contains(a) && /^(INPUT|TEXTAREA)$/.test(a.tagName)) return true;
      return [...body.querySelectorAll('textarea, .tk-reply input')].some((x) => x.value.trim());
    }
    function openTicket(id) {
      const token = {};
      const c = TM.drawer({
        title: 'Cargando…',
        actions: [ui.iconBtn('edit', { title: 'Cambiar el título', onclick: () => editTitle() })],
        render: (body) => { body.append(ui.loading()); },
        onclose: () => {
          if (cur !== token) return;
          cur = null; openId = null; dctx = null; current = null; clearTimeout(jobTimer);
          if (/^#\/tablero\/./.test(location.hash)) history.replaceState(null, '', '#/tablero');
        },
      });
      cur = token; openId = id; dctx = c; current = null;
      const hash = '#/tablero/' + encodeURIComponent(id);
      if (location.hash !== hash) history.replaceState(null, '', hash);
      drawTicket(true);
    }
    async function drawTicket(force) {
      const c = dctx, id = openId;
      if (!c) return;
      clearTimeout(jobTimer);
      if (!force && typing(c.body)) { if (current && current.job) jobTimer = setTimeout(() => drawTicket(), 4000); return; }
      let t, changes, plan = null;
      try {
        [t, changes] = await Promise.all([api('tickets/' + encodeURIComponent(id)), api('changes?ticket_id=' + encodeURIComponent(id)).catch(() => [])]);
        if (t.approval && (t.approval.status === 'pending' || t.approval.status === 'approved')) plan = await api('approvals/' + t.approval.id).then((a) => a.plan_text).catch(() => null);
      } catch (e) {
        if (dctx === c) c.body.replaceChildren(ui.empty('No se ha podido abrir la tarea', e.message, { icon: 'x' }));
        return;
      }
      if (dctx !== c || openId !== id) return;
      if (!force && typing(c.body)) return;
      current = t;
      c.setTitle(t.title);
      const st = c.body.scrollTop;
      c.body.replaceChildren(...ticketBody(t, changes || [], plan));
      c.body.scrollTop = st;
      if (t.job) jobTimer = setTimeout(() => drawTicket(), 3500);
    }
    const refreshAll = () => { drawTicket(true); reload(); };
    async function patch(body, msg) {
      const t = current; if (!t) return;
      try {
        await api('tickets/' + t.id, { method: 'PATCH', body });
        if ('status' in body) TM.done(msg || '«' + t.title + '» → ' + TM.STATUS[body.status], t.id);
        else TM.toast(msg || 'Guardado', { kind: 'ok' });
      } catch (e) { bad(e); }
      refreshAll();
    }
    async function editTitle() {
      const t = current; if (!t) return;
      const v = await TM.ask('Título', { title: 'Cambiar el título', value: t.title, ok: 'Guardar' });
      if (v && v !== t.title) patch({ title: v.slice(0, 200) }, 'Título cambiado');
    }
    async function editDescription() {
      const t = current; if (!t) return;
      const v = await TM.ask('Descripción', { title: 'Cambiar la descripción', value: t.description || '', multiline: true, required: false, ok: 'Guardar' });
      if (v !== null && v !== undefined && v !== (t.description || '')) patch({ description: v }, 'Descripción guardada');
    }
    async function decide(a, action) {
      const body = {};
      if (action === 'approve') {
        if (!await TM.confirm('Vas a autorizar al agente a hacer exactamente el plan propuesto, una sola vez. ¿Lo has revisado?', { title: 'Aprobar y ejecutar', ok: 'Aprobar y ejecutar' })) return;
      } else if (action === 'reject') {
        const r = await TM.ask('Motivo', { title: 'Rechazar el plan', multiline: true, hint: 'El agente lo leerá para rehacer el plan.', ok: 'Rechazar' });
        if (!r) return; body.reason = r;
      } else {
        const r = await TM.ask('Motivo', { title: 'Revocar la aprobación', required: false, placeholder: 'Opcional', ok: 'Revocar' });
        if (r === null || r === undefined) return; body.reason = r || 'Revocada';
      }
      try {
        await api('approvals/' + a.id + '/' + action, { method: 'POST', body });
        if (action === 'reject') TM.done('Plan rechazado: el agente lo rehará', a.id);
        else TM.toast(action === 'approve' ? 'Plan aprobado: el agente se pone con ello' : 'Aprobación revocada', { kind: 'ok' });
      } catch (e) { bad(e); }
      refreshAll();
    }
    async function applyChange(x) {
      if (!await TM.confirm('Se hará exactamente lo que ves en ' + (x.connector_name || 'el sistema') + ', una sola vez. Esto no se puede deshacer desde Teamit.', { title: 'Hacer este cambio', ok: 'Hacer el cambio' })) return;
      try {
        const r = await api('changes/' + x.id + '/apply', { method: 'POST', body: {} });
        if (r.status === 'applied') TM.toast('Cambio hecho', { kind: 'ok' }); else TM.toast('No se pudo hacer: ' + (r.error || 'error desconocido'), { kind: 'bad' });
      } catch (e) { bad(e); }
      refreshAll();
    }
    // «Pedir otra cosa»: en la misma tarjeta; vuelve al agente de esta tarea con tu indicación.
    function redirectChange(x, row) {
      const box = Inbox.redirectBox({
        who: aname(x.agent_id),
        onCancel: () => { box.replaceWith(row); },
        onSend: async (text) => {
          await api('changes/' + x.id + '/redirect', { method: 'POST', body: { text } });
          TM.done('Se lo he pasado a ' + aname(x.agent_id) + ': lo vuelve a estudiar', x.id);
          refreshAll();
        },
      });
      row.replaceWith(box);
      box.focusInput();
    }
    async function dismissChange(x) {
      try { await api('changes/' + x.id + '/dismiss', { method: 'POST', body: {} }); TM.done('Cambio descartado', x.id); } catch (e) { bad(e); }
      refreshAll();
    }
    async function answer(m, text, input) {
      text = String(text || '').trim();
      if (!text) { if (input) input.focus(); return; }
      try {
        await api('questions/' + m.id + '/answer', { method: 'POST', body: { answer: text } });
        if (input) input.value = '';
        TM.done('Respuesta enviada a ' + aname(m.from_agent), m.id);
      } catch (e) { bad(e); }
      refreshAll();
    }

    const sec = (title, right) => h('div', { class: 'tk-h' }, h('span', { class: 'grow' }, title), right || null);
    function planBox(text) {
      const box = h('div', { class: 'appr-plan' }, ui.md(text));
      const more = ui.btn('Ver el plan entero', { small: true, ghost: true, icon: 'down', onclick: () => { box.classList.add('open'); more.remove(); } });
      requestAnimationFrame(() => { if (box.scrollHeight <= box.clientHeight + 4) { box.classList.add('open'); more.remove(); } });
      return [box, more];
    }
    function approvalBox(t, plan) {
      const a = t.approval;
      if (!a) return null;
      const mine = canDecide();
      const auto = String(a.decided_by || '').startsWith('autonomia:');
      const by = String(a.decided_by || '').replace(/^user:/, '');
      if (a.status === 'pending') {
        return h('div', { class: 'appr-box pending' },
          h('div', { class: 'row' }, icon('shield', 16), h('b', { class: 'grow' }, 'Plan pendiente de aprobación'), h('span', { class: 'muted small' }, TM.ago(a.created_at))),
          h('div', { class: 'muted small' }, 'El agente propone este plan. Hasta que lo apruebes no cambia nada: solo lee.'),
          plan ? planBox(plan) : null,
          mine ? h('div', { class: 'row wrap' },
            ui.btn('Aprobar y ejecutar', { primary: true, icon: 'check', onclick: () => decide(a, 'approve') }),
            ui.btn('Rechazar', { danger: true, onclick: () => decide(a, 'reject') }))
            : h('div', { class: 'muted small' }, 'Solo un administrador o el responsable del proyecto puede decidir.'));
      }
      if (a.status === 'approved') {
        return ui.notice(h('div', { class: 'col', style: 'gap:6px' },
          h('div', null, h('b', null, auto ? 'Aprobado solo por la autonomía del proyecto. ' : 'Plan aprobado por ' + by + '. '), a.expires_at ? 'Válido hasta ' + TM.datetime(a.expires_at) + '.' : ''),
          plan ? h('details', { class: 'tk-fold' }, h('summary', null, 'Ver el plan'), ui.md(plan)) : null),
        'ok', { icon: 'shield', action: mine ? ui.btn('Revocar', { small: true, onclick: () => decide(a, 'revoke') }) : null });
      }
      const label = { consumed: auto ? 'Aprobado solo por la autonomía del proyecto y ejecutado' : 'Plan aprobado y ejecutado', rejected: 'Plan rechazado', revoked: 'Aprobación revocada', expired: 'Aprobación caducada', cancelled: 'Aprobación anulada' }[a.status] || a.status;
      return h('div', { class: 'muted small row', style: 'gap:6px' }, icon('shield', 14), h('span', null, label + (a.decided_by && !auto ? ' (' + by + ')' : '') + (a.note ? ': ' + a.note : '')));
    }
    function questionBox(m) {
      const opts = json(m.options, []);
      const input = h('input', { class: 'input', placeholder: 'Tu respuesta…', 'aria-label': 'Tu respuesta', maxlength: '4000' });
      input.onkeydown = (e) => { if (e.key === 'Enter') answer(m, input.value, input); };
      return h('div', { class: 'tk-q' },
        h('div', { class: 'row' }, ui.avatar(m.from_agent, 'sm'), h('div', { class: 'grow' }, h('b', null, aname(m.from_agent)), h('span', { class: 'muted' }, ' te pregunta')), h('span', { class: 'muted small' }, TM.ago(m.created_at))),
        ui.md(m.body),
        Array.isArray(opts) && opts.length ? h('div', { class: 'tk-opts' }, opts.map((o) => ui.btn(String(o), { small: true, onclick: () => answer(m, o, input) }))) : null,
        h('div', { class: 'tk-reply' }, input, ui.btn('Responder', { primary: true, icon: 'send', onclick: () => answer(m, input.value, input) })));
    }
    function changeItem(x) {
      const st = CHANGE_ST[x.status] || [x.status, ''];
      const args = Object.entries(x.arguments || {});
      const mine = canDecide();
      const row = h('div', { class: 'row wrap' });
      row.append(
        ui.btn('Hacer este cambio', { primary: true, small: true, onclick: () => applyChange(x) }),
        ui.btn('Pedir otra cosa', { small: true, onclick: () => redirectChange(x, row) }),
        ui.btn('Descartar', { small: true, ghost: true, onclick: () => dismissChange(x) }));
      return h('div', { class: 'appr-change' },
        h('div', { class: 'row' }, ui.avatar(x.agent_id, 'sm'), h('b', { class: 'grow' }, x.title), ui.badge(st[0], st[1])),
        x.reason ? h('div', { class: 'muted' }, x.reason) : null,
        x.status !== 'proposed' && x.decided_by ? h('div', { class: 'muted small' }, /^autonom/i.test(x.decided_by) ? 'Hecho solo por la autonomía del proyecto.' : 'Decidido por ' + x.decided_by + '.') : null,
        x.status === 'redirected' && x.note ? h('div', { class: 'appr-note' }, h('b', null, 'Le pediste otra cosa: '), x.note) : null,
        x.sentence ? h('div', { class: 'appr-sentence' }, x.sentence) : null,
        x.for_whom ? h('div', { class: 'muted small' }, 'Para: ' + x.for_whom) : null,
        x.sentence ? Inbox.rawDetails(x) : h('div', { class: 'appr-tool mono' }, (x.connector_name || '?') + ' › ' + x.tool),
        !x.sentence && args.length ? h('dl', { class: 'appr-args' }, args.map(([k, v]) => [h('dt', null, k), h('dd', null, h('code', null, typeof v === 'string' ? v : JSON.stringify(v)))])) : null,
        x.error ? h('div', { class: 'small', style: 'color:var(--bad)' }, x.error) : null,
        x.status === 'proposed' ? (mine ? row
          : h('div', { class: 'muted small' }, 'Solo un administrador o el responsable del proyecto puede hacer cambios en sistemas externos.')) : null);
    }
    function runItem(r) {
      const secrets = json(r.secrets, []);
      const eg = json(r.egress, {});
      const tokens = Number(r.input_tokens || 0) + Number(r.output_tokens || 0);
      const cost = Number(r.cost_usd || 0).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 4 }) + ' $';
      const dur = r.finished_at && r.started_at ? Math.max(1, Math.round((r.finished_at - r.started_at) / 1000)) : null;
      const st = r.status === 'running' ? ['En marcha', 'ac'] : r.status === 'failed' ? ['Falló', 'bad'] : r.outcome === 'good' ? ['Aprobada', 'ok'] : r.outcome === 'bad' ? ['Devuelta', 'warn'] : ['Terminada', ''];
      const key = 'run:' + r.id;
      const d = h('details', { class: 'tk-run', open: openDetails.has(key) },
        h('summary', null, ui.avatar(r.agent_id, 'sm'), h('span', { class: 'grow ellipsis' }, aname(r.agent_id)), ui.badge(st[0], st[1]), h('span', { class: 'muted small' }, TM.datetime(r.started_at))),
        h('div', { class: 'tk-meta' },
          h('span', null, (r.model || 'modelo desconocido') + (r.effort ? ' · esfuerzo ' + r.effort : '')),
          h('span', null, cost), tokens ? h('span', null, tokens.toLocaleString('es-ES') + ' tokens') : null,
          dur ? h('span', null, dur < 90 ? dur + ' s' : Math.round(dur / 60) + ' min') : null,
          r.mode === 'act' ? h('span', { style: 'color:var(--warn)' }, 'Acción aprobada') : null,
          r.sandbox && r.sandbox !== 'none' ? h('span', null, 'Aislada (' + r.sandbox + ')') : null,
          eg.allowed && eg.allowed.length ? h('span', null, 'Red: ' + eg.allowed.length + ' destinos permitidos') : null,
          eg.denied && eg.denied.length ? h('span', { style: 'color:var(--bad)' }, 'Red bloqueada: ' + eg.denied.map((x) => x.host + ' ×' + x.attempts).join(', ')) : null,
          secrets.length ? h('span', null, 'Credenciales: ' + secrets.map((x) => x.name).join(', ')) : null),
        r.route_reason ? h('div', { class: 'muted small' }, r.route_reason) : null,
        r.output ? h('div', { class: 'tk-out' }, ui.md(r.output)) : h('div', { class: 'muted small' }, r.status === 'running' ? 'Todavía trabajando…' : 'Sin salida.'));
      d.addEventListener('toggle', () => { if (d.open) openDetails.add(key); else openDetails.delete(key); });
      return d;
    }
    function who(author) {
      const a = TM.agent(author);
      if (a) return { av: ui.avatar(a.id, 'sm'), name: a.name };
      const name = author === 'humano' ? 'Persona' : String(author || 'Persona');
      return { av: ui.avatar({ id: 'p:' + name, name }, 'sm'), name };
    }

    /* ---------- paneles (app/panel.js) ---------- */
    // «Responder» en una decisión: deja el texto en la caja de comentarios para que lo revises y lo envíes tú.
    const replyBox = (text) => { const b = dctx && dctx.body.querySelector('.tk-compose textarea'); if (b) { b.value = text; b.focus(); b.scrollIntoView({ block: 'center' }); } };
    function panelTop(t) {
      const p = t.panel;
      if (p && p.panel) return TM.panel.box({ panel: p.panel, source: p.source, kind: 'ticket', id: t.id, onMade: () => drawTicket(true), ctx: { reply: replyBox } });
      // Sin panel y con bastante texto: solo el botón para hacerlo.
      const chars = (t.description || '').length + t.comments.reduce((n, c) => n + String(c.body || '').length, 0);
      return chars > 280 ? TM.panel.box({ panel: null, kind: 'ticket', id: t.id, onMade: () => drawTicket(true) }) : null;
    }
    function textFold(t) {
      const key = 'texto';
      const chev = icon('chev', 13); chev.classList.add('chev');
      const body = h('div', { class: 'pn-fold-b' });
      const n = t.comments.length;
      const el = h('details', { class: 'pn-fold', open: openDetails.has(key) },
        h('summary', null, chev, 'Ver el texto completo', h('span', { class: 'muted small' }, ['descripción', n ? n + (n === 1 ? ' comentario' : ' comentarios') : ''].filter(Boolean).join(' · '))), body);
      el.addEventListener('toggle', () => { if (el.open) openDetails.add(key); else openDetails.delete(key); });
      return { el, body };
    }
    // Un comentario de un agente con panel: el panel y su texto plegado debajo.
    // Si ese panel ya es el de arriba, el comentario va solo con su texto (no se repite).
    function commentBody(c, t) {
      if (!c.panel || !TM.panel || (t && t.panel && t.panel.comment_id === c.id)) return ui.md(c.body);
      const chev = icon('chev', 13); chev.classList.add('chev');
      return h('div', { class: 'col', style: 'gap:8px;margin-top:6px' }, TM.panel.box({ panel: c.panel, source: 'agente', flat: true, ctx: { reply: replyBox } }),
        c.body ? h('details', { class: 'pn-fold' }, h('summary', null, chev, 'Ver el texto'), h('div', { class: 'pn-fold-b' }, ui.md(c.body))) : null);
    }

    function ticketBody(t, changes, plan) {
      const out = [];
      const parent = t.parent_id ? tickets.find((x) => x.id === t.parent_id) : null;
      out.push(h('div', { class: 'row wrap', style: 'gap:6px' },
        ui.status(t.status), ui.prio(t.priority), originBadge(t.origin),
        h('span', { class: 'muted small' }, 'Creada ' + TM.ago(t.created_at)),
        t.parent_id ? h('a', { class: 'small', onclick: () => openTicket(t.parent_id) }, 'Tarea principal' + (parent ? ': ' + parent.title : '')) : null));
      // De un vistazo: el panel va primero; la descripción y los comentarios, plegados en «Ver el texto completo».
      const pn = TM.panel ? panelTop(t) : null;
      if (pn) out.push(pn);
      const fold = t.panel && pn ? textFold(t) : null;

      // Trabajo en marcha y botones principales.
      const job = t.job;
      out.push(h('div', { class: 'tk-bar' },
        job ? h('div', { class: 'row grow', style: 'gap:8px' }, job.status === 'queued' ? icon('clock', 15) : h('span', { class: 'spinner' }),
          h('span', null, job.status === 'queued' ? 'En cola' + (t.queue_position ? ' (posición ' + t.queue_position + ')' : '') : 'Trabajando desde las ' + new Date(job.started_at || job.enqueued_at).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })))
          : h('div', { class: 'grow muted small' }, t.assignee_id ? 'Lo hará ' + aname(t.assignee_id) + '.' : 'Sin asignar: el IT Manager elegirá a quién.'),
        originBtn(t.origin, t.origin_link),
        // Viene de una incidencia de Gestión: a qué persona del equipo humano dársela (people.js; asignar pide tu «sí»).
        t.origin === 'gestion' && TM.suggestPeople && TM.gestionRef(t.origin_link, t.title) ? ui.btn('Sugerir a quién', { ghost: true, icon: 'person', onclick: () => TM.suggestPeople({ kind: 'ticket', ref: TM.gestionRef(t.origin_link, t.title) }) }) : null,
        job ? ui.btn('Cancelar', { icon: 'stop', danger: true, onclick: async () => { try { await api('tickets/' + t.id + '/cancel', { method: 'POST' }); TM.toast('Cancelado', { kind: 'ok' }); } catch (e) { bad(e); } refreshAll(); } })
          : ui.btn('Ejecutar', { primary: true, icon: 'play', onclick: async () => { try { await api('tickets/' + t.id + '/run?async=1', { method: 'POST' }); TM.toast('En marcha', { kind: 'ok' }); } catch (e) { bad(e); } refreshAll(); } })));
      const lf = t.last_failed_job;
      if (!job && lf && (!t.runs.length || (lf.finished_at || 0) > t.runs[0].started_at)) {
        out.push(ui.notice((lf.status === 'cancelled' ? 'Cancelado. ' : 'No se pudo ejecutar. ') + (lf.error || ''), lf.status === 'cancelled' ? '' : 'bad', { icon: lf.status === 'cancelled' ? 'stop' : 'x' }));
      }

      // Campos editables.
      const agents = TM.state.agents.filter((a) => !a.retired_at || a.id === t.assignee_id);
      const due = h('input', { class: 'input', type: 'datetime-local', value: toLocal(t.due_at), onchange: (e) => patch({ due_at: e.target.value ? new Date(e.target.value).getTime() : null }, e.target.value ? 'Fecha límite guardada' : 'Fecha límite quitada') });
      out.push(h('div', { class: 'tk-fields' },
        ui.field('Estado', ui.select(Object.entries(TM.STATUS), t.status, { onchange: (v) => patch({ status: v }) })),
        ui.field('Prioridad', ui.select(Object.entries(TM.PRIO), t.priority, { onchange: (v) => patch({ priority: v }, 'Prioridad cambiada') })),
        ui.field('Asignada a', ui.select([['', 'Sin asignar'], ...agents.map((a) => [a.id, a.name])], t.assignee_id || '', { onchange: (v) => patch({ assignee_id: v || null }, v ? 'Asignada a ' + aname(v) : 'Sin asignar') })),
        ui.field('Fecha límite', due, t.sla_breached_at && t.status !== 'done' ? h('span', { style: 'color:var(--bad);font-weight:600' }, 'SLA vencido') : null)));

      // Lo que espera a la persona: permiso, preguntas, revisión.
      const ap = approvalBox(t, plan);
      if (ap) out.push(ap);
      const qs = t.messages.filter((m) => m.kind === 'pregunta' && m.status === 'pending');
      for (const m of qs) out.push(questionBox(m));
      if ((t.waiting_on || []).length) {
        out.push(ui.notice('Esperando respuesta de ' + t.waiting_on.map((w) => (w === 'persona' ? 'ti' : aname(w))).join(', ') + '.', 'warn', { icon: 'clock' }));
      }
      if (t.status === 'review') {
        out.push(h('div', { class: 'tk-review' }, h('div', { class: 'grow' }, h('b', null, 'Está listo para revisar.'), h('div', { class: 'muted small' }, 'Tu valoración enseña al equipo.')),
          ui.btn('Aprobar (hecho)', { primary: true, icon: 'check', onclick: () => patch({ status: 'done' }, '«' + t.title + '» aprobada') }),
          ui.btn('Rehacer', { icon: 'undo', onclick: () => patch({ status: 'todo' }, '«' + t.title + '» vuelve a por hacer') })));
      }

      // Descripción.
      const desc = [sec('Descripción', ui.btn('Editar', { small: true, ghost: true, icon: 'edit', onclick: editDescription })),
        t.description ? h('div', { class: 'tk-desc' }, ui.md(t.description)) : h('div', { class: 'muted small' }, 'Sin descripción.')];
      if (fold) { fold.body.append(...desc); out.push(fold.el); } else out.push(...desc);

      // Cambios propuestos en sistemas externos para esta tarea.
      if (changes.length) out.push(sec('Cambios en tus sistemas'), h('div', { class: 'col' }, changes.map(changeItem)));

      // Subtareas y encargos a otros agentes.
      if (t.subtickets.length) {
        out.push(sec('Subtareas (' + t.subtickets.length + ')'), h('div', { class: 'list' }, t.subtickets.map((s) => h('div', { class: 'li click', onclick: () => openTicket(s.id) },
          s.assignee_id ? ui.avatar(s.assignee_id, 'sm') : null, h('div', { class: 'grow ellipsis' }, s.title), h('span', { class: 'muted small' }, aname(s.assignee_id)), ui.status(s.status)))));
      }

      // Conversación.
      const box = ui.textarea({ placeholder: 'Añade un comentario o tu decisión…', rows: 3 });
      const send = async () => {
        const v = box.value.trim(); if (!v) { box.focus(); return; }
        try { await api('tickets/' + t.id + '/comments', { method: 'POST', body: { body: v } }); box.value = ''; } catch (e) { bad(e); return; }
        drawTicket(true);
      };
      box.onkeydown = (e) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); send(); } };
      const thread = [sec('Comentarios' + (t.comments.length ? ' (' + t.comments.length + ')' : '')),
        t.comments.length ? h('div', { class: 'tk-thread' }, t.comments.map((c) => {
          const w = who(c.author);
          return h('div', { class: 'tk-c' }, w.av, h('div', { class: 'grow' }, h('div', { class: 'row', style: 'gap:8px' }, h('b', null, w.name), h('span', { class: 'muted small' }, TM.ago(c.created_at))), commentBody(c, t)));
        })) : null];
      if (fold) { fold.body.append(...thread.filter(Boolean)); out.push(sec('Comentar')); } else out.push(...thread);
      out.push(h('div', { class: 'tk-compose' }, box, h('div', { class: 'row end' }, h('span', { class: 'muted small grow' }, 'Ctrl+Intro para enviar'), ui.btn('Comentar', { icon: 'send', onclick: send }))));

      // Mensajes entre agentes.
      const msgs = t.messages.filter((m) => !(m.kind === 'pregunta' && m.status === 'pending'));
      if (msgs.length) {
        const key = 'msgs';
        const d = h('details', { class: 'tk-fold', open: openDetails.has(key) }, h('summary', null, 'Mensajes entre agentes (' + msgs.length + ')'),
          h('div', { class: 'tk-thread' }, msgs.map((m) => h('div', { class: 'tk-c' }, ui.avatar(m.from_agent, 'sm'), h('div', { class: 'grow' },
            h('div', { class: 'row wrap', style: 'gap:6px' }, h('b', null, aname(m.from_agent)), h('span', { class: 'muted' }, '→ ' + (m.to_agent ? aname(m.to_agent) : 'ti')),
              h('span', { class: 'muted small' }, (MSG_KIND[m.kind] || m.kind) + ' · ' + (MSG_ST[m.status] || m.status) + ' · ' + TM.ago(m.created_at))),
            ui.md(m.body),
            m.answer ? h('div', { class: 'tk-answer' }, h('span', { class: 'muted small' }, m.kind === 'pregunta' ? 'Tu respuesta' : 'Respuesta'), ui.md(m.answer)) : null)))));
        d.addEventListener('toggle', () => { if (d.open) openDetails.add(key); else openDetails.delete(key); });
        out.push(d);
      }

      // Ejecuciones.
      if (t.runs.length) {
        const total = t.runs.reduce((s, r) => s + Number(r.cost_usd || 0), 0);
        out.push(sec('Ejecuciones (' + t.runs.length + ')', h('span', { class: 'muted small' }, 'Coste total ' + total.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 4 }) + ' $')),
          h('div', { class: 'col', style: 'gap:8px' }, t.runs.map(runItem)));
      }
      return out;
    }

    /* ---------- pantalla ---------- */
    const agentOpts = [['', 'Sin asignar'], ...liveAgents().map((a) => [a.id, a.name])];
    const preAgent = param && param.startsWith('nueva:') ? param.slice(6) : '';
    const nt = ui.input({ placeholder: '¿Qué hay que hacer? Por ejemplo, «Revisar las copias del servidor de ficheros»' });
    nt.maxLength = 200;
    const np = ui.select([['low', 'Prioridad baja'], ['medium', 'Prioridad media'], ['high', 'Prioridad alta'], ['urgent', 'Urgente']], 'medium');
    const na = ui.select(agentOpts, liveAgents().some((a) => a.id === preAgent) ? preAgent : '');
    const createBtn = ui.btn('Crear tarea', { primary: true, icon: 'plus', onclick: async () => {
      const title = nt.value.trim();
      if (!title) { nt.focus(); return; }
      const t = await api('tickets', { method: 'POST', body: { title, project_id: p.id, priority: np.value, assignee_id: na.value || null } });
      nt.value = '';
      TM.toast('Tarea creada', { kind: 'ok' });
      await reload();
      openTicket(t.id);
    } });
    nt.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); createBtn.click(); } };
    const compose = h('div', { class: 'board-new' }, icon('plus', 16), nt, np, na, createBtn);

    const search = ui.input({ placeholder: 'Buscar tarjeta…', oninput: (e) => { f.q = e.target.value.trim(); renderBoard(); } });
    search.setAttribute('aria-label', 'Buscar tarjeta');
    const agentSel = ui.select([['', 'Todos los agentes'], ...liveAgents().map((a) => [a.id, a.name])], '', { onchange: (v) => { f.agent = v; renderBoard(); } });
    const originSel = ui.select([['', 'Todos los orígenes'], ...Object.entries(TM.ORIGINS)], '', { onchange: (v) => { f.origin = v; renderBoard(); } });
    const urgentChip = h('button', { class: 'chip', type: 'button', onclick: () => { f.urgent = !f.urgent; urgentChip.classList.toggle('on', f.urgent); renderBoard(); } }, icon('flag', 13), 'Solo urgentes y altas');
    const tools = h('div', { class: 'board-tools' }, h('div', { class: 'board-search' }, icon('search', 14), search), agentSel, originSel, urgentChip, countEl, clearBtn);

    board = h('div', { class: 'board' });
    await load();
    root.replaceChildren(
      ui.head('Tablero', 'Todo el trabajo del proyecto de un vistazo. Arrastra las tarjetas entre columnas o usa sus botones.',
        ui.btn('Actualizar', { ghost: true, icon: 'refresh', onclick: () => reload() })),
      compose, tools, board);
    renderBoard();

    if (param === 'nueva' || preAgent) setTimeout(() => nt.focus(), 60);
    else if (param) openTicket(param);

    ctx.onChange(() => { reload(); if (dctx) drawTicket(); });
    ctx.poll(() => reload(), 45000);
    return () => { alive = false; clearTimeout(jobTimer); };
  },
});
