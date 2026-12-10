// Auditoría: estado de la auditoría inicial del proyecto, hallazgos con evidencia, inventario e informe del coordinador.
TM.view('auditoria', {
  title: 'Auditoría', icon: 'audit', group: 'Trabajo', order: 14,
  async render(root, _param, ctx) {
    const { h, ui, api, icon } = TM;
    const p = TM.project();
    const head = ui.head('Auditoría', 'Antes de trabajar en un proyecto, un equipo de auditores lo revisa en solo lectura: inventario, hallazgos con evidencia y lo que falta por verificar.');
    if (!p) {
      root.replaceChildren(head, ui.card({ body: ui.empty('Elige un proyecto', 'La auditoría se hace proyecto a proyecto. Elige uno arriba.', { icon: 'audit' }) }));
      return;
    }
    const admin = TM.isAdmin();
    const SEV = { critical: 'Crítica', high: 'Alta', medium: 'Media', low: 'Baja', info: 'Info' };
    const SEV_TONE = { critical: 'bad', high: 'bad', medium: 'warn', low: '', info: '' };
    const FSTATE = { open: 'Abierto', accepted: 'Aceptado', fixed: 'Corregido', wont_fix: 'Descartado' };
    const STATES = [['open,accepted', 'Abiertos y aceptados'], ['', 'Todos'], ['open', 'Abiertos'], ['accepted', 'Aceptados'], ['fixed', 'Corregidos'], ['wont_fix', 'Descartados']];
    const who = (id) => (TM.agent(id) || {}).name || id || '';

    // Estado de la pantalla: sobrevive a las recargas en vivo.
    const st = { tab: 'findings', sev: '', states: 'open,accepted', kind: '', invQ: '' };
    let d = null, findings = [], inventory = [], areas = {};
    const areaName = (a) => areas[a] || a;

    const statusBox = h('div', { class: 'col', style: 'gap:14px' });
    const statsBox = h('div', { class: 'grid g4 audit-stats' });
    const tabsBox = h('div');
    const body = h('div', { class: 'audit-body' });
    root.replaceChildren(head, ui.loading());

    async function load() {
      const [a, f, inv, ar] = await Promise.all([
        api('projects/' + p.id + '/audit'),
        api('findings?project_id=' + encodeURIComponent(p.id)),
        api('inventory?project_id=' + encodeURIComponent(p.id)),
        Object.keys(areas).length ? null : api('audit/areas').catch(() => []),
      ]);
      d = a; findings = f; inventory = inv;
      if (ar) for (const x of ar) areas[x.id] = x.title;
    }

    /* ---------- acciones ---------- */
    async function start() {
      const ok = await TM.confirm('Se crea una tarea para el coordinador y una por cada área (infraestructura, redes, seguridad, identidad, copias, documentación y costes). Los auditores trabajan en solo lectura.', { title: 'Iniciar la auditoría', ok: 'Iniciar' });
      if (!ok) return;
      await api('projects/' + p.id + '/audit/start', { method: 'POST' });
      TM.toast('Auditoría iniciada: los auditores ya están trabajando', { kind: 'ok' });
      await reload();
    }
    async function waive() {
      const reason = await TM.ask('Motivo', { title: 'Eximir de la auditoría', multiline: true, placeholder: 'Por qué este proyecto no necesita la auditoría inicial', hint: 'Mínimo 10 caracteres. Queda registrado.', ok: 'Eximir' });
      if (!reason) return;
      await api('projects/' + p.id + '/audit/waive', { method: 'POST', body: { reason } });
      TM.toast('Proyecto eximido de la auditoría', { kind: 'ok' });
      await reload();
    }
    async function cancel() {
      if (!await TM.confirm('Sus tareas quedarán bloqueadas y el proyecto volverá a estar sin auditar.', { title: '¿Cancelar la auditoría en curso?', ok: 'Cancelar auditoría', danger: true })) return;
      await api('projects/' + p.id + '/audit/cancel', { method: 'POST' });
      TM.toast('Auditoría cancelada', { kind: 'ok' });
      await reload();
    }
    async function setStatus(f, status) {
      await api('findings/' + f.id, { method: 'PATCH', body: { status } });
      f.status = status;
      TM.toast('Hallazgo marcado como ' + FSTATE[status].toLowerCase(), { kind: 'ok' });
      await reload();
    }
    async function makeTicket(f) {
      const t = await api('findings/' + f.id + '/ticket', { method: 'POST' });
      TM.closeDrawer();
      TM.toast('Tarea de corrección creada', { kind: 'ok', action: { label: 'Abrir', run: () => TM.go('tablero', t.id) } });
      await reload();
    }

    /* ---------- estado ---------- */
    function drawStatus() {
      const pr = d.project;
      const startBtn = admin ? ui.btn(pr.audit_status === 'completed' || pr.audit_status === 'waived' ? 'Iniciar nueva auditoría' : 'Iniciar auditoría', { primary: pr.audit_status === 'pending', small: pr.audit_status !== 'pending', icon: 'play', onclick: start }) : null;
      const out = [];
      if (pr.audit_status === 'pending') {
        out.push(h('div', { class: 'audit-banner bad' },
          h('div', { class: 'audit-glyph' }, icon('audit', 20)),
          h('div', { class: 'grow' }, h('h3', null, 'Proyecto sin auditar'),
            h('div', { class: 'muted' }, pr.audit_required
              ? 'Los agentes no harán trabajo normal hasta completar la auditoría inicial (solo lectura: inventario, hallazgos con evidencia y lagunas) o eximirla con un motivo.'
              : 'La auditoría obligatoria está desactivada en este servidor, pero conviene hacerla.')),
          admin ? h('div', { class: 'row' }, ui.btn('Eximir con motivo', { ghost: true, onclick: waive }), startBtn) : null));
      } else if (pr.audit_status === 'in_progress') {
        const t = d.current_tickets || [];
        const ar = t.filter((x) => x.kind === 'audit_area');
        const done = ar.filter((x) => x.status === 'done').length;
        out.push(ui.card({ title: 'Auditoría en curso', icon: 'clock', sub: done + ' de ' + ar.length + ' áreas aprobadas',
          right: admin ? ui.btn('Cancelar auditoría', { small: true, danger: true, onclick: cancel }) : null,
          body: h('div', { class: 'col', style: 'gap:12px' },
            ui.bar(ar.length ? done / ar.length : 0, 'var(--warn)'),
            h('div', { class: 'muted small' }, 'Cada área la revisa un auditor especializado; apruébala en su tarea. Cuando todas estén aprobadas, el coordinador consolida el informe y tú lo apruebas.'),
            h('div', { class: 'list' }, t.map((x) => h('div', { class: 'li click', onclick: () => TM.go('tablero', x.id) },
              ui.avatar(x.assignee_id, 'sm'),
              h('div', { class: 'grow' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, x.title), h('div', { class: 'muted small' }, who(x.assignee_id) + (x.kind === 'audit_area' ? '' : ' · coordinación'))),
              ui.status(x.status)))) ) }));
      } else if (pr.audit_status === 'completed') {
        const stale = pr.audit_stale;
        out.push(h('div', { class: 'audit-banner ' + (stale ? 'warn' : 'ok') },
          h('div', { class: 'audit-glyph' }, icon(stale ? 'clock' : 'check', 20)),
          h('div', { class: 'grow' }, h('h3', null, stale ? 'Auditoría caducada' : 'Proyecto auditado'),
            h('div', { class: 'muted' }, 'El ' + TM.date(pr.audited_at) + (pr.audit_age_days != null ? ' (hace ' + pr.audit_age_days + (pr.audit_age_days === 1 ? ' día' : ' días') + ')' : '') + '.' + (stale ? ' Conviene repetirla.' : ''))),
          startBtn));
      } else {
        out.push(h('div', { class: 'audit-banner' },
          h('div', { class: 'audit-glyph' }, icon('flag', 20)),
          h('div', { class: 'grow' }, h('h3', null, 'Eximido de la auditoría inicial'), h('div', { class: 'muted' }, 'Motivo: ' + (pr.audit_waived_reason || 'sin motivo'))),
          startBtn));
      }
      statusBox.replaceChildren(...out);

      const f = d.findings || {};
      const high = (f.critical || 0) + (f.high || 0);
      statsBox.replaceChildren(
        ui.stat('Riesgos altos o críticos', String(high), 'abiertos', { color: high ? 'var(--bad)' : null, onclick: () => setFilter('grave', 'open,accepted', 'finding') }),
        ui.stat('Riesgos medios', String(f.medium || 0), 'abiertos', { color: f.medium ? 'var(--warn)' : null, onclick: () => setFilter('medium', 'open,accepted', 'finding') }),
        ui.stat('Lagunas', String(d.gaps || 0), 'por verificar', { onclick: () => setFilter('', 'open,accepted', 'gap') }),
        ui.stat('Inventario', String(d.inventory || 0), 'elementos', { onclick: () => { st.tab = 'inventory'; drawTabs(); } }),
      );
    }
    function setFilter(sev, states, kind) { st.sev = sev; st.states = states; st.kind = kind; st.tab = 'findings'; drawTabs(); }

    /* ---------- pestañas ---------- */
    function drawTabs() {
      const open = findings.filter((x) => x.status === 'open' || x.status === 'accepted').length;
      tabsBox.replaceChildren(ui.tabs([
        { id: 'findings', label: 'Hallazgos', count: open || '' },
        { id: 'inventory', label: 'Inventario', count: inventory.length || '' },
        { id: 'report', label: 'Informe' },
        { id: 'web', label: 'Navegador' },
      ], st.tab, (id) => { st.tab = id; drawBody(); }));
      drawBody();
    }
    function drawBody() {
      if (st.tab === 'inventory') body.replaceChildren(...drawInventory());
      else if (st.tab === 'report') body.replaceChildren(drawReport());
      else if (st.tab === 'web') body.replaceChildren(ui.card({ title: 'Lo que hicieron en la web', icon: 'globe', sub: 'Cada sesión del navegador de los agentes en este proyecto, con sus pasos, capturas y lo que se bloqueó.', body: ui.webTrail(p.id, { limit: 50 }) }));
      else body.replaceChildren(...drawFindings());
    }

    function drawFindings() {
      const states = st.states.split(',').filter(Boolean);
      const sevOk = (f) => !st.sev || (st.sev === 'grave' ? f.severity === 'critical' || f.severity === 'high' : f.severity === st.sev);
      const list = findings.filter((f) => sevOk(f) && (!states.length || states.includes(f.status)) && (!st.kind || f.kind === st.kind));
      const bar = h('div', { class: 'row wrap audit-filters' },
        ui.chips([{ id: '', label: 'Toda gravedad' }, { id: 'grave', label: 'Altas y críticas' }, ...Object.entries(SEV).map(([id, label]) => ({ id, label }))], st.sev, (v) => { st.sev = v; drawBody(); }),
        h('div', { class: 'grow' }),
        ui.select([['', 'Hallazgos y lagunas'], ['finding', 'Solo hallazgos'], ['gap', 'Solo lagunas']], st.kind, { onchange: (v) => { st.kind = v; drawBody(); } }),
        ui.select(STATES, st.states, { onchange: (v) => { st.states = v; drawBody(); } }));
      if (!list.length) return [bar, ui.card({ body: ui.empty(findings.length ? 'Nada con este filtro' : 'Sin hallazgos todavía', findings.length ? 'Prueba con otra gravedad o estado.' : 'Los auditores los irán anotando con su evidencia.', { icon: 'check' }) })];
      return [bar, h('div', { class: 'audit-list' }, list.map(findingRow))];
    }
    function findingRow(f) {
      const gap = f.kind === 'gap';
      const sel = ui.select(Object.entries(FSTATE), f.status, { onchange: (v) => setStatus(f, v).catch((e) => { TM.toast(e.message, { kind: 'bad' }); sel.value = f.status; }) });
      sel.classList.add('audit-state');
      sel.addEventListener('click', (e) => e.stopPropagation());
      const canTicket = !gap && (f.status === 'open' || f.status === 'accepted');
      return h('div', { class: 'card hover click audit-f sev-' + f.severity, onclick: () => openFinding(f) },
        h('div', { class: 'row', style: 'align-items:flex-start' },
          h('div', { class: 'grow' },
            h('div', { class: 'row wrap', style: 'gap:6px;margin-bottom:6px' },
              gap ? ui.badge('Laguna · sin verificar', 'vio') : ui.badge(SEV[f.severity] || f.severity, SEV_TONE[f.severity], { dot: true }),
              h('span', { class: 'muted small' }, areaName(f.area) + ' · ' + who(f.author) + ' · ' + TM.ago(f.created_at))),
            h('div', { class: 'audit-ft' }, f.title),
            f.evidence ? h('div', { class: 'muted small audit-clamp' }, f.evidence) : null),
          h('div', { class: 'row', style: 'gap:6px', onclick: (e) => e.stopPropagation() },
            canTicket ? ui.btn('Crear tarea', { small: true, icon: 'plus', title: 'Crear una tarea para corregirlo', onclick: () => makeTicket(f) }) : null,
            sel)));
    }
    function openFinding(f) {
      const gap = f.kind === 'gap';
      TM.drawer({
        title: f.title, sub: (gap ? 'Laguna sin verificar' : 'Gravedad ' + (SEV[f.severity] || f.severity).toLowerCase()) + ' · ' + areaName(f.area),
        render(b) {
          const sel = ui.select(Object.entries(FSTATE), f.status, { onchange: (v) => setStatus(f, v).catch((e) => TM.toast(e.message, { kind: 'bad' })) });
          b.append(
            ui.kv([['Estado', sel], ['Área', areaName(f.area)], ['Quién lo anotó', h('span', { class: 'row', style: 'gap:8px' }, ui.avatar(f.author, 'sm'), who(f.author))], ['Fecha', TM.datetime(f.created_at)], f.updated_at !== f.created_at ? ['Último cambio', TM.datetime(f.updated_at)] : null]),
            h('div', null, h('div', { class: 'lbl', style: 'margin-bottom:6px' }, 'Evidencia'), f.evidence ? ui.md(f.evidence) : h('div', { class: 'muted' }, 'Sin evidencia.')),
            h('div', null, h('div', { class: 'lbl', style: 'margin-bottom:6px' }, 'Recomendación'), f.recommendation ? ui.md(f.recommendation) : h('div', { class: 'muted' }, 'Sin recomendación.')),
            !gap && (f.status === 'open' || f.status === 'accepted') ? h('div', null, ui.btn('Crear tarea de corrección', { primary: true, icon: 'plus', onclick: () => makeTicket(f) })) : null,
            f.ticket_id ? h('div', null, ui.btn('Ver la tarea', { icon: 'board', onclick: () => TM.go('tablero', f.ticket_id) })) : null);
        },
      });
    }

    function drawInventory() {
      if (!inventory.length) return [ui.card({ body: ui.empty('Inventario vacío', 'Los auditores lo rellenan mientras revisan: servidores, equipos, servicios, licencias…', { icon: 'board' }) })];
      const out = h('div', { class: 'col', style: 'gap:14px' });
      const fill = () => {
        const q = st.invQ.trim().toLowerCase();
        const items = q ? inventory.filter((i) => (i.name + ' ' + i.details + ' ' + i.category).toLowerCase().includes(q)) : inventory;
        const byCat = {};
        for (const i of items) (byCat[i.category] = byCat[i.category] || []).push(i);
        const cards = Object.entries(byCat).map(([cat, list]) => ui.card({ title: cat, right: ui.badge(String(list.length)),
          body: ui.table([{ label: 'Nombre', width: '34%', render: (i) => h('span', { style: 'font-weight:600' }, i.name) }, { label: 'Detalle', render: (i) => i.details ? h('span', { class: 'muted' }, i.details) : '—' }], list) }));
        out.replaceChildren(...(cards.length ? cards : [ui.card({ body: ui.empty('Nada coincide', 'Prueba con otra palabra.', { icon: 'search' }) })]));
      };
      const search = ui.input({ placeholder: 'Buscar en el inventario…', value: st.invQ, oninput: (e) => { st.invQ = e.target.value; fill(); } });
      fill();
      return [h('div', { class: 'audit-search' }, icon('search', 15), search), out];
    }

    function drawReport() {
      if (!d.report) return ui.card({ body: ui.empty('Todavía no hay informe', 'Cuando todas las áreas estén aprobadas, el coordinador consolida el informe y aparece aquí.', { icon: 'audit' }) });
      const last = (d.audits || []).find((a) => a.has_report);
      return ui.card({ title: 'Informe del coordinador', icon: 'audit', sub: last ? 'Auditoría ' + (last.version ? 'v' + last.version : '') + (last.completed_at ? ' · ' + TM.date(last.completed_at) : '') : null,
        right: ui.btn('Copiar', { small: true, ghost: true, icon: 'copy', onclick: () => navigator.clipboard.writeText(d.report).then(() => TM.toast('Informe copiado', { kind: 'ok' }), () => TM.toast('No se ha podido copiar', { kind: 'bad' })) }),
        body: ui.md(d.report) });
    }

    function draw() { drawStatus(); drawTabs(); }
    async function reload() { await load(); draw(); }

    await load();
    root.replaceChildren(head, statusBox, statsBox, h('div', { class: 'section' }, tabsBox), body);
    draw();

    // En vivo: sin pisar lo que se está escribiendo o eligiendo.
    const busy = () => { const a = document.activeElement; return a && root.contains(a) && /INPUT|TEXTAREA|SELECT/.test(a.tagName); };
    const quiet = () => { if (!busy()) reload().catch(() => {}); };
    ctx.onChange(quiet);
    ctx.poll(() => { if (d && d.project.audit_status === 'in_progress') quiet(); }, 20000);
  },
});
