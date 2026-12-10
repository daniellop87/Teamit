// Bandeja: todo lo que espera a la persona en un solo sitio (preguntas, reuniones, decisiones, avisos y trabajo que revisar),
// el detalle de cada aviso de las vigilancias, lo pospuesto, lo ya decidido y la configuración de qué se vigila.
TM.view('bandeja', {
  title: 'Bandeja', icon: 'inbox', group: '', order: 3,
  async render(root, param, ctx) {
    const { h, ui, api, icon } = TM;
    const DECIDE = new Set(['approval', 'change', 'vm', 'proposal']);
    const TABS = [
      { id: 'todo', label: 'Todo' },
      { id: 'urgente', label: 'Urgente', test: (i) => i.severity === 'urgent' },
      { id: 'preguntas', label: 'Te preguntan', test: (i) => i.kind === 'question' },
      { id: 'reuniones', label: 'Reuniones', test: (i) => i.kind === 'meeting' },
      { id: 'decisiones', label: 'Decisiones', test: (i) => DECIDE.has(i.kind) },
      { id: 'avisos', label: 'Avisos', test: (i) => i.kind === 'notice' },
      { id: 'revisar', label: 'Para revisar', test: (i) => i.kind === 'review' || i.kind === 'blocked' },
      { id: 'vigilancias', label: 'Vigilancias' },
    ];
    const EMPTY = {
      urgente: ['Nada urgente', 'Lo que no puede esperar aparecerá aquí y te levantará la mano.'],
      preguntas: ['Nadie te pregunta nada', 'Cuando un agente se pare a preguntarte, lo verás aquí.'],
      reuniones: ['Sin reuniones a la vista', 'Con la vigilancia «Mis reuniones», cada reunión llega preparada aquí antes de empezar.'],
      decisiones: ['Nada que decidir', 'Planes, cambios en sistemas, máquinas y propuestas que esperan tu sí aparecerán aquí.'],
      revisar: ['Nada que revisar', 'El trabajo terminado o atascado aparecerá aquí.'],
    };
    const SEV = { urgent: ['Urgente', 'bad'], normal: ['Requiere atención', 'warn'], info: ['Para tu información', 'blue'] };
    const TPL_ICON = { correo: 'inbox', tickets: 'board', tecnicos: 'team', reuniones: 'calendar', proyectos: 'flag' };
    const PRIO_TONE = TM.PRIO_TONE || {};

    let tab = TABS.some((t) => t.id === param) ? param : 'todo';
    const S = { inbox: null, watch: null, error: null, pending: false };
    const cards = new Map(); // clave del elemento → { node, sig, done, item }
    let lastKeys = [];

    /* ---------- utilidades ---------- */
    const everyText = (m) => (m < 60 ? 'cada ' + m + ' min' : m % 1440 === 0 ? (m === 1440 ? 'una vez al día' : 'cada ' + m / 1440 + ' días') : m % 60 === 0 ? (m === 60 ? 'cada hora' : 'cada ' + m / 60 + ' horas') : 'cada ' + m + ' min');
    const whenText = (ts) => (ts ? TM.ago(ts) : 'nunca');
    function firstSentence(text, max = 140) {
      const t = String(text || '').replace(/\s+/g, ' ').replace(/^\s*(\d+[.)]|[-*•])\s*/, '').trim();
      const cut = (t.match(/^.+?[.!?](\s|$)/) || [t])[0].trim();
      return cut.length > max ? cut.slice(0, max - 1).trimEnd() + '…' : cut;
    }
    function atHour(d, hh, mm = 0) { const x = new Date(d); x.setHours(hh, mm, 0, 0); return x; }
    function snoozeOptions(now = new Date()) {
      const opts = [['En 1 hora', new Date(now.getTime() + 3600e3)], ['En 3 horas', new Date(now.getTime() + 3 * 3600e3)]];
      if (now.getHours() < 16) opts.push(['Esta tarde', atHour(now, 17)]);
      const tomorrow = atHour(new Date(now.getTime() + 86400e3), 9);
      opts.push(['Mañana', tomorrow]);
      const monday = atHour(now, 9); monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7));
      if (monday.getTime() - tomorrow.getTime() > 86400e3) opts.push(['El lunes', monday]);
      opts.push(['La semana que viene', atHour(new Date(now.getTime() + 7 * 86400e3), 9)]);
      return opts;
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
    const toLocalInput = (ms) => new Date(ms - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    const isSnoozed = (i) => i.status === 'new' && i.snoozed_until && i.snoozed_until > Date.now();
    const watchItem = (id) => ((S.watch && S.watch.items) || []).find((x) => x.id === id) || null;
    const originName = (key) => TM.ORIGINS[key] || '';
    function originLabel(key, link) {
      if (key === 'gestion') return /\/proyecto\//.test(link) ? 'Abrir el proyecto' : 'Abrir la incidencia';
      if (key === 'outlook') return 'Abrir el correo';
      if (key === 'calendario') return 'Abrir la reunión';
      return 'Abrir en ' + (originName(key) || 'su sistema');
    }
    const openUrl = (url) => TM.inv('open_url', { url });
    const busy = () => { const a = document.activeElement; return !!a && root.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName); };
    const stop = (fn) => (e) => { if (e) e.stopPropagation(); return fn(e); };

    // Lo esencial de un aviso: quién, qué te piden y qué propone el equipo. Los antiguos lo sacan de su texto.
    function brief(i) {
      const b = i.brief || {};
      const tickets = i.tickets || [];
      return {
        who: b.who || '',
        ask: b.ask || firstSentence(i.summary),
        action: b.action || (tickets.length ? 'Encargar: ' + firstSentence(tickets[0].title, 110) : firstSentence(i.proposal)),
        to: [...new Set(tickets.map((t) => (TM.agent(t.assignee_id) || {}).name || t.assignee_id).filter(Boolean))].join(', '),
        source: b.source || (/correo/i.test(i.watch_name || '') ? 'outlook' : /reuni/i.test(i.watch_name || '') ? 'calendario' : /ticket|incidencia|proyecto|tarea|t[ée]cnico/i.test(i.watch_name || '') ? 'gestion' : ''),
        link: /^https:\/\//.test(b.link || '') ? b.link : '',
        missing: Array.isArray(b.missing) ? b.missing : [],
        starts_at: b.starts_at || null,
      };
    }
    const originBadge = (key) => (originName(key) ? ui.badge(originName(key), '', { title: 'Origen' }) : null);

    /* ---------- datos ---------- */
    async function load() {
      const [inbox, watch] = await Promise.all([api('inbox'), api('watch').catch(() => S.watch)]);
      S.inbox = inbox; S.watch = watch || S.watch; S.error = null;
      announce();
    }
    let rt = null;
    function reload(ms = 0) {
      clearTimeout(rt);
      rt = setTimeout(async () => {
        if (busy()) { S.pending = true; return; }
        try { await load(); } catch (e) { S.error = e.message; }
        if (busy()) { S.pending = true; return; }
        paint();
      }, ms);
    }
    async function reloadWatch() {
      const was = !!(S.watch && S.watch.watches.some((w) => w.running));
      try { S.watch = await api('watch'); } catch (e) { S.error = e.message; }
      const now = !!(S.watch && S.watch.watches.some((w) => w.running));
      if (was && !now) return reload();
      if (!busy()) paint();
    }
    // Lo que escribes no se pierde: si algo cambia mientras respondes, se repinta al terminar.
    root.addEventListener('focusout', () => setTimeout(() => { if (S.pending && !busy()) { S.pending = false; reload(); } }, 250));

    // Recordatorios: cuando vuelve un aviso pospuesto, se avisa una sola vez.
    function announce() {
      const list = ((S.watch && S.watch.items) || []).filter((i) => i.status === 'new' && i.reminded_at && i.reminded_at > Date.now() - 86400e3 && !isSnoozed(i));
      if (!list.length) return;
      let seen; try { seen = new Set(JSON.parse(localStorage.getItem('teamit.reminded') || '[]')); } catch { seen = new Set(); }
      for (const r of list) {
        const k = r.id + ':' + r.reminded_at;
        if (seen.has(k)) continue;
        seen.add(k);
        TM.toast('Te recuerdo: ' + r.title, { action: { label: 'Ver', run: () => openAviso(r.id) } });
      }
      localStorage.setItem('teamit.reminded', JSON.stringify([...seen].slice(-200)));
    }

    /* ---------- acciones sobre avisos ---------- */
    async function decide(i, verb) {
      const r = await api('watch/items/' + i.id + '/' + verb, { method: 'POST', body: {} });
      const res = r.result || {};
      const n = (res.ticket_ids || []).length;
      TM.closeDrawer();
      await TM.done(verb === 'dismiss' ? 'Descartado' : n ? (res.started ? 'Encargado: el equipo ya está trabajando' : 'Tareas creadas') : 'Marcado como atendido', i.id);
      TM.emit('change'); reload(300);
    }
    async function snooze(i, until) {
      try {
        const r = await api('watch/items/' + i.id + '/snooze', { method: 'POST', body: { until: until ? until.getTime() : null } });
        if (until) await TM.done('Pospuesto: te lo recuerdo ' + whenFuture(r.snoozed_until), i.id);
        else TM.toast('Vuelve a pendientes', { kind: 'ok' });
      } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      TM.closeDrawer();
      TM.emit('change'); reload(300);
    }
    function snoozeMenu(anchor, i) {
      ui.menu(anchor, [
        { group: 'Recuérdamelo' },
        ...snoozeOptions().map(([label, d]) => ({ label, icon: 'clock', hint: whenFuture(d.getTime()), run: () => snooze(i, d) })),
        '-',
        { label: 'Otro día y hora…', icon: 'calendar', run: () => pickDate(i) },
      ]);
    }
    async function pickDate(i) {
      const inp = ui.input({ type: 'datetime-local', min: toLocalInput(Date.now() + 120e3), value: toLocalInput(atHour(new Date(Date.now() + 86400e3), 9).getTime()) });
      const v = await TM.modal({ title: 'Recuérdamelo', sub: i.title, body: ui.field('Día y hora', inp, 'Como mucho dentro de 60 días.'), actions: [{ label: 'Posponer', primary: true, run: () => {
        if (!inp.value) throw new Error('Elige un día y una hora');
        const d = new Date(inp.value);
        if (!(d.getTime() > Date.now() + 60e3)) throw new Error('Elige un momento futuro');
        return d;
      } }] });
      if (v instanceof Date) snooze(i, v);
    }
    function talk(i) {
      const text = 'Sobre este aviso: «' + i.title + '». ' + (i.summary || i.body || '') + '\n\nPropuesta: ' + (i.proposal || '(sin propuesta)') + '\n\nAyúdame a decidir qué hacer.';
      TM.closeDrawer();
      if (TM.askManager) TM.askManager(text); else TM.go('conversacion', 'nueva');
    }

    /* ---------- detalle de un aviso ---------- */
    async function openAviso(id) {
      let i = watchItem(id);
      if (!i) { try { S.watch = await api('watch'); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; } i = watchItem(id); }
      if (!i) { TM.toast('Ese aviso ya no está', { kind: 'bad' }); return; }
      TM.drawer({ title: i.title, sub: (i.watch_name || 'Vigilancia') + ' · ' + TM.datetime(i.created_at), render: (body) => body.append(...avisoDetail(i)) });
    }
    function avisoDetail(i) {
      const b = brief(i);
      const snoozed = isSnoozed(i);
      const out = [];
      out.push(h('div', { class: 'row wrap inbox-v-tags' },
        ui.badge(SEV[i.severity] ? SEV[i.severity][0] : i.severity, SEV[i.severity] ? SEV[i.severity][1] : '', { dot: true }),
        originBadge(b.source),
        b.who ? h('span', { class: 'inbox-v-who' }, ui.avatar({ id: b.who, name: b.who }, 'sm'), b.who) : null,
        b.starts_at ? ui.badge(Inbox.until(b.starts_at), 'blue') : null,
        i.status === 'new' && i.reminded_at ? ui.badge('Recordatorio · pospuesto ' + (i.snooze_count || 1) + ((i.snooze_count || 1) > 1 ? ' veces' : ' vez'), 'warn') : null,
        snoozed ? ui.badge('Vuelve ' + whenFuture(i.snoozed_until), 'blue') : null));
      const line = (cls, label, text, extra) => h('div', { class: 'inbox-v-line ' + cls }, h('span', { class: 'inbox-v-lbl' }, label), h('span', { class: 'selectable' }, text, extra || null));
      const lines = [
        b.ask ? line('ask', 'Te piden', b.ask) : null,
        b.action ? line('act', 'Propone', b.action, b.to ? h('span', { class: 'muted' }, ' → ' + b.to) : null) : null,
        b.missing.length ? line('miss', 'Falta', b.missing.join(' · ')) : null,
      ].filter(Boolean);
      if (lines.length) out.push(h('div', { class: 'inbox-v-lines' }, lines));

      const res = i.result || {};
      const n = (res.ticket_ids || []).length;
      const acts = h('div', { class: 'row wrap' });
      if (i.status === 'new' && snoozed) {
        acts.append(ui.btn('Verlo ya', { primary: true, onclick: () => snooze(i, null) }), ui.btn('Cambiar cuándo', { icon: 'clock', onclick: (e) => snoozeMenu(e.currentTarget, i) }));
      } else if (i.status === 'new') {
        acts.append(
          ui.btn((i.tickets || []).length ? 'Encargar al equipo' : 'Atendido', { primary: true, icon: 'check', onclick: () => decide(i, 'accept') }),
          ui.btn('Hablarlo con el IT Manager', { icon: 'chat', onclick: () => talk(i) }),
          ui.btn('Posponer', { icon: 'clock', onclick: (e) => snoozeMenu(e.currentTarget, i) }),
          ui.btn('Descartar', { ghost: true, onclick: () => decide(i, 'dismiss') }));
      } else if (i.status === 'accepted') {
        out.push(ui.notice(n ? 'Encargado al equipo (' + n + (n === 1 ? ' tarea)' : ' tareas)') : 'Atendido', 'ok', { icon: 'check', action: n ? ui.btn('Ver en el tablero', { small: true, onclick: () => { TM.closeDrawer(); TM.go('tablero', n === 1 ? res.ticket_ids[0] : null); } }) : null }));
        if ((res.waiting || []).length) out.push(ui.notice('Alguna tarea no ha podido empezar: ' + (res.waiting[0].reason || 'sin motivo'), 'warn'));
      } else {
        out.push(ui.notice('Descartado ' + (i.decided_at ? TM.ago(i.decided_at) : ''), '', { icon: 'x' }));
      }
      if (b.link) acts.append(ui.btn(originLabel(b.source, b.link), { ghost: true, icon: 'out', onclick: () => openUrl(b.link) }));
      if (acts.childNodes.length) out.push(acts);

      const sec = (title, node) => h('div', { class: 'inbox-v-sec' }, h('h3', null, title), node);
      if (i.summary) out.push(sec('Qué pasa', h('div', { class: 'selectable inbox-v-text' }, i.summary)));
      if (i.proposal) out.push(sec('Solución que propone', ui.md(i.proposal)));
      if (i.research) out.push(sec('Qué ha comprobado', ui.md(i.research)));
      if ((i.tickets || []).length) {
        out.push(sec('Trabajo que encargaría al equipo', h('div', { class: 'list' }, i.tickets.map((t) => {
          const who = TM.agent(t.assignee_id);
          return h('div', { class: 'li inbox-v-tk' },
            ui.avatar(t.assignee_id, 'sm'),
            h('div', { class: 'grow' },
              h('div', { class: 'row', style: 'gap:8px' }, h('b', { class: 'grow' }, t.title), ui.badge(TM.PRIO[t.priority] || t.priority, PRIO_TONE[t.priority] || '')),
              h('div', { class: 'muted small' }, who ? who.name : t.assignee_id || 'Sin asignar'),
              t.description ? h('details', { class: 'inbox-v-fold sm' }, h('summary', null, 'Ver lo que le contaría'), h('div', { class: 'selectable inbox-v-text small' }, t.description)) : null));
        }))));
      }
      if (b.missing.length) out.push(sec('Datos que faltan para decidir', h('ul', { class: 'inbox-v-ul' }, b.missing.map((m) => h('li', null, m)))));
      return out;
    }

    /* ---------- tarjetas de la bandeja ---------- */
    function footFor(it) {
      const f = [];
      const small = (label, icn, run) => ui.btn(label, { small: true, ghost: true, icon: icn, onclick: run });
      if (it.source && originName(it.source) && it.kind === 'notice') f.push(originBadge(it.source));
      if (it.reminder) f.push(ui.badge('Recordatorio', 'warn'));
      if (it.kind === 'notice' || it.kind === 'meeting') f.push(small('Detalle', 'eye', () => openAviso(it.id)));
      if (it.kind === 'notice' && /^https:\/\//.test(it.link || '')) f.push(small(originLabel(it.source, it.link), 'out', () => openUrl(it.link)));
      if (it.kind === 'notice') f.push(small('Hablarlo con el IT Manager', 'chat', () => talk(watchItem(it.id) || it)));
      if (it.ticket_id) f.push(small('Abrir la tarea', 'board', () => TM.go('tablero', it.ticket_id)));
      if (it.kind === 'change') f.push(small('Ver en Aprobaciones', 'shield', () => TM.go('aprobaciones')));
      if (it.kind === 'vm') f.push(small('Ver máquinas', 'vm', () => TM.go('maquinas')));
      if (it.kind === 'proposal') f.push(small('Ver la conversación', 'chat', () => TM.go('conversacion')));
      return f;
    }
    function buildCard(it) {
      // Los avisos se posponen con el menú de «Luego» (varias opciones) y, si no proponen tareas, se dan por atendidos.
      let shown = it;
      if (it.kind === 'notice') {
        const acts = (it.actions || []).filter((a) => a.id !== 'snooze');
        if (!acts.some((a) => a.id === 'accept')) acts.unshift({ id: 'apply', label: 'Atendido', method: 'POST', path: '/api/watch/items/' + it.id + '/accept', body: {}, primary: true });
        shown = { ...it, actions: acts };
      }
      const foot = h('div', { class: 'row wrap inbox-v-foot' }, footFor(it));
      const view = Inbox.render(shown, {
        view: false,
        later: it.kind === 'notice' ? (e) => snoozeMenu(e.currentTarget, watchItem(it.id) || it) : null,
        onDone: () => {
          const c = cards.get(it.key); if (c) c.done = true;
          foot.hidden = true;
          // El elemento hecho se queda un rato con su «Deshacer» y luego se va.
          setTimeout(() => { const c2 = cards.get(it.key); if (c2 && c2.node === node && c2.done) { cards.delete(it.key); if (!busy()) paint(); } }, 12000);
          TM.emit('change'); reload(1500);
        },
        onUndo: () => { cards.delete(it.key); TM.emit('change'); reload(700); },
      });
      if (!foot.childNodes.length) foot.hidden = true;
      let node;
      if (it.kind === 'meeting' && it.starts_at) {
        view.querySelectorAll('.meta span').forEach((s) => { if (s.textContent === Inbox.until(it.starts_at)) s.dataset.at = it.starts_at; });
        node = h('div', { class: 'card item-card inbox-v-meet' + (it.soon ? ' soon' : '') },
          h('div', { class: 'inbox-v-when' }, h('b', null, new Date(it.starts_at).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })), h('span', { dataset: { at: String(it.starts_at) } }, Inbox.until(it.starts_at))),
          h('div', { class: 'inbox-v-mbody' }, view, foot));
      } else {
        node = h('div', { class: 'card item-card' + (it.severity === 'urgent' ? ' inbox-v-urgent' : '') }, view, foot);
      }
      return node;
    }
    function itemCard(it) {
      const sig = JSON.stringify(it);
      const c = cards.get(it.key);
      if (c && (c.done || c.sig === sig)) return c.node;
      const node = buildCard(it);
      cards.set(it.key, { node, sig, done: false, item: it });
      return node;
    }
    // Lo recién hecho mantiene su sitio aunque ya no venga en la bandeja.
    function merged() {
      const live = ((S.inbox && S.inbox.items) || []).slice();
      const keys = new Set(live.map((i) => i.key));
      for (const c of cards.values()) {
        if (!c.done || keys.has(c.item.key)) continue;
        const at = lastKeys.indexOf(c.item.key);
        live.splice(at < 0 ? live.length : Math.min(at, live.length), 0, c.item);
      }
      lastKeys = live.map((i) => i.key);
      for (const k of [...cards.keys()]) if (!lastKeys.includes(k)) cards.delete(k);
      return live;
    }
    const cardList = (items) => h('div', { class: 'ix' }, items.map(itemCard));

    /* ---------- pintar ---------- */
    const headBox = h('div');
    const noteBox = h('div', { class: 'col inbox-v-notes' });
    const tabsBox = h('div', { class: 'inbox-v-tabs' });
    const body = h('div', { class: 'inbox-v-body' });
    root.replaceChildren(headBox, noteBox, tabsBox, body);

    function setTab(id) { tab = id; paint(); }
    function paint() {
      const items = merged();
      const live = (S.inbox && S.inbox.items) || [];
      const c = (S.inbox && S.inbox.counts) || {};
      const running = (S.inbox && S.inbox.running) || [];
      const pulse = [c.waiting ? c.waiting + (c.waiting === 1 ? ' te espera' : ' te esperan') : '', c.urgent ? c.urgent + (c.urgent === 1 ? ' urgente' : ' urgentes') : '', running.length ? running.length + ' en marcha' : ''].filter(Boolean).join(' · ') || 'Nada te espera. El equipo vigila por ti.';
      headBox.replaceChildren(ui.head('Bandeja', pulse, [
        ui.btn('Vigilancias', { ghost: true, icon: 'eye', onclick: () => setTab('vigilancias') }),
        ui.iconBtn('refresh', { title: 'Actualizar', onclick: () => reload() }),
      ]));
      noteBox.replaceChildren(...(S.error ? [ui.notice(S.error, 'bad', { icon: 'plug', action: ui.btn('Reintentar', { small: true, onclick: () => reload() }) })] : []));
      const count = (t) => {
        if (t.id === 'todo') return live.length || '';
        if (t.id === 'vigilancias') return (S.watch && S.watch.watches.length) || '';
        return live.filter(t.test).length || '';
      };
      tabsBox.replaceChildren(ui.tabs(TABS.map((t) => ({ id: t.id, label: t.label, count: count(t) })), tab, (id) => { tab = id; paintBody(items); }));
      paintBody(items);
    }
    function paintBody(items) {
      if (tab === 'vigilancias') return body.replaceChildren(...watchesView());
      if (tab === 'avisos') return body.replaceChildren(...avisosView(items));
      if (tab === 'todo') return body.replaceChildren(...todoView(items));
      const t = TABS.find((x) => x.id === tab);
      const list = items.filter(t.test);
      body.replaceChildren(list.length ? cardList(list) : ui.card({ body: ui.empty(EMPTY[tab][0], EMPTY[tab][1], { icon: 'check' }) }));
    }
    function todoView(items) {
      const urgent = items.filter((i) => i.severity === 'urgent');
      const rest = items.filter((i) => i.severity !== 'urgent');
      const groups = [
        ['urgente', 'Urgente', urgent],
        ['reuniones', 'Reuniones', rest.filter((i) => i.kind === 'meeting')],
        ['preguntas', 'Te preguntan', rest.filter((i) => i.kind === 'question')],
        ['decisiones', 'Decisiones', rest.filter((i) => DECIDE.has(i.kind))],
        ['avisos', 'Avisos', rest.filter((i) => i.kind === 'notice')],
        ['revisar', 'Para revisar', rest.filter((i) => i.kind === 'review' || i.kind === 'blocked')],
      ].filter((g) => g[2].length);
      if (!groups.length) {
        const w = S.watch;
        return [ui.card({ body: ui.empty('Nada te espera', 'Cuando el equipo necesite algo de ti, aparecerá aquí y te levantará la mano.', { icon: 'check',
          action: w && !w.watches.length && w.can_manage ? ui.btn('Elegir qué vigilar', { primary: true, icon: 'eye', onclick: () => setTab('vigilancias') }) : null }) })];
      }
      const out = [];
      for (const [id, title, list] of groups) {
        out.push(h('div', { class: 'inbox-v-group' }, ui.section(title + ' · ' + list.length, ui.btn('Solo esto', { small: true, ghost: true, onclick: () => setTab(id) })), cardList(list)));
      }
      return out;
    }

    /* ---------- avisos de las vigilancias ---------- */
    function banners() {
      const d = S.watch; if (!d) return [];
      const out = [];
      if (d.demo) out.push(ui.notice('Modo demostración: los avisos son de ejemplo. Con agentes reales, el IT Manager lee tus sistemas de verdad.', 'blue', { icon: 'spark', action: TM.isAdmin() ? ui.btn('Activarlos', { small: true, onclick: () => TM.go('entorno') }) : null }));
      if (d.can_manage && !d.demo && !d.connectors) out.push(ui.notice('Para vigilar tu correo o tus tickets, primero conecta esos sistemas y marca qué herramientas son de consulta.', 'warn', { icon: 'plug', action: ui.btn('Integraciones', { small: true, onclick: () => TM.go('integraciones') }) }));
      return out;
    }
    function avisosView(items) {
      const d = S.watch;
      const notices = items.filter((i) => i.kind === 'notice');
      const out = [...banners()];
      if (notices.length) out.push(cardList(notices));
      else {
        const sub = !d ? 'Cuando el equipo detecte algo, aparecerá aquí.'
          : d.watches.length ? (d.watches.some((w) => w.running) ? 'El IT Manager está revisando ahora mismo…' : 'Nada pendiente. Cuando el equipo detecte algo, aparecerá aquí.')
            : d.can_manage ? 'Todavía no vigilo nada. Elige qué quieres que revise por ti.' : 'Todavía no hay vigilancias. Un administrador puede crearlas.';
        out.push(ui.card({ body: ui.empty('Sin avisos', sub, { icon: 'eye', action: d && !d.watches.length && d.can_manage ? ui.btn('Elegir qué vigilar', { primary: true, onclick: () => setTab('vigilancias') }) : null }) }));
      }
      if (!d) return out;
      const snoozed = d.items.filter(isSnoozed).sort((a, b) => a.snoozed_until - b.snoozed_until);
      if (snoozed.length) {
        out.push(h('details', { class: 'inbox-v-fold card', open: snoozed.length <= 3 },
          h('summary', null, icon('clock', 15), 'Pospuestos', h('span', { class: 'muted' }, String(snoozed.length))),
          h('div', { class: 'list' }, snoozed.map((i) => h('div', { class: 'li click', onclick: () => openAviso(i.id) },
            originBadge(brief(i).source),
            h('div', { class: 'grow ellipsis' }, i.title),
            h('span', { class: 'muted small' }, 'vuelve ' + whenFuture(i.snoozed_until)),
            ui.btn('Verlo ya', { small: true, onclick: stop(() => snooze(i, null)) }),
            ui.iconBtn('clock', { title: 'Cambiar cuándo', onclick: stop((e) => snoozeMenu(e.currentTarget, i)) }))))));
      }
      const old = d.items.filter((i) => i.status !== 'new');
      if (old.length) {
        out.push(h('details', { class: 'inbox-v-fold card' },
          h('summary', null, icon('check', 15), 'Avisos anteriores', h('span', { class: 'muted' }, String(old.length))),
          h('div', { class: 'list' }, old.slice(0, 60).map((i) => {
            const n = ((i.result || {}).ticket_ids || []).length;
            return h('div', { class: 'li click', onclick: () => openAviso(i.id) },
              i.status === 'accepted' ? ui.badge(n ? 'Encargado' : 'Atendido', 'ok', { dot: true }) : ui.badge('Descartado', '', { dot: true }),
              h('div', { class: 'grow ellipsis' }, i.title),
              h('span', { class: 'muted small' }, (i.watch_name ? i.watch_name + ' · ' : '') + whenText(i.decided_at || i.created_at)),
              i.status === 'accepted' && n ? ui.btn('Tablero', { small: true, ghost: true, icon: 'board', onclick: stop(() => TM.go('tablero', n === 1 ? i.result.ticket_ids[0] : null)) }) : null);
          }))));
      }
      return out;
    }

    /* ---------- vigilancias ---------- */
    function watchesView() {
      const d = S.watch;
      if (!d) return [S.error ? ui.notice(S.error, 'bad') : ui.loading()];
      const out = [h('p', { class: 'muted inbox-v-intro' }, 'Tu equipo vigila por ti: revisa tu correo, tus tickets o tus reuniones cada cierto tiempo, investiga en tus sistemas y te propone qué hacer. No cambia nada: tú decides.'), ...banners()];
      if (d.watches.length) out.push(h('div', { class: 'col', style: 'gap:10px' }, d.watches.map(watchRow)));
      else out.push(ui.card({ body: ui.empty('Todavía no vigilo nada', d.can_manage ? 'Empieza con una de abajo: un clic y queda en marcha.' : 'Las vigilancias las crea un administrador.', { icon: 'eye' }) }));
      if (d.can_manage) {
        const free = (d.templates || []).filter((t) => !d.watches.some((w) => w.name === t.name));
        out.push(ui.section('Empezar con un clic', ui.btn('Vigilar otra cosa', { small: true, icon: 'plus', onclick: () => editWatch({ name: '', instructions: '', interval_minutes: 60 }) })));
        if (free.length) {
          out.push(h('div', { class: 'grid gauto' }, free.map((t) => h('div', { class: 'card inbox-v-tpl' },
            h('div', { class: 'row' }, h('span', { class: 'inbox-v-ic' }, icon(TPL_ICON[t.key] || 'eye', 16)), h('b', { class: 'grow' }, t.name)),
            h('div', { class: 'muted small inbox-v-tpltx' }, firstSentence(t.instructions, 150)),
            h('div', { class: 'row' },
              ui.btn('Activar', { small: true, primary: true, onclick: () => useTemplate(t) }),
              ui.btn('Ajustar antes', { small: true, ghost: true, onclick: () => editWatch({ name: t.name, instructions: t.instructions, interval_minutes: t.key === 'reuniones' ? 60 : 30 }) }))))));
        } else {
          out.push(h('div', { class: 'muted small' }, 'Ya vigilas todo lo que se ofrece de serie. Para otra cosa, explícala con tus palabras.'));
        }
      }
      return out;
    }
    function watchRow(w) {
      const st = w.running ? ['Revisando…', 'warn'] : !w.enabled ? ['En pausa', ''] : w.last_status === 'failed' ? ['Falló la última revisión', 'bad'] : ['Activa', 'ok'];
      const meta = [everyText(w.interval_minutes), 'última revisión ' + whenText(w.last_run_at),
        w.enabled && !w.running && w.next_run_at ? 'la próxima ' + (w.next_run_at <= Date.now() ? 'enseguida' : whenFuture(w.next_run_at)) : '',
        w.project_id ? TM.projectName(w.project_id) : '',
        w.month_cost_usd ? TM.money(w.month_cost_usd, 'USD') + ' este mes' : ''].filter(Boolean).join(' · ');
      return h('div', { class: 'card inbox-v-watch' },
        h('div', { class: 'row' },
          h('span', { class: 'inbox-v-ic' + (w.running ? ' live' : '') }, w.running ? h('span', { class: 'spinner', style: 'width:14px;height:14px' }) : icon('eye', 16)),
          h('div', { class: 'grow' },
            h('div', { class: 'row wrap', style: 'gap:8px' }, h('b', null, w.name), ui.badge(st[0], st[1], { dot: true }), w.new_items ? ui.badge(w.new_items + (w.new_items === 1 ? ' pendiente' : ' pendientes'), 'ac') : null),
            h('div', { class: 'muted small' }, meta)),
          ui.toggle(w.enabled, async (on) => { await api('watch/' + w.id, { method: 'PUT', body: { enabled: on } }); TM.toast(on ? 'Vigilancia reanudada' : 'Vigilancia en pausa', { kind: 'ok' }); reloadWatch(); }, { title: w.enabled ? 'Pausar' : 'Reanudar' }),
          ui.btn(w.running ? 'Revisando…' : 'Revisar ahora', { small: true, icon: 'refresh', disabled: w.running, onclick: async () => {
            await api('watch/' + w.id + '/run', { method: 'POST' });
            TM.toast('Revisando «' + w.name + '»…', { kind: 'ok' });
            setTimeout(reloadWatch, 700);
          } }),
          ui.btn('Cambiar', { small: true, ghost: true, icon: 'edit', onclick: () => editWatch(w) }),
          ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, [
            { label: 'Ver sus avisos', icon: 'inbox', run: () => setTab('avisos') },
            '-',
            { label: 'Dejar de vigilar', icon: 'trash', danger: true, run: () => removeWatch(w) },
          ]) })),
        h('div', { class: 'muted small inbox-v-instr' }, firstSentence(w.instructions, 200)),
        w.last_status === 'failed' && w.last_error ? ui.notice(w.last_error, 'bad', { icon: 'x' }) : null);
    }
    function intervals(cur) {
      const o = [['15', 'Cada 15 minutos'], ['30', 'Cada 30 minutos'], ['60', 'Cada hora'], ['240', 'Cada 4 horas'], ['1440', 'Una vez al día']];
      if (cur && !o.some(([v]) => Number(v) === Number(cur))) o.push([String(cur), everyText(Number(cur)).replace(/^./, (x) => x.toUpperCase())]);
      return o;
    }
    async function editWatch(w) {
      const projects = TM.state.projects || [];
      const v = await TM.form({
        title: w.id ? 'Cambiar vigilancia' : 'Nueva vigilancia', ok: w.id ? 'Guardar' : 'Empezar a vigilar', wide: true,
        fields: [
          { name: 'name', label: 'Nombre', value: w.name, required: true, placeholder: 'p. ej. Mi correo' },
          { name: 'instructions', label: 'Qué tiene que revisar y de qué te tiene que avisar', type: 'textarea', rows: 7, value: w.instructions, required: true, hint: 'Escríbelo con tus palabras. El IT Manager lo revisa con los sistemas conectados, investiga y te propone soluciones; no cambia nada.' },
          { name: 'interval_minutes', label: 'Cada cuánto', type: 'select', options: intervals(w.interval_minutes), value: String(w.interval_minutes || 60), hint: 'Cada revisión gasta como una respuesta del chat. Cuenta en tu presupuesto.' },
          { name: 'project_id', label: 'Proyecto', type: 'select', options: [['', 'Sin proyecto'], ...projects.map((p) => [p.id, p.name])], value: w.id ? (w.project_id || '') : (TM.state.project || ''), hint: 'Las tareas que encargues desde sus avisos van a este proyecto.' },
          { name: 'enabled', label: 'Estado', type: 'checkbox', check: 'Activa', value: w.id ? !!w.enabled : true },
        ],
        submit: (b) => {
          if (b.instructions.length < 10) throw new Error('Explica qué hay que vigilar (al menos 10 caracteres)');
          const payload = { name: b.name, instructions: b.instructions, interval_minutes: Number(b.interval_minutes), project_id: b.project_id || null, enabled: b.enabled };
          return w.id ? api('watch/' + w.id, { method: 'PUT', body: payload }) : api('watch', { method: 'POST', body: payload });
        },
      });
      if (!v) return;
      TM.toast(w.id ? 'Vigilancia guardada' : 'Vigilando «' + v.name + '»: la primera revisión empieza ya', { kind: 'ok' });
      reloadWatch();
    }
    async function useTemplate(t) {
      const w = await api('watch', { method: 'POST', body: { name: t.name, instructions: t.instructions, interval_minutes: t.key === 'reuniones' ? 60 : 30, project_id: TM.state.project || null } });
      TM.toast('Vigilando «' + w.name + '»: la primera revisión empieza ya', { kind: 'ok', action: { label: 'Ajustar', run: () => editWatch(w) } });
      reloadWatch();
    }
    async function removeWatch(w) {
      if (!(await TM.confirm('«' + w.name + '» dejará de revisarse.', { title: 'Dejar de vigilar', ok: 'Dejar de vigilar', danger: true }))) return;
      try { await api('watch/' + w.id, { method: 'DELETE' }); TM.toast('Ya no se vigila «' + w.name + '»', { kind: 'ok' }); }
      catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      reload();
    }

    /* ---------- arranque ---------- */
    await load();
    paint();
    if (param && !TABS.some((t) => t.id === param)) openAviso(param);
    ctx.onChange(() => reload(100));
    ctx.poll(() => reload(), 60000);
    // Cuenta atrás de las reuniones.
    ctx.poll(() => root.querySelectorAll('[data-at]').forEach((n) => { n.textContent = Inbox.until(Number(n.dataset.at)); }), 20000);
    // Mientras una vigilancia revisa, se sigue de cerca.
    ctx.poll(() => { if (S.watch && S.watch.watches.some((w) => w.running)) reloadWatch(); }, 4000);
    return () => clearTimeout(rt);
  },
});
