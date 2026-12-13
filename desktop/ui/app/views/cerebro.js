// «Cerebro» (Administración): ver y mejorar lo que Teamit le dice a sus agentes de IA sin tocar el código. Pestañas:
// Mapa (qué le afecta a cada agente y el prompt completo), Prompts (los bloques, por área), Agentes (instrucciones,
// habilidades y ajustes de cada uno), Habilidades (guías que el agente lee bajo demanda), Casos de prueba y Conectar con
// Claude (el MCP). Guardar crea un BORRADOR que no se usa hasta «Activar» (se puede ensayar antes con casos reales y
// deshacer después); «Guardar y activar» sigue ahí. Todo queda versionado y en la auditoría. Los bloqueados no se editan.
(function () {
  const { h, ui, api, icon } = TM;
  const nf = (n) => Number(n || 0).toLocaleString('es-ES');
  const when = (ms) => new Date(ms).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  let improveCfg = { model: 'sonnet', max_usd: 0.2 };
  const C2 = () => TM.cerebro2;

  /* ---------- diff por líneas (el mismo criterio que el servidor) ---------- */
  function lineDiff(a, b) {
    const x = String(a ?? '').split('\n');
    const y = String(b ?? '').split('\n');
    if (x.length * y.length > 2000000) return [...x.map((line) => ({ op: '-', line })), ...y.map((line) => ({ op: '+', line }))];
    const n = x.length, m = y.length;
    const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    const out = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) { out.push({ op: ' ', line: x[i] }); i++; j++; } else if (t[i + 1][j] >= t[i][j + 1]) { out.push({ op: '-', line: x[i++] }); } else { out.push({ op: '+', line: y[j++] }); }
    }
    while (i < n) out.push({ op: '-', line: x[i++] });
    while (j < m) out.push({ op: '+', line: y[j++] });
    return out;
  }
  /** El diff para leer: solo lo cambiado y una línea alrededor. */
  function diffView(a, b, empty) {
    const d = lineDiff(a, b);
    if (!d.some((l) => l.op !== ' ')) return h('div', { class: 'cb-diff-empty muted small' }, empty || 'Sin diferencias.');
    const changed = (k) => !!d[k] && d[k].op !== ' ';
    const box = h('div', { class: 'cb-diff selectable' });
    let gap = false;
    d.forEach((l, k) => {
      if (!(changed(k) || changed(k - 1) || changed(k + 1))) { if (!gap) box.append(h('div', { class: 'cb-dl gap' }, '…')); gap = true; return; }
      gap = false;
      box.append(h('div', { class: 'cb-dl ' + (l.op === '+' ? 'add' : l.op === '-' ? 'del' : '') }, h('span', { class: 'cb-dm' }, l.op === ' ' ? '' : l.op), h('span', null, l.line || ' ')));
    });
    return box;
  }

  const insertAt = (ta, text) => {
    const s = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? s;
    ta.setRangeText(text, s, e, 'end');
    ta.dispatchEvent(new Event('input'));
    ta.focus();
  };

  async function copy(text, what) {
    try { await navigator.clipboard.writeText(text); TM.toast(what + ' copiado', { kind: 'ok' }); } catch { TM.toast('No se pudo copiar: selecciónalo y cópialo a mano', { kind: 'bad' }); }
  }

  /* ---------- piezas comunes del editor ---------- */

  /**
   * Editor de texto con contador, diffs (fábrica / anterior / sin guardar) e historia.
   * o: { text, def, previous, history, locked, lockReason, max, vars, onSave(text, note), onRestore(versionId|null), onTest(text), improve: {kind,id} }
   */
  function editor(o) {
    const drafts = !!o.onDraft && !o.locked;
    const ta = ui.textarea({ value: o.draft ? o.draft.text : o.text, rows: 16, code: true });
    ta.classList.add('cb-ta');
    if (o.locked) ta.readOnly = true;
    const count = h('span', { class: 'cb-count' });
    const paintCount = () => { count.textContent = nf(ta.value.length) + ' / ' + nf(o.max) + ' caracteres'; count.classList.toggle('bad', ta.value.length > o.max); };
    paintCount();

    let mode = o.locked ? 'none' : 'unsaved';
    const diffBox = h('div');
    const paintDiff = () => {
      if (mode === 'default') diffBox.replaceChildren(o.def == null ? h('div', { class: 'muted small' }, 'No tiene un valor de fábrica.') : diffView(o.def, ta.value, 'Igual que el valor de fábrica.'));
      else if (mode === 'previous') diffBox.replaceChildren(diffView(o.previous, o.text, 'Igual que la versión anterior.'));
      else if (mode === 'unsaved') diffBox.replaceChildren(diffView(o.text, ta.value, 'Sin cambios sin guardar.'));
      else diffBox.replaceChildren();
    };
    ta.addEventListener('input', () => { paintCount(); if (mode === 'unsaved' || mode === 'default') paintDiff(); });

    const vars = (o.vars || []).length ? h('div', { class: 'cb-vars' },
      h('span', { class: 'muted small' }, o.locked ? 'Variables:' : 'Variables (clic para insertar):'),
      o.vars.map((v) => h('button', { class: 'cb-var', type: 'button', disabled: o.locked, title: o.locked ? null : 'Insertar {{' + v + '}}', onclick: () => insertAt(ta, '{{' + v + '}}') }, '{{' + v + '}}'))) : null;

    const save = async () => {
      if (ta.value === o.text && !(o.extraChanged && o.extraChanged())) { TM.toast('No hay cambios que guardar'); return; }
      const note = await TM.ask('Qué cambias y por qué', { title: drafts ? 'Guardar y activar' : 'Guardar cambio', hint: 'Queda en la historia. El cambio se aplica AL MOMENTO en todo Teamit' + (drafts ? ' (sin ensayarlo). Para medir antes, usa «Guardar borrador».' : '.'), placeholder: 'p. ej. respuestas más cortas' });
      if (note == null) return;
      await o.onSave(ta.value, note);
      TM.toast('Guardado: ya se usa', { kind: 'ok' });
    };
    const saveDraft = async () => {
      if (ta.value === o.text && !(o.extraChanged && o.extraChanged()) && !o.draft) { TM.toast('No hay cambios que guardar'); return; }
      const note = await TM.ask('Qué cambias y por qué', { title: 'Guardar borrador', hint: 'No se usa en ninguna parte hasta que lo actives. Antes puedes ensayarlo con casos reales.', placeholder: 'p. ej. respuestas más cortas', value: o.draft ? o.draft.note : '' });
      if (note == null) return;
      await o.onDraft(ta.value, note);
      TM.toast('Borrador guardado: todavía no se usa', { kind: 'ok' });
    };
    const activate = async (versionId, label) => {
      if (!(await TM.modal({ title: 'Activar ' + label, sub: 'Pasa a usarse al momento en todo Teamit. Queda en la auditoría y se puede deshacer.', wide: true,
        body: h('div', { class: 'col', style: 'gap:8px' }, h('div', { class: 'muted small' }, 'Lo que cambia respecto a lo que se usa ahora:'), diffView(o.text, versionId === (o.draft && o.draft.id) ? o.draft.text : ((o.history || []).find((v) => v.id === versionId) || {}).text, 'Sin diferencias.')),
        actions: [{ label: 'Activar', primary: true, run: () => true }] }))) return;
      await o.onActivate(versionId);
      TM.toast('Activado: ya se usa. Puedes deshacerlo.', { kind: 'ok' });
    };
    const test = async () => {
      const r = await o.onTest(ta.value);
      TM.modal({ title: 'Cómo quedaría', sub: 'Con variables de ejemplo. No se llama a ningún modelo ni se guarda nada.', wide: true,
        body: h('div', { class: 'col', style: 'gap:10px' },
          ...(r.problems || []).map((p) => ui.notice(p, 'bad', { icon: 'x' })),
          h('pre', { class: 'cb-pre selectable' }, r.rendered),
          h('div', { class: 'muted small' }, nf(r.chars) + ' caracteres')) });
    };
    const improve = async () => {
      const goal = await TM.ask('Qué quieres conseguir', { title: 'Mejorar con Claude', hint: 'Una llamada a ' + improveCfg.model + ' (como mucho ' + String(improveCfg.max_usd).replace('.', ',') + ' USD). Te enseño la propuesta como diff y tú decides: no se guarda sola.', placeholder: 'p. ej. más corto y directo, sin perder reglas', multiline: true });
      if (goal == null) return;
      const r = await api('cerebro/improve', { method: 'POST', body: { ...o.improve, text: ta.value, goal } });
      const ok = await TM.modal({ title: 'Propuesta de Claude', sub: r.explanation || '', wide: true,
        body: h('div', { class: 'col', style: 'gap:10px' }, ...(r.problems || []).map((p) => ui.notice(p, 'warn', { icon: 'flag' })), diffView(ta.value, r.proposal, 'Claude no propone cambios.')),
        actions: [{ label: 'Usar la propuesta', primary: true, run: () => true }], cancelLabel: 'Descartar' });
      if (!ok) return;
      ta.value = r.proposal;
      ta.dispatchEvent(new Event('input'));
      mode = 'unsaved'; seg.querySelectorAll('.chip').forEach((c, i) => c.classList.toggle('on', i === 0)); paintDiff();
      TM.toast('Propuesta en el editor: revísala y guarda si te convence');
    };
    const restoreFactory = async () => {
      if (!(await TM.confirm('Vuelve al texto de fábrica. Se guarda como una versión nueva: puedes volver a la actual desde la historia.', { title: 'Restaurar valor de fábrica', ok: 'Restaurar' }))) return;
      await o.onRestore(null);
      TM.toast('Restaurado el valor de fábrica', { kind: 'ok' });
    };

    const seg = ui.chips([
      { id: 'unsaved', label: 'Sin guardar' }, { id: 'previous', label: 'Contra la anterior' }, { id: 'default', label: o.defLabel || 'Contra fábrica' },
    ], mode === 'none' ? 'unsaved' : mode, (v) => { mode = v; paintDiff(); });
    paintDiff();

    const hist = (o.history || []).length ? h('div', { class: 'cb-hist' }, o.history.map((v) => h('div', { class: 'cb-hv' },
      h('span', { class: 'cb-hd' }, icon('clock', 13)),
      h('div', { class: 'grow', style: 'min-width:0' },
        h('div', { class: 'ellipsis' }, h('b', null, v.author), ' · ', when(v.created_at), v.active ? ' ' : null, v.active ? ui.badge('Activa', 'ok') : null),
        v.note ? h('div', { class: 'muted small ellipsis', title: v.note }, v.note) : null),
      ui.btn('Ver', { small: true, ghost: true, icon: 'eye', onclick: () => TM.modal({ title: 'Versión del ' + when(v.created_at), sub: v.author + (v.note ? ' · ' + v.note : ''), wide: true, body: h('div', { class: 'col', style: 'gap:8px' }, h('div', { class: 'muted small' }, 'Diferencias con el texto actual:'), diffView(o.text, v.text, 'Igual que el texto actual.')) }) }),
      !o.locked && !v.active && drafts ? ui.btn('Activar esta', { small: true, ghost: true, icon: 'undo', onclick: () => activate(v.id, 'la versión del ' + when(v.created_at)) }) : null,
      o.locked || v.active || drafts ? null : ui.btn('Volver a esta', { small: true, ghost: true, icon: 'undo', onclick: async () => {
        if (!(await TM.confirm('Se guarda como una versión nueva y se aplica al momento.', { title: 'Volver a la versión del ' + when(v.created_at), ok: 'Volver a esta' }))) return;
        await o.onRestore(v.id); TM.toast('Versión restaurada', { kind: 'ok' });
      } }))))
      : h('div', { class: 'muted small' }, o.locked ? 'Los bloques bloqueados no tienen versiones.' : 'Todavía sin cambios: es el texto de fábrica.');

    const draftCard = drafts && o.draft ? h('div', { class: 'cb-draft' },
      h('div', { class: 'grow', style: 'min-width:0' }, h('b', null, 'Borrador sin activar'), h('span', { class: 'muted small' }, ' · ' + C2().vlabel(o.draft) + (o.draft.note ? ' · ' + o.draft.note : '')),
        h('div', { class: 'muted small' }, 'No se usa en ninguna parte. Ensáyalo con casos reales, mira las diferencias y actívalo cuando te convenza.')),
      ui.btn('Ensayar', { small: true, icon: 'play', title: 'Ejecutar casos de prueba con la versión activa y con el borrador (sin herramientas)', onclick: () => C2().ensayoFlow(o.target, o.target.title, () => activate(o.draft.id, 'el borrador')) }),
      ui.btn('Activar', { small: true, primary: true, icon: 'check', onclick: () => activate(o.draft.id, 'el borrador') }),
      ui.btn('Descartar', { small: true, ghost: true, icon: 'x', onclick: async () => { if (await TM.confirm('El borrador se borra. Lo activo no cambia.', { title: 'Descartar el borrador', ok: 'Descartar' })) await o.onDiscard(); } })) : null;

    const actions = o.locked ? null : h('div', { class: 'cb-acts' },
      drafts ? ui.btn('Guardar borrador', { primary: true, icon: 'check', title: 'No se usa hasta que lo actives', onclick: saveDraft }) : null,
      ui.btn(drafts ? 'Guardar y activar' : 'Guardar', { primary: !drafts, icon: drafts ? 'send' : 'check', title: drafts ? 'Se usa al momento, sin ensayar' : null, onclick: save }),
      o.onTest ? ui.btn('Probar', { icon: 'play', title: 'Ver cómo queda con variables de ejemplo, sin llamar al modelo', onclick: test }) : null,
      o.improve ? ui.btn('Mejorar con Claude', { icon: 'spark', title: 'Una propuesta de ' + improveCfg.model + ', como diff; no se guarda sola', onclick: improve }) : null,
      h('span', { class: 'grow' }),
      o.customized ? ui.btn('Restaurar valor de fábrica', { ghost: true, icon: 'refresh', onclick: restoreFactory }) : null);

    return h('div', { class: 'col cb-ed', style: 'gap:12px' },
      draftCard,
      vars,
      h('div', { class: 'cb-tawrap' }, ta, h('div', { class: 'cb-tafoot' }, o.locked ? h('span', { class: 'muted small' }, 'Solo lectura') : h('span', { class: 'muted small' }, 'Ctrl+S guarda'), count)),
      actions,
      o.locked ? null : h('div', { class: 'cb-sec' }, h('div', { class: 'cb-sech' }, h('h3', null, 'Diferencias'), seg), diffBox),
      h('div', { class: 'cb-sec' }, h('div', { class: 'cb-sech' }, h('h3', null, 'Historia'), h('div', { class: 'row', style: 'gap:6px' },
        o.metrics ? ui.btn('Métricas por versión', { small: true, ghost: true, icon: 'activity', onclick: () => C2().metricsModal(o.metrics.kind, o.metrics.id, o.metrics.title) }) : null,
        drafts && o.activeVersion ? ui.btn('Deshacer activación', { small: true, ghost: true, icon: 'undo', title: 'Vuelve la versión que estaba activa antes', onclick: async () => {
          if (!(await TM.confirm('Vuelve a usarse la versión que estaba activa antes de la última activación. La retirada queda en la historia.', { title: 'Deshacer la última activación', ok: 'Deshacer' }))) return;
          await o.onUndo(); TM.toast('Activación deshecha', { kind: 'ok' });
        } }) : null)), hist),
      (() => { ta.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key.toLowerCase() === 's' && !o.locked) { e.preventDefault(); save().catch((err) => TM.toast(err.message, { kind: 'bad' })); } }); return null; })());
  }

  const lockNotice = (reason) => h('div', { class: 'cb-lock' }, icon('lock', 16), h('div', null, h('b', null, 'Bloqueado. '), reason, h('div', { class: 'muted small', style: 'margin-top:4px' }, 'Se envía siempre tal cual: ni la pantalla ni Claude pueden cambiarlo. Si de verdad hay que cambiarlo, es un cambio en el código de Teamit.')));

  /* ---------- lista de la izquierda ---------- */
  function sideList({ groups, selected, onpick, placeholder, extra }) {
    let q = '';
    const list = h('div', { class: 'cb-list' });
    const paint = () => {
      const nq = fold(q);
      list.replaceChildren();
      let total = 0;
      for (const g of groups) {
        const items = g.items.filter((it) => !nq || fold(it.label + ' ' + (it.sub || '') + ' ' + it.id).includes(nq));
        if (!items.length) continue;
        total += items.length;
        if (g.title) list.append(h('div', { class: 'cb-lg' }, g.title, h('span', { class: 'muted' }, String(items.length))));
        for (const it of items) {
          list.append(h('button', { class: 'cb-li' + (it.id === selected ? ' on' : ''), type: 'button', onclick: () => onpick(it.id), title: it.id },
            h('span', { class: 'cb-lii' }, icon(it.locked ? 'lock' : it.icon || 'edit', 13)),
            h('span', { class: 'grow ellipsis' }, it.label),
            it.mark ? h('span', { class: 'cb-mark', title: it.markTitle }, it.mark) : null));
        }
      }
      const on = list.querySelector('.cb-li.on');
      // La lista se pinta antes de estar en la página: se espera a que esté para llevar el elegido a la vista.
      if (on && !nq) { let n = 0; const show = () => { if (on.isConnected && list.clientHeight) { list.scrollTop = Math.max(0, on.offsetTop - list.offsetTop - list.clientHeight / 3); } else if (n++ < 40) setTimeout(show, 50); }; show(); }
      if (!total) list.append(h('div', { class: 'muted small', style: 'padding:10px' }, 'Nada coincide con «' + q + '».'));
    };
    const search = h('div', { class: 'cb-search' }, icon('search', 14), ui.input({ placeholder, oninput: (e) => { q = e.target.value; paint(); } }));
    paint();
    return h('div', { class: 'cb-side' }, search, extra || null, list);
  }

  /* ---------- pestañas ---------- */

  /** Lo común de borradores, activar y deshacer para un objetivo (prompt | agent | skill). */
  const draftOps = (kind, id, reload) => ({
    onDraft: async (text, note) => { await api('cerebro/drafts/' + kind + '/' + encodeURIComponent(id), { method: 'PUT', body: { text, note } }); C2().resetMap(); reload(); },
    onActivate: async (versionId) => { await api('cerebro/activate/' + kind + '/' + encodeURIComponent(id), { method: 'POST', body: { version_id: versionId } }); C2().resetMap(); reload(); },
    onUndo: async () => { await api('cerebro/undo-activation/' + kind + '/' + encodeURIComponent(id), { method: 'POST' }); C2().resetMap(); reload(); },
    onDiscard: async () => { await api('cerebro/drafts/' + kind + '/' + encodeURIComponent(id), { method: 'DELETE' }); reload(); },
  });

  async function promptsTab(body, d, sel, go) {
    const groups = d.areas.map((a) => ({ title: a, items: d.prompts.filter((p) => p.area === a).map((p) => ({ id: p.id, label: p.title, sub: p.description, locked: p.locked, mark: p.customized ? 'Cambiado' : null, markTitle: 'Distinto del valor de fábrica' })) }));
    const id = sel && d.prompts.some((p) => p.id === sel) ? sel : d.prompts[0].id;
    const right = h('div', { class: 'cb-main' }, ui.loading());
    body.replaceChildren(h('div', { class: 'cb-split' }, sideList({ groups, selected: id, onpick: (x) => go('prompts', x), placeholder: 'Buscar en ' + d.prompts.length + ' bloques…' }), right));
    const p = await api('cerebro/prompts/' + encodeURIComponent(id));
    const reload = () => go('prompts', id, true);
    right.replaceChildren(
      h('div', { class: 'cb-eh' },
        h('div', { class: 'grow', style: 'min-width:0' },
          h('div', { class: 'cb-crumbs muted small' }, p.area, ' · ', h('span', { class: 'mono' }, p.id)),
          h('h2', null, p.title, p.customized ? ' ' : null, p.customized ? ui.badge('Cambiado', 'blue') : null),
          h('div', { class: 'cb-what' }, h('b', null, 'Para qué sirve: '), p.description),
          C2().usedBy(p.id, go))),
      p.locked ? lockNotice(p.lock_reason) : null,
      editor({
        text: p.active, def: p.default, previous: p.previous, history: p.history, locked: p.locked, max: d.limits.prompt, vars: p.vars, customized: p.customized,
        draft: p.draft, activeVersion: p.active_version, target: { kind: 'prompt', id, title: '«' + p.title + '»' }, metrics: { kind: 'prompt', id, title: '«' + p.title + '»' }, ...draftOps('prompt', id, reload),
        onSave: async (text, note) => { await api('cerebro/prompts/' + encodeURIComponent(id), { method: 'PUT', body: { text, note } }); reload(); },
        onRestore: async (versionId) => { await api('cerebro/prompts/' + encodeURIComponent(id) + '/restore', { method: 'POST', body: { version_id: versionId } }); reload(); },
        onTest: (text) => api('cerebro/prompts/' + encodeURIComponent(id) + '/test', { method: 'POST', body: { text } }),
        improve: { kind: 'prompt', id },
      }));
  }

  async function agentsTab(body, d, sel, go) {
    const DEP = { direccion: 'Dirección', infraestructura: 'Infraestructura', seguridad: 'Seguridad', soporte: 'Soporte', auditoria: 'Auditoría', documentacion: 'Documentación' };
    const deps = [...new Set(d.agents.map((a) => a.department))];
    const groups = deps.map((g) => ({ title: DEP[g] || g, items: d.agents.filter((a) => a.department === g).map((a) => ({ id: a.id, label: a.name, sub: a.title, icon: 'person', locked: !a.editable, mark: [a.customized ? 'Cambiado' : '', a.skills ? a.skills + ' hab.' : ''].filter(Boolean).join(' · ') || null })) }));
    const id = sel && d.agents.some((a) => a.id === sel) ? sel : (d.agents.find((a) => a.id === 'it-manager') || d.agents[0]).id;
    const right = h('div', { class: 'cb-main' }, ui.loading());
    body.replaceChildren(h('div', { class: 'cb-split' }, sideList({ groups, selected: id, onpick: (x) => go('agentes', x), placeholder: 'Buscar agente…' }), right));
    const a = await api('cerebro/agents/' + encodeURIComponent(id));
    const reload = () => go('agentes', id, true);
    const attached = new Set(a.skills.map((s) => s.id));
    const free = d.skills.filter((s) => !attached.has(s.id));
    const addSkill = async () => {
      if (!free.length) { TM.toast('No hay más habilidades: créalas en la pestaña Habilidades'); return; }
      const v = await TM.form({ title: 'Asignar una habilidad a ' + a.name, fields: [{ name: 'skill', label: 'Habilidad', type: 'select', options: free.map((s) => [s.id, s.title]), value: free[0].id },
        { name: 'mode', label: 'Cómo le llega', type: 'select', options: [['demanda', 'Bajo demanda: una línea en su índice; la lee entera cuando le hace falta'], ['siempre', 'Siempre: completa en sus instrucciones']], value: 'demanda', hint: 'Donde no puede usar herramientas (contenedor, modo acción), solo le llegan las «siempre».' }], ok: 'Asignar' });
      if (!v) return;
      await api('cerebro/agents/' + encodeURIComponent(id) + '/skills', { method: 'POST', body: { skill_id: v.skill, mode: v.mode } });
      TM.toast(v.mode === 'siempre' ? 'Asignada: va completa en sus instrucciones' : 'Asignada: la verá en su índice y la leerá cuando le haga falta', { kind: 'ok' }); C2().resetMap(); reload();
    };
    const skillsCard = h('div', { class: 'cb-sec' },
      h('div', { class: 'cb-sech' }, h('h3', null, 'Habilidades (' + a.skills.length + ' de ' + a.max_skills + ')'), a.skills.length < a.max_skills ? ui.btn('Asignar', { small: true, icon: 'plus', onclick: addSkill }) : null),
      a.skills.length ? h('div', { class: 'cb-hist' }, a.skills.map((s) => h('div', { class: 'cb-hv' },
        h('span', { class: 'cb-hd' }, icon('list', 13)),
        h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'ellipsis' }, h('b', null, s.title)), s.when_to_use ? h('div', { class: 'muted small ellipsis' }, s.when_to_use) : null),
        h('span', { class: 'muted small', title: 'Veces que la ha leído con leer_habilidad' }, nf(s.reads) + (s.reads === 1 ? ' lectura' : ' lecturas')),
        ui.select([['demanda', 'Bajo demanda'], ['siempre', 'Siempre']], s.mode, { onchange: async (mode) => {
          try { await api('cerebro/agents/' + encodeURIComponent(id) + '/skills/' + encodeURIComponent(s.id), { method: 'PUT', body: { mode } }); TM.toast(mode === 'siempre' ? 'Ahora va completa' : 'Ahora va en su índice', { kind: 'ok' }); C2().resetMap(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
        } }),
        ui.btn('Abrir', { small: true, ghost: true, onclick: () => go('habilidades', s.id) }),
        ui.btn('Quitar', { small: true, ghost: true, icon: 'x', onclick: async () => {
          if (!(await TM.confirm('Deja de ir en sus instrucciones desde ya. La habilidad no se borra.', { title: 'Quitar «' + s.title + '» a ' + a.name, ok: 'Quitar' }))) return;
          await api('cerebro/agents/' + encodeURIComponent(id) + '/skills/' + encodeURIComponent(s.id), { method: 'DELETE' }); reload();
        } }))))
        : h('div', { class: 'muted small' }, 'Sin habilidades. Las que asignes «bajo demanda» le aparecen en un índice (nombre y cuándo usarla) y las lee enteras con leer_habilidad cuando le hacen falta' + (a.id === 'it-manager' ? ' (también en el chat y las vigilancias).' : '.')));
    const settingsCard = h('div', { class: 'cb-sec' },
      h('div', { class: 'cb-sech' }, h('h3', null, 'Ajustes'), ui.btn('Cambiar', { small: true, icon: 'edit', onclick: () => C2().settingsModal(a.id, reload) })),
      h('div', { class: 'small muted', 'data-k': 'set' }, 'Cargando…'));
    api('cerebro/settings/' + encodeURIComponent(a.id)).then((st) => { settingsCard.querySelector('[data-k=set]').textContent = C2().settingsSummary(st.settings) + (st.is_default ? ' (como siempre)' : ''); }).catch(() => {});
    const pre = h('details', { class: 'cb-pre-d' }, h('summary', null, icon('lock', 13), ' Preámbulo común (bloqueado, va siempre delante)'), h('div', { class: 'muted small', style: 'margin:6px 0' }, a.preamble_lock_reason), h('pre', { class: 'cb-pre selectable' }, a.preamble));
    right.replaceChildren(
      h('div', { class: 'cb-eh' }, h('div', { class: 'grow', style: 'min-width:0' },
        h('div', { class: 'cb-crumbs muted small' }, 'Agente · ', h('span', { class: 'mono' }, a.id)),
        h('h2', null, a.name, a.customized ? ' ' : null, a.customized ? ui.badge('Cambiado', 'blue') : null),
        h('div', { class: 'cb-what' }, h('b', null, 'Puesto: '), a.title))),
      a.editable ? pre : lockNotice(a.not_editable_reason),
      editor({
        text: a.instructions, def: a.default, previous: a.previous, history: a.history, locked: !a.editable, max: d.limits.prompt, vars: [], customized: a.customized || (a.default == null && a.history.length > 1),
        onSave: async (text, note) => { await api('cerebro/agents/' + encodeURIComponent(id), { method: 'PUT', body: { text, note } }); reload(); },
        onRestore: async (versionId) => { await api('cerebro/agents/' + encodeURIComponent(id) + '/restore', { method: 'POST', body: { version_id: versionId } }); reload(); },
        improve: { kind: 'agent', id },
        ...(a.editable ? { draft: a.draft, activeVersion: a.active_version, target: { kind: 'agent', id, title: 'las instrucciones de ' + a.name }, ...draftOps('agent', id, reload) } : {}),
        metrics: { kind: 'agent', id, title: 'Instrucciones de ' + a.name },
      }),
      skillsCard,
      settingsCard);
  }

  async function skillsTab(body, d, sel, go) {
    const create = async () => {
      const v = await TM.form({ title: 'Nueva habilidad', sub: 'Una guía en Markdown que se añade a las instrucciones de los agentes que la tengan asignada.', wide: true, fields: [
        { name: 'title', label: 'Título', required: true, placeholder: 'p. ej. Revisar copias de Veeam' },
        { name: 'when_to_use', label: 'Cuándo usarla', placeholder: 'p. ej. cuando el ticket hable de copias o restauraciones' },
        { name: 'body', label: 'Contenido (Markdown, hasta ' + nf(d.limits.skill_body) + ' caracteres)', type: 'textarea', rows: 10, required: true },
      ], ok: 'Crear' });
      if (!v) return;
      const s = await api('cerebro/skills', { method: 'POST', body: v });
      TM.toast('Creada. Asígnala a un agente para que la use.', { kind: 'ok' });
      go('habilidades', s.id, true);
    };
    const newBtn = h('div', { style: 'padding:0 0 8px' }, ui.btn('Nueva habilidad', { small: true, icon: 'plus', onclick: create }));
    if (!d.skills.length) {
      body.replaceChildren(ui.card({ body: ui.empty('Todavía no hay habilidades', 'Una habilidad es una guía escrita por vosotros (cómo revisar las copias de un cliente, cómo documentar un cambio…). Se asigna a uno o varios agentes (como mucho ' + d.limits.skills_per_agent + ' por agente) y la reciben completa en sus instrucciones.', { icon: 'list', action: ui.btn('Nueva habilidad', { primary: true, icon: 'plus', onclick: create }) }) }));
      return;
    }
    const groups = [{ title: null, items: d.skills.map((s) => ({ id: s.id, label: s.title, sub: s.when_to_use, icon: 'list', mark: s.agents.length ? s.agents.length + (s.agents.length === 1 ? ' agente' : ' agentes') : 'Sin asignar' })) }];
    const id = sel && d.skills.some((s) => s.id === sel) ? sel : d.skills[0].id;
    const right = h('div', { class: 'cb-main' }, ui.loading());
    body.replaceChildren(h('div', { class: 'cb-split' }, sideList({ groups, selected: id, onpick: (x) => go('habilidades', x), placeholder: 'Buscar habilidad…', extra: newBtn }), right));
    const s = await api('cerebro/skills/' + encodeURIComponent(id));
    const reload = () => go('habilidades', id, true);
    let dd = null;
    try { dd = s.draft ? JSON.parse(s.draft.text) : null; } catch { dd = null; }
    const title = ui.input({ value: dd ? dd.title : s.title });
    const whenIn = ui.input({ value: dd ? dd.when_to_use : s.when_to_use, placeholder: 'En qué situaciones debe seguirla el agente (es lo que ve en su índice)' });
    const ops = draftOps('skill', id, reload);
    const prev = s.history[1] && s.history[1].doc ? s.history[1].doc.body : s.body;
    const first = s.history.length ? s.history[s.history.length - 1].doc.body : s.body;
    right.replaceChildren(
      h('div', { class: 'cb-eh' }, h('div', { class: 'grow', style: 'min-width:0' },
        h('div', { class: 'cb-crumbs muted small' }, 'Habilidad · ', h('span', { class: 'mono' }, s.id)),
        h('h2', null, s.title),
        h('div', { class: 'cb-what' }, h('b', null, 'La usan: '), s.agents.length ? s.agents.map((a) => a.name + ' (' + (C2().MODE[a.mode] || a.mode).toLowerCase() + ')').join(', ') : 'nadie todavía (asígnala desde Agentes)'),
        h('div', { class: 'cb-what' }, h('b', null, 'Lecturas: '), nf(s.reads) + (s.reads === 1 ? ' vez' : ' veces') + ' la ha leído un agente con leer_habilidad'))),
      h('div', { class: 'cb-2col' }, ui.field('Título', title), ui.field('Cuándo usarla', whenIn)),
      editor({
        text: s.body, def: first, previous: prev, history: s.history.map((v) => ({ ...v, text: v.doc.body ?? '' })), locked: false, max: d.limits.skill_body, vars: [], customized: false, defLabel: 'Contra la primera versión',
        draft: s.draft ? { ...s.draft, text: dd ? dd.body : '' } : null, activeVersion: s.active_version, target: { kind: 'skill', id, title: 'la habilidad «' + s.title + '»' }, metrics: { kind: 'skill', id, title: 'Habilidad «' + s.title + '»' },
        extraChanged: () => title.value !== s.title || whenIn.value !== s.when_to_use,
        onDraft: (text, note) => api('cerebro/drafts/skill/' + encodeURIComponent(id), { method: 'PUT', body: { doc: { title: title.value, when_to_use: whenIn.value, body: text }, note } }).then(() => reload()),
        onActivate: ops.onActivate, onUndo: ops.onUndo, onDiscard: ops.onDiscard,
        onSave: async (text, note) => { await api('cerebro/skills/' + encodeURIComponent(id), { method: 'PUT', body: { title: title.value, when_to_use: whenIn.value, body: text, note } }); reload(); },
        onRestore: async (versionId) => { if (!versionId) return; await api('cerebro/skills/' + encodeURIComponent(id) + '/restore', { method: 'POST', body: { version_id: versionId } }); reload(); },
        improve: { kind: 'skill', id },
      }));
  }

  async function connectTab(body, d, go) {
    let info = await api('cerebro/mcp');
    let token = null;
    const box = h('div', { class: 'col', style: 'gap:14px;max-width:980px' });
    const paint = () => {
      const tk = token || '<código>';
      const cmd = 'claude mcp add --transport http teamit-cerebro ' + info.url + ' --header "Authorization: Bearer ' + tk + '"';
      const desktop = JSON.stringify({ mcpServers: { 'teamit-cerebro': { command: 'npx', args: ['-y', 'mcp-remote', info.url, '--header', 'Authorization:${AUTH_HEADER}'], env: { AUTH_HEADER: 'Bearer ' + tk } } } }, null, 2);
      const codeBlock = (label, text, what) => h('div', { class: 'cb-code' },
        h('div', { class: 'cb-codeh' }, h('b', null, label), h('span', { class: 'grow' }), ui.btn('Copiar', { small: true, ghost: true, icon: 'copy', disabled: !token, title: token ? null : 'Crea un código primero', onclick: () => copy(text, what) })),
        h('pre', { class: 'cb-pre selectable' }, text));
      const gen = async () => {
        if (info.active && !(await TM.confirm('El código actual deja de funcionar al momento: habrá que volver a conectar Claude con el nuevo.', { title: 'Regenerar el código', ok: 'Regenerar', danger: true }))) return;
        const r = await api('cerebro/mcp/token', { method: 'POST' });
        token = r.token; info = r; paint();
      };
      const revoke = async () => {
        if (!(await TM.confirm('Claude deja de poder leer y cambiar Cerebro hasta que crees otro código.', { title: 'Revocar el código', ok: 'Revocar', danger: true }))) return;
        info = await api('cerebro/mcp/token', { method: 'DELETE' }); token = null; paint();
      };
      box.replaceChildren(
        ui.notice(h('span', null, 'Con esto, Claude (Claude Code o Claude Desktop, en este equipo) puede leer todos los prompts, agentes y habilidades y proponerte mejoras. ', h('b', null, 'Los cambios que haga se aplican al momento'), ': Claude tiene que enseñarte el diff y esperar tu «sí». Todo queda en la historia con el autor «Claude (MCP)» y se deshace desde aquí. Los bloques bloqueados tampoco los puede cambiar.'), 'blue', { icon: 'spark' }),
        ui.card({ title: 'Código de acceso', icon: 'key', sub: 'Solo funciona desde este equipo (' + info.url + ') y mientras quien lo creó siga siendo administrador.',
          right: h('div', { class: 'row', style: 'gap:6px' }, ui.btn(info.active ? 'Regenerar' : 'Crear código', { small: true, primary: !info.active, icon: 'refresh', onclick: gen }), info.active ? ui.btn('Revocar', { small: true, ghost: true, icon: 'x', onclick: revoke }) : null),
          body: h('div', { class: 'col', style: 'gap:8px' },
            token ? h('div', { class: 'cb-token' }, h('code', { class: 'selectable' }, token), ui.btn('Copiar', { small: true, icon: 'copy', onclick: () => copy(token, 'Código') }))
              : h('div', { class: 'muted small' }, info.active ? 'Hay un código activo, creado por ' + info.created_by + ' el ' + when(info.created_at) + (info.last_used_at ? ' · último uso ' + TM.ago(info.last_used_at) : ' · sin usar todavía') + '. Por seguridad no se vuelve a enseñar: si no lo tienes, regenéralo.' : 'No hay ningún código: Claude no puede conectarse.'),
            token ? ui.notice('Cópialo ahora: es la única vez que se enseña. No lo pegues en chats ni en documentos.', 'warn', { icon: 'lock' }) : null) }),
        codeBlock('Claude Code (terminal)', cmd, 'Comando'),
        codeBlock('Claude Desktop (claude_desktop_config.json)', desktop, 'Configuración'),
        h('div', { class: 'muted small' }, 'En Claude Desktop: Configuración > Desarrollador > Editar configuración, añade el bloque dentro de «mcpServers» y reinicia Claude Desktop (necesita Node.js para npx). Si cambias el puerto de Teamit, vuelve a copiar el comando.'),
        ui.card({ title: 'Lo que puede hacer Claude', icon: 'list', body: h('div', { class: 'cb-tools' },
          [['listar_prompts / ver_prompt / probar_prompt', 'Leer y probar los bloques.'], ['editar_prompt / restaurar_prompt', 'Cambiar o restaurar un bloque editable.'], ['listar_agentes / ver_agente / editar_instrucciones_agente', 'Las instrucciones de cada agente.'],
            ['listar_habilidades / ver_habilidad / crear_habilidad / editar_habilidad', 'Las habilidades.'], ['asignar_habilidad / quitar_habilidad', 'Qué agente usa cada una (bajo demanda o siempre).'], ['ver_historial', 'Las versiones de cualquier cosa.'],
            ['ver_mapa_agente / ver_prompt_completo', 'Qué le afecta a cada agente y su prompt montado.'], ['guardar_borrador / activar_version', 'Borradores y activarlos (con tu «sí»).'], ['editar_ajustes_agente', 'Modelo, esfuerzo, herramientas y tope (con tu «sí»).'], ['listar_casos / ver_metricas', 'Casos de prueba y métricas por versión. Los ensayos, solo desde aquí.']]
            .map(([t, s]) => h('div', { class: 'cb-tool' }, h('span', { class: 'mono small' }, t), h('span', { class: 'muted small' }, s)))) }));
    };
    paint();
    // «Teamit · Habilidades» en Claude Desktop: con un botón, sin enseñar el código (habilidades_desktop.js).
    body.replaceChildren(h('div', { class: 'col', style: 'gap:14px' }, TM.habilidadesDesktop ? TM.habilidadesDesktop.card() : null, box));
  }

  TM.view('cerebro', {
    title: 'Cerebro', icon: 'spark', group: 'Administración', order: 46, admin: true, wide: true,
    async render(root, param) {
      const raw = String(param || ''); const cut = raw.indexOf(':');
      const tab0 = cut < 0 ? raw : raw.slice(0, cut); const sel = cut < 0 ? '' : raw.slice(cut + 1); // el id puede llevar «:» (agente:sysadmin)
      const tab = ['mapa', 'prompts', 'agentes', 'habilidades', 'casos', 'mejoras', 'conectar'].includes(tab0) ? tab0 : 'mapa';
      const d = await api('cerebro');
      if (d.improve) improveCfg = d.improve;
      C2().sideList = sideList;
      const go = (t, id, force) => { const p = t + (id ? ':' + id : ''); if (force && p === param) TM.refresh(); else TM.go('cerebro', p); };
      const customized = d.prompts.filter((p) => p.customized).length;
      const body = h('div', { class: 'cb-body' }, ui.loading());
      root.replaceChildren(
        ui.head('Cerebro', 'Lo que Teamit le dice a sus agentes de IA: qué le afecta a cada uno, y mejorarlo midiendo antes de activar. Los borradores no se usan hasta activarlos; todo queda en la historia y se puede deshacer.'),
        h('div', { class: 'cb-top' },
          ui.tabs([
            { id: 'mapa', label: 'Mapa de agentes' },
            { id: 'prompts', label: 'Prompts', count: d.prompts.length },
            { id: 'agentes', label: 'Agentes', count: d.agents.length },
            { id: 'habilidades', label: 'Habilidades', count: d.skills.length },
            { id: 'casos', label: 'Casos de prueba' },
            { id: 'mejoras', label: 'Mejoras pedidas', count: d.tool_requests || '' },
            { id: 'conectar', label: 'Conectar con Claude' },
          ], tab, (t) => go(t)),
          h('div', { class: 'cb-sum muted small' }, nf(customized) + ' cambiados · ' + nf(d.prompts.filter((p) => p.locked).length) + ' bloqueados')),
        body);
      try {
        if (tab === 'mapa') await C2().mapTab(body, d, sel, go);
        else if (tab === 'casos') await C2().casesTab(body, d, sel, go);
        else if (tab === 'prompts') await promptsTab(body, d, sel, go);
        else if (tab === 'agentes') await agentsTab(body, d, sel, go);
        else if (tab === 'habilidades') await skillsTab(body, d, sel, go);
        else if (tab === 'mejoras') await TM.hubDiseno.mejorasTab(body);
        else await connectTab(body, d, go);
      } catch (e) { body.replaceChildren(ui.notice(e.message, 'bad', { icon: 'x' })); }
    },
  });
})();
