// Bandeja: todo lo que espera a la persona en un solo sitio (preguntas, reuniones, decisiones, avisos y trabajo que revisar),
// el detalle de cada aviso de las vigilancias, lo pospuesto, lo ya decidido y la configuración de qué se vigila.
TM.view('bandeja', {
  title: 'Bandeja', icon: 'inbox', group: '', order: 3, wide: true,
  async render(root, param, ctx) {
    const { h, ui, api, icon } = TM;
    const DECIDE = new Set(['approval', 'change', 'vm', 'access', 'reauth', 'proposal']);
    const TABS = [
      { id: 'todo', label: 'Todo' },
      { id: 'urgente', label: 'Urgente', test: (i) => i.severity === 'urgent' },
      { id: 'recordatorios', label: 'Recordatorios', test: (i) => i.kind === 'reminder' },
      { id: 'preguntas', label: 'Te preguntan', test: (i) => i.kind === 'question' },
      { id: 'reuniones', label: 'Reuniones', test: (i) => i.kind === 'meeting' },
      { id: 'decisiones', label: 'Decisiones', test: (i) => DECIDE.has(i.kind) },
      { id: 'avisos', label: 'Avisos', test: (i) => i.kind === 'notice' },
      { id: 'revisar', label: 'Para revisar', test: (i) => i.kind === 'review' || i.kind === 'blocked' || i.kind === 'learned' },
      { id: 'vigilancias', label: 'Vigilancias' },
    ];
    const EMPTY = {
      urgente: ['Nada urgente', 'Lo que no puede esperar aparecerá aquí y te levantará la mano.'],
      preguntas: ['Nadie te pregunta nada', 'Cuando un agente se pare a preguntarte, lo verás aquí.'],
      reuniones: ['Sin reuniones a la vista', 'Con la vigilancia «Mis reuniones», cada reunión llega preparada aquí antes de empezar.'],
      decisiones: ['Nada que decidir', 'Planes, cambios en sistemas, máquinas y propuestas que esperan tu sí aparecerán aquí.'],
      revisar: ['Nada que revisar', 'El trabajo terminado o atascado aparecerá aquí.'],
      recordatorios: ['Ningún recordatorio ahora', 'Cuando llegue la hora de algo que apuntaste, aparecerá aquí con su campana.'],
    };
    const SEV = { urgent: ['Urgente', 'bad'], normal: ['Requiere atención', 'warn'], info: ['Para tu información', 'blue'] };
    const TPL_ICON = { correo: 'inbox', tickets: 'board', tecnicos: 'team', reuniones: 'calendar', proyectos: 'flag' };
    const PRIO_TONE = TM.PRIO_TONE || {};

    let tab = TABS.some((t) => t.id === param) ? param : 'todo';
    // De quién: todas, solo las mías (todo lo que no está asignado a otra persona) o solo las de otros. Se recuerda.
    const OWN = [
      { id: 'todas', label: 'Todas', title: 'Todo, sea de quien sea', test: () => true },
      { id: 'mias', label: 'Mías', title: 'Oculta lo asignado a otras personas', test: (i) => i.mine !== false },
      { id: 'otros', label: 'De otros', title: 'Solo lo asignado a otras personas', test: (i) => i.mine === false },
    ];
    const OWN_KEY = 'teamit.bandeja.owner';
    let own = (() => { try { const v = localStorage.getItem(OWN_KEY); return OWN.some((o) => o.id === v) ? v : 'todas'; } catch { return 'todas'; } })();
    const ownTest = () => OWN.find((o) => o.id === own).test;
    const S = { inbox: null, watch: null, error: null, pending: false, checking: false };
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

    /* ---------- avisos vivos: «Comprobar ahora» y lo que se resolvió solo ---------- */
    // Toda la Bandeja: en segundo plano en el servidor; aquí se espera a que termine y se dice qué ha pasado.
    async function checkAll() {
      const since = Date.now();
      try { await api('watch/recheck', { method: 'POST', body: {} }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
      S.checking = true; paint();
      const poll = (n) => setTimeout(async () => {
        try { S.watch = await api('watch'); } catch { /* se reintenta */ }
        if (S.watch && S.watch.recheck && S.watch.recheck.running && n < 120) return poll(n + 1);
        S.checking = false;
        const solved = ((S.watch && S.watch.resolved) || []).filter((i) => i.resolved_at >= since).length;
        const fresh = ((S.watch && S.watch.items) || []).filter((i) => i.status === 'new' && i.checked_at >= since);
        const moved = fresh.filter((i) => i.check_state === 'changed' && (i.check_changes || []).length).length;
        const failed = fresh.filter((i) => i.check_state === 'error' && !/^Sin origen/.test(i.check_note || '')).length;
        const parts = [solved ? solved + (solved === 1 ? ' se ha resuelto solo' : ' se han resuelto solos') : '', moved ? moved + (moved === 1 ? ' ha cambiado' : ' han cambiado') : '',
          failed ? failed + (failed === 1 ? ' no se ha podido comprobar' : ' no se han podido comprobar') : ''].filter(Boolean);
        TM.toast(parts.length ? parts.join(' · ') : 'Comprobados: todo sigue igual', { kind: failed && !solved && !moved ? 'bad' : 'ok' });
        TM.emit('change'); reload();
      }, 2000);
      poll(0);
    }
    async function recheckOne(id) { await TM.avisoRecheck(id, { onChange: () => reload(300) }); }
    async function restore(i) { await TM.avisoRestore(i, { onChange: () => reload(300) }); }
    // «Se han resuelto solos»: los de la última semana, plegados, cada uno con su motivo y «Deshacer».
    let solvedOpen = false;
    function solvedFold() {
      const list = ((S.watch && S.watch.resolved) || []).filter((i) => i.resolved_at && i.resolved_at > Date.now() - 7 * 86400e3);
      if (!list.length) return null;
      const d = h('details', { class: 'inbox-v-fold card inbox-v-solved', open: solvedOpen },
        h('summary', null, icon('check', 15), 'Se han resuelto solos', h('span', { class: 'muted' }, String(list.length))),
        h('div', { class: 'list' }, list.map((i) => h('div', { class: 'li click', onclick: () => openAviso(i.id) },
          ui.badge(i.resolved_by === 'ia' ? 'Ya no hace falta' : i.resolved_reason || 'Resuelto', 'ok', { dot: true }),
          h('div', { class: 'grow ellipsis', title: i.title }, i.title),
          i.check_note ? h('span', { class: 'sv-why', title: i.check_note }, i.check_note) : null,
          h('span', { class: 'muted small' }, whenText(i.resolved_at)),
          ui.btn('Deshacer', { small: true, title: 'Vuelve a pendientes', onclick: stop(() => restore(i)) })))));
      d.addEventListener('toggle', () => { solvedOpen = d.open; });
      return d;
    }

    /* ---------- acciones sobre avisos ---------- */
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
      TM.openAviso(i, { top: avisoTop, talk, onChange: () => reload(300) });
    }
    // Lo de un vistazo de un aviso guardado (el mismo cálculo que las tarjetas, con todo su texto).
    function glanceOf(i) {
      const b = i.brief || {};
      return Inbox.glance({ kind: b.starts_at ? 'meeting' : 'notice', title: i.title, ask: b.ask, body: i.summary, research: i.research,
        proposal: b.action || i.proposal, from: b.who, source: b.source, tldr: b.tldr, facts: b.facts, due: b.due, decide: b.decide, starts_at: b.starts_at,
        owner: b.owner, mine: b.mine });
    }
    const shortDate = (t) => { const d = new Date(t); return d.getDate() + '/' + (d.getMonth() + 1); };
    // Línea de tiempo mínima: abierto → último avance → hoy → límite, con los días entre medias.
    function timeline(dates) {
      const pts = [['opened', 'Abierto'], ['last', 'Último avance'], ['today', 'Hoy'], ['due', 'Límite']]
        .filter(([k]) => dates[k] != null).map(([k, label]) => ({ k, label, t: dates[k] }));
      if (pts.length < 2) return null;
      pts.sort((a, b) => a.t - b.t || (a.k === 'today' ? -1 : 1));
      // Mismo día: un solo punto («Hoy · Límite»).
      const merged = [];
      for (const p of pts) {
        const prev = merged[merged.length - 1];
        if (prev && Math.round((p.t - prev.t) / 86400e3) === 0) { prev.label += ' · ' + p.label; prev.k += ' ' + p.k; } else merged.push({ ...p });
      }
      if (merged.length < 2) return null;
      const today = dates.today;
      const left = dates.due != null ? Inbox.countdown(dates.due, today) : null;
      const out = h('div', { class: 'gl-line', role: 'img', 'aria-label': merged.map((p) => p.label + ' ' + shortDate(p.t)).join(', ') });
      merged.forEach((p, n) => {
        if (n) {
          const days = Math.round((p.t - merged[n - 1].t) / 86400e3);
          const ahead = merged[n - 1].t >= today;
          out.append(h('div', { class: 'gl-seg' + (ahead ? ' ahead' + (left && left.tone ? ' t-' + left.tone : '') : '') }, h('span', null, days + (days === 1 ? ' día' : ' días'))));
        }
        const cls = p.k.split(' ').map((k) => 'is-' + k).join(' ');
        out.append(h('div', { class: 'gl-pt ' + cls + (p.t < today ? ' past' : '') + (p.k.includes('due') && left && left.tone ? ' t-' + left.tone : '') },
          h('span', { class: 'gl-dot' }), h('b', null, p.k.includes('today') ? 'Hoy' : shortDate(p.t)), h('span', null, p.k.includes('today') ? p.label.replace(/^Hoy( · )?/, '') || shortDate(p.t) : p.label)));
      });
      return out;
    }
    // Lo de arriba del panel «Ver por qué» en la Bandeja: la frase, los datos clave y el tiempo. El resto (por qué, la
    // prueba, qué hace cada opción y las acciones) es el panel común de aviso.js, el mismo que en el Tablero.
    function avisoTop(i) {
      const b = brief(i);
      const g = glanceOf(i);
      const snoozed = isSnoozed(i);
      const out = [];
      const quick = h('div', { class: 'gl-quick sev-' + (i.severity || 'normal') });
      const sevName = { urgent: 'Urgente', normal: 'Atención', info: 'Para saber' }[i.severity || 'normal'] || 'Atención';
      // De quién es, arriba y a la vista: «Tuya» o «De Andrés Fierro». Si no se sabe, nada.
      const own = g.owner;
      const ownTag = own ? h('span', { class: 'gl-own ' + (own.mine ? 'mine' : 'other'), title: own.tip }, Inbox.el(Inbox.svg('person', 12)), own.label) : null;
      quick.classList.toggle('not-mine', !!own && !own.mine);
      quick.append(h('div', { class: 'gl-kicker' }, h('span', { class: 'gl-sev sev-' + (i.severity || 'normal') }, h('i'), sevName), ownTag, h('span', null, 'En 10 segundos')));
      quick.append(h('div', { class: 'gl-tldr selectable' }, g.tldr || i.title));
      if (g.facts.length) {
        quick.append(h('div', { class: 'gl-tiles' }, g.facts.slice(0, 4).map((f) => h('div', { class: 'gl-tile' + (f.tone ? ' t-' + f.tone : ''), title: [f.label, f.value, f.sub].filter(Boolean).join(' · ') },
          f.label ? h('div', { class: 'gl-tlabel' }, f.label) : null,
          h('div', { class: 'gl-tval' }, f.value),
          f.sub ? h('div', { class: 'gl-tsub' }, f.sub) : null))));
      }
      const line = timeline(g.dates);
      if (line) quick.append(line);
      if (i.status === 'new') {
        const question = snoozed ? 'Pospuesto: vuelve ' + whenFuture(i.snoozed_until) : (i.brief || {}).decide || '';
        if (snoozed) quick.append(h('div', { class: 'gl-do' }, h('div', { class: 'gl-q' }, icon('chev', 15, 2.2), h('span', null, question)),
          h('div', { class: 'row wrap gl-acts' }, ui.btn('Verlo ya', { primary: true, onclick: () => snooze(i, null) }), ui.btn('Cambiar cuándo', { icon: 'clock', onclick: (e) => snoozeMenu(e.currentTarget, i) }))));
        else if (question || b.action) quick.append(h('div', { class: 'gl-do' },
          question ? h('div', { class: 'gl-q' }, icon('chev', 15, 2.2), h('span', { class: 'selectable' }, question)) : null,
          b.action ? h('div', { class: 'gl-a selectable' }, b.action, b.to ? h('span', { class: 'muted' }, ' → ' + b.to) : null) : null));
      }
      out.push(quick);
      // El panel del aviso (del IT Manager o de «Hazme un panel»). Uno automático no se enseña: «En 10 segundos» ya lo cubre.
      if (TM.panel) out.push(TM.panel.lazy({ kind: 'watch', id: i.id, skipAuto: true, ctx: { reply: (text) => { TM.closeDrawer(); TM.askManager('Sobre el aviso «' + i.title + '»: ' + text); } } }));

      out.push(h('div', { class: 'row wrap inbox-v-tags' },
        ui.badge(SEV[i.severity] ? SEV[i.severity][0] : i.severity, SEV[i.severity] ? SEV[i.severity][1] : '', { dot: true }),
        originBadge(b.source),
        b.who ? h('span', { class: 'inbox-v-who' }, ui.avatar({ id: b.who, name: b.who }, 'sm'), b.who) : null,
        b.starts_at ? ui.badge(Inbox.until(b.starts_at), 'blue') : null,
        i.status === 'new' && i.reminded_at ? ui.badge('Recordatorio · pospuesto ' + (i.snooze_count || 1) + ((i.snooze_count || 1) > 1 ? ' veces' : ' vez'), 'warn') : null,
        snoozed ? ui.badge('Vuelve ' + whenFuture(i.snoozed_until), 'blue') : null));
      if (b.missing.length) out.push(ui.notice('Falta para decidir: ' + b.missing.join(' · '), 'warn', { icon: 'flag' }));
      const res = i.result || {};
      const n = (res.ticket_ids || []).length;
      if (i.status === 'accepted' && !['person', 'gestion', 'reminder'].includes(res.handled)) {
        out.push(ui.notice(n ? 'Encargado a los agentes (' + n + (n === 1 ? ' tarea)' : ' tareas)') : 'Atendido', 'ok', { icon: 'check', action: n ? ui.btn('Ver en el tablero', { small: true, onclick: () => { TM.closeDrawer(); TM.go('tablero', n === 1 ? res.ticket_ids[0] : null); } }) : null }));
        if ((res.waiting || []).length) out.push(ui.notice('Alguna tarea no ha podido empezar: ' + (res.waiting[0].reason || 'sin motivo'), 'warn'));
      } else if (i.status === 'dismissed') {
        out.push(ui.notice('Descartado ' + (i.decided_at ? TM.ago(i.decided_at) : ''), '', { icon: 'x' }));
      }
      if (i.status !== 'new' && b.link) out.push(h('div', { class: 'row' }, ui.btn(originLabel(b.source, b.link), { ghost: true, icon: 'out', onclick: () => openUrl(b.link) })));
      return out;
    }

    /* ---------- tarjetas de la bandeja ---------- */
    // Atajos de cada tarjeta, como iconos en la fila de acciones (el detalle se abre con el título o con el ojo).
    function extraFor(it) {
      const f = [];
      if (it.kind === 'notice' && /^https:\/\//.test(it.link || '')) f.push({ icon: 'out', title: originLabel(it.source, it.link), run: () => openUrl(it.link) });
      if (it.kind === 'notice') f.push({ icon: 'chat', title: 'Hablarlo con el IT Manager', run: () => talk(watchItem(it.id) || it) });
      if (it.kind === 'notice') f.push({ icon: 'sync', title: 'Comprobar ahora', run: () => recheckOne(it.id) });
      // Los cambios ya llevan la tarea en su línea de origen.
      if (it.ticket_id && !(it.origin && it.origin.task)) f.push({ icon: 'board', title: 'Abrir la tarea', run: () => TM.go('tablero', it.ticket_id) });
      if (it.kind === 'change') f.push({ icon: 'out', title: 'Ver en Aprobaciones', run: () => TM.go('aprobaciones') });
      if (it.kind === 'vm') f.push({ icon: 'out', title: 'Ver máquinas', run: () => TM.go('maquinas') });
      if (it.kind === 'access' || it.kind === 'reauth') f.push({ icon: 'out', title: 'Ver en Credenciales', run: () => { location.hash = it.link; } });
      if (it.kind === 'proposal') f.push({ icon: 'chat', title: 'Ver la conversación', run: () => TM.go('conversacion') });
      return f;
    }
    function buildCard(it, o = {}) {
      // Los avisos se posponen con el menú de «Posponer» (varias opciones) y, si no proponen tareas, se dan por atendidos.
      let shown = it;
      if (it.kind === 'notice') {
        // «Posponer» abre su menú (varias opciones) en vez de la hora fija.
        shown = { ...it, actions: (it.actions || []).filter((a) => a.id !== 'snooze') };
      }
      let node;
      const view = Inbox.render(shown, {
        compact: true,
        view: false,
        noTask: !!o.noTask,
        extra: extraFor(it),
        open: it.kind === 'learned' ? () => TM.go('sobre-ti') : it.kind === 'reminder' ? () => TM.go('recordatorios', it.id === 'suggestions' ? null : it.id) : it.kind === 'notice' || it.kind === 'meeting' ? () => openAviso(it.id) : it.kind === 'access' || it.kind === 'reauth' ? () => { location.hash = it.link; } : it.ticket_id ? () => TM.go('tablero', it.ticket_id) : null,
        later: it.kind === 'notice' ? (e) => snoozeMenu(e.currentTarget, watchItem(it.id) || it) : null,
        onDone: () => {
          const c = cards.get(it.key); if (c) c.done = true;
          node.classList.add('is-done');
          // El elemento hecho se queda un rato con su «Deshacer» y luego se va.
          setTimeout(() => { const c2 = cards.get(it.key); if (c2 && c2.node === node && c2.done) { cards.delete(it.key); if (!busy()) paint(); } }, 12000);
          TM.emit('change'); reload(1500);
        },
        onUndo: () => { cards.delete(it.key); TM.emit('change'); reload(700); },
      });
      if (it.kind === 'meeting' && it.starts_at) {
        node = h('div', { class: 'card item-card inbox-v-meet' + (it.soon ? ' soon' : '') },
          h('div', { class: 'inbox-v-when' }, h('b', null, new Date(it.starts_at).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })), h('span', { dataset: { at: String(it.starts_at) } }, Inbox.until(it.starts_at))),
          h('div', { class: 'inbox-v-mbody' }, view));
      } else {
        node = h('div', { class: 'card item-card' + (it.severity === 'urgent' ? ' inbox-v-urgent' : '') + (it.kind === 'reminder' ? ' inbox-v-reminder' : '') }, view);
      }
      // El cliente y la persona de la tarjeta filtran la bandeja al pulsarlos.
      return V.decorate(node, it);
    }
    function itemCard(it, o = {}) {
      const sig = JSON.stringify(it) + (o.noTask ? '|g' : '');
      const c = cards.get(it.key);
      if (c && (c.done || c.sig === sig)) return c.node;
      const node = buildCard(it, o);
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
    // Varios cambios propuestos desde la misma tarea van juntos, bajo ella: «4 cambios para: …». Cada uno se decide por
    // separado (aplicar un cambio no se puede deshacer, así que no hay «Aplicar todos»).
    function cardNodes(items) {
      const per = new Map();
      for (const i of items) if (i.kind === 'change' && i.group) per.set(i.group, (per.get(i.group) || 0) + 1);
      const out = [];
      const seen = new Set();
      for (const i of items) {
        if (!(i.kind === 'change' && i.group && per.get(i.group) > 1)) { out.push(itemCard(i)); continue; }
        if (seen.has(i.group)) continue;
        seen.add(i.group);
        const list = items.filter((x) => x.kind === 'change' && x.group === i.group);
        const o = i.origin || {};
        const title = (o.task && o.task.title) || i.context || 'la misma tarea';
        const where = o.client || o.project || '';
        out.push(h('div', { class: 'ix-batch' },
          h('div', { class: 'ix-batch-head' },
            h('span', { class: 'n' }, list.length + ' cambios para:'), h('b', { title }, title), where ? h('span', { class: 'n' }, '(' + where + ')') : null,
            h('button', { type: 'button', onclick: () => TM.go('tablero', i.group) }, 'Abrir la tarea')),
          h('div', { class: 'ix ix-grid' }, list.map((x) => itemCard(x, { noTask: true })))));
      }
      return out;
    }
    const cardList = (items) => h('div', { class: 'ix ix-grid' }, cardNodes(items));

    /* ---------- ver como lista o tarjetas, agrupar y filtrar (bandeja_lista.js) ---------- */
    const V = TM.bandejaLista({
      itemCard: (it) => itemCard(it), cardList, openAviso, watchItem, snoozeMenu, snoozeOptions: () => snoozeOptions(), extraFor, recheckOne,
      cardsView: (items) => (tab === 'todo' ? todoView(items) : [cardList(items)]),
      reload: (ms) => reload(ms), repaint: () => paint(),
    });
    const NOUN = { avisos: ['aviso', 'avisos'], recordatorios: ['recordatorio', 'recordatorios'], preguntas: ['pregunta', 'preguntas'], reuniones: ['reunión', 'reuniones'], decisiones: ['decisión', 'decisiones'] };

    /* ---------- pintar ---------- */
    const headBox = h('div');
    const noteBox = h('div', { class: 'col inbox-v-notes' });
    const tabsBox = h('div', { class: 'inbox-v-tabs' });
    const body = h('div', { class: 'inbox-v-body' });
    root.replaceChildren(headBox, noteBox, tabsBox, body);

    function setTab(id) { tab = id; paint(); }
    let allItems = [];
    // El filtro de quién: un control segmentado a la derecha de las pestañas, con cuántas hay de cada.
    function ownSeg(list) {
      const wrap = h('div', { class: 'tabs inbox-v-own', role: 'group', 'aria-label': 'De quién' });
      for (const o of OWN) {
        const n = o.id === 'todas' ? '' : list.filter(o.test).length || '';
        wrap.append(h('button', { class: 'tab' + (o.id === own ? ' on' : ''), type: 'button', title: o.title, 'aria-pressed': String(o.id === own),
          onclick: () => { own = o.id; try { localStorage.setItem(OWN_KEY, own); } catch { /* sin memoria: vale para esta vez */ } paint(); } },
        o.label, n !== '' ? h('span', { class: 'n' }, String(n)) : null));
      }
      return wrap;
    }
    function paint() {
      allItems = merged();
      const items = allItems.filter(ownTest());
      const live = ((S.inbox && S.inbox.items) || []).filter(ownTest());
      const c = (S.inbox && S.inbox.counts) || {};
      const running = (S.inbox && S.inbox.running) || [];
      const pulse = [c.waiting ? c.waiting + (c.waiting === 1 ? ' te espera' : ' te esperan') : '', c.urgent ? c.urgent + (c.urgent === 1 ? ' urgente' : ' urgentes') : '', running.length ? running.length + ' en marcha' : ''].filter(Boolean).join(' · ') || 'Nada te espera. El equipo vigila por ti.';
      const rc = (S.watch && S.watch.recheck) || {};
      const checking = S.checking || !!rc.running;
      const check = ui.btn(checking ? 'Comprobando…' : 'Comprobar ahora', { ghost: true, icon: 'sync', disabled: checking, onclick: () => checkAll(),
        title: 'Vuelve a mirar en su origen (Gestión, correo, Teams) si tus avisos siguen pendientes' + (rc.last_run_at ? ' · última vez ' + TM.ago(rc.last_run_at) : '') });
      check.classList.add('inbox-v-head-check');
      headBox.replaceChildren(ui.head('Bandeja', pulse, [
        TM.bandejaEquipo.levelButton(S.inbox, { reload: () => reload() }),
        ui.btn('Vigilancias', { ghost: true, icon: 'eye', onclick: () => setTab('vigilancias') }),
        check,
        ui.iconBtn('refresh', { title: 'Actualizar', onclick: () => reload() }),
      ]));
      noteBox.replaceChildren(...(S.error ? [ui.notice(S.error, 'bad', { icon: 'plug', action: ui.btn('Reintentar', { small: true, onclick: () => reload() }) })] : []), ...TM.bandejaEquipo.offer(S.inbox, { reload: () => reload() }));
      const count = (t) => {
        if (t.id === 'todo') return live.length || '';
        if (t.id === 'vigilancias') return (S.watch && S.watch.watches.length) || '';
        return live.filter(t.test).length || '';
      };
      tabsBox.replaceChildren(ui.tabs(TABS.map((t) => ({ id: t.id, label: t.label, count: count(t) })), tab, (id) => { tab = id; paintBody(items); }), ownSeg((S.inbox && S.inbox.items) || []));
      paintBody(items);
    }
    function paintBody(items) {
      // Las listas usan todo el ancho; la configuración de vigilancias se lee mejor estrecha.
      body.classList.toggle('narrow', tab === 'vigilancias');
      tabsBox.classList.toggle('no-own', tab === 'vigilancias');
      if (tab === 'vigilancias') return body.replaceChildren(...watchesView());
      // Si el filtro de quién lo esconde todo, se dice (y se quita con un clic) en vez de decir que no hay nada.
      if (own !== 'todas') {
        const t = TABS.find((x) => x.id === tab);
        const inTab = (list) => (t && t.test ? list.filter(t.test) : list);
        if (!inTab(items).length && inTab(allItems).length) {
          return body.replaceChildren(ui.card({ body: ui.empty(own === 'mias' ? 'Nada tuyo aquí' : 'Nada de otras personas aquí',
            own === 'mias' ? 'Lo que hay está asignado a otras personas.' : 'Todo lo que hay aquí es tuyo o no tiene a nadie asignado.',
            { icon: 'users', action: ui.btn('Ver todas', { small: true, onclick: () => { own = 'todas'; try { localStorage.setItem(OWN_KEY, own); } catch { /* da igual */ } paint(); } }) }) }));
        }
      }
      const t = TABS.find((x) => x.id === tab);
      const list = t && t.test ? items.filter(t.test) : items;
      const o = { noun: NOUN[tab] || ['pendiente', 'pendientes'] };
      if (tab === 'avisos') Object.assign(o, { before: banners(), after: avisosFolds(), empty: avisosEmpty() });
      else if (tab === 'todo') Object.assign(o, { empty: todoEmpty(), after: [solvedFold()].filter(Boolean) });
      else o.empty = ui.card({ body: ui.empty(EMPTY[tab][0], EMPTY[tab][1], { icon: 'check' }) });
      // «Del equipo» (en segundo plano) y el «Resumen del equipo», debajo de lo tuyo (bandeja_equipo.js).
      if (tab === 'todo' || tab === 'avisos') o.after = [...TM.bandejaEquipo.section(S.inbox, { itemCard: (it) => itemCard(it), open: param === 'equipo' && !(param = null), repaint: () => paint(), reload: () => reload() }), ...(o.after || [])];
      body.replaceChildren(...V.render(list, o));
    }
    function todoEmpty() {
      const w = S.watch;
      return ui.card({ body: ui.empty('Nada te espera', 'Cuando el equipo necesite algo de ti, aparecerá aquí y te levantará la mano.', { icon: 'check',
        action: w && !w.watches.length && w.can_manage ? ui.btn('Elegir qué vigilar', { primary: true, icon: 'eye', onclick: () => setTab('vigilancias') }) : null }) });
    }
    function todoView(items) {
      const urgent = items.filter((i) => i.severity === 'urgent');
      const rest = items.filter((i) => i.severity !== 'urgent');
      const groups = [
        ['urgente', 'Urgente', urgent],
        // Los recordatorios que tocan, en su propio grupo arriba.
        ['recordatorios', 'Recordatorios', rest.filter((i) => i.kind === 'reminder')],
        ['reuniones', 'Reuniones', rest.filter((i) => i.kind === 'meeting')],
        ['preguntas', 'Te preguntan', rest.filter((i) => i.kind === 'question')],
        ['decisiones', 'Decisiones', rest.filter((i) => DECIDE.has(i.kind))],
        ['avisos', 'Avisos', rest.filter((i) => i.kind === 'notice')],
        ['revisar', 'Para revisar', rest.filter((i) => i.kind === 'review' || i.kind === 'blocked' || i.kind === 'learned')],
      ].filter((g) => g[2].length);
      if (!groups.length) return [todoEmpty()];
      // Una rejilla para todos los grupos: los grupos pequeños comparten fila (gN = cuántas columnas ocupa como mucho).
      return [h('div', { class: 'ix-todo' }, groups.map(([id, title, list]) => h('div', { class: 'inbox-v-group g' + Math.min(list.length, 4) },
        ui.section(title + ' · ' + list.length, ui.btn('Solo esto', { small: true, ghost: true, onclick: () => setTab(id) })), cardList(list))))];
    }

    /* ---------- avisos de las vigilancias ---------- */
    function banners() {
      const d = S.watch; if (!d) return [];
      const out = [];
      if (d.demo) out.push(ui.notice('Modo demostración: los avisos son de ejemplo. Con agentes reales, el IT Manager lee tus sistemas de verdad.', 'blue', { icon: 'spark', action: TM.isAdmin() ? ui.btn('Activarlos', { small: true, onclick: () => TM.go('entorno') }) : null }));
      if (d.can_manage && !d.demo && !d.connectors) out.push(ui.notice('Para vigilar tu correo o tus tickets, primero conecta esos sistemas y marca qué herramientas son de consulta.', 'warn', { icon: 'plug', action: ui.btn('Integraciones', { small: true, onclick: () => TM.go('integraciones') }) }));
      return out;
    }
    function avisosEmpty() {
      const d = S.watch;
      const sub = !d ? 'Cuando el equipo detecte algo, aparecerá aquí.'
        : d.watches.length ? (d.watches.some((w) => w.running) ? 'El IT Manager está revisando ahora mismo…' : 'Nada pendiente. Cuando el equipo detecte algo, aparecerá aquí.')
          : d.can_manage ? 'Todavía no vigilo nada. Elige qué quieres que revise por ti.' : 'Todavía no hay vigilancias. Un administrador puede crearlas.';
      return ui.card({ body: ui.empty('Sin avisos', sub, { icon: 'eye', action: d && !d.watches.length && d.can_manage ? ui.btn('Elegir qué vigilar', { primary: true, onclick: () => setTab('vigilancias') }) : null }) });
    }
    // Debajo de los avisos: lo pospuesto y lo ya decidido, plegados.
    function avisosFolds() {
      const d = S.watch;
      const out = [];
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
      const solved = solvedFold();
      if (solved) out.push(solved);
      const old = d.items.filter((i) => i.status !== 'new' && i.status !== 'resolved');
      if (old.length) {
        out.push(h('details', { class: 'inbox-v-fold card' },
          h('summary', null, icon('check', 15), 'Avisos anteriores', h('span', { class: 'muted' }, String(old.length))),
          h('div', { class: 'list' }, old.slice(0, 60).map((i) => {
            const n = ((i.result || {}).ticket_ids || []).length;
            const person = i.status === 'accepted' && (i.result || {}).handled === 'person' ? i.result.person_name : '';
            return h('div', { class: 'li click', onclick: () => openAviso(i.id) },
              person ? ui.badge('Asignado a ' + person, 'ok', { dot: true }) : i.status === 'accepted' ? ui.badge(n ? 'Encargado' : 'Atendido', 'ok', { dot: true }) : ui.badge('Descartado', '', { dot: true }),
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
        TM.bandejaEquipo.watchToggle(w, { reload: () => reloadWatch() }),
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
    // #/bandeja/aviso/<id> abre su «Ver por qué»; …/asignar, «Asignar a una persona» (los enlaces de la tarjeta flotante).
    const avisoParam = /^aviso\/([^/]+)(\/asignar)?$/.exec(param || '');
    if (avisoParam && avisoParam[2]) TM.avisoAssign(avisoParam[1], { onChange: () => reload(300) });
    else if (avisoParam) openAviso(avisoParam[1]);
    else if (param && param !== 'equipo' && !TABS.some((t) => t.id === param)) openAviso(param);
    TM.avisoReload = () => reload(300);
    ctx.onChange(() => reload(100));
    ctx.poll(() => reload(), 60000);
    // Cuenta atrás de las reuniones.
    ctx.poll(() => root.querySelectorAll('[data-at]').forEach((n) => { n.textContent = Inbox.until(Number(n.dataset.at)); }), 20000);
    // Mientras una vigilancia revisa, se sigue de cerca.
    ctx.poll(() => { if (S.watch && S.watch.watches.some((w) => w.running)) reloadWatch(); }, 4000);
    return () => { clearTimeout(rt); if (TM.avisoReload) TM.avisoReload = null; };
  },
});
