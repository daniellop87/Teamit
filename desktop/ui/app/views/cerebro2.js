// «Cerebro» 2: el mapa de agentes («Qué le afecta», «Prompt completo», «Lo usan»), los ajustes por agente, los
// borradores (Activar / Deshacer), los ensayos con casos de prueba y las métricas por versión. Lo usa views/cerebro.js
// (TM.cerebro2); aquí no se registra ninguna vista.
(function () {
  const { h, ui, api, icon } = TM;
  const nf = (n) => Number(n || 0).toLocaleString('es-ES');
  const usd = (n) => Number(n || 0).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 4 }) + ' USD';
  const day = (ms) => (ms ? new Date(ms).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) : '—');
  const MODEL = { default: 'Por defecto', haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus' };
  const EFFORT = { default: 'Por defecto', low: 'Bajo', medium: 'Medio', high: 'Alto' };
  const MODE = { demanda: 'Bajo demanda', siempre: 'Siempre' };

  /* ---------- el mapa (se pide una vez por visita a la pantalla) ---------- */
  let mapCache = null;
  const loadMap = (fresh) => { if (!mapCache || fresh) mapCache = api('cerebro/map' + (fresh ? '?fresh=1' : '')).catch((e) => { mapCache = null; throw e; }); return mapCache; };
  const resetMap = () => { mapCache = null; };

  /** «Lo usan»: a qué agentes llega un bloque (del mapa de verdad). */
  function usedBy(blockId, go) {
    const box = h('div', { class: 'cb-what' }, h('b', null, 'Lo usan: '), h('span', { class: 'muted' }, 'calculando…'));
    loadMap().then((m) => {
      const list = m.used_by[blockId] || [];
      const why = (m.unused.find((u) => u.id === blockId) || {}).why;
      box.replaceChildren(h('b', null, 'Lo usan: '), list.length
        ? h('span', { class: 'cb-chips' }, list.map((e) => h('button', { class: 'cb-chip', type: 'button', title: 'Ver en el mapa', onclick: () => go('mapa', e.id) }, e.name)))
        : h('span', { class: 'muted' }, why ? 'nadie con los datos de ejemplo. ' + why : 'nadie con los datos de ejemplo.'));
    }).catch(() => box.replaceChildren(h('b', null, 'Lo usan: '), h('span', { class: 'muted' }, 'no se pudo calcular ahora.')));
    return box;
  }

  /* ---------- ajustes por agente ---------- */
  function settingsSummary(s) {
    if (!s) return 'Sin ajustes';
    return [MODEL[s.model] + (s.model === 'default' ? ' (modelo)' : ''), 'esfuerzo ' + EFFORT[s.effort].toLowerCase(), s.tools ? s.tools.length + ' herramientas elegidas' : 'todas sus herramientas', s.max_usd ? 'tope ' + usd(s.max_usd) + ' por tarea' : 'tope global'].join(' · ');
  }

  async function settingsModal(key, after) {
    const d = await api('cerebro/settings/' + encodeURIComponent(key));
    const s = d.settings;
    const model = ui.select(d.models.map((m) => [m, MODEL[m]]), s.model);
    const effort = ui.select(d.efforts.map((m) => [m, EFFORT[m]]), s.effort);
    const max = ui.input({ type: 'number', value: s.max_usd ?? '', placeholder: 'Global: ' + d.cap_usd + ' USD', step: '0.05', min: '0.01', max: String(d.cap_usd) });
    // Las herramientas de conectores llegados después de guardar la lista entran (salen marcadas): la lista solo manda sobre los que conocía.
    const known = s.tools && Array.isArray(s.known) ? new Set(s.known) : null;
    const chosen = new Set(s.tools ? [...s.tools, ...d.available_tools.filter((t) => known && !known.has(t.connector_id)).map((t) => t.key)] : d.available_tools.map((t) => t.key));
    let restrict = !!s.tools;
    const byConn = {};
    for (const t of d.available_tools) (byConn[t.connector] ||= []).push(t);
    const list = h('div', { class: 'cb-toollist' });
    const open = new Set();
    const paintList = () => {
      list.querySelectorAll('details').forEach((x) => (x.open ? open.add(x.dataset.c) : open.delete(x.dataset.c)));
      list.replaceChildren(...Object.entries(byConn).map(([conn, tools]) => h('details', { class: 'cb-tg', 'data-c': conn, open: open.has(conn) || null },
        h('summary', null, h('b', null, conn), h('span', { class: 'muted small' }, ' · ' + tools.filter((t) => chosen.has(t.key)).length + ' de ' + tools.length)),
        h('div', { class: 'cb-tgl' }, tools.map((t) => {
          const c = h('input', { type: 'checkbox', disabled: !restrict });
          c.checked = chosen.has(t.key);
          c.onchange = () => { c.checked ? chosen.add(t.key) : chosen.delete(t.key); paintList(); };
          return h('label', { class: 'check cb-tcheck', title: t.description }, c, h('span', { class: 'mono small' }, t.tool), t.write ? ui.badge('cambio', 'warn', { title: 'Siempre necesita aprobación' }) : null);
        })))));
      if (!d.available_tools.length) list.append(h('div', { class: 'muted small' }, 'No hay herramientas de conectores (o todas están en «No usar»).'));
    };
    paintList();
    const restrictT = ui.toggle(restrict, (v) => { restrict = v; paintList(); });
    const ok = await TM.modal({
      title: 'Ajustes: ' + d.name, sub: 'Sin cambiar nada, todo sigue como hoy. Quedan versionados y en la auditoría.', wide: true,
      body: h('div', { class: 'col', style: 'gap:12px' },
        h('div', { class: 'cb-3col' }, ui.field('Modelo', model, 'Por defecto: el que ya usa (enrutador o el fijado en Equipo).'), ui.field('Esfuerzo', effort, 'Solo Sonnet y Opus lo admiten.'), ui.field('Tope por tarea (USD)', max, 'Nunca por encima del global (' + d.cap_usd + ' USD).')),
        h('div', { class: 'cb-sec' }, h('div', { class: 'cb-sech' }, h('h3', null, 'Herramientas permitidas'), h('label', { class: 'row', style: 'gap:8px' }, h('span', { class: 'small muted' }, 'Restringir'), restrictT)),
          h('div', { class: 'muted small' }, 'Solo quita: nunca da una herramienta nueva. Los cambios en sistemas reales siguen necesitando aprobación y los bloques de seguridad no cambian.'), list)),
      actions: [{ label: 'Guardar ajustes', primary: true, run: async () => {
        const body = { model: model.value, effort: effort.value, max_usd: max.value === '' ? null : Number(max.value), tools: restrict ? [...chosen] : null };
        const note = await TM.ask('Por qué los cambias', { title: 'Guardar ajustes', placeholder: 'p. ej. las vigilancias van bien con Haiku' });
        if (note == null) return false;
        return api('cerebro/settings/' + encodeURIComponent(key), { method: 'PUT', body: { ...body, note } });
      } }],
    });
    if (ok) { TM.toast('Ajustes guardados: se aplican desde la próxima tarea', { kind: 'ok' }); resetMap(); after && after(); }
  }

  /* ---------- métricas por versión ---------- */
  function metricsTable(m) {
    if (!m.versions.length) return h('div', { class: 'muted small' }, 'Todavía no hay avisos ni ejecuciones etiquetados con una versión de esto (se etiquetan desde esta versión de Teamit).');
    const num = (n, of) => h('td', { class: 'num' }, of ? nf(n) : '—');
    const dates = (x) => h('td', { class: 'small muted' }, x.n ? day(x.from) + ' – ' + day(x.to) : '—');
    const name = (v) => h('td', null, h('div', { class: 'row', style: 'gap:6px' }, h('span', { title: v.note || '' }, v.label), v.active ? ui.badge('Activa', 'ok') : null));
    const table = (heads, rows) => h('div', { class: 'cb-tablewrap' }, h('table', { class: 'table cb-mt' },
      h('thead', null, h('tr', null, heads.map(([t, tip]) => h('th', { class: t === 'Versión' || t === 'Fechas' ? '' : 'num', title: tip || null }, t)))),
      h('tbody', null, rows)));
    const withAvisos = m.versions.filter((v) => v.avisos.n);
    const withTickets = m.versions.filter((v) => v.tickets.n);
    return h('div', { class: 'col', style: 'gap:12px' },
      withAvisos.length ? h('div', { class: 'col', style: 'gap:6px' }, h('h3', { class: 'small' }, 'Avisos de las vigilancias'),
        table([['Versión'], ['N', 'Avisos creados con esta versión'], ['Aceptados'], ['Descartados'], ['Pospuestos'], ['Solos', 'Se resolvieron solos'], ['Retirados IA', 'Retirados por la IA'], ['Deshechos', '«Deshacer» de una retirada de la IA'], ['Pendientes'], ['Fechas']],
          withAvisos.map((v) => h('tr', { class: v.active ? 'cb-on' : '' }, name(v), h('td', { class: 'num' }, nf(v.avisos.n)), num(v.avisos.accepted, 1), num(v.avisos.dismissed, 1), num(v.avisos.snoozed, 1), num(v.avisos.resolved_self, 1), num(v.avisos.resolved_ia, 1), num(v.avisos.undo_ia, 1), num(v.avisos.pending, 1), dates(v.avisos))))) : null,
      withTickets.length ? h('div', { class: 'col', style: 'gap:6px' }, h('h3', { class: 'small' }, 'Ejecuciones de tickets'),
        table([['Versión'], ['N', 'Ejecuciones con esta versión'], ['Bien', 'Valoradas como buenas'], ['Mal', 'Valoradas como malas'], ['Sin valorar'], ['Fallidas'], ['Fechas']],
          withTickets.map((v) => h('tr', { class: v.active ? 'cb-on' : '' }, name(v), h('td', { class: 'num' }, nf(v.tickets.n)), num(v.tickets.good, 1), num(v.tickets.bad, 1), num(v.tickets.unrated, 1), num(v.tickets.failed, 1), dates(v.tickets))))) : null);
  }

  function compareLine(m) {
    if (!m.compare) return null;
    const pct = (a, n) => (n ? Math.round((100 * a) / n) + ' %' : '—');
    const side = (label, v) => h('div', { class: 'cb-cmp' }, h('b', null, label), v && !v.empty
      ? h('span', { class: 'small' }, 'avisos ' + nf(v.avisos.n) + ' · aceptados ' + pct(v.avisos.accepted, v.avisos.n) + ' · descartados ' + pct(v.avisos.dismissed, v.avisos.n) + ' · tickets ' + nf(v.tickets.n) + ' · bien ' + pct(v.tickets.good, v.tickets.n))
      : h('span', { class: 'muted small' }, 'sin datos todavía'));
    return h('div', { class: 'cb-cmps' }, side('Antes del último cambio', m.compare.before), side('Después', m.compare.after));
  }

  async function metricsModal(kind, id, title) {
    const m = await api('cerebro/metrics/' + kind + '/' + encodeURIComponent(id));
    await TM.modal({ title: 'Métricas por versión', sub: title + '. Cada cifra con su número de casos (N) y sus fechas: con N pequeño no saques conclusiones.', wide: true,
      body: h('div', { class: 'col', style: 'gap:12px' }, compareLine(m), metricsTable(m)), actions: [], cancelLabel: 'Cerrar' });
  }

  /* ---------- ensayo ---------- */
  function checksView(c, kind) {
    if (!c) return null;
    const b = [];
    b.push(ui.badge(c.parses ? 'Formato válido' : 'Formato roto', c.parses ? 'ok' : 'bad'));
    if (kind === 'watch') {
      b.push(ui.badge(nf(c.items) + (c.items === 1 ? ' aviso' : ' avisos')));
      b.push(ui.badge(c.fields_pct + ' % campos'));
      if (c.still_created != null) b.push(ui.badge(c.still_created ? 'Lo seguiría avisando' : 'Ya no lo avisaría', c.still_created ? 'ok' : 'warn'));
    } else {
      for (const [k, n] of Object.entries(c.blocks || {})) if (n) b.push(ui.badge(nf(n) + ' ' + k));
    }
    return h('div', { class: 'cb-badges' }, b);
  }

  function resultsView(e) {
    if (!e.results.length) return h('div', { class: 'muted small' }, e.status === 'running' ? 'Empezando…' : 'Sin resultados.');
    return h('div', { class: 'col', style: 'gap:12px' }, e.results.map((r) => r.skipped
      ? h('div', { class: 'cb-sec' }, h('b', null, r.title), h('div', { class: 'muted small' }, 'No se ensayó: ' + r.skipped))
      : h('div', { class: 'cb-sec' },
        h('div', { class: 'cb-sech' }, h('h3', { class: 'ellipsis' }, r.title), r.judge ? h('span', { class: 'small' }, icon('spark', 13), ' Juez: ', h('b', null, r.judge.better === 'igual' ? 'iguales' : r.judge.better ? 'mejor ' + (r.judge.better === 'A' ? 'la activa' : 'el borrador') : 'sin veredicto'), r.judge.why ? h('span', { class: 'muted' }, ' — ' + r.judge.why) : null) : null),
        h('div', { class: 'cb-ab' },
          h('div', { class: 'cb-abc' }, h('div', { class: 'cb-abh' }, h('b', null, 'Activa (A)'), h('span', { class: 'muted small' }, usd(r.a.usd))), checksView(r.a.checks, r.kind), h('pre', { class: 'cb-pre cb-out selectable' }, r.a.output)),
          h('div', { class: 'cb-abc' }, h('div', { class: 'cb-abh' }, h('b', null, 'Borrador (B)'), h('span', { class: 'muted small' }, usd(r.b.usd))), checksView(r.b.checks, r.kind), h('pre', { class: 'cb-pre cb-out selectable' }, r.b.output))))));
  }

  async function ensayoFlow(target, title, onActivate) {
    const pick = { judge: false };
    let prep;
    try { prep = await api('cerebro/ensayos/estimate', { method: 'POST', body: { kind: target.kind, id: target.id, judge: false } }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
    const selected = new Set(prep.cases.filter((c) => c.applicable !== false).map((c) => c.id));
    const cost = h('div', { class: 'cb-cost' });
    const refresh = async () => {
      prep = await api('cerebro/ensayos/estimate', { method: 'POST', body: { kind: target.kind, id: target.id, judge: pick.judge, case_ids: [...selected] } });
      cost.replaceChildren(h('div', null, 'Coste estimado: ', h('b', null, usd(prep.est_usd)), h('span', { class: 'muted small' }, ' · tope ' + usd(prep.cap_usd) + ' por ensayo · llevas ' + usd(prep.spent_today_usd) + ' de ' + usd(prep.day_cap_usd) + ' hoy')),
        prep.why_not ? ui.notice(prep.why_not, 'warn', { icon: 'flag' }) : null);
    };
    const judgeT = ui.toggle(false, async (v) => { pick.judge = v; await refresh(); });
    const rows = prep.cases.map((c) => {
      const box = h('input', { type: 'checkbox', disabled: c.applicable === false });
      box.checked = selected.has(c.id);
      box.onchange = async () => { box.checked ? selected.add(c.id) : selected.delete(c.id); await refresh(); };
      return h('label', { class: 'cb-case check' }, box, h('span', { class: 'grow ellipsis' }, c.title),
        h('span', { class: 'muted small' }, c.kind === 'watch' ? 'Vigilancia' : 'Ticket'),
        h('span', { class: 'muted small', title: c.tools_complete ? 'Con lo que devolvieron las herramientas' : 'Datos de herramientas incompletos' }, nf(c.tools) + ' herram.' + (c.tools_complete ? '' : ' *')),
        c.applicable === false ? ui.badge('No aplica', 'warn') : h('span', { class: 'muted small' }, usd(c.usd)));
    });
    await refresh();
    const started = await TM.modal({ title: 'Ensayar: ' + title, sub: 'Cada caso se ejecuta con la versión activa (A) y con el borrador (B), con el mismo modelo y SIN herramientas: lo que devolvieron en su día va como datos. No se usa ningún conector ni se cambia nada.', wide: true,
      body: h('div', { class: 'col', style: 'gap:12px' }, h('div', { class: 'cb-cases' }, rows),
        h('label', { class: 'row', style: 'gap:8px' }, judgeT, h('span', null, 'Juez barato (Haiku): dice cuál es mejor y por qué')), cost),
      actions: [{ label: 'Ensayar', primary: true, run: async () => {
        if (!prep.allowed) throw new Error(prep.why_not || 'No se puede ensayar');
        if (!(await TM.confirm('Gasto estimado: ' + usd(prep.est_usd) + ' (tope ' + usd(prep.cap_usd) + '). Se apunta lo que cueste de verdad.', { title: 'Confirmar el coste', ok: 'Ensayar por ' + usd(prep.est_usd) }))) return false;
        return api('cerebro/ensayos', { method: 'POST', body: { kind: target.kind, id: target.id, judge: pick.judge, case_ids: [...selected], confirm_usd: prep.est_usd } });
      } }] });
    if (!started || !started.id) return;
    const body = h('div', { class: 'col', style: 'gap:12px' }, ui.loading('Ensayando…'));
    let alive = true;
    const poll = async () => {
      if (!alive) return;
      const e = await api('cerebro/ensayos/' + started.id).catch(() => null);
      if (!e) return;
      body.replaceChildren(h('div', { class: 'row', style: 'gap:10px' }, e.status === 'running' ? h('span', { class: 'spinner' }) : ui.badge(e.status === 'done' ? 'Terminado' : 'Falló', e.status === 'done' ? 'ok' : 'bad'), h('span', { class: 'muted small' }, 'Gastado ' + usd(e.cost_usd) + ' de ' + usd(e.est_usd) + ' estimados'), e.error ? h('span', { class: 'small' }, e.error) : null), resultsView(e));
      if (e.status === 'running') setTimeout(poll, 1200);
    };
    poll();
    const act = await TM.modal({ title: 'Resultado del ensayo', sub: title, wide: true, body, actions: [{ label: 'Activar el borrador', primary: true, run: () => true }], cancelLabel: 'Cerrar' });
    alive = false;
    if (act && onActivate) await onActivate();
  }

  /* ---------- casos de prueba ---------- */
  async function casesTab(body, d, sel, go) {
    const [cases, cand] = await Promise.all([api('cerebro/cases'), api('cerebro/cases/candidates')]);
    const reload = () => go('casos', null, true);
    const save = async (from, id) => { await api('cerebro/cases', { method: 'POST', body: { from, id } }); TM.toast('Guardado como caso de prueba', { kind: 'ok' }); reload(); };
    const caseRow = (c) => h('div', { class: 'cb-hv' },
      h('span', { class: 'cb-hd' }, icon(c.kind === 'watch' ? 'bell' : 'ticket', 13)),
      h('div', { class: 'grow', style: 'min-width:0' },
        h('div', { class: 'ellipsis' }, h('b', null, c.title)),
        h('div', { class: 'muted small ellipsis' }, (c.kind === 'watch' ? 'Vigilancia' : 'Ticket') + ' · ' + nf(c.blocks.length) + ' bloques · ' + nf(c.tools) + ' resultados de herramientas' + (c.tools_complete ? '' : ' (incompletos)') + (c.rebuilt ? ' · reconstruido sin datos' : '') + (c.expected && c.expected.decision ? ' · la persona: ' + ({ accepted: 'lo aceptó', dismissed: 'lo descartó', resolved: 'se retiró', new: 'pendiente' }[c.expected.decision.status] || c.expected.decision.status) + (c.expected.decision.undone ? ' (deshizo la retirada)' : '') : ''))),
      c.status === 'suggested' ? ui.btn('Aceptar', { small: true, icon: 'check', onclick: async () => { await api('cerebro/cases/' + c.id + '/status', { method: 'POST', body: { status: 'active' } }); reload(); } }) : null,
      ui.btn(c.status === 'suggested' ? 'Descartar' : 'Archivar', { small: true, ghost: true, icon: 'x', onclick: async () => { await api('cerebro/cases/' + c.id + '/status', { method: 'POST', body: { status: 'archived' } }); reload(); } }));
    const active = cases.cases.filter((c) => c.status === 'active');
    const suggested = cases.cases.filter((c) => c.status === 'suggested');
    const candRow = (label, sub, captured, saved, run) => h('div', { class: 'cb-hv' },
      h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, label), h('div', { class: 'muted small ellipsis' }, sub)),
      saved ? ui.badge('Guardado', 'ok') : ui.btn('Guardar como caso', { small: true, ghost: true, icon: 'plus', title: captured ? 'Con lo que se mandó y lo que devolvieron las herramientas' : 'Anterior a la captura: se reconstruye sin datos de herramientas', onclick: run }));
    body.replaceChildren(h('div', { class: 'cb-cols2' },
      h('div', { class: 'col', style: 'gap:14px;min-width:0' },
        h('div', { class: 'cb-sec' }, h('div', { class: 'cb-sech' }, h('h3', null, 'Casos de prueba (' + active.length + ')')),
          h('div', { class: 'muted small' }, 'Entradas reales que se vuelven a ejecutar en los ensayos: el encargo tal cual se mandó, lo que devolvieron las herramientas y la respuesta original.'),
          active.length ? h('div', { class: 'cb-hist cb-tall' }, active.map(caseRow)) : h('div', { class: 'muted small' }, 'Todavía ninguno: guarda alguno desde la derecha.')),
        suggested.length ? h('div', { class: 'cb-sec' }, h('div', { class: 'cb-sech' }, h('h3', null, 'Propuestos por Teamit (' + suggested.length + ')')),
          h('div', { class: 'muted small' }, 'Avisos que alguien aceptó, descartó o cuya retirada deshizo.'), h('div', { class: 'cb-hist' }, suggested.map(caseRow))) : null),
      h('div', { class: 'col', style: 'gap:14px;min-width:0' },
        h('div', { class: 'cb-sec' }, h('div', { class: 'cb-sech' }, h('h3', null, 'Avisos recientes')),
          cand.avisos.length ? h('div', { class: 'cb-hist' }, cand.avisos.map((a) => candRow(a.title, (a.watch || 'Vigilancia') + ' · ' + day(a.created_at) + (a.captured ? '' : ' · sin captura'), a.captured, a.saved, () => save('aviso', a.id)))) : h('div', { class: 'muted small' }, 'No hay avisos.')),
        h('div', { class: 'cb-sec' }, h('div', { class: 'cb-sech' }, h('h3', null, 'Ejecuciones de tickets recientes')),
          cand.runs.length ? h('div', { class: 'cb-hist' }, cand.runs.map((r) => candRow(r.title, r.agent_id + ' · ' + day(r.started_at) + (r.captured ? '' : ' · anterior a la captura'), r.captured, r.saved, r.captured ? () => save('run', r.id) : async () => TM.toast('Esa ejecución es anterior a la captura: no se guardó lo que se mandó', { kind: 'bad' })))) : h('div', { class: 'muted small' }, 'No hay ejecuciones.')))));
  }

  /* ---------- el mapa ---------- */
  function segmented(text, segs, go) {
    const pre = h('pre', { class: 'cb-pre cb-full selectable' });
    let pos = 0;
    for (const s of segs) {
      if (s.start < pos) continue;
      if (s.start > pos) pre.append(text.slice(pos, s.start));
      const editable = s.title && !s.locked;
      const label = s.kind === 'instrucciones' ? 'Instrucciones del agente' : s.kind === 'habilidades' ? 'Habilidades' : (s.title || s.id);
      pre.append(h('span', { class: 'cb-seg' + (s.locked ? ' locked' : '') + (editable || s.kind ? ' click' : ''), title: label + (s.locked ? ' (bloqueado)' : editable ? ' — clic para editar' : ''), onclick: editable ? () => go('prompts', s.id) : null },
        h('span', { class: 'cb-segtag' }, s.locked ? icon('lock', 11) : null, label), text.slice(s.start, s.end)));
      pos = s.end;
    }
    if (pos < text.length) pre.append(text.slice(pos));
    return pre;
  }

  async function fullPromptModal(entry, go) {
    const f = await api('cerebro/map/' + encodeURIComponent(entry.id) + '/full');
    let close;
    const goto = (t, id) => { close && close(); go(t, id); };
    const p = TM.modal({ title: 'Prompt completo: ' + f.name, sub: 'Montado con datos de ejemplo, tal como lo recibe el modelo. Cada tramo marcado es un bloque: los editables se abren con un clic; los del candado no se cambian.', wide: true,
      body: h('div', { class: 'col', style: 'gap:12px' },
        f.system ? h('div', { class: 'col', style: 'gap:6px' }, h('h3', { class: 'small' }, 'Instrucciones (system)'), segmented(f.system, f.system_segments, goto)) : null,
        h('div', { class: 'col', style: 'gap:6px' }, h('h3', { class: 'small' }, 'Encargo'), f.prompt ? segmented(f.prompt, f.prompt_segments, goto) : h('div', { class: 'muted small' }, 'No se pudo montar con datos de ejemplo.'))),
      actions: [], cancelLabel: 'Cerrar' });
    // TM.modal no expone el cierre: se pulsa su «Cerrar» (el único botón del pie), que lo cierra y resuelve la promesa.
    close = () => { const w = [...document.querySelectorAll('.modal-wrap')].pop(); const b = w && w.querySelector('.mf button'); if (b) b.click(); };
    return p;
  }

  async function mapTab(body, d, sel, go) {
    body.replaceChildren(ui.loading('Montando los prompts de cada agente con datos de ejemplo…'));
    const m = await loadMap();
    const order = ['IT Manager', 'Agentes de tickets', 'Expertos', 'Auditoría y revisión', 'Paneles', 'Recordatorios', 'Mi tiempo', 'Aprendizaje', 'Otros'];
    const groups = order.map((g) => ({ title: g, items: m.entries.filter((e) => e.group === g).map((e) => ({ id: e.id, label: e.name, icon: e.kind === 'ticket' || e.kind === 'chat' || e.kind === 'watch' ? 'person' : 'spark', mark: e.blocks.length + ' bloques' })) })).filter((g) => g.items.length);
    const id = sel && m.entries.some((e) => e.id === sel) ? sel : (m.entries.find((e) => e.id === 'chat') || m.entries[0]).id;
    const e = m.entries.find((x) => x.id === id);
    const right = h('div', { class: 'cb-main' });
    body.replaceChildren(h('div', { class: 'cb-split' }, TM.cerebro2.sideList({ groups, selected: id, onpick: (x) => go('mapa', x), placeholder: 'Buscar agente o flujo…' }), right));
    const sec = (title, right2, content) => h('div', { class: 'cb-sec' }, h('div', { class: 'cb-sech' }, h('h3', null, title), right2 || null), content);
    const editable = e.blocks.filter((b) => !b.locked);
    const blocks = h('div', { class: 'cb-blocks' }, e.blocks.map((b) => h('button', { class: 'cb-block' + (b.locked ? ' locked' : ''), type: 'button', title: b.locked ? 'Bloqueado: ' + b.lock_reason : 'Abrir para editar', onclick: () => go('prompts', b.id) },
      h('span', { class: 'cb-lii' }, icon(b.locked ? 'lock' : 'edit', 12)), h('span', { class: 'grow ellipsis' }, b.title),
      h('span', { class: 'muted small', title: 'Agentes a los que llega' }, (m.used_by[b.id] || []).length + ' lo usan'))));
    const skills = e.skills && e.skills.length ? h('div', { class: 'cb-hist' }, e.skills.map((s) => h('div', { class: 'cb-hv' }, h('span', { class: 'cb-hd' }, icon('list', 13)),
      h('div', { class: 'grow ellipsis' }, h('b', null, s.title)), ui.badge(MODE[s.mode], s.mode === 'siempre' ? 'blue' : ''), h('span', { class: 'muted small', title: 'Veces que la ha leído con leer_habilidad' }, nf(s.reads) + (s.reads === 1 ? ' lectura' : ' lecturas')),
      ui.btn('Abrir', { small: true, ghost: true, onclick: () => go('habilidades', s.id) }))))
      : h('div', { class: 'muted small' }, e.agent_id ? 'Sin habilidades.' : 'No usa habilidades.');
    const tools = e.tools ? h('div', { class: 'col', style: 'gap:6px' },
      h('div', { class: 'cb-badges' }, e.tools.connectors.length ? e.tools.connectors.map((c) => ui.badge(c.name + ' · ' + c.allowed + (e.tools.restricted ? ' de ' + c.tools : ''), c.allowed ? '' : 'warn')) : h('span', { class: 'muted small' }, 'Sin conectores.'),
        e.tools.skills_tool ? ui.badge('leer_habilidad', 'blue', { title: 'Lee sus habilidades bajo demanda' }) : null),
      h('div', { class: 'muted small' }, e.tools.write_rule + (e.tools.restricted ? ' · lista de herramientas restringida en sus ajustes' : '')))
      : h('div', { class: 'muted small' }, 'Sin herramientas: solo piensa y responde.');
    const s = e.settings;
    right.replaceChildren(
      h('div', { class: 'cb-eh' }, h('div', { class: 'grow', style: 'min-width:0' },
        h('div', { class: 'cb-crumbs muted small' }, e.group, ' · ', h('span', { class: 'mono' }, e.id)),
        h('h2', null, e.name),
        h('div', { class: 'cb-what' }, h('b', null, 'Qué le afecta: '), nf(e.blocks.length) + ' bloques (' + nf(editable.length) + ' editables), ' + (e.instructions ? 'sus instrucciones, ' : '') + nf((e.skills || []).length) + ' habilidades' + (e.tools ? ', herramientas' : '') + (e.design_hub ? ', el hub de diseño' + (e.design_hub.connected ? '' : ' (sin conectar)') : '') + (e.infra_sources ? ', las fuentes de infraestructura' + (e.infra_sources.sources.some((x) => x.connected) ? '' : ' (sin conectar)') : '') + (s ? ' y sus ajustes' : '') + '.')),
        ui.btn('Prompt completo', { icon: 'eye', onclick: () => fullPromptModal(e, go) })),
      e.error ? ui.notice('Con los datos de ejemplo no se pudo montar entero: ' + e.error, 'warn', { icon: 'flag' }) : null,
      sec('Bloques del prompt', h('span', { class: 'muted small' }, 'En el orden en que se usan'), blocks),
      sec('Instrucciones', null, e.instructions
        ? h('div', { class: 'row', style: 'gap:10px' }, h('span', { class: 'grow small' }, e.instructions.editable ? (e.instructions.customized ? 'Cambiadas respecto a las de fábrica.' : 'Las de fábrica.') : e.instructions.not_editable_reason), ui.btn('Abrir', { small: true, ghost: true, onclick: () => go('agentes', e.instructions.agent_id) }))
        : h('div', { class: 'muted small' }, 'No lleva instrucciones de agente propias.')),
      sec('Habilidades', null, skills),
      sec('Herramientas', null, tools),
      e.design_hub && TM.hubDiseno ? sec('Hub de diseño', null, TM.hubDiseno.mapSection(e, () => { resetMap(); go('mapa', e.id, true); })) : null,
      e.infra_sources && TM.infraFuentes ? sec('Fuentes de infraestructura', null, TM.infraFuentes.mapSection(e)) : null,
      sec('Modelo, esfuerzo y presupuesto', s ? ui.btn('Cambiar', { small: true, icon: 'edit', onclick: () => settingsModal(e.settings_key, () => { resetMap(); go('mapa', e.id, true); }) }) : null,
        h('div', { class: 'small' + (s && s.is_default ? ' muted' : '') }, s ? settingsSummary(s) : 'Lo decide quien lo llama (no tiene ajustes propios).')),
      sec('Flujos donde se usa', null, e.flows.length ? h('div', { class: 'cb-badges' }, e.flows.map((f) => ui.badge(f))) : h('div', { class: 'muted small' }, '—')));
  }

  /** Fecha y autor de una versión para los botones de borrador. */
  const vlabel = (v) => v ? v.author + ' · ' + new Date(v.created_at).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

  TM.cerebro2 = { loadMap, resetMap, usedBy, settingsModal, settingsSummary, metricsModal, ensayoFlow, casesTab, mapTab, vlabel, MODE, sideList: null };
})();
