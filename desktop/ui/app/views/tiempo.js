// Mi tiempo: en qué se te ha ido el día (según la ventana que tenías delante) y lo que falta imputar a cada ticket.
// Solo lo ve quien lo genera. Imputar llama al conector de Gestión (o de NinjaOne) con tu clic como aprobación.
(() => {
  const { h, ui, api, icon, inv } = TM;
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const pad = (n) => String(n).padStart(2, '0');
  const dayOf = (t) => { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const shift = (day, n) => { const [y, m, d] = day.split('-').map(Number); return dayOf(new Date(y, m - 1, d + n).getTime()); };
  const hm = (t) => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  const fmt = (min) => { min = Math.round(min || 0); if (min < 60) return min + ' min'; const hh = Math.floor(min / 60), mm = min % 60; return hh + ' h' + (mm ? ' ' + mm + ' min' : ''); };
  const longDay = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' }); };
  const keyOf = (b) => b.ticket_ref ? 't:' + b.ticket_ref : b.client ? 'c:' + b.client : b.label ? 'l:' + b.label : '';
  const nameOf = (p) => p.ticket_ref ? '#' + p.ticket_ref + (p.ticket_title ? ' · ' + p.ticket_title : '') : p.client || p.label || 'Sin asignar' + (p.app ? ' · ' + p.app : '');
  const SOURCE = { title: 'por el título', rule: 'aprendido de ti', meeting: 'por la reunión', teamit: 'por lo que hiciste en Teamit', client: 'por el cliente', model: 'sugerido', user: 'asignado por ti' };
  /** «Ahora» con la API de la aplicación. */
  const ahoraApi = (method, path, body) => api(path, { method, body });
  /** Una tarjeta con un formulario de «Ahora» (crear o actualizar incidencia) para una propuesta del día. */
  // El modal de core.js se cierra con Escape: así se quita también su escucha del teclado.
  const closeModal = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  function incidentCard(p, data) {
    const box = h('div');
    const sg = { client: p.client, subject: p.label && !/^(Teamit|Conversación):/.test(p.label) ? p.label : (p.ticket_title || p.description || '').slice(0, 160), description: p.description + '. Tiempo dedicado: ' + fmt(p.minutes) + '.', minutes: p.minutes, day: p.day, block_ids: p.block_ids };
    return TM.modal({ title: 'Crear incidencia', wide: true, body: () => { box.append(Ahora.createForm(ahoraApi, sg, { onDone: (t) => { closeModal(); TM.toast(t, { kind: 'ok', ms: 7000 }); TM.refresh(); }, onCancel: closeModal, bare: true })); return box; }, actions: [], cancel: false });
  }
  const STATUS = { applied: ['Imputado', 'ok'], exported: ['Exportado', 'blue'], skipped: ['No imputar', ''], failed: ['Falló', 'bad'], running: ['Imputando…', 'warn'], draft: ['Borrador', 'warn'] };

  /** ¿Captura? En el navegador no hay quien mire la ventana activa: el comando no existe y devuelve null. */
  async function capture() { try { return await inv('time_tracking'); } catch { return null; } }

  function downloadCsv(csv, name) {
    try { navigator.clipboard && navigator.clipboard.writeText(csv.replace(/^﻿/, '')); } catch { /* sin portapapeles */ }
    const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: name });
    document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  /** Reasigna bloques: con «aprender», la próxima vez el mismo título (o el programa) va solo a ese ticket. */
  async function assignModal(blocks, current = {}) {
    const ref = ui.input({ value: current.ticket_ref || '', placeholder: 'Número del ticket, p. ej. 18602' });
    const client = ui.input({ value: current.client || '', placeholder: 'Cliente (opcional)' });
    const label = ui.input({ value: current.label || '', placeholder: 'Otra cosa: formación, interno… (opcional)' });
    const scope = ui.select([['title', 'Recordarlo para este título'], ['app', 'Todo lo de este programa va aquí'], ['none', 'Solo esta vez']], 'title');
    const r = await TM.modal({
      title: blocks.length === 1 ? 'Asignar este rato' : 'Asignar ' + blocks.length + ' ratos',
      sub: blocks.length === 1 ? (blocks[0].app + ' · ' + blocks[0].title) : null,
      body: h('div', { class: 'form' }, ui.field('Ticket', ref), ui.field('Cliente', client), ui.field('O bien', label), ui.field('Aprender', scope, 'Teamit aprende de lo que corriges. Solo para ti.')),
      actions: [{ label: 'Asignar', primary: true, run: () => ({ ticket_ref: ref.value.trim().replace(/^#/, ''), client: client.value.trim(), label: label.value.trim(), scope: scope.value }) }],
    });
    if (!r) return false;
    await api('time/assign', { method: 'POST', body: { block_ids: blocks.map((b) => b.id), ...r } });
    return true;
  }

  async function settingsModal(day) {
    const s = await api('time/settings');
    const ignore = ui.textarea({ value: (s.ignore || []).join('\n'), rows: 6 });
    const at = ui.input({ value: s.nudge_at || '18:00', placeholder: '18:00' });
    const nudges = h('input', { type: 'checkbox' }); nudges.checked = s.nudges !== 0 && s.nudges !== false;
    const rules = h('div', { class: 'list' });
    const drawRules = (list) => rules.replaceChildren(...(list.length ? list.map((r) => h('div', { class: 'li' },
      h('div', { class: 'grow' }, h('div', { class: 'ellipsis' }, (r.kind === 'app' ? 'Programa ' : '') + r.pattern.replace(/\|/, ' · ')), h('div', { class: 'muted small' }, '→ ' + (r.ticket_ref ? '#' + r.ticket_ref : r.client || r.label || '—') + (r.hits ? ' · usada ' + r.hits + ' veces' : ''))),
      ui.iconBtn('trash', { title: 'Olvidar', onclick: async () => { await api('time/rules/' + r.id, { method: 'DELETE' }); drawRules(list.filter((x) => x.id !== r.id)); } }))) : [h('div', { class: 'muted small' }, 'Aún no has corregido nada. Cuando asignes un rato a un ticket, aparecerá aquí.')]));
    drawRules(s.rules || []);
    const saved = await TM.modal({
      title: 'Ajustes de Mi tiempo', sub: 'Solo lo ves tú. Nadie más, tampoco quien administra Teamit.', wide: true,
      body: h('div', { class: 'form' },
        ui.field('No registrar nunca', ignore, 'Una palabra por línea. Si aparece en el programa o en el título de la ventana, ese rato no se guarda (ni el título).'),
        h('div', { class: 'grid g2' }, ui.field('Recordatorio del día', at, 'A esta hora (o si te vas después de las 17:00), una tarjeta tranquila con lo que falta.'), ui.field('Recordatorios', h('label', { class: 'check' }, nudges, 'Avisarme al final del día y los viernes'))),
        ui.field('Lo que he enseñado', rules),
        h('div', { class: 'row' }, ui.btn('Borrar los datos de este día', { danger: true, small: true, icon: 'trash', onclick: async () => {
          if (!await TM.confirm('Se borra todo lo registrado el ' + longDay(day) + ' que no esté imputado. No se puede deshacer.', { danger: true, ok: 'Borrar' })) return;
          const r = await api('time/day?date=' + day, { method: 'DELETE' });
          TM.toast('Borrados ' + r.deleted + ' ratos', { kind: 'ok' }); TM.refresh();
        } })),
      ),
      actions: [{ label: 'Guardar', primary: true, run: () => api('time/settings', { method: 'PUT', body: { ignore: ignore.value.split('\n').map((x) => x.trim()).filter(Boolean), nudge_at: at.value.trim(), nudges: nudges.checked } }) }],
    });
    if (saved) { TM.toast('Guardado', { kind: 'ok' }); TM.refresh(); }
  }

  /* ---------- la línea del día ---------- */
  function timeline(blocks) {
    if (!blocks.length) return null;
    const from = new Date(Math.min(...blocks.map((b) => b.started_at))); from.setMinutes(0, 0, 0);
    const to = new Date(Math.max(...blocks.map((b) => b.ended_at))); if (to.getMinutes() || to.getSeconds()) { to.setHours(to.getHours() + 1, 0, 0, 0); }
    const span = Math.max(3600e3, to - from);
    const pct = (t) => ((t - from) / span) * 100;
    const bar = h('div', { class: 'tl-bar' });
    for (const b of blocks) {
      const k = keyOf(b);
      const el = h('div', {
        class: 'tl-b' + (k ? '' : ' unknown') + (b.entry_id ? ' done' : ''),
        style: 'left:' + pct(b.started_at) + '%;width:' + Math.max(0.25, pct(b.ended_at) - pct(b.started_at)) + '%' + (k ? ';background:hsl(' + TM.hue(k) + ' 45% 46%)' : ''),
        title: hm(b.started_at) + '–' + hm(b.ended_at) + ' · ' + b.app + ' · ' + b.title + '\n' + (b.ticket_ref ? '#' + b.ticket_ref : b.client || b.label || 'Sin asignar') + (b.entry_id ? ' (imputado)' : ''),
        onclick: b.entry_id ? null : async () => { if (await assignModal([b], b)) TM.refresh(); },
      });
      bar.append(el);
    }
    const ticks = h('div', { class: 'tl-ticks' });
    for (let t = from.getTime(); t <= to.getTime(); t += 3600e3) ticks.append(h('span', { style: 'left:' + pct(t) + '%' }, pad(new Date(t).getHours()) + ':00'));
    return h('div', { class: 'tl' }, bar, ticks, h('div', { class: 'tl-legend muted small' }, h('span', { class: 'sw unknown' }), 'Sin asignar', h('span', { class: 'sw gap' }), 'Sin actividad', h('span', { class: 'sw done' }), 'Imputado', h('span', { class: 'grow' }), 'Toca un rato para asignarlo'));
  }

  /* ---------- una propuesta de imputación ---------- */
  function proposalRow(p, all, data, onImpute) {
    const ref = ui.input({ value: p.ticket_ref ? '#' + p.ticket_ref : '', placeholder: '#ticket' });
    const min = ui.input({ type: 'number', value: String(p.minutes || 15), min: 1, max: 960, step: 15 });
    const desc = ui.input({ value: p.description, placeholder: 'Qué hiciste' });
    ref.classList.add('t-ref'); min.classList.add('t-min'); desc.classList.add('t-desc');
    // Cambiar el ticket aquí asigna los ratos y lo aprende para la próxima vez.
    ref.addEventListener('change', async () => {
      const v = ref.value.trim().replace(/^#/, '');
      if (v === (p.ticket_ref || '')) return;
      if (v && !/^\d{1,10}$/.test(v)) { TM.toast('El ticket es un número', { kind: 'bad' }); return; }
      await api('time/assign', { method: 'POST', body: { block_ids: p.block_ids, ticket_ref: v, scope: 'title' } });
      TM.toast(v ? 'Asignado al #' + v + '. La próxima vez irá solo.' : 'Quitado', { kind: 'ok' }); TM.refresh();
    });
    const item = () => ({ day: p.day, ticket_ref: ref.value.trim().replace(/^#/, ''), ticket_title: p.ticket_title, client: p.client, minutes: Number(min.value) || 0, description: desc.value.trim() || p.description, block_ids: p.block_ids });
    p.item = item;
    const others = all.filter((x) => x !== p && (x.ticket_ref || x.client || x.label));
    const more = ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, [
      { label: 'Cambiar ticket o cliente…', icon: 'edit', run: async () => { if (await assignModal(p.block_ids.map((id) => data.blocks.find((b) => b.id === id)).filter(Boolean), p)) TM.refresh(); } },
      { label: 'Separar por ratos…', icon: 'list', run: () => splitModal(p, data) },
      ...(others.length ? [{ group: 'Juntar con' }, ...others.slice(0, 8).map((o) => ({ label: nameOf(o), run: async () => {
        await api('time/assign', { method: 'POST', body: { block_ids: p.block_ids, ticket_ref: o.ticket_ref, ticket_title: o.ticket_title, client: o.client, label: o.ticket_ref || o.client ? '' : o.label, scope: 'none' } });
        TM.toast('Juntado con ' + nameOf(o), { kind: 'ok' }); TM.refresh();
      } }))] : []),
      '-',
      { label: 'Exportar a CSV', icon: 'download', run: () => exportItems([item()]) },
      { label: 'No imputar', icon: 'x', run: async () => { await api('time/skip', { method: 'POST', body: { items: [item()] } }); TM.toast('Marcado como revisado', { kind: 'ok' }); TM.refresh(); } },
    ]) });
    const go = ui.btn('Imputar', { small: true, primary: !!p.ticket_ref, disabled: !data.target || !p.ticket_ref, title: !p.ticket_ref ? 'Escribe primero el número del ticket' : data.target ? 'Imputar en ' + data.target.connector_name : 'Falta la herramienta para imputar', onclick: () => onImpute([item()]) });
    const when = hm(p.started_at) + '–' + hm(p.ended_at);
    return h('div', { class: 'tp' + (p.ticket_ref ? '' : ' nk') },
      h('span', { class: 'tp-sw', style: p.ticket_ref || p.client || p.label ? 'background:hsl(' + TM.hue(p.ticket_ref ? 't:' + p.ticket_ref : p.client ? 'c:' + p.client : 'l:' + p.label) + ' 45% 46%)' : null }),
      h('div', { class: 'tp-main' },
        h('div', { class: 'row', style: 'gap:8px' }, ref, h('div', { class: 'grow ellipsis tp-name' }, p.ticket_ref ? (p.ticket_title || 'Ticket #' + p.ticket_ref) : nameOf(p)), p.client && p.ticket_ref ? h('span', { class: 'muted small ellipsis' }, p.client) : null),
        desc,
        h('div', { class: 'muted small' }, when + ' · ' + fmt(p.minutes_raw) + ' de actividad' + (p.sources.length ? ' · ' + p.sources.map((s) => SOURCE[s]).filter(Boolean).join(', ') : ''))),
      h('div', { class: 'tp-side' }, h('div', { class: 'row', style: 'gap:6px' }, min, h('span', { class: 'muted small' }, 'min')), h('div', { class: 'row', style: 'gap:4px' }, go, more)));
  }

  async function splitModal(p, data) {
    const blocks = p.block_ids.map((id) => data.blocks.find((b) => b.id === id)).filter(Boolean);
    const pick = new Set();
    const list = h('div', { class: 'list' }, blocks.map((b) => {
      const c = h('input', { type: 'checkbox', onchange: (e) => (e.target.checked ? pick.add(b) : pick.delete(b)) });
      return h('label', { class: 'li', style: 'cursor:pointer' }, c, h('span', { class: 'mono' }, hm(b.started_at) + '–' + hm(b.ended_at)), h('div', { class: 'grow ellipsis' }, b.app + ' · ' + b.title));
    }));
    const ok = await TM.modal({ title: 'Separar', sub: 'Marca los ratos que van a otro sitio.', wide: true, body: list, actions: [{ label: 'Asignar los marcados…', primary: true, run: () => { if (!pick.size) throw new Error('Marca al menos uno'); return true; } }] });
    if (ok && await assignModal([...pick], {})) TM.refresh();
  }

  async function exportItems(items) {
    const r = await api('time/export', { method: 'POST', body: { items } });
    downloadCsv(r.csv, 'tiempo-' + (items[0] && items[0].day || dayOf(Date.now())) + '.csv');
    TM.toast('CSV descargado y copiado. Queda como exportado: si no lo usas, puedes devolverlo a pendiente.', { kind: 'ok', ms: 6000 });
    TM.refresh();
  }

  async function imputeItems(items, data) {
    const bad = items.find((i) => !/^\d+$/.test(i.ticket_ref));
    if (bad) throw new Error('Cada imputación necesita el número de su ticket');
    try {
      const r = await api('time/impute', { method: 'POST', body: { items } });
      const ok = r.results.filter((x) => x.status === 'applied');
      const fail = r.results.filter((x) => x.status !== 'applied');
      if (ok.length) TM.toast((ok.length === 1 ? 'Imputado en ' : ok.length + ' imputaciones en ') + r.target.connector_name + '. ' + (r.undo_note || 'No se puede deshacer desde Teamit.'), { kind: 'ok', ms: 7000 });
      for (const f of fail) TM.toast('#' + f.ticket_ref + ': ' + (f.error || 'no se ha podido imputar'), { kind: 'bad' });
    } catch (e) {
      if (e.status === 409 && e.data && e.data.missing) { data.missing = e.data.missing; TM.toast(e.data.missing.reason, { kind: 'bad' }); } else throw e;
    }
    TM.refresh();
  }

  /* ---------- la pantalla ---------- */
  TM.view('tiempo', {
    title: 'Mi tiempo', icon: 'clock', group: 'Trabajo', order: 8, wide: true,
    async render(root, param, ctx) {
      const today = dayOf(Date.now());
      // Calendario (semana o mes) y «Mis imputaciones»: en calendario.js, con la misma cabecera.
      const calTab = /^(calendario|mes|imputaciones)(\/|$)/.exec(param || '');
      if (calTab) {
        const tab = calTab[1] === 'imputaciones' ? 'imputaciones' : 'calendario';
        const tabs = ui.chips([{ id: 'hoy', label: 'Hoy' }, { id: 'ayer', label: 'Ayer' }, { id: 'semana', label: 'Semana' }, { id: 'calendario', label: 'Calendario' }, { id: 'imputaciones', label: 'Mis imputaciones' }], tab, (id) => TM.go('tiempo', id === 'hoy' ? null : id));
        const sub = h('span', null, icon('lock', 13), ' Solo lo ves tú. Lo de Gestión es una copia de lo que has imputado; no se escribe nada sin tu clic en «Imputar».');
        const head = ui.head('Mi tiempo', sub, h('div', { class: 'row tm-switch', style: 'gap:8px' }, tabs, ui.iconBtn('gear', { title: 'Ajustes', onclick: () => settingsModal(today) })));
        return TM.timeCalendar(root, head, param, ctx);
      }
      const week =param === 'semana' || (param || '').startsWith('semana/');
      const day = param === 'ayer' ? shift(today, -1) : DAY_RE.test(param || '') ? param : week && DAY_RE.test((param || '').slice(7)) ? param.slice(7) : today;
      const [cap, data] = await Promise.all([capture(), api((week ? 'time/week?date=' : 'time/day?date=') + day)]);

      const mode = week ? 'semana' : day === today ? 'hoy' : day === shift(today, -1) ? 'ayer' : 'otro';
      const switcher = h('div', { class: 'row tm-switch', style: 'gap:6px' },
        ui.iconBtn('back', { title: 'Anterior', onclick: () => TM.go('tiempo', (week ? 'semana/' : '') + shift(day, week ? -7 : -1)) }),
        ui.chips([{ id: 'hoy', label: 'Hoy' }, { id: 'ayer', label: 'Ayer' }, { id: 'semana', label: 'Semana' }, { id: 'calendario', label: 'Calendario' }, { id: 'imputaciones', label: 'Mis imputaciones' }], mode, (id) => TM.go('tiempo', id === 'hoy' ? null : id)),
        ui.iconBtn('chev', { title: 'Siguiente', onclick: () => { const n = shift(day, week ? 7 : 1); if (n <= today) TM.go('tiempo', (week ? 'semana/' : '') + n); } }));
      // El seguimiento: solo Teamit de escritorio mira la ventana activa.
      const status = !cap ? ui.badge('Solo en Teamit de escritorio', '', { title: 'En el navegador no se registra nada; aquí ves lo que registró el escritorio.' })
        : !cap.available ? ui.badge('Sin seguimiento en este equipo')
          : ui.btn(cap.paused ? 'Reanudar seguimiento' : 'Pausar seguimiento', { small: true, ghost: true, icon: cap.paused ? 'play' : 'pause', onclick: async () => { await inv('time_tracking', { paused: !cap.paused }); TM.refresh(); } });
      const tools = h('div', { class: 'row', style: 'gap:8px' }, switcher, status, ui.iconBtn('gear', { title: 'Ajustes', onclick: () => settingsModal(day) }));
      const sub = h('span', null, icon('lock', 13), ' Solo lo ves tú. Teamit apunta el programa y el título de la ventana que tienes delante; nunca lo que escribes ni capturas de pantalla.');
      const head = ui.head('Mi tiempo', sub, tools);
      const missing = data.missing ? ui.notice(h('div', null, h('b', null, 'No se puede imputar desde aquí todavía. '), data.missing.reason, ' Mientras tanto, puedes exportarlo a CSV.'), 'warn', { icon: 'plug', action: TM.isAdmin() ? ui.btn('Integraciones', { small: true, onclick: () => TM.go('integraciones') }) : null }) : null;

      if (week) {
        const t = data.totals;
        const rows = data.days.map((d) => h('div', { class: 'li click', onclick: () => TM.go('tiempo', d.day) },
          h('div', { style: 'width:150px;text-transform:capitalize' }, longDay(d.day).split(',')[0] + ' ' + d.day.slice(8)),
          h('div', { class: 'grow tw-bar' }, h('span', { class: 'done', style: 'width:' + Math.min(100, (d.totals.handled_min / 600) * 100) + '%' }), h('span', { class: 'pend', style: 'width:' + Math.min(100, ((d.totals.active_min - d.totals.handled_min) / 600) * 100) + '%' })),
          h('div', { class: 'muted small', style: 'width:170px;text-align:right' }, d.totals.active_min ? fmt(d.totals.active_min) + (d.totals.pending_min ? ' · ' + fmt(d.totals.pending_min) + ' sin imputar' : ' · al día') : '—')));
        root.replaceChildren(head,
          h('div', { class: 'grid g3', style: 'margin-bottom:14px' }, ui.stat('Actividad', fmt(t.active_min)), ui.stat('Imputado', fmt(t.imputed_min)), ui.stat('Sin imputar', fmt(t.pending_min), t.pending_tasks ? t.pending_tasks + (t.pending_tasks === 1 ? ' tarea' : ' tareas') : null)),
          missing,
          ui.card({ title: 'Semana del ' + longDay(data.week), body: h('div', { class: 'list' }, rows) }));
        return undefined;
      }

      const t = data.totals;
      const props = data.proposals.filter((p) => !p.tiny);
      const tiny = data.proposals.filter((p) => p.tiny);
      const onImpute = (items) => imputeItems(items, data);
      const rowsEl = h('div', { class: 'tps' }, props.map((p) => proposalRow(p, props, data, onImpute)));
      const imputables = () => props.filter((p) => p.item && /^\d+$/.test(p.item().ticket_ref));
      const all = ui.btn('Imputar todo', { primary: true, disabled: !data.target || !props.some((p) => p.ticket_ref), onclick: async () => {
        const items = imputables().map((p) => p.item()).filter((i) => i.minutes > 0);
        if (!items.length) throw new Error('No hay nada con ticket para imputar');
        const total = items.reduce((a, i) => a + i.minutes, 0);
        const ok = await TM.confirm('Se imputarán ' + items.length + (items.length === 1 ? ' tarea' : ' tareas') + ' (' + fmt(total) + ') en ' + data.target.connector_name + ' como notas internas a tu nombre. Desde Teamit no se puede deshacer.', { title: 'Imputar todo', ok: 'Imputar' });
        if (ok) await onImpute(items);
      } });
      const exp = ui.btn('Exportar CSV', { small: !data.missing, ghost: !data.missing, primary: !!data.missing, icon: 'download', disabled: !props.length, onclick: () => exportItems(props.map((p) => p.item()).filter((i) => i.minutes > 0)) });

      const entries = data.entries || [];
      const doneEl = entries.length ? ui.card({ title: 'Revisado', icon: 'check', body: h('div', { class: 'list' }, entries.map((e) => h('div', { class: 'li' },
        ui.badge(...(STATUS[e.status] || [e.status, ''])),
        h('div', { class: 'grow' }, h('div', { class: 'ellipsis' }, (e.ticket_ref ? '#' + e.ticket_ref + ' · ' : '') + (e.ticket_title || e.description || e.client || '')), h('div', { class: 'muted small ellipsis' }, fmt(e.minutes) + (e.connector_name ? ' · ' + e.connector_name : '') + (e.error ? ' · ' + e.error : ''))),
        e.undoable ? ui.btn('Volver a pendiente', { small: true, ghost: true, onclick: async () => { await api('time/entries/' + e.id, { method: 'DELETE' }); TM.refresh(); } }) : e.status === 'applied' ? h('span', { class: 'muted small', title: 'El conector no tiene forma de borrar un tiempo imputado. Si te equivocas, corrígelo en Gestión.' }, 'No se puede deshacer') : null))) }) : null;

      const empty = !data.blocks.length ? ui.card({ body: ui.empty(day === today ? 'Aún no hay nada de hoy' : 'No hay nada de este día',
        !cap ? 'Mi tiempo se registra con Teamit de escritorio en Windows. Aquí verás lo que haya registrado.' : cap.paused ? 'El seguimiento está en pausa.' : 'Teamit irá apuntando en qué trabajas mientras usas el equipo. Vuelve en un rato.', { icon: 'clock' }) }) : null;

      const nowBox = day === today ? h('div', { class: 'card tm-now' }) : null;
      if (nowBox) Ahora.mount(nowBox, { api: ahoraApi, flush: () => inv('time_tracking', { flush: true }), onChange: () => setTimeout(() => { if (!document.querySelector('.modal-wrap')) TM.refresh(); }, 1200) });
      const noTicket = props.filter((p) => p.suggest === 'create');
      const noTicketCard = noTicket.length ? ui.card({ title: noTicket.length + (noTicket.length === 1 ? ' trabajo sin incidencia' : ' trabajos sin incidencia'), icon: 'flag', sub: 'Trabajo de un cliente sin ticket en Gestión. Puedes crearla con el tiempo ya puesto; nada se crea hasta que lo revises.',
        body: h('div', { class: 'list' }, noTicket.map((p) => h('div', { class: 'li' }, h('div', { class: 'grow' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, p.client || p.label), h('div', { class: 'muted small ellipsis' }, fmt(p.minutes) + ' · ' + p.description)),
          ui.btn('Crear', { small: true, onclick: () => incidentCard(p, data) })))) }) : null;
      root.replaceChildren(head,
        nowBox,
        h('div', { class: 'grid g4', style: 'margin-bottom:14px' },
          ui.stat('Actividad', fmt(t.active_min), longDay(day)),
          ui.stat('Imputado', fmt(t.imputed_min)),
          ui.stat('Sin imputar', fmt(t.pending_min), t.pending_tasks ? t.pending_tasks + (t.pending_tasks === 1 ? ' tarea con ticket' : ' tareas con ticket') : null, { color: t.pending_min >= 30 ? 'var(--warn)' : null }),
          ui.stat('Sin asignar', fmt(t.unknown_min), t.unknown_min ? 'Toca la línea para asignarlo' : null)),
        missing,
        empty || ui.card({ title: 'El día', icon: 'clock', body: timeline(data.blocks) }),
        props.length ? h('div', null, ui.section('Para imputar', h('div', { class: 'row', style: 'gap:8px' }, exp, all), 'Redondeado a 15 minutos. Cambia lo que quieras antes de imputar.'), rowsEl) : data.blocks.length ? ui.notice('Todo lo de este día está revisado.', 'ok', { icon: 'check' }) : null,
        noTicketCard,
        tiny.length ? h('div', { class: 'muted small', style: 'margin:6px 2px 14px' }, tiny.length + (tiny.length === 1 ? ' rato suelto' : ' ratos sueltos') + ' de menos de 5 minutos no se proponen (' + tiny.map(nameOf).slice(0, 4).join(', ') + (tiny.length > 4 ? '…' : '') + ').') : null,
        doneEl);
      ctx.poll(() => { if (!root.querySelector('input:focus') && !document.querySelector('.modal-wrap, .menu')) TM.refresh(); }, 120000);
      return undefined;
    },
  });

  /** Para Hoy: el tiempo de hoy en una tarjeta pequeña. */
  TM.timeToday = async function timeToday() {
    let d;
    try { d = await api('time/day?date=' + dayOf(Date.now())); } catch { return null; }
    const t = d.totals;
    if (!t.active_min && !t.imputed_min) return null;
    const nowLine = h('div', { class: 'tm-nowline', onclick: (e) => e.stopPropagation() });
    Ahora.mount(nowLine, { api: ahoraApi, compact: true });
    const pct = t.active_min ? Math.min(100, Math.round((t.handled_min / t.active_min) * 100)) : 0;
    return ui.card({ title: 'Tiempo de hoy', icon: 'clock', onclick: () => TM.go('tiempo'),
      right: h('div', { class: 'row', style: 'gap:6px' },
        ui.btn('Calendario', { small: true, ghost: true, icon: 'calendar', onclick: (e) => { e.stopPropagation(); TM.go('tiempo', 'calendario'); } }),
        t.pending_min >= 15 ? ui.btn('Revisar', { small: true, onclick: (e) => { e.stopPropagation(); TM.go('tiempo'); } }) : null),
      body: h('div', { class: 'col', style: 'gap:8px' },
        h('div', { class: 'row', style: 'gap:18px' },
          h('div', null, h('div', { class: 'muted small' }, 'Actividad'), h('div', { class: 'big' }, fmt(t.active_min))),
          h('div', null, h('div', { class: 'muted small' }, 'Sin imputar'), h('div', { class: 'big', style: t.pending_min >= 30 ? 'color:var(--warn)' : null }, fmt(t.pending_min)))),
        h('div', { class: 'tw-bar' }, h('span', { class: 'done', style: 'width:' + pct + '%' })),
        nowLine,
        h('div', { class: 'muted small' }, 'Solo lo ves tú.')) });
  };
})();
