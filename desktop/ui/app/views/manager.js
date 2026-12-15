// IT Manager: lo que haría con lo pendiente, lo que ha hecho, «Qué vigilo» (modos por vigilancia y cliente, Modo calma,
// interrupciones al día, hora del parte, modo aprendizaje) y «Lo que ha aprendido» (las reglas de «Cómo actúo yo»).
TM.view('manager', {
  title: 'IT Manager', icon: 'spark', group: 'Trabajo', order: 3, wide: true,
  async render(root, param) {
    const { h, ui, icon } = TM;
    const M = TM.manager;
    let tab = ['vigilo', 'aprendido', 'hecho'].includes(param) ? param : 'haria';
    let logKind = '';
    const reload = () => paint();
    // Lo marcado y los grupos abiertos o plegados se mantienen al volver a pintar.
    const marked = new Set();
    const open = {};
    const MODES = [['act', 'Actúa y me informa'], ['summary', 'Solo resumen'], ['ask', 'Pregúntame'], ['off', 'Apagado']];

    async function haria() {
      const [{ proposals }, { briefing }] = await Promise.all([M.api('proposals'), M.api('briefing')]);
      return [
        briefing && briefing.offers.length ? ui.card({ body: h('div', null, briefing.offers.map((r) => M.offerLine(r, reload))) }) : null,
        proposals.length
          ? h('div', { class: 'mg-parte flat' }, h('div', { class: 'muted mg-intro' }, briefing ? briefing.intro : ''), M.proposals(proposals, { reload, limit: 50, marked, open }))
          : ui.card({ body: ui.empty('Nada pendiente', 'Cuando llegue un aviso, aquí verás lo que haría con él antes de hacerlo.', { icon: 'check' }) }),
      ];
    }

    async function hecho() {
      const { log } = await M.api('log' + (logKind ? '?kind=' + logKind : ''));
      const kinds = [{ id: '', label: 'Todo' }, { id: 'delegated', label: 'Encargos' }, { id: 'handled', label: 'Lo siguió él' }, { id: 'gestion', label: 'Gestión' },
        { id: 'informed', label: 'Informado' }, { id: 'corrected', label: 'Correcciones' }, { id: 'ignored', label: 'Ignorado' }, { id: 'undone', label: 'Deshecho' }];
      return [
        h('div', { class: 'mg-filter' }, ui.chips(kinds, logKind, (v) => { logKind = v; paint(); })),
        log.length ? h('div', { class: 'mg-list' }, log.map((l) => h('div', null, M.doneLine(l, reload), h('div', { class: 'mg-when' }, TM.ago ? TM.ago(l.created_at) : new Date(l.created_at).toLocaleString()))))
          : ui.card({ body: ui.empty('Todavía nada', 'Aquí queda todo lo que haga el IT Manager (o lo que le digas que haga), con «Bien hecho» y «Deshacer».', { icon: 'activity' }) }),
      ];
    }

    async function vigilo() {
      const d = await M.api('');
      const s = d.settings;
      const save = async (patch) => { await M.api('settings', patch, 'PUT'); TM.toast('Guardado', { kind: 'ok' }); };
      const max = ui.input({ type: 'number', value: s.max_interrupts, min: 0, max: 50 });
      max.style.width = '80px';
      max.onchange = () => save({ max_interrupts: Number(max.value) }).catch((e) => TM.toast(e.message, { kind: 'bad' }));
      const times = ui.chips([{ id: '09:00', label: '9:00' }, { id: '15:00', label: '15:00' }], s.briefing_times, (v) => {
        if (!v.length) { TM.toast('Al menos una hora', { kind: 'bad' }); return; }
        save({ briefing_times: v }).catch((e) => TM.toast(e.message, { kind: 'bad' }));
      }, { multi: true });
      const row = (label, hint, control) => h('div', { class: 'mg-set' }, h('div', { class: 'grow' }, h('b', null, label), h('div', { class: 'muted small' }, hint)), control);
      const settings = ui.card({ body: h('div', null,
        row('Modo aprendizaje', 'No hace nada por su cuenta: te dice lo que haría y aprende de tus respuestas. Lo que escribe en Gestión siempre te lo pregunta.', ui.toggle(s.training, (v) => save({ training: v }))),
        row('Modo calma', 'Solo te interrumpe lo crítico (seguridad, caídas, plazos que vencen hoy). Todo lo demás, al parte.', ui.toggle(s.calm, (v) => save({ calm: v }))),
        row('Interrupciones al día', 'Como mucho, cuántas tarjetas te levantan la mano al día.', max),
        row('Parte del día', 'A qué hora te prepara el parte con lo que haría.', times)) });
      const week = (c) => c.total ? c.total + ' esta semana: ' + [c.decide && c.decide + ' para ti', c.delegate && c.delegate + ' encargos', c.batch && c.batch + ' Gestión', c.act && c.act + ' los sigue', c.inform && c.inform + ' informativos'].filter(Boolean).join(', ') : 'Nada esta semana';
      const watches = d.watches.map((w) => {
        const mode = ui.select(MODES, w.mode, { onchange: async (v) => { try { await M.api('watches/' + w.id, { mode: v }, 'PUT'); TM.toast('Guardado', { kind: 'ok' }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); } } });
        const train = ui.select([['', 'Modo aprendizaje: el general'], ['1', 'Modo aprendizaje: sí'], ['0', 'Modo aprendizaje: no']], w.training === null ? '' : w.training ? '1' : '0', {
          onchange: async (v) => { try { await M.api('watches/' + w.id, { training: v === '' ? null : v === '1' }, 'PUT'); TM.toast('Guardado', { kind: 'ok' }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); } } });
        const clients = h('div', { class: 'mg-clients' },
          w.clients.map((c) => h('span', { class: 'mg-cmode' }, c.client + ': ' + (MODES.find((m) => m[0] === c.mode) || [])[1],
            h('button', { class: 'icon-btn', type: 'button', title: 'Quitar', 'aria-label': 'Quitar', onclick: async () => { await M.api('watches/' + w.id, { client: c.client, mode: null }, 'PUT'); paint(); } }, icon('trash', 12)))),
          ui.btn('Por cliente', { small: true, ghost: true, icon: 'plus', onclick: async () => {
            const v = await TM.form({ title: 'Modo para un cliente en «' + w.name + '»', fields: [
              { name: 'client', label: 'Cliente', placeholder: 'Tal cual aparece en los avisos' },
              { name: 'mode', label: 'Modo', type: 'select', options: MODES, value: 'summary' }] });
            if (!v || !v.client) return;
            await M.api('watches/' + w.id, { client: v.client, mode: v.mode }, 'PUT');
            paint();
          } }));
        return h('div', { class: 'mg-watch' },
          h('div', { class: 'mg-wt' }, h('b', { class: 'ellipsis' }, w.name), h('span', { class: 'muted small' }, (w.kind === 'team' ? 'Del equipo' : 'Tuya') + ' · cada ' + w.interval_minutes + ' min'),
            !w.mode_set ? h('span', { class: 'muted small' }, ' · de serie') : null),
          h('div', { class: 'muted small' }, week(w.week)),
          h('div', { class: 'mg-wc' }, mode, train), clients);
      });
      // Pausa de la actualización: todas apagadas mientras se ajustan (se encienden aquí, una a una, con su modo).
      const paused = d.watch_pause ? h('div', { class: 'notice', role: 'status' }, icon('tune', 16), h('span', null, d.watch_pause.notice)) : null;
      return [settings, h('h2', { class: 'mg-h2' }, 'Qué vigilo'), paused, h('div', { class: 'mg-watches' }, watches)];
    }

    async function aprendido() {
      const d = await M.api('');
      if (!d.rules.length) return [ui.card({ body: ui.empty('Aún no le has enseñado nada', 'Cada «Así no» o «Hazlo siempre así» deja aquí una regla que puedes editar o retirar.', { icon: 'bulb' }) })];
      return [h('div', { class: 'mg-rules' }, d.rules.map((r) => h('div', { class: 'mg-rule' },
        h('div', { class: 'mg-t' }, h('span', { class: 'mg-cls' }, r.state_label), h('b', { class: 'ellipsis' }, r.sentence)),
        r.explanation ? h('div', { class: 'mg-say' }, r.explanation) : null,
        h('div', { class: 'muted small' }, [
          'Confianza ' + r.confidence, r.uses ? 'aplicada ' + r.uses + (r.uses === 1 ? ' vez' : ' veces') : 'aún sin aplicar',
          r.last_correction ? 'última corrección: «' + r.last_correction + '»' : '', r.example ? 'ejemplo: ' + r.example : '',
          !r.can_auto ? 'siempre te lo propone (Gestión o credenciales)' : ''].filter(Boolean).join(' · ')),
        h('div', { class: 'mg-acts' },
          r.state === 'offered' ? M.offerLine(r, reload) : null,
          r.state === 'auto' ? ui.btn('Que me lo vuelva a proponer', { small: true, ghost: true, onclick: async () => { await M.api('rules/' + r.id, { state: 'propose' }, 'PUT'); paint(); } }) : null,
          ui.btn('Editar', { small: true, ghost: true, onclick: async () => {
            const v = await TM.form({ title: 'Editar regla', sub: r.situation_label + (r.client ? ' · ' + r.client : ''), fields: [
              { name: 'action', label: 'Qué hace', type: 'select', options: Object.entries(M.CLASS), value: r.action },
              { name: 'agent', label: 'A quién (si lo encarga)', type: 'select', options: [['', '—'], ...d.agents.map((a) => [a.id, a.name])], value: r.agent || '' },
              { name: 'explanation', label: 'Cómo', type: 'textarea', value: r.explanation }] });
            if (!v) return;
            await M.api('rules/' + r.id, v, 'PUT');
            paint();
          } }),
          ui.btn('Retirar', { small: true, ghost: true, onclick: async () => {
            if (!(await TM.confirm('El IT Manager dejará de aplicar esta regla: «' + r.sentence + '».', { title: 'Retirar regla', ok: 'Retirar' }))) return;
            await M.api('rules/' + r.id, { state: 'revoked' }, 'PUT');
            paint();
          } })))))];
    }

    async function paint() {
      const tabs = ui.tabs([{ id: 'haria', label: 'Lo que haría' }, { id: 'hecho', label: 'Lo que ha hecho' }, { id: 'vigilo', label: 'Qué vigilo' }, { id: 'aprendido', label: 'Lo que ha aprendido' }], tab, (id) => {
        tab = id;
        history.replaceState(null, '', '#/manager' + (id === 'haria' ? '' : '/' + id));
        paint();
      });
      const head = ui.head('IT Manager', 'Revisa por ti, te dice lo que haría y aprende de tus respuestas. Solo te interrumpe lo crítico.');
      const page = (...kids) => root.replaceChildren(h('div', { class: 'mg-page' }, head, tabs, ...kids));
      page(ui.loading());
      try {
        const body = await ({ haria, hecho, vigilo, aprendido })[tab]();
        page(...body.filter(Boolean));
      } catch (e) {
        page(ui.notice(e.message, 'bad', { icon: 'plug' }));
      }
    }
    await paint();
  },
});
