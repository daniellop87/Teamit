// Calendario de imputaciones dentro de «Mi tiempo»: lo imputado en Gestión, lo de Teamit (borradores, imputado, fallido), la
// actividad registrada sin imputar y lo que falta para el objetivo de cada día. «Ayúdame a imputar» y las preguntas cortas, al
// lado. Nada se escribe en Gestión sin un clic en «Imputar». Solo lo ve quien lo genera.
(() => {
  const { h, ui, api } = TM;
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const HOUR0 = 7, HOUR1 = 21, PX = 44; // de 7:00 a 21:00, 44 px por hora
  const pad = (n) => String(n).padStart(2, '0');
  const dayOf = (t) => { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const shift = (day, n) => { const [y, m, d] = day.split('-').map(Number); return dayOf(new Date(y, m - 1, d + n).getTime()); };
  const weekday = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d).getDay(); };
  const monday = (day) => shift(day, -((weekday(day) + 6) % 7));
  const fmt = (min) => { min = Math.round(min || 0); if (min < 60) return min + ' min'; const hh = Math.floor(min / 60), mm = min % 60; return hh + ' h' + (mm ? ' ' + mm + ' min' : ''); };
  const short = (min) => { min = Math.round(min || 0); const hh = Math.floor(min / 60), mm = min % 60; return hh ? hh + (mm ? ':' + pad(mm) : '') + ' h' : mm + ' min'; };
  const mins = (hm) => { const [a, b] = String(hm).split(':').map(Number); return a * 60 + b; };
  const hmOf = (x) => pad(Math.floor(x / 60)) + ':' + pad(x % 60);
  const dateText = (day, o) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('es-ES', o); };
  const longDay = (day) => dateText(day, { weekday: 'long', day: 'numeric', month: 'long' });
  const DAYS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  const ORIGIN = { tracked: 'desde Mi tiempo', manual: 'apuntado en el calendario', assistant: 'con «Ayúdame a imputar»', chat: 'desde el chat' };
  const STATE = { applied: ['Imputado', 'ok'], exported: ['Exportado', 'blue'], draft: ['Borrador', 'warn'], failed: ['Falló', 'bad'], running: ['Imputando…', 'warn'] };
  const closeModal = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  const ticketUrl = (tpl, ref) => (tpl && ref ? tpl.replace('{id}', encodeURIComponent(ref)) : '');
  const openUrl = (url) => TM.inv('open_url', { url });
  // Lo que se ha pasado en esta sesión (las preguntas no vuelven hasta recargar, salvo «No hace falta», que no vuelve nunca).
  const skipped = new Set();

  function downloadCsv(csv, name) {
    try { navigator.clipboard && navigator.clipboard.writeText(csv.replace(/^﻿/, '')); } catch { /* sin portapapeles */ }
    const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: name });
    document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  /* ---------- imputar (el clic es la aprobación) ---------- */
  async function impute(ids, o = {}) {
    let r;
    try {
      r = await api('time/entries/impute', { method: 'POST', body: { ids, force: !!o.force } });
    } catch (e) {
      if (e.status === 409 && e.data && e.data.missing) { TM.toast(e.data.missing.reason, { kind: 'bad' }); return null; }
      throw e;
    }
    return report(r);
  }
  async function report(r) {
    const ok = r.results.filter((x) => x.status === 'applied');
    const dup = r.results.filter((x) => x.duplicate);
    const bad = r.results.filter((x) => x.status !== 'applied' && !x.duplicate);
    if (ok.length) TM.toast((ok.length === 1 ? 'Imputado en ' : ok.length + ' imputaciones en ') + r.target.connector_name + '. ' + r.undo_note, { kind: 'ok', ms: 7000 });
    for (const f of bad) TM.toast('#' + (f.ticket_ref || '?') + ': ' + (f.error || 'no se ha podido imputar'), { kind: 'bad' });
    if (dup.length) {
      const again = await TM.confirm(dup.map((d) => d.error).join(' '), { title: 'Ya está imputado', ok: 'Imputar igualmente' });
      if (again) await impute(dup.map((d) => d.entry_id), { force: true });
    }
    TM.refresh();
    return r;
  }

  /* ---------- elegir ticket: recientes, de hoy, buscar o escribir el número ---------- */
  function ticketPicker(initial = {}) {
    const state = { ticket_ref: initial.ticket_ref || '', ticket_title: initial.ticket_title || '', client: initial.client || '' };
    const input = ui.input({ value: state.ticket_ref ? '#' + state.ticket_ref : '', placeholder: 'Número, título o cliente' });
    const chosen = h('div', { class: 'muted small ellipsis' });
    const list = h('div', { class: 'cal-tk' });
    const draw = () => { chosen.textContent = state.ticket_ref ? (state.ticket_title || 'Ticket #' + state.ticket_ref) + (state.client ? ' · ' + state.client : '') : 'Sin ticket: quedará como borrador hasta que lo elijas.'; };
    const pick = (t) => { state.ticket_ref = t.ticket_ref; state.ticket_title = t.ticket_title || ''; state.client = t.client || state.client; input.value = '#' + t.ticket_ref; draw(); list.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c.dataset.ref === t.ticket_ref)); };
    let seq = 0;
    const search = async () => {
      const q = input.value.trim();
      const n = ++seq;
      let r;
      try { r = await api('time/tickets?q=' + encodeURIComponent(q)); } catch { return; }
      if (n !== seq) return;
      list.replaceChildren(...r.tickets.slice(0, 8).map((t) => h('button', { type: 'button', class: 'chip' + (t.ticket_ref === state.ticket_ref ? ' on' : ''), 'data-ref': t.ticket_ref, title: (t.ticket_title || '') + (t.client ? ' · ' + t.client : '') + (t.why ? ' (' + t.why + ')' : ''), onclick: () => pick(t) },
        '#' + t.ticket_ref + (t.ticket_title ? ' · ' + t.ticket_title.slice(0, 28) : t.client ? ' · ' + t.client : ''))));
    };
    let timer = null;
    input.addEventListener('input', () => {
      const v = input.value.trim().replace(/^#/, '');
      if (/^\d{3,10}$/.test(v)) { state.ticket_ref = v; if (v !== initial.ticket_ref) state.ticket_title = ''; } else if (!v) state.ticket_ref = '';
      draw(); clearTimeout(timer); timer = setTimeout(search, 200);
    });
    draw(); search();
    return { el: h('div', { class: 'col', style: 'gap:6px' }, input, chosen, list), state };
  }

  /* ---------- apuntar (franja vacía o arrastrada) ---------- */
  async function quickAdd(o, data) {
    const day = ui.input({ type: 'date', value: o.day });
    const start = ui.input({ type: 'time', value: o.start_hm || '', step: 900 });
    const end = ui.input({ type: 'time', value: o.end_hm || '', step: 900 });
    const minutes = ui.input({ type: 'number', value: String(o.minutes || (o.start_hm && o.end_hm ? mins(o.end_hm) - mins(o.start_hm) : 30)), min: 1, max: 960, step: 15 });
    const sync = () => { if (start.value && end.value && mins(end.value) > mins(start.value)) minutes.value = String(mins(end.value) - mins(start.value)); };
    start.addEventListener('change', sync); end.addEventListener('change', sync);
    const tk = ticketPicker(o);
    const note = ui.textarea({ value: o.description || '', rows: 3, placeholder: 'Qué hiciste (nota interna en el ticket)' });
    const suggest = ui.btn('Sugerir nota', { small: true, ghost: true, icon: 'spark', title: 'A partir de lo que tenías abierto en esa franja y de lo que hayas escrito', onclick: async () => {
      const r = await api('time/note', { method: 'POST', body: { day: day.value, start_hm: start.value, end_hm: end.value, words: note.value } });
      note.value = r.note;
    } });
    const create = data.can_create ? ui.btn('Crear incidencia', { small: true, ghost: true, icon: 'flag', onclick: () => { closeModal(); createIncident({ day: day.value, minutes: Number(minutes.value) || 30, client: tk.state.client, description: note.value, block_ids: o.block_ids }); } }) : null;
    const item = () => ({ day: day.value, start_hm: start.value, end_hm: end.value, minutes: Number(minutes.value) || 0, ticket_ref: tk.state.ticket_ref, ticket_title: tk.state.ticket_title, client: tk.state.client, description: note.value.trim(), block_ids: o.block_ids });
    const r = await TM.modal({
      title: o.title || 'Apuntar tiempo', sub: o.sub || null, wide: true,
      body: h('div', { class: 'form' },
        h('div', { class: 'grid cal-when' }, ui.field('Día', day), ui.field('De', start), ui.field('A', end), ui.field('Minutos', minutes)),
        ui.field('Ticket', tk.el),
        ui.field('Nota', note),
        h('div', { class: 'row', style: 'gap:8px' }, suggest, create, h('span', { class: 'grow' }))),
      actions: [
        { label: 'Guardar borrador', run: async () => { await api('time/entries', { method: 'POST', body: { ...item(), impute: false } }); return 'draft'; } },
        { label: data.target ? 'Imputar' : 'Imputar (falta la herramienta)', primary: true, run: async () => {
          const it = item();
          if (!/^\d+$/.test(it.ticket_ref)) throw new Error('Elige el ticket o guárdalo como borrador');
          if (!data.target) throw new Error(data.missing ? data.missing.reason : 'Falta la herramienta para imputar');
          try {
            const res = await api('time/entries', { method: 'POST', body: { ...it, impute: true } });
            return { res };
          } catch (e) { if (e.status === 409 && e.data && e.data.missing) throw new Error(e.data.missing.reason); throw e; }
        } },
      ],
    });
    if (r === 'draft') { TM.toast('Guardado como borrador. No se ha imputado nada.', { kind: 'ok' }); TM.refresh(); }
    else if (r && r.res) await report(r.res);
  }

  function createIncident(sg) {
    const box = h('div');
    const ahoraApi = (method, path, body) => api(path, { method, body });
    return TM.modal({ title: 'Crear incidencia en Gestión', wide: true, body: () => {
      box.append(Ahora.createForm(ahoraApi, { client: sg.client, subject: (sg.description || '').slice(0, 160), description: sg.description || '', minutes: sg.minutes, day: sg.day, block_ids: sg.block_ids },
        { onDone: (t) => { closeModal(); TM.toast(t, { kind: 'ok', ms: 7000 }); TM.refresh(); }, onCancel: closeModal, bare: true }));
      return box;
    }, actions: [], cancel: false });
  }

  /* ---------- ver una imputación ---------- */
  async function details(it, data) {
    const editable = it.kind === 'draft' || it.kind === 'failed';
    if (editable) return editDraft(it, data);
    const url = ticketUrl(data.ticket_url, it.ticket_ref);
    const rows = [
      ['Día', longDay(it.day) + (it.start_hm ? ', de ' + it.start_hm + ' a ' + (it.end_hm || '—') : ' (sin hora)')],
      ['Ticket', it.ticket_ref ? '#' + it.ticket_ref + (it.ticket_title ? ' · ' + it.ticket_title : '') : '—'],
      ['Cliente', it.client || '—'],
      ['Tiempo', fmt(it.minutes) + (it.remote === true ? ' · en remoto' : it.remote === false ? ' · presencial' : '')],
      ['Nota', it.note || '—'],
      ['De dónde sale', it.kind === 'gestion' ? (it.via_teamit ? 'Gestión (imputado desde Teamit)' : 'Gestión') : 'Teamit, ' + (ORIGIN[it.origin] || 'imputado') + (it.connector_name ? ' · ' + it.connector_name : '')],
    ];
    await TM.modal({
      title: it.ticket_ref ? '#' + it.ticket_ref + ' · ' + fmt(it.minutes) : fmt(it.minutes), sub: it.ticket_title || null,
      body: h('div', { class: 'col', style: 'gap:10px' },
        h('div', { class: 'cal-kv' }, rows.map(([k, v]) => [h('div', { class: 'muted small' }, k), h('div', { class: 'cal-v' }, v)]).flat()),
        ui.notice('Gestión no tiene ninguna herramienta para cambiar ni borrar un tiempo imputado. Si hay que corregirlo, hazlo en la web de Gestión.', '', { icon: 'eye' })),
      actions: [...(url ? [{ label: 'Abrir en Gestión', run: () => { openUrl(url); return true; } }] : []), { label: 'Cerrar', primary: true, run: () => true }], cancel: false,
    });
  }

  async function editDraft(it, data) {
    const day = ui.input({ type: 'date', value: it.day });
    const start = ui.input({ type: 'time', value: it.start_hm || '', step: 900 });
    const end = ui.input({ type: 'time', value: it.end_hm || '', step: 900 });
    const minutes = ui.input({ type: 'number', value: String(it.minutes), min: 1, max: 960, step: 15 });
    const sync = () => { if (start.value && end.value && mins(end.value) > mins(start.value)) minutes.value = String(mins(end.value) - mins(start.value)); };
    start.addEventListener('change', sync); end.addEventListener('change', sync);
    const tk = ticketPicker(it);
    const note = ui.textarea({ value: it.note || it.description || '', rows: 3 });
    const patch = () => ({ day: day.value, start_hm: start.value, end_hm: end.value, minutes: Number(minutes.value) || 0, ticket_ref: tk.state.ticket_ref, ticket_title: tk.state.ticket_title, client: tk.state.client, description: note.value.trim() });
    const r = await TM.modal({
      title: it.kind === 'failed' ? 'No se pudo imputar' : 'Borrador', sub: (ORIGIN[it.origin] ? 'Preparado ' + ORIGIN[it.origin] + '. ' : '') + 'Todavía no está en Gestión.', wide: true,
      body: h('div', { class: 'form' },
        it.error ? ui.notice(it.error, 'bad', { icon: 'flag' }) : null,
        h('div', { class: 'grid cal-when' }, ui.field('Día', day), ui.field('De', start), ui.field('A', end), ui.field('Minutos', minutes)),
        ui.field('Ticket', tk.el), ui.field('Nota', note)),
      actions: [
        { label: 'Borrar', danger: true, run: async () => { await api('time/entries/' + it.entry_id, { method: 'DELETE' }); return 'deleted'; } },
        { label: 'Guardar', run: async () => { await api('time/entries/' + it.entry_id, { method: 'PATCH', body: patch() }); return 'saved'; } },
        { label: it.kind === 'failed' ? 'Reintentar' : 'Imputar', primary: true, run: async () => {
          const p = patch();
          if (!/^\d+$/.test(p.ticket_ref)) throw new Error('Elige el ticket');
          await api('time/entries/' + it.entry_id, { method: 'PATCH', body: p });
          return 'impute';
        } },
      ],
    });
    if (r === 'deleted') { TM.toast('Borrador borrado', { kind: 'ok' }); TM.refresh(); }
    else if (r === 'saved') { TM.toast('Guardado', { kind: 'ok' }); TM.refresh(); }
    else if (r === 'impute') await impute([it.entry_id]);
  }

  /* ---------- la semana ---------- */
  function lanes(items) {
    // Los que se solapan van en columnas, una al lado de otra.
    const timed = items.filter((i) => i.start_hm).map((i) => ({ i, s: mins(i.start_hm), e: i.end_hm ? mins(i.end_hm) : mins(i.start_hm) + i.minutes })).sort((a, b) => a.s - b.s || b.e - a.e);
    const groups = [];
    for (const t of timed) {
      const g = groups.at(-1);
      if (g && t.s < g.end) { g.list.push(t); g.end = Math.max(g.end, t.e); } else groups.push({ list: [t], end: t.e });
    }
    for (const g of groups) {
      const cols = [];
      for (const t of g.list) { let c = cols.findIndex((end) => end <= t.s); if (c < 0) { c = cols.length; cols.push(0); } cols[c] = t.e; t.col = c; }
      for (const t of g.list) t.cols = cols.length;
    }
    return timed;
  }
  const top = (m) => Math.max(0, ((Math.max(HOUR0 * 60, Math.min(HOUR1 * 60, m)) - HOUR0 * 60) / 60) * PX);
  const label = (i) => (i.ticket_ref ? '#' + i.ticket_ref : i.client || 'Sin ticket');

  function itemEl(i, data, extra = {}) {
    const cls = 'cal-it ' + i.kind + (i.via_teamit ? ' via' : '');
    const tip = label(i) + (i.ticket_title ? ' · ' + i.ticket_title : '') + (i.client && i.ticket_ref ? ' · ' + i.client : '') + '\n' + fmt(i.minutes) + (i.start_hm ? ' · ' + i.start_hm + '–' + (i.end_hm || '') : '') + (i.note ? '\n' + i.note : '')
      + '\n' + (i.kind === 'gestion' ? (i.via_teamit ? 'En Gestión (desde Teamit)' : 'En Gestión') : (STATE[i.status] || [i.status])[0]);
    return h('div', { class: cls, style: extra.style || null, title: tip, onclick: (e) => { e.stopPropagation(); details(i, data); } },
      h('div', { class: 'cal-it-h' }, h('b', null, label(i)), h('span', null, short(i.minutes))),
      extra.tall !== false ? h('div', { class: 'cal-it-t ellipsis' }, i.ticket_title || i.client || i.note || '') : null,
      i.kind === 'draft' ? h('div', { class: 'cal-it-tag' }, 'Borrador') : i.kind === 'failed' ? h('div', { class: 'cal-it-tag' }, 'Falló') : null);
  }

  function weekGrid(data, days) {
    const today = data.today;
    const cols = 'grid-template-columns: 48px repeat(' + days.length + ', minmax(0, 1fr))';
    const head = h('div', { class: 'cal-row cal-head', style: cols }, h('div'), days.map((d) => {
      const pct = d.target_min ? Math.min(100, (d.imputed_min / d.target_min) * 100) : 0;
      return h('div', { class: 'cal-dh' + (d.today ? ' today' : '') + (d.future ? ' future' : ''), onclick: () => TM.go('tiempo', d.day), title: 'Ver la actividad del ' + longDay(d.day) },
        h('b', { class: 'cal-dn' }, DAYS[d.weekday] + ' ' + Number(d.day.slice(8))),
        h('div', { class: 'muted small cal-gap' }, short(d.imputed_min) + (d.target_min ? ' de ' + short(d.target_min) : ' imputado')),
        h('div', { class: 'cal-prog' }, h('span', { style: 'width:' + pct + '%' }), d.draft_min && d.target_min ? h('span', { class: 'dr', style: 'width:' + Math.min(100 - pct, (d.draft_min / d.target_min) * 100) + '%' }) : null),
        h('div', { class: 'small cal-gap' + (d.gap_min ? ' warn' : '') }, d.gap_min ? 'Faltan ' + fmt(d.gap_min) : d.target_min && !d.future && d.imputed_min >= d.target_min ? 'Completo' : d.future ? '' : d.target_min ? '' : 'Sin objetivo'));
    }));
    // «Sin hora»: lo que no tiene franja (lo de Gestión casi siempre).
    const untimed = days.map((d) => d.items.filter((i) => !i.start_hm));
    const strip = untimed.some((x) => x.length) ? h('div', { class: 'cal-row cal-strip', style: cols }, h('div', { class: 'cal-gut muted small' }, 'Sin hora'),
      days.map((d, k) => h('div', { class: 'cal-sc' }, untimed[k].map((i) => itemEl(i, data, { tall: false }))))) : null;
    // El cuerpo: horas y columnas.
    const hours = [];
    for (let x = HOUR0; x <= HOUR1; x++) hours.push(x);
    const gut = h('div', { class: 'cal-gut' }, hours.slice(0, -1).map((x) => h('div', { class: 'cal-hr', style: 'height:' + PX + 'px' }, pad(x) + ':00')));
    const bodyCols = days.map((d) => {
      const col = h('div', { class: 'cal-col' + (d.today ? ' today' : '') + (d.future ? ' future' : ''), style: 'height:' + (HOUR1 - HOUR0) * PX + 'px' });
      for (let x = 1; x < HOUR1 - HOUR0; x++) col.append(h('div', { class: 'cal-line', style: 'top:' + x * PX + 'px' }));
      // Actividad registrada sin imputar: una capa tenue. Al tocarla, se apunta con esa franja.
      for (const s of d.tracked) {
        const [a, b] = [mins(s.start_hm), mins(s.end_hm)];
        if (b <= HOUR0 * 60 || a >= HOUR1 * 60) continue;
        col.append(h('div', { class: 'cal-tr', style: 'top:' + top(a) + 'px;height:' + Math.max(4, top(b) - top(a)) + 'px', title: 'Actividad sin imputar ' + s.start_hm + '–' + s.end_hm + ' (' + fmt(s.minutes) + ')\n' + (s.ticket_ref ? '#' + s.ticket_ref + ' · ' : s.client ? s.client + ' · ' : '') + s.apps.join(', ') + '\nToca para apuntarlo',
          onclick: (e) => { e.stopPropagation(); quickAdd({ day: d.day, start_hm: s.start_hm, end_hm: s.end_hm, minutes: Math.max(15, Math.round(s.minutes / 15) * 15), ticket_ref: s.ticket_ref, ticket_title: s.ticket_title, client: s.client, description: s.description, block_ids: s.block_ids, title: 'Apuntar esta actividad', sub: s.apps.join(', ') }, data); } },
          b - a >= 30 ? h('span', null, s.ticket_ref ? '#' + s.ticket_ref : s.client || s.apps[0] || '') : null));
      }
      for (const t of lanes(d.items)) {
        const w = 100 / t.cols;
        col.append(itemEl(t.i, data, { style: 'top:' + top(t.s) + 'px;height:' + Math.max(18, top(t.e) - top(t.s) - 2) + 'px;left:calc(' + t.col * w + '% + 2px);width:calc(' + w + '% - 4px)', tall: t.e - t.s >= 40 }));
      }
      // Ahora: una línea.
      if (d.today) { const n = new Date(); const m = n.getHours() * 60 + n.getMinutes(); if (m > HOUR0 * 60 && m < HOUR1 * 60) col.append(h('div', { class: 'cal-now', style: 'top:' + top(m) + 'px' })); }
      // Arrastrar en una franja vacía (o tocarla) para apuntar.
      col.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || e.target !== col && !e.target.classList.contains('cal-line')) return;
        e.preventDefault();
        const rect = col.getBoundingClientRect();
        const at = (y) => Math.round(((HOUR0 * 60 + ((y - rect.top) / PX) * 60)) / 15) * 15;
        const a0 = Math.max(HOUR0 * 60, Math.min(HOUR1 * 60 - 15, at(e.clientY)));
        const ghost = h('div', { class: 'cal-ghost' });
        col.append(ghost);
        let a = a0, b = a0 + 30;
        const draw = () => { ghost.style.top = top(a) + 'px'; ghost.style.height = (top(b) - top(a)) + 'px'; ghost.textContent = hmOf(a) + '–' + hmOf(b); };
        draw();
        const move = (ev) => { const m = Math.max(HOUR0 * 60, Math.min(HOUR1 * 60, at(ev.clientY))); if (m > a0) { a = a0; b = Math.max(a0 + 15, m); } else { a = Math.min(m, a0); b = a0 + 15; } draw(); };
        const up = () => {
          document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
          ghost.remove();
          quickAdd({ day: d.day, start_hm: hmOf(a), end_hm: hmOf(b) }, data);
        };
        document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
      });
      return col;
    });
    const body = h('div', { class: 'cal-row cal-body', style: cols }, gut, bodyCols);
    return h('div', { class: 'cal-week' }, head, strip, h('div', { class: 'cal-scroll' }, body));
  }

  /* ---------- el mes ---------- */
  function monthGrid(data, month, weekend) {
    const shown = weekend ? [1, 2, 3, 4, 5, 6, 0] : [1, 2, 3, 4, 5];
    const cols = 'grid-template-columns: repeat(' + shown.length + ', minmax(0, 1fr))';
    const cells = data.days.filter((d) => shown.includes(d.weekday)).map((d) => {
      const other = d.day.slice(0, 7) !== month;
      const tone = d.future || !d.target_min ? '' : d.gap_min ? (d.imputed_min ? 'part' : 'none') : 'full';
      return h('div', { class: 'cal-mc ' + tone + (other ? ' other' : '') + (d.today ? ' today' : ''), onclick: () => TM.go('tiempo', 'calendario/' + d.day), title: longDay(d.day) + (d.gap_text ? '\n' + d.gap_text : '') },
        h('div', { class: 'row' }, h('b', null, String(Number(d.day.slice(8)))), h('span', { class: 'grow' }), d.draft_min ? h('span', { class: 'cal-dot', title: fmt(d.draft_min) + ' en borrador' }) : null),
        h('div', { class: 'cal-mt' }, d.imputed_min ? short(d.imputed_min) : d.future ? '' : '—'),
        h('div', { class: 'muted small' }, d.target_min && !d.future ? (d.gap_min ? 'faltan ' + short(d.gap_min) : 'de ' + short(d.target_min)) : ''));
    });
    return h('div', { class: 'cal-month' }, h('div', { class: 'cal-mhd', style: cols }, shown.map((w) => h('div', { class: 'muted small' }, DAYS[w]))), h('div', { class: 'cal-mg', style: cols }, cells));
  }

  /* ---------- resumen ---------- */
  function summary(data) {
    const t = data.totals;
    const bar = (list, key, name) => {
      const max = Math.max(1, ...list.map((x) => x.minutes));
      return h('div', { class: 'col', style: 'gap:6px' }, list.length ? list.slice(0, 8).map((x) => h('div', { class: 'cal-sum' },
        h('div', { class: 'ellipsis', title: name(x) }, name(x)), h('div', { class: 'cal-sb' }, h('span', { style: 'width:' + (x.minutes / max) * 100 + '%' })), h('div', { class: 'muted small', style: 'text-align:right' }, short(x.minutes)))) : [h('div', { class: 'muted small' }, 'Nada imputado todavía.')]);
    };
    return h('div', { class: 'grid g2', style: 'margin-top:14px' },
      ui.card({ title: 'Por cliente', icon: 'users', body: bar(data.summary.by_client, 'client', (x) => x.client) }),
      ui.card({ title: 'Por ticket', icon: 'board', sub: 'Total imputado: ' + fmt(t.imputed_min), body: bar(data.summary.by_ticket, 'ticket', (x) => (x.ticket_ref ? '#' + x.ticket_ref + ' ' : '') + (x.ticket_title || x.client || '')) }));
  }

  /* ---------- «Ayúdame a imputar» y las preguntas ---------- */
  function assistant(data) {
    const box = h('div', { class: 'col cal-side', style: 'gap:12px' });
    const text = ui.textarea({ rows: 3, placeholder: 'Ej.: ayer de 9 a 11 con Contoso migrando correo, y 30 min en el 18615' });
    const out = h('div', { class: 'col', style: 'gap:8px' });
    const go = ui.btn('Preparar', { primary: true, small: true, icon: 'spark', onclick: async () => {
      const v = text.value.trim();
      if (!v) throw new Error('Escribe lo que hiciste');
      const r = await api('time/assist', { method: 'POST', body: { text: v } });
      if (!r.drafts.length) { out.replaceChildren(ui.notice(r.message, 'warn')); return; }
      text.value = '';
      // Lo que se rellenó con lo habitual de ese cliente («Lo que sé de ti»): se dice, para que se revise.
      const habit = (r.items || []).find((it) => it.learned);
      const why = habit ? ' He puesto lo que sueles con ' + (habit.client || 'ese cliente') + ': ' + [habit.learned.minutes ? fmt(habit.minutes) : '', habit.learned.description ? '«' + habit.description + '»' : ''].filter(Boolean).join(', ') + '.' : '';
      TM.toast((r.drafts.length === 1 ? 'Preparado un borrador. Revísalo e impútalo.' : 'Preparados ' + r.drafts.length + ' borradores. Revísalos e impútalos.') + why, { kind: 'ok', ms: why ? 9000 : undefined });
      TM.refresh();
    } });
    text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go.click(); } });
    box.append(ui.card({ title: 'Ayúdame a imputar', icon: 'spark', sub: 'Dímelo con tus palabras. Lo preparo como borrador; no se imputa nada hasta que pulses «Imputar».',
      body: h('div', { class: 'col', style: 'gap:8px' }, text, h('div', { class: 'row' }, h('span', { class: 'muted small grow' }, 'Ctrl+Intro'), go), out) }));

    // Borradores del rango: revisar uno a uno o todos.
    const drafts = data.days.flatMap((d) => d.items.filter((i) => i.kind === 'draft' || i.kind === 'failed'));
    if (drafts.length) {
      const ready = drafts.filter((i) => /^\d+$/.test(i.ticket_ref));
      box.append(ui.card({ title: 'Por imputar', icon: 'clock', sub: drafts.length + (drafts.length === 1 ? ' borrador' : ' borradores') + ' · ' + fmt(drafts.reduce((a, i) => a + i.minutes, 0)),
        right: ready.length > 1 ? ui.btn('Imputar todas', { small: true, primary: true, disabled: !data.target, onclick: async () => {
          const ok = await TM.confirm('Se imputarán ' + ready.length + ' (' + fmt(ready.reduce((a, i) => a + i.minutes, 0)) + ') en ' + data.target.connector_name + ' como notas internas a tu nombre. Desde Teamit no se puede deshacer.' + (ready.length < drafts.length ? ' Los que no tienen ticket se quedan como borrador.' : ''), { title: 'Imputar todas', ok: 'Imputar' });
          if (ok) await impute(ready.map((i) => i.entry_id));
        } }) : null,
        body: h('div', { class: 'col', style: 'gap:6px' }, drafts.map((i) => h('div', { class: 'cal-dr' + (i.kind === 'failed' ? ' bad' : '') },
          h('div', { class: 'grow', style: 'min-width:0' },
            h('div', { class: 'ellipsis' }, h('b', null, label(i)), ' · ' + fmt(i.minutes) + ' · ' + dateText(i.day, { weekday: 'short', day: 'numeric' }) + (i.start_hm ? ' ' + i.start_hm : '')),
            h('div', { class: 'muted small ellipsis', title: i.error || i.note }, i.error || i.note || i.ticket_title || 'Sin nota')),
          h('div', { class: 'row', style: 'gap:4px;flex:none' },
            ui.iconBtn('edit', { title: 'Revisar', onclick: () => editDraft(i, data) }),
            ui.btn(i.kind === 'failed' ? 'Reintentar' : 'Imputar', { small: true, primary: /^\d+$/.test(i.ticket_ref), disabled: !data.target || !/^\d+$/.test(i.ticket_ref), title: !/^\d+$/.test(i.ticket_ref) ? 'Falta el ticket: pulsa el lápiz' : '', onclick: () => impute([i.entry_id]) }))))) }));
    }

    // Una pregunta corta cada vez.
    const qBox = h('div');
    box.append(qBox);
    const ask = async () => {
      let r;
      try { r = await api('time/questions?skip=' + encodeURIComponent([...skipped].join(','))); } catch { return; }
      const q = r.question;
      if (!q) { qBox.replaceChildren(); return; }
      const next = () => { skipped.add(q.key); ask(); };
      const answer = async (body) => { await api('time/questions', { method: 'POST', body: { key: q.key, block_ids: q.block_ids, ...body } }); TM.refresh(); };
      const other = ui.input({ placeholder: 'Otro ticket: número' });
      const acts = q.kind === 'blocks'
        ? h('div', { class: 'col', style: 'gap:8px' },
          q.options.length ? h('div', { class: 'cal-tk' }, q.options.map((o) => h('button', { type: 'button', class: 'chip', title: (o.ticket_title || '') + (o.client ? ' · ' + o.client : ''), onclick: () => answer({ action: 'ticket', ticket_ref: o.ticket_ref, ticket_title: o.ticket_title, client: o.client }) }, o.label))) : null,
          h('div', { class: 'row', style: 'gap:6px' }, other, ui.btn('Usar', { small: true, onclick: async () => { const v = other.value.trim().replace(/^#/, ''); if (!/^\d{1,10}$/.test(v)) throw new Error('Escribe el número del ticket'); await answer({ action: 'ticket', ticket_ref: v }); } })),
          h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
            ui.btn('No imputar', { small: true, ghost: true, onclick: () => answer({ action: 'skip' }) }),
            ui.btn('Era personal', { small: true, ghost: true, onclick: () => answer({ action: 'personal' }) }),
            data.can_create ? ui.btn('Crear incidencia', { small: true, ghost: true, icon: 'flag', onclick: () => createIncident({ day: q.day, minutes: Math.max(15, Math.round(q.minutes / 15) * 15), client: q.client, description: q.note, block_ids: q.block_ids }) }) : null,
            h('span', { class: 'grow' }), ui.btn('Luego', { small: true, ghost: true, onclick: next })))
        : h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
          ui.btn('Contártelo', { small: true, primary: true, onclick: () => { text.value = (q.day === data.today ? 'hoy ' : longDay(q.day).split(',')[0] + ' '); text.focus(); } }),
          ui.btn('No hace falta', { small: true, ghost: true, onclick: async () => { await api('time/questions', { method: 'POST', body: { key: q.key, action: 'skip' } }); ask(); TM.refresh(); } }),
          h('span', { class: 'grow' }), ui.btn('Luego', { small: true, ghost: true, onclick: next }));
      qBox.replaceChildren(ui.card({ title: 'Una pregunta', icon: 'chat', sub: r.remaining ? 'Y ' + r.remaining + (r.remaining === 1 ? ' más' : ' más') + ' después' : null, body: h('div', { class: 'col', style: 'gap:10px' }, h('div', { class: 'cal-q' }, q.text), q.note && q.kind === 'blocks' ? h('div', { class: 'muted small' }, q.note) : null, acts) }));
    };
    ask();
    return box;
  }

  /* ---------- «Mis imputaciones» ---------- */
  async function listView(root, head, param) {
    const today = dayOf(Date.now());
    const f = { from: shift(monday(today), -7), to: today, client: '', ticket: '', source: '', status: '' };
    const from = ui.input({ type: 'date', value: f.from });
    const to = ui.input({ type: 'date', value: f.to });
    const client = ui.input({ placeholder: 'Cliente' });
    const ticket = ui.input({ placeholder: 'Ticket' });
    const source = ui.select([['', 'Gestión y Teamit'], ['gestion', 'Solo Gestión'], ['teamit', 'Solo Teamit']], '');
    const status = ui.select([['', 'Cualquier estado'], ['imputed', 'Imputado'], ['draft', 'Borrador'], ['failed', 'Falló']], '');
    const table = h('div');
    const qs = () => '?from=' + from.value + '&to=' + to.value + '&client=' + encodeURIComponent(client.value.trim()) + '&ticket=' + encodeURIComponent(ticket.value.trim()) + '&source=' + source.value + '&status=' + status.value;
    let data = null;
    const load = async () => {
      try { data = await api('time/entries' + qs()); } catch (e) { table.replaceChildren(ui.notice(e.message, 'bad')); return; }
      const rows = data.entries;
      const total = rows.reduce((a, r) => a + r.minutes, 0);
      table.replaceChildren(
        rows.length ? h('div', { class: 'cal-list' }, ui.table([
          { label: 'Fecha', width: '108px', render: (r) => h('span', { style: 'text-transform:capitalize' }, dateText(r.day, { weekday: 'short', day: 'numeric', month: 'short' })) },
          { label: 'Horario', width: '96px', render: (r) => h('span', { class: 'mono small' }, r.start_hm ? r.start_hm + '–' + (r.end_hm || '') : 'sin hora') },
          { label: 'Ticket', render: (r) => h('div', { style: 'min-width:0' }, h('div', { class: 'ellipsis' }, r.ticket_ref ? '#' + r.ticket_ref + (r.ticket_title ? ' · ' + r.ticket_title : '') : 'Sin ticket'), h('div', { class: 'muted small ellipsis', title: r.note }, r.note || '')) },
          { label: 'Cliente', width: '150px', render: (r) => h('span', { class: 'ellipsis', style: 'display:block' }, r.client || '—') },
          { label: 'Tiempo', width: '82px', render: (r) => fmt(r.minutes) },
          { label: 'Origen', width: '120px', render: (r) => h('span', { class: 'muted small' }, r.source === 'gestion' ? (r.via_teamit ? 'Gestión (Teamit)' : 'Gestión') : 'Teamit') },
          { label: 'Estado', width: '100px', render: (r) => ui.badge(...(STATE[r.status] || [r.status, ''])) },
          { label: '', width: '150px', render: (r) => {
            const it = { ...r, kind: r.source === 'gestion' ? 'gestion' : r.status === 'draft' ? 'draft' : r.status === 'failed' ? 'failed' : 'teamit' };
            if (it.kind === 'draft' || it.kind === 'failed') return h('div', { class: 'row', style: 'gap:4px;justify-content:flex-end' },
              ui.iconBtn('edit', { title: 'Cambiar', onclick: () => editDraft(it, data) }),
              ui.iconBtn('trash', { title: 'Borrar', onclick: async () => { await api('time/entries/' + r.entry_id, { method: 'DELETE' }); load(); } }),
              ui.btn(it.kind === 'failed' ? 'Reintentar' : 'Imputar', { small: true, disabled: !data.target || !/^\d+$/.test(r.ticket_ref), onclick: async () => { await impute([r.entry_id]); load(); } }));
            const url = ticketUrl(data.ticket_url, r.ticket_ref);
            return h('div', { class: 'row', style: 'justify-content:flex-end' }, url ? ui.btn('Gestión', { small: true, ghost: true, icon: 'out', onclick: () => openUrl(url) }) : null);
          } },
        ], rows)) : ui.empty('No hay nada con esos filtros', data.sync.synced_at ? null : 'Todavía no se ha leído nada de Gestión: abre el calendario o pulsa «Actualizar desde Gestión».', { icon: 'clock' }),
        h('div', { class: 'row muted small', style: 'margin-top:10px' }, h('span', { class: 'grow' }, rows.length + (rows.length === 1 ? ' imputación' : ' imputaciones') + ' · ' + fmt(total)), syncText(data.sync)));
    };
    for (const c of [from, to, source, status]) c.addEventListener('change', load);
    let t = null;
    for (const c of [client, ticket]) c.addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 300); });
    const csv = ui.btn('Exportar CSV', { small: true, ghost: true, icon: 'download', onclick: async () => { const r = await api('time/entries' + qs() + '&format=csv'); downloadCsv(r.csv, 'imputaciones-' + from.value + '-' + to.value + '.csv'); TM.toast('CSV descargado y copiado', { kind: 'ok' }); } });
    root.replaceChildren(head,
      ui.card({ body: h('div', { class: 'cal-filters' }, ui.field('Desde', from), ui.field('Hasta', to), ui.field('Cliente', client), ui.field('Ticket', ticket), ui.field('Origen', source), ui.field('Estado', status), h('div', { class: 'cal-fb' }, csv)) }),
      table);
    await load();
  }

  function syncText(s) {
    if (!s.available) return h('span', { title: s.reason }, 'Sin lectura de Gestión');
    if (s.running) return h('span', null, 'Leyendo Gestión…');
    if (!s.synced_at) return h('span', null, 'Sin leer de Gestión todavía');
    const age = s.age_min < 1 ? 'ahora mismo' : 'hace ' + fmt(s.age_min);
    return h('span', { title: (s.technician ? 'Como ' + s.technician + '. ' : '') + s.tickets + ' tickets leídos' + (s.error ? '. ' + s.error : '') }, 'Datos de Gestión de ' + age + (s.failed ? ' (' + s.failed + ' tickets sin leer)' : ''));
  }

  /* ---------- la pantalla ---------- */
  async function calendarView(root, head, param, ctx, opts) {
    const today = dayOf(Date.now());
    const parts = (param || '').split('/');
    const month = parts[0] === 'mes';
    const focus = DAY_RE.test(parts[1] || '') ? parts[1] : today;
    let from, to;
    if (month) {
      const [y, m] = focus.split('-').map(Number);
      from = monday(dayOf(new Date(y, m - 1, 1).getTime()));
      to = shift(monday(dayOf(new Date(y, m, 0).getTime())), 6);
    } else { from = monday(focus); to = shift(from, 6); }
    const data = await api('time/calendar?from=' + from + '&to=' + to);
    data.can_create = !!(data.target && /gesti/i.test(data.target.connector_name || ''));
    const weekend = !!data.settings.weekend;
    const shown = month ? data.days : data.days.filter((d) => weekend || (d.weekday >= 1 && d.weekday <= 5) || d.items.length);
    const step = (n) => {
      if (month) { const [y, m] = focus.split('-').map(Number); return TM.go('tiempo', 'mes/' + dayOf(new Date(y, m - 1 + n, 1).getTime())); }
      return TM.go('tiempo', 'calendario/' + shift(focus, 7 * n));
    };
    const title = month ? (() => { const s = dateText(focus, { month: 'long', year: 'numeric' }); return s.charAt(0).toUpperCase() + s.slice(1); })() : 'Del ' + Number(from.slice(8)) + ' al ' + dateText(to, { day: 'numeric', month: 'long' });
    const t = data.totals;
    const refresh = ui.btn('Actualizar desde Gestión', { small: true, ghost: true, icon: 'refresh', disabled: !data.sync.available || data.sync.running, title: data.sync.available ? 'Lee de Gestión lo que has imputado en estas fechas' : data.sync.reason, onclick: async () => {
      const r = await api('time/gestion/sync', { method: 'POST', body: { from, to } });
      if (r.status === 'ok') TM.toast('Leído de Gestión: ' + r.entries + (r.entries === 1 ? ' imputación' : ' imputaciones') + ' en ' + r.tickets + ' tickets', { kind: 'ok' });
      else if (r.status === 'partial') TM.toast('Leído de Gestión, pero ' + r.error, { kind: 'warn', ms: 7000 });
      else if (r.status === 'running') TM.toast('Ya se está leyendo', {});
      else TM.toast(r.error || r.reason || 'No se ha podido leer Gestión', { kind: 'bad' });
      TM.refresh();
    } });
    const bar = h('div', { class: 'cal-bar' },
      h('div', { class: 'row', style: 'gap:6px' },
        ui.iconBtn('back', { title: month ? 'Mes anterior' : 'Semana anterior', onclick: () => step(-1) }),
        ui.btn('Hoy', { small: true, ghost: true, onclick: () => TM.go('tiempo', month ? 'mes' : 'calendario') }),
        ui.iconBtn('chev', { title: month ? 'Mes siguiente' : 'Semana siguiente', onclick: () => step(1) }),
        h('h2', { class: 'cal-title' }, title)),
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
        ui.chips([{ id: 'semana', label: 'Semana' }, { id: 'mes', label: 'Mes' }], month ? 'mes' : 'semana', (id) => TM.go('tiempo', (id === 'mes' ? 'mes/' : 'calendario/') + focus)),
        h('label', { class: 'check small' }, (() => { const c = h('input', { type: 'checkbox' }); c.checked = weekend; c.onchange = async () => { await api('time/settings', { method: 'PUT', body: { weekend: c.checked } }); TM.refresh(); }; return c; })(), 'Fin de semana'),
        h('span', { class: 'muted small' }, syncText(data.sync)), refresh,
        ui.btn('CSV', { small: true, ghost: true, icon: 'download', title: 'Exportar lo de estas fechas', onclick: async () => { const r = await api('time/entries?from=' + from + '&to=' + to + '&format=csv'); downloadCsv(r.csv, 'imputaciones-' + from + '.csv'); TM.toast('CSV descargado y copiado', { kind: 'ok' }); } }),
        ui.iconBtn('gear', { title: 'Objetivos y nombre en Gestión', onclick: () => targetsModal(data) })));
    const pastTarget = t.target_min;
    const stats = h('div', { class: 'grid g4', style: 'margin-bottom:14px' },
      ui.stat('Imputado', fmt(t.imputed_min), pastTarget ? 'de ' + fmt(pastTarget) + ' hasta hoy' : null),
      ui.stat('Te falta', fmt(t.gap_min), (shown.filter((d) => d.gap_min).map((d) => DAYS[d.weekday]).join(', ') || 'Nada') , { color: t.gap_min >= 60 ? 'var(--warn)' : null }),
      ui.stat('Borradores', fmt(t.draft_min), t.draft_min ? 'Sin imputar todavía' : null),
      ui.stat('Actividad sin imputar', fmt(t.pending_min), t.pending_min ? 'Toca la capa tenue para apuntarla' : null));
    const gaps = !month ? shown.filter((d) => d.gap_text && !d.today) : [];
    const gapNote = gaps.length ? ui.notice(gaps.map((d) => d.gap_text).join(' · '), 'warn', { icon: 'clock' }) : null;
    const errNote = data.sync.error && !data.sync.running ? ui.notice('Gestión: ' + data.sync.error, data.sync.synced_at ? '' : 'warn', { icon: 'plug' }) : null;
    const missing = data.missing ? ui.notice(h('div', null, h('b', null, 'No se puede imputar desde aquí todavía. '), data.missing.reason), 'warn', { icon: 'plug' }) : null;
    const legend = h('div', { class: 'cal-legend muted small' }, h('span', { class: 'sw gestion' }), 'En Gestión', h('span', { class: 'sw teamit' }), 'Imputado desde Teamit', h('span', { class: 'sw draft' }), 'Borrador', h('span', { class: 'sw tr' }), 'Actividad sin imputar', h('span', { class: 'grow' }), month ? 'Toca un día para verlo' : 'Arrastra en una franja vacía para apuntar');
    const main = h('div', { class: 'cal-main' }, month ? monthGrid(data, focus.slice(0, 7), weekend) : weekGrid(data, shown), legend, summary(data));
    root.replaceChildren(head, bar, stats, missing, errNote, gapNote, h('div', { class: 'cal-layout' }, main, assistant(data)));
    // Si se está leyendo Gestión, se mira otra vez en unos segundos.
    if (data.sync.running) setTimeout(() => { if (!document.querySelector('.modal-wrap, .menu') && location.hash.includes(month ? 'mes' : 'calendario')) TM.refresh(); }, 6000);
    ctx.poll(() => { if (!root.querySelector('input:focus, textarea:focus') && !document.querySelector('.modal-wrap, .menu')) TM.refresh(); }, 300000);
    // Al abrir, el día de hoy a la vista.
    const sc = root.querySelector('.cal-scroll');
    if (sc) { const first = Math.min(8 * 60, ...shown.flatMap((d) => [...d.items.filter((i) => i.start_hm).map((i) => mins(i.start_hm)), ...d.tracked.map((s) => mins(s.start_hm))])); sc.scrollTop = Math.max(0, Math.floor(first / 60 - HOUR0) * PX); }
  }

  async function targetsModal(data) {
    const s = await api('time/settings');
    const names = [[1, 'Lunes'], [2, 'Martes'], [3, 'Miércoles'], [4, 'Jueves'], [5, 'Viernes'], [6, 'Sábado'], [0, 'Domingo']];
    const inputs = names.map(([k, n]) => [k, n, ui.input({ type: 'number', value: String((s.targets[k] || 0) / 60), min: 0, max: 16, step: 0.5 })]);
    const name = ui.input({ value: s.gestion_name || '', placeholder: data.sync.technician || 'Como aparece en Gestión' });
    const r = await TM.modal({
      title: 'Objetivos del calendario', sub: 'Solo para ti: sirven para ver lo que te falta cada día.', wide: true,
      body: h('div', { class: 'form' },
        h('div', { class: 'grid cal-tg' }, inputs.map(([, n, c]) => ui.field(n, h('div', { class: 'row', style: 'gap:6px' }, c, h('span', { class: 'muted small' }, 'h'))))),
        ui.field('Tu nombre en Gestión', name, 'Con él se reconoce lo que has imputado tú en cada ticket. Si lo dejas vacío, se pregunta a Gestión (quien_soy).')),
      actions: [{ label: 'Guardar', primary: true, run: () => api('time/settings', { method: 'PUT', body: { targets: Object.fromEntries(inputs.map(([k, , c]) => [k, Math.round((Number(c.value) || 0) * 60)])), gestion_name: name.value.trim() } }) }],
    });
    if (r) { TM.toast('Guardado', { kind: 'ok' }); TM.refresh(); }
  }

  /** La usa «Mi tiempo» para las pestañas Calendario y Mis imputaciones. */
  TM.timeCalendar = function timeCalendar(root, head, param, ctx) {
    if ((param || '').startsWith('imputaciones')) return listView(root, head, param);
    return calendarView(root, head, param, ctx);
  };
})();
