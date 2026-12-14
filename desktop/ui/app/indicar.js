// «Indicar cómo hacerlo»: cuando un agente pide algo por el camino equivocado, la persona le dice cómo hacerlo.
//  - TM.howTo(kind, id, { onDone }): el formulario (cómo debe hacerlo, con las fuentes conectadas para elegir; recordar
//    para la próxima vez, con su ámbito; y «si a esa herramienta le falta algo, pídemelo»). Devuelve la respuesta o null.
//  - TM.howTo.button(kind, id, { onDone, small }): el botón, para cualquier tarjeta.
//  - #/indicar/<kind>/<id> y #/indicar/copiar/<id> se atienden en el sitio (TM.handleGo), también desde la tarjeta flotante.
//  - TM.howTo.routesCard(): las rutas recordadas, para «Permisos recordados».
(function () {
  const T = () => window.TM;
  const SCOPE_ONCE = 'once';

  async function open(kind, id, o = {}) {
    const { h, ui, api, icon } = T();
    let opt;
    try { opt = await api('indicar/' + encodeURIComponent(kind) + '/' + encodeURIComponent(id)); }
    catch (e) { T().toast(e.message, { kind: 'bad' }); return null; }
    if (!opt.open) { T().toast('Esto ya está decidido', { kind: 'bad' }); return null; }
    const agentName = (opt.agent && opt.agent.name) || 'el agente';
    const picked = new Map(); // connector_id → { source, connector, tools:Set }
    const ta = ui.textarea({ rows: 3, placeholder: 'Por ejemplo: usa la CMDB (sus datos de Microsoft 365 están en su API); no pidas acceso OAuth.' });
    ta.maxLength = opt.max || 600;
    const toolsBox = h('div', { class: 'hw-tools' });
    toolsBox.hidden = true;

    const paintTools = () => {
      toolsBox.replaceChildren();
      const on = opt.sources.filter((s) => picked.has(s.connector_id));
      toolsBox.hidden = !on.length;
      for (const s of on) {
        const sel = picked.get(s.connector_id).tools;
        const row = h('div', { class: 'hw-trow' }, h('span', { class: 'hw-tlabel' }, s.label + ':'));
        for (const t of s.tools) {
          const b = h('button', { class: 'chip sm' + (sel.has(t) ? ' on' : ''), type: 'button', title: 'Que use esta herramienta en concreto' }, t);
          b.onclick = () => { sel.has(t) ? sel.delete(t) : sel.add(t); b.classList.toggle('on'); };
          row.append(b);
        }
        toolsBox.append(row);
      }
    };
    const picks = h('div', { class: 'hw-picks' }, opt.sources.length ? opt.sources.map((s) => {
      const b = h('button', { class: 'chip', type: 'button', title: s.name }, icon('plug', 13), s.pick);
      b.onclick = () => {
        if (picked.has(s.connector_id)) {
          picked.delete(s.connector_id); b.classList.remove('on');
          ta.value = ta.value.replace(new RegExp('\\s*' + s.pick.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.?', 'i'), '').trim();
        } else {
          picked.set(s.connector_id, { source: s.id, connector: s.name, tools: new Set(s.suggested || []) }); b.classList.add('on');
          if (!new RegExp(s.pick, 'i').test(ta.value)) ta.value = (s.pick + '. ' + ta.value).trim();
        }
        paintTools();
        ta.focus();
      };
      return b;
    }) : h('div', { class: 'muted small' }, 'No hay fuentes conectadas para elegir: escribe cómo debe hacerlo.'));

    const remember = h('input', { type: 'checkbox' }); remember.checked = true;
    const askMissing = h('input', { type: 'checkbox' }); askMissing.checked = true;
    const scopeAgent = ui.select([['agent', 'Solo ' + agentName], ...(opt.can_all ? [['all', 'Todos los agentes']] : [])], 'agent');
    scopeAgent.setAttribute('aria-label', 'A quién aplica');
    const kindLabel = opt.topic ? 'Este tipo de petición (datos de ' + opt.topic.label + ')' : 'Peticiones como esta';
    const scopeKind = ui.select([['topic', kindLabel], [SCOPE_ONCE, 'Solo esta petición']], 'topic');
    scopeKind.setAttribute('aria-label', 'Qué peticiones');
    const scopeBox = h('div', { class: 'hw-scope' },
      h('label', { class: 'hw-srow' }, h('span', { class: 'hw-slabel' }, 'Quién'), scopeAgent),
      h('label', { class: 'hw-srow' }, h('span', { class: 'hw-slabel' }, 'Qué'), scopeKind),
      opt.can_all ? null : h('div', { class: 'muted small' }, 'Ampliar a todos los agentes lo hace un administrador.'));
    remember.addEventListener('change', () => { scopeBox.hidden = !remember.checked; });

    const body = h('div', { class: 'hw-form' },
      h('div', { class: 'hw-asked' }, opt.agent ? ui.avatar(opt.agent, 'sm') : null,
        h('div', { class: 'grow' }, h('div', { class: 'hw-who' }, agentName, h('span', { class: 'muted small' }, ' · Agente')), h('div', { class: 'muted small selectable' }, 'Pedía ' + opt.title))),
      ui.field('Cómo debe hacerlo', h('div', { class: 'col', style: 'gap:8px' }, picks, ta, toolsBox), 'La petición se cierra sin concederse y la tarea vuelve a ' + agentName + ' con esto como comentario.'),
      h('div', { class: 'hw-opt' }, h('label', { class: 'check' }, remember, 'Recordar para la próxima vez'), scopeBox),
      h('div', { class: 'hw-opt' }, h('label', { class: 'check' }, askMissing, 'Si a esa herramienta le falta algo, pídemelo para añadirlo')));

    const r = await T().modal({
      title: 'Indicar cómo hacerlo', sub: 'Así no: dile por dónde. No se concede nada.', wide: true, enter: false, body,
      actions: [{ label: 'Indicárselo', primary: true, run: async () => {
        const text = ta.value.trim();
        if (text.length < 3) throw new Error('Escribe cómo debe hacerlo');
        const tools = [];
        for (const [cid, p] of picked) {
          if (p.tools.size) for (const t of p.tools) tools.push({ source: p.source, connector_id: cid, connector: p.connector, tool: t });
          else tools.push({ source: p.source, connector_id: cid, connector: p.connector, tool: '' });
        }
        return T().api('indicar/' + encodeURIComponent(kind) + '/' + encodeURIComponent(id), { method: 'POST', body: {
          instruction: text, tools, remember: remember.checked, agent_scope: scopeAgent.value, kind_scope: scopeKind.value, ask_missing: askMissing.checked,
        } });
      } }],
    });
    if (!r) return null;
    T().toast(r.route ? 'Se lo he indicado a ' + agentName + ' y lo recordaré' : 'Se lo he indicado a ' + agentName, { kind: 'ok' });
    T().emit('change');
    if (o.onDone) await o.onDone(r);
    return r;
  }

  function button(kind, id, o = {}) {
    return T().ui.btn('Indicar cómo hacerlo', { small: o.small !== false, ghost: true, icon: 'route', title: 'Así no: dile cómo hacerlo (y que lo recuerde)', onclick: (e) => { e && e.stopPropagation && e.stopPropagation(); open(kind, id, o); } });
  }

  async function copySpec(id) {
    try {
      const sp = await T().api('tool-requests/' + encodeURIComponent(id) + '/spec');
      await navigator.clipboard.writeText(sp.text);
      T().toast('Petición copiada', { kind: 'ok' });
    } catch (e) { T().toast(e.message || 'No se ha podido copiar', { kind: 'bad' }); }
  }

  /* ---------------------------------------------------------------- las rutas recordadas */

  /** Una ruta en una línea, con «Cambiar» y «Retirar» si se puede. */
  function routeLine(r, refresh) {
    const { h, ui, icon } = T();
    return h('div', { class: 'hw-route' }, icon('route', 15),
      h('div', { class: 'grow' },
        h('div', { class: 'selectable' }, r.sentence),
        h('div', { class: 'muted small' }, [r.all_agents ? 'Todos los agentes' : (r.agent && r.agent.name) || r.agent_id, r.ask_missing ? 'si falta algo, lo pide' : '', r.created_by, 'desde ' + T().date(r.created_at), r.uses ? r.uses + (r.uses === 1 ? ' vez aplicada' : ' veces aplicada') : 'sin aplicar todavía'].filter(Boolean).join(' · '))),
      r.can_edit && r.state === 'active' ? h('span', { class: 'row', style: 'gap:2px' },
        ui.iconBtn('edit', { title: 'Cambiar', size: 14, onclick: async () => {
          const v = await T().ask('Cómo debe hacerlo', { title: 'Cambiar la ruta', value: r.instruction, multiline: true, ok: 'Guardar' });
          if (v === null) return;
          try { await T().api('rutas/' + r.id, { method: 'PATCH', body: { instruction: v } }); refresh(); } catch (e) { T().toast(e.message, { kind: 'bad' }); }
        } }),
        ui.iconBtn('trash', { title: 'Retirar', size: 14, onclick: async () => {
          if (!(await T().confirm('Dejará de entrar en sus instrucciones y de devolver las peticiones parecidas.', { title: '¿Retirar esta ruta?', ok: 'Retirar', danger: true }))) return;
          try { await T().api('rutas/' + r.id, { method: 'DELETE' }); refresh(); } catch (e) { T().toast(e.message, { kind: 'bad' }); }
        } })) : null);
  }

  /** «Rutas indicadas» (para Permisos recordados). */
  function routesCard() {
    const { h, ui } = T();
    const body = h('div', { class: 'col', style: 'gap:6px' }, ui.loading('Cargando…'));
    const load = () => T().api('rutas').then((list) => {
      body.replaceChildren(...(list.length ? list.map((r) => routeLine(r, load)) : [h('div', { class: 'muted small' }, 'Ninguna todavía. Cuando un agente pida algo por el camino equivocado, contesta con «Indicar cómo hacerlo» y marca «Recordar».')]));
    }).catch((e) => body.replaceChildren(ui.notice(e.message, 'bad')));
    load();
    return ui.card({ title: 'Rutas indicadas', icon: 'route', sub: 'Por dónde quieres que los agentes consigan ciertos datos, en vez de pedir acceso. Lo que se pida por otro camino sin probar esa herramienta vuelve al agente.', body });
  }

  T().howTo = Object.assign(open, { button, routeLine, routesCard, copySpec });

  // #/indicar/<kind>/<id> y #/indicar/copiar/<id>: en el sitio, sin cambiar de pantalla.
  const prev = T().handleGo;
  T().handleGo = (path, item) => {
    const m = /^#?\/?indicar\/([^/?#]+)\/([^/?#]+)\/?$/.exec(String(path || ''));
    if (!m) return typeof prev === 'function' ? prev(path, item) : false;
    const kind = decodeURIComponent(m[1]);
    const id = decodeURIComponent(m[2]);
    if (kind === 'copiar') copySpec(id);
    else open(kind, id, { onDone: () => { T().emit('change'); } });
    return true;
  };

  // Abierta desde fuera (la tarjeta flotante abre Teamit en #/indicar/…): el formulario sobre la Bandeja.
  T().view('indicar', {
    title: 'Indicar cómo hacerlo', nav: false,
    render(root, param) {
      const [kind, id] = String(param || '').split('/');
      location.replace('#/bandeja');
      if (kind && id) setTimeout(() => T().handleGo('#/indicar/' + kind + '/' + id), 60);
      return undefined;
    },
  });
})();
