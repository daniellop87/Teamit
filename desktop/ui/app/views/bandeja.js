// Bandeja: lo que espera una decisión tuya arriba y, debajo, lo que conviene saber agrupado por temas (diseño «Decidir y
// saber», en bandeja_a.js), «Del equipo» al final (#/bandeja/equipo lo abre; bandeja_equipo.js), el detalle de cada aviso
// de las vigilancias («Ver por qué»), lo pospuesto, lo ya decidido y la configuración de qué se vigila (#/bandeja/vigilancias).
TM.view('bandeja', {
  title: 'Bandeja', icon: 'inbox', group: '', order: 3, wide: true,
  async render(root, param, ctx) {
    const { h, ui, api, icon } = TM;
    const SEV = { urgent: ['Urgente', 'bad'], normal: ['Requiere atención', 'warn'], info: ['Para tu información', 'blue'] };
    const TPL_ICON = { correo: 'mail', tickets: 'ticket', tecnicos: 'team', reuniones: 'calendar', proyectos: 'flag' };
    let tab = param === 'vigilancias' ? 'vigilancias' : 'bandeja';
    const S = { inbox: null, watch: null, error: null, pending: false, checking: false };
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

    /* ---------- acciones sobre avisos ---------- */
    async function snooze(i, until, after) {
      try {
        const r = await api('watch/items/' + i.id + '/snooze', { method: 'POST', body: { until: until ? until.getTime() : null } });
        if (until) await TM.done('Pospuesto: te lo recuerdo ' + whenFuture(r.snoozed_until), i.id);
        else TM.toast('Vuelve a pendientes', { kind: 'ok' });
      } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      TM.closeDrawer();
      if (after) after(i);
      TM.emit('change'); reload(300);
    }
    function snoozeMenu(anchor, i, after) {
      ui.menu(anchor, [
        { group: 'Recuérdamelo' },
        ...snoozeOptions().map(([label, d]) => ({ label, icon: 'clock', hint: whenFuture(d.getTime()), run: () => snooze(i, d, after) })),
        '-',
        { label: 'Otro día y hora…', icon: 'calendar', run: () => pickDate(i, after) },
      ]);
    }
    async function pickDate(i, after) {
      const inp = ui.input({ type: 'datetime-local', min: toLocalInput(Date.now() + 120e3), value: toLocalInput(atHour(new Date(Date.now() + 86400e3), 9).getTime()) });
      const v = await TM.modal({ title: 'Recuérdamelo', sub: i.title, body: ui.field('Día y hora', inp, 'Como mucho dentro de 60 días.'), actions: [{ label: 'Posponer', primary: true, run: () => {
        if (!inp.value) throw new Error('Elige un día y una hora');
        const d = new Date(inp.value);
        if (!(d.getTime() > Date.now() + 60e3)) throw new Error('Elige un momento futuro');
        return d;
      } }] });
      if (v instanceof Date) snooze(i, v, after);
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

    /* ---------- la Bandeja «Decidir y saber» (bandeja_a.js) ---------- */
    // Atajos de lo que no es un aviso (los avisos llevan los suyos en «Más»): la tarea, Aprobaciones, Credenciales…
    function extraFor(it) {
      const f = [];
      // Los cambios ya llevan la tarea en su línea de origen.
      if (it.ticket_id && !(it.origin && it.origin.task)) f.push({ icon: 'board', title: 'Abrir la tarea', run: () => TM.go('tablero', it.ticket_id) });
      if (it.kind === 'change') f.push({ icon: 'out', title: 'Ver en Aprobaciones', run: () => TM.go('aprobaciones') });
      if (it.kind === 'vm') f.push({ icon: 'out', title: 'Ver máquinas', run: () => TM.go('maquinas') });
      if (it.kind === 'access' || it.kind === 'reauth') f.push({ icon: 'out', title: 'Ver en Credenciales', run: () => { location.hash = it.link; } });
      if (it.kind === 'proposal') f.push({ icon: 'chat', title: 'Ver la conversación', run: () => TM.go('conversacion') });
      if (it.kind === 'learned') f.push({ icon: 'person', title: 'Lo que sé de ti', run: () => TM.go('sobre-ti') });
      if (it.kind === 'reminder' && it.id !== 'agenda') f.push({ icon: 'bell', title: 'Ver en Recordatorios', run: () => TM.go('recordatorios', it.id === 'suggestions' ? null : it.id) });
      return f;
    }
    function watchState() {
      const d = S.watch || { items: [], resolved: [] };
      const week = Date.now() - 7 * 86400e3;
      return {
        resolved: (d.resolved || []).filter((i) => i.resolved_at && i.resolved_at > week),
        snoozed: (d.items || []).filter(isSnoozed).sort((a, b) => a.snoozed_until - b.snoozed_until),
        previous: (d.items || []).filter((i) => i.status !== 'new' && i.status !== 'resolved'),
        lastCheck: (d.recheck || {}).last_run_at || null,
      };
    }
    function emptyAll() {
      const d = S.watch;
      const sub = !d ? 'Cuando el equipo necesite algo de ti, aparecerá aquí.'
        : d.watches.length ? (d.watches.some((w) => w.running) ? 'El IT Manager está revisando ahora mismo…' : 'Cuando el equipo necesite algo de ti, aparecerá aquí y te levantará la mano.')
          : d.can_manage ? 'Todavía no vigilo nada. Elige qué quieres que revise por ti.' : 'Todavía no hay vigilancias. Un administrador puede crearlas.';
      return ui.card({ body: ui.empty('Nada te espera', sub, { icon: 'check', action: d && !d.watches.length && d.can_manage ? ui.btn('Elegir qué vigilar', { primary: true, icon: 'eye', onclick: () => setTab('vigilancias') }) : null }) });
    }
    const A = TM.bandejaA({
      box: () => S.inbox, openTeam: param === 'equipo',
      watchItem, reload: (ms) => reload(ms), checkAll, checking: () => S.checking || !!((S.watch && S.watch.recheck) || {}).running,
      recheckOne, restore, snoozeMenu, snoozeTo: (i, until) => snooze(i, until), openWhy: (id) => openAviso(id), talk, extraFor,
      notes: () => [...(S.error ? [ui.notice(S.error, 'bad', { icon: 'plug', action: ui.btn('Reintentar', { small: true, onclick: () => reload() }) })] : []), ...banners(),
        // El «Parte del día» del IT Manager: lo que haría con lo pendiente, en un solo bloque (app/manager.js).
        ...(TM.manager ? TM.manager.parte(S.inbox, { reload: () => reload() }) : []),
        ...(TM.bandejaEquipo ? TM.bandejaEquipo.offer(S.inbox, { reload: () => reload() }) : [])],
      emptyAll, watchState, openVigilancias: () => setTab('vigilancias'),
    });

    /* ---------- pintar ---------- */
    function setTab(id) {
      tab = id;
      const want = '#/bandeja' + (id === 'vigilancias' ? '/vigilancias' : '');
      if (location.hash !== want) history.replaceState(null, '', want);
      paint();
    }
    function paint() {
      if (tab === 'vigilancias') {
        A.close();
        return root.replaceChildren(h('div', { class: 'inbox-v-body narrow' },
          ui.head('Vigilancias', 'Qué revisa el equipo por ti y cada cuánto', [ui.btn('Volver a la Bandeja', { ghost: true, icon: 'back', onclick: () => setTab('bandeja') })]),
          // Sesión de Claude caducada: las vigilancias están en pausa (solo lo ve quien puede arreglarlo).
          TM.claudeAuth ? TM.claudeAuth.notice() : null,
          ...watchesView()));
      }
      // Sesión de Claude caducada: una sola tarjeta arriba, solo para quien puede arreglarlo (se quita sola al volver a conectar).
      root.replaceChildren(...[TM.claudeAuth ? TM.claudeAuth.notice() : null, A.render((S.inbox && S.inbox.items) || [])].filter(Boolean));
    }

    /* ---------- avisos de las vigilancias ---------- */
    function banners() {
      const d = S.watch; if (!d) return [];
      const out = [];
      if (d.demo) out.push(ui.notice('Modo demostración: los avisos son de ejemplo. Con agentes reales, el IT Manager lee tus sistemas de verdad.', 'blue', { icon: 'spark', action: TM.isAdmin() ? ui.btn('Activarlos', { small: true, onclick: () => TM.go('entorno') }) : null }));
      if (d.can_manage && !d.demo && !d.connectors) out.push(ui.notice('Para vigilar tu correo o tus tickets, primero conecta esos sistemas y marca qué herramientas son de consulta.', 'warn', { icon: 'plug', action: ui.btn('Integraciones', { small: true, onclick: () => TM.go('integraciones') }) }));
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
            { label: 'Ver sus avisos', icon: 'inbox', run: () => setTab('bandeja') },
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
    // #/bandeja/aviso/<id> abre su detalle; …/asignar, «Asignar a una persona» (los enlaces de la tarjeta flotante).
    const avisoParam = /^aviso\/([^/]+)(\/asignar)?$/.exec(param || '');
    if (avisoParam && avisoParam[2]) TM.avisoAssign(avisoParam[1], { onChange: () => reload(300) });
    else if (avisoParam) { if (!A.openDetail(avisoParam[1])) openAviso(avisoParam[1]); }
    else if (param && param !== 'vigilancias' && param !== 'equipo') { if (!A.openDetail(param)) openAviso(param); }
    TM.avisoReload = () => reload(300);
    ctx.onChange(() => reload(100));
    ctx.poll(() => reload(), 60000);
    // Mientras una vigilancia revisa, se sigue de cerca.
    ctx.poll(() => { if (S.watch && S.watch.watches.some((w) => w.running)) reloadWatch(); }, 4000);
    return () => { clearTimeout(rt); A.close(); if (TM.avisoReload) TM.avisoReload = null; };
  },
});
