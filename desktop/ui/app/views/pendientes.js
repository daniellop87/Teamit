// «Te esperan en Gestión»: lo que espera tu decisión en gestion.bandit.solutions/pendientes, con la solución que ha
// preparado el equipo. Tú solo revisas y confirmas: «Hacer esto» enseña el cambio exacto y no hace nada sin tu «sí».
// A la izquierda, por categorías (como en Gestión); a la derecha, la propuesta del elemento elegido.
// «Hacer esto»: la confirmación con el cambio exacto y el código de confirmación del servidor (token). Es la ÚNICA forma
// de hacer una propuesta en Gestión: la usan esta pantalla y las vistas (acción pendientes.do). Sin el «sí» de esta
// ventana no se llama a nada; el servidor además comprueba que el código es el del cambio enseñado.
TM.pendientes = {
  async confirmDo(id) {
    const { h, ui, api } = TM;
    const pv = await api('pendientes/items/' + encodeURIComponent(id) + '/do', { method: 'POST', body: {} });
    const r = await TM.modal({
      title: pv.question || '¿Lo hago en Gestión con tu cuenta?',
      sub: 'Se hará con tu cuenta de Gestión y quedará a tu nombre.',
      body: h('div', { class: 'col', style: 'gap:10px' },
        h('div', { class: 'pe-change' }, ...pv.lines.map((l) => h('div', { class: 'selectable' }, l))),
        pv.irreversible ? ui.notice('No se puede deshacer.', 'bad', { icon: 'lock' }) : null,
        ...(pv.warnings || []).map((w) => ui.notice(w, 'warn', { icon: 'flag' })),
        !pv.available ? ui.notice(pv.missing || 'Gestión no está disponible.', 'warn') : null,
        h('div', { class: 'muted small' }, 'Conector: ' + pv.connector + ' · herramienta ', h('span', { class: 'mono' }, pv.tool))),
      actions: [{ label: pv.irreversible ? 'Sí, hacerlo (no se puede deshacer)' : 'Sí, hacerlo', primary: !pv.irreversible, danger: !!pv.irreversible, run: async () => {
        if (!pv.available) throw new Error(pv.missing || 'Gestión no está disponible');
        const out = await api('pendientes/items/' + encodeURIComponent(id) + '/do', { method: 'POST', body: { confirm: true, token: pv.token } });
        if (out.status !== 'done') throw new Error('Gestión no lo hizo: ' + (out.error || 'error sin detalle'));
        return out;
      } }],
    });
    if (r && r.status === 'done') {
      TM.toast('Hecho en Gestión: ' + (r.done || pv.lines[0]), { kind: 'ok' });
      if (r.warning) TM.toast(r.warning, { kind: 'bad' });
      TM.emit('change');
    }
    return r || null;
  },
};

