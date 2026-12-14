// Proyecto › panel de control del encargo (el resto de la ficha vive en proyecto_trabajo.js).
// TM.workPanel.resumen(c) · panel(c) · board(c) · connectors(c) · linksSection(c) · chat(c): cada una devuelve el nodo de su pestaña.
// `c` es el contexto de la ficha: { d (el detalle, ya con el panel), reload(), openTask(id), openDoc(x), fbButtons(...), fbBase(...), setTab(id), ui: { open: Set, sel: {} } }.
// Lo que escribe la persona (respuestas, notas) se conserva al volver a dibujar: los campos llevan data-keep.
(function () {
  const IMP = { alta: 'bad', media: 'warn', baja: '' };
  const IMP_LABEL = { alta: 'Importancia alta', media: 'Importancia media', baja: 'Importancia baja' };
  const DEP = {
    decision: { label: 'Decisión', icon: 'flag' }, pregunta: { label: 'Pregunta', icon: 'chat' }, pregunta_agente: { label: 'Pregunta', icon: 'chat' },
    faltante: { label: 'No lo encuentran', icon: 'search' }, aprobacion: { label: 'Plan por aprobar', icon: 'check' }, revision: { label: 'Por revisar', icon: 'eye' },
    cambio: { label: 'Permiso para un cambio', icon: 'shield' },
  };
  const COL_TONE = { pendiente: '', en_curso: 'blue', esperando: 'warn', revision: 'vio', hecha: 'ok' };
  const KIND_LABEL = { hallazgo: 'Hallazgo', riesgo: 'Riesgo', decision: 'Decisión tomada' };
  const SYS_ICON = { hub: 'design', cmdb: 'building', docs: 'doc', gestion: 'ticket' };

  const T = () => window.TM;
  const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* sin permiso: se copia con un campo temporal */ }
    const t = document.createElement('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0'; document.body.append(t); t.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; } t.remove(); return ok;
  }

  /* ---------------------------------------------------------------- piezas comunes */

  const who = (id, name) => { const { h, ui } = T(); return h('span', { class: 'wp-who' }, id ? ui.avatar(id, 'xs') : null, h('span', { class: 'ellipsis' }, name || '')); };
  const when = (ms) => (ms ? T().ago(ms) : '—');

  /** Un campo que sobrevive a volver a dibujar la pantalla (data-keep = clave estable). */
  function keep(el, key) { el.dataset.keep = key; return el; }

  /** Elementos que dependen de la persona, con la acción en línea de cada tipo. */
  function depItem(c, x, { numbered = true } = {}) {
    const { h, ui, api, icon } = T();
    const d = c.d;
    const k = 'dep-' + x.id;
    const isOpen = (name) => c.ui.open.has(k + name);
    const toggle = (name) => { const key = k + name; c.ui.open.has(key) ? c.ui.open.delete(key) : c.ui.open.add(key); c.repaint(); };
    const meta = DEP[x.type] || { label: x.type, icon: 'bell' };
    const done = async (fn, okText) => { try { await fn(); T().toast(okText, { kind: 'ok' }); c.ui.open.delete(k + 'a'); c.ui.open.delete(k + 'r'); c.ui.open.delete(k + 'p'); c.reload(); } catch (e) { T().toast(e.message, { kind: 'bad' }); } };
    const body = h('div', { class: 'wp-dbody' });
    const act = c.canAct;

    if (x.type === 'decision') {
      const sel = c.ui.sel[x.id] ?? (x.options.findIndex((o) => o.label === x.recommendation));
      const opts = x.options.map((o, i) => h('label', { class: 'wp-opt' + (sel === i ? ' on' : '') },
        h('input', { type: 'radio', name: 'opt-' + x.id, checked: sel === i, disabled: !act, onchange: () => { c.ui.sel[x.id] = i; c.repaint(); } }),
        h('div', { class: 'grow' },
          h('div', { class: 'row', style: 'gap:6px' }, h('b', null, o.label), x.recommendation === o.label ? ui.badge('Recomendada', 'ok') : null),
          o.pros ? h('div', { class: 'small wp-pro' }, h('span', null, 'A favor: '), o.pros) : null,
          o.cons ? h('div', { class: 'small wp-con' }, h('span', null, 'En contra: '), o.cons) : null)));
      const custom = keep(ui.input({ placeholder: 'O escribe otra decisión…' }), 'dec-custom-' + x.id);
      const note = keep(ui.input({ placeholder: 'Nota para el equipo (opcional)' }), 'dec-note-' + x.id);
      custom.disabled = note.disabled = !act;
      body.append(x.why ? h('div', { class: 'muted small' }, 'Por qué la recomiendan: ' + x.why) : null, h('div', { class: 'wp-opts' }, opts), custom, note,
        act ? h('div', { class: 'row' }, ui.btn('Decidir', { primary: true, small: true, icon: 'check', onclick: () => {
          const text = custom.value.trim();
          const option = text ? null : sel;
          if (option == null || option < 0) { if (!text) throw new Error('Elige una opción o escribe otra'); }
          return done(() => api('work/' + d.id + '/items/' + x.id + '/decide', { method: 'POST', body: { option, custom: text, note: note.value.trim() } }), 'Decisión tomada: se la hemos pasado al equipo');
        } })) : null);
    } else if (x.type === 'pregunta_agente') {
      const ans = keep(ui.textarea({ rows: 2, placeholder: 'Tu respuesta para ' + (x.agent || 'el agente') }), 'ans-' + x.id); ans.disabled = !act;
      body.append(ans, act ? ui.btn('Responder', { primary: true, small: true, icon: 'send', onclick: () => done(() => api('work/' + d.id + '/questions/' + x.id + '/answer', { method: 'POST', body: { answer: ans.value.trim() } }), 'Respuesta enviada') }) : null);
    } else if (x.type === 'pregunta' || x.type === 'faltante') {
      if (x.detail) body.append(h('div', { class: 'muted small selectable' }, x.detail));
      if (act) {
        const bar = h('div', { class: 'row wrap', style: 'gap:6px' },
          ui.btn('Aportar información', { small: true, primary: isOpen('a'), icon: 'edit', onclick: () => toggle('a') }),
          ui.btn('No lo tengo / no lo sé', { small: true, ghost: true, onclick: () => done(() => api('work/' + d.id + '/items/' + x.id + '/answer', { method: 'POST', body: { mode: 'no_se' } }), 'Anotado: el equipo seguirá sin ese dato') }),
          ui.btn('Pregúntaselo a…', { small: true, ghost: true, icon: 'person', onclick: () => toggle('p') }));
        body.append(bar);
        if (isOpen('a')) {
          const ta = keep(ui.textarea({ rows: 3, placeholder: 'Escribe lo que sepas o adjunta un texto' }), 'apo-' + x.id);
          const file = h('input', { type: 'file', accept: '.txt,.md,.csv,.json,.log,.xml,.yml,.yaml,.ini,.conf', class: 'wp-file', onchange: () => {
            const f = file.files[0]; if (!f) return;
            if (f.size > 100000) { T().toast('El adjunto es muy grande (100 KB como máximo): pega solo lo importante', { kind: 'bad' }); return; }
            const r = new FileReader(); r.onload = () => { ta.value = (ta.value ? ta.value + '\n\n' : '') + '[' + f.name + ']\n' + String(r.result).slice(0, 20000); }; r.readAsText(f);
          } });
          body.append(ta, h('div', { class: 'row wrap', style: 'gap:8px' }, h('label', { class: 'wp-attach' }, icon('plus', 13), 'Adjuntar texto', file),
            h('span', { class: 'grow' }), ui.btn('Enviar a los agentes', { primary: true, small: true, icon: 'send', onclick: () => done(() => api('work/' + d.id + '/items/' + x.id + '/answer', { method: 'POST', body: { mode: 'aporte', text: ta.value.trim() } }), 'Enviado: se lo hemos pasado al agente') })));
        }
        if (isOpen('p')) {
          const sel = ui.select(d.team.filter((m) => m.kind === 'agent').map((m) => [m.id, m.name + (m.title ? ' · ' + m.title : '')]), (d.team.find((m) => m.id !== x.agent_id) || {}).id || '');
          body.append(h('div', { class: 'row', style: 'gap:8px' }, sel, ui.btn('Preguntar', { small: true, primary: true, onclick: () => done(() => api('work/' + d.id + '/items/' + x.id + '/answer', { method: 'POST', body: { mode: 'derivar', to: sel.value } }), 'Preguntado: la respuesta saldrá en la conversación') })));
        }
      }
      if (x.asked && x.asked.length) body.append(h('div', { class: 'muted small' }, 'Preguntado a ' + x.asked.map((a) => (T().agent(a) || {}).name || a).join(', ') + ' en la conversación.'));
    } else if (x.type === 'cambio' || (x.type === 'aprobacion' && x.perm)) {
      // Las tres respuestas en la misma tarjeta: solo esta vez, no o recordar (con su ámbito).
      if (x.repeats) body.append(h('div', { class: 'muted small' }, 'Lo ha vuelto a pedir ' + x.repeats + (x.repeats === 1 ? ' vez.' : ' veces.')));
      if (x.perm && act) body.append(T().perm.card(x.perm, { onDone: () => { c.reload(); } }));
      else if (x.perm) body.append(T().perm.summary(x.perm), h('div', { class: 'muted small' }, 'Solo un administrador o el responsable del proyecto puede decidir.'));
      if (x.type === 'aprobacion') body.append(ui.btn('Ver el plan entero', { small: true, ghost: true, icon: 'chev', onclick: () => { location.hash = x.link; } }));
    } else if (x.type === 'aprobacion') {
      body.append(ui.btn('Revisar el plan', { small: true, icon: 'chev', onclick: () => { location.hash = x.link; } }));
    } else if (x.type === 'revision') {
      if (x.result) body.append(h('div', { class: 'muted small selectable wp-clamp' }, x.result));
      if (act) {
        body.append(h('div', { class: 'row wrap', style: 'gap:6px' },
          ui.btn('Aceptar', { small: true, primary: true, icon: 'check', onclick: () => done(() => api('work/' + d.id + '/tasks/' + x.id + '/accept', { method: 'POST', body: {} }), 'Tarea aceptada') }),
          ui.btn('Devolver con comentario', { small: true, ghost: true, icon: 'back', onclick: () => toggle('r') }),
          ui.btn('Ver la tarea', { small: true, ghost: true, onclick: () => c.openTask(x.id) })));
        if (isOpen('r')) {
          const ta = keep(ui.textarea({ rows: 2, placeholder: 'Qué hay que cambiar' }), 'ret-' + x.id);
          body.append(ta, ui.btn('Devolver al agente', { small: true, primary: true, icon: 'send', onclick: () => done(() => api('work/' + d.id + '/tasks/' + x.id + '/return', { method: 'POST', body: { comment: ta.value.trim() } }), 'Devuelta a ' + (x.agent || 'el agente')) }));
        }
      }
    }
    return h('div', { class: 'wp-dep' },
      h('div', { class: 'wp-dhead' },
        numbered ? h('span', { class: 'wp-n' }, String(x.n)) : null,
        h('span', { class: 'wp-dtype' }, icon(meta.icon, 13), meta.label),
        h('div', { class: 'grow wp-dtitle selectable' }, x.title),
        x.agent ? who(x.agent_id, x.agent) : null,
        x.ticket_id && x.type !== 'revision' ? h('a', { class: 'small', title: 'Ver la tarea de origen', onclick: () => c.openTask(x.ticket_id) }, 'Tarea') : null),
      body);
  }

  function importantItem(c, n) {
    const { h, ui, icon } = T();
    return h('div', { class: 'wp-imp' },
      h('div', { class: 'row', style: 'gap:6px' }, ui.badge(IMP_LABEL[n.importance_label] ? n.importance_label : n.importance_label, IMP[n.importance_label] || ''), h('span', { class: 'wp-kind' }, KIND_LABEL[n.kind] || n.kind)),
      n.title ? h('div', { class: 'wp-ititle selectable' }, n.title) : null,
      n.body ? h('div', { class: 'wp-ibody selectable' }, n.body) : null,
      h('div', { class: 'row small muted', style: 'gap:6px' }, n.agent_id ? ui.avatar(n.agent_id, 'xs') : null, h('span', { class: 'ellipsis grow' }, [n.agent, n.task ? '«' + n.task + '»' : '', when(n.at)].filter(Boolean).join(' · ')),
        n.ticket_id ? h('a', { onclick: () => c.openTask(n.ticket_id) }, 'Ver la tarea') : null, icon ? null : null));
  }

  /* ---------------------------------------------------------------- resumen */

  function resumen(c) {
    const { h, ui, icon } = T();
    const d = c.d, s = d.summary;
    const tone = s.tone || '';
    const head = h('div', { class: 'card wp-state tone-' + (tone || 'none') },
      h('div', { class: 'row', style: 'gap:10px;align-items:baseline;flex-wrap:wrap' }, h('span', { class: 'wp-dot ' + tone }), h('h2', { class: 'wp-headline' }, s.headline), h('span', { class: 'muted' }, s.reason)),
      null);

    const depends = s.depends.length
      ? h('div', { class: 'wp-deps' }, s.depends.map((x) => depItem(c, x)))
      : h('div', { class: 'wp-none' }, icon('check', 16), h('div', null, h('b', null, 'Ahora mismo no depende de ti'), h('div', { class: 'muted small' }, 'El equipo sigue sin necesitarte. Si algo cambia, aparecerá aquí y en tu Bandeja.')));
    const dependsCard = ui.card({ title: 'Qué depende de ti', icon: 'bell', sub: s.depends.length ? (s.depends.length === 1 ? '1 cosa' : s.depends.length + ' cosas') + ' · contéstalas aquí mismo' : null, body: depends });
    if (!c.canAct && s.depends.length) dependsCard.append(h('div', { class: 'muted small', style: 'margin-top:8px' }, 'Solo quien pidió el proyecto o un administrador puede contestar.'));

    // Estado por tarea y por agente
    const counts = d.board.columns.map((col) => h('button', { class: 'wp-count tone-' + (COL_TONE[col.id] || 'none'), type: 'button', title: 'Ver ' + col.label.toLowerCase() + ' en el tablero', onclick: () => { c.ui.boardFilter = col.id; c.setTab('tablero'); } },
      h('b', null, String(col.count)), h('span', null, col.label)));
    const agents = s.by_agent.map((a) => h('div', { class: 'wp-agent' }, ui.avatar(a.id, 'xs'), h('span', { class: 'ellipsis wp-aname' }, a.name), h('div', { class: 'wp-abar' }, ui.bar(a.ratio / 100, a.ratio === 100 ? 'var(--ok)' : null)),
      h('span', { class: 'muted small wp-anum' }, a.done + '/' + a.total + (a.review ? ' · ' + a.review + ' rev.' : ''))));
    const blockers = s.blocked.length ? h('div', { class: 'wp-blockers' }, h('div', { class: 'muted small' }, 'Esperando o bloqueadas'), s.blocked.map((b) => h('div', { class: 'wp-blk', onclick: () => c.openTask(b.id) }, icon('clock', 13), h('span', { class: 'ellipsis grow' }, b.title), h('span', { class: 'muted small' }, [b.agent, b.why].filter(Boolean).join(' · '))))) : null;
    const status = ui.card({ title: 'Estado por tarea', icon: 'board', right: ui.btn('Abrir el tablero', { small: true, ghost: true, icon: 'chev', onclick: () => c.setTab('tablero') }),
      body: h('div', { class: 'col', style: 'gap:12px' }, h('div', { class: 'wp-counts' }, counts), agents.length ? h('div', { class: 'wp-agents' }, agents) : null, blockers) });

    const imp = ui.card({ title: 'Lo importante', icon: 'bulb', right: ui.btn('Hallazgos y decisiones', { small: true, ghost: true, icon: 'chev', onclick: () => c.setTab('panel') }),
      body: s.important.length ? h('div', { class: 'wp-imps' }, s.important.map((n) => importantItem(c, n))) : ui.empty('Todavía no hay hallazgos', 'En cuanto el equipo entregue su trabajo, lo más importante saldrá aquí.', { icon: 'bulb' }) });

    const last = ui.card({ title: 'Último movimiento', icon: 'activity', right: ui.btn('Actividad', { small: true, ghost: true, icon: 'chev', onclick: () => c.setTab('actividad') }),
      body: s.last.length ? h('div', { class: 'wk-feed' }, s.last.map((x) => h('div', { class: 'wk-fi k-' + x.kind }, x.agent_id ? ui.avatar(x.agent_id, 'sm') : h('span', { class: 'wk-person sm' }, icon('person', 13)),
        h('div', { class: 'grow', style: 'min-width:0' }, h('span', { class: 'wk-fwho' }, x.who), ' ', h('span', null, x.text)), h('span', { class: 'muted small wk-ftime' }, T().ago(x.at))))) : ui.empty('Sin actividad todavía', null, { icon: 'activity' }) });

    const conn = s.connectors;
    const connLine = h('div', { class: 'card wp-connline' }, icon('plug', 15),
      h('div', { class: 'grow ellipsis' }, h('b', null, 'Conectores: '), conn.used.length ? conn.used.map((x) => x.name + (x.state === 'expired' ? ' (caducado)' : '')).join(' · ') : 'ninguno disponible',
        h('span', { class: 'muted' }, conn.narrowed ? '  ·  elegidos para este proyecto' : '  ·  los que permite la ficha de cada agente')),
      ui.btn('Elegir', { small: true, ghost: true, icon: 'chev', onclick: () => c.setTab('conectores') }));

    const links = d.links.length ? ui.card({ title: 'Herramienta de migración y enlaces', icon: 'design', right: ui.btn('Copiar todos los enlaces', { small: true, icon: 'copy', onclick: () => copyAll(c) }),
      body: linkRows(c, d.links.slice(0, 5), { compact: true }) }) : null;
    return h('div', { class: 'wp-resumen' }, head, dependsCard, h('div', { class: 'wp-two' }, status, imp), h('div', { class: 'wp-two' }, last, links || h('div')), connLine);
  }

  /* ---------------------------------------------------------------- enlaces (herramienta de migración y otros sistemas) */

  async function copyAll(c) {
    const { api, toast } = T();
    try { const r = await api('work/' + c.d.id + '/links'); toast((await copyText(r.text)) ? 'Enlaces copiados' : 'No se ha podido copiar', { kind: 'ok' }); } catch (e) { toast(e.message, { kind: 'bad' }); }
  }

  function linkRows(c, links, { compact = false } = {}) {
    const { h, ui, icon, toast } = T();
    return h('div', { class: 'wp-links' }, links.map((l) => {
      const meta = [l.system_label, l.channel_label, l.client || '', l.versions ? 'v' + l.versions + ' guardada' + (l.versions === 1 ? '' : 's') + ' por el equipo' : '', l.last_change_at ? 'último cambio ' + when(l.last_change_at) : ''].filter(Boolean).join(' · ');
      const gaps = l.gaps ? (l.gaps.count != null ? l.gaps.count + (l.gaps.count === 1 ? ' hueco' : ' huecos') + (l.gaps.text ? ': ' + l.gaps.text : '') : l.gaps.text ? 'Huecos: ' + l.gaps.text : '') : '';
      const open = l.url ? h('a', { class: 'btn sm', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, icon('out', 13), l.system === 'hub' ? 'Abrir en la herramienta' : 'Abrir') : null;
      const call = !l.url && l.call ? h('div', { class: 'wp-call' }, h('code', null, l.call.tool + ' ' + JSON.stringify(l.call.arguments)),
        ui.btn('Copiar', { small: true, ghost: true, icon: 'copy', onclick: async () => { toast((await copyText(l.call.tool + ' ' + JSON.stringify(l.call.arguments))) ? 'Copiado' : 'No se ha podido copiar', { kind: 'ok' }); } })) : null;
      return h('div', { class: 'wp-link' },
        h('span', { class: 'wk-nicon' }, icon(SYS_ICON[l.system] || 'doc', 15)),
        h('div', { class: 'grow', style: 'min-width:0' },
          h('div', { class: 'ellipsis wp-lname', title: l.name }, l.name),
          h('div', { class: 'muted small ellipsis', title: meta }, meta),
          gaps && !compact ? h('div', { class: 'small wp-gaps' }, icon('alert', 12), gaps) : null,
          call, !l.url && !compact ? h('div', { class: 'muted small wp-missing selectable' }, l.missing) : null),
        l.info_cliente_url ? h('a', { class: 'btn sm ghost', href: l.info_cliente_url, target: '_blank', rel: 'noopener noreferrer', title: 'Enlace de información del cliente' }, icon('out', 13), 'Info del cliente') : null,
        open || (compact ? ui.badge('Sin dirección', '', { title: l.missing }) : null));
    }));
  }

  /** Entregables › sistemas externos: la herramienta de migración (con todos sus canales), la CMDB, Docs y Gestión. */
  function linksSection(c) {
    const { h, ui } = T();
    const d = c.d;
    const groups = [['hub', 'Herramienta de migración'], ['cmdb', 'CMDB'], ['docs', 'Docs'], ['gestion', 'Gestión']];
    const nodes = groups.map(([sys, label]) => {
      const list = d.links.filter((l) => l.system === sys);
      if (!list.length) return sys === 'hub' ? ui.card({ title: label, icon: 'design', body: h('div', { class: 'muted small' }, 'Los agentes todavía no han creado ni tocado ningún diseño de la herramienta de migración en este proyecto. Cuando lo hagan, sus proyectos y diseños aparecen aquí con su enlace.') }) : null;
      return ui.card({ title: label, icon: SYS_ICON[sys], sub: list.length + (list.length === 1 ? ' elemento' : ' elementos'), body: linkRows(c, list) });
    }).filter(Boolean);
    return h('div', { class: 'col' },
      h('div', { class: 'row' }, h('span', { class: 'muted small grow' }, 'Todo lo que el equipo ha creado o consultado fuera de Teamit. Solo se enseña un enlace cuando es real: el que dio el propio sistema o el de su integración.'),
        d.links.length ? ui.btn('Copiar todos los enlaces', { icon: 'copy', onclick: () => copyAll(c) }) : null), nodes);
  }

  /* ---------------------------------------------------------------- panel de hallazgos y decisiones */

  function panel(c) {
    const { h, ui, icon } = T();
    const p = c.d.panel;
    const f = c.ui.impFilter || 'todas';
    const chips = ui.chips([{ id: 'todas', label: 'Todos' }, { id: 'alta', label: 'Alta' }, { id: 'media', label: 'Media' }, { id: 'baja', label: 'Baja' }], f, (v) => { c.ui.impFilter = v; c.repaint(); });
    const hall = p.hallazgos.filter((n) => f === 'todas' || n.importance_label === f);
    const hallItem = (n) => h('div', { class: 'wp-hall' },
      h('div', { class: 'grow', style: 'min-width:0' }, importantItem(c, { ...n, kind: n.kind })),
      c.canFeedback && n.agent_id ? c.fbButtons(c.fbBase(n.agent_id, { target_kind: 'note', target_id: n.id, target_title: n.title || n.body }), { liked: n.liked, onDone: c.reload }) : null);
    const sec = (title, sub, body, n) => ui.card({ title: title + (n != null ? ' (' + n + ')' : ''), sub, body });
    const needs = p.necesitan.length ? h('div', { class: 'wp-deps' }, p.necesitan.map((x) => depItem(c, x, { numbered: false }))) : h('div', { class: 'wp-none' }, icon('check', 16), h('div', null, h('b', null, 'No echan nada en falta'), h('div', { class: 'muted small' }, 'Cuando un agente no encuentre algo, lo pedirá aquí.')));
    const decs = p.decisiones.length ? h('div', { class: 'wp-deps' }, p.decisiones.map((x) => depItem(c, x, { numbered: false }))) : h('div', { class: 'wp-none' }, icon('check', 16), h('div', null, h('b', null, 'No hay decisiones pendientes'), h('div', { class: 'muted small' }, 'Las que propongan los agentes saldrán aquí con sus opciones.')));
    const res = h('details', { class: 'wp-resolved', open: c.ui.open.has('resolved'), ontoggle: (e) => { e.target.open ? c.ui.open.add('resolved') : c.ui.open.delete('resolved'); } },
      h('summary', null, icon('chev', 13), 'Resueltas (' + (p.resueltas.length) + ')'),
      p.resueltas.length ? h('div', { class: 'list' }, p.resueltas.map((r) => h('div', { class: 'li wp-res' },
        h('span', { class: 'wp-dtype' }, icon(r.kind === 'por_decidir' ? 'flag' : 'chat', 13), r.kind === 'por_decidir' ? 'Decidido' : 'Contestada'),
        h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, r.title), h('div', { class: 'muted small ellipsis' }, (r.kind === 'por_decidir' ? 'Decidido por ' : 'Contestada por ') + r.resolved_by + ' · ' + T().date(r.resolved_at) + (r.summary ? ' · ' + clip(r.summary, 120) : ''))),
        r.resolution && r.resolution.note ? h('span', { class: 'muted small ellipsis', style: 'max-width:240px' }, '«' + r.resolution.note + '»') : null))) : h('div', { class: 'muted small', style: 'padding:6px 2px' }, 'Todavía no has contestado ni decidido nada.'));
    return h('div', { class: 'wp-panel' },
      h('div', { class: 'muted small' }, 'Se actualiza solo. Lo que contestes o decidas llega al agente que lo esperaba y queda como contexto para todo el equipo.'),
      sec('Decisiones que hay que tomar', 'Con las opciones que proponen los agentes y su recomendación', decs, p.decisiones.length),
      sec('Lo que no han encontrado y necesitan de ti', 'Aporta información, di que no la tienes o pregúntaselo a otro agente', needs, p.necesitan.length),
      ui.card({ title: 'Hallazgos importantes', sub: 'Ordenados por importancia y novedad', right: chips, body: hall.length ? h('div', { class: 'wp-halls' }, hall.map(hallItem)) : ui.empty('Nada con esta importancia', null, { icon: 'bulb' }) }),
      p.decididas.length ? ui.card({ title: 'Decisiones tomadas', body: h('div', { class: 'list' }, p.decididas.map((n) => h('div', { class: 'li' }, icon('check', 14), h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, n.title), h('div', { class: 'muted small ellipsis' }, n.body)), h('span', { class: 'muted small' }, 'Decidido por ' + (n.decided_by || 'ti') + ' · ' + when(n.at)))))}) : null,
      ui.card({ body: res }));
  }

  /* ---------------------------------------------------------------- tablero */

  function board(c) {
    const { h, ui, api, icon } = T();
    const d = c.d, cols = d.board.columns;
    const f = c.ui.boardFilter || 'todas';
    const agent = c.ui.boardAgent || '';
    const agents = [...new Map(d.board.cards.filter((x) => x.assignee_id).map((x) => [x.assignee_id, x.assignee])).entries()];
    const chips = ui.chips([{ id: 'todas', label: 'Todas' }, ...cols.map((x) => ({ id: x.id, label: x.label + ' ' + x.count }))], f, (v) => { c.ui.boardFilter = v; c.repaint(); });
    const sel = ui.select([['', 'Todos los agentes'], ...agents], agent, { onchange: (v) => { c.ui.boardAgent = v; c.repaint(); } });
    const move = async (id, column, comment) => {
      try { await api('work/' + d.id + '/tasks/' + id + '/move', { method: 'POST', body: { column, comment } }); c.reload(); } catch (e) { T().toast(e.message, { kind: 'bad' }); }
    };
    const card = (x) => {
      const retOpen = c.ui.open.has('ret-' + x.id);
      const el = h('div', { class: 'wp-card' + (x.blocked ? ' blocked' : ''), draggable: c.canAct ? 'true' : 'false', 'data-id': x.id,
        ondragstart: (e) => { e.dataTransfer.setData('text/plain', x.id); e.dataTransfer.effectAllowed = 'move'; el.classList.add('drag'); }, ondragend: () => el.classList.remove('drag') },
        h('div', { class: 'wp-ct selectable', onclick: () => c.openTask(x.id) }, x.title),
        h('div', { class: 'row', style: 'gap:6px' }, x.assignee_id ? ui.avatar(x.assignee_id, 'xs') : null, h('span', { class: 'ellipsis small grow' }, x.assignee || 'Sin asignar'),
          x.running ? h('span', { class: 'spinner team-spin' }) : null, x.blocked ? ui.badge('Bloqueada', 'bad') : null),
        x.area ? h('div', { class: 'muted small ellipsis', title: x.area }, x.area) : null,
        x.why && !x.blocked ? h('div', { class: 'small wp-why' }, icon('clock', 12), x.why) : null,
        x.depends_on.length ? h('div', { class: 'muted small ellipsis', title: x.depends_on.map((y) => y.title).join(' · ') }, 'Depende de: ' + x.depends_on.map((y) => y.title).join(' · ')) : null,
        x.result ? h('div', { class: 'small wp-res-prev' }, x.result) : null,
        h('div', { class: 'row small muted', style: 'gap:6px' }, icon('clock', 12), h('span', null, (x.column === 'hecha' ? 'Cerrada ' : 'Sin cambios desde ') + T().ago(x.age_since))),
        c.canAct ? h('div', { class: 'row wrap', style: 'gap:6px' },
          x.can_accept ? ui.btn('Aceptar', { small: true, primary: true, icon: 'check', onclick: () => api('work/' + d.id + '/tasks/' + x.id + '/accept', { method: 'POST', body: {} }).then(() => { T().toast('Tarea aceptada', { kind: 'ok' }); c.reload(); }) }) : null,
          x.can_accept ? ui.btn('Devolver', { small: true, ghost: true, icon: 'back', onclick: () => { retOpen ? c.ui.open.delete('ret-' + x.id) : c.ui.open.add('ret-' + x.id); c.repaint(); } }) : null,
          h('span', { class: 'grow' }),
          (() => { const s = ui.select([['', 'Mover a…'], ...cols.filter((y) => y.id !== x.column).map((y) => [y.id, y.label])], '', { onchange: (v) => { if (v) move(x.id, v); } }); s.classList.add('wp-move'); s.title = 'Mover la tarea a otra columna'; return s; })()) : null);
      if (retOpen && c.canAct) {
        const ta = keep(ui.textarea({ rows: 2, placeholder: 'Qué hay que cambiar' }), 'bret-' + x.id);
        el.append(ta, ui.btn('Devolver al agente', { small: true, primary: true, icon: 'send', onclick: () => api('work/' + d.id + '/tasks/' + x.id + '/return', { method: 'POST', body: { comment: ta.value.trim() } }).then(() => { c.ui.open.delete('ret-' + x.id); T().toast('Devuelta a ' + (x.assignee || 'el agente'), { kind: 'ok' }); c.reload(); }) }));
      }
      return el;
    };
    const visible = d.board.cards.filter((x) => (!agent || x.assignee_id === agent) && (f === 'todas' || x.column === f));
    const columns = cols.map((col) => {
      const cards = visible.filter((x) => x.column === col.id);
      const colEl = h('div', { class: 'wp-col', 'data-col': col.id,
        ondragover: (e) => { if (c.canAct) { e.preventDefault(); colEl.classList.add('over'); } }, ondragleave: () => colEl.classList.remove('over'),
        ondrop: (e) => { e.preventDefault(); colEl.classList.remove('over'); const id = e.dataTransfer.getData('text/plain'); const x = d.board.cards.find((y) => y.id === id); if (x && x.column !== col.id) move(id, col.id); } },
        h('div', { class: 'wp-colh' }, h('span', { class: 'wk-sdot wp-c-' + col.id }), h('b', null, col.label), h('span', { class: 'team-count' }, String(cards.length))),
        h('div', { class: 'wp-cards' }, cards.length ? cards.map(card) : h('div', { class: 'muted small wp-emptycol' }, 'Nada aquí')));
      return colEl;
    });
    return h('div', { class: 'col' },
      h('div', { class: 'row wrap wk-filters' }, chips, h('span', { class: 'grow' }), sel),
      h('div', { class: 'muted small' }, c.canAct ? 'Arrastra una tarjeta a otra columna o usa sus botones. «Aceptar» cierra una tarea en revisión; «Devolver» se la manda al agente con tu comentario.' : 'Solo quien pidió el proyecto o un administrador mueve las tarjetas.'),
      h('div', { class: 'wp-board' }, columns));
  }

  /* ---------------------------------------------------------------- conectores */

  async function connectors(c) {
    const { h, ui, api, icon } = T();
    const box = h('div', { class: 'col' }, ui.loading());
    let v;
    try { v = await api('work/' + c.d.id + '/connectors'); } catch (e) { return ui.empty('No se han podido cargar los conectores', e.message, { icon: 'plug' }); }
    const usable = v.items.filter((x) => x.state !== 'off');
    const current = () => (v.selected ? new Set(v.selected) : new Set(usable.map((x) => x.id)));
    const save = async (ids) => {
      try { v = await api('work/' + c.d.id + '/connectors', { method: 'PUT', body: { connectors: ids } }); T().toast(ids === null ? 'Cada agente usa lo que permite su ficha' : 'Conectores del proyecto guardados', { kind: 'ok' }); draw(); c.reload(); } catch (e) { T().toast(e.message, { kind: 'bad' }); draw(); }
    };
    const STATE_TONE = { connected: 'ok', expired: 'warn', off: '' };
    function draw() {
      const sel = current();
      const rows = v.items.map((x) => h('div', { class: 'wp-conn' + (x.state === 'off' ? ' off' : '') },
        ui.toggle(x.selected && x.state !== 'off', async (on) => { const s = current(); on ? s.add(x.id) : s.delete(x.id); await save([...s]); }, { disabled: !c.canAct || x.state === 'off', title: x.state === 'off' ? x.state_label : 'Que los agentes de este proyecto puedan usarlo' }),
        h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'row', style: 'gap:6px' }, h('b', { class: 'ellipsis' }, x.name), x.recommended ? ui.badge('Recomendado', 'ac', { title: x.recommended_why }) : null),
          h('div', { class: 'muted small ellipsis', title: x.recommended_why || x.state_label }, x.recommended_why || x.tools + ' herramientas')),
        ui.badge(x.state_label, STATE_TONE[x.state] || '', { dot: true }), ui.badge(x.mode_label, x.mode === 'write' ? 'vio' : '')));
      const usedIds = new Set(usable.filter((x) => sel.has(x.id)).map((x) => x.id));
      const showCols = usable.filter((x) => x.selected || v.narrowed || true).slice(0, 14);
      const CELL = { ok: ['check', 'Puede usarlo', 'ok'], agent: ['lock', 'Su ficha de Cerebro no se lo permite', 'agent'], project: ['x', 'Este proyecto no lo ha elegido', 'project'], off: ['x', 'El conector no está disponible', 'off'] };
      const matrix = v.matrix.length ? h('div', { class: 'wp-matrix-wrap' }, h('table', { class: 'wp-matrix' },
        h('thead', null, h('tr', null, h('th', null, 'Agente'), showCols.map((x) => h('th', { title: x.name }, h('div', { class: 'wp-mh' }, x.name))))),
        h('tbody', null, v.matrix.map((m) => h('tr', null, h('td', null, who(m.agent_id, m.name)), showCols.map((x) => { const [ic, tt, cl] = CELL[m.cells[x.id]] || CELL.off; return h('td', { class: 'wp-cell ' + cl, title: m.name + ': ' + tt }, icon(ic, 13)); })))))) : ui.empty('Todavía no hay agentes en el proyecto', null, { icon: 'team' });
      void usedIds;
      box.replaceChildren(
        ui.notice(v.rule, '', { icon: 'lock' }),
        ui.card({ title: 'Conectores del proyecto', sub: v.narrowed ? 'Elegidos para este proyecto' : 'Sin elegir: cada agente usa lo que permite su ficha',
          right: v.narrowed && c.canAct ? ui.btn('Quitar la selección', { small: true, ghost: true, onclick: () => save(null) }) : null,
          body: h('div', { class: 'wp-conns' }, rows) }),
        ui.card({ title: 'Acceso efectivo por agente', sub: 'Solo lectura: lo que cada agente puede usar aquí, según su ficha y la selección del proyecto', body: matrix }),
        h('div', { class: 'wp-legend muted small' }, [['ok', 'check', 'Puede usarlo'], ['agent', 'lock', 'Su ficha no se lo permite'], ['project', 'x', 'El proyecto no lo ha elegido']].map(([cl, ic, t]) => h('span', { class: 'wp-leg ' + cl }, icon(ic, 12), t)),
          h('span', null, 'Los cambios en sistemas siguen proponiéndose y se aprueban como siempre.')));
    }
    draw();
    return box;
  }

  /* ---------------------------------------------------------------- conversación */

  /** Estado compartido de la conversación (la pestaña y el dock usan los mismos mensajes). */
  function chatState(c) {
    const { api } = T();
    const S = { messages: [], team: [], canPost: false, loaded: false, views: new Set(), replyTo: null, busy: false, since: 0 };
    S.notify = () => { for (const v of [...S.views]) { if (!v.compact && v.el && !v.el.isConnected) { S.views.delete(v); continue; } v(); } };
    S.load = async () => {
      try { const r = await api('work/' + c.d.id + '/chat'); S.messages = r.messages; S.team = r.team; S.canPost = r.can_post; S.loaded = true; S.notify(); } catch (e) { /* sin conexión: se reintenta en la siguiente vuelta */ }
    };
    S.working = () => S.messages.some((m) => m.status === 'working');
    S.send = async (body) => {
      const r = await api('work/' + c.d.id + '/chat', { method: 'POST', body: { body, reply_to: S.replyTo || null } });
      S.replyTo = null;
      S.messages = [...S.messages, r.message, ...r.replies];
      S.notify();
      if (r.recorded) { T().toast(r.recorded.kind === 'decision' ? 'Lo has dejado como decisión: el equipo lo sabe' : 'Lo has dejado como aporte: el equipo lo sabe', { kind: 'ok' }); c.reload(); }
      S.pollSoon();
      return r;
    };
    S.pollSoon = () => { clearTimeout(S.t); S.t = setTimeout(async () => { await S.load(); if (S.working()) S.pollSoon(); else c.reload(); }, 1500); };
    return S;
  }

  function mentionChips(body, team) {
    const { h } = T();
    const out = [];
    let last = 0;
    for (const m of String(body).matchAll(/(?<![\p{L}\d])@([\p{L}\d_-]{2,40})/gu)) {
      const tag = m[1].toLowerCase();
      const ag = team.find((a) => a.id.toLowerCase() === tag || a.name.toLowerCase().split(/\s+/)[0].normalize('NFD').replace(/\p{M}/gu, '') === tag.normalize('NFD').replace(/\p{M}/gu, '') || a.id.toLowerCase().startsWith(tag));
      if (!ag && !['equipo', 'todos', 'team'].includes(tag)) continue;
      out.push(body.slice(last, m.index), h('span', { class: 'wp-mention' }, '@' + (ag ? ag.name.split(/\s+/)[0] : 'equipo')));
      last = m.index + m[0].length;
    }
    out.push(body.slice(last));
    return out;
  }

  /** La lista de mensajes y el compositor. compact: el dock (pocos mensajes, sin cabecera). */
  function chat(c, { compact = false } = {}) {
    const { h, ui, icon } = T();
    const S = c.chat;
    const list = h('div', { class: 'wp-msgs' });
    const draw = () => {
      const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 40 || !list.children.length;
      const msgs = compact ? S.messages.slice(-8) : S.messages;
      const byId = new Map(S.messages.map((m) => [m.id, m]));
      const nodes = msgs.map((m) => {
        const mine = m.author_kind === 'user';
        const ag = mine ? null : (T().agent(m.author) || { id: m.author, name: m.author });
        const parent = m.reply_to ? byId.get(m.reply_to) : null;
        const inner = [];
        inner.push(h('div', { class: 'wp-mhead' }, mine ? h('span', { class: 'wk-person sm' }, icon('person', 13)) : ui.avatar(ag.id, 'sm'), h('b', null, mine ? m.author : ag.name), h('span', { class: 'muted small' }, T().ago(m.at)),
          m.meta && m.meta.mode === 'complemento' ? h('span', { class: 'muted small' }, 'complementa') : null));
        if (parent && !compact) inner.push(h('div', { class: 'wp-quote ellipsis' }, icon('back', 11), (parent.author_kind === 'user' ? parent.author : ((T().agent(parent.author) || {}).name || parent.author)) + ': ' + clip(parent.body || '…', 90)));
        if (m.status === 'working') inner.push(h('div', { class: 'wp-typing' }, h('span', { class: 'spinner team-spin' }), ag.name + ' está escribiendo…'));
        else if (m.status === 'error' && m.meta && m.meta.kind === 'auth_expired' && T().claudeAuth) inner.push(T().claudeAuth.card({ canFix: T().isAdmin(), compact: true, onRetry: () => { S.load(); }, onBack: () => {} }));
        else if (m.status === 'error') inner.push(h('div', { class: 'wp-bubble muted' }, m.body));
        else inner.push(h('div', { class: 'wp-bubble selectable' }, mentionChips(m.body, S.team)));
        if (m.cites && m.cites.length) inner.push(h('div', { class: 'row wrap small', style: 'gap:6px' }, m.cites.map((x) => h('button', { class: 'wp-cite', type: 'button', title: 'Fuente', onclick: () => (x.kind === 'task' ? c.openTask(x.id) : c.setTab('panel')) }, icon(x.kind === 'task' ? 'board' : 'bulb', 12), 'Fuente: ' + x.title))));
        if (m.meta && m.meta.recorded) inner.push(h('div', { class: 'small wp-rec' }, icon('check', 12), m.meta.recorded.kind === 'decision' ? 'Guardado como decisión: ' + m.meta.recorded.choice : 'Guardado como aporte para los agentes'));
        if (S.canPost && m.status !== 'working' && !compact) inner.push(h('div', { class: 'row small', style: 'gap:8px' }, h('a', { onclick: () => { S.replyTo = m.id; S.notify(); S.focus && S.focus(); } }, 'Responder al hilo')));
        return h('div', { class: 'wp-msg' + (mine ? ' mine' : ''), 'data-id': m.id }, inner);
      });
      list.replaceChildren(...(nodes.length ? nodes : [h('div', { class: 'wp-empty muted' }, ui.empty('Todavía no hay conversación', 'Escribe al equipo o a un agente con @. Contesta quien tenga algo que aportar.', { icon: 'chat' }))]));
      if (stick) list.scrollTop = list.scrollHeight;
      reply.hidden = !S.replyTo;
      const rm = S.replyTo ? byId.get(S.replyTo) : null;
      replyText.textContent = rm ? 'Respondiendo a ' + (rm.author_kind === 'user' ? rm.author : ((T().agent(rm.author) || {}).name || rm.author)) + ': ' + clip(rm.body, 60) : '';
    };
    // compositor con @
    const ta = h('textarea', { class: 'textarea wp-input', rows: compact ? 2 : 3, placeholder: S.canPost ? 'Escribe al equipo, o a un agente con @…  (Intro envía, Mayús+Intro salta de línea)' : 'Solo quien pidió el proyecto o un administrador escribe aquí', 'data-keep': (compact ? 'dock' : 'chat') + '-input' });
    ta.disabled = !S.canPost;
    const pop = h('div', { class: 'wp-pop', hidden: true });
    const reply = h('div', { class: 'wp-reply', hidden: true }); const replyText = h('span', { class: 'ellipsis grow small' }); reply.append(icon('back', 12), replyText, h('button', { class: 'icon-btn', type: 'button', title: 'Quitar', onclick: () => { S.replyTo = null; S.notify(); } }, icon('x', 12)));
    let pick = 0, cands = [];
    const mentionAt = () => { const m = /(?:^|\s)@([\p{L}\d_-]*)$/u.exec(ta.value.slice(0, ta.selectionStart)); return m ? m[1] : null; };
    const showPop = () => {
      const q = mentionAt();
      if (q === null) { pop.hidden = true; return; }
      const fq = q.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
      cands = [{ id: 'equipo', name: 'equipo', sub: 'Todo el equipo del proyecto' }, ...S.team.map((a) => ({ id: a.id, name: a.name.split(/\s+/)[0], full: a.name, sub: a.title || (a.lead ? 'Coordina' : '') }))]
        .filter((x) => (x.name + ' ' + x.id).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().includes(fq));
      pick = Math.min(pick, Math.max(0, cands.length - 1));
      pop.replaceChildren(...cands.map((x, i) => h('div', { class: 'wp-opt-m' + (i === pick ? ' on' : ''), onmousedown: (e) => { e.preventDefault(); choose(i); } }, x.id === 'equipo' ? h('span', { class: 'wk-person sm' }, icon('team', 13)) : ui.avatar(x.id, 'xs'), h('b', null, '@' + x.name), h('span', { class: 'muted small ellipsis' }, x.sub || ''))));
      pop.hidden = !cands.length;
    };
    const choose = (i) => {
      const x = cands[i]; if (!x) return;
      const pos = ta.selectionStart; const before = ta.value.slice(0, pos).replace(/@[\p{L}\d_-]*$/u, '@' + (x.id === 'equipo' ? 'equipo' : x.id) + ' ');
      ta.value = before + ta.value.slice(pos); ta.selectionStart = ta.selectionEnd = before.length; pop.hidden = true; ta.focus();
    };
    const send = async () => {
      const body = ta.value.trim(); if (!body || S.busy) return;
      S.busy = true; sendBtn.classList.add('busy');
      try { await S.send(body); ta.value = ''; } catch (e) { T().toast(e.message, { kind: 'bad' }); } finally { S.busy = false; sendBtn.classList.remove('busy'); }
    };
    ta.addEventListener('input', () => { pick = 0; showPop(); });
    ta.addEventListener('keydown', (e) => {
      if (!pop.hidden) {
        if (e.key === 'ArrowDown') { e.preventDefault(); pick = (pick + 1) % cands.length; showPop(); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); pick = (pick - 1 + cands.length) % cands.length; showPop(); return; }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(pick); return; }
        if (e.key === 'Escape') { pop.hidden = true; return; }
      }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    ta.addEventListener('blur', () => setTimeout(() => { pop.hidden = true; }, 120));
    const sendBtn = ui.btn('Enviar', { primary: true, small: true, icon: 'send', onclick: send });
    sendBtn.disabled = !S.canPost;
    S.focus = () => ta.focus();
    const team = h('div', { class: 'wp-chat-team row wrap small muted', style: 'gap:6px' }, h('span', null, 'Equipo:'), S.team.map((a) => h('span', { class: 'wp-tm', title: a.title || '' }, ui.avatar(a.id, 'xs'), a.name.split(/\s+/)[0])));
    const wrap = h('div', { class: 'wp-chat' + (compact ? ' compact' : '') }, compact ? null : team, list,
      h('div', { class: 'wp-composer' }, reply, h('div', { class: 'wp-inputwrap' }, ta, pop), h('div', { class: 'row', style: 'gap:8px' }, h('span', { class: 'muted small grow' }, 'Sin @ contestan los que tengan algo que aportar (3 como máximo).'), sendBtn)));
    const view = () => { ta.disabled = !S.canPost; sendBtn.disabled = !S.canPost; ta.placeholder = S.canPost ? 'Escribe al equipo, o a un agente con @…  (Intro envía, Mayús+Intro salta de línea)' : 'Solo quien pidió el proyecto o un administrador escribe aquí'; team.replaceChildren(h('span', null, 'Equipo:'), ...S.team.map((a) => h('span', { class: 'wp-tm', title: a.title || '' }, ui.avatar(a.id, 'xs'), a.name.split(/\s+/)[0]))); draw(); };
    view.el = wrap; view.compact = compact;
    S.views.add(view);
    view();
    return wrap;
  }

  /** El dock: la conversación compacta, visible desde cualquier pestaña. */
  function dock(c) {
    const { h, icon } = T();
    const S = c.chat;
    const open = () => c.ui.dockOpen;
    const root = h('div', { class: 'wp-dock' });
    const paint = () => {
      const n = S.messages.length;
      const pill = h('button', { class: 'wp-dockbtn', type: 'button', onclick: () => { c.ui.dockOpen = !open(); paint(); } }, icon('chat', 15), 'Conversación del proyecto', S.working() ? h('span', { class: 'spinner team-spin' }) : null, n ? h('span', { class: 'n' }, String(n)) : null, icon(open() ? 'chev' : 'up', 13));
      root.replaceChildren(pill, open() ? h('div', { class: 'wp-dockbody' }, chat(c, { compact: true }), h('div', { class: 'row small', style: 'padding:0 2px' }, h('a', { onclick: () => { c.ui.dockOpen = false; paint(); c.setTab('conversacion'); } }, 'Abrir la conversación completa'))) : null);
    };
    const keepFocus = () => { /* el dock no se vuelve a dibujar con los mensajes: solo con abrir o cerrar */ };
    void keepFocus;
    paint();
    return root;
  }

  window.TM = window.TM || {};
  TM.workPanel = { resumen, panel, board, connectors, linksSection, chat, dock, chatState, copyAll };
})();
