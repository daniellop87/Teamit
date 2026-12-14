// Permisos recordados.
//  - TM.perm.card(perm, { onDone }): la tarjeta de una petición de acceso (quién, qué, dónde, qué cambiaría) con sus tres respuestas:
//    «Solo esta vez», «No» y «Recordar» (permitir siempre / no, nunca) con el ámbito y la duración a la vista.
//    Lo crítico (borrar, dinero, credenciales, permisos, auditoría…) solo admite «Solo esta vez» y «No», y se dice por qué.
//  - TM.perm.bar(perm, { onDone, labels }): solo la barra de respuestas, para tarjetas que ya cuentan lo que se pide.
//  - TM.perm.agentSection(agentId): lo que un agente puede hacer solo (para su ficha).
//  - La pantalla «Permisos recordados» (#/permisos): ver, editar, revocar y añadir reglas.
(function () {
  const T = () => window.TM;
  const KIND = { tool: 'Cambios en sistemas', plan: 'Planes de actuación', vm: 'Máquinas', secret: 'Credenciales' };
  const KIND_ICON = { tool: 'plug', plan: 'check', vm: 'vm', secret: 'key' };
  const EXPIRY = { forever: 'Para siempre', '30d': 'Durante 30 días', project_end: 'Hasta que acabe el proyecto' };
  const STATE = { active: ['Vigente', 'ok'], expired: ['Caducada', ''], revoked: ['Revocada', ''] };
  const bad = (e) => T().toast(e.message, { kind: 'bad' });
  const when = (ms) => (ms ? T().datetime(ms) : '—');
  const HOWTO_KINDS = new Set(['secret', 'plan', 'change', 'vm', 'chat']);

  function answerNow(perm, body) {
    return T().api('permisos/responder', { method: 'POST', body: { kind: perm.kind, id: perm.id, ...body } });
  }

  /* ---------------------------------------------------------------- el selector de ámbito */

  /** Los tres ejes del alcance con su valor más estrecho por defecto. Devuelve { node, value() }. */
  function scopePicker(perm) {
    const { h, ui } = T();
    const L = perm.scope_labels || {};
    const st = { agent: 'this', project: 'this', action: 'this', expiry: 'forever' };
    const wrap = h('div', { class: 'pm-scope' });
    const row = (label, key, options, note) => {
      const sel = ui.select(options, st[key], { onchange: (v) => { st[key] = v; } });
      sel.setAttribute('aria-label', label);
      return h('label', { class: 'pm-srow' }, h('span', { class: 'pm-slabel' }, label), sel, note ? h('span', { class: 'pm-snote' }, note) : null);
    };
    const who = perm.agent && perm.agent.name ? perm.agent.name : 'este agente';
    const wide = perm.can_widen || {};
    wrap.append(
      row('Quién', 'agent', [['this', 'Solo ' + who], ...(wide.agent ? [['any', 'Cualquier agente']] : [])], wide.agent ? '' : 'Ampliar a cualquier agente lo hace un administrador.'),
      row('Dónde', 'project', [['this', perm.project ? 'Solo ' + perm.project.name : 'Solo este proyecto'], ...(wide.project ? [['all', 'Todos los proyectos']] : [])], wide.project ? '' : 'Ampliar a todos los proyectos lo hace un administrador.'),
      L.all ? row('Qué', 'action', [['this', L.this], ['all', L.all]], L.wide_note || '') : h('div', { class: 'pm-srow' }, h('span', { class: 'pm-slabel' }, 'Qué'), h('span', { class: 'pm-fixed' }, L.this || perm.action), L.wide_note ? h('span', { class: 'pm-snote' }, L.wide_note) : null),
      row('Cuánto tiempo', 'expiry', (perm.expiries || []).map((e) => [e.id, EXPIRY[e.id] || e.label]), ''));
    return { node: wrap, value: () => ({ scope: { agent: st.agent, project: st.project, action: st.action }, expiry: st.expiry }) };
  }

  /* ---------------------------------------------------------------- la barra de respuestas */

  function bar(perm, o = {}) {
    const { h, ui, icon } = T();
    const done = async (body, okText) => {
      try {
        const r = await answerNow(perm, body);
        T().toast(okText, { kind: 'ok' });
        if (o.onDone) await o.onDone(r);
        return r;
      } catch (e) { bad(e); return null; }
    };
    const L = Object.assign({ once: 'Solo esta vez', deny: 'No', always: 'Recordar: permitir siempre', never: 'No, nunca' }, o.labels || {});
    const wrap = h('div', { class: 'pm-bar' });
    const buttons = h('div', { class: 'row wrap', style: 'gap:8px' });
    const panel = h('div', { class: 'pm-panel' });
    panel.hidden = true;
    let mode = null;
    const open = (m) => {
      if (mode === m) { mode = null; panel.hidden = true; return; }
      mode = m;
      panel.hidden = false;
      const sp = scopePicker(perm);
      const allow = m === 'always';
      panel.replaceChildren(
        h('div', { class: 'pm-ptitle' }, allow ? 'Recordar que puede hacerlo sin preguntar' : 'Recordar que no puede hacerlo'),
        h('div', { class: 'muted small' }, allow
          ? 'Se hace esto ahora y la próxima vez que coincida con lo que eliges aquí, se hará sin preguntarte. Lo verás en el historial como «permitido por regla».'
          : 'Se rechaza esto ahora y la próxima vez que coincida, se frena y el agente recibe un aviso de que no está autorizado.'),
        sp.node,
        h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' },
          ui.btn(allow ? 'Hacerlo y recordarlo' : 'Rechazar y recordarlo', { primary: allow, danger: !allow, small: true, icon: allow ? 'check' : 'x', onclick: () => done({ decision: allow ? 'always' : 'never', ...sp.value() }, allow ? 'Hecho, y lo recordaré' : 'Rechazado, y lo recordaré') }),
          ui.btn('Cancelar', { ghost: true, small: true, onclick: () => open(m) }),
          h('a', { class: 'pm-link', onclick: () => T().go('permisos') }, 'Ver los permisos recordados')));
    };
    buttons.append(ui.btn(L.once, { primary: true, icon: 'check', onclick: () => done({ decision: 'once' }, 'Hecho') }));
    if (perm.rememberable) buttons.append(ui.btn(L.always, { icon: 'shield', onclick: () => open('always') }));
    buttons.append(ui.btn(L.deny, { danger: true, onclick: () => done({ decision: 'deny' }, 'Rechazado') }));
    if (perm.deniable_forever) buttons.append(ui.btn(L.never, { ghost: true, onclick: () => open('never') }));
    // «Así no, hazlo así»: en todo lo que pide un agente (no se concede nada; vuelve con la indicación).
    if (o.howto !== false && T().howTo && HOWTO_KINDS.has(perm.kind)) buttons.append(T().howTo.button(perm.kind, perm.id, { onDone: o.onDone }));
    wrap.append(buttons);
    if (!perm.rememberable) {
      const why = perm.critical ? perm.critical.why : perm.blocked;
      wrap.append(h('div', { class: 'pm-why' }, icon('lock', 13),
        h('span', null, perm.critical ? 'Esto no se puede recordar: ' + why + '. Se decide cada vez.' : 'No se puede recordar: ' + why + '.')));
    }
    wrap.append(panel);
    return wrap;
  }

  /** Lo que se pide, en claro, con sus facts. */
  function summary(perm) {
    const { h, icon } = T();
    const rows = [
      ['Agente', perm.agent && perm.agent.name ? perm.agent.name + (perm.agent.title ? ' · ' + perm.agent.title : '') : ''],
      ['Quiere', perm.action],
      ['Dónde', perm.target],
      ['Proyecto', perm.project && perm.project.name],
      ...(perm.facts || []).map((f) => [f.label, f.value]),
    ].filter((r) => r[1]);
    const out = h('div', { class: 'pm-sum' },
      h('dl', null, rows.map(([k, v]) => [h('dt', null, k), h('dd', null, v)])));
    if (perm.changes) out.append(h('div', { class: 'pm-changes' }, icon('bolt', 13), h('span', null, perm.changes)));
    return out;
  }

  function card(perm, o = {}) {
    const { h } = T();
    return h('div', { class: 'pm-card' }, o.noSummary ? null : summary(perm), bar(perm, o));
  }

  /* ---------------------------------------------------------------- ficha del agente */

  function agentSection(agentId) {
    const { h, ui, api } = T();
    const box = h('div', { class: 'pm-agent' }, ui.loading('Cargando…'));
    api('permisos/agente/' + encodeURIComponent(agentId)).then((list) => {
      const allow = list.filter((r) => r.effect === 'allow');
      const deny = list.filter((r) => r.effect === 'deny');
      if (!list.length) {
        box.replaceChildren(h('div', { class: 'muted small' }, 'Todavía no tiene permisos recordados: todo lo que quiera cambiar te lo pregunta.'),
          h('a', { class: 'pm-link', onclick: () => T().go('permisos') }, 'Ver los permisos recordados'));
        return;
      }
      const line = (r) => h('div', { class: 'pm-aline' }, h('span', { class: 'grow' }, r.sentence), h('span', { class: 'muted small' }, r.uses ? r.uses + (r.uses === 1 ? ' uso' : ' usos') : 'sin usar'));
      box.replaceChildren(
        allow.length ? h('div', null, h('div', { class: 'pm-ahead' }, 'Puede hacer solo'), allow.map(line)) : null,
        deny.length ? h('div', null, h('div', { class: 'pm-ahead' }, 'Tiene prohibido'), deny.map(line)) : null,
        h('a', { class: 'pm-link', onclick: () => T().go('permisos') }, 'Gestionar los permisos recordados'));
    }).catch((e) => box.replaceChildren(ui.notice(e.message, 'bad')));
    return box;
  }

  /* ---------------------------------------------------------------- pantalla «Permisos recordados» */

  T().view('permisos', {
    title: 'Permisos recordados', icon: 'shield', group: 'Trabajo', order: 11,
    async render(root, param, ctx) {
      const { h, ui, api, icon } = T();
      const me = T().isAdmin();
      let rules = [];
      let stateTab = 'active';
      let groupBy = 'agent';
      const body = h('div', { class: 'pm-body' });
      const tabs = h('div', { class: 'pm-tabs' });

      async function load() { rules = await api('permisos/reglas'); }
      async function refresh() { try { await load(); paint(); } catch (e) { bad(e); } }
      const canEdit = (r) => me || (r.project_id && r.agent_id && ((T().project() || {}).id === r.project_id ? (T().project() || {}).my_role === 'manager' : true));

      async function revoke(r) {
        if (!await T().confirm('Dejará de aplicarse ahora mismo. Si el agente lo vuelve a pedir, te lo preguntará otra vez.', { title: 'Revocar este permiso', ok: 'Revocar', danger: true })) return;
        try { await api('permisos/reglas/' + r.id, { method: 'DELETE' }); T().toast('Permiso revocado', { kind: 'ok' }); } catch (e) { bad(e); }
        await refresh();
      }
      async function patch(r, body, okText) {
        try { await api('permisos/reglas/' + r.id, { method: 'PATCH', body }); T().toast(okText, { kind: 'ok' }); } catch (e) { bad(e); }
        await refresh();
      }

      function editor(r) {
        const st = { expiry: r.work_id ? 'project_end' : r.expires_at ? '30d' : 'forever', effect: r.effect };
        const sel = ui.select(Object.entries(EXPIRY).filter(([k]) => k !== 'project_end' || r.work_id), st.expiry, { onchange: (v) => { st.expiry = v; } });
        const eff = ui.select([['allow', 'Puede hacerlo sin preguntar'], ['deny', 'No puede hacerlo']], st.effect, { onchange: (v) => { st.effect = v; } });
        return h('div', { class: 'pm-edit' },
          h('label', { class: 'pm-srow' }, h('span', { class: 'pm-slabel' }, 'Qué pasa'), eff),
          h('label', { class: 'pm-srow' }, h('span', { class: 'pm-slabel' }, 'Cuánto tiempo'), sel),
          h('div', { class: 'row', style: 'gap:8px' },
            ui.btn('Guardar', { primary: true, small: true, onclick: () => patch(r, { effect: st.effect, expiry: st.expiry }, 'Permiso actualizado') }),
            ui.btn('Cancelar', { ghost: true, small: true, onclick: () => { openEdit = null; paint(); } })));
      }

      let openEdit = null;
      function ruleRow(r) {
        const st = STATE[r.state] || [r.state, ''];
        const mine = canEdit(r);
        return h('div', { class: 'pm-rule' + (r.state !== 'active' ? ' off' : '') },
          h('div', { class: 'pm-rtop' },
            h('span', { class: 'pm-eff ' + r.effect }, icon(r.effect === 'allow' ? 'check' : 'x', 13), r.effect === 'allow' ? 'Permitir' : 'No permitir'),
            h('div', { class: 'grow pm-rsent selectable' }, r.sentence),
            ui.badge(st[0], st[1], { dot: true })),
          h('div', { class: 'pm-rmeta' },
            h('span', null, 'Alcance: ' + [r.agent_name || 'cualquier agente', r.project_name || 'todos los proyectos', r.connector_name || null, r.tool ? 'solo «' + r.tool + '»' : r.kind === 'tool' ? 'acciones ordinarias' : null, r.target].filter(Boolean).join(' · ')),
            h('span', null, 'Creada por ' + String(r.created_by || '').replace(/^user:/, '') + ' · ' + when(r.created_at)),
            h('span', null, r.uses ? 'Usada ' + r.uses + (r.uses === 1 ? ' vez' : ' veces') + ' · última ' + when(r.last_used_at) : 'Sin usar todavía'),
            r.expires_at ? h('span', null, 'Caduca ' + when(r.expires_at)) : r.work_id ? h('span', null, 'Hasta que acabe el proyecto') : h('span', null, 'Sin caducidad'),
            r.revoked_at ? h('span', null, 'Revocada ' + when(r.revoked_at) + (r.revoked_by ? ' por ' + String(r.revoked_by).replace(/^user:/, '') : '')) : null),
          r.note ? h('div', { class: 'muted small' }, r.note) : null,
          openEdit === r.id ? editor(r) : null,
          r.state === 'active' && mine && openEdit !== r.id ? h('div', { class: 'row wrap', style: 'gap:8px' },
            ui.btn('Editar', { small: true, icon: 'edit', onclick: () => { openEdit = r.id; paint(); } }),
            ui.btn(r.effect === 'allow' ? 'Pasar a «No»' : 'Pasar a «Permitir»', { small: true, ghost: true, onclick: () => patch(r, { effect: r.effect === 'allow' ? 'deny' : 'allow' }, 'Permiso actualizado') }),
            ui.btn('Revocar', { small: true, danger: true, icon: 'trash', onclick: () => revoke(r) })) : null);
      }

      function paint() {
        const shown = rules.filter((r) => (stateTab === 'active' ? r.state === 'active' : r.state !== 'active'));
        const nActive = rules.filter((r) => r.state === 'active').length;
        tabs.replaceChildren(
          ui.tabs([{ id: 'active', label: 'Vigentes', count: nActive || '' }, { id: 'old', label: 'Caducadas y revocadas', count: rules.length - nActive || '' }], stateTab, (id) => { stateTab = id; paint(); }),
          ui.select([['agent', 'Agrupar por agente'], ['connector', 'Agrupar por conector o sistema'], ['kind', 'Agrupar por tipo']], groupBy, { onchange: (v) => { groupBy = v; paint(); } }));
        if (!shown.length) {
          body.replaceChildren(ui.card({ body: ui.empty(stateTab === 'active' ? 'Todavía no hay permisos recordados' : 'Nada caducado ni revocado',
            stateTab === 'active' ? 'Cuando contestes «Recordar» a una petición de un agente, la regla aparecerá aquí. Hasta entonces, todo lo que pida te lo pregunta.' : 'Las reglas que caduquen o revoques quedarán aquí como historial.', { icon: 'shield' }) }));
          return;
        }
        const groups = new Map();
        for (const r of shown) {
          const key = groupBy === 'agent' ? (r.agent_name || 'Cualquier agente') : groupBy === 'kind' ? (KIND[r.kind] || r.kind) : (r.connector_name || (r.kind === 'tool' ? 'Cualquier sistema' : KIND[r.kind] || r.kind));
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(r);
        }
        body.replaceChildren(...[...groups].map(([name, list]) => h('div', { class: 'pm-group' },
          h('div', { class: 'pm-ghead' }, h('b', null, name), h('span', { class: 'muted small' }, list.length + (list.length === 1 ? ' regla' : ' reglas'))),
          h('div', { class: 'col', style: 'gap:8px' }, list.map(ruleRow)))));
      }

      /* ---------- añadir a mano ---------- */
      async function addDialog() {
        const [agents, projects] = [T().state && T().state.agents ? T().state.agents : [], T().state && T().state.projects ? T().state.projects : []];
        const kindSel = ui.select(Object.entries(KIND), 'tool');
        const effSel = ui.select([['allow', 'Puede hacerlo sin preguntar'], ['deny', 'No puede hacerlo']], 'allow');
        const agentSel = ui.select([...(me ? [['', 'Cualquier agente']] : []), ...agents.map((a) => [a.id, a.name])], me ? '' : (agents[0] || {}).id);
        const projSel = ui.select([...(me ? [['', 'Todos los proyectos']] : []), ...projects.map((p) => [p.id, p.name])], (T().project() || {}).id || '');
        let connectors = [];
        try { connectors = (await api('mcp')).filter((c) => c.enabled !== false); } catch (e) { connectors = []; }
        const connSel = ui.select([['', 'Cualquier conector (solo «No»)'], ...connectors.map((c) => [c.id, c.name])], '');
        const toolIn = ui.input({ placeholder: 'Una herramienta concreta (vacío = las ordinarias del conector)' });
        const targetIn = ui.input({ placeholder: 'Plantilla de máquina o nombre de la credencial' });
        const expSel = ui.select([['forever', EXPIRY.forever], ['30d', EXPIRY['30d']]], 'forever');
        const noteIn = ui.input({ placeholder: 'Nota (opcional)' });
        const form = h('div', { class: 'col', style: 'gap:10px' },
          ui.field('Tipo', kindSel), ui.field('Qué pasa', effSel), ui.field('Agente', agentSel), ui.field('Proyecto', projSel),
          ui.field('Conector (para cambios en sistemas)', connSel), ui.field('Herramienta', toolIn), ui.field('Plantilla o credencial', targetIn),
          ui.field('Duración', expSel), ui.field('Nota', noteIn),
          h('div', { class: 'muted small' }, 'Lo crítico (borrar, dinero, credenciales, permisos, auditoría) nunca se puede dejar como «permitir siempre».'));
        const ok = await T().modal({ title: 'Añadir un permiso recordado', body: form, actions: [{ label: 'Añadir', primary: true, run: async () => {
          try {
            await api('permisos/reglas', { method: 'POST', body: {
              kind: kindSel.value, effect: effSel.value, agent_id: agentSel.value || null, project_id: projSel.value || null,
              connector_id: kindSel.value === 'tool' ? (connSel.value || null) : null, tool: kindSel.value === 'tool' ? (toolIn.value.trim() || null) : null,
              target: kindSel.value !== 'tool' && kindSel.value !== 'plan' ? (targetIn.value.trim() || null) : null, expiry: expSel.value, note: noteIn.value.trim(),
            } });
            return true;
          } catch (e) { bad(e); return false; }
        } }] });
        if (ok) { T().toast('Permiso añadido', { kind: 'ok' }); await refresh(); }
      }

      await load();
      root.replaceChildren(
        ui.head('Permisos recordados', 'Lo que has dejado que los agentes hagan solos (o les has prohibido) cuando te pidieron acceso. Lo crítico nunca se recuerda.',
          ui.btn('Añadir un permiso', { icon: 'plus', onclick: () => addDialog() })),
        ui.notice('Cada vez que una regla se usa queda en el historial («permitido por regla» o «frenado por regla»), sin avisarte. Revocar una regla la quita al instante.', '', { icon: 'shield' }),
        tabs, body,
        // «Indicar cómo hacerlo»: las rutas que has dejado dichas (por dónde conseguir ciertos datos en vez de pedir acceso).
        T().howTo ? T().howTo.routesCard() : null);
      paint();
      ctx.onChange(() => { if (!document.querySelector('.modal-wrap')) refresh(); });
    },
  });

  T().perm = { card, bar, summary, agentSection, scopePicker, answer: answerNow };
})();
