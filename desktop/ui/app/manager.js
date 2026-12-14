// «El Manager digiere» (src/manager.js): el «Parte del día» en la Bandeja y las piezas que reutiliza la pantalla del IT Manager.
// Cada propuesta enseña lo que haría de verdad: el cambio en Gestión con su texto exacto (y los campos de → a), o el encargo
// completo con su agente; por qué y qué miró, con enlace a la incidencia o el proyecto. Se agrupa por tipo; con casillas se
// hace, ignora o da por leído en bloque. Lo que escribe en Gestión solo se hace tras ver cada cambio y pulsar «Aprobar».
(function () {
  const { h, ui, icon } = TM;
  const api = (path, body, method) => TM.api('/api/manager/' + path, body === undefined ? undefined : { method: method || 'POST', body });
  let meta = null;
  const loadMeta = async () => (meta = meta || (await api('')));
  const CLASS = { act: 'Lo sigo yo', delegate: 'Lo encargo', batch: 'Cambio en Gestión', inform: 'Para que lo sepas', decide: 'Decides tú' };
  const GROUPS = [
    { id: 'decide', label: 'Decides tú' }, { id: 'batch', label: 'Cambios en Gestión' }, { id: 'delegate', label: 'Encargos' },
    { id: 'act', label: 'Lo sigo yo' }, { id: 'inform', label: 'Para que lo sepas', closed: true },
  ];

  /** Abre fuera de Teamit (el navegador): en el escritorio, con Windows; nunca con un <a target=_blank>, que el webview ignora. */
  const openExt = (url) => { if (/^https?:\/\//i.test(url || '')) TM.inv('open_url', { url }); };
  const extLink = (url, label, o = {}) => {
    if (!/^https?:\/\//i.test(url || '')) return label ? h('span', { class: o.class || '' }, label) : null;
    return h('button', { type: 'button', class: 'mg-a ' + (o.class || ''), title: o.title || 'Abrir en Gestión', onclick: (e) => { e.stopPropagation(); openExt(url); } },
      label ? h('span', { class: 'mg-a-t' }, label) : null, icon('out', 12));
  };
  const wrapErr = (fn) => () => Promise.resolve().then(fn).catch((e) => TM.toast(e.message, { kind: 'bad' }));
  const canBulk = (p) => (p.bulk ? !!p.bulk.ok : p.triage !== 'decide' && !(p.gestion && p.gestion.off));

  /** Texto largo: unas tres líneas y «Ver todo» para leerlo entero, sin cortar nunca sin forma de verlo. */
  function clamp(text, o = {}) {
    const body = h('div', { class: 'mg-clamp ' + (o.class || '') }, text);
    const more = h('button', { type: 'button', class: 'mg-more', hidden: true }, 'Ver todo');
    let open = false;
    more.onclick = (e) => { e.stopPropagation(); open = !open; body.classList.toggle('open', open); more.textContent = open ? 'Ver menos' : 'Ver todo'; };
    const check = () => { if (!open) more.hidden = !(body.scrollHeight > body.clientHeight + 2); };
    if (window.ResizeObserver) new ResizeObserver(check).observe(body); else requestAnimationFrame(check);
    return h('div', { class: 'mg-clampw' }, body, more);
  }

  /** «Editar» en la misma fila: el texto para Gestión o el encargo. Lo guardado es lo que se usa al hacerlo, y le enseña. */
  function editor(p, current, label, reload) {
    const box = h('div', { class: 'mg-edit' });
    const ta = ui.textarea({ value: current, rows: Math.min(14, Math.max(4, String(current).split('\n').length + 1)) });
    box.append(ta, h('div', { class: 'mg-acts' },
      ui.btn('Guardar', { small: true, primary: true, onclick: async () => {
        const r = await api('items/' + p.id + '/edit', { text: ta.value });
        TM.toast(r.changed ? 'Guardado: lo haré con este texto y tomo nota de cómo lo escribes' : 'Sin cambios', { kind: 'ok' });
        reload();
      } }),
      ui.btn('Cancelar', { small: true, ghost: true, onclick: () => box.dispatchEvent(new CustomEvent('mg-cancel', { bubbles: true })) }),
      h('span', { class: 'muted small' }, label)));
    setTimeout(() => ta.focus(), 20);
    return box;
  }

  /** Lo que se escribiría en Gestión: dónde, qué campos cambian y el texto exacto. */
  function changeView(c, o = {}) {
    return h('div', { class: 'mg-change' },
      h('div', { class: 'mg-ch-h' }, icon('ticket', 13), h('b', null, c.label || 'Cambio'), h('span', { class: 'muted' }, ' en '),
        extLink(c.url, c.target, { title: 'Abrir la incidencia en Gestión' }) || h('span', null, c.target),
        c.edited ? h('span', { class: 'mg-tag' }, 'Editado por ti') : null),
      c.fields && c.fields.length ? h('div', { class: 'mg-fields' }, c.fields.map((f) => h('div', { class: 'mg-field' },
        h('span', { class: 'muted' }, f.label + ': '), f.from ? h('span', null, f.from) : h('span', { class: 'muted' }, '(actual)'), h('span', { class: 'mg-arrow' }, icon('chev', 11)), h('b', null, f.to || '—')))) : null,
      c.text ? h('div', { class: 'mg-txt' }, h('div', { class: 'mg-lbl' }, c.text_label || 'Texto'), o.full ? h('div', { class: 'mg-quote' }, c.text) : h('div', { class: 'mg-quote' }, clamp(c.text))) : null,
      c.off ? h('div', { class: 'notice bad small' }, c.off) : null);
  }

  /** El encargo completo que recibe el agente. */
  function delegationView(d) {
    return h('div', { class: 'mg-change' },
      h('div', { class: 'mg-ch-h' }, icon('person', 13), h('b', null, 'Encargo a ' + (d.agent_name || d.agent)),
        d.edited ? h('span', { class: 'mg-tag' }, 'Editado por ti') : null),
      h('div', { class: 'mg-txt' }, h('div', { class: 'mg-lbl' }, 'Lo que recibe'), h('div', { class: 'mg-quote' }, clamp(d.brief))));
  }

  /** La lista de cambios en Gestión que se van a escribir (y lo que queda fuera); true solo si se pulsa «Aprobar». */
  function approve(list, o = {}) {
    const others = o.others || [];
    const excluded = o.excluded || [];
    const body = h('div', { class: 'mg-approve' },
      h('p', { class: 'muted' }, list.length === 1 ? 'Esto se escribe en Gestión con tu cuenta. Revísalo antes de aprobar:' : 'Estos ' + list.length + ' cambios se escriben en Gestión con tu cuenta. Revísalos antes de aprobar:'),
      h('div', { class: 'mg-changes' }, list.map((p) => h('div', { class: 'mg-ap' },
        h('div', { class: 'mg-ap-t' }, p.title, p.client ? h('span', { class: 'muted' }, ' · ' + p.client) : null),
        p.change ? changeView(p.change, { full: true }) : h('div', { class: 'mg-quote' }, (p.gestion && p.gestion.text) || '')))),
      others.length ? h('div', { class: 'mg-ap-more' }, h('b', null, 'Y además, sin escribir en Gestión:'),
        h('ul', null, others.map((p) => h('li', null, (CLASS[p.triage] || '') + ': ' + p.title)))) : null,
      excluded.length ? h('div', { class: 'mg-ap-more' }, h('b', null, 'Se quedan fuera:'),
        h('ul', null, excluded.map((p) => h('li', null, p.title + ' — ' + ((p.bulk && p.bulk.reason) || 'no se puede en bloque'))))) : null);
    return TM.modal({ title: list.length ? 'Revisa antes de escribir en Gestión' : 'Revisa lo que voy a hacer', wide: true, body, actions: [{ label: list.length ? 'Aprobar' : 'Hazlo', primary: true, run: () => true }] }).then((v) => v === true);
  }

  async function doOne(p, o = {}, done) {
    if (p.gestion && !(await approve([p]))) return;
    const r = await api('items/' + p.id + '/do', { always: !!o.always, confirm: !!p.gestion });
    if (r.status === 'failed') throw new Error(r.error || 'No se pudo hacer');
    TM.toast((r.done || 'Hecho') + (r.rule ? ' · lo recordaré' : ''), { kind: 'ok' });
    done();
  }

  /** «Así no»: qué harías, cómo y para qué (este caso, este cliente o siempre). */
  async function correct(p, done) {
    const m = await loadMeta();
    const action = ui.select(Object.entries(CLASS).map(([v, l]) => [v, l]), p.triage === 'decide' ? 'delegate' : 'decide');
    const agent = ui.select([['', 'Elige agente'], ...m.agents.map((a) => [a.id, a.name])], p.agent || '');
    const agentField = ui.field('A quién', agent);
    const sync = () => { agentField.hidden = action.value !== 'delegate'; };
    action.addEventListener('change', sync); sync();
    const text = ui.textarea({ rows: 3, placeholder: 'Cómo lo harías tú. P. ej.: «Lo de Excel de este cliente lo mira primero Soporte N2»' });
    let scope = p.client ? 'client' : 'always';
    const scopes = ui.chips([{ id: 'case', label: 'Solo este caso' }, ...(p.client ? [{ id: 'client', label: 'Siempre con ' + p.client }] : []), { id: 'always', label: 'Siempre' }], scope, (v) => { scope = v; });
    const run = h('input', { type: 'checkbox' });
    const body = h('div', { class: 'form' },
      h('p', { class: 'muted' }, 'Proponía: ' + (p.say || CLASS[p.triage])),
      ui.field('Qué harías', action), agentField, ui.field('Cómo', text), ui.field('Para', scopes),
      h('label', { class: 'check' }, run, 'Y hazlo ya así'));
    const ok = await TM.modal({ title: 'Así no', wide: true, body, actions: [{ label: 'Enseñárselo', primary: true, run: () => {
      if (action.value === 'delegate' && !agent.value) throw new Error('Elige a qué agente');
      return true;
    } }] });
    if (!ok) return;
    const r = await api('items/' + p.id + '/correct', { action: action.value, agent: agent.value || null, text: text.value.trim(), scope, run: run.checked && action.value !== 'batch' });
    TM.toast(r.rule ? 'Aprendido: ' + r.rule.sentence : 'Corregido para este caso', { kind: 'ok' });
    done();
  }

  /** Lo que miró, con «Miré la incidencia #…» como enlace a Gestión. */
  function seenView(p) {
    if (!p.seen) return null;
    const head = p.seen_head && p.seen.startsWith(p.seen_head) ? p.seen_head : '';
    const rest = head ? p.seen.slice(head.length).replace(/^\s*·\s*/, '') : p.seen;
    return h('div', { class: 'mg-seen' }, icon('eye', 12),
      h('span', null, head ? (extLink(p.seen_link, head, { title: 'Abrir en Gestión' }) || head) : null, head && rest ? ' · ' : '', rest));
  }

  /** Una propuesta: a la izquierda qué y por qué; a la derecha lo que haría (el cambio o el encargo) y los botones. */
  function line(p, o) {
    const bulk = canBulk(p);
    const box = h('input', { type: 'checkbox', class: 'mg-chk', 'aria-label': 'Marcar «' + p.title + '»' });
    box.checked = o.marked.has(p.id);
    box.onchange = () => { box.checked ? o.marked.add(p.id) : o.marked.delete(p.id); row.classList.toggle('sel', box.checked); o.onMark(); };
    const url = p.target && p.target.url;
    const title = h('div', { class: 'mg-t' },
      p.critical ? h('span', { class: 'mg-cls crit' }, 'Crítico') : null,
      h('span', { class: 'mg-title' }, p.title),
      p.client ? (url ? extLink(url, p.client, { class: 'mg-cli', title: 'Abrir ' + ((p.target.label || 'el origen').toLowerCase()) + ' en Gestión' }) : h('span', { class: 'mg-cli' }, p.client))
        : url ? extLink(url, '', { title: 'Abrir ' + ((p.target.label || 'el origen').toLowerCase()) + ' en Gestión' }) : null);
    const left = h('div', { class: 'mg-l' }, title,
      h('div', { class: 'mg-why' }, p.why + (p.rule_id ? ' · regla aprendida' : '')),
      seenView(p));
    // Lo que haría: el contenido concreto (y «Editar» donde se puede retocar el texto antes de aprobar).
    const right = h('div', { class: 'mg-r' });
    const paintRight = (editing) => {
      const content = [];
      const editable = (p.change && p.change.editable && p.change.text) || (p.delegation && p.delegation.editable);
      if (editing && p.change) content.push(editor(p, p.change.text, p.change.text_label + ' para ' + p.change.target, o.reload));
      else if (editing && p.delegation) content.push(editor(p, p.delegation.brief, 'Lo que recibe ' + (p.delegation.agent_name || 'el agente'), o.reload));
      else {
        content.push(h('div', { class: 'mg-say' }, clamp(p.say)));
        if (p.change) content.push(changeView(p.change));
        else if (p.delegation) content.push(delegationView(p.delegation));
      }
      const noDo = p.triage === 'decide' && !(p.plan && p.plan.key);
      content.push(h('div', { class: 'mg-acts' },
        noDo ? null : ui.btn(p.gestion ? 'Hazlo…' : p.triage === 'inform' ? 'Leído' : 'Hazlo', { small: true, primary: true, title: p.gestion ? 'Te enseño el cambio exacto antes de escribir en Gestión' : '', onclick: wrapErr(() => doOne(p, {}, o.reload)) }),
        p.triage === 'decide' || p.triage === 'inform' ? null : ui.btn('Hazlo siempre así', { small: true, ghost: true, onclick: wrapErr(() => doOne(p, { always: true }, o.reload)) }),
        editable && !editing ? ui.btn('Editar', { small: true, ghost: true, icon: 'edit', onclick: () => paintRight(true) }) : null,
        ui.btn('Así no', { small: true, ghost: true, onclick: wrapErr(() => correct(p, o.reload)) }),
        ui.btn('Ignorar', { small: true, ghost: true, onclick: wrapErr(async () => { await api('items/' + p.id + '/ignore', {}); o.reload(); }) })));
      right.replaceChildren(...content);
    };
    right.addEventListener('mg-cancel', () => paintRight(false));
    paintRight(false);
    const row = h('div', { class: 'mg-line' + (p.critical ? ' crit' : '') + (box.checked ? ' sel' : '') },
      bulk ? box : h('span', { class: 'mg-chk-sp', title: (p.bulk && p.bulk.reason) || 'Esto no se hace en bloque' }),
      h('div', { class: 'mg-main' }, left, right));
    return row;
  }

  /** Lo que hizo él (o tú con «Hazlo»): «Bien hecho» y «Deshacer». */
  function doneLine(l, reload) {
    const wrap = (fn) => () => fn().catch((e) => TM.toast(e.message, { kind: 'bad' }));
    return h('div', { class: 'mg-line done' }, h('span', { class: 'mg-glyph' }, icon(l.undone_at ? 'refresh' : 'check', 13)),
      h('div', { class: 'mg-main one' },
        h('div', { class: 'mg-l' },
          h('div', { class: 'mg-t' }, h('span', { class: 'mg-cls' }, l.kind_label), h('span', { class: 'mg-title' }, l.title)),
          l.detail ? h('div', { class: 'mg-why' }, clamp(l.detail)) : null),
        h('div', { class: 'mg-acts' },
          !l.can_good ? null : l.good ? h('span', { class: 'muted small' }, 'Marcado como bien hecho') : ui.btn('Bien hecho', { small: true, ghost: true, icon: 'check', onclick: wrap(async () => { const r = await api('log/' + l.id + '/good', {}); TM.toast(r.rule ? 'Lo recordaré: ' + r.rule.sentence : 'Anotado', { kind: 'ok' }); reload(); }) }),
          l.started && !l.undone_at ? h('span', { class: 'muted small' }, 'El agente ya ha empezado: se cancela desde el Tablero') : null,
          l.undo ? ui.btn('Deshacer', { small: true, ghost: true, onclick: wrap(async () => { await api('log/' + l.id + '/undo', {}); TM.toast('Deshecho', { kind: 'ok' }); reload(); }) }) : null)));
  }

  /** «¿Lo hago solo a partir de ahora?» */
  function offerLine(r, reload) {
    const wrap = (fn) => () => fn().catch((e) => TM.toast(e.message, { kind: 'bad' }));
    return h('div', { class: 'mg-offer' }, icon('bulb', 15),
      h('div', { class: 'grow' }, h('b', null, '¿Lo hago solo a partir de ahora? '), r.sentence, h('span', { class: 'muted small' }, ' · me has dicho que sí ' + r.confidence + ' veces')),
      ui.btn('Sí, hazlo solo y me informas', { small: true, primary: true, onclick: wrap(async () => { await api('rules/' + r.id + '/graduate', { yes: true }); TM.toast('Hecho: lo hará solo y te lo contará', { kind: 'ok' }); reload(); }) }),
      ui.btn('Sigue proponiéndomelo', { small: true, ghost: true, onclick: wrap(async () => { await api('rules/' + r.id + '/graduate', { yes: false }); reload(); }) }));
  }

  /** «Hazlo con las marcadas»: una sola confirmación con cada cambio en Gestión (y lo que queda fuera, con su porqué). */
  async function doMarked(list, marked, reload) {
    const chosen = list.filter((p) => marked.has(p.id));
    if (!chosen.length) return;
    const ok = chosen.filter(canBulk);
    const excluded = chosen.filter((p) => !canBulk(p));
    const gestion = ok.filter((p) => p.gestion);
    if (!ok.length) { TM.toast('Ninguna de las marcadas se puede hacer en bloque: ' + ((excluded[0].bulk && excluded[0].bulk.reason) || ''), { kind: 'bad' }); return; }
    if ((gestion.length || excluded.length) && !(await approve(gestion, { others: ok.filter((p) => !p.gestion), excluded }))) return;
    const r = await api('do', { ids: ok.map((p) => p.id), confirm: gestion.length > 0 });
    const bad = r.results.filter((x) => x.status === 'failed');
    TM.toast(r.done + (r.done === 1 ? ' hecha' : ' hechas') + (bad.length ? ' · ' + bad.length + ' no se pudieron: ' + bad[0].error : ''), { kind: bad.length ? 'bad' : 'ok' });
    marked.clear();
    reload();
  }

  async function bulkSimple(kind, list, marked, reload) {
    const ids = list.filter((p) => marked.has(p.id)).map((p) => p.id);
    if (!ids.length) return;
    const r = await api(kind, { ids });
    const skipped = r.results.filter((x) => x.status !== 'done');
    const what = kind === 'read' ? (r.done === 1 ? ' leída' : ' leídas') : (r.done === 1 ? ' ignorada' : ' ignoradas');
    TM.toast(r.done + what + (skipped.length ? ' · ' + skipped.length + ' no: ' + skipped[0].error : ''), { kind: skipped.length && !r.done ? 'bad' : 'ok' });
    marked.clear();
    reload();
  }

  /** Propuestas agrupadas por tipo (con su número y plegables), casillas y la barra de lo marcado. o: { limit, reload } */
  function proposals(list, o) {
    const marked = o.marked || new Set();
    const open = o.open || {};
    const shownAll = {};
    const wrap = h('div', { class: 'mg-list' });
    const selectable = list.filter(canBulk);
    const all = h('input', { type: 'checkbox', class: 'mg-chk', 'aria-label': 'Seleccionar todo' });
    all.onchange = () => { if (all.checked) selectable.forEach((p) => marked.add(p.id)); else marked.clear(); paint(); };
    const outN = list.length - selectable.length;
    const head = h('div', { class: 'mg-lhead' },
      selectable.length ? h('label', { class: 'check mg-all' }, all, 'Seleccionar todo') : null,
      outN ? h('span', { class: 'muted small' }, outN + ' sin casilla: lo que decides tú va una a una') : null);
    const count = h('b');
    const bar = h('div', { class: 'mg-bar', role: 'toolbar', 'aria-label': 'Acciones con lo marcado' },
      count,
      ui.btn('Hazlo con las marcadas', { small: true, primary: true, onclick: () => doMarked(list, marked, o.reload) }),
      ui.btn('Ignorar las marcadas', { small: true, onclick: () => bulkSimple('ignore', list, marked, o.reload) }),
      ui.btn('Leído', { small: true, title: 'Da por leído lo que es «Para que lo sepas»', onclick: () => bulkSimple('read', list, marked, o.reload) }),
      h('span', { class: 'grow' }),
      ui.btn('Quitar selección', { small: true, ghost: true, onclick: () => { marked.clear(); paint(); } }));
    const onMark = () => {
      for (const id of [...marked]) if (!list.some((p) => p.id === id)) marked.delete(id);
      bar.hidden = !marked.size;
      count.textContent = marked.size + (marked.size === 1 ? ' seleccionada' : ' seleccionadas');
      all.checked = !!selectable.length && selectable.every((p) => marked.has(p.id));
      all.indeterminate = !all.checked && marked.size > 0;
    };
    function paint() {
      const groups = GROUPS.map((g) => ({ ...g, items: list.filter((p) => p.triage === g.id) })).filter((g) => g.items.length);
      wrap.replaceChildren(head, ...groups.map((g) => {
        const limit = shownAll[g.id] ? g.items.length : (o.limit || 8);
        const d = h('details', { class: 'mg-grp', open: open[g.id] ?? !g.closed },
          h('summary', null, icon('chev', 12), h('span', null, g.label), h('span', { class: 'mg-n' }, String(g.items.length))),
          g.items.slice(0, limit).map((p) => line(p, { marked, onMark, reload: o.reload })),
          g.items.length > limit ? h('button', { class: 'ba-more', type: 'button', onclick: () => { shownAll[g.id] = true; paint(); } }, 'Ver las ' + g.items.length) : null);
        d.addEventListener('toggle', () => { open[g.id] = d.open; });
        return d;
      }), bar);
      onMark();
    }
    paint();
    return wrap;
  }

  /** El «Parte del día» en la Bandeja: un solo bloque (o nada). */
  function parte(box, o = {}) {
    const p = box && box.briefing;
    const offer = box && box.retriage;
    const out = [];
    if (offer && offer.count) {
      out.push(ui.notice(offer.count + ' avisos de antes aún no los ha repasado el IT Manager. «Revisar y limpiar» te enseña antes qué haría con cada uno.', '', { icon: 'spark' }));
    }
    if (!p) return out;
    const reload = o.reload || (() => TM.refresh());
    const el = h('section', { class: 'mg-parte', 'aria-label': p.title },
      h('div', { class: 'mg-hd' },
        h('div', { class: 'grow' }, h('h2', null, p.title), h('div', { class: 'muted' }, p.intro),
          p.training ? h('div', { class: 'mg-train' }, icon('shield', 12), 'Modo aprendizaje: no hago nada sin tu «Hazlo». Cada respuesta me enseña.') : null),
        h('div', { class: 'mg-tools' },
          ui.btn('Qué vigilo', { small: true, ghost: true, icon: 'tune', onclick: () => TM.go('manager', 'vigilo') }),
          p.id ? ui.btn('Visto', { small: true, ghost: true, title: 'Cierra el parte y da por leído lo que solo era para que lo supieras', onclick: async () => {
            const r = await api('briefing/' + p.id + '/seen', {});
            TM.toast('Parte visto' + (r.read ? ' · ' + r.read + ' leídos' : ''), { kind: 'ok' });
            reload();
          } }) : null)),
      (p.offers || []).map((r) => offerLine(r, reload)),
      p.proposals.length ? proposals(p.proposals, { reload, limit: 4 }) : h('div', { class: 'muted mg-none' }, 'Nada pendiente.'),
      p.done.length ? h('details', { class: 'mg-done' }, h('summary', null, 'Lo que he hecho desde el último parte (' + p.done.length + ')'), p.done.slice(0, 20).map((l) => doneLine(l, reload))) : null);
    out.push(el);
    return out;
  }

  TM.manager = { parte, proposals, doneLine, offerLine, loadMeta, api, CLASS, openExt };
})();
