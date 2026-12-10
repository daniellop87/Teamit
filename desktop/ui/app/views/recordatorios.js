// Recordatorios: lo que tienes que revisar o hacer, en una lista por fechas y en un calendario (mes y semana). Se apuntan
// con una frase («mañana a las 10 llamar a Vytrus por la licencia»): antes de guardarlo se enseña la fecha entendida.
// Teamit también los sugiere al leer tus incidencias, tu correo, tus chats y canales de Teams y tus vigilancias, y los
// agentes los apuntan. Llevan quién
// (una persona del equipo) y dónde (el cliente): el calendario enseña quién va a dónde. Solo los ves tú.
(() => {
  const { h, ui, api, icon } = TM;
  const DAY = 86400000;
  const pad = (n) => String(n).padStart(2, '0');
  const dayOf = (t) => { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const startOf = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
  const monday = (t) => { const d = new Date(startOf(t)); return addDays(d.getTime(), -((d.getDay() + 6) % 7)); };
  const hm = (t) => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  const REPEAT = { none: 'No se repite', daily: 'Cada día', weekdays: 'De lunes a viernes', weekly: 'Cada semana', monthly: 'Cada mes' };
  const SOURCE = { manual: 'Tú', ticket: 'Incidencias', email: 'Correo', teams: 'Teams', connector: 'Vigilancias', chat: 'Chat', agent: 'Lo apuntó un agente' };
  const SOURCE_ICON = { email: 'inbox', teams: 'teams', chat: 'chat', ticket: 'board', agent: 'spark', connector: 'eye' };
  /** La nota en una línea. De Teams, el mensaje (la última línea: «Marc · 10/12 09:00: «…»»), sin repetir el chat. */
  const noteLine = (r) => (r.source === 'teams' ? String(r.note || '').split('\n').filter(Boolean).slice(-1)[0] || '' : r.note);
  /** De dónde sale: el chip con su icono («Teams · Chat con Marc Esteve»). */
  const sourceChip = (r) => h('span', { class: 'rm-meta rm-src' + (r.source === 'teams' ? ' teams' : ''), title: r.reason || SOURCE[r.source] || '' },
    icon(SOURCE_ICON[r.source] || 'eye', 12), r.source_label || SOURCE[r.source]);
  // Filtro por persona y por cliente: se recuerda mientras la ventana esté abierta.
  const filt = (() => { try { return JSON.parse(sessionStorage.getItem('teamit.rm.filter') || '{}'); } catch { return {}; } })();
  const setFilt = (k, v) => { filt[k] = v || ''; try { sessionStorage.setItem('teamit.rm.filter', JSON.stringify(filt)); } catch { /* sin almacenamiento */ } TM.refresh(); };
  const qs = () => ['person', 'client'].filter((k) => filt[k]).map((k) => k + '=' + encodeURIComponent(filt[k])).join('&');
  const short = (name) => { const w = String(name || '').trim().split(/\s+/); return w.length > 1 ? w[0] + ' ' + w[1][0] + '.' : w[0] || ''; };
  /** Quién y dónde, en pequeño y con su icono. */
  const tags = (r, o = {}) => [
    r.person ? h('span', { class: 'rm-tag', title: 'Persona: ' + r.person }, icon('person', 11), o.short ? short(r.person) : r.person) : null,
    r.client ? h('span', { class: 'rm-tag', title: 'Cliente: ' + r.client }, icon('building', 11), r.client) : null,
  ].filter(Boolean);
  const MODE = [['suggest', 'Sugerir'], ['auto', 'Apuntar solo'], ['off', 'No']];
  const SNOOZE = [['1h', 'En 1 hora'], ['tomorrow', 'Mañana a las 9:00'], ['monday', 'El lunes a las 9:00']];

  const go = (param) => TM.go('recordatorios', param || null);

  /** Posponer: los atajos y «Elegir…». */
  function snoozeMenu(anchor, r) {
    ui.menu(anchor, [
      { group: 'Recuérdamelo' },
      ...SNOOZE.map(([preset, label]) => ({ label, icon: 'clock', run: async () => { await api('reminders/' + r.id + '/snooze', { method: 'POST', body: { preset } }); TM.toast('Pospuesto', { kind: 'ok' }); TM.refresh(); } })),
      { label: 'Elegir fecha y hora…', icon: 'calendar', run: () => editModal(r, { snoozeOnly: true }) },
    ]);
  }

  /** Crear o cambiar: título, nota, día, hora, repetición e importante. */
  function editModal(r = {}, o = {}) {
    const has = r.due_at != null;
    const title = ui.input({ value: r.title || '', placeholder: 'Qué tienes que recordar' });
    const note = ui.textarea({ value: r.note || '', rows: 3, placeholder: 'Detalles (opcional)' });
    const date = h('input', { class: 'input', type: 'date', value: has ? dayOf(r.due_at) : (o.day || '') });
    const time = h('input', { class: 'input', type: 'time', value: has && !r.all_day ? hm(r.due_at) : (o.day ? '09:00' : '') });
    const repeat = ui.select(Object.entries(REPEAT), r.repeat || 'none');
    const important = h('input', { type: 'checkbox' }); important.checked = !!r.important;
    const person = ui.input({ value: r.person || '', placeholder: 'Opcional' });
    const client = ui.input({ value: r.client || '', placeholder: 'Opcional' });
    const body = o.snoozeOnly
      ? h('div', { class: 'col', style: 'gap:10px' }, h('div', { class: 'rm-form-row' }, ui.field('Día', date), ui.field('Hora', time)))
      : h('div', { class: 'col', style: 'gap:10px' }, ui.field('Recordatorio', title), ui.field('Nota', note),
        h('div', { class: 'rm-form-row' }, ui.field('Día', date, 'Vacío: sin fecha'), ui.field('Hora', time, 'Vacía: todo el día'), ui.field('Repetir', repeat)),
        h('label', { class: 'row rm-check' }, important, h('span', null, 'Importante: si vence sin hacerlo, avisa como urgente')));
    const when = () => {
      if (!date.value) return { due_at: null, all_day: false };
      const [y, m, d] = date.value.split('-').map(Number);
      const [hh, mm] = (time.value || '09:00').split(':').map(Number);
      return { due_at: new Date(y, m - 1, d, hh, mm).getTime(), all_day: !time.value };
    };
    return TM.modal({
      title: o.snoozeOnly ? 'Posponer' : r.id ? 'Cambiar recordatorio' : 'Nuevo recordatorio',
      sub: o.snoozeOnly ? r.title : 'Solo lo ves tú.',
      body: o.snoozeOnly ? body : (body.append(h('div', { class: 'rm-form-row two' }, ui.field('Persona', person, 'Quién va o quién lo hace'), ui.field('Cliente', client, 'Dónde o para quién'))), body),
      actions: [{ label: o.snoozeOnly ? 'Posponer' : 'Guardar', primary: true, run: async () => {
        const w = when();
        if (o.snoozeOnly) {
          if (!w.due_at) throw new Error('Elige el día');
          await api('reminders/' + r.id + '/snooze', { method: 'POST', body: { until: w.due_at } });
        } else {
          const b = { title: title.value.trim(), note: note.value.trim(), ...w, repeat: repeat.value, important: important.checked, person: person.value.trim(), client: client.value.trim() };
          if (r.id && r.status === 'suggested') await api('reminders/' + r.id + '/accept', { method: 'POST', body: b });
          else if (r.id) await api('reminders/' + r.id, { method: 'PATCH', body: b });
          else await api('reminders', { method: 'POST', body: b });
        }
        TM.toast(o.snoozeOnly ? 'Pospuesto' : 'Guardado', { kind: 'ok' });
        TM.refresh();
        return true;
      } }],
    });
  }

  /** Una fila de la lista. */
  function row(r, o = {}) {
    const tone = r.overdue ? 'bad' : r.group === 'today' ? 'rem' : '';
    const check = h('button', { class: 'rm-check-btn', type: 'button', title: 'Hecho', 'aria-label': 'Marcar como hecho: ' + r.title, onclick: async (e) => {
      e.stopPropagation(); e.currentTarget.disabled = true;
      await api('reminders/' + r.id + '/done', { method: 'POST' }).catch((err) => TM.toast(err.message, { kind: 'bad' }));
      TM.toast(r.repeat !== 'none' ? 'Hecho: vuelve en la siguiente fecha' : 'Hecho', { kind: 'ok' });
      TM.refresh();
    } }, icon('check', 13, 2.4));
    const meta = [
      h('span', { class: 'rm-when ' + tone }, icon(r.due_at == null ? 'list' : 'clock', 12), r.when),
      r.repeat !== 'none' ? h('span', { class: 'rm-meta', title: REPEAT[r.repeat], 'aria-label': REPEAT[r.repeat] }, icon('repeat', 12)) : null,
      r.important ? h('span', { class: 'rm-meta imp' }, icon('flag', 12), 'Importante') : null,
      ...tags(r),
      r.source !== 'manual' ? sourceChip(r) : null,
    ];
    // «Prepárame esto»: cuando ya toca (hoy o vencido), el IT Manager prepara la incidencia, el cliente y la checklist.
    const due = r.status === 'active' && (r.overdue || r.group === 'today');
    const open = r.source_link ? (/^#\//.test(r.source_link) ? () => { location.hash = r.source_link; } : () => TM.inv('open_url', { url: r.source_link }).catch(() => window.open(r.source_link, '_blank', 'noopener'))) : null;
    return h('div', { class: 'rm-row' + (o.focus ? ' focus' : ''), dataset: { id: r.id } },
      r.status === 'done' ? h('span', { class: 'rm-check-btn done' }, icon('check', 13, 2.4)) : check,
      h('div', { class: 'rm-main', onclick: () => editModal(r) },
        h('div', { class: 'rm-title' + (r.status === 'done' ? ' done' : '') }, r.title),
        noteLine(r) ? h('div', { class: 'rm-note' }, noteLine(r)) : null,
        h('div', { class: 'rm-metas' }, meta)),
      r.status === 'done' ? null : h('div', { class: 'rm-acts' + (due ? ' due' : '') },
        due ? ui.btn('Prepárame esto', { small: true, ghost: true, icon: 'chat', title: 'El IT Manager prepara la incidencia, el cliente y lo que hay que llevar', onclick: () => prepare(r.id) }) : null,
        open ? ui.iconBtn('out', { title: 'Abrir el origen', onclick: open }) : null,
        ui.iconBtn('clock', { title: 'Posponer', onclick: (e) => snoozeMenu(e.currentTarget, r) }),
        ui.iconBtn('edit', { title: 'Cambiar', onclick: () => editModal(r) }),
        ui.iconBtn('trash', { title: 'Borrar', onclick: async () => { await api('reminders/' + r.id, { method: 'DELETE' }); TM.toast('Borrado', { kind: 'ok' }); TM.refresh(); } })));
  }

  /** Las sugerencias de Teamit: aceptar (con un clic) o descartar. */
  function suggestionsCard(list) {
    if (!list.length) return null;
    return ui.card({ class: 'rm-sugg', title: list.length === 1 ? 'Teamit te sugiere un recordatorio' : 'Teamit te sugiere ' + list.length + ' recordatorios', icon: 'bell',
      sub: 'Lo ha visto en tus incidencias, tu correo, Teams o tus vigilancias, o lo ha apuntado un agente. No avisa de nada hasta que lo aceptes.',
      right: list.length > 1 ? ui.btn('Aceptar todos', { small: true, onclick: async () => { for (const r of list) await api('reminders/' + r.id + '/accept', { method: 'POST', body: {} }); TM.toast('Aceptados', { kind: 'ok' }); TM.refresh(); } }) : null,
      body: h('div', { class: 'rm-list' }, list.map((r) => h('div', { class: 'rm-row sugg' },
        h('span', { class: 'rm-bell' }, icon('bell', 14)),
        h('div', { class: 'rm-main', onclick: () => editModal(r) },
          h('div', { class: 'rm-title' }, r.title),
          r.reason ? h('div', { class: 'rm-note' }, r.reason) : null,
          r.source === 'teams' && noteLine(r) ? h('div', { class: 'rm-note' }, noteLine(r)) : null,
          h('div', { class: 'rm-metas' }, h('span', { class: 'rm-when' }, icon('clock', 12), r.when), ...tags(r), sourceChip(r))),
        h('div', { class: 'rm-acts' },
          ui.btn('Aceptar', { small: true, primary: true, onclick: async () => { await api('reminders/' + r.id + '/accept', { method: 'POST', body: {} }); TM.toast('Apuntado', { kind: 'ok' }); TM.refresh(); } }),
          ui.btn('Descartar', { small: true, ghost: true, onclick: async () => { await api('reminders/' + r.id + '/dismiss', { method: 'POST' }); TM.refresh(); } }))))) });
  }

  /** «Prepárame esto»: abre una conversación con el IT Manager con el contexto del recordatorio (solo consulta). */
  async function prepare(id) {
    const r = await api('reminders/' + id + '/prepare', { method: 'POST', body: {} });
    location.hash = r.link;
  }

  /** Apuntar con una frase: se lee al escribir y se enseña la fecha entendida antes de guardar. */
  function quickAdd(onDay) {
    let parsed = null, seq = 0, timer = null;
    const input = h('input', { class: 'rm-quick-input', placeholder: 'Escribe un recordatorio: «mañana a las 10 llamar a Vytrus por la licencia»', 'aria-label': 'Nuevo recordatorio' });
    const preview = h('div', { class: 'rm-preview', hidden: true });
    const add = ui.btn('Añadir', { primary: true, onclick: () => save() });
    const read = async () => {
      const text = input.value.trim();
      const mine = ++seq;
      if (!text) { parsed = null; preview.hidden = true; return null; }
      const p = await api('reminders/parse', { method: 'POST', body: { text } }).catch(() => null);
      if (mine !== seq || !p) return parsed;
      parsed = { ...p, text };
      preview.hidden = false;
      preview.replaceChildren(icon(p.due_at == null ? 'list' : 'bell', 14), h('span', { class: 'rm-prev-when' + (p.due_at == null ? ' none' : '') }, p.when), h('span', { class: 'rm-prev-title' }, '· ' + p.title),
        p.method === 'model' ? h('span', { class: 'muted small' }, '(interpretado)') : null,
        h('button', { class: 'linkbtn', type: 'button', onclick: () => editModal({ title: p.title, due_at: p.due_at, all_day: p.all_day, repeat: p.repeat }) }, 'Cambiar fecha'));
      return parsed;
    };
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(read, 300); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save().catch((err) => TM.toast(err.message, { kind: 'bad' })); } if (e.key === 'Escape') { input.value = ''; read(); } });
    async function save() {
      const text = input.value.trim();
      if (!text) { input.focus(); return; }
      clearTimeout(timer);
      const p = parsed && parsed.text === text ? parsed : await read();
      if (!p) throw new Error('No se ha podido leer la frase');
      await api('reminders', { method: 'POST', body: { title: p.title, due_at: p.due_at, all_day: p.all_day, repeat: p.repeat } });
      TM.toast('Apuntado: ' + p.when, { kind: 'ok' });
      input.value = ''; parsed = null; preview.hidden = true;
      TM.refresh();
    }
    return h('div', { class: 'rm-quick' }, h('div', { class: 'ask-bar rm-ask' }, icon('bell', 18), input, add), preview);
  }

  /* ---------- calendario ---------- */

  function chip(r, week) {
    // Vencido solo si esta fecha concreta ya pasó (las siguientes repeticiones no).
    const late = r.status !== 'done' && r.occurrence_at < Date.now();
    const who = r.person || r.client;
    const tip = [r.title, r.when, r.person && 'Persona: ' + r.person, r.client && 'Cliente: ' + r.client].filter(Boolean).join(' · ');
    const cls = 'rm-cal-chip' + (late ? ' bad' : '') + (r.status === 'done' ? ' done' : '') + (r.repeated ? ' rep' : '') + (r.team_visit ? ' visit' : '');
    const t = h('span', { class: 't' }, r.all_day ? '' : hm(r.occurrence_at));
    const open = (e) => { e.stopPropagation(); editModal(r); };
    // En el mes, de un vistazo: quién va a dónde (el título completo, al pasar por encima). En la semana, el título y debajo quién y dónde.
    if (week) return h('button', { class: cls, type: 'button', title: tip, onclick: open }, h('span', { class: 'row1' }, t, h('span', { class: 'n' }, r.title)), who ? h('span', { class: 'rm-chip-tags' }, tags(r)) : null);
    // Mes: con persona, dos líneas («10:00 Marc» y debajo el cliente); sin persona, el título como siempre.
    if (r.person) return h('button', { class: cls + ' two', type: 'button', title: tip, onclick: open },
      h('span', { class: 'row1' }, t, h('span', { class: 'n' }, String(r.person).split(/\s+/)[0])),
      r.client ? h('span', { class: 'c' }, r.client) : null);
    return h('button', { class: cls, type: 'button', title: tip, onclick: open }, t, h('span', { class: 'n' }, r.title));
  }

  async function calendar(view, anchorDay) {
    const anchor = anchorDay ? new Date(anchorDay + 'T00:00:00').getTime() : startOf(Date.now());
    const today = startOf(Date.now());
    let from, to, label;
    if (view === 'semana') {
      from = monday(anchor); to = addDays(from, 7);
      const end = addDays(to, -1);
      label = new Date(from).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) + ' – ' + new Date(end).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    } else {
      const first = new Date(anchor); first.setDate(1);
      from = monday(first.getTime());
      const last = new Date(first); last.setMonth(last.getMonth() + 1, 0);
      to = addDays(monday(last.getTime()), 7);
      label = first.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
      label = label.charAt(0).toUpperCase() + label.slice(1);
    }
    const data = await api('reminders/calendar?from=' + from + '&to=' + to + (qs() ? '&' + qs() : ''));
    const byDay = new Map();
    for (const it of data.items) { const k = dayOf(it.occurrence_at); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(it); }
    const shiftTo = (n) => {
      const d = new Date(anchor);
      if (view === 'semana') d.setDate(d.getDate() + 7 * n); else d.setMonth(d.getMonth() + n, 1);
      go(view + '/' + dayOf(d.getTime()));
    };
    const nav = h('div', { class: 'row rm-cal-nav' },
      ui.iconBtn('back', { title: view === 'semana' ? 'Semana anterior' : 'Mes anterior', onclick: () => shiftTo(-1) }),
      h('b', { class: 'rm-cal-label' }, label),
      ui.iconBtn('chev', { title: view === 'semana' ? 'Semana siguiente' : 'Mes siguiente', onclick: () => shiftTo(1) }),
      ui.btn('Hoy', { small: true, ghost: true, onclick: () => go(view) }));
    const heads = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'].map((d) => h('div', { class: 'rm-cal-h' }, d));
    const cells = [];
    const month = new Date(anchor).getMonth();
    for (let t = from; t < to; t = addDays(t, 1)) {
      const k = dayOf(t);
      const list = byDay.get(k) || [];
      const max = view === 'semana' ? 12 : 3;
      const d = new Date(t);
      cells.push(h('div', { class: 'rm-cal-day' + (t === today ? ' today' : '') + (view !== 'semana' && d.getMonth() !== month ? ' out' : '') + (view === 'semana' ? ' week' : ''),
        title: 'Añadir un recordatorio el ' + d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' }),
        onclick: () => editModal({}, { day: k }) },
      h('div', { class: 'rm-cal-num' }, view === 'semana' ? d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric' }) : String(d.getDate())),
      h('div', { class: 'rm-cal-items' }, list.slice(0, max).map((r) => chip(r, view === 'semana')), list.length > max ? h('button', { class: 'rm-cal-more', type: 'button', title: 'Ver la semana', onclick: (e) => { e.stopPropagation(); go('semana/' + k); } }, '+' + (list.length - max) + ' más') : null)));
    }
    return ui.card({ class: 'rm-cal-card', body: h('div', null, nav,
      h('div', { class: 'rm-cal' + (view === 'semana' ? ' week' : '') }, heads, cells),
      h('div', { class: 'muted small rm-cal-foot' }, 'Pulsa un día para añadir un recordatorio. Pulsa uno para cambiarlo. Las visitas del equipo dicen quién va y a qué cliente.')) });
  }

  /* ---------- ajustes ---------- */

  async function settingsModal() {
    const s = await api('reminders/settings');
    const sel = {};
    const last = s.last_sources || {};
    const rowOf = (key, label, hint) => {
      sel[key] = ui.select(MODE, s.sources[key] || 'suggest');
      // Si la última búsqueda no pudo leer este origen (no conectado, sin permiso…), se dice aquí qué hacer.
      const st = last[key];
      const warn = st && st.status && st.status !== 'ok' && s.sources[key] !== 'off' && st.note
        ? h('div', { class: 'rm-set-warn' }, icon(st.status === 'budget' ? 'clock' : 'shield', 13), h('span', null, st.note),
          ['permission', 'unavailable', 'reauth'].includes(st.status) && key === 'teams' && TM.isAdmin && TM.isAdmin() ? h('button', { class: 'linkbtn', type: 'button', onclick: () => { document.querySelector('.modal-wrap .mf .btn.ghost')?.click(); location.hash = '#/credenciales'; } }, 'Ir a Credenciales') : null)
        : null;
      return h('div', { class: 'rm-set-row' }, h('div', { class: 'grow' }, h('b', null, label), h('div', { class: 'muted small' }, hint), warn), sel[key]);
    };
    const waiting = ui.input({ type: 'number', value: s.waiting_days, min: 1, max: 60 });
    const soon = ui.input({ type: 'number', value: s.soon_days, min: 0, max: 30 });
    const every = ui.select([[30, 'Cada 30 minutos'], [60, 'Cada hora'], [120, 'Cada 2 horas'], [240, 'Cada 4 horas'], [1440, 'Una vez al día']], String(s.every_min));
    const check = (on) => { const c = h('input', { type: 'checkbox' }); c.checked = !!on; return c; };
    const team = check(s.team_visits);
    const visitDays = ui.input({ type: 'number', value: s.visit_days, min: 1, max: 30 });
    const agenda = check(s.agenda);
    const agendaHour = ui.select([5, 6, 7, 8, 9, 10, 11, 12].map((x) => [x, 'Desde las ' + x + ':00']), String(s.agenda_hour));
    await TM.modal({
      title: 'Qué apunta Teamit', sub: 'Solo lee: nunca cambia nada en Gestión, en el correo ni en Teams. Solo con tus datos.',
      body: h('div', { class: 'col', style: 'gap:12px' },
        rowOf('ticket', 'Incidencias de Gestión', 'Asignadas a ti: fecha límite o de cierre cerca, «Esperando cliente» mucho tiempo, visitas y menciones.'),
        rowOf('email', 'Correo (Microsoft 365)', 'Lo que te piden con fecha y lo que prometiste en un correo.'),
        rowOf('teams', 'Teams (Microsoft 365)', 'Tus chats y los canales donde te mencionan o escribes: lo que te piden (con fecha o sin ella), lo que prometes, citas y reuniones, y las menciones sin contestar. Solo lee: nunca escribe en Teams.'),
        rowOf('connector', 'Vigilancias', 'Avisos de tus vigilancias que tienen fecha límite.'),
        rowOf('agent', 'Lo apuntan los agentes', 'Visitas, seguimientos y promesas que ven los agentes de tus tickets y tus vigilancias. Lo que le pides al IT Manager en el chat se apunta siempre.'),
        h('label', { class: 'rm-set-row rm-check' }, team, h('div', { class: 'grow' }, h('b', null, 'Visitas del equipo'), h('div', { class: 'muted small' }, 'Las visitas a clientes de todo el equipo, con quién va y adónde, en tu calendario.' + (s.team_visits_default ? ' Viene ' + (s.team_visits ? 'encendido porque organizas al equipo.' : 'apagado: enciéndelo si organizas al equipo.') : ''))),
          h('div', { class: 'rm-set-n' }, visitDays, h('span', { class: 'muted small' }, 'días'))),
        h('label', { class: 'rm-set-row rm-check' }, agenda, h('div', { class: 'grow' }, h('b', null, '«Tu día»'), h('div', { class: 'muted small' }, 'Al empezar el día, una línea en la Bandeja con lo que tienes hoy.')), agendaHour),
        h('div', { class: 'rm-form-row' }, ui.field('Días «Esperando cliente»', waiting), ui.field('Días de antelación', soon), ui.field('Buscar', every)),
        h('div', { class: 'muted small' }, (s.last_detect_at ? 'Última búsqueda ' + TM.ago(s.last_detect_at) + (s.last_error ? ': ' + s.last_error : '') + '. ' : '') + 'Busca de 7:00 a 21:00, con un tope de gasto diario.')),
      actions: [{ label: 'Guardar', primary: true, run: async () => {
        await api('reminders/settings', { method: 'PUT', body: { sources: { ticket: sel.ticket.value, email: sel.email.value, teams: sel.teams.value, connector: sel.connector.value, agent: sel.agent.value }, waiting_days: Number(waiting.value), soon_days: Number(soon.value), every_min: Number(every.value),
          team_visits: team.checked, visit_days: Number(visitDays.value), agenda: agenda.checked, agenda_hour: Number(agendaHour.value) } });
        TM.refresh();
        TM.toast('Guardado', { kind: 'ok' });
        return true;
      } }],
    });
  }

  async function detectNow() {
    const r = await api('reminders/detect', { method: 'POST' });
    const notes = Object.entries(r.sources || {}).filter(([, v]) => v.status !== 'ok').map(([, v]) => v.note).filter(Boolean);
    TM.toast(r.created ? (r.created === 1 ? 'Una cosa nueva' : r.created + ' cosas nuevas') + (r.suggested ? ' para revisar' : ' apuntadas') : 'Nada nuevo' + (notes.length ? ' · ' + notes[0] : ''), { kind: r.created ? 'ok' : '' });
    TM.refresh();
  }

  /* ---------- la pantalla ---------- */

  TM.view('recordatorios', {
    title: 'Recordatorios', icon: 'bell', group: 'Trabajo', order: 7, wide: true,
    async render(root, param, ctx) {
      const [mode, day] = String(param || '').split('/');
      // «Prepárame esto» desde la Bandeja o la mano: #/recordatorios/<id>/preparar (se quita de la dirección antes, para no repetirlo).
      if (day === 'preparar' && mode) {
        try { history.replaceState(null, '', '#/recordatorios/' + encodeURIComponent(mode)); } catch { /* sin historial */ }
        try { await prepare(mode); return undefined; } catch (err) { TM.toast(err.message, { kind: 'bad' }); }
      }
      const cal = mode === 'mes' || mode === 'semana';
      const focusId = !cal && mode && day !== 'preparar' ? mode : null;
      const data = await api('reminders?seen=1' + (qs() ? '&' + qs() : ''));
      const switcher = ui.chips([{ id: 'lista', label: 'Lista' }, { id: 'mes', label: 'Mes' }, { id: 'semana', label: 'Semana' }], cal ? mode : 'lista', (id) => go(id === 'lista' ? null : id));
      const f = data.facets || { people: [], clients: [] };
      const filters = f.people.length || f.clients.length || filt.person || filt.client ? h('div', { class: 'row rm-filters' }, icon('filter', 14),
        ui.select([['', 'Todas las personas'], ...f.people.map((x) => [x, x]), ...(filt.person && !f.people.includes(filt.person) ? [[filt.person, filt.person]] : [])], filt.person || '', { onchange: (v) => setFilt('person', v) }),
        ui.select([['', 'Todos los clientes'], ...f.clients.map((x) => [x, x]), ...(filt.client && !f.clients.includes(filt.client) ? [[filt.client, filt.client]] : [])], filt.client || '', { onchange: (v) => setFilt('client', v) }),
        filt.person || filt.client ? h('button', { class: 'linkbtn', type: 'button', onclick: () => { filt.person = ''; setFilt('client', ''); } }, 'Quitar filtro') : null) : null;
      const tools = h('div', { class: 'row', style: 'gap:8px' }, switcher,
        ui.btn('Buscar ahora', { small: true, ghost: true, icon: 'refresh', title: 'Revisar ya tus incidencias, tu correo, Teams y tus vigilancias', onclick: detectNow }),
        ui.iconBtn('gear', { title: 'Qué apunta Teamit', onclick: settingsModal }));
      const head = ui.head('Recordatorios', h('span', null, icon('lock', 13), ' Solo los ves tú. Cuando llega la hora, te avisa con una campana.'), tools);
      const c = data.counts;
      const stats = h('div', { class: 'rm-stats muted small' },
        c.overdue ? h('span', { class: 'rm-when bad' }, c.overdue + (c.overdue === 1 ? ' vencido' : ' vencidos')) : null,
        h('span', null, c.today + ' para hoy'), h('span', null, c.active + ' pendientes'),
        data.agenda && data.agenda.visits ? h('span', null, data.agenda.visits + (data.agenda.visits === 1 ? ' visita del equipo hoy' : ' visitas del equipo hoy')) : null,
        filters ? h('span', { class: 'grow' }) : null, filters);
      let main;
      if (cal) main = await calendar(mode, day);
      else {
        const groups = data.groups.filter((g) => g.items.length);
        main = groups.length
          ? h('div', { class: 'rm-groups' }, groups.map((g) => h('div', { class: 'rm-group' },
            ui.section(g.label + ' · ' + g.items.length),
            h('div', { class: 'card rm-list' }, g.items.map((r) => row(r, { focus: r.id === focusId }))))))
          : ui.card({ body: filt.person || filt.client ? ui.empty('Nada con este filtro', 'Prueba con otra persona u otro cliente.', { icon: 'filter' }) : ui.empty('Nada pendiente', 'Escribe arriba lo que no quieras olvidar. Teamit te avisará a su hora.', { icon: 'bell' }) });
      }
      const done = !cal && data.done.length ? h('details', { class: 'rm-done' }, h('summary', null, 'Hecho esta semana · ' + data.done.length), h('div', { class: 'card rm-list' }, data.done.slice(0, 30).map((r) => row(r)))) : null;
      root.replaceChildren(head, quickAdd(), stats, cal ? null : suggestionsCard(data.suggestions), main, done);
      if (focusId) { const el = root.querySelector('.rm-row.focus'); if (el) el.scrollIntoView({ block: 'center' }); }
      ctx.onChange(() => { if (!document.querySelector('.modal-wrap, .menu') && !root.querySelector('input:focus')) TM.refresh(); });
      ctx.poll(() => { if (!document.querySelector('.modal-wrap, .menu') && !root.querySelector('input:focus')) TM.refresh(); }, 60000);
      return undefined;
    },
  });

  /** Para Hoy: los recordatorios de hoy (y lo vencido), en pequeño. */
  TM.remindersToday = async function remindersToday() {
    let d;
    try { d = await api('reminders'); } catch { return null; }
    const list = [...d.groups[0].items, ...d.groups[1].items];
    if (!list.length && !d.suggestions.length) return null;
    return ui.card({ title: 'Recordatorios de hoy', icon: 'bell', onclick: () => go(), class: 'rm-today', sub: d.agenda && (d.agenda.mine || d.agenda.visits) ? d.agenda.line : null,
      right: d.suggestions.length ? ui.badge(d.suggestions.length + (d.suggestions.length === 1 ? ' sugerido' : ' sugeridos'), 'rem') : null,
      body: list.length ? h('div', { class: 'list' }, list.slice(0, 5).map((r) => h('div', { class: 'li click', onclick: (e) => { e.stopPropagation(); go(r.id); } },
        h('span', { class: 'rm-bell sm' + (r.overdue ? ' bad' : '') }, icon('bell', 12)),
        h('div', { class: 'grow ellipsis' }, r.title), r.client ? h('span', { class: 'rm-tag' }, icon('building', 11), r.client) : null,
        h('span', { class: 'small rm-when' + (r.overdue ? ' bad' : '') }, r.overdue ? 'Vencido' : r.all_day ? 'Hoy' : hm(r.due_at))))) : h('div', { class: 'muted' }, 'Nada para hoy.') });
  };
})();
