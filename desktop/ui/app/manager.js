// «El Manager digiere» (src/manager.js): el «Parte del día» en la Bandeja y las piezas que reutiliza la pantalla del IT Manager.
// Cada propuesta dice lo que haría («Voy a…»), por qué y qué miró, con «Hazlo», «Hazlo siempre así», «Así no» e «Ignorar».
// Lo que escribe en Gestión solo se hace tras ver cada cambio y pulsar «Aprobar».
(function () {
  const { h, ui, icon } = TM;
  const api = (path, body, method) => TM.api('/api/manager/' + path, body === undefined ? undefined : { method: method || 'POST', body });
  let meta = null;
  const loadMeta = async () => (meta = meta || (await api('')));
  const CLASS = { act: 'Lo sigo yo', delegate: 'Lo encargo', batch: 'Cambio en Gestión', inform: 'Para que lo sepas', decide: 'Decides tú' };

  /** La lista de cambios en Gestión que se van a escribir; true solo si se pulsa «Aprobar». */
  function approve(list) {
    const body = h('div', null,
      h('p', { class: 'muted' }, list.length === 1 ? 'Esto se escribe en Gestión con tu cuenta:' : 'Estos ' + list.length + ' cambios se escriben en Gestión con tu cuenta:'),
      h('ul', { class: 'mg-changes' }, list.map((p) => h('li', null,
        h('b', null, (p.gestion.label || 'Cambio') + (p.gestion.ref ? ' · #' + p.gestion.ref : '')),
        h('div', { class: 'muted small' }, p.title),
        p.gestion.text ? h('div', { class: 'mg-quote' }, p.gestion.text) : null,
        p.gestion.off ? h('div', { class: 'notice bad small' }, p.gestion.off) : null))));
    return TM.modal({ title: 'Revisa antes de escribir en Gestión', wide: true, body, actions: [{ label: 'Aprobar', primary: true, run: () => true }] }).then((v) => v === true);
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

  /** Una propuesta: casilla, lo que haría, por qué, qué miró y los botones. */
  function line(p, o) {
    const box = h('input', { type: 'checkbox', class: 'mg-chk', 'aria-label': 'Marcar' });
    box.checked = o.marked.has(p.id);
    box.onchange = () => { box.checked ? o.marked.add(p.id) : o.marked.delete(p.id); o.onMark(); };
    const wrap = (fn) => () => fn().catch((e) => TM.toast(e.message, { kind: 'bad' }));
    return h('div', { class: 'mg-line' + (p.critical ? ' crit' : '') },
      p.triage === 'decide' && !p.plan.key ? h('span', { class: 'mg-chk-sp' }) : box,
      h('div', { class: 'mg-main' },
        h('div', { class: 'mg-t' }, h('span', { class: 'mg-cls' }, CLASS[p.triage] || ''), h('span', { class: 'ellipsis' }, p.title),
          p.client ? h('span', { class: 'mg-cli' }, p.client) : null,
          p.link && !p.link.startsWith('#') ? h('a', { class: 'mg-ext', href: p.link, target: '_blank', rel: 'noopener', title: 'Abrir el origen' }, icon('out', 12)) : null),
        h('div', { class: 'mg-say' }, p.say),
        h('div', { class: 'mg-why' }, p.why + (p.rule_id ? ' · regla aprendida' : '')),
        p.seen ? h('div', { class: 'mg-seen' }, icon('eye', 12), p.seen) : null,
        h('div', { class: 'mg-acts' },
          p.triage === 'decide' && !p.plan.key ? null : ui.btn(p.gestion ? 'Hazlo…' : p.triage === 'inform' ? 'Leído' : 'Hazlo', { small: true, primary: true, onclick: wrap(() => doOne(p, {}, o.reload)) }),
          p.triage === 'decide' || p.triage === 'inform' ? null : ui.btn('Hazlo siempre así', { small: true, ghost: true, onclick: wrap(() => doOne(p, { always: true }, o.reload)) }),
          ui.btn('Así no', { small: true, ghost: true, onclick: wrap(() => correct(p, o.reload)) }),
          ui.btn('Ignorar', { small: true, ghost: true, onclick: wrap(async () => { await api('items/' + p.id + '/ignore', {}); o.reload(); }) }))));
  }

  /** «Hazlo todo lo marcado»: lo de Gestión, solo tras ver la lista y pulsar «Aprobar». */
  async function doMarked(list, marked, reload) {
    const chosen = list.filter((p) => marked.has(p.id));
    if (!chosen.length) return;
    const gestion = chosen.filter((p) => p.gestion);
    if (gestion.length && !(await approve(gestion))) return;
    const r = await api('do', { ids: chosen.map((p) => p.id), confirm: gestion.length > 0 });
    const bad = r.results.filter((x) => x.status === 'failed');
    TM.toast(r.done + ' hechas' + (bad.length ? ' · ' + bad.length + ' no se pudieron: ' + bad[0].error : ''), { kind: bad.length ? 'bad' : 'ok' });
    marked.clear();
    reload();
  }

  /** Lo que hizo él (o tú con «Hazlo»): «Bien hecho» y «Deshacer». */
  function doneLine(l, reload) {
    const wrap = (fn) => () => fn().catch((e) => TM.toast(e.message, { kind: 'bad' }));
    return h('div', { class: 'mg-line done' }, h('span', { class: 'mg-glyph' }, icon(l.undone_at ? 'refresh' : 'check', 13)),
      h('div', { class: 'mg-main' },
        h('div', { class: 'mg-t' }, h('span', { class: 'mg-cls' }, l.kind_label), h('span', { class: 'ellipsis' }, l.title)),
        l.detail ? h('div', { class: 'mg-why' }, l.detail) : null,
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

  /** Lista de propuestas con «Hazlo todo lo marcado». o: { limit, reload } */
  function proposals(list, o) {
    const marked = o.marked || new Set();
    let all = false;
    const wrap = h('div', { class: 'mg-list' });
    const btn = ui.btn('Hazlo todo lo marcado', { small: true, primary: true, onclick: () => doMarked(list, marked, o.reload) });
    const pick = ui.btn('Marcar lo que no es tuyo decidir', { small: true, ghost: true, onclick: () => {
      for (const p of list) if (p.triage !== 'decide' && !p.gestion) marked.add(p.id);
      paint();
    } });
    const onMark = () => { btn.disabled = !marked.size; btn.lastChild.textContent = 'Hazlo todo lo marcado' + (marked.size ? ' (' + marked.size + ')' : ''); };
    function paint() {
      const shown = all ? list : list.slice(0, o.limit || 8);
      wrap.replaceChildren(...shown.map((p) => line(p, { marked, onMark, reload: o.reload })),
        list.length > shown.length ? h('button', { class: 'ba-more', type: 'button', onclick: () => { all = true; paint(); } }, 'Ver las ' + list.length) : null,
        list.length ? h('div', { class: 'mg-foot' }, pick, btn) : null);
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
    const c = p.counts || {};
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
      p.proposals.length ? proposals(p.proposals, { reload, limit: 6 }) : h('div', { class: 'muted mg-none' }, 'Nada pendiente.'),
      p.done.length ? h('details', { class: 'mg-done' }, h('summary', null, 'Lo que he hecho desde el último parte (' + p.done.length + ')'), p.done.slice(0, 20).map((l) => doneLine(l, reload))) : null);
    out.push(el);
    return out;
  }

  TM.manager = { parte, proposals, doneLine, offerLine, loadMeta, api, CLASS };
})();