TM.view('te-esperan', {
  title: 'Te esperan en Gestión', navTitle: 'Te esperan', icon: 'ticket', group: 'Trabajo', order: 6, admin: true, wide: true,
  async render(root, param, ctx) {
    const { h, ui, api, icon } = TM;
    const bad = (e) => TM.toast(e.message, { kind: 'bad' });
    const openUrl = (url) => TM.inv('open_url', { url });
    const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
    const money = (n) => (Number(n) || 0).toLocaleString('es-ES', { minimumFractionDigits: 3, maximumFractionDigits: 3 }) + ' $';
    const PREP = {
      pending: ['Sin preparar', ''], running: ['Preparando…', 'ac'], ready: ['Propuesta lista', 'ok'], failed: ['No se pudo preparar', 'bad'], skipped: ['Lo decides tú', ''],
    };
    const ageText = (it) => (it.age_days <= 0 ? 'hoy' : it.age_days === 1 ? 'ayer' : 'hace ' + it.age_days + ' días');
    const refText = (it) => [it.ref_id ? (it.ref_label ? it.ref_label + ' ' : '') + '#' + it.ref_id : '', it.client].filter(Boolean).join(' · ');

    let data = await api('pendientes?sync=1');
    let selected = param || null;

    const allItems = () => data.groups.flatMap((g) => g.items);
    function pickDefault() {
      const items = allItems();
      if (selected && items.some((i) => i.id === selected)) return selected;
      if (selected) { const d = (data.done || []).find((i) => i.id === selected); if (d) return selected; }
      const first = items.find((i) => i.turn === 'mine' && i.status === 'open') || items[0];
      return first ? first.id : null;
    }

    /* ---------- lista ---------- */
    function row(it) {
      const [plab, ptone] = PREP[it.prep_status] || [it.prep_status, ''];
      return h('button', { class: 'pe-row' + (it.id === selected ? ' on' : '') + (it.status === 'manual' ? ' manual' : ''), type: 'button', onclick: () => select(it.id) },
        h('div', { class: 'pe-row-t' }, it.title || refText(it)),
        h('div', { class: 'pe-row-m' },
          h('span', { class: 'pe-row-ref' }, [refText(it), ageText(it)].filter(Boolean).join(' · ')),
          h('span', { class: 'grow' }),
          it.urgent ? ui.badge('Urgente', 'bad') : null,
          it.status === 'manual' ? ui.badge('Lo haces tú', 'blue') : it.turn === 'other' ? ui.badge(it.owner ? 'De ' + it.owner : 'De otra persona', '') : ui.badge(plab, ptone, { dot: true })));
    }
    function list() {
      const mine = data.groups.map((g) => ({ g, items: g.items.filter((i) => i.turn === 'mine' || i.status === 'manual') })).filter((x) => x.items.length);
      const others = data.groups.map((g) => ({ g, items: g.items.filter((i) => i.turn === 'other' && i.status !== 'manual') })).filter((x) => x.items.length);
      const box = h('div', { class: 'pe-list' });
      if (!mine.length) box.append(h('div', { class: 'pe-empty' }, icon('check', 18), h('div', null, h('b', null, 'Al día'), h('div', { class: 'muted small' }, 'Nada tuyo espera en Gestión.'))));
      for (const { g, items } of mine) {
        box.append(h('div', { class: 'pe-cat' },
          h('div', { class: 'pe-cat-h' }, h('b', null, g.label), h('span', { class: 'pe-n' }, String(items.length)), h('span', { class: 'grow' }), h('span', { class: 'pe-tag' }, 'Te toca')),
          h('div', { class: 'muted small pe-cat-i' }, g.instruction),
          ...items.map(row)));
      }
      if (others.length) {
        const n = others.reduce((s, x) => s + x.items.length, 0);
        const det = h('details', { class: 'pe-others' }, h('summary', null, icon('team', 14), 'De otras personas', h('span', { class: 'pe-n' }, String(n)), h('span', { class: 'muted small' }, ' · no cuentan ni avisan')));
        for (const { g, items } of others) det.append(h('div', { class: 'pe-cat' }, h('div', { class: 'pe-cat-h' }, h('b', null, g.label), h('span', { class: 'pe-n' }, String(items.length))), ...items.map(row)));
        if (others.some((x) => x.items.some((i) => i.id === selected))) det.open = true;
        box.append(det);
      }
      const calm = data.groups.filter((g) => g.readable && !g.items.length);
      const unread = data.groups.filter((g) => !g.readable && !g.items.length);
      if (calm.length) box.append(h('div', { class: 'pe-calm' }, h('div', { class: 'muted small' }, 'Al día'), h('div', { class: 'pe-chips' }, calm.map((g) => h('span', { class: 'pe-chip ok' }, icon('check', 11), g.label)))));
      if (unread.length) {
        box.append(h('div', { class: 'pe-calm' },
          h('div', { class: 'muted small', title: 'El conector de Gestión todavía no tiene una herramienta para leer estas listas: míralas en Gestión.' }, 'Teamit aún no puede leerlas (míralas en Gestión)'),
          h('div', { class: 'pe-chips' }, unread.map((g) => h('span', { class: 'pe-chip' }, g.label)))));
      }
      if ((data.done || []).length) {
        const det = h('details', { class: 'pe-others' }, h('summary', null, icon('clock', 14), 'Hecho estos días', h('span', { class: 'pe-n' }, String(data.done.length))));
        det.append(...data.done.map((it) => h('div', { class: 'pe-done' }, icon(it.resolved_how === 'teamit' ? 'check' : 'out', 12),
          h('span', { class: 'ellipsis grow' }, (it.ref_id ? '#' + it.ref_id + ' ' : '') + it.title),
          h('span', { class: 'muted small' }, it.resolved_how === 'teamit' ? 'desde Teamit' : 'en Gestión'))));
        box.append(det);
      }
      return box;
    }

    /* ---------- detalle ---------- */
    function detail(it) {
      if (!it) return h('div', { class: 'pe-detail' }, ui.empty('Elige algo de la lista', 'Verás lo que ha leído el equipo, lo que propone y el cambio exacto antes de hacerlo.', { icon: 'ticket' }));
      const p = it.proposal;
      const head = h('div', { class: 'pe-d-h' },
        h('div', { class: 'grow', style: 'min-width:0' },
          h('div', { class: 'muted small' }, it.category_label + (it.ref_id ? ' · ' + (it.ref_label ? it.ref_label + ' ' : '') + '#' + it.ref_id : '') + (it.request_id ? ' · solicitud #' + it.request_id : '')),
          h('h2', { class: 'pe-d-t selectable' }, it.title),
          h('div', { class: 'pe-d-m' },
            it.client ? h('span', null, icon('building', 13), it.client) : null,
            h('span', null, icon('clock', 13), 'Desde ' + ageText(it)),
            it.who ? h('span', null, icon('person', 13), it.who) : null,
            it.turn === 'mine' ? ui.badge('Te toca', 'ac') : ui.badge(it.owner ? 'Le toca a ' + it.owner : 'Le toca a otra persona', ''),
            it.urgent ? ui.badge('Urgente', 'bad') : null)),
        ui.btn('Abrir en Gestión', { small: true, ghost: true, icon: 'out', onclick: () => openUrl(it.link) }));
      const parts = [head, h('div', { class: 'pe-what' }, icon('flag', 14), h('span', null, 'Qué hay que hacer: ', h('b', null, it.instruction)))];

      if (it.status === 'manual') parts.push(ui.notice('Lo haces tú en Gestión. Desaparecerá de aquí cuando deje de salir allí.', 'blue', { icon: 'person', action: ui.btn('Deshacer', { small: true, onclick: () => manual(it, true) }) }));
      if (it.status === 'done') parts.push(ui.notice('Hecho desde Teamit' + (it.decided_by ? ' por ' + it.decided_by : '') + (it.action_result && it.action_result.lines ? ': ' + it.action_result.lines[0] : '.'), 'ok', { icon: 'check' }));
      if (it.status === 'resolved') parts.push(ui.notice('Ya no sale en Gestión: alguien lo resolvió allí.', '', { icon: 'check' }));
      if (it.action_status === 'failed' && it.status !== 'done') parts.push(ui.notice('Gestión no lo hizo: ' + ((it.action_result && it.action_result.error) || 'error sin detalle') + '. Sigue pendiente.', 'bad', { icon: 'x' }));

      if (!p || it.prep_status === 'pending') {
        parts.push(h('div', { class: 'pe-prop pe-wait' },
          it.prep_status === 'running' ? h('div', { class: 'row', style: 'gap:8px' }, h('span', { class: 'spinner' }), 'El equipo está leyendo y preparando la propuesta…')
            : h('div', { class: 'col', style: 'gap:10px' },
              h('div', { class: 'muted' }, it.turn === 'mine' ? 'El equipo la preparará en unos minutos.' : 'Lo de otras personas solo se prepara si lo pides.'),
              h('div', null, ui.btn('Preparar ahora', { small: true, icon: 'spark', onclick: () => prepare(it) })))));
        return h('div', { class: 'pe-detail' }, ...parts);
      }
      if (it.prep_status === 'running') parts.push(h('div', { class: 'row muted small', style: 'gap:8px' }, h('span', { class: 'spinner' }), 'Volviendo a preparar…'));

      const prop = h('div', { class: 'pe-prop' });
      prop.append(h('div', { class: 'pe-prop-h' },
        h('span', { class: 'pe-av' }, icon('spark', 13)),
        h('div', { class: 'grow', style: 'min-width:0' }, h('b', null, 'Propuesta de ' + (p.agent_name || 'el equipo')), p.agent_title ? h('span', { class: 'muted small' }, ' · ' + p.agent_title) : null),
        p.edited ? ui.badge('Cambiada por ' + (p.edited_by || 'ti'), 'blue') : null,
        p.demo ? ui.badge('Demostración', 'warn', { title: 'Sin un modelo de verdad: elige la primera opción válida.' }) : null));
      // Si la has cambiado, manda tu elección; lo que proponía el agente queda debajo, en pequeño.
      if (p.edited) {
        prop.append(h('div', { class: 'pe-rec selectable' }, p.option_label || 'Tu elección'));
        if (p.recommendation) prop.append(h('div', { class: 'muted small selectable' }, 'Lo que proponía ' + (p.agent_name || 'el equipo') + ': ' + p.recommendation));
      } else if (p.recommendation) prop.append(h('div', { class: 'pe-rec selectable' }, p.recommendation));
      if (p.option_label && !p.edited) {
        const vals = Object.values(p.values || {});
        prop.append(h('div', { class: 'pe-opt' }, icon('check', 13), h('span', null, p.option_label), ...vals.map((v) => h('span', { class: 'pe-val' }, v))));
      }
      if (p.edited && Object.keys(p.values || {}).length) prop.append(h('div', { class: 'pe-opt' }, ...Object.values(p.values).map((v) => h('span', { class: 'pe-val' }, v))));
      if (p.text) prop.append(h('div', { class: 'pe-quote selectable' }, p.text));
      if ((p.warnings || []).length) prop.append(h('div', { class: 'pe-sec' }, h('div', { class: 'pe-lab' }, 'Lo que dice Gestión'), ...p.warnings.map((w) => h('div', { class: 'pe-warn selectable' }, icon('flag', 13), h('span', null, w)))));
      if (p.valid && p.summary && p.summary.length) {
        prop.append(h('div', { class: 'pe-change' },
          h('div', { class: 'pe-lab' }, 'El cambio exacto en Gestión'),
          ...p.summary.map((l) => h('div', { class: 'selectable' }, l)),
          p.irreversible ? h('div', { class: 'pe-irr' }, icon('lock', 13), 'No se puede deshacer') : null,
          h('details', { class: 'pe-call' }, h('summary', null, 'Ver la llamada'), h('pre', { class: 'mono selectable' }, p.call.tool + ' ' + JSON.stringify(p.call.args, null, 2)))));
      }
      if (!p.valid && p.problem) prop.append(ui.notice(p.problem, p.manual ? 'blue' : 'warn', { icon: p.manual ? 'person' : 'x' }));
      if (p.why) prop.append(h('div', { class: 'pe-sec' }, h('div', { class: 'pe-lab' }, 'Por qué'), h('div', { class: 'selectable pe-pre' }, p.why)));
      if (p.risks) prop.append(ui.notice(p.risks, 'warn', { icon: 'shield' }));
      if (p.draft) prop.append(h('details', { class: 'pe-sec', open: true }, h('summary', { class: 'pe-lab' }, 'Borrador'), h('div', { class: 'selectable pe-pre' }, p.draft)));
      if ((p.read && p.read.length) || (p.evidence && p.evidence.length)) {
        prop.append(h('details', { class: 'pe-sec' },
          h('summary', { class: 'pe-lab' }, 'Lo que ha leído' + (p.evidence && p.evidence.length ? ' (' + plural(p.evidence.length, 'consulta', 'consultas') + ' a Gestión)' : '')),
          (p.read || []).length ? h('ul', { class: 'pe-read' }, p.read.map((r) => h('li', null, r))) : null,
          ...(p.evidence || []).map((e) => h('div', { class: 'pe-ev' }, h('span', { class: 'mono' }, e.tool), h('div', { class: 'muted small selectable' }, e.excerpt)))));
      }
      if ((p.notes || []).length) prop.append(h('div', { class: 'muted small' }, 'No se pudo leer: ' + p.notes.join(' · ')));
      if (p.usage) prop.append(h('div', { class: 'pe-usage muted small' }, [p.usage.reads ? plural(p.usage.reads, 'lectura', 'lecturas') : '', p.usage.cost_usd != null ? money(p.usage.cost_usd) : '', p.at ? TM.ago(p.at) : ''].filter(Boolean).join(' · ')));
      parts.push(prop);

      if (it.status === 'open' || it.status === 'manual') {
        const busy = it.action_status === 'running';
        parts.push(h('div', { class: 'pe-acts' },
          ui.btn('Hacer esto', { primary: true, icon: 'check', disabled: !p.valid || busy || it.status !== 'open', title: p.valid ? 'Enseña el cambio exacto y pide tu confirmación' : 'No hay un cambio que Teamit pueda hacer', onclick: () => doIt(it) }),
          ui.btn('Cambiar', { icon: 'edit', disabled: !p.options || !p.options.length || busy, onclick: () => change(it) }),
          ui.btn('Preguntar al IT Manager', { icon: 'chat', onclick: () => askIt(it) }),
          it.status === 'open' ? ui.btn('Lo hago yo en Gestión', { ghost: true, icon: 'person', onclick: () => manual(it, false) }) : null,
          h('span', { class: 'grow' }),
          ui.btn('Volver a preparar', { small: true, ghost: true, icon: 'refresh', disabled: it.prep_status === 'running', onclick: () => prepare(it) })));
      }
      return h('div', { class: 'pe-detail' }, ...parts);
    }

    /* ---------- acciones ---------- */
    async function reload() { data = await api('pendientes'); draw(); }
    function select(id) { selected = id; history.replaceState(null, '', '#/te-esperan/' + encodeURIComponent(id)); draw(); }
    async function prepare(it) {
      try { await api('pendientes/items/' + it.id + '/prepare', { method: 'POST', body: {} }); } catch (e) { bad(e); }
      await reload();
    }
    async function doIt(it) {
      try { await TM.pendientes.confirmDo(it.id); } catch (e) { bad(e); }
      await reload();
    }
    async function change(it) {
      const p = it.proposal;
      let chosen = p.option || (p.options.find((o) => !o.disabled) || {}).key;
      const ctl = { value: null, text: null };
      const extra = h('div', { class: 'col', style: 'gap:10px' });
      const drawExtra = () => {
        const o = p.options.find((x) => x.key === chosen);
        ctl.value = null; ctl.text = null;
        const kids = [];
        if (o && o.value) {
          const current = (p.values || {})[o.value.name];
          ctl.value = ui.select(o.value.choices.map((c) => [c, c]), o.value.choices.includes(current) ? current : o.value.choices[0]);
          kids.push(ui.field(o.value.label, ctl.value, 'Solo los valores válidos de Gestión.'));
        }
        if (o && o.text) {
          ctl.text = ui.textarea({ value: p.option === chosen && p.text ? p.text : o.text.suggested || '', rows: 5 });
          kids.push(ui.field(o.text.label + (o.text.required ? '' : ' (opcional)'), ctl.text));
        }
        if (o && o.manual) kids.push(ui.notice('Esto no lo hace Teamit: lo harás tú en Gestión.', 'blue', { icon: 'person' }));
        extra.replaceChildren(...kids);
      };
      const opts = h('div', { class: 'pe-radio' }, p.options.map((o) => {
        const input = h('input', { type: 'radio', name: 'pe-opt', value: o.key, disabled: !!o.disabled });
        input.checked = o.key === chosen;
        input.onchange = () => { chosen = o.key; drawExtra(); };
        return h('label', { class: 'pe-radio-o' + (o.disabled ? ' off' : '') }, input, h('div', null, h('div', null, o.label), o.disabled ? h('div', { class: 'muted small' }, o.disabled) : null));
      }));
      drawExtra();
      const r = await TM.modal({
        title: 'Cambiar la propuesta', sub: it.category_label + (it.ref_id ? ' · #' + it.ref_id : ''), wide: true, enter: false,
        body: h('div', { class: 'col', style: 'gap:14px' }, opts, extra),
        actions: [{ label: 'Guardar', primary: true, run: async () => {
          const o = p.options.find((x) => x.key === chosen);
          const body = { option: chosen, values: {}, text: ctl.text ? ctl.text.value.trim() : '' };
          if (o && o.value && ctl.value) body.values[o.value.name] = ctl.value.value;
          return api('pendientes/items/' + it.id + '/edit', { method: 'POST', body });
        } }],
      });
      if (r) { TM.toast('Propuesta cambiada. Revisa el cambio y pulsa «Hacer esto».', { kind: 'ok' }); await reload(); }
    }
    async function askIt(it) {
      try {
        const r = await api('pendientes/items/' + it.id + '/ask', { method: 'POST', body: {} });
        TM.go('conversacion', r.conversation_id);
      } catch (e) { bad(e); }
    }
    async function manual(it, undo) {
      try {
        await api('pendientes/items/' + it.id + '/manual', { method: 'POST', body: undo ? { undo: true } : {} });
        if (!undo) TM.toast('De acuerdo: lo haces tú en Gestión.', { kind: 'ok', action: { label: 'Deshacer', run: () => manual(it, true) } });
        TM.emit('change');
      } catch (e) { bad(e); }
      await reload();
    }
    async function syncNow(btn) {
      try {
        data = await api('pendientes/sync', { method: 'POST', body: {} });
        if (data.sync && data.sync.status !== 'ok') TM.toast(data.sync.error || 'No se ha podido leer Gestión', { kind: 'bad' });
        TM.emit('change');
      } catch (e) { bad(e); }
      draw();
    }

    /* ---------- pantalla ---------- */
    function status() {
      const s = data.state || {};
      const when = s.syncing ? 'Leyendo Gestión…' : s.last_sync_at ? 'Leído de Gestión ' + TM.ago(s.last_sync_at) : 'Aún no se ha leído Gestión';
      const u = data.usage || {}, lim = u.limits || {};
      return h('div', { class: 'pe-status muted small' },
        s.syncing ? h('span', { class: 'spinner', style: 'width:11px;height:11px' }) : icon('sync', 13),
        h('span', null, when),
        h('span', { class: 'grow' }),
        h('span', { title: 'Gasto de hoy en «Te esperan»: lecturas de Gestión y propuestas del equipo, con sus topes.' },
          'Hoy: ' + plural(u.preps || 0, 'propuesta', 'propuestas') + ' · ' + plural(u.reads || 0, 'lectura', 'lecturas') + ' · ' + money(u.usd) + (lim.day_usd != null ? ' de ' + money(lim.day_usd) : '')));
    }
    function draw() {
      selected = pickDefault();
      const items = allItems();
      const it = items.find((i) => i.id === selected) || (data.done || []).find((i) => i.id === selected) || null;
      const t = data.totals || {};
      const sub = t.mine ? plural(t.mine, 'cosa espera', 'cosas esperan') + ' tu decisión' + (t.urgent ? ' (' + plural(t.urgent, 'urgente', 'urgentes') + ')' : '') + '. El equipo prepara cada una: revísala y confirma.'
        : 'Nada tuyo espera en Gestión.' + (t.other ? ' Lo de otras personas queda abajo, sin avisar.' : '');
      const notices = [];
      if (!data.available) notices.push(ui.notice('No se puede leer Gestión: ' + data.reason, 'warn', { icon: 'plug', action: ui.btn('Integraciones', { small: true, onclick: () => TM.go('integraciones') }) }));
      else if (data.state && data.state.last_status && !['ok', ''].includes(data.state.last_status)) notices.push(ui.notice((data.state.last_status === 'capped' ? 'Tope alcanzado: ' : 'La última lectura de Gestión falló: ') + (data.state.last_error || ''), data.state.last_status === 'capped' ? 'warn' : 'bad', { icon: 'x' }));
      if (data.demo) notices.push(ui.notice('Modo demostración: las propuestas no las piensa un modelo de verdad.', 'warn', { icon: 'spark' }));
      root.replaceChildren(
        ui.head('Te esperan en Gestión', sub, [
          ui.btn('Sincronizar', { icon: 'sync', onclick: (e) => syncNow(e.currentTarget) }),
          ui.btn('Abrir en Gestión', { ghost: true, icon: 'out', onclick: () => openUrl(data.gestion_url) }),
        ]),
        ...notices,
        status(),
        h('div', { class: 'pe-grid' }, list(), detail(it)));
    }
    draw();
    const busy = () => (data.state && data.state.syncing) || allItems().some((i) => i.prep_status === 'running');
    ctx.poll(() => { if (!document.querySelector('.modal-wrap') && busy()) reload().catch(() => {}); }, 4000);
    ctx.poll(() => { if (!document.querySelector('.modal-wrap')) reload().catch(() => {}); }, 60000);
    ctx.onChange(() => { if (!document.querySelector('.modal-wrap')) reload().catch(() => {}); });
    // Si la sincronización al abrir estaba en marcha, en cuanto acaba se ve.
    if (data.state && data.state.syncing) setTimeout(() => reload().catch(() => {}), 1500);
  },
});
