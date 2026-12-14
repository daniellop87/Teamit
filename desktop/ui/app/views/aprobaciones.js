// Aprobaciones: los planes que esperan permiso para actuar y los cambios que un agente propone hacer en un sistema real.
// Nada de lo que modifica se hace sin una persona, salvo lo que la autonomía del proyecto deja aprobar solo (y se dice).
TM.view('aprobaciones', {
  title: 'Aprobaciones', icon: 'shield', group: 'Trabajo', order: 10,
  async render(root, param, ctx) {
    const { h, ui, api, icon } = TM;
    const p = TM.project();
    if (!p) {
      root.replaceChildren(ui.head('Aprobaciones'), ui.empty('Elige un proyecto', 'Las aprobaciones van por proyecto. Elige uno arriba.', { icon: 'shield' }));
      return;
    }

    const AUTONOMY = {
      consultar: ['Solo consultan', 'Los agentes nunca actúan en este proyecto, así que aquí no llegarán planes para aprobar.', ''],
      proponer: ['Te piden permiso para todo', 'Cada plan y cada cambio en un sistema espera aquí tu decisión.', 'blue'],
      confiar: ['Confías en lo sencillo', 'Los planes de prioridad baja y media se aprueban solos; lo alto y lo urgente te lo preguntan aquí.', 'blue'],
      autonomo: ['Actúan solos', 'Los planes se aprueban solos y los cambios en tus sistemas se hacen sin preguntar. Todo queda en el historial.', 'warn'],
    };
    const AP_ST = { pending: ['Pendiente', 'warn'], approved: ['Aprobado', 'ok'], consumed: ['Aprobado y ejecutado', 'ok'], rejected: ['Rechazado', 'bad'], revoked: ['Revocado', ''], expired: ['Caducado', ''], cancelled: ['Anulado', ''] };
    const CH_ST = { proposed: ['Propuesto', 'warn'], running: ['Haciéndose', 'ac'], applied: ['Hecho', 'ok'], failed: ['Falló', 'bad'], dismissed: ['Descartado', ''], redirected: ['Cambiado por ti', 'blue'] };
    const aname = (id) => (TM.agent(id) || {}).name || id || 'Un agente';
    const canDecide = () => TM.isAdmin() || (TM.project() || {}).my_role === 'manager';
    const bad = (e) => TM.toast(e.message, { kind: 'bad' });
    const autoBy = (by) => /^autonom[ií]a/.test(String(by || ''));
    const ruleBy = (by) => /^regla:/.test(String(by || ''));
    const byLabel = (by) => (autoBy(by) ? 'la autonomía del proyecto' : ruleBy(by) ? 'un permiso recordado' : String(by || '').replace(/^user:/, ''));
    const openTicket = (id) => TM.go('tablero', id);

    /* ---------- datos ---------- */
    let approvals = [], changes = [];
    const plans = new Map();
    async function load() {
      const [ap, ch] = await Promise.all([
        api('approvals?project_id=' + encodeURIComponent(p.id)),
        api('changes').catch(() => []),
      ]);
      approvals = ap || [];
      changes = (ch || []).filter((c) => c.project_id === p.id || (!c.project_id && TM.isAdmin()));
      // El texto entero de cada plan pendiente (la lista solo trae el principio).
      const need = approvals.filter((a) => (a.status === 'pending' || a.status === 'approved') && !plans.has(a.id)).slice(0, 30);
      await Promise.all(need.map((a) => api('approvals/' + a.id).then((x) => plans.set(a.id, x.plan_text)).catch(() => {})));
    }

    /* ---------- decisiones ---------- */
    async function decide(a, action) {
      const body = {};
      if (action === 'approve') {
        if (!await TM.confirm('Vas a autorizar a ' + aname(a.agent_id) + ' a hacer exactamente el plan propuesto, una sola vez. ¿Lo has revisado?', { title: 'Aprobar y ejecutar', ok: 'Aprobar y ejecutar' })) return;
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
      await refresh();
    }
    async function apply(c) {
      if (!await TM.confirm('Se hará exactamente lo que ves en ' + (c.connector_name || 'el sistema') + ', una sola vez. Esto no se puede deshacer desde Teamit.', { title: 'Hacer este cambio', ok: 'Hacer el cambio' })) return;
      try {
        const r = await api('changes/' + c.id + '/apply', { method: 'POST', body: {} });
        if (r.status === 'applied') TM.toast('Cambio hecho', { kind: 'ok' }); else TM.toast('No se pudo hacer: ' + (r.error || 'error desconocido'), { kind: 'bad' });
      } catch (e) { bad(e); }
      await refresh();
    }
    async function dismiss(c) {
      try { await api('changes/' + c.id + '/dismiss', { method: 'POST', body: {} }); TM.done('Cambio descartado', c.id); } catch (e) { bad(e); }
      await refresh();
    }
    // «Pedir otra cosa»: un cuadro en la misma tarjeta; lo que escribas vuelve al agente, que lo estudia de nuevo.
    function redirect(c, row) {
      const box = Inbox.redirectBox({
        who: aname(c.agent_id),
        onCancel: () => { box.replaceWith(row); },
        onSend: async (text) => {
          await api('changes/' + c.id + '/redirect', { method: 'POST', body: { text } });
          TM.done('Se lo he pasado a ' + aname(c.agent_id) + ': lo vuelve a estudiar y te propondrá otra cosa', c.id);
          await refresh();
        },
      });
      row.replaceWith(box);
      box.focusInput();
    }
    // Lo de un vistazo de un cambio: de quién es (lo que sepa su origen), de dónde viene y para quién.
    const withOwner = (c) => ({ ...c, owner: c.origin && c.origin.owner, mine: c.origin && c.origin.mine, owner_kind: c.origin && c.origin.owner_kind });

    /* ---------- piezas ---------- */
    function planBox(text) {
      const box = h('div', { class: 'appr-plan' }, ui.md(text || '(sin plan)'));
      const more = ui.btn('Ver el plan entero', { small: true, ghost: true, icon: 'down', onclick: () => { box.classList.add('open'); more.remove(); } });
      requestAnimationFrame(() => { if (box.scrollHeight <= box.clientHeight + 4) { box.classList.add('open'); more.remove(); } });
      return [box, more];
    }
    const ticketLink = (id, title) => h('a', { class: 'appr-ticket', onclick: () => openTicket(id), title: 'Abrir la tarea' }, title || 'Tarea');
    function approvalCard(a) {
      const mine = canDecide();
      return h('div', { class: 'card appr' },
        h('div', { class: 'appr-top' }, ui.avatar(a.agent_id),
          h('div', { class: 'grow' }, h('div', null, h('b', null, aname(a.agent_id)), h('span', { class: 'muted' }, ' pide permiso para actuar')), ticketLink(a.ticket_id, a.ticket_title)),
          h('span', { class: 'muted small' }, TM.ago(a.created_at))),
        planBox(plans.has(a.id) ? plans.get(a.id) : a.plan_preview),
        mine && a.perm ? TM.perm.bar(a.perm, { onDone: () => refresh(), labels: { once: 'Solo esta vez: aprobar y ejecutar', deny: 'No, rechazar' } }) : null,
        h('div', { class: 'row wrap' },
          mine && !a.perm ? ui.btn('Aprobar y ejecutar', { primary: true, icon: 'check', onclick: () => decide(a, 'approve') }) : null,
          mine && !a.perm ? ui.btn('Rechazar', { danger: true, onclick: () => decide(a, 'reject') }) : null,
          ui.btn('Abrir la tarea', { ghost: true, icon: 'board', onclick: () => openTicket(a.ticket_id) }),
          mine ? null : h('span', { class: 'muted small' }, 'Solo un administrador o el responsable del proyecto puede decidir.')));
    }
    function args(c) {
      const list = Object.entries(c.arguments || {});
      return list.length ? h('dl', { class: 'appr-args' }, list.map(([k, v]) => [h('dt', null, k), h('dd', null, h('code', null, typeof v === 'string' ? v : JSON.stringify(v)))])) : null;
    }
    function changeCard(c, opts = {}) {
      const mine = canDecide();
      const row = h('div', { class: 'row wrap' });
      // Las tres respuestas (solo esta vez, no, recordar) con el ámbito a la vista; «Pedir otra cosa» sigue donde estaba.
      if (c.perm) {
        row.append(TM.perm.bar(c.perm, { onDone: () => refresh(), labels: { once: 'Solo esta vez: hacer este cambio', deny: 'No, descartar' } }));
        if (c.source_type === 'ticket') row.append(ui.btn('Pedir otra cosa', { ghost: true, icon: 'chat', onclick: () => redirect(c, row) }));
      } else {
        row.append(
          ui.btn('Hacer este cambio', { primary: true, icon: 'bolt', onclick: () => apply(c) }),
          c.source_type === 'ticket' ? ui.btn('Pedir otra cosa', { icon: 'chat', onclick: () => redirect(c, row) }) : null,
          ui.btn('Descartar', { ghost: true, onclick: () => dismiss(c) }));
      }
      return h('div', { class: 'card appr' },
        h('div', { class: 'appr-top' }, ui.avatar(c.agent_id),
          h('div', { class: 'grow' }, h('div', null, h('b', null, aname(c.agent_id)), h('span', { class: 'muted' }, ' quiere cambiar algo en ' + (c.connector_name || 'un sistema externo'))),
            !opts.noTask && c.ticket_title && c.source_type === 'ticket' ? ticketLink(c.source_id, c.ticket_title) : null),
          h('span', { class: 'muted small' }, TM.ago(c.created_at))),
        h('h3', null, c.title),
        c.sentence ? h('div', { class: 'appr-sentence' }, c.sentence) : null,
        c.origin ? Inbox.originLine(withOwner(c), { noTask: true }) : null,
        c.reason ? h('div', { class: 'muted small' }, c.reason) : null,
        c.repeats ? h('div', { class: 'muted small' }, 'Lo ha vuelto a pedir ' + c.repeats + (c.repeats === 1 ? ' vez' : ' veces') + ' (es la misma petición, no se repite la tarjeta).') : null,
        c.sentence ? Inbox.rawDetails(c) : h('div', { class: 'appr-tool mono' }, icon('plug', 13), (c.connector_name || '?') + ' › ' + c.tool),
        c.sentence ? null : args(c),
        mine ? row
          : h('div', { class: 'muted small' }, 'Solo un administrador o el responsable del proyecto puede hacer cambios en sistemas externos.'));
    }
    function approvalRow(a) {
      const st = AP_ST[a.status] || [a.status, ''];
      const auto = autoBy(a.decided_by);
      const plan = h('div', { class: 'appr-lazy' });
      const d = h('details', { class: 'appr-row', dataset: { key: 'a:' + a.id } },
        h('summary', null, ui.avatar(a.agent_id, 'sm'),
          h('div', { class: 'grow' }, h('div', { class: 'ellipsis' }, h('b', null, a.ticket_title)),
            h('div', { class: 'muted small ellipsis' }, aname(a.agent_id) + ' · ' + (a.decided_at ? TM.datetime(a.decided_at) : TM.datetime(a.created_at)))),
          auto && (a.status === 'approved' || a.status === 'consumed') ? ui.badge('Autonomía', 'blue', { title: 'Aprobado solo por la autonomía del proyecto' }) : null,
          ruleBy(a.decided_by) ? ui.badge('Regla', 'blue', { title: 'Decidido por un permiso recordado' }) : null,
          ui.badge(st[0], st[1], { dot: true })),
        h('div', { class: 'appr-rowbody' },
          h('div', { class: 'small' }, auto && (a.status === 'approved' || a.status === 'consumed')
            ? h('b', null, 'Aprobado solo por la autonomía del proyecto.')
            : a.decided_by ? 'Decidido por ' + byLabel(a.decided_by) + '.' : null,
            a.status === 'approved' && a.expires_at ? ' Válido hasta ' + TM.datetime(a.expires_at) + '.' : null),
          a.note ? h('div', { class: 'muted small' }, 'Nota: ' + a.note) : null,
          plan,
          h('div', { class: 'row wrap' },
            ui.btn('Abrir la tarea', { small: true, ghost: true, icon: 'board', onclick: () => openTicket(a.ticket_id) }),
            a.status === 'approved' && canDecide() ? ui.btn('Revocar', { small: true, danger: true, onclick: () => decide(a, 'revoke') }) : null)));
      d.addEventListener('toggle', async () => {
        if (!d.open || plan.dataset.done) return;
        plan.dataset.done = '1';
        if (plans.has(a.id)) { plan.replaceChildren(h('div', { class: 'appr-plan open' }, ui.md(plans.get(a.id)))); return; }
        plan.replaceChildren(ui.loading('Cargando el plan…'));
        try { const x = await api('approvals/' + a.id); plans.set(a.id, x.plan_text); plan.replaceChildren(h('div', { class: 'appr-plan open' }, ui.md(x.plan_text || '(sin plan)'))); }
        catch (e) { plan.replaceChildren(ui.notice(e.message, 'bad')); delete plan.dataset.done; }
      });
      return d;
    }
    function changeRow(c) {
      const st = CH_ST[c.status] || [c.status, ''];
      const auto = autoBy(c.decided_by);
      const out = c.result && c.result.output;
      return h('details', { class: 'appr-row', dataset: { key: 'c:' + c.id } },
        h('summary', null, ui.avatar(c.agent_id, 'sm'),
          h('div', { class: 'grow' }, h('div', { class: 'ellipsis' }, h('b', null, c.title)),
            h('div', { class: 'muted small ellipsis' }, (c.connector_name || '?') + ' › ' + c.tool + ' · ' + TM.datetime(c.decided_at || c.created_at))),
          auto ? ui.badge('Autonomía', 'blue', { title: 'Hecho solo por la autonomía del proyecto' }) : null,
          ruleBy(c.decided_by) ? ui.badge('Regla', 'blue', { title: 'Decidido por un permiso recordado' }) : null,
          ui.badge(st[0], st[1], { dot: true })),
        h('div', { class: 'appr-rowbody' },
          h('div', { class: 'small' }, auto ? h('b', null, 'Hecho solo por la autonomía del proyecto.') : ruleBy(c.decided_by) ? h('span', null, h('b', null, c.status === 'dismissed' ? 'Frenado por un permiso recordado. ' : 'Permitido por un permiso recordado. '), h('a', { onclick: () => TM.go('permisos') }, 'Ver permisos')) : c.decided_by ? 'Decidido por ' + byLabel(c.decided_by) + '.' : null),
          c.status === 'redirected' && c.note ? h('div', { class: 'appr-note' }, h('b', null, 'Le pediste otra cosa: '), c.note) : null,
          c.sentence ? h('div', { class: 'small' }, c.sentence) : null,
          c.reason ? h('div', { class: 'muted small' }, c.reason) : null,
          args(c),
          c.error ? ui.notice(c.error, 'bad') : null,
          out ? h('div', { class: 'appr-out' }, h('pre', { class: 'selectable' }, String(out))) : null,
          c.source_type === 'ticket' && c.ticket_title ? h('div', null, ui.btn('Abrir la tarea', { small: true, ghost: true, icon: 'board', onclick: () => openTicket(c.source_id) })) : null));
    }

    function groupedChanges(list) {
      const per = new Map();
      for (const c of list) if (c.source_type === 'ticket') per.set(c.source_id, (per.get(c.source_id) || 0) + 1);
      const out = [];
      const seen = new Set();
      for (const c of list) {
        if (!(c.source_type === 'ticket' && per.get(c.source_id) > 1)) { out.push(changeCard(c)); continue; }
        if (seen.has(c.source_id)) continue;
        seen.add(c.source_id);
        const same = list.filter((x) => x.source_type === 'ticket' && x.source_id === c.source_id);
        const o = c.origin || {};
        const where = o.client || o.project || '';
        out.push(h('div', { class: 'appr-group' },
          h('div', { class: 'appr-group-head' }, h('span', { class: 'muted' }, same.length + ' cambios para: '), ticketLink(c.source_id, c.ticket_title), where ? h('span', { class: 'muted' }, ' (' + where + ')') : null),
          same.map((x) => changeCard(x, { noTask: true }))));
      }
      return out;
    }

    /* ---------- pantalla ---------- */
    let tab = param === 'decididas' ? 'done' : 'pending';
    const body = h('div', { class: 'appr-body' });
    const tabsWrap = h('div', { class: 'appr-tabs' });
    function paint() {
      const pendA = approvals.filter((a) => a.status === 'pending');
      const pendC = changes.filter((c) => c.status === 'proposed');
      const doneA = approvals.filter((a) => a.status !== 'pending');
      const doneC = changes.filter((c) => c.status !== 'proposed');
      tabsWrap.replaceChildren(ui.tabs([
        { id: 'pending', label: 'Pendientes', count: pendA.length + pendC.length || '' },
        { id: 'done', label: 'Decididas', count: doneA.length + doneC.length || '' },
      ], tab, (id) => { tab = id; history.replaceState(null, '', '#/aprobaciones' + (id === 'done' ? '/decididas' : '')); paint(); }));
      const nodes = [];
      if (tab === 'pending') {
        if (!pendA.length && !pendC.length) {
          nodes.push(ui.card({ body: ui.empty('Nada que aprobar', 'Cuando un agente quiera cambiar algo, su plan aparecerá aquí y te avisaremos.', { icon: 'check' }) }));
        }
        if (pendC.length) {
          nodes.push(ui.section('Cambios en tus sistemas', ui.badge(String(pendC.length), 'warn'), 'Un agente propone hacer estos cambios en un sistema real. Si lo apruebas, se hace exactamente lo que ves, una sola vez.'),
            h('div', { class: 'col', style: 'gap:12px' }, groupedChanges(pendC)));
        }
        if (pendA.length) {
          nodes.push(ui.section('Planes', ui.badge(String(pendA.length), 'warn'), 'Hasta que decidas, el agente no cambia nada: solo lee.'),
            h('div', { class: 'col', style: 'gap:12px' }, pendA.map(approvalCard)));
        }
      } else {
        if (!doneA.length && !doneC.length) nodes.push(ui.card({ body: ui.empty('Todavía no hay decisiones', 'Aquí quedará lo aprobado, lo rechazado y lo que se aprobó solo.', { icon: 'shield' }) }));
        const live = doneA.filter((a) => a.status === 'approved');
        if (live.length) nodes.push(ui.section('Aprobados, aún sin ejecutar', null, 'Puedes revocarlos mientras no se hayan hecho.'), h('div', { class: 'card appr-list' }, live.map(approvalRow)));
        const restA = doneA.filter((a) => a.status !== 'approved');
        if (restA.length) nodes.push(ui.section('Planes'), h('div', { class: 'card appr-list' }, restA.map(approvalRow)));
        if (doneC.length) nodes.push(ui.section('Cambios en tus sistemas'), h('div', { class: 'card appr-list' }, doneC.map(changeRow)));
      }
      const open = new Set([...body.querySelectorAll('details[open]')].map((d) => d.dataset.key));
      body.replaceChildren(...nodes);
      // Lo que estaba desplegado sigue desplegado.
      if (open.size) body.querySelectorAll('details[data-key]').forEach((d) => { if (open.has(d.dataset.key)) d.open = true; });
    }
    async function refresh() {
      try { await load(); paint(); } catch (e) { bad(e); }
    }

    await load();
    const level = AUTONOMY[p.autonomy] ? p.autonomy : (p.allow_actions ? 'proponer' : 'consultar');
    const [lt, lx, tone] = AUTONOMY[level];
    root.replaceChildren(
      ui.head('Aprobaciones', 'Los agentes solo leen. Cuando uno quiere cambiar algo, te propone un plan y espera aquí tu decisión.',
        ui.btn('Permisos recordados', { ghost: true, icon: 'shield', onclick: () => TM.go('permisos') }),
        ui.btn('Actualizar', { ghost: true, icon: 'refresh', onclick: () => refresh() })),
      h('div', { class: 'col', style: 'gap:10px;margin-bottom:18px' },
        ui.notice(h('div', null, h('b', null, 'Autonomía del proyecto: ' + lt.toLowerCase() + '. '), lx,
          level === 'confiar' || level === 'autonomo' ? h('div', { class: 'small', style: 'margin-top:4px;opacity:.85' }, 'Lo que se aprueba solo aparece en «Decididas» como «Aprobado solo por la autonomía del proyecto».') : null),
        tone, { icon: 'shield', action: ui.btn('Cambiar', { small: true, onclick: () => TM.go('proyecto', 'ajustes') }) }),
        canDecide() ? null : ui.notice('Puedes ver los planes, pero solo un administrador o el responsable del proyecto puede decidir.', '', { icon: 'lock' })),
      tabsWrap, body);
    paint();

    // En vivo: no se repinta mientras hay una ventana abierta (un motivo a medio escribir).
    let busy = false;
    const live = async () => {
      if (busy || document.querySelector('.modal-wrap') || root.querySelector('.redir')) return; // ni con «Pedir otra cosa» a medio escribir
      busy = true;
      try { await load(); paint(); } catch { /* se reintenta en el siguiente aviso */ } finally { busy = false; }
    };
    ctx.onChange(live);
    ctx.poll(live, 60000);
  },
});
