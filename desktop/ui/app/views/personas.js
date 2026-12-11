// Personas: el equipo humano. Quién sabe de qué, su nivel, su carga ahora en Gestión (incidencias, proyectos, tareas y velas,
// de app/teamload.js) y si está hoy; y a quién dar cada incidencia,
// proyecto o tarea. «Equipo» son los agentes de IA; esto son las personas reales, con su propia ficha y sus propios permisos.
// #/personas/<id> abre una ficha; #/personas/sugerencias abre las sugerencias. TM.suggestPeople({ kind, ref, title }) lo usan
// otras pantallas (Bandeja, Tablero) para el botón «Sugerir a quién».
(function () {
  const { h, ui, api, icon } = TM;
  TM.ICONS.person = '<circle cx="10" cy="7.5" r="3.5"/><path d="M3.5 20a6.5 6.5 0 0 1 13 0"/><path d="m16 11 2 2 4-4"/>';
  TM.ICONS.eyeoff = '<path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.7 8.4 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>';

  const LEVELS = [['', 'Sin indicar'], ['N1', 'N1'], ['N2', 'N2'], ['N3', 'N3'], ['junior', 'Junior'], ['mid', 'Mid'], ['senior', 'Senior'], ['lead', 'Lead']];
  const LEVEL = Object.fromEntries(LEVELS);
  const SKILL = { basico: 'básico', intermedio: 'intermedio', avanzado: 'avanzado', experto: 'experto' };
  const KIND = { ticket: 'la incidencia', project: 'el proyecto', task: 'la tarea' };
  const KIND_OPTS = [['ticket', 'Incidencia'], ['project', 'Proyecto'], ['task', 'Tarea']];
  const DAYS = ['', 'L', 'M', 'X', 'J', 'V', 'S', 'D'];
  const initials = (n) => String(n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
  const av = (p, cls = '') => h('span', { class: 'pp-av ' + cls, 'aria-hidden': 'true' }, initials(p.name));
  const levelBadge = (p) => (p.level ? ui.badge(LEVEL[p.level] || p.level, 'blue', { title: 'Nivel técnico' }) : null);
  const todayTag = (p) => {
    const t = p.today || {};
    return h('span', { class: 'pp-today ' + (t.state || ''), title: t.label || '' }, h('span', { class: 'pp-dot' }),
      t.state === 'available' ? 'Hoy está' : t.state === 'absent' ? 'Ausente' : 'Hoy no trabaja');
  };
  const skillChip = (s) => h('span', { class: 'pp-skill' + (s.source === 'gestion' ? ' g' : ''), title: s.source === 'gestion' ? 'Sugerida por Gestión' : '' }, s.name, h('span', { class: 'lv' }, SKILL[s.level] || s.level));
  const topSkills = (p, n) => (p.skills || []).slice().sort((a, b) => Object.keys(SKILL).indexOf(b.level) - Object.keys(SKILL).indexOf(a.level)).slice(0, n);
  const bad = (e) => TM.toast(e.message, { kind: 'bad' });

  /* ---------- asignar: siempre propuesta y «sí» ---------- */
  async function assignTo(c, q, after) {
    let a;
    try {
      a = await api('people/assignments', { method: 'POST', body: { kind: q.kind || 'ticket', ref: q.ref, person_id: c.person_id, reason: (c.reasons || []).join('; '), score: c.score, title: q.title || '' } });
    } catch (e) { bad(e); return; }
    if (!TM.isAdmin()) { TM.toast('Propuesta guardada. La aprueba un administrador en Personas › Sugerencias.', { kind: 'ok' }); if (after) after(); return; }
    const yes = await TM.modal({
      title: '¿Asignar en Gestión?',
      body: h('div', { class: 'col', style: 'gap:10px' },
        h('p', null, 'Se cambiará en Gestión el técnico de ' + KIND[a.kind] + ' ', h('b', null, a.ref), ' a ', h('b', null, a.person_name), '.'),
        h('div', { class: 'muted small' }, 'Lo hace Gestión con tu cuenta y queda a tu nombre. Solo se cambia el técnico asignado (' + a.tool + ', técnico ' + a.gestion_id + ').')),
      actions: [{ label: 'Ahora no', run: () => 'later', cancel: true }, { label: 'Sí, asignar', primary: true, run: () => true }],
      cancel: false,
    });
    if (yes !== true) { TM.toast('Queda pendiente en Personas › Sugerencias', { action: { label: 'Ver', run: () => TM.go('personas', 'sugerencias') } }); if (after) after(); return; }
    try {
      const r = await api('people/assignments/' + a.id + '/approve', { method: 'POST' });
      TM.toast(r.status === 'applied' ? 'Asignada a ' + r.person_name + ' en Gestión' : 'Gestión no lo aceptó: ' + (r.error || 'error'), { kind: r.status === 'applied' ? 'ok' : 'bad' });
    } catch (e) { bad(e); }
    TM.emit('change');
    if (after) after();
  }

  function candidateRow(c, q, after, i) {
    const canAssign = !!c.gestion_id && q.ref;
    return h('div', { class: 'pp-cand' },
      h('div', { class: 'pp-cand-h' },
        h('span', { class: 'pp-rank' }, String(i + 1)),
        av({ name: c.name }, 'sm'),
        h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, h('b', null, c.name), c.level ? h('span', { class: 'muted' }, ' · ' + (LEVEL[c.level] || c.level)) : null),
          h('div', { class: 'pp-score' }, ui.bar(c.score / 100), h('span', { class: 'muted small' }, c.score + ' / 100'))),
        canAssign ? ui.btn('Asignar', { small: true, primary: i === 0, onclick: () => assignTo(c, q, after) }) : null),
      c.reasons.length ? h('ul', { class: 'pp-why' }, c.reasons.map((r) => h('li', null, icon('check', 13), r))) : null,
      c.warnings.length ? h('ul', { class: 'pp-why warn' }, c.warnings.map((r) => h('li', null, icon('flag', 13), r))) : null);
  }

  function resultView(r, q, after) {
    const t = r.ticket || {};
    const facts = [t.client, t.group, [t.category, ...(t.others || [])].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
    return h('div', { class: 'col', style: 'gap:10px' },
      t.subject || facts ? h('div', { class: 'pp-tk' }, h('div', { class: 'ellipsis' }, t.id ? h('b', null, '#' + t.id + ' ') : null, t.subject || ''), facts ? h('div', { class: 'muted small ellipsis' }, facts) : null) : null,
      r.candidates.length ? h('div', { class: 'col', style: 'gap:8px' }, r.candidates.map((c, i) => candidateRow(c, { ...q, title: q.title || t.subject }, after, i)))
        : ui.empty('No hay a quién sugerir', 'Añade personas al equipo o tráelas de Gestión.', { icon: 'person' }),
      h('div', { class: 'muted small' }, 'Puntúa habilidades (40), nivel (20), cliente (15), carga abierta (15) y si está hoy (10). Asignar siempre pide tu «sí».'));
  }

  /** Sugerencias para una incidencia (por su número) o un trabajo descrito. Abre una ventana con 1–3 personas. */
  TM.suggestPeople = async function (q = {}) {
    const box = h('div', { class: 'pp-modal' }, ui.loading('Mirando la incidencia y al equipo…'));
    const load = async () => {
      try {
        const qs = new URLSearchParams({ kind: q.kind || 'ticket', ref: q.ref || '', title: q.title || '' });
        const r = await api('people/suggest?' + qs);
        box.replaceChildren(resultView(r, q, null));
      } catch (e) { box.replaceChildren(ui.notice(e.message, 'bad', { icon: 'flag' })); }
    };
    load();
    await TM.modal({ title: '¿A quién se lo doy?', sub: q.ref ? (KIND[q.kind || 'ticket'] + ' ' + q.ref).replace(/^./, (c) => c.toUpperCase()) : '', wide: true, body: box, actions: [{ label: 'Cerrar', run: () => true }], cancel: false });
  };
  /** El número de Gestión que haya en un enlace o un texto («#18615», «incidencia 18615», …/ticket/18615). */
  TM.gestionRef = (...texts) => {
    for (const t of texts) {
      const s = String(t || '');
      const m = /(?:ticket|incidencia|tickets|#)\D{0,3}(\d{3,8})\b/i.exec(s) || /\/(\d{3,8})(?:[/?#]|$)/.exec(s);
      if (m) return m[1];
    }
    return '';
  };

  TM.view('personas', {
    title: 'Personas', icon: 'person', group: 'Equipo y sistemas', order: 21,
    async render(root, param, ctx) {
      const admin = TM.isAdmin();
      let people = [], assignments = [], users = null, q = '', teamLoad = null, sortBy = 'name', levelFilter = '', following = false;
      let tab = param === 'sugerencias' ? 'sugerencias' : 'personas';
      let openId = null, drawerCtx = null, openKind = 'tickets';
      let lastQuery = { kind: 'ticket', ref: '', title: '', client: '', group: '', categories: '' }, lastResult = null;

      async function load() {
        const [p, a, tl] = await Promise.all([api('people' + (admin ? '?all=1' : '')), api('people/assignments').catch(() => []),
          TM.teamLoad ? TM.teamLoad.get({ open: !teamLoad }).catch(() => null) : null]); // «al abrir», solo la primera vez
        people = p; assignments = a; teamLoad = tl;
        // Si el servidor está leyendo Gestión (lo de antes tenía más de 5 min), se vuelve a pintar cuando acabe.
        if (teamLoad && teamLoad.refreshing && !following) { following = true; TM.teamLoad.follow(() => { following = false; reload(); }); }
      }
      const loadOf = (id) => ((teamLoad && teamLoad.people) || []).find((x) => x.person_id === id) || null;
      const linked = (p) => !!(p.gestion_id || p.gestion_name);
      const UNLINKED_HINT = admin ? 'Edita su ficha y pon su técnico de Gestión, o usa «Traer de Gestión».' : 'Un administrador puede enlazarla con su técnico de Gestión.';
      /** La fila de carga de la tarjeta: los contadores (cada uno abre su lista). El nivel va al pie, a la derecha. */
      function loadRow(p) {
        if (!p.active) return null;
        if (!linked(p)) return h('div', { class: 'pp-loadrow' }, h('span', { class: 'pp-unlinked', title: UNLINKED_HINT }, icon('plug', 13), 'Sin vincular a Gestión'));
        const r = loadOf(p.id);
        if (!r || !teamLoad || !teamLoad.refreshed_at) {
          return h('div', { class: 'pp-loadrow' }, h('span', { class: 'pp-unlinked', title: teamLoad && teamLoad.note ? teamLoad.note : '' }, icon('clock', 13),
            teamLoad && teamLoad.refreshing ? 'Leyendo su carga en Gestión…' : teamLoad && teamLoad.available === false ? 'Sin conector de Gestión' : 'Carga sin leer todavía'));
        }
        return h('div', { class: 'pp-loadrow' }, TM.teamLoad.counters(r, (kind) => openPerson(p.id, kind)));
      }
      const byId = (id) => people.find((p) => p.id === id) || null;
      const pending = () => assignments.filter((a) => a.status === 'proposed');

      /* ---------- lista ---------- */
      function card(p) {
        return h('div', { class: 'pp-card' + (p.active ? '' : ' off'), role: 'button', tabindex: '0', title: 'Ver la ficha de ' + p.name, onclick: () => openPerson(p.id),
          onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); openPerson(p.id); } } },
          h('div', { class: 'pp-top' }, av(p),
            h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'pp-name ellipsis' }, p.name), h('div', { class: 'pp-role ellipsis' }, p.role || (p.gestion_id ? 'Técnico de Gestión' : 'Sin cargo'))),
            levelBadge(p)),
          h('div', { class: 'pp-skills' }, topSkills(p, 3).length ? topSkills(p, 3).map(skillChip) : h('span', { class: 'muted small' }, 'Sin habilidades todavía')),
          loadRow(p),
          h('div', { class: 'pp-foot' }, todayTag(p),
            !p.agent_visible ? h('span', { class: 'pp-hid', title: 'Oculta a los agentes' }, icon('eyeoff', 14)) : null,
            !p.active ? ui.badge('Inactiva') : null,
            p.active && TM.teamLoad ? TM.teamLoad.level(loadOf(p.id), { prefix: true }) : null));
      }

      const sumBox = h('div', { class: 'team-sum' });
      const toolsBox = h('div', { class: 'pp-tools' });
      const listBox = h('div');
      const SORTS = [['name', 'Por nombre'], ['load_desc', 'Más carga primero'], ['load_asc', 'Menos carga primero']];
      const FILTERS = [['', 'Toda la carga'], ['saturada', 'Saturada'], ['alta', 'Alta'], ['media', 'Media'], ['baja', 'Baja'], ['unlinked', 'Sin vincular']];
      function paintList() {
        const live = people.filter((p) => p.active);
        const here = live.filter((p) => p.today && p.today.state === 'available').length;
        const away = live.filter((p) => p.today && p.today.state === 'absent').length;
        const rows = live.map((p) => loadOf(p.id)).filter((r) => r && r.linked);
        const open = rows.reduce((n, r) => n + (r.counts.tickets || 0), 0);
        const high = rows.filter((r) => r.level === 'saturada' || r.level === 'alta').length;
        const pill = (n, label, title) => h('span', { class: 'team-pill', title: title || null }, h('b', null, String(n)), label);
        const known = teamLoad && teamLoad.refreshed_at;
        sumBox.replaceChildren(pill(live.length, live.length === 1 ? 'persona' : 'personas'), pill(here, 'están hoy'), away ? pill(away, away === 1 ? 'ausente' : 'ausentes') : null,
          known && rows.length ? pill(open, open === 1 ? 'incidencia del equipo' : 'incidencias del equipo', 'Abiertas en Gestión y asignadas a personas del equipo (sin las de nadie ni las de externos)') : null,
          known && high ? pill(high, 'con carga alta', 'Nivel Alta o Saturada') : null);
        toolsBox.replaceChildren(sumBox, h('span', { class: 'grow' }),
          ui.select(FILTERS, levelFilter, { onchange: (v) => { levelFilter = v; paintList(); } }),
          ui.select(SORTS, sortBy, { onchange: (v) => { sortBy = v; paintList(); } }),
          TM.teamLoad ? TM.teamLoad.stamp(teamLoad, () => reload()) : null);
        const nq = q.trim().toLowerCase();
        const match = (p) => !nq || [p.name, p.role, p.level, ...(p.skills || []).map((s) => s.name), ...(p.clients || [])].some((x) => String(x || '').toLowerCase().includes(nq));
        const byLevel = (p) => {
          if (!levelFilter) return true;
          if (levelFilter === 'unlinked') return p.active && !linked(p);
          const r = loadOf(p.id);
          return !!r && r.level === levelFilter;
        };
        const score = (p) => { const r = loadOf(p.id); return r && r.score != null ? r.score : null; };
        let shown = people.filter(match).filter(byLevel);
        if (sortBy !== 'name') {
          const dir = sortBy === 'load_desc' ? -1 : 1;
          // Sin datos (o sin vincular) siempre al final; a igual carga, por nombre.
          shown = shown.slice().sort((a, b) => { const x = score(a), y = score(b); return (x == null) - (y == null) || (x == null ? 0 : dir * (x - y)) || a.name.localeCompare(b.name, 'es'); });
        }
        if (!people.length) {
          listBox.replaceChildren(ui.empty('Todavía no hay nadie en el equipo humano', admin ? 'Trae a los técnicos de Gestión con un clic o añade a cada persona a mano.' : 'Un administrador puede añadir al equipo.',
            { icon: 'person', action: admin ? h('div', { class: 'row', style: 'gap:8px;justify-content:center' }, ui.btn('Traer de Gestión', { primary: true, icon: 'download', onclick: importAll }), ui.btn('Añadir persona', { icon: 'plus', onclick: () => edit(null) })) : null }));
          return;
        }
        listBox.replaceChildren(shown.length ? h('div', { class: 'pp-grid' }, shown.map(card))
          : levelFilter && !nq ? ui.empty('Nadie con ese nivel de carga', 'Prueba con otro filtro.', { icon: 'filter' })
            : ui.empty('Nadie coincide con «' + q.trim() + '»', 'Prueba con un nombre, una habilidad o un cliente.', { icon: 'search' }));
      }

      /* ---------- sugerencias ---------- */
      const sugBox = h('div', { class: 'col', style: 'gap:16px' });
      function paintSug() {
        const kind = ui.select(KIND_OPTS, lastQuery.kind, { onchange: (v) => { lastQuery.kind = v; paintSug(); } });
        const ref = ui.input({ value: lastQuery.ref, placeholder: lastQuery.kind === 'ticket' ? 'Número, p. ej. 18615' : 'Número en Gestión' });
        const extra = lastQuery.kind === 'ticket' ? null : {
          title: ui.input({ value: lastQuery.title, placeholder: 'De qué va' }),
          categories: ui.input({ value: lastQuery.categories, placeholder: 'Microsoft 365, Redes' }),
          group: ui.select([['', 'Cualquiera'], ['Nivel 1', 'Nivel 1'], ['Nivel 2', 'Nivel 2'], ['Nivel 3', 'Nivel 3']], lastQuery.group),
          client: ui.input({ value: lastQuery.client, placeholder: 'Cliente' }),
        };
        const out = h('div');
        const run = async () => {
          lastQuery = { ...lastQuery, ref: ref.value.trim().replace(/^#/, ''), ...(extra ? { title: extra.title.value.trim(), categories: extra.categories.value.trim(), group: extra.group.value, client: extra.client.value.trim() } : { title: '' }) };
          if (lastQuery.kind === 'ticket' && !/^\d+$/.test(lastQuery.ref)) { out.replaceChildren(ui.notice('Escribe el número de la incidencia en Gestión.', 'warn')); return; }
          out.replaceChildren(ui.loading(lastQuery.kind === 'ticket' ? 'Leyendo la incidencia en Gestión…' : 'Puntuando al equipo…'));
          try {
            lastResult = await api('people/suggest', { method: 'POST', body: lastQuery });
            out.replaceChildren(resultView(lastResult, lastQuery, reload));
          } catch (e) { lastResult = null; out.replaceChildren(ui.notice(e.message, 'bad', { icon: 'flag' })); }
        };
        ref.onkeydown = (e) => { if (e.key === 'Enter') run(); };
        if (lastResult) out.replaceChildren(resultView(lastResult, lastQuery, reload));
        const ask = ui.card({ title: '¿A quién se lo doy?', icon: 'person', sub: 'Para una incidencia basta su número: Teamit la lee en Gestión. Para un proyecto o una tarea, di de qué va.',
          body: h('div', { class: 'col', style: 'gap:12px' },
            h('div', { class: 'pp-ask' }, ui.field('Qué es', kind), ui.field('Número', ref),
              extra ? ui.field('De qué va', extra.title) : null, extra ? ui.field('Categorías', extra.categories) : null,
              extra ? ui.field('Nivel', extra.group) : null, extra ? ui.field('Cliente', extra.client) : null,
              h('div', { class: 'pp-ask-go' }, ui.btn('Sugerir', { primary: true, icon: 'spark', onclick: run }))),
            out) });

        const pend = pending();
        const pendCard = ui.card({ title: 'Pendientes de tu «sí»', icon: 'shield', sub: 'Nada se cambia en Gestión hasta que un administrador lo aprueba.',
          body: pend.length ? h('div', { class: 'list' }, pend.map((a) => h('div', { class: 'li' },
            av({ name: a.person_name }, 'sm'),
            h('div', { class: 'grow', style: 'min-width:0' },
              h('div', { class: 'ellipsis' }, 'Dar ' + KIND[a.kind] + ' ', h('b', null, a.ref), a.title ? ' · ' + a.title : '', ' a ', h('b', null, a.person_name)),
              h('div', { class: 'muted small ellipsis' }, [a.reason, 'propuesta por ' + a.created_by + ' ' + TM.ago(a.created_at)].filter(Boolean).join(' · '))),
            admin ? ui.btn('Sí, asignar', { small: true, primary: true, onclick: () => approve(a) }) : null,
            ui.btn('Descartar', { small: true, ghost: true, onclick: () => dismiss(a) }))))
            : h('div', { class: 'muted' }, 'No hay asignaciones esperando.') });

        const doneList = assignments.filter((a) => a.status !== 'proposed').slice(0, 8);
        const STATUS = { applied: ['Asignada', 'ok'], failed: ['Falló', 'bad'], dismissed: ['Descartada', ''], running: ['Haciéndose', 'warn'] };
        const doneCard = doneList.length ? ui.card({ title: 'Hecho hace poco', icon: 'check', body: h('div', { class: 'list' }, doneList.map((a) => h('div', { class: 'li' },
          h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, KIND[a.kind].replace(/^./, (c) => c.toUpperCase()) + ' ' + a.ref + ' → ' + a.person_name),
            a.error ? h('div', { class: 'small ellipsis', style: 'color:var(--bad)' }, a.error) : h('div', { class: 'muted small' }, (a.decided_by || '') + ' ' + TM.ago(a.decided_at))),
          ui.badge(...(STATUS[a.status] || [a.status, '']), { dot: true })))) }) : null;
        sugBox.replaceChildren(h('div', { class: 'pp-sug' }, ask, h('div', { class: 'col', style: 'gap:16px;min-width:0' }, pendCard, doneCard)));
      }

      async function approve(a) {
        if (!(await TM.confirm('Se cambiará en Gestión el técnico de ' + KIND[a.kind] + ' ' + a.ref + ' a ' + a.person_name + '. Lo hace Gestión con tu cuenta.', { title: '¿Asignar en Gestión?', ok: 'Sí, asignar' }))) return;
        try {
          const r = await api('people/assignments/' + a.id + '/approve', { method: 'POST' });
          TM.toast(r.status === 'applied' ? 'Asignada en Gestión' : 'Gestión no lo aceptó: ' + (r.error || 'error'), { kind: r.status === 'applied' ? 'ok' : 'bad' });
        } catch (e) { bad(e); }
        await reload();
      }
      async function dismiss(a) {
        try { await api('people/assignments/' + a.id + '/dismiss', { method: 'POST' }); TM.toast('Descartada', { kind: 'ok' }); } catch (e) { bad(e); }
        await reload();
      }

      /* ---------- ficha ---------- */
      function openPerson(id, kind) {
        openKind = kind || 'tickets';
        const p = byId(id);
        if (!p) { TM.toast('No encuentro a esa persona', { kind: 'bad' }); return; }
        const acts = [];
        if (admin) {
          acts.push(ui.btn('Editar', { small: true, icon: 'edit', onclick: () => edit(byId(id)) }));
          acts.push(ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, [
            { label: 'Volver a leer de Gestión', icon: 'refresh', run: () => refresh(id) },
            { label: 'Borrar', icon: 'trash', danger: true, run: () => remove(byId(id)) },
          ]) }));
        }
        drawerCtx = TM.drawer({ title: p.name, sub: p.role, actions: acts, width: 'min(560px, 92vw)', render: (body) => paintPerson(body, id),
          onclose: () => { openId = null; drawerCtx = null; if (location.hash.startsWith('#/personas/') && location.hash !== '#/personas/sugerencias') history.replaceState(null, '', '#/personas'); } });
        openId = id;
        const hash = '#/personas/' + encodeURIComponent(id);
        if (location.hash !== hash) history.replaceState(null, '', hash);
      }

      async function paintPerson(body, id) {
        let p = byId(id);
        if (!p) { body.replaceChildren(ui.empty('Esta persona ya no está', null, { icon: 'person' })); return; }
        body.replaceChildren(ui.loading());
        try { p = await api('people/' + encodeURIComponent(id)); } catch (e) { body.replaceChildren(ui.notice(e.message, 'bad')); return; }
        const a = p.availability || { days: [], absences: [] };
        const nodes = [];
        nodes.push(h('div', { class: 'pp-hero' }, av(p, 'lg'),
          h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'row wrap', style: 'gap:6px' }, levelBadge(p), todayTag(p), TM.teamLoad ? TM.teamLoad.level(loadOf(p.id), { prefix: true }) : null,
            p.agent_visible ? ui.badge('Visible para los agentes', '', { title: 'Los agentes la tienen en cuenta' }) : ui.badge('Oculta a los agentes', 'warn')),
          h('div', { class: 'muted small', style: 'margin-top:6px' }, p.today ? p.today.label : ''))));

        // Carga ahora en Gestión: sus incidencias, proyectos, tareas y velas (con enlace a cada una).
        if (TM.teamLoad && p.active) {
          const loadBox = h('div');
          TM.teamLoad.detail(loadBox, id, openKind, { onTab: (k) => { openKind = k; }, stamp: false });
          nodes.push(ui.card({ title: 'Carga ahora en Gestión', icon: 'board', right: TM.teamLoad.stamp(teamLoad, () => reload()), body: loadBox }));
        }

        const user = p.user_id && users ? users.find((u) => u.id === p.user_id) : null;
        nodes.push(ui.card({ title: 'Ficha', icon: 'person', body: ui.kv([
          ['Cargo', p.role || '—'], ['Correo', p.email || '—'],
          ['En Gestión', p.gestion_id ? (p.gestion_name || p.name) + ' · técnico ' + p.gestion_id : 'Sin enlazar (no se le puede asignar desde aquí)'],
          ['Cuenta de Teamit', p.user_id ? (user ? user.username : 'Sí') : 'No tiene'],
          ['Idiomas', (p.languages || []).join(', ') || '—'],
          ['Certificaciones', (p.certifications || []).join(', ') || '—'],
          ['Clientes que conoce', (p.clients || []).join(', ') || '—'],
          ['Horario', a.days.map((d) => DAYS[d]).join(' ') + (a.from && a.to ? ' · ' + a.from + '–' + a.to : '')],
        ]) }));

        nodes.push(ui.card({ title: 'Habilidades', icon: 'spark', right: admin ? ui.btn('De Gestión', { small: true, ghost: true, icon: 'plus', title: 'Elegir entre las categorías de Gestión', onclick: () => pickCategories(p) }) : null,
          body: h('div', { class: 'col', style: 'gap:10px' },
            (p.skills || []).length ? h('div', { class: 'pp-skills wrap' }, p.skills.map(skillChip)) : h('div', { class: 'muted' }, 'Sin habilidades todavía.'),
            (p.suggested_skills || []).length ? h('div', { class: 'col', style: 'gap:6px' }, h('div', { class: 'lbl' }, 'Gestión sugiere'),
              h('div', { class: 'pp-skills wrap' }, p.suggested_skills.map((s) => h('span', { class: 'pp-skill g' }, s.name, h('span', { class: 'lv' }, SKILL[s.level] + ' · ' + s.count),
                admin ? h('button', { class: 'pp-add', type: 'button', title: 'Añadir a su ficha', onclick: () => addSkills(p, [s]) }, icon('plus', 12)) : null)))) : null) }));

        const ups = (a.absences || []).filter((x) => x.to >= new Date().toISOString().slice(0, 10));
        if (ups.length) nodes.push(ui.card({ title: 'Ausencias', icon: 'calendar', body: h('div', { class: 'list' }, ups.map((x) => h('div', { class: 'li' }, icon('calendar', 14),
          h('div', { class: 'grow' }, TM.date(new Date(x.from + 'T12:00').getTime()) + (x.to !== x.from ? ' – ' + TM.date(new Date(x.to + 'T12:00').getTime()) : '')), h('span', { class: 'muted small' }, x.reason || '')))) }));

        if (admin && p.notes) nodes.push(ui.card({ title: 'Notas', icon: 'lock', sub: 'Solo las ven los administradores' + (p.agent_visible ? ' y los agentes.' : '.'), body: h('div', { class: 'selectable pp-notes' }, p.notes) }));

        const ins = p.insights;
        const insBody = h('div', { class: 'col', style: 'gap:12px' });
        if (!ins) insBody.append(h('div', { class: 'muted' }, p.gestion_id || p.gestion_name ? 'Aún no se ha leído su historial.' : 'Enlázala con su técnico de Gestión para ver lo que ha resuelto.'));
        else {
          if (ins.error) insBody.append(ui.notice('La última lectura falló: ' + ins.error, 'warn'));
          insBody.append(h('div', { class: 'grid g3' }, ui.stat('Resueltas', String(ins.resolved ?? 0), 'en ' + ins.months + ' meses'), ui.stat('Abiertas', String(ins.open ?? 0), 'ahora'), ui.stat('Nivel típico', ins.typical_level || '—')));
          const bars = (title, list) => (list || []).length ? h('div', { class: 'col', style: 'gap:6px' }, h('div', { class: 'lbl' }, title),
            ...list.slice(0, 6).map((c) => h('div', { class: 'pp-bar' }, h('span', { class: 'ellipsis' }, c.name), ui.bar(c.count / list[0].count), h('span', { class: 'muted small' }, String(c.count))))) : null;
          insBody.append(bars('Lo que más resuelve', ins.categories), bars('Clientes que más lleva', ins.clients));
        }
        nodes.push(ui.card({ title: 'Lo que dice Gestión', icon: 'activity', sub: ins ? 'Leído ' + TM.ago(ins.refreshed_at) : '', right: admin && (p.gestion_id || p.gestion_name) ? ui.btn('Refrescar', { small: true, ghost: true, icon: 'refresh', onclick: () => refresh(id) }) : null, body: insBody }));

        const workBox = h('div', { class: 'muted' }, 'Busca incidencias abiertas sin asignar que encajan con lo que sabe.');
        nodes.push(ui.card({ title: 'Cosas que puede hacer', icon: 'board', right: ui.btn('Buscar en Gestión', { small: true, icon: 'search', onclick: () => findWork(p, workBox) }), body: workBox }));
        body.replaceChildren(...nodes);
      }

      async function findWork(p, box) {
        box.replaceChildren(ui.loading('Buscando en Gestión…'));
        try {
          const r = await api('people/' + encodeURIComponent(p.id) + '/work');
          if (!r.items.length) { box.replaceChildren(h('div', { class: 'muted' }, 'De ' + r.scanned + ' sin asignar, ninguna encaja con su ficha.')); return; }
          box.replaceChildren(h('div', { class: 'list' }, r.items.map((it) => h('div', { class: 'li' },
            h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, h('b', null, '#' + it.ticket.id + ' '), it.ticket.subject),
              h('div', { class: 'muted small ellipsis' }, [it.ticket.client, it.ticket.group, it.fit.reasons.slice(0, 2).join('; ')].filter(Boolean).join(' · '))),
            h('span', { class: 'muted small' }, String(it.fit.score)),
            p.gestion_id ? ui.btn('Asignar', { small: true, onclick: () => assignTo({ ...it.fit, name: p.name }, { kind: 'ticket', ref: it.ticket.id, title: it.ticket.subject }, reload) }) : null))));
        } catch (e) { box.replaceChildren(ui.notice(e.message, 'bad')); }
      }

      async function refresh(id) {
        TM.toast('Leyendo su historial en Gestión…');
        try { await api('people/' + encodeURIComponent(id) + '/insights', { method: 'POST', body: {} }); TM.toast('Actualizado', { kind: 'ok' }); } catch (e) { bad(e); }
        await reload();
      }

      async function addSkills(p, list) {
        const skills = [...(p.skills || [])];
        for (const s of list) if (!skills.some((x) => x.name.toLowerCase() === s.name.toLowerCase())) skills.push({ name: s.name, level: s.level, source: s.source || 'manual' });
        try { await api('people/' + encodeURIComponent(p.id), { method: 'PATCH', body: { skills } }); TM.toast('Habilidades guardadas', { kind: 'ok' }); } catch (e) { bad(e); }
        await reload();
      }

      async function pickCategories(p) {
        const box = h('div', null, ui.loading('Pidiendo las categorías a Gestión…'));
        const level = ui.select(Object.entries(SKILL), 'intermedio');
        let chosen = [];
        api('people/categories').then((r) => {
          const have = new Set((p.skills || []).map((s) => s.name.toLowerCase()));
          const cats = (r.categories || []).filter((c) => !have.has(c.toLowerCase()));
          if (!cats.length) { box.replaceChildren(ui.notice(r.missing ? r.missing.reason : 'Ya tiene todas las categorías de Gestión.', r.missing ? 'warn' : '')); return; }
          box.replaceChildren(h('div', { class: 'pp-cats' }, ui.chips(cats.map((c) => ({ id: c, label: c })), [], (v) => { chosen = v; }, { multi: true })));
        }).catch((e) => box.replaceChildren(ui.notice(e.message, 'bad')));
        const ok = await TM.modal({ title: 'Habilidades de Gestión', sub: 'Elige las categorías que domina ' + p.name + '.', wide: true,
          body: h('div', { class: 'col', style: 'gap:12px' }, box, ui.field('Con nivel', level)),
          actions: [{ label: 'Añadir', primary: true, run: () => { if (!chosen.length) throw new Error('Elige al menos una'); return true; } }] });
        if (ok === true) await addSkills(p, chosen.map((name) => ({ name, level: level.value, source: 'gestion' })));
      }

      /* ---------- editar ---------- */
      const parseDays = (t) => [...new Set(String(t || '').toUpperCase().split(/[\s,]+/).map((x) => DAYS.indexOf(x)).filter((d) => d >= 1))];
      const parseAbsences = (t) => String(t || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
        const m = /^(\d{4}-\d{2}-\d{2})(?:\s+(?:a\s+)?(\d{4}-\d{2}-\d{2}))?\s*(.*)$/.exec(l);
        if (!m) throw new Error('Ausencia no válida: «' + l + '». Usa AAAA-MM-DD AAAA-MM-DD motivo');
        return { from: m[1], to: m[2] || m[1], reason: m[3] };
      });
      async function edit(p) {
        if (admin && !users) users = await api('users').catch(() => []);
        const a = (p && p.availability) || { days: [1, 2, 3, 4, 5], from: '', to: '', absences: [] };
        const v = await TM.form({ title: p ? 'Editar a ' + p.name : 'Nueva persona', ok: p ? 'Guardar' : 'Añadir', wide: true, fields: [
          { name: 'name', label: 'Nombre', value: p ? p.name : '', required: true, placeholder: 'Ana López' },
          { name: 'role', label: 'Cargo', value: p ? p.role : '', placeholder: 'Técnica de sistemas' },
          { name: 'email', label: 'Correo', value: p ? p.email : '' },
          { name: 'level', label: 'Nivel técnico', type: 'select', options: LEVELS, value: p ? p.level : '' },
          { name: 'skills', label: 'Habilidades', type: 'textarea', rows: 4, value: p ? (p.skills || []).map((s) => s.name + ' ' + s.level).join('\n') : '', placeholder: 'Microsoft 365 avanzado\nRedes intermedio\nIntune', hint: 'Una por línea, con su nivel al final: básico, intermedio, avanzado o experto.' },
          { name: 'certifications', label: 'Certificaciones', value: p ? (p.certifications || []).join(', ') : '', placeholder: 'MS-102, NSE4' },
          { name: 'clients', label: 'Clientes que conoce bien', value: p ? (p.clients || []).join(', ') : '', placeholder: 'Separados por comas' },
          { name: 'languages', label: 'Idiomas', value: p ? (p.languages || []).join(', ') : '', placeholder: 'Español, inglés' },
          { name: 'days', label: 'Días que trabaja', value: a.days.map((d) => DAYS[d]).join(' '), hint: 'L M X J V S D' },
          { name: 'hours', label: 'Horario', value: a.from && a.to ? a.from + '-' + a.to : '', placeholder: '08:00-17:00' },
          { name: 'absences', label: 'Vacaciones y ausencias', type: 'textarea', rows: 3, value: (a.absences || []).map((x) => x.from + (x.to !== x.from ? ' ' + x.to : '') + (x.reason ? ' ' + x.reason : '')).join('\n'), placeholder: '2026-12-24 2027-01-06 Vacaciones', hint: 'Una por línea: desde, hasta (opcional) y motivo.' },
          { name: 'notes', label: 'Notas', type: 'textarea', rows: 3, value: p ? p.notes || '' : '', placeholder: 'Prefiere tareas presenciales. Está aprendiendo Azure.', hint: 'Solo las ven los administradores y, si la dejas visible, los agentes.' },
          { name: 'user_id', label: 'Cuenta de Teamit', type: 'select', options: [['', 'No tiene'], ...(users || []).map((u) => [u.id, u.username])], value: p ? p.user_id || '' : '' },
          { name: 'gestion_id', label: 'Técnico en Gestión (id)', value: p ? p.gestion_id : '', hint: 'Se rellena solo con «Traer de Gestión».' },
          { name: 'gestion_name', label: 'Nombre en Gestión', value: p ? p.gestion_name : '' },
          { name: 'agent_visible', label: '', type: 'checkbox', check: 'Visible para los agentes', value: p ? p.agent_visible : true },
          { name: 'active', label: '', type: 'checkbox', check: 'En el equipo (si no, no se le sugiere nada)', value: p ? p.active : true },
        ], submit: (b) => {
          const hm = /^(\d{2}:\d{2})\s*[-–a]+\s*(\d{2}:\d{2})$/.exec(b.hours || '');
          if (b.hours && !hm) throw new Error('El horario va así: 08:00-17:00');
          const body = { ...b, availability: { days: parseDays(b.days), from: hm ? hm[1] : '', to: hm ? hm[2] : '', absences: parseAbsences(b.absences) } };
          delete body.days; delete body.hours; delete body.absences;
          return p ? api('people/' + encodeURIComponent(p.id), { method: 'PATCH', body }) : api('people', { method: 'POST', body });
        } });
        if (!v) return;
        TM.toast(p ? 'Guardado' : v.name + ' ya está en el equipo', { kind: 'ok' });
        await reload();
        if (!p && v.id) openPerson(v.id);
      }

      async function remove(p) {
        if (!p || !(await TM.confirm('Se borra su ficha y lo que se sabía de Gestión. En Gestión no cambia nada.', { title: '¿Borrar a ' + p.name + '?', ok: 'Borrar', danger: true }))) return;
        try { await api('people/' + encodeURIComponent(p.id), { method: 'DELETE' }); TM.toast(p.name + ' borrada', { kind: 'ok' }); TM.closeDrawer(); } catch (e) { bad(e); }
        await reload();
      }

      async function importAll() {
        TM.toast('Pidiendo los técnicos a Gestión…');
        try {
          const r = await api('people/import', { method: 'POST', body: {} });
          TM.toast(r.technicians + ' técnicos en Gestión: ' + r.created + ' nuevos, ' + r.linked + ' enlazados', { kind: 'ok' });
        } catch (e) { bad(e); }
        await reload();
      }

      async function reload() {
        try { await load(); } catch (e) { bad(e); return; }
        paint();
        if (openId && drawerCtx) paintPerson(drawerCtx.body, openId);
      }

      /* ---------- pantalla ---------- */
      const body = h('div', { class: 'pp-body' });
      const tabsBox = h('div');
      function paint() {
        tabsBox.replaceChildren(ui.tabs([{ id: 'personas', label: 'Personas', count: people.filter((p) => p.active).length }, { id: 'sugerencias', label: 'Sugerencias', count: pending().length || '' }], tab,
          (id) => { tab = id; history.replaceState(null, '', id === 'sugerencias' ? '#/personas/sugerencias' : '#/personas'); paint(); }));
        if (tab === 'personas') { paintList(); body.replaceChildren(toolsBox, listBox); } else { paintSug(); body.replaceChildren(sugBox); }
      }

      try { await load(); } catch (e) { root.replaceChildren(ui.head('Personas'), ui.notice(e.message, 'bad')); return; }
      const search = h('label', { class: 'team-search' }, icon('search', 15),
        h('input', { placeholder: 'Buscar persona o habilidad', 'aria-label': 'Buscar persona, habilidad o cliente', oninput: (e) => { q = e.target.value; if (tab !== 'personas') { tab = 'personas'; paint(); } else paintList(); } }));
      const tools = [search];
      if (admin) tools.push(ui.btn('Traer de Gestión', { icon: 'download', title: 'Trae los técnicos de Gestión y los enlaza con su ficha', onclick: importAll }), ui.btn('Persona', { primary: true, icon: 'plus', onclick: () => edit(null) }));
      root.replaceChildren(ui.head('Personas', 'Tu equipo humano: qué sabe cada uno, su nivel, lo que tiene abierto en Gestión y si está hoy. Los agentes lo tienen en cuenta para sugerir a quién dar cada cosa.', tools), tabsBox, body);
      paint();
      if (param && param !== 'sugerencias') openPerson(param);

      ctx.onChange(reload);
      ctx.poll(reload, 60000);
      return () => { if (drawerCtx) TM.closeDrawer(true); };
    },
  });
})();
