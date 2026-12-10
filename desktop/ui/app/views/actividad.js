// Actividad: uso y gasto de los agentes este mes (por agente, modelo y proyecto) y el registro de lo que ha pasado.
TM.view('actividad', {
  title: 'Actividad', icon: 'activity', group: 'Equipo y sistemas', order: 24,
  async render(root, _param, ctx) {
    const { h, ui, api, icon } = TM;
    const p = TM.project();
    const admin = TM.isAdmin();
    const head = ui.head('Actividad', 'Cuánto llevan gastado los agentes este mes frente a su presupuesto, y qué ha pasado últimamente.');
    if (!p && !admin) {
      root.replaceChildren(head, ui.card({ body: ui.empty('Elige un proyecto', 'La actividad se consulta proyecto a proyecto. Elige uno arriba.', { icon: 'activity' }) }));
      return;
    }
    const usd = (n) => '$' + Number(n || 0).toFixed(n < 1 ? 3 : 2);
    const num = (n) => Number(n || 0).toLocaleString('es-ES');
    const cap = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
    const tone = (r) => (r > 0.9 ? 'var(--bad)' : r > 0.7 ? 'var(--warn)' : 'var(--ok)');
    function renewText(ts) {
      const d = new Date(ts), now = new Date();
      const hm = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
      const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      if (days <= 0) return 'hoy, ' + hm;
      if (days === 1) return 'mañana, ' + hm;
      if (days < 7) return d.toLocaleDateString('es-ES', { weekday: 'long' }) + ', ' + hm;
      return d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) + ', ' + hm;
    }

    /* ---------- uso y gasto ---------- */
    const statsBox = h('div', { class: 'col act-stats', style: 'gap:14px' });
    function planUsage(b) {
      const rows = [];
      if (b.hold) rows.push(ui.notice(cap(b.hold.message) + '. Hasta entonces el equipo espera.', 'warn', { icon: 'clock' }));
      const u = b.usage;
      if (!u || !u.windows || !u.windows.length) rows.push(h('div', { class: 'muted' }, 'El uso del plan se sabrá en cuanto un agente haga su primera llamada.'));
      else {
        for (const w of u.windows) {
          const pct = w.utilization == null ? null : Math.round(w.utilization * 100);
          rows.push(h('div', { class: 'act-row' },
            h('div', { class: 'row' }, h('b', { class: 'grow' }, cap(w.name)),
              h('span', { style: pct == null && w.status === 'rejected' ? 'color:var(--bad)' : null }, pct == null ? (w.status === 'rejected' ? 'agotada' : 'disponible') : pct + ' % usado')),
            pct == null ? null : ui.bar(pct / 100, tone(pct / 100)),
            w.resets_at ? h('div', { class: 'muted small' }, 'Se renueva ' + renewText(w.resets_at)) : null));
        }
        rows.push(h('div', { class: 'muted small' }, 'Según Claude Code, ' + TM.datetime(u.at) + (u.overage ? ' · usando uso adicional' : '') + '.'));
      }
      return ui.card({ title: 'Uso de tu suscripción de Claude', icon: 'bolt', body: h('div', { class: 'col', style: 'gap:12px' }, rows) });
    }
    // Filas con barra: etiqueta, cifra principal, detalle y proporción.
    const barRow = (lead, label, value, sub, ratio, color) => h('div', { class: 'act-row' },
      h('div', { class: 'row', style: 'gap:9px' }, lead, h('div', { class: 'grow ellipsis', style: 'font-weight:600' }, label), h('b', { class: 'act-num' }, value)),
      ui.bar(ratio, color), sub ? h('div', { class: 'muted small' }, sub) : null);

    async function loadStats() {
      const s = await api('stats' + (p ? '?project_id=' + encodeURIComponent(p.id) : ''));
      const plan = s.billing && s.billing.mode === 'subscription';
      const tokens = (s.input_tokens || 0) + (s.output_tokens || 0);
      const since = s.month_start ? new Date(s.month_start).toLocaleDateString('es-ES', { day: 'numeric', month: 'long' }) : '';
      const out = [];
      if (plan) out.push(planUsage(s.billing));

      const q = s.quality || { rated: 0, good: 0, bad: 0 };
      out.push(h('div', { class: 'grid g4' },
        plan ? ui.stat('Tokens este mes', num(tokens), 'equivaldría a ' + usd(s.cost_usd) + ' a precio de API')
          : ui.stat('Gasto este mes', usd(s.cost_usd), num(tokens) + ' tokens · ' + usd(s.avg_cost_per_run) + ' de media'),
        ui.stat('Ejecuciones', num(s.runs), s.failed ? s.failed + (s.failed === 1 ? ' fallida' : ' fallidas') : 'ninguna fallida'),
        ui.stat('Calidad', q.rated ? Math.round((q.good / q.rated) * 100) + ' %' : '—', q.rated ? q.good + ' aprobadas, ' + q.bad + ' devueltas de ' + q.rated + ' valoradas' : 'todavía sin valorar', { color: q.rated && q.bad > q.good ? 'var(--warn)' : null }),
        ui.stat('En marcha', num((s.jobs || {}).running), ((s.jobs || {}).queued || 0) + ' en cola', { onclick: () => TM.go('hoy') })));

      // Presupuestos: del proyecto y, para administración, el global del servidor.
      if (!plan) {
        const rows = [];
        const pr = p && TM.state.projects.find((x) => x.id === p.id);
        if (pr && pr.budget_usd_month != null) {
          const spent = (s.by_project.find((x) => x.project_id === p.id) || {}).cost_usd || 0;
          const r = spent / (pr.budget_usd_month || 0.0001);
          rows.push(barRow(icon('flag', 15), 'Proyecto ' + pr.name, usd(spent) + ' de ' + usd(pr.budget_usd_month), Math.round(r * 100) + ' % del presupuesto mensual', r, tone(r)));
        }
        if (s.global_budget_usd_month != null && !p) {
          const r = s.cost_usd / (s.global_budget_usd_month || 0.0001);
          rows.push(barRow(icon('shield', 15), 'Todo el servidor', usd(s.cost_usd) + ' de ' + usd(s.global_budget_usd_month), Math.round(r * 100) + ' % del presupuesto mensual', r, tone(r)));
        }
        if (rows.length) out.push(ui.card({ title: 'Presupuesto', icon: 'flag', body: h('div', { class: 'col', style: 'gap:14px' }, rows) }));
      }

      // Por agente y por modelo, lado a lado.
      const agents = s.by_agent || [];
      const maxA = Math.max(0.0001, ...agents.map((a) => (plan ? a.runs : a.cost_usd)));
      const agentCard = ui.card({ title: 'Por agente', icon: 'team', sub: 'Los que más ' + (plan ? 'trabajan' : 'gastan') + ' este mes',
        body: agents.length ? h('div', { class: 'col', style: 'gap:14px' }, agents.map((a) => {
          const hasB = !plan && a.budget_usd_month != null;
          const r = hasB ? a.cost_usd / (a.budget_usd_month || 0.0001) : (plan ? a.runs : a.cost_usd) / maxA;
          return barRow(ui.avatar(a.agent_id, 'sm'), a.name, plan ? num(a.runs) : usd(a.cost_usd),
            num(a.runs) + (a.runs === 1 ? ' ejecución' : ' ejecuciones') + (hasB ? ' · presupuesto ' + usd(a.budget_usd_month) + ' (' + Math.round(r * 100) + ' %)' : ''),
            r, hasB ? tone(r) : 'var(--blue)');
        })) : h('div', { class: 'muted' }, 'Nadie ha trabajado todavía este mes.') });
      const models = s.by_model || [];
      const maxM = Math.max(1, ...models.map((m) => m.runs));
      const modelCard = ui.card({ title: 'Por modelo', icon: 'spark', sub: 'Qué modelos se usan y cómo salen',
        body: models.length ? h('div', { class: 'col', style: 'gap:14px' }, models.map((m) => {
          const rated = m.good + m.bad;
          return barRow(h('span', { class: 'act-dot', style: 'background:var(--vio)' }), m.model, num(m.runs) + (m.runs === 1 ? ' vez' : ' veces'),
            [plan ? num(m.tokens) + ' tokens' : usd(m.cost_usd), rated ? m.good + ' de ' + rated + ' bien' : 'sin valorar'].join(' · '),
            m.runs / maxM, 'var(--vio)');
        })) : h('div', { class: 'muted' }, 'Sin ejecuciones este mes.') });
      out.push(h('div', { class: 'grid g2' }, agentCard, modelCard));

      // Por proyecto: solo tiene sentido viendo todo el servidor.
      if (!p && (s.by_project || []).length) {
        const maxP = Math.max(0.0001, ...s.by_project.map((x) => (plan ? x.runs : x.cost_usd)));
        out.push(ui.card({ title: 'Por proyecto', icon: 'flag', body: h('div', { class: 'col', style: 'gap:14px' }, s.by_project.map((x) => {
          const hasB = !plan && x.budget_usd_month != null;
          const r = hasB ? x.cost_usd / (x.budget_usd_month || 0.0001) : (plan ? x.runs : x.cost_usd) / maxP;
          return barRow(icon('flag', 14), x.name, plan ? num(x.runs) : usd(x.cost_usd), num(x.runs) + ' ejecuciones' + (hasB ? ' · presupuesto ' + usd(x.budget_usd_month) : ''), r, hasB ? tone(r) : 'var(--ac)');
        })) }));
      }

      // Lo que está pendiente, en cifras pequeñas que llevan a su pantalla.
      const mini = (label, value, sub, go, warnIf) => h('div', { class: 'act-mini' + (go ? ' click' : ''), onclick: go ? () => TM.go(go) : null },
        h('div', { class: 'v', style: warnIf ? 'color:var(--warn)' : null }, String(value ?? 0)), h('div', { class: 'l' }, label), sub ? h('div', { class: 'muted small' }, sub) : null);
      const au = s.audits || {}, ap = s.approvals || {}, sla = s.sla || {}, mem = s.memory || {};
      out.push(ui.card({ title: 'De un vistazo', icon: 'eye', body: h('div', { class: 'act-minis' },
        mini('Aprobaciones pendientes', ap.pending, ap.approved_waiting ? ap.approved_waiting + ' aprobadas por ejecutar' : null, 'aprobaciones', ap.pending > 0),
        mini('Plazos vencidos', sla.overdue, (sla.due_soon || 0) + ' vencen en 24 h', 'tablero', sla.overdue > 0),
        mini('Riesgos altos abiertos', au.open_critical, null, 'auditoria', au.open_critical > 0),
        mini(p ? 'Sin auditar' : 'Proyectos sin auditar', au.pending, au.in_progress ? au.in_progress + ' en curso' : null, 'auditoria', au.pending > 0),
        mini('Consultas entre agentes', s.pending_consultas, 'pendientes de respuesta', null, false),
        mini('Recuerdos activos', mem.active, (mem.archived || 0) + ' archivados', 'memoria', false),
        s.subagents ? mini('Subagentes activos', s.subagents.active, (s.subagents.retired || 0) + ' retirados', 'equipo', false) : null) }));

      statsBox.replaceChildren(h('div', { class: 'muted small' }, (p ? p.name : 'Todo el servidor') + (since ? ' · desde el ' + since : '')), ...out);
    }

    /* ---------- registro ---------- */
    const L = {
      ticket_created: 'Creó una tarea', ticket_status: 'Cambió el estado de una tarea', create_tickets: 'Creó tareas', delegated: 'Delegó una tarea',
      run_succeeded: 'Terminó un trabajo', run_failed: 'Un trabajo ha fallado', run_cancelled: 'Se canceló un trabajo', run_orphaned: 'Un trabajo quedó a medias', run_acting: 'Empezó a hacer cambios', job_failed: 'Falló un trabajo en cola',
      approval_requested: 'Pidió permiso para un plan', approval_approved: 'Aprobó un plan', approval_rejected: 'Rechazó un plan', approval_expired: 'Caducó una aprobación', approval_consumed: 'Usó una aprobación', approval_cancelled: 'Canceló una aprobación', approval_revoked: 'Retiró una aprobación',
      audit_started: 'Inició la auditoría', audit_completed: 'Completó la auditoría', audit_cancelled: 'Canceló la auditoría', audit_waived: 'Eximió de la auditoría', audit_ready_to_consolidate: 'La auditoría está lista para consolidar', project_created_pending_audit: 'Creó un proyecto pendiente de auditar',
      finding_created: 'Anotó un hallazgo', finding_ticket_created: 'Creó una tarea desde un hallazgo',
      memory_created: 'Guardó un recuerdo', memory_reinforced: 'Reforzó un recuerdo', memory_edited: 'Editó un recuerdo', memory_deleted: 'Borró un recuerdo',
      verdict_good: 'Dio por bueno un trabajo', verdict_bad: 'Devolvió un trabajo', review_created: 'Pidió una revisión', review_completed: 'Completó una revisión', improvement_requested: 'Pidió una mejora',
      consulta_sent: 'Consultó a otro agente', consulta_answered: 'Respondió una consulta', consulta_failed: 'Una consulta no tuvo respuesta',
      subagent_created: 'Creó un subagente', subagent_retired: 'Retiró un subagente', skills_set: 'Cambió las habilidades de un agente',
      secret_used: 'Usó una credencial', secret_requested: 'Pidió una credencial',
      vm_requested: 'Pidió una máquina', vm_created: 'Creó una máquina', vm_approved: 'Aprobó una máquina', vm_rejected: 'Rechazó una máquina', vm_extended: 'Amplió una máquina', vm_destroyed: 'Destruyó una máquina', vm_failed: 'Falló una máquina', vm_snapshot: 'Hizo una instantánea', vm_rollback: 'Volvió a una instantánea', vm_policy_changed: 'Cambió la política de máquinas',
      lab_connected: 'Conectó con Proxmox', lab_test_started: 'Lanzó la prueba del laboratorio', hypothesis_created: 'Pidió validar una hipótesis',
      mcp_tool_called: 'Usó una integración', mcp_tools_used: 'Usó integraciones', mcp_registered: 'Añadió una integración', mcp_discovered: 'Descubrió herramientas de una integración', mcp_unavailable: 'Una integración no responde', mcp_policy: 'Cambió los permisos de una integración', mcp_policy_bulk: 'Cambió permisos de integraciones', mcp_action_applied: 'Aplicó una acción', mcp_action_dismissed: 'Descartó una acción', mcp_account_synced: 'Sincronizó una cuenta',
      watch_created: 'Creó una vigilancia', watch_failed: 'Falló una vigilancia', watch_item_accepted: 'Aceptó un aviso', watch_item_snoozed: 'Pospuso un aviso', watch_item_reminder: 'Volvió un aviso pospuesto',
      reminder_created: 'Apuntó un recordatorio', reminder_suggested: 'Sugirió un recordatorio', reminder_accepted: 'Aceptó un recordatorio', reminder_dismissed: 'Descartó un recordatorio', reminder_done: 'Hizo un recordatorio', reminder_snoozed: 'Pospuso un recordatorio', reminder_updated: 'Cambió un recordatorio', reminder_deleted: 'Borró un recordatorio', reminder_due: 'Llegó la hora de un recordatorio', reminder_settings: 'Cambió los ajustes de recordatorios',
      chat_action: 'Propuso una acción en la conversación', chat_action_applied: 'Aplicó una acción de la conversación',
      browser_used: 'Usó el navegador', browser_blocked: 'El navegador bloqueó un sitio no permitido', browser_action_applied: 'Hizo una acción aprobada en una web', browser_enabled: 'Encendió el navegador', browser_disabled: 'Apagó el navegador', browser_unavailable: 'El navegador no pudo arrancar',
      egress_denied: 'Bloqueó una salida a Internet', sla_breached: 'Venció un plazo', budget_blocked: 'Se paró por presupuesto',
      login: 'Entró en Teamit', login_failed: 'Intento de entrada fallido', settings_changed: 'Cambió los ajustes', setup_completed: 'Terminó la configuración inicial', restart_requested: 'Pidió reiniciar Teamit',
      backup_downloaded: 'Descargó una copia de seguridad', oauth_authorized: 'Autorizó una cuenta', project_access_changed: 'Cambió quién accede a un proyecto', undone: 'Deshizo un cambio',
      claude_checked: 'Comprobó la cuenta de Claude', claude_login_started: 'Empezó a entrar en Claude', maintenance: 'Mantenimiento',
    };
    const RES = { tickets: 'tareas', projects: 'proyectos', memory: 'memoria', findings: 'hallazgos', approvals: 'aprobaciones', vms: 'máquinas', lab: 'laboratorio', agents: 'el equipo', users: 'usuarios', vault: 'credenciales', mcp: 'integraciones', connectors: 'integraciones', watch: 'vigilancias', watches: 'vigilancias', inbox: 'la bandeja', chat: 'conversaciones', questions: 'preguntas', undo: 'deshacer', system: 'ajustes', settings: 'ajustes', improvements: 'mejoras', reviews: 'revisiones', jobs: 'la cola', designs: 'diseños' };
    const VERB = { post: 'Hizo un cambio en', put: 'Cambió', patch: 'Editó', delete: 'Borró algo en' };
    const CATS = [
      ['', 'Todo'], ['trabajo', 'Trabajo'], ['aprob', 'Aprobaciones'], ['audit', 'Auditoría'], ['mem', 'Memoria'], ['vm', 'Máquinas'], ['int', 'Integraciones'], ['acc', 'Accesos y ajustes'], ['ui', 'Cambios hechos a mano'],
    ];
    function cat(t) {
      if (t.includes('.')) return 'ui';
      if (/^(ticket|run|job|create_tickets|delegated|consulta|verdict|review|improvement|sla|budget|chat|watch)/.test(t)) return 'trabajo';
      if (/^approval/.test(t)) return 'aprob';
      if (/^(audit|finding|project_created)/.test(t)) return 'audit';
      if (/^(memory|skills|subagent)/.test(t)) return 'mem';
      if (/^(vm|lab|hypothesis)/.test(t)) return 'vm';
      if (/^(mcp|oauth|browser)/.test(t)) return 'int';
      return 'acc';
    }
    const CAT_ICON = { trabajo: 'bolt', aprob: 'check', audit: 'audit', mem: 'memory', vm: 'vm', int: 'plug', acc: 'key', ui: 'edit' };
    function label(t) {
      if (L[t]) return L[t];
      const m = /^([a-z_-]+)\.(post|put|patch|delete)$/.exec(t);
      if (m) return VERB[m[2]] + ' ' + (RES[m[1]] || m[1]);
      return cap(t.replace(/[_.]/g, ' '));
    }
    const isBad = (t) => /(failed|denied|breached|blocked|rejected|orphaned|unavailable)$/.test(t);
    const me = (TM.state.me || {}).username;
    function actorName(a) {
      a = String(a || '');
      if (a.startsWith('agent:')) return (TM.agent(a.slice(6)) || {}).name || a.slice(6);
      if (a.startsWith('user:')) return a.slice(5) === me ? 'Tú' : a.slice(5);
      if (a.startsWith('anon:')) return 'Desconocido';
      return a === 'system' ? 'Teamit' : a;
    }
    function actorAv(a) {
      a = String(a || '');
      if (a.startsWith('agent:')) return ui.avatar(a.slice(6), 'sm');
      return h('span', { class: 'act-who' + (a.startsWith('user:') ? '' : ' sys') }, icon(a.startsWith('user:') ? 'users' : a.startsWith('anon:') ? 'lock' : 'spark', 12));
    }
    function brief(e) {
      const d = e.detail || {};
      const bits = [];
      if (d.model) bits.push(d.model);
      if (d.cost_usd != null && Number(d.cost_usd) > 0) bits.push(usd(Number(d.cost_usd)));
      for (const k of ['title', 'name', 'connection', 'tool', 'reason', 'status', 'from', 'to']) if (typeof d[k] === 'string' && d[k] && bits.length < 3) bits.push(d[k].slice(0, 80));
      return bits.join(' · ');
    }

    const ev = { scope: 'all', who: '', cat: '', q: '', limit: 100 };
    let events = [];
    const evList = h('div', { class: 'act-events' });
    const evCount = h('span', { class: 'muted small' });
    const evSearch = ui.input({ placeholder: 'Buscar en el registro…', oninput: (e) => { ev.q = e.target.value; drawEvents(); } });
    async function loadEvents() {
      if (!admin) return;
      const qs = ['limit=' + ev.limit];
      if (ev.scope === 'project' && p) qs.push('project_id=' + encodeURIComponent(p.id));
      if (ev.who) qs.push('actor=' + encodeURIComponent(ev.who));
      events = await api('events?' + qs.join('&'));
      drawEvents();
    }
    function drawEvents() {
      const q = ev.q.trim().toLowerCase();
      const list = events.filter((e) => (!ev.cat || cat(e.type) === ev.cat) && (!q || (label(e.type) + ' ' + actorName(e.actor) + ' ' + brief(e) + ' ' + e.type).toLowerCase().includes(q)));
      evCount.textContent = list.length === events.length ? events.length + ' eventos' : list.length + ' de ' + events.length;
      if (!list.length) { evList.replaceChildren(ui.empty(events.length ? 'Nada con este filtro' : 'Sin actividad', events.length ? 'Prueba con otro filtro.' : 'Aquí aparecerá todo lo que hagan las personas y los agentes.', { icon: 'activity' })); return; }
      const out = [];
      let day = '';
      const today = new Date().toDateString(), yest = new Date(Date.now() - 86400000).toDateString();
      for (const e of list) {
        const ds = new Date(e.at).toDateString();
        if (ds !== day) {
          day = ds;
          out.push(h('div', { class: 'act-day' }, ds === today ? 'Hoy' : ds === yest ? 'Ayer' : new Date(e.at).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })));
        }
        const c = cat(e.type), b = brief(e);
        const sub = [b, ev.scope === 'all' && e.project_id && (!p || e.project_id !== p.id) ? TM.projectName(e.project_id) : ''].filter(Boolean).join(' · ');
        out.push(h('div', { class: 'act-ev' + (isBad(e.type) ? ' bad' : ''), onclick: () => openEvent(e) },
          h('span', { class: 'act-time' }, new Date(e.at).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })),
          h('span', { class: 'act-ic c-' + c }, icon(CAT_ICON[c] || 'activity', 13)),
          h('div', { class: 'grow', style: 'min-width:0' },
            h('div', { class: 'ellipsis' }, h('b', null, actorName(e.actor)), ' ', label(e.type).charAt(0).toLowerCase() + label(e.type).slice(1)),
            sub ? h('div', { class: 'muted small ellipsis' }, sub) : null),
          actorAv(e.actor),
          e.entity_type === 'ticket' && e.entity_id ? ui.iconBtn('out', { title: 'Abrir la tarea', size: 14, onclick: (x) => { x.stopPropagation(); TM.go('tablero', e.entity_id); } }) : null));
      }
      evList.replaceChildren(...out);
    }
    function openEvent(e) {
      TM.drawer({
        title: label(e.type), sub: actorName(e.actor) + ' · ' + TM.datetime(e.at),
        render(b) {
          b.append(ui.kv([
            ['Quién', h('span', { class: 'row', style: 'gap:8px' }, actorAv(e.actor), actorName(e.actor))],
            ['Cuándo', new Date(e.at).toLocaleString('es-ES')],
            ['Tipo', h('span', { class: 'mono' }, e.type)],
            e.project_id ? ['Proyecto', TM.projectName(e.project_id)] : null,
            e.entity_type ? ['Sobre', e.entity_type + (e.entity_id ? ' · ' + e.entity_id : '')] : null,
          ]));
          if (e.entity_type === 'ticket' && e.entity_id) b.append(h('div', null, ui.btn('Abrir la tarea', { icon: 'board', onclick: () => TM.go('tablero', e.entity_id) })));
          const d = e.detail || {};
          if (Object.keys(d).length) b.append(ui.section('Detalle'), h('pre', { class: 'act-json selectable' }, JSON.stringify(d, null, 2)));
        },
      });
    }
    function eventsCard() {
      const agentsOpt = TM.state.agents.filter((a) => !a.retired_at).map((a) => ['agent:' + a.id, a.name]);
      return h('div', null,
        ui.section('Registro de actividad', h('div', { class: 'row', style: 'gap:8px' }, evCount, ui.btn('Actualizar', { small: true, ghost: true, icon: 'refresh', onclick: loadEvents })), 'Lo que han hecho las personas y los agentes, lo más reciente primero'),
        ui.card({ body: h('div', { class: 'col', style: 'gap:12px' },
          h('div', { class: 'row wrap act-filters' },
            h('div', { class: 'act-search' }, icon('search', 14), evSearch),
            p ? ui.select([['all', 'Todos los proyectos'], ['project', 'Solo ' + p.name]], ev.scope, { onchange: (v) => { ev.scope = v; loadEvents().catch(bad); } }) : null,
            ui.select([['', 'Cualquiera'], ...(me ? [['user:' + me, 'Tú']] : []), ['system', 'Teamit'], ...agentsOpt], ev.who, { onchange: (v) => { ev.who = v; loadEvents().catch(bad); } }),
            ui.select([['100', 'Últimos 100'], ['200', 'Últimos 200'], ['500', 'Últimos 500']], String(ev.limit), { onchange: (v) => { ev.limit = Number(v); loadEvents().catch(bad); } })),
          ui.chips(CATS.map(([id, l]) => ({ id, label: l })), ev.cat, (v) => { ev.cat = v; drawEvents(); }),
          evList) }));
    }
    const bad = (e) => TM.toast(e.message, { kind: 'bad' });

    root.replaceChildren(head, ui.loading());
    await Promise.all([loadStats(), admin ? loadEvents().catch((e) => { evList.replaceChildren(ui.notice(e.message, 'bad')); }) : null]);
    const webCard = ui.card({ title: 'En la web', icon: 'globe', sub: 'Lo que hicieron los agentes con su navegador: cada página, cada paso y su captura.', body: ui.webTrail(p ? p.id : null, { limit: 10 }) });
    root.replaceChildren(head, statsBox, webCard, admin ? eventsCard() : ui.notice('El registro completo de actividad solo lo ven los administradores.', '', { icon: 'lock' }));

    // En vivo, sin pisar la búsqueda.
    ctx.onChange(() => {
      loadStats().catch(() => {});
      if (document.activeElement !== evSearch) loadEvents().catch(() => {});
    });
  },
});
