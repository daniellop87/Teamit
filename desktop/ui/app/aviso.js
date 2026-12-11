// Avisos de las vigilancias: lo común a Bandeja y Tablero (y lo que abre la tarjeta flotante).
//  - TM.avisoWhy(i): la línea «por qué te aviso», entera.
//  - TM.openAviso(i | id, o): el panel «Ver por qué»: título, qué pasa y propuesta enteros, la prueba con su enlace, qué
//    vigilancia y cuándo revisó, qué hace cada opción y las acciones.
//  - TM.avisoButtons(i, o): las acciones con su nombre: «Que lo haga un agente», «Asignar a una persona», «Posponer»,
//    «Descartar».
//  - TM.avisoAssign(i | id, o): «Asignar a una persona»: sugerencias de Personas y, para la elegida, una incidencia en
//    Gestión asignada a ella (con tu «sí») o solo un recordatorio para ti. Teamit no escribe a nadie.
//  - TM.handleGo(path): #/bandeja/aviso/<id>[/asignar] se atiende en el sitio, sin cambiar de pantalla.
(function () {
  const { h, ui, api, icon } = TM;
  const KIND = { correo: 'Correo', mensaje: 'Mensaje de Teams', incidencia: 'Incidencia', reunion: 'Reunión', tarea: 'Tarea', proyecto: 'Proyecto', documento: 'Documento', otro: 'Origen' };
  const LEVEL = { N1: 'N1', N2: 'N2', N3: 'N3', junior: 'Junior', mid: 'Mid', senior: 'Senior', lead: 'Lead' };
  const openUrl = (url) => TM.inv('open_url', { url });
  const bad = (e) => TM.toast(e.message, { kind: 'bad' });
  const https = (s) => (/^https:\/\//.test(s || '') ? s : '');
  const ddmm = (iso) => { const m = /^\d{4}-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/.exec(iso || ''); return m ? m[2] + '/' + m[1] + (m[3] ? ' ' + m[3] : '') : ''; };
  // El modal de core.js se cierra con Escape (así se quita también su escucha del teclado).
  const closeModal = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

  function originLabel(key, link) {
    if (key === 'gestion') return /\/proyecto\//.test(link) ? 'Abrir el proyecto' : 'Abrir la incidencia';
    if (key === 'outlook') return 'Abrir el correo';
    if (key === 'teams') return 'Abrir en Teams';
    if (key === 'calendario') return 'Abrir la reunión';
    return 'Abrir el original';
  }
  const agentNames = (i) => [...new Set((i.tickets || []).map((t) => (TM.agent(t.assignee_id) || {}).name || t.assignee_id).filter(Boolean))];
  TM.avisoAgentLabel = (i) => {
    const n = agentNames(i);
    return !(i.tickets || []).length ? 'Marcar como atendido' : n.length === 1 ? 'Encargar a un agente: ' + n[0] : 'Que lo haga un agente';
  };
  TM.avisoWhy = (i) => (i && i.why ? h('div', { class: 'av-why', title: i.why }, icon('eye', 14), h('span', { class: 'selectable' }, i.why)) : null);

  /* ---------- acciones ---------- */
  async function getItem(id) { return api('watch/items/' + encodeURIComponent(id)); }
  // Después de decidir: los contadores y la pantalla abierta (la suya, o la que se haya apuntado en TM.avisoReload).
  const changed = (o) => { TM.emit('change'); if (o && o.onChange) o.onChange(); else if (typeof TM.avisoReload === 'function') TM.avisoReload(); };
  async function decide(i, verb, o = {}) {
    try {
      const r = await api('watch/items/' + i.id + '/' + verb, { method: 'POST', body: {} });
      const n = ((r.result || {}).ticket_ids || []).length;
      TM.closeDrawer();
      await TM.done(verb === 'dismiss' ? 'Descartado' : n ? ((r.result || {}).started ? 'Encargado: el agente ya está trabajando' : 'Tareas creadas') : 'Marcado como atendido', i.id);
    } catch (e) { bad(e); }
    changed(o);
  }
  function whenFuture(ts) {
    const d = new Date(ts), now = new Date();
    const hm = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(d) - day(now)) / 86400e3);
    if (diff === 0) return 'hoy a las ' + hm;
    if (diff === 1) return 'mañana a las ' + hm;
    return d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' + hm;
  }
  const atHour = (d, hh) => { const x = new Date(d); x.setHours(hh, 0, 0, 0); return x.getTime(); };
  async function snooze(i, until, o = {}) {
    try {
      const r = await api('watch/items/' + i.id + '/snooze', { method: 'POST', body: { until } });
      TM.closeDrawer();
      await TM.done('Pospuesto: te lo recuerdo ' + whenFuture(r.snoozed_until || until), i.id);
    } catch (e) { bad(e); }
    changed(o);
  }
  TM.avisoSnoozeMenu = (anchor, i, o = {}) => {
    const now = Date.now();
    const opts = [['En 1 hora', now + 3600e3], ['En 3 horas', now + 3 * 3600e3]];
    if (new Date().getHours() < 16) opts.push(['Esta tarde', atHour(now, 17)]);
    opts.push(['Mañana', atHour(now + 86400e3, 9)]);
    opts.push(['La semana que viene', atHour(now + 7 * 86400e3, 9)]);
    ui.menu(anchor, [{ group: 'Recuérdamelo' }, ...opts.map(([label, t]) => ({ label, icon: 'clock', hint: whenFuture(t), run: () => snooze(i, t, o) }))]);
  };

  /** Las acciones de un aviso pendiente, con su nombre. o: { compact, onChange, talk }. */
  TM.avisoButtons = (i, o = {}) => {
    const sm = !!o.compact;
    const b = i.brief || {};
    const link = https(b.link) || https((b.evidence || {}).link);
    return h('div', { class: 'row wrap av-acts' },
      ui.btn(TM.avisoAgentLabel(i), { primary: true, small: sm, icon: 'check', title: (i.tickets || []).length ? 'Crea las tareas propuestas y un agente se pone a trabajar' : 'No hay tareas propuestas: lo da por atendido', onclick: (e) => { if (e) e.stopPropagation(); return decide(i, 'accept', o); } }),
      ui.btn('Asignar a una persona', { small: sm, icon: 'person', title: 'Dárselo a alguien del equipo: incidencia en Gestión o un recordatorio para ti', onclick: (e) => { if (e) e.stopPropagation(); TM.avisoAssign(i, o); } }),
      ui.btn('Posponer', { small: sm, icon: 'clock', title: 'Que vuelva más tarde', onclick: (e) => { if (e) e.stopPropagation(); TM.avisoSnoozeMenu(e.currentTarget, i, o); } }),
      o.talk ? ui.btn('Hablarlo', { small: sm, icon: 'chat', title: 'Hablarlo con el IT Manager', onclick: (e) => { if (e) e.stopPropagation(); o.talk(i); } }) : null,
      ui.btn('Descartar', { small: sm, ghost: true, icon: 'x', title: 'Archivarlo sin hacer nada (se puede deshacer)', onclick: (e) => { if (e) e.stopPropagation(); return decide(i, 'dismiss', o); } }),
      link ? ui.btn(originLabel(b.source, link), { small: sm, ghost: true, icon: 'out', onclick: (e) => { if (e) e.stopPropagation(); openUrl(link); } }) : null);
  };

  /** «Asignado a <persona>» con el enlace a la incidencia o al recordatorio. Null si no se asignó a una persona. */
  TM.avisoHandled = (i) => {
    const r = i.result || {};
    if (i.status !== 'accepted' || r.handled !== 'person') return null;
    if (r.pending) return ui.notice('Creando la incidencia en Gestión para ' + r.person_name + '…', 'blue', { icon: 'clock' });
    const what = r.mode === 'incident' ? (r.ticket_ref ? 'incidencia #' + r.ticket_ref + ' en Gestión' : 'incidencia en Gestión') : 'recordatorio para ti';
    const action = r.mode === 'incident'
      ? (https(r.link) ? ui.btn('Abrir la incidencia', { small: true, icon: 'out', onclick: () => openUrl(r.link) }) : null)
      : r.reminder_id ? ui.btn('Ver el recordatorio', { small: true, onclick: () => { TM.closeDrawer(); TM.go('recordatorios', r.reminder_id); } }) : null;
    return ui.notice('Asignado a ' + r.person_name + ' (' + what + ')' + (i.decided_at ? ' ' + TM.ago(i.decided_at) : ''), 'ok', { icon: 'check', action });
  };

  /* ---------- «Ver por qué» ---------- */
  function helpLines(i) {
    const n = (i.tickets || []).length;
    const names = agentNames(i);
    return [
      [TM.avisoAgentLabel(i), n ? 'Crea ' + (n === 1 ? 'una tarea' : n + ' tareas') + ' en Teamit para ' + (names.join(', ') || 'los agentes') + ' y se ponen a trabajar.' : 'No hay trabajo propuesto: solo lo da por atendido.'],
      ['Asignar a una persona', 'Eliges a alguien del equipo. Teamit crea una incidencia en Gestión asignada a esa persona (te enseña el resumen y espera tu «sí») o te deja un recordatorio para hablarlo con ella. No le escribe a nadie.'],
      ['Posponer', 'Sale de pendientes y vuelve cuando elijas.'],
      ['Descartar', 'Lo archiva sin hacer nada. Se puede deshacer.'],
    ];
  }
  TM.avisoWhyPanel = (i) => {
    const b = i.brief || {};
    const ev = b.evidence || {};
    const link = https(ev.link) || https(b.link);
    const sec = (title, ...kids) => h('div', { class: 'av-sec' }, h('h3', null, title), ...kids);
    const out = [];
    // Lo que vio: el fragmento, de quién, cuándo, su número y el enlace al original.
    const meta = [ev.kind ? KIND[ev.kind] || '' : TM.ORIGINS[b.source] || '', ev.from ? 'de ' + ev.from : '', ev.at ? 'del ' + ddmm(ev.at) : '', ev.ref ? '#' + ev.ref : ''].filter(Boolean).join(' · ');
    if (ev.excerpt || meta || link) {
      out.push(sec('Lo que vio',
        h('div', { class: 'av-ev' },
          meta ? h('div', { class: 'av-ev-meta' }, meta) : null,
          ev.excerpt ? h('blockquote', { class: 'av-ev-q selectable' }, ev.excerpt) : h('div', { class: 'muted small' }, 'La revisión no guardó el fragmento. Ábrelo en su sistema para leerlo entero.'),
          link ? h('div', null, ui.btn(originLabel(b.source, link), { small: true, icon: 'out', onclick: () => openUrl(link) })) : null)));
    }
    // Qué vigilancia, cuándo revisó y qué consultó.
    const rows = [
      ['Vigilancia', i.watch_name || '—'],
      ['Revisó', i.run_at ? TM.datetime(i.run_at) : TM.datetime(i.created_at)],
      (i.run_sources || []).length ? ['Consultó', i.run_sources.join(', ')] : null,
      TM.ORIGINS[b.source] ? ['De dónde viene', TM.ORIGINS[b.source]] : null,
      b.client ? ['Cliente', b.client] : null,
      b.since ? ['Pendiente desde', ddmm(b.since)] : null,
      b.reason ? ['Motivo', b.reason] : null,
    ].filter(Boolean);
    out.push(sec('Quién avisa y cuándo', h('dl', { class: 'av-dl' }, rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', { class: 'selectable' }, v)]))));
    if (i.status === 'new') out.push(sec('Qué hace cada opción', h('dl', { class: 'av-dl av-help' }, helpLines(i).flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]))));
    return out;
  };

  /** El panel «Ver por qué». o: { top(i) → nodos extra arriba (los datos de un vistazo), talk(i), onChange() }. */
  TM.openAviso = async (x, o = {}) => {
    let i = x;
    if (typeof x === 'string') { try { i = await getItem(x); } catch (e) { bad(e); return; } }
    TM.drawer({
      title: i.title, sub: (i.watch_name ? 'Vigilancia «' + i.watch_name + '»' : 'Vigilancia') + ' · ' + TM.datetime(i.created_at),
      render: (body) => {
        const sec = (title, node) => h('div', { class: 'av-sec' }, h('h3', null, title), node);
        const parts = [];
        if (o.top) parts.push(...[].concat(o.top(i) || []));
        parts.push(h('div', { class: 'av-head' }, TM.avisoWhy(i), i.status === 'new' ? TM.avisoButtons(i, o) : null, TM.avisoHandled(i)));
        if (i.summary) parts.push(sec('Qué pasa', h('div', { class: 'selectable av-text' }, i.summary)));
        if (i.proposal) parts.push(sec('Solución que propone', ui.md(i.proposal)));
        parts.push(...TM.avisoWhyPanel(i));
        const more = [];
        if (i.research) more.push(sec('Qué ha comprobado', ui.md(i.research)));
        if ((i.tickets || []).length) {
          more.push(sec('Trabajo que encargaría a los agentes', h('div', { class: 'list' }, i.tickets.map((t) => h('div', { class: 'li' },
            ui.avatar(t.assignee_id, 'sm'),
            h('div', { class: 'grow' }, h('b', null, t.title), h('div', { class: 'muted small' }, (TM.agent(t.assignee_id) || {}).name || t.assignee_id || 'Sin asignar'),
              t.description ? h('details', { class: 'inbox-v-fold sm' }, h('summary', null, 'Ver lo que le contaría'), h('div', { class: 'selectable inbox-v-text small' }, t.description)) : null))))));
        }
        if (more.length) parts.push(h('details', { class: 'inbox-v-fold card gl-more' }, h('summary', null, icon('memory', 15), 'Qué ha comprobado y qué encargaría'), h('div', { class: 'col gl-more-body' }, more)));
        body.append(...parts);
      },
    });
  };

  /* ---------- «Asignar a una persona» ---------- */
  const initials = (n) => String(n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
  const tomorrow9 = () => { const d = new Date(Date.now() + 86400e3); d.setHours(9, 0, 0, 0); return d; };
  const toLocalInput = (ms) => new Date(ms - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  TM.avisoAssign = async (x, o = {}) => {
    const id = typeof x === 'string' ? x : x.id;
    const box = h('div', { class: 'av-assign' }, ui.loading('Mirando quién del equipo encaja…'));
    let data = null;
    const step = (...nodes) => box.replaceChildren(...nodes.filter(Boolean));
    const head = () => h('div', { class: 'av-a-head' }, h('div', { class: 'av-a-title' }, data.item.title), TM.avisoWhy(data.item));

    // 1. A quién: las sugerencias de Personas, cada una con su motivo.
    const pickStep = () => {
      const list = data.candidates || [];
      step(head(),
        h('div', { class: 'av-a-q' }, '¿A quién se lo das?'),
        list.length ? h('div', { class: 'av-a-list' }, list.map((c, n) => h('button', { class: 'av-cand', type: 'button', onclick: () => howStep(c) },
          h('span', { class: 'pp-av sm', 'aria-hidden': 'true' }, initials(c.name)),
          h('span', { class: 'av-cand-b' },
            h('span', { class: 'av-cand-n' }, h('b', null, c.name), c.level ? h('span', { class: 'muted' }, ' · ' + (LEVEL[c.level] || c.level)) : null, n === 0 && c.score > 0 ? ui.badge('Mejor encaje', 'blue') : null),
            h('span', { class: 'av-cand-r' }, [c.reason, ...(c.reasons || []).slice(1)].filter(Boolean).join(' · ')),
            (c.warnings || []).length ? h('span', { class: 'av-cand-w' }, c.warnings.join(' · ')) : null),
          h('span', { class: 'av-cand-s', title: 'Encaje: habilidades, cliente, carga y si está hoy' }, c.score + ' / 100'))))
          : ui.empty('No hay nadie en Personas', 'Añade al equipo en Personas (o tráelo de Gestión) para poder asignar avisos.', { icon: 'person', action: ui.btn('Ir a Personas', { onclick: () => { closeModal(); TM.go('personas'); } }) }),
        h('div', { class: 'muted small' }, 'Puntúa habilidades, nivel, si conoce al cliente, su carga abierta y si está hoy.'));
    };

    // 2. Cómo se lo pasas: incidencia en Gestión asignada o solo un recordatorio para ti.
    const howStep = (c) => {
      const inc = data.incident || {};
      const why = !inc.allowed ? 'Crear incidencias asignadas a otra persona lo hace un administrador.'
        : !inc.available ? (inc.missing || 'Falta el conector de Gestión con «crear_ticket».')
          : !c.can_incident ? c.name + ' no está enlazada con su técnico de Gestión: enlázala en Personas.' : '';
      const when = ui.input({ type: 'datetime-local', value: toLocalInput(tomorrow9().getTime()), min: toLocalInput(Date.now() + 120e3) });
      const err = h('div', { class: 'notice bad', hidden: true });
      step(head(),
        h('div', { class: 'av-a-q' }, '¿Cómo se lo pasas a ' + c.name + '?'),
        h('div', { class: 'av-opt' + (why ? ' off' : '') },
          h('div', { class: 'av-opt-t' }, icon('board', 16), 'Crear incidencia en Gestión asignada a ' + c.name),
          h('div', { class: 'muted small' }, 'Se rellena con el aviso (asunto, cliente y la prueba). Revisas los campos de Gestión y, antes de crearla, te enseño el resumen y espero tu «sí». Queda a tu nombre.'),
          why ? h('div', { class: 'av-opt-why' }, icon('flag', 13), why) : h('div', null, ui.btn('Preparar la incidencia', { primary: true, small: true, onclick: () => incidentStep(c) }))),
        h('div', { class: 'av-opt' },
          h('div', { class: 'av-opt-t' }, icon('bell', 16), 'Solo avisarle'),
          h('div', { class: 'muted small' }, 'Te dejo un recordatorio para hablarlo con ' + c.name + ', con la persona y el cliente. Teamit no le envía nada.'),
          h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' }, h('span', { class: 'small muted' }, 'Recuérdamelo'), when,
            ui.btn('Crear recordatorio', { small: true, onclick: async () => {
              err.hidden = true;
              const t = when.value ? new Date(when.value).getTime() : null;
              try {
                const r = await api('watch/items/' + id + '/assign', { method: 'POST', body: { person_id: c.person_id, mode: 'remind', due_at: t } });
                doneStep(c, 'Te lo recuerdo ' + (t ? whenFuture(t) : 'sin fecha') + '. Teamit no le ha escrito.', r.item);
              } catch (e) { err.textContent = e.message; err.hidden = false; }
            } }))),
        err,
        h('div', null, ui.btn('Elegir a otra persona', { ghost: true, small: true, onclick: pickStep })));
    };

    // 3. La incidencia: el formulario de Gestión (sus desplegables) y, antes de crearla, el resumen con «Sí, crear».
    const incidentStep = (c) => {
      const p = data.prefill || {};
      const confirmBox = h('div', { class: 'av-confirm', hidden: true });
      const ahoraApi = async (method, path, body) => {
        if (!(method === 'POST' && path === '/api/time/incident')) return api(path, { method, body });
        const pre = await api('watch/items/' + id + '/assign', { method: 'POST', body: { person_id: c.person_id, mode: 'incident', fields: body.fields } });
        // El «sí»: el resumen de lo que se va a crear. Hasta que se pulse, no se llama a Gestión.
        return new Promise((resolve, reject) => {
          const f = pre.summary.fields;
          const rows = [['Asunto', f.subject], ['Cliente', f.organization], ['Asignada a', pre.summary.assignee + ' (técnico ' + pre.summary.gestion_id + ')'], ['Nivel', f.group], ['Categoría', f.category_main], ['Tipo de actuación', f.action_type], ['Prioridad', f.priority], ['Área de negocio', f.business_area], ['Presencial', f.on_site]].filter(([, v]) => v);
          form.hidden = true;
          confirmBox.hidden = false;
          confirmBox.replaceChildren(
            h('div', { class: 'av-a-q' }, '¿Creo esta incidencia en Gestión?'),
            h('dl', { class: 'av-dl' }, rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', { class: 'selectable' }, v)])),
            f.description ? h('details', { class: 'inbox-v-fold sm' }, h('summary', null, 'Ver la descripción'), h('div', { class: 'selectable inbox-v-text small' }, f.description)) : null,
            h('div', { class: 'muted small' }, 'Se crea en ' + pre.summary.connector + ' (' + pre.summary.tool + ') con tu cuenta y queda a tu nombre. No se puede deshacer desde Teamit.'),
            h('div', { class: 'row wrap', style: 'gap:8px' },
              ui.btn('Sí, crear y asignar', { primary: true, onclick: async () => {
                try {
                  const r = await api('watch/items/' + id + '/assign', { method: 'POST', body: { person_id: c.person_id, mode: 'incident', fields: body.fields, confirm: true } });
                  if (r.status === 'created') data.lastItem = r.item;
                  resolve(r);
                } catch (e) { reject(e); }
              } }),
              ui.btn('Volver a los campos', { ghost: true, onclick: () => { confirmBox.hidden = true; form.hidden = false; reject(new Error('No se ha creado nada. Cambia lo que quieras y vuelve a pulsar.')); } })));
        });
      };
      const form = window.Ahora.createForm(ahoraApi, { client: p.organization, subject: p.subject, description: p.description }, {
        bare: true, onCancel: () => howStep(c),
        onDone: (text) => doneStep(c, text, data.lastItem),
      });
      step(head(), h('div', { class: 'av-a-q' }, 'Incidencia en Gestión para ' + c.name), form, confirmBox);
    };

    // 4. Hecho: el aviso queda atendido con «Asignado a <persona>» y su enlace.
    const doneStep = (c, text, item) => {
      step(h('div', { class: 'av-done' }, icon('check', 18), h('div', null, h('b', null, 'Asignado a ' + c.name), h('div', { class: 'muted' }, text))),
        item ? TM.avisoHandled(item) : null);
      changed(o);
    };

    TM.modal({ title: 'Asignar a una persona', wide: true, body: box, actions: [], cancelLabel: 'Cerrar' });
    try {
      data = await api('watch/items/' + encodeURIComponent(id) + '/assign');
      if (data.item.status !== 'new') { step(head(), ui.notice('Este aviso ya está decidido.', 'blue')); return; }
      pickStep();
    } catch (e) { step(ui.notice(e.message, 'bad', { icon: 'flag' })); }
  };

  // #/bandeja/aviso/<id>[/asignar] (los enlaces de la tarjeta flotante): se atiende en el sitio.
  TM.handleGo = (path) => {
    const m = /^#?\/?(?:bandeja|avisos)\/aviso\/([^/?#]+)(\/asignar)?\/?$/.exec(String(path || ''));
    if (!m) return false;
    const id = decodeURIComponent(m[1]);
    if (m[2]) TM.avisoAssign(id); else TM.openAviso(id);
    return true;
  };
})();
