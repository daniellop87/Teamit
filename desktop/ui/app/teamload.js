// Carga del equipo en Gestión: una pieza que usan Personas y Hoy (y la que quiera). Solo enseña lo que el servidor ya leyó
// (GET /api/team/load); el servidor relee Gestión en segundo plano, solo leyendo.
//
//   TM.teamLoad.get({ open, force })   los datos, con copia en memoria (se vuelven a pedir si tienen más de 2 min).
//                                      open: al abrir una pantalla (el servidor relee si lo último tiene más de 5 min).
//   TM.teamLoad.refresh(onDone)        «Actualizar»: pide una pasada y avisa cuando acaba.
//   TM.teamLoad.follow(onDone)         si hay una pasada en marcha, avisa cuando acaba.
//   TM.teamLoad.counters(row, onPick)  contadores con icono: Incidencias, Proyectos, Tareas, Velas.
//   TM.teamLoad.level(row, { prefix })  la etiqueta del nivel (neutra: Baja, Media, Alta, Saturada; o «Carga alta»).
//   TM.teamLoad.stamp(data, onDone)    «Actualizado hace X min» y el botón para releer.
//   TM.teamLoad.detail(box, id, kind, { onTab, stamp })  el detalle de una persona: sus listas, con enlace a Gestión.
//   TM.teamLoad.open(id, kind)         ese detalle en un panel lateral.
//   TM.teamLoad.widget({ compact })    el bloque «Equipo ahora» de Hoy (se refresca solo cada 3 min mientras se ve);
//                                      compact: en una línea (box.setCompact(bool) lo cambia).
(function () {
  const { h, ui, api, icon } = TM;
  TM.ICONS.folder = '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2.2h8.8A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>';
  TM.ICONS.task = '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12.2 2.4 2.4 4.8-5"/>';
  // Vela: un mástil, la vela y el casco (en Gestión, los horizontes).
  TM.ICONS.sail = '<path d="M12 3v14"/><path d="M12 4.5 19 15h-7"/><path d="M12 7 6.5 15H12"/><path d="M3.5 18h17l-2 2.5h-13z"/>';

  const KINDS = [
    { id: 'tickets', label: 'Incidencias', one: 'incidencia', many: 'incidencias', icon: 'ticket' },
    { id: 'projects', label: 'Proyectos', one: 'proyecto', many: 'proyectos', icon: 'folder' },
    { id: 'tasks', label: 'Tareas', one: 'tarea de proyecto', many: 'tareas de proyecto', icon: 'task' },
    { id: 'horizons', label: 'Velas', one: 'vela', many: 'velas', icon: 'sail' },
  ];
  const LEVEL_ORDER = { saturada: 4, alta: 3, media: 2, baja: 1 };
  const PRIO = { urgente: 'Urgente', alta: 'Alta', media: 'Media', baja: 'Baja' };
  const FRESH_MS = 120000;
  const POLL_MS = 180000;
  const OPEN_EVERY_MS = 300000;
  let cache = null, cacheAt = 0, inflight = null, lastOpen = 0;
  const openUrl = (url) => { if (/^https:\/\//.test(url || '')) TM.inv('open_url', { url }); };
  const bad = (e) => TM.toast(e.message, { kind: 'bad' });

  async function get(o = {}) {
    if (!o.force && cache && Date.now() - cacheAt < FRESH_MS) return cache;
    if (inflight) return inflight;
    const open = o.open && Date.now() - lastOpen > OPEN_EVERY_MS;
    if (open) lastOpen = Date.now();
    inflight = api('team/load' + (open ? '?open=1' : '')).then((d) => { cache = d; cacheAt = Date.now(); return d; }).finally(() => { inflight = null; });
    return inflight;
  }

  /** Mientras el servidor está leyendo Gestión, se mira cada 3 s (como mucho 2 min) y se avisa al acabar. */
  async function follow(onDone, n = 0) {
    const d = await get({ force: true }).catch(() => null);
    if (d && d.refreshing && n < 40) { setTimeout(() => follow(onDone, n + 1), 3000); return; }
    if (d && onDone) onDone(d);
  }

  async function refresh(onDone) {
    try {
      const r = await api('team/load/refresh', { method: 'POST' });
      if (!r.started && !r.running && r.note) TM.toast(r.note);
    } catch (e) { bad(e); return; }
    follow(onDone);
  }

  const plural = (n, k) => n + ' ' + (n === 1 ? k.one : k.many);

  function counters(row, onPick) {
    const c = (row && row.counts) || {};
    return h('div', { class: 'tl-counts' }, KINDS.map((k) => {
      const n = c[k.id] || 0;
      const extra = k.id === 'tickets' && c.urgent ? ', ' + c.urgent + (c.urgent === 1 ? ' urgente' : ' urgentes') : '';
      return h('button', { class: 'tl-count' + (n ? '' : ' zero'), type: 'button', title: k.label + ': ' + plural(n, k) + extra + '. Ver la lista', 'aria-label': k.label + ': ' + n + extra,
        onclick: (e) => { e.stopPropagation(); if (onPick) onPick(k.id); } },
      icon(k.icon, 14), h('b', null, String(n)), k.id === 'tickets' && c.urgent ? h('span', { class: 'tl-urg', title: c.urgent + (c.urgent === 1 ? ' urgente' : ' urgentes') }, '·' + c.urgent) : null);
    }));
  }

  /** El nivel (neutro). o.prefix: «Carga alta» donde, solo, «Alta» se podría confundir (tarjetas, ficha). */
  const level = (row, o = {}) => (row && row.level ? h('span', { class: 'tl-level', title: row.why || '' }, o.prefix ? 'Carga ' + row.level_label.toLowerCase() : row.level_label) : null);

  function stamp(d, onDone) {
    const t = !d ? '' : d.refreshing ? 'Leyendo Gestión…' : d.refreshed_at ? 'Actualizado ' + TM.ago(d.refreshed_at) : d.status === 'unavailable' ? 'Sin Gestión' : 'Sin leer todavía';
    const busy = d && d.refreshing;
    return h('span', { class: 'tl-stamp' }, busy ? h('span', { class: 'spinner', style: 'width:11px;height:11px' }) : null,
      h('span', { title: d && d.refreshed_at ? new Date(d.refreshed_at).toLocaleString('es-ES') : '' }, t),
      d && d.available !== false ? ui.iconBtn('refresh', { title: 'Volver a leer Gestión ahora', size: 14, onclick: () => refresh(onDone) }) : null);
  }

  /** Una nota corta si algo faltó o falló (con el texto completo en el título). */
  function noteOf(d) {
    if (!d) return null;
    if (d.status === 'unavailable' || d.available === false) return ui.notice((d.missing && d.missing.reason) || d.note || 'Hace falta el conector de Gestión BandIT.', 'warn', { icon: 'plug' });
    if (d.status === 'error') return h('div', { class: 'tl-note', title: d.note }, icon('flag', 13), 'La última lectura falló; se enseña lo anterior.');
    if (d.status === 'budget') return h('div', { class: 'tl-note', title: d.note }, icon('clock', 13), 'Tope diario de lecturas de Gestión alcanzado: se enseña lo último leído.');
    if (d.status === 'partial' && d.note) return h('div', { class: 'tl-note', title: d.note }, icon('clock', 13), 'Lectura parcial: ' + d.note.split(' · ')[0]);
    return null;
  }

  /* ---------- el detalle de una persona ---------- */

  const ref = (t) => h('span', { class: 'tl-ref' }, '#' + t);
  const linkBtn = (url, what) => (/^https:\/\//.test(url || '') ? ui.iconBtn('out', { title: 'Abrir ' + what + ' en Gestión', size: 14, onclick: (e) => { e.stopPropagation(); openUrl(url); } }) : null);
  const meta = (...xs) => h('div', { class: 'tl-meta ellipsis' }, xs.filter(Boolean).join(' · '));
  const line = (url, ...kids) => h('div', { class: 'tl-li' + (/^https:\/\//.test(url || '') ? ' click' : ''), onclick: /^https:\/\//.test(url || '') ? () => openUrl(url) : null }, ...kids);

  const RENDER = {
    tickets: (t) => line(t.link, ref(t.ref), h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, t.title || 'Sin asunto'), meta(t.client, t.status)),
      t.priority ? h('span', { class: 'tl-prio' + (t.priority === 'urgente' ? ' u' : '') }, PRIO[t.priority]) : null, linkBtn(t.link, 'la incidencia')),
    projects: (p) => line(p.link, ref(p.id), h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, p.name || 'Proyecto'),
      meta(p.client, p.role === 'responsable' ? 'Responsable' : 'Miembro', p.progress ? 'Progreso ' + p.progress : '', p.tasks_open ? p.tasks_open + (p.tasks_open === 1 ? ' tarea suya' : ' tareas suyas') : '')), linkBtn(p.link, 'el proyecto')),
    tasks: (t) => line(t.link, ref(t.id), h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, t.title || 'Tarea'), meta(t.project, t.client, t.status)),
      t.due ? h('span', { class: 'tl-due' + (t.due < Date.now() ? ' late' : ''), title: t.due < Date.now() ? 'Vencida' : 'Fecha de fin' }, TM.date(t.due)) : null, linkBtn(t.link, 'la tarea')),
    horizons: (v) => line(v.link, ref(v.id), h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, v.name || 'Vela'), meta(v.client, v.stage, v.role === 'responsable' ? 'Responsable' : 'Participa')), linkBtn(v.link, 'la vela')),
  };
  const EMPTY = { tickets: 'No tiene incidencias abiertas.', projects: 'No está en ningún proyecto activo.', tasks: 'No tiene tareas de proyecto abiertas.', horizons: 'No lleva ninguna vela abierta.' };

  /** Pinta en `box` la carga de una persona, con la pestaña `kind` abierta. */
  async function detail(box, personId, kind = 'tickets', o = {}) {
    box.replaceChildren(ui.loading('Cargando su carga…'));
    let d;
    try { d = await api('team/load/' + encodeURIComponent(personId)); } catch (e) { box.replaceChildren(ui.notice(e.message, 'bad')); return; }
    if (!d.linked) {
      box.replaceChildren(ui.empty('Sin vincular a Gestión', TM.isAdmin() ? 'Edita su ficha y pon su técnico de Gestión, o usa «Traer de Gestión» en Personas.' : 'Un administrador puede enlazarla con su técnico de Gestión.', { icon: 'plug' }));
      return;
    }
    let tab = KINDS.some((k) => k.id === kind) ? kind : 'tickets';
    const list = h('div', { class: 'tl-list' });
    const paint = () => { const items = d[tab] || []; list.replaceChildren(...(items.length ? items.map(RENDER[tab]) : [h('div', { class: 'muted small', style: 'padding:8px 2px' }, EMPTY[tab])])); };
    const tabs = ui.tabs(KINDS.map((k) => ({ id: k.id, label: k.label, count: (d[k.id] || []).length })), tab, (id) => { tab = id; paint(); if (o.onTab) o.onTab(id); });
    paint();
    box.replaceChildren(h('div', { class: 'tl-detail' },
      h('div', { class: 'tl-why' }, level(d), h('span', { class: 'muted small' }, d.why ? d.why.replace(/^[^:]+:\s*/, '') : ''),
        o.stamp === false ? null : h('span', { class: 'muted small', style: 'margin-left:auto' }, d.refreshed_at ? 'Leído ' + TM.ago(d.refreshed_at) : '')),
      tabs, list));
  }

  function open(personId, kind) {
    const row = cache && (cache.people || []).find((p) => p.person_id === personId);
    TM.drawer({ title: row ? row.name : 'Carga', sub: 'Lo que tiene abierto en Gestión', width: 'min(600px, 94vw)',
      actions: [ui.btn('Ver ficha', { small: true, ghost: true, icon: 'person', onclick: () => { TM.closeDrawer(true); TM.go('personas', personId); } })],
      render: (body) => { detail(body, personId, kind); } });
  }

  /* ---------- «Equipo ahora» (Hoy) ---------- */

  function kpi(label, value, sub, ic, o = {}) {
    return h('div', { class: 'pn-kpi' + (o.onclick ? ' tl-kpi-click' : ''), onclick: o.onclick, title: o.title || null },
      h('div', { class: 'pn-kpi-l' }, icon(ic, 13), label), h('div', { class: 'pn-kpi-v' }, value), h('div', { class: 'pn-kpi-d' }, sub || ''));
  }

  function paintWidget(box, d) {
    const t = (d && d.totals) || {};
    const known = d && (d.refreshed_at || (d.sources && d.sources.tickets));
    const linked = (d && d.people ? d.people : []).filter((p) => p.linked);
    const unlinked = (d && d.people ? d.people : []).filter((p) => !p.linked).length;
    const n = (v) => (v == null ? '—' : String(v));
    // Mientras no se sepa la prioridad de todas (se lee poco a poco), las urgentes son «al menos».
    const prioPartial = t.urgent != null && t.priority_known != null && t.priority_known < t.tickets_open;
    const ticketSub = [t.urgent != null ? (prioPartial ? '≥' : '') + t.urgent + (t.urgent === 1 ? ' urgente' : ' urgentes') : null, t.unassigned != null ? t.unassigned + ' sin asignar' : null, t.new_today != null ? t.new_today + (t.new_today === 1 ? ' nueva hoy' : ' nuevas hoy') : null].filter(Boolean).join(' · ');
    const sat = linked.filter((p) => p.level === 'saturada' || p.level === 'alta');
    const kpis = h('div', { class: 'tl-kpis' },
      kpi('Incidencias abiertas', known ? n(t.tickets_open) : '—', known ? ticketSub : '', 'ticket', { title: !known ? null : t.urgent == null ? 'Gestión no ha dado la prioridad de las incidencias todavía'
        : prioPartial ? 'Prioridad leída en ' + t.priority_known + ' de ' + t.tickets_open + ' incidencias; el resto se lee en las próximas pasadas' : null }),
      kpi('Proyectos activos', known ? n(t.projects_active) : '—', known && t.tasks_open ? t.tasks_open + (t.tasks_open === 1 ? ' tarea abierta' : ' tareas abiertas') : '', 'folder'),
      kpi('Velas abiertas', known ? n(t.horizons_open) : '—', '', 'sail'),
      kpi('Con carga alta', known && linked.length ? String(sat.length) : '—', linked.length ? 'de ' + linked.length + (linked.length === 1 ? ' persona' : ' personas') : '', 'team', { onclick: () => TM.go('personas') }));

    const MAX = 8;
    const rank = h('div', { class: 'tl-rank' },
      h('div', { class: 'tl-rank-h' }, h('span', null, 'Carga por persona'), linked.length > MAX ? ui.btn('Ver las ' + linked.length, { small: true, ghost: true, onclick: () => TM.go('personas') }) : null),
      linked.length ? h('div', { class: 'tl-rank-l' }, linked.slice(0, MAX).map((p) => h('button', { class: 'tl-row', type: 'button', title: p.why, onclick: () => open(p.person_id, 'tickets') },
        h('span', { class: 'tl-name ellipsis' }, p.name), level(p),
        h('span', { class: 'tl-mini' }, KINDS.map((k) => h('span', { class: 'tl-mini-i' + (p.counts[k.id] ? '' : ' zero'), title: k.label }, icon(k.icon, 12), String(p.counts[k.id] || 0)))))))
        : h('div', { class: 'muted small', style: 'padding:6px 0' }, d && d.people && d.people.length ? 'Nadie del equipo está enlazado con su técnico de Gestión.' : 'Todavía no hay nadie en Personas.'),
      unlinked ? h('div', { class: 'muted small tl-unl' }, unlinked + (unlinked === 1 ? ' persona sin vincular a Gestión' : ' personas sin vincular a Gestión')) : null);

    box.replaceChildren(
      h('div', { class: 'pn-top' }, h('span', { class: 'pn-top-t' }, icon('team', 14), 'Equipo ahora'), h('span', { class: 'muted small' }, 'en Gestión'), h('span', { class: 'grow' }), stamp(d, () => paintWidget(box, cache))),
      noteOf(d),
      h('div', { class: 'tl-wgrid' }, kpis, rank));
  }

  /**
   * «Equipo ahora» en una línea: cuando «Lo importante ahora» (arriba de Hoy) ya enseña la carga del equipo, aquí no se
   * repite; queda lo esencial y «Ver detalle» para desplegarlo.
   */
  function paintCompact(box, d, expand) {
    const t = (d && d.totals) || {};
    const linked = (d && d.people ? d.people : []).filter((p) => p.linked);
    const sat = linked.filter((p) => p.level === 'saturada' || p.level === 'alta').length;
    const parts = d && (d.refreshed_at || (d.sources && d.sources.tickets)) ? [t.tickets_open != null ? t.tickets_open + ' incidencias abiertas' : '', t.unassigned ? t.unassigned + ' sin asignar' : '', linked.length ? sat + ' de ' + linked.length + ' con carga alta' : ''].filter(Boolean) : ['Sin leer todavía'];
    box.replaceChildren(h('div', { class: 'tl-compact' },
      h('span', { class: 'pn-top-t' }, icon('team', 14), 'Equipo ahora'),
      h('span', { class: 'tl-cline', title: 'Ya se ve arriba, en «Lo importante ahora»' }, parts.join(' · ')),
      stamp(d, () => paintCompact(box, cache, expand)),
      ui.btn('Ver detalle', { small: true, ghost: true, icon: 'down', onclick: expand })));
  }

  /** El bloque «Equipo ahora»: se pinta con lo que haya y se refresca solo mientras está en pantalla. o.compact: en una línea. */
  function widget(o = {}) {
    let compact = !!o.compact;
    const box = h('div', { class: 'pn-box tl-widget', role: 'region', 'aria-label': 'Equipo ahora' }, ui.loading('Mirando la carga del equipo…'));
    const draw = (d) => { box.classList.toggle('tl-is-compact', compact); if (compact) paintCompact(box, d, () => { compact = false; draw(cache); }); else paintWidget(box, d); };
    box.setCompact = (on) => { if (compact === !!on) return; compact = !!on; if (cache) draw(cache); };
    if (cache) draw(cache);
    const load = (o) => get(o).then((d) => { if (box.isConnected || !box.parentNode) draw(d); if (d.refreshing) follow((x) => draw(x)); }).catch((e) => { if (!cache) box.replaceChildren(ui.notice(e.message, 'warn')); });
    // Solo al abrir Hoy (no cuando Hoy se vuelve a dibujar cada minuto con el bloque ya en pantalla): si no, cada
    // pantalla abierta forzaría una lectura de Gestión cada 5 min además de las del servidor.
    load({ open: !document.querySelector('.tl-widget') });
    const timer = setInterval(() => {
      if (!box.isConnected) { clearInterval(timer); return; }
      if (document.hidden) return;
      load({ force: true });
    }, POLL_MS);
    return box;
  }

  TM.teamLoad = { get, refresh, follow, counters, level, stamp, note: noteOf, detail, open, widget, KINDS, LEVEL_ORDER };
})();
