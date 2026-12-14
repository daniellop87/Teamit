// La Bandeja «Decidir y saber» (diseño A): arriba lo que espera una decisión tuya, una fila por cosa (se abre en el sitio
// con qué pasa, los datos, quién, de dónde viene y su historial); debajo, lo que conviene saber agrupado por temas
// (plegados; cada línea abre el detalle a la derecha); al final lo que se resolvió solo, lo pospuesto, lo anterior y «Del
// equipo» (bandeja_equipo.js). «Repasar de una en una» lo pone de una en una, con el teclado. Lo puro está en bandeja_a_model.js.
//
//   const v = TM.bandejaA(env)   env: { box() → la respuesta de /api/inbox, openTeam (abrir «Del equipo» al entrar),
//                                       watchItem(id), reload(ms), checkAll(), checking(), recheckOne(id), restore(i),
//                                       snoozeMenu(anchor, i), snoozeTo(i, Date|null), openWhy(id), talk(i), extraFor(it),
//                                       notes() → nodos, emptyAll() → nodo, watchState() → { resolved, snoozed, previous, lastCheck },
//                                       openVigilancias() }
//   v.render(items) → el nodo de la pantalla (se reutiliza: las filas no se rehacen si no cambian); arriba, el resumen
//                     adaptativo «Por dónde empezar» (app/adaptive.js), que se vuelve a pedir cuando cambian los avisos
//   v.openDetail(idOrKey) → abre el detalle de un elemento a la derecha (true si lo encontró)
//   v.close() → cierra «Repasar» si está abierto
(function () {
  const M = () => window.BandejaA;
  const BV = () => window.BandejaVistas;
  const DECIDE_PAGE = 40;
  const DOT_TITLE = { alta: 'Corre prisa: vencido o vence hoy', media: 'Pronto: vence en los próximos días', baja: 'Sin prisa' };
  const ACT_ICON = { toque: 'bell', comentar: 'chat', estado: 'flag', asignar: 'person', agente: 'check', recordatorio: 'calendar', preguntar: 'spark', abrir: 'out', posponer: 'clock', atendido: 'check', descartar: 'x' };
  const EV_KIND = { correo: 'Correo', mensaje: 'Mensaje de Teams', incidencia: 'Incidencia', reunion: 'Reunión', tarea: 'Tarea', proyecto: 'Proyecto', documento: 'Documento' };
  const https = (s) => (/^https:\/\//.test(s || '') ? s : '');
  const initials = (n) => (n === 'Tú' ? 'TÚ' : TM.initials(n));
  const short = (a) => (/^Marcar como atendido$/i.test(a.label) ? 'Atendido' : /^Encargar a un agente:/i.test(a.label) ? 'Encargar a ' + a.label.split(':')[1].trim() : a.label);

  window.TM.bandejaA = function (env) {
    const { h, ui, icon } = TM;
    const user = () => ((TM.state && TM.state.me) || {}).username || 'yo';
    const FKEY = () => 'teamit.bandeja.a.' + user();
    let f = (() => { try { return { ...M().emptyFilters(), ...(JSON.parse(sessionStorage.getItem(FKEY()) || 'null') || {}) }; } catch { return M().emptyFilters(); } })();
    const saveF = () => { try { sessionStorage.setItem(FKEY(), JSON.stringify(f)); } catch { /* vale para esta vez */ } };
    const open = new Set();   // filas de «Decide tú» abiertas
    const folds = new Set();  // temas y grupos abiertos
    const gone = new Set();   // hechas hace un momento: no se ven hasta que la bandeja deje de traerlas
    const rows = new Map();   // clave → { sig, node, item }
    let showAll = false;
    let items = [];
    let ctx = { now: Date.now(), watch: env.watchItem };
    let model = M().build([], f, ctx);
    const root = h('div', { class: 'ba' });
    // Arriba, un resumen pequeño que compone la IA (app/adaptive.js): un aviso y hasta 3 acciones en lote, todas con
    // confirmación. Un solo nodo para toda la vida de la pantalla (se vuelve a pedir cuando llegan datos nuevos).
    const adaptive = TM.adaptive ? TM.adaptive.box('bandeja') : null;

    /* ---------- datos de cada elemento ---------- */
    const isAviso = (it) => it.kind === 'notice' || it.kind === 'meeting';
    const wOf = (it) => (isAviso(it) ? env.watchItem(it.id) : null);
    const fx = (it) => BV().facets(it, ctx);
    const glance = (it) => (window.Inbox && Inbox.glance ? Inbox.glance(it, ctx.now) : { facts: [], decide: '', tldr: '' });
    const sysOf = (it) => M().SYSTEM[M().systemOf(it, ctx)];
    const changed = (it) => !!(it.updated || (it.check && it.check.state === 'changed' && (it.check.changes || []).length));
    function questionOf(it) {
      if (it.kind === 'notice') return it.decide || ((it.questions || [])[0] || {}).text || it.ask || it.tldr || '';
      const g = glance(it);
      return g.decide || it.ask || g.tldr || '';
    }
    function sourceLine(it) {
      const s = sysOf(it);
      const what = it.kind === 'notice' || it.kind === 'meeting' ? (it.watch_name || s.label) : ((it.who && it.who.name) || 'Teamit') + ' ' + ((window.Inbox && Inbox.VERB[it.kind]) || '');
      const c = fx(it);
      return { icon: s.icon, text: [what.trim(), c.clientKey !== BV().NONE ? c.client : ''].filter(Boolean).join(' · ') };
    }
    const sig = (it) => { const w = wOf(it); return JSON.stringify(it) + (w ? '|' + [w.checked_at, w.refreshed_at, w.snooze_count, w.reminded_at, w.status].join(',') : ''); };

    /* ---------- acciones (las mismas llamadas que las tarjetas de siempre) ---------- */
    const after = (it, o) => { if (o && o.after) o.after(it); };
    // Lo de los avisos va por aviso.js: dar el toque, comentar y pedir el cierre enseñan antes su confirmación; asignar abre
    // su ventana; abrir abre el original. Nada se escribe en Gestión sin el «sí».
    function doNotice(it, a, o = {}) {
      const act = a.type === 'abrir' && !(a.params || {}).link ? { ...a, params: { link: a.path } } : a;
      return TM.avisoDo(it, act, { onChange: () => { after(it, o); env.reload(300); }, talk: env.talk });
    }
    // Lo demás (preguntas de los agentes, aprobaciones, cambios, recordatorios…) va por Inbox.act, como en su tarjeta.
    async function run(it, a, text, o = {}) {
      try {
        const r = await Inbox.act(it, a, text);
        if (a.method === 'GO' || a.method === 'OPEN' || (r && r.status === 'noted')) return false;
        if (r && r.status === 'failed') throw new Error(r.error || 'No se ha podido hacer');
        gone.add(it.key); open.delete(it.key);
        paint();
        TM.done((r && r.done) || Inbox.DONE[a.id] || 'Hecho', it.id || it.ticket_id);
        TM.emit('change'); env.reload(900);
        after(it, o);
        return true;
      } catch (e) { TM.toast(e.message, { kind: 'bad' }); return false; }
    }
    function choicesMenu(anchor, it, a, o) {
      ui.menu(anchor, [{ group: a.choicesLabel || a.label }, ...a.choices.map((c) => ({ label: c.label, icon: 'clock', run: () => run(it, { ...a, body: c.body }, null, o) }))]);
    }
    const canSnooze = (it) => isAviso(it) || (it.kind === 'reminder' && (it.actions || []).some((a) => a.id === 'postpone'));
    function later(anchor, it, o = {}) {
      if (isAviso(it)) return env.snoozeMenu(anchor, wOf(it) || it, () => { after(it, o); });
      const p = (it.actions || []).find((a) => a.id === 'postpone');
      if (p) choicesMenu(anchor, it, p, o);
    }
    // El botón recomendado de una fila: lo que pide un paso más (responder, pedir otra cosa, elegir) abre la fila.
    function primaryClick(it, a, btn, o = {}) {
      if (it.kind === 'notice') return doNotice(it, a, o);
      if (a.reply || a.redirect) { openRow(it.key, true); return null; }
      if (Array.isArray(a.choices) && a.choices.length) return choicesMenu(btn, it, a, o);
      return run(it, a, null, o);
    }
    const stop = (fn) => (e) => { if (e) e.stopPropagation(); return fn(e); };

    /** La fila de acciones entera de un elemento (en la fila abierta, en el detalle y en «Repasar»). o: { big, after } */
    function actionsBar(it, o = {}) {
      const sm = !o.big;
      const box = h('div', { class: 'ba-acts' });
      if (it.kind === 'notice') {
        for (const q of it.questions || []) {
          box.append(h('div', { class: 'ba-ask' }, icon('spark', 13), h('span', { class: 'ba-ask-q' }, q.text),
            h('span', { class: 'ba-ask-a' }, (q.answers || []).map((r) => ui.btn(r.label, { small: true, title: r.label + ' → ' + r.action.label, onclick: stop(() => doNotice(it, r.action, o)) })))));
        }
        const list = it.actions || [];
        const rest = list.filter((a) => a.type !== 'descartar' && a.type !== 'posponer');
        const shown = rest.slice(0, 3), extra = rest.slice(3);
        const dismiss = M().dismissAction(list);
        const row = h('div', { class: 'ba-btns' });
        shown.forEach((a, n) => row.append(ui.btn(n === 0 ? short(a) : a.label, { primary: n === 0, small: sm, icon: n === 0 ? null : ACT_ICON[a.type], disabled: !!a.off, title: a.off || (a.porque ? a.label + ' · ' + a.porque : a.label), onclick: stop(() => doNotice(it, a, o)) })));
        row.append(ui.btn('Posponer', { small: sm, icon: 'clock', onclick: stop((e) => later(e.currentTarget, it, o)) }));
        const more = [
          ...extra.map((a) => ({ label: a.label, icon: ACT_ICON[a.type] || 'check', hint: a.porque || '', run: () => doNotice(it, a, o) })),
          { label: 'Hablarlo con el IT Manager', icon: 'chat', run: () => env.talk(wOf(it) || it) },
          { label: 'Ver por qué (todo lo que comprobó)', icon: 'eye', run: () => env.openWhy(it.id) },
        ];
        row.append(ui.btn('Más', { small: sm, ghost: true, icon: 'more', onclick: stop((e) => ui.menu(e.currentTarget, more)) }));
        if (dismiss) row.append(ui.btn('Descartar', { small: sm, ghost: true, icon: 'x', title: 'Archivarlo sin hacer nada (se puede deshacer)', onclick: stop(() => doNotice(it, dismiss, o)) }));
        box.append(row);
        return box;
      }
      // Preguntas, decisiones, cambios, recordatorios, reuniones…: sus acciones tal cual, con su paso si lo piden.
      const row = h('div', { class: 'ba-btns' });
      let first = true;
      for (const a of it.actions || []) {
        if (a.later) continue;
        const main = !!a.primary && first;
        if (a.primary) first = false;
        if (a.reply) {
          const input = h('input', { class: 'input ba-reply-in', placeholder: 'Escribe tu respuesta…', 'aria-label': 'Tu respuesta' });
          const send = () => { if (input.value.trim()) run(it, a, input.value.trim(), o); else input.focus(); };
          input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') send(); });
          input.addEventListener('click', (e) => e.stopPropagation());
          box.append(h('div', { class: 'ba-reply' },
            (it.options || []).length ? h('div', { class: 'ba-opts' }, it.options.map((opt) => ui.btn(opt, { small: true, onclick: stop(() => run(it, a, opt, o)) }))) : null,
            h('div', { class: 'row', style: 'gap:8px' }, input, ui.btn(a.label || 'Responder', { primary: true, small: sm, icon: 'send', onclick: stop(send) }))));
          continue;
        }
        if (a.redirect) {
          const b = ui.btn(a.label, { small: sm, icon: 'chat', onclick: stop(() => {
            row.hidden = true;
            const rb = Inbox.redirectBox({ who: (it.who || {}).name, onCancel: () => { rb.remove(); row.hidden = false; }, onSend: async (text) => { await Inbox.act(it, a, text); gone.add(it.key); paint(); TM.toast(Inbox.DONE.redirect, { kind: 'ok' }); TM.emit('change'); env.reload(900); after(it, o); } });
            row.after(rb); rb.focusInput();
          }) });
          row.append(b);
          continue;
        }
        const ghost = a.id === 'dismiss' || a.id === 'reject';
        row.append(ui.btn(a.label, { primary: main, small: sm, ghost, icon: ghost ? 'x' : null, onclick: stop((e) => (Array.isArray(a.choices) && a.choices.length ? choicesMenu(e.currentTarget, it, a, o) : run(it, a, null, o))) }));
      }
      if (it.kind === 'meeting') row.append(ui.btn('Posponer', { small: sm, icon: 'clock', onclick: stop((e) => later(e.currentTarget, it, o)) }));
      for (const x of env.extraFor(it) || []) row.append(ui.btn(x.title, { small: sm, ghost: true, icon: x.icon, onclick: stop(() => x.run()) }));
      if (row.childNodes.length) box.append(row);
      return box;
    }

    /* ---------- los bloques del detalle ---------- */
    const sec = (title, ...kids) => h('section', null, h('h4', null, title), ...kids);
    function whatBlock(it) {
      const w = wOf(it);
      const text = (w && w.summary) || it.body || it.tldr || it.ask || '';
      const prop = (w && w.brief && w.brief.action) || it.proposal || '';
      return sec('Qué pasa',
        text ? h('p', { class: 'ba-what selectable' }, text) : h('p', { class: 'muted' }, 'No hay más texto que el título.'),
        it.why ? h('p', { class: 'ba-why selectable' }, icon('eye', 13), h('span', null, it.why)) : null,
        prop && prop !== text ? h('p', { class: 'ba-prop selectable' }, h('b', null, 'Propone: '), prop) : null);
    }
    function dataBlock(it) {
      const facts = (glance(it).facts || []).slice(0, 6);
      const ct = window.Inbox && Inbox.checkText ? Inbox.checkText(it) : null;
      return sec('Datos',
        facts.length ? h('div', { class: 'ba-facts' }, facts.map((x) => h('div', { class: 'ba-fact' + (x.tone ? ' t-' + x.tone : ''), title: [x.label, x.value, x.sub].filter(Boolean).join(' · ') },
          h('span', null, x.label || ''), h('b', null, x.value), x.sub ? h('small', null, x.sub) : null))) : h('p', { class: 'muted small' }, 'Sin datos clave.'),
        ct && ct.tone === 'changed' ? h('div', { class: 'ba-chg', title: ct.tip }, icon('sync', 13), ct.text) : null,
        ct && ct.tone === 'error' ? h('div', { class: 'ba-chg err', title: ct.tip }, icon('flag', 13), ct.text) : null);
    }
    // Quien pide: un agente se ve como «Agente», con su avatar (nunca «Persona»); una persona, con sus iniciales.
    const isAgentWho = (it) => !!(it.who && it.who.id && it.who.kind === 'agent' && !isAviso(it));
    function whoBlock(it) {
      const x = fx(it);
      const own = window.Inbox && Inbox.owner ? Inbox.owner(it) : null;
      const agentRow = isAgentWho(it)
        ? h('div', null, ui.avatar({ id: it.who.id, name: it.who.name }, 'sm'), h('span', null, it.who.name, h('small', null, it.who.title ? 'Agente · ' + it.who.title : 'Agente')))
        : null;
      const personRow = !agentRow || (!x.agent && x.personKey !== BV().NONE)
        ? h('div', null, h('span', { class: 'ba-av l' }, x.personKey === BV().NONE ? '?' : initials(x.person)), h('span', null, x.person, h('small', null, own ? own.tip : 'Persona')))
        : null;
      return sec('Quién', h('div', { class: 'ba-who' },
        agentRow, personRow,
        h('div', null, h('span', { class: 'ba-av l' }, icon('building', 14)), h('span', null, x.client, h('small', null, 'Cliente')))));
    }
    function refOf(it, w) {
      if (!isAviso(it)) {
        if (it.ticket_id) return { title: it.context || 'La tarea en el Tablero', go: () => TM.go('tablero', it.ticket_id), sub: 'Teamit · Tablero' };
        if (String(it.link || '').startsWith('#/')) return { title: 'Abrir en Teamit', go: () => { location.hash = it.link; }, sub: 'Teamit' };
        return null;
      }
      const b = (w && w.brief) || {};
      const ev = b.evidence && typeof b.evidence === 'object' ? b.evidence : {};
      const link = https(ev.link) || https(b.link) || https(it.link);
      const ref = ev.ref ? ' #' + String(ev.ref).replace(/^#/, '') : '';
      const at = /^\d{4}-(\d{2})-(\d{2})/.exec(ev.at || '');
      const title = (EV_KIND[ev.kind] ? EV_KIND[ev.kind] + ref : TM.ORIGINS[it.source] || 'El original') + (ev.from ? ' · ' + ev.from : '') + (at ? ' · ' + (+at[2]) + '/' + (+at[1]) : '');
      return { title, sub: 'Vigilancia «' + (it.watch_name || 'sin nombre') + '» · ' + sysOf(it).label, go: link ? () => TM.inv('open_url', { url: link }) : null, excerpt: ev.excerpt || '' };
    }
    function srcBlock(it) {
      const r = refOf(it, wOf(it));
      if (!r) return sec('Origen', h('p', { class: 'muted small' }, sourceLine(it).text));
      const box = h(r.go ? 'button' : 'div', { class: 'ba-src' + (r.go ? ' link' : ''), type: r.go ? 'button' : null, title: r.go ? 'Abrir el original' : null },
        h('span', { class: 'ico' }, icon(sysOf(it).icon, 16)), h('span', { class: 'grow' }, h('b', null, r.title), h('small', null, r.sub)), r.go ? h('span', { class: 'go' }, icon('out', 15)) : null);
      if (r.go) box.addEventListener('click', stop(r.go));
      return sec('Origen', box, r.excerpt ? h('blockquote', { class: 'ba-quote selectable' }, r.excerpt) : null);
    }
    function tlBlock(it) {
      const list = M().historyOf(it, wOf(it), ctx);
      if (!list.length) return null;
      return sec('Historial', h('div', { class: 'ba-tl' }, list.map((x) => h('div', null, h('span', null, x.when), h('i'), h('span', { class: 'selectable' }, x.text)))));
    }
    function footBlock(it) {
      const w = wOf(it);
      const check = it.check || (w && w.checked_at ? { at: w.checked_at } : null);
      const parts = [icon('clock', 13), h('span', null, (isAviso(it) ? 'Lo vio ' : 'Llegó ') + TM.ago(it.created_at))];
      if (isAviso(it)) {
        parts.push(h('span', null, '·'), h('span', null, check && check.at ? 'comprobado ' + TM.ago(check.at) : 'sin comprobar todavía'));
        const b = h('button', { class: 'ba-link', type: 'button', title: 'Vuelve a mirar el origen (la incidencia, el correo, el mensaje) y lo pone al día' }, 'Comprobar ahora');
        b.addEventListener('click', stop(async () => { b.disabled = true; b.textContent = 'Comprobando…'; await env.recheckOne(it.id); }));
        parts.push(h('span', null, '·'), b);
      }
      return h('div', { class: 'ba-foot' }, parts);
    }

    /* ---------- «Decide tú»: filas que se abren en el sitio ---------- */
    function rowBody(it) {
      return h('div', { class: 'ba-open' },
        h('div', { class: 'ba-open-acts' }, actionsBar(it, { big: false })),
        h('div', { class: 'ba-det' }, whatBlock(it), dataBlock(it)),
        h('div', { class: 'ba-det' }, whoBlock(it), srcBlock(it), tlBlock(it)),
        h('div', { class: 'ba-open-foot' }, footBlock(it)));
    }
    function rowNode(it) {
      const s = sig(it);
      const c = rows.get(it.key);
      if (c && c.sig === s) { c.item = it; return c.node; }
      const isOpen = open.has(it.key);
      const u = M().urgencyOf(it, ctx);
      const x = fx(it);
      const sys = sysOf(it);
      const q = questionOf(it);
      const prim = M().primaryAction(it.actions);
      const row = h('div', { class: 'ba-row', role: 'button', tabindex: '0', 'aria-expanded': String(isOpen) },
        h('span', { class: 'ba-dot u-' + u, title: DOT_TITLE[u], role: 'img', 'aria-label': DOT_TITLE[u] }),
        h('div', { class: 'ba-tx' }, h('div', { class: 'ba-t1', title: it.title || '' }, it.title || ''),
          q || changed(it) ? h('div', { class: 'ba-t2' }, q ? h('span', { class: 'ba-q', title: q }, q) : null, changed(it) ? h('span', { class: 'ba-upd', title: ((window.Inbox && Inbox.checkText && Inbox.checkText(it)) || {}).text || 'Puesto al día' }, 'Actualizado') : null) : null),
        h('div', { class: 'ba-meta', title: sys.label + (x.clientKey !== BV().NONE ? ' · ' + x.client : '') }, icon(sys.icon, 14), h('span', { class: 'ellipsis' }, x.clientKey !== BV().NONE ? x.client : sys.label)));
      if (prim) {
        const b = ui.btn(short(prim), { primary: true, small: true, disabled: !!prim.off, title: prim.off || (prim.porque ? prim.label + ' · ' + prim.porque : prim.label), onclick: stop((e) => primaryClick(it, prim, e.currentTarget)) });
        b.classList.add('ba-pri');
        row.append(b);
      }
      if (canSnooze(it)) row.append(ui.btn('Luego', { small: true, ghost: true, title: 'Posponer', onclick: stop((e) => later(e.currentTarget, it)) }));
      else row.append(h('span', { class: 'ba-nolater' }));
      row.append(h('span', { class: 'ba-chev' }, icon(isOpen ? 'up' : 'down', 16)));
      const node = h('div', { class: 'ba-it' + (isOpen ? ' open' : ''), dataset: { key: it.key } }, row, isOpen ? rowBody(it) : null);
      row.addEventListener('click', () => openRow(it.key));
      row.addEventListener('keydown', (e) => { if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openRow(it.key); } });
      rows.set(it.key, { sig: s, node, item: it });
      return node;
    }
    /** Abre o cierra una fila sin repintar nada más. focus: deja el cursor en la respuesta (preguntas). */
    function openRow(key, focus = false) {
      const c = rows.get(key);
      if (!c) return;
      const node = c.node;
      const isOpen = open.has(key) && !focus;
      if (isOpen) { open.delete(key); node.classList.remove('open'); node.querySelector('.ba-open')?.remove(); }
      else {
        open.add(key);
        if (!node.querySelector('.ba-open')) node.append(rowBody(c.item));
        node.classList.add('open');
        if (focus) setTimeout(() => { const i = node.querySelector('.ba-reply-in, .redir textarea'); if (i) i.focus(); }, 0);
      }
      const row = node.querySelector('.ba-row');
      row.setAttribute('aria-expanded', String(open.has(key)));
      row.querySelector('.ba-chev').replaceChildren(icon(open.has(key) ? 'up' : 'down', 16));
    }

    /* ---------- grupos plegados: temas, resueltos, pospuestos, anteriores, equipo ---------- */
    function fold(id, label, count, lines, o = {}) {
      const isOpen = folds.has(id);
      const head = h('div', { class: 'ba-row', role: 'button', tabindex: '0', 'aria-expanded': String(isOpen) },
        o.glyph ? h('span', { class: 'ba-glyph' }, icon(o.glyph, 14)) : h('span', { class: 'ba-dot u-info' }),
        h('div', { class: 'ba-tx' }, h('div', { class: 'ba-t1' + (o.quiet ? ' quiet' : '') }, label, h('span', { class: 'ba-n' }, ' · ' + count))),
        h('span', { class: 'ba-chev' }, icon(isOpen ? 'up' : 'down', 16)));
      const node = h('div', { class: 'ba-it ba-topic' + (isOpen ? ' open' : '') }, head, isOpen ? h('div', { class: 'ba-tlist' }, lines()) : null);
      const toggle = () => {
        const now = !folds.has(id);
        now ? folds.add(id) : folds.delete(id);
        node.classList.toggle('open', now);
        head.setAttribute('aria-expanded', String(now));
        head.querySelector('.ba-chev').replaceChildren(icon(now ? 'up' : 'down', 16));
        if (now) node.append(h('div', { class: 'ba-tlist' }, lines())); else node.querySelector('.ba-tlist')?.remove();
      };
      head.addEventListener('click', toggle);
      head.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      return node;
    }
    function line(it) {
      const x = fx(it);
      const n = h('div', { class: 'ba-line', role: 'button', tabindex: '0', title: it.title || '' },
        h('span', { class: 'ba-lt' }, it.title || ''), changed(it) ? h('span', { class: 'ba-upd' }, 'Actualizado') : null,
        h('span', { class: 'ba-lw' }, x.personKey !== BV().NONE ? x.person : x.clientKey !== BV().NONE ? x.client : ''));
      n.addEventListener('click', () => openDetail(it));
      n.addEventListener('keydown', (e) => { if (e.key === 'Enter') openDetail(it); });
      return n;
    }
    // Lo que ya no está pendiente (de /api/watch): se abre con el panel de siempre, que tiene su «Deshacer» o «Verlo ya».
    function oldLine(i, extra) {
      const n = h('div', { class: 'ba-line', role: 'button', tabindex: '0', title: i.title }, h('span', { class: 'ba-lt' }, i.title), ...extra);
      n.addEventListener('click', () => env.openWhy(i.id));
      n.addEventListener('keydown', (e) => { if (e.key === 'Enter') env.openWhy(i.id); });
      return n;
    }
    const linkBtn = (label, run, title) => { const b = h('button', { class: 'ba-link', type: 'button', title: title || label }, label); b.addEventListener('click', stop(run)); return b; };
    function laterFolds() {
      const st = env.watchState();
      const out = [];
      if (st.resolved.length) {
        out.push(fold('resueltos', 'Se resolvieron solos', st.resolved.length, () => st.resolved.map((i) => oldLine(i, [
          h('span', { class: 'ba-lw', title: i.check_note || '' }, (i.resolved_by === 'ia' ? 'Ya no hace falta' : i.resolved_reason || 'Resuelto') + (i.check_note ? ': ' + i.check_note : '') + ' · ' + TM.ago(i.resolved_at)),
          linkBtn('Deshacer', () => env.restore(i), 'Vuelve a pendientes')])), { glyph: 'check', quiet: true }));
      }
      if (st.snoozed.length) {
        out.push(fold('pospuestos', 'Pospuestos', st.snoozed.length, () => st.snoozed.map((i) => oldLine(i, [
          h('span', { class: 'ba-lw' }, 'vuelve ' + TM.datetime(i.snoozed_until)),
          linkBtn('Verlo ya', () => env.snoozeTo(i, null), 'Vuelve a pendientes ahora')])), { glyph: 'clock', quiet: true }));
      }
      if (st.previous.length) {
        out.push(fold('anteriores', 'Avisos anteriores', st.previous.length, () => st.previous.slice(0, 60).map((i) => {
          const r = i.result || {};
          const what = i.status === 'dismissed' ? 'Descartado' : r.handled === 'person' ? 'Asignado a ' + r.person_name : (r.ticket_ids || []).length ? 'Encargado' : 'Atendido';
          return oldLine(i, [h('span', { class: 'ba-lw' }, what + ' · ' + TM.ago(i.decided_at || i.created_at))]);
        }), { glyph: 'list', quiet: true }));
      }
      return out;
    }

    /**
     * «Del equipo» y el «Resumen del equipo» son de bandeja_equipo.js (TM.bandejaEquipo.section, con lo que trae
     * /api/inbox en team); aquí solo se le dice cómo pintar cada elemento: una línea que abre el detalle a la derecha.
     */
    let openTeam = !!env.openTeam;
    function teamSection() {
      const nodes = TM.bandejaEquipo ? TM.bandejaEquipo.section(env.box(), { itemCard: line, open: openTeam, repaint: () => paint(), reload: () => env.reload(300) }) : [];
      openTeam = false;
      return nodes.length ? h('section', { class: 'ba-grp ba-team' }, nodes) : null;
    }

    /* ---------- cabecera y filtros ---------- */
    function head() {
      // El titular cuenta solo lo tuyo; lo del equipo se dice aparte (y está en «Del equipo», al final).
      const n = model.counts.mine, m = model.counts.info;
      const team = ((env.box() || {}).counts || {}).team || 0;
      const checking = env.checking();
      const last = env.watchState().lastCheck;
      const title = n ? n + (n === 1 ? ' decisión te espera' : ' decisiones te esperan') : 'Nada que decidir';
      const sub = [m ? (n ? 'Y ' : '') + m + (m === 1 ? ' cosa para que lo sepas' : ' cosas para que lo sepas') : 'Nada nuevo para que lo sepas',
        team ? team + ' del equipo en segundo plano' : '',
        checking ? 'comprobando ahora…' : last ? 'todo comprobado ' + TM.ago(last) : 'sin comprobar todavía'].filter(Boolean).join(' · ');
      const check = ui.btn(checking ? 'Comprobando…' : 'Comprobar ahora', { icon: 'sync', disabled: checking, onclick: () => env.checkAll(),
        title: 'Vuelve a mirar en su origen (Gestión, correo, Teams) si tus avisos siguen pendientes' });
      const focus = ui.btn('Repasar de una en una', { primary: true, icon: 'play', disabled: !n, onclick: () => startFocus(), title: n ? 'Una decisión cada vez, con el teclado' : 'No hay nada que decidir' });
      return [
        h('div', { class: 'ba-hd' }, h('h1', null, title), h('div', { class: 'ba-tools' },
          TM.bandejaEquipo ? TM.bandejaEquipo.levelButton(env.box(), { reload: () => env.reload(300) }) : null,
          ui.btn('Vigilancias', { ghost: true, icon: 'eye', onclick: () => env.openVigilancias(), title: 'Qué se vigila y cada cuánto' }),
          ui.btn('IT Manager', { ghost: true, icon: 'spark', onclick: () => TM.go('manager'), title: 'Lo que haría, lo que ha hecho, qué vigila y lo que ha aprendido' }),
          ui.btn('Revisar y limpiar', { ghost: true, icon: 'check', onclick: () => cleanup(), title: 'Junta los repetidos, pasa al equipo lo que es de otra persona y cierra lo que ya no tiene sentido. Nunca aprueba nada.' }),
          check, focus)),
        h('div', { class: 'ba-sub' }, sub),
      ];
    }
    // «Revisar y limpiar»: primero enseña qué haría (sin tocar nada) y, con el «sí», lo hace. Lo retirado se recupera en «Retirados».
    async function cleanup() {
      let plan;
      try { plan = await TM.api('/api/inbox/cleanup?dry=1', { method: 'POST', body: {} }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
      const mg = plan.manager && plan.manager.counts ? plan.manager.counts : null;
      const n = plan.closed.length + plan.rescoped.length + (mg ? mg.total : 0);
      if (!n) { TM.toast('Está limpia: no hay repetidos ni avisos de otras personas', { kind: 'ok' }); return; }
      // Lo que el IT Manager haría con lo que queda sin repasar (no ejecuta nada: queda como propuesta en el parte).
      const mgLine = mg && mg.total ? h('p', null, h('b', null, 'El IT Manager repasa ' + mg.total), ': ' + [
        mg.decide && mg.decide + ' los decides tú', mg.delegate && mg.delegate + ' los encargaría a un agente', mg.batch && mg.batch + ' son cambios en Gestión',
        mg.act && mg.act + ' los seguiría él', mg.inform && mg.inform + ' solo para que lo sepas'].filter(Boolean).join(', ') + '. ' +
        (plan.manager.training ? 'No hace nada: quedan como propuestas en el parte del día.' : 'Lo que no escribe fuera lo hará y te lo contará.')) : null;
      const list = (rows, fmt) => h('ul', { class: 'ba-clean' }, rows.slice(0, 40).map((r) => h('li', null, fmt(r))));
      const body = h('div', null,
        plan.closed.length ? h('p', null, h('b', null, plan.closed.length + ' se cierran'), ' (repetidos u obsoletos):') : null,
        plan.closed.length ? list(plan.closed, (r) => r.title + ' — ' + r.reason) : null,
        plan.rescoped.length ? h('p', null, h('b', null, plan.rescoped.length + ' pasan al equipo'), ' (son de otra persona):') : null,
        plan.rescoped.length ? list(plan.rescoped, (r) => r.title + ' — de ' + r.owner) : null,
        mgLine,
        h('p', null, 'Quedan ' + plan.remaining.length + ' tuyos. No se aprueba nada y lo cerrado se puede recuperar en «Retirados».'));
      const ok = await TM.modal({ title: 'Revisar y limpiar la Bandeja', wide: true, body, actions: [{ label: 'Cancelar', run: () => null }, { label: 'Limpiar', primary: true, run: () => true }] });
      if (!ok) return;
      try {
        const r = await TM.api('/api/inbox/cleanup', { method: 'POST', body: {} });
        TM.toast('Hecho: ' + r.closed.length + ' cerrados y ' + r.rescoped.length + ' pasados al equipo' + (r.manager && r.manager.counts ? ' · ' + r.manager.counts.total + ' repasados por el IT Manager' : ''), { kind: 'ok' });
        TM.emit('change'); env.reload(300);
      } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
    }
    function setF(patch) { f = { ...f, ...patch }; saveF(); showAll = false; paint(); }
    function pick(anchor, dim, label) {
      const key = dim === 'people' ? 'person' : 'client';
      const opts = BV().options(items, dim, ctx).filter((o) => o.key !== BV().NONE);
      ui.menu(anchor, [{ label, icon: dim === 'people' ? 'users' : 'building', on: !f[key], run: () => setF({ [key]: '' }) }, '-',
        ...opts.map((o) => ({ label: o.label, hint: String(o.count), on: f[key] === o.key, run: () => setF({ [key]: o.key }) }))]);
    }
    function filters() {
      const srcs = M().sources(items.filter((it) => it.kind !== 'digest'), ctx).filter((s) => ['gestion', 'correo', 'teams'].includes(s.key) || s.count);
      const chip = (on, label, ico, run, title) => h('button', { class: 'ba-chip' + (on ? ' on' : ''), type: 'button', 'aria-pressed': String(on), title: title || label, onclick: run }, ico ? icon(ico, 13) : null, label);
      const names = (dim) => new Map(BV().options(items, dim, ctx).map((o) => [o.key, o.label]));
      const person = f.person ? names('people').get(f.person) || 'Persona' : 'Cualquier persona';
      const client = f.client ? names('clients').get(f.client) || 'Cliente' : 'Cualquier cliente';
      return h('div', { class: 'ba-filters', role: 'toolbar', 'aria-label': 'Filtrar' },
        chip(!f.src, 'Todo', null, () => setF({ src: '' })),
        srcs.map((s) => chip(f.src === s.key, s.label, s.icon, () => setF({ src: f.src === s.key ? '' : s.key }), s.label + ' · ' + s.count)),
        h('span', { class: 'ba-vsep', 'aria-hidden': 'true' }),
        h('button', { class: 'ba-chip' + (f.person ? ' on' : ''), type: 'button', onclick: (e) => pick(e.currentTarget, 'people', 'Cualquier persona') }, icon('users', 13), h('span', { class: 'ellipsis' }, person), icon('down', 13)),
        h('button', { class: 'ba-chip' + (f.client ? ' on' : ''), type: 'button', onclick: (e) => pick(e.currentTarget, 'clients', 'Cualquier cliente') }, icon('building', 13), h('span', { class: 'ellipsis' }, client), icon('down', 13)),
        M().isActive(f) ? h('button', { class: 'ba-link', type: 'button', onclick: () => setF(M().emptyFilters()) }, 'Quitar filtros') : null);
    }

    /* ---------- pintar ---------- */
    function decideSection() {
      const list = model.decide;
      const shown = showAll ? list : list.slice(0, DECIDE_PAGE);
      return h('section', { class: 'ba-grp' }, h('div', { class: 'ba-lab' }, 'Decide tú ', h('span', { class: 'c' }, String(list.length))),
        list.length ? h('div', { class: 'ba-rows' }, shown.map(rowNode)) : h('div', { class: 'ba-none' }, icon('check', 14), M().isActive(f) ? 'Nada que decidir con estos filtros.' : 'Nada que decidir ahora.'),
        list.length > shown.length ? h('button', { class: 'ba-more', type: 'button', onclick: () => { showAll = true; paint(); } }, 'Ver los ' + (list.length - shown.length) + ' restantes') : null);
    }
    function infoSection() {
      const topics = model.topics.map((t) => fold('tema:' + t.key, t.label, t.items.length, () => t.items.map(line)));
      const extra = laterFolds();
      if (!topics.length && !extra.length) return null;
      return h('section', { class: 'ba-grp' }, h('div', { class: 'ba-lab' }, 'Para que lo sepas ', h('span', { class: 'c' }, String(model.counts.info))), topics, extra);
    }
    function paint() {
      ctx = { now: Date.now(), watch: env.watchItem };
      const live = items.filter((it) => !gone.has(it.key));
      model = M().build(live, f, ctx);
      const parts = [...head(), adaptive, ...(env.notes() || [])];
      if (!items.length && !laterFolds().length) parts.push(env.emptyAll(), teamSection());
      else {
        parts.push(filters());
        if (M().isActive(f) && !model.counts.total) parts.push(h('div', { class: 'ba-none' }, icon('filter', 14), 'Nada con estos filtros. ', h('button', { class: 'ba-link', type: 'button', onclick: () => setF(M().emptyFilters()) }, 'Quitar filtros')));
        parts.push(decideSection(), infoSection(), teamSection());
      }
      root.replaceChildren(...parts.filter(Boolean));
      const keys = new Set(live.map((it) => it.key));
      for (const k of [...rows.keys()]) if (!keys.has(k)) rows.delete(k);
      for (const k of [...open]) if (!keys.has(k)) open.delete(k);
      if (focusBox) drawFocus();
    }
    function render(list) {
      const before = items.map((it) => it.key).join('|');
      items = Array.isArray(list) ? list : [];
      if (adaptive && items.map((it) => it.key).join('|') !== before) adaptive.refresh();
      for (const k of [...gone]) if (!items.some((it) => it.key === k)) gone.delete(k);
      paint();
      return root;
    }

    /* ---------- el detalle a la derecha ---------- */
    function openDetail(x) {
      const team = (((env.box() || {}).team || {}).people || []).flatMap((p) => p.items || []);
      const it = typeof x === 'object' ? x : [...items, ...team].find((i) => i.key === x || i.id === x);
      if (!it) return false;
      const s = sourceLine(it);
      TM.drawer({
        title: it.title, sub: s.text, width: 'min(560px, 94vw)',
        render: (body) => {
          const q = questionOf(it);
          body.append(h('div', { class: 'ba-dw' },
            h('div', { class: 'ba-dw-src' }, icon(s.icon, 14), h('span', null, sysOf(it).label), changed(it) ? h('span', { class: 'ba-upd' }, 'Actualizado') : null, h('span', { class: 'ba-dot u-' + M().urgencyOf(it, ctx), title: DOT_TITLE[M().urgencyOf(it, ctx)] })),
            q ? h('p', { class: 'ba-dw-q selectable' }, q) : null,
            actionsBar(it, { big: true, after: () => TM.closeDrawer() }),
            h('div', { class: 'ba-det' }, whatBlock(it), dataBlock(it), whoBlock(it), srcBlock(it), tlBlock(it)),
            footBlock(it)));
        },
      });
      return true;
    }

    /* ---------- «Repasar de una en una» ---------- */
    let focusBox = null, focusList = [], fi = 0, focusKey = null;
    const typing = () => { const a = document.activeElement; return !!a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName); };
    function startFocus() {
      focusList = model.decide.map((it) => it.key);
      if (!focusList.length) return;
      fi = 0;
      focusBox = h('div', { class: 'ba-focus', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Repasar de una en una' });
      document.body.append(focusBox);
      // Lo que tenía el foco debajo (una fila, una línea) no debe recibir las teclas de «Repasar».
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
      document.addEventListener('keydown', onKey, true);
      drawFocus();
    }
    function closeFocus() {
      if (!focusBox) return;
      document.removeEventListener('keydown', onKey, true);
      focusBox.remove(); focusBox = null;
    }
    const current = () => items.find((it) => it.key === focusList[fi] && !gone.has(it.key)) || null;
    function next() {
      fi += 1;
      while (fi < focusList.length && !items.some((it) => it.key === focusList[fi] && !gone.has(it.key))) fi += 1;
      drawFocus();
    }
    const advance = (it) => { if (focusBox && focusList[fi] === it.key) next(); };
    function drawFocus() {
      if (!focusBox) return;
      while (fi < focusList.length && !current()) fi += 1;
      const total = focusList.length;
      const bar = h('div', { class: 'ba-fbar' }, h('span', null, Math.min(fi + 1, total) + ' de ' + total), h('div', { class: 'ba-prog' }, h('i', { style: 'width:' + (Math.min(fi + 1, total) / total * 100).toFixed(1) + '%' })),
        ui.btn('Salir', { ghost: true, small: true, icon: 'x', onclick: closeFocus }), h('span', { class: 'ba-kb' }, 'Esc'));
      const it = current();
      if (!it) {
        focusKey = null;
        focusBox.replaceChildren(bar, h('div', { class: 'ba-fcard ba-fdone' }, h('span', { class: 'ba-glyph big' }, icon('check', 22)), h('h2', null, 'Ya has repasado todo'), h('p', { class: 'muted' }, 'Lo que hayas dejado para luego volverá cuando toque.'), ui.btn('Volver a la bandeja', { primary: true, onclick: closeFocus })));
        return;
      }
      if (focusKey === it.key && focusBox.querySelector('.ba-fcard')) { focusBox.firstChild.replaceWith(bar); return; }
      focusKey = it.key;
      const s = sourceLine(it);
      const prim = M().primaryAction(it.actions);
      const o = { after: () => advance(it) };
      const keys = h('div', { class: 'ba-btns ba-fkeys' });
      if (prim && !(prim.reply || prim.redirect)) keys.append(withKb(ui.btn(short(prim), { primary: true, onclick: (e) => primaryClick(it, prim, e.currentTarget, o) }), 'Intro'));
      keys.append(withKb(ui.btn('Hecho', { icon: 'check', onclick: () => keyH(it) }), 'H'), withKb(ui.btn('Mañana', { icon: 'clock', onclick: () => keyM(it) }), 'M'), withKb(ui.btn('Descartar', { ghost: true, icon: 'x', onclick: () => keyD(it) }), 'D'),
        ui.btn('Saltar', { ghost: true, onclick: () => next(), title: 'Pasar a la siguiente sin hacer nada' }));
      const reply = prim && (prim.reply || prim.redirect) ? actionsBar(it, { big: true, after: () => advance(it) }) : null;
      focusBox.replaceChildren(bar, h('div', { class: 'ba-fcard' },
        h('div', { class: 'ba-dw-src' }, icon(s.icon, 14), h('span', { class: 'ellipsis' }, s.text), changed(it) ? h('span', { class: 'ba-upd' }, 'Actualizado') : null),
        h('h2', null, it.title || ''),
        questionOf(it) ? h('p', { class: 'ba-fq' }, questionOf(it)) : null,
        reply, keys,
        h('div', { class: 'ba-det' }, whatBlock(it), dataBlock(it), srcBlock(it)), footBlock(it)));
      if (reply) setTimeout(() => { const i = focusBox && focusBox.querySelector('.ba-reply-in'); if (i) i.focus(); }, 0);
    }
    function withKb(btn, k) { btn.append(h('span', { class: 'ba-kb' }, k)); return btn; }
    function keyH(it) {
      const a = M().attendAction(it, it.actions);
      if (!a) { TM.toast('Esto no se da por hecho así: elige qué hacer', { kind: 'bad' }); return; }
      if (it.kind === 'notice') doNotice(it, a, { after: () => advance(it) }); else run(it, a, null, { after: () => advance(it) });
    }
    async function keyM(it) {
      const t = new Date(Date.now() + 86400e3); t.setHours(9, 0, 0, 0);
      if (isAviso(it)) { await env.snoozeTo(wOf(it) || it, t); advance(it); return; }
      const p = (it.actions || []).find((a) => a.id === 'postpone');
      if (p) { if (await run(it, { ...p, body: { preset: 'tomorrow' } })) advance(it); return; }
      TM.toast('Esto no se puede posponer', { kind: 'bad' });
    }
    function keyD(it) {
      const a = M().dismissAction(it.actions);
      if (!a) { TM.toast('Esto no se descarta así', { kind: 'bad' }); return; }
      if (it.kind === 'notice') doNotice(it, a, { after: () => advance(it) }); else run(it, a, null, { after: () => advance(it) });
    }
    function onKey(e) {
      if (!focusBox) return;
      // Con una ventana encima (la confirmación de Gestión, asignar…) o escribiendo, el teclado es suyo.
      if (document.querySelector('.modal-wrap') || document.querySelector('.drawer.on') || document.querySelector('.menu')) return;
      if (typing()) { if (e.key === 'Escape') document.activeElement.blur(); return; }
      const it = current();
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFocus(); return; }
      if (!it || e.ctrlKey || e.altKey || e.metaKey) return;
      if (['Enter', 'h', 'm', 'd'].includes(k)) e.stopPropagation();
      if (k === 'Enter') {
        e.preventDefault();
        const prim = M().primaryAction(it.actions);
        if (prim && !(prim.reply || prim.redirect)) primaryClick(it, prim, focusBox.querySelector('.ba-fkeys .btn'), { after: () => advance(it) });
        else { const i = focusBox.querySelector('.ba-reply-in'); if (i) i.focus(); }
      } else if (k === 'h') { e.preventDefault(); keyH(it); }
      else if (k === 'm') { e.preventDefault(); keyM(it); }
      else if (k === 'd') { e.preventDefault(); keyD(it); }
    }

    return { render, openDetail, close: closeFocus };
  };
})();
