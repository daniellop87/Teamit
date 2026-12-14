// «Poner el equipo a trabajar»: la tarjeta de Integraciones (un botón para administradores, con simulación), el aviso de Hoy
// cuando falta algo y la explicación de «acciones sin aislamiento» en Entorno. Lo que hace cada paso lo dice el servidor
// (src/preparar_equipo.js); aquí solo se pinta el informe.
(function () {
  const { h, ui, api, icon } = TM;
  const LABEL = { hecho: ['Hecho', 'ok'], ya_estaba: ['Ya estaba', ''], no_se_pudo: ['No se pudo', 'bad'], se_haria: ['Se haría', 'blue'], info: ['Sigue igual', ''] };
  const badge = (st) => ui.badge((LABEL[st] || [st])[0], (LABEL[st] || [])[1] || '', { dot: st === 'hecho' || st === 'no_se_pudo' });

  /** El informe: cada paso con su estado y lo que hizo, y al final cómo queda el equipo. */
  function report(r) {
    const steps = r.steps.map((s, i) => {
      // Del hub se enseña el resumen (son cientos de herramientas); de lo demás, cada elemento.
      const items = s.id === 'hub' ? s.items.filter((x) => x.status === 'no_se_pudo') : s.items;
      return h('div', { class: 'col prep-step', style: 'gap:4px' },
        h('div', { class: 'row', style: 'gap:8px' }, h('b', { class: 'grow' }, (i + 1) + '. ' + s.title), badge(s.status)),
        s.summary ? h('div', { class: 'muted small' }, s.summary) : null,
        items.length ? h('ul', { class: 'prep-items' }, items.slice(0, 30).map((x) => h('li', null,
          h('span', { class: 'prep-name' }, x.name), ' ', badge(x.status), x.detail ? h('span', { class: 'muted small' }, ' ' + x.detail) : null))) : null,
        items.length > 30 ? h('div', { class: 'muted small' }, '… y ' + (items.length - 30) + ' más') : null);
    });
    const list = (title, xs, kind) => h('div', { class: 'col', style: 'gap:4px' }, h('b', null, title),
      xs.length ? h('ul', { class: 'prep-items' }, xs.map((x) => h('li', { class: kind ? 'prep-' + kind : '' }, x))) : h('div', { class: 'muted small' }, 'Nada.'));
    return h('div', { class: 'col prep-report', style: 'gap:12px' },
      r.dry_run ? ui.notice('Simulación: no se ha cambiado nada. Esto es lo que se haría.', 'blue', { icon: 'eye' }) : ui.notice('Hecho por ' + r.author + '. Todo queda en el registro de actividad.', 'ok', { icon: 'check' }),
      ...steps,
      h('div', { class: 'card col', style: 'gap:10px;padding:12px' },
        h('b', null, 'Cómo queda el equipo'),
        list('Hace solo', r.status.alone, 'ok'),
        list('Sigue preguntando', r.status.asks),
        list('Bloqueado', r.status.blocked, 'bad')));
  }

  async function run(dry, after) {
    let r;
    try { r = await api('equipo/preparar', { method: 'POST', body: { dry_run: dry } }); } catch (e) { TM.toast(e.message || 'No se pudo', { kind: 'bad' }); return; }
    await TM.modal({ title: dry ? 'Poner el equipo a trabajar · simulación' : 'El equipo, listo para trabajar', wide: true, body: report(r),
      cancelLabel: 'Cerrar',
      actions: dry ? [{ label: 'Hacerlo de verdad', primary: true, run: () => { setTimeout(() => run(false, after), 0); return true; } }] : [] });
    if (!dry && after) after(r);
  }

  /** Tarjeta de Integraciones (solo administradores). */
  function card(onDone) {
    if (!TM.isAdmin()) return null;
    const box = h('div', { class: 'prep-card-box' });
    (async () => {
      let st = null;
      try { st = await api('equipo/preparar'); } catch { st = null; }
      const sub = !st ? 'Deja al equipo en condiciones de hacer lo que le pides, sin quitar ninguna barrera de seguridad.'
        : st.incomplete ? (st.last_run ? 'Hay cosas por preparar (' + st.pending_count + ').' : 'Todavía no se ha hecho.') + ' Lista de nuevo las herramientas, deja como consulta lo que solo lee, permite las escrituras de diseño del hub y apuntar intervenciones en la CMDB, intenta activar las fuentes de infraestructura y deja General en «actúan solos». Lo crítico y Gestión siguen preguntando.'
          : 'Preparado. Puedes repetirlo cuando añadas integraciones: no cambia lo que ya está bien.';
      box.replaceChildren(h('div', { class: 'card mcp-write' + (st && !st.incomplete ? ' on' : '') },
        h('span', { class: 'mcp-wico' }, icon('bolt', 18)),
        h('div', { class: 'grow' }, h('b', null, 'Poner el equipo a trabajar'), h('div', { class: 'muted small' }, sub)),
        ui.btn('Simular', { small: true, ghost: true, onclick: () => run(true, onDone) }),
        ui.btn(st && !st.incomplete ? 'Repetir' : 'Poner a trabajar', { small: true, primary: !st || st.incomplete, onclick: () => run(false, onDone) })));
    })();
    return box;
  }

  /** Aviso de Hoy para administradores cuando falta algo (null si está todo). */
  async function banner() {
    if (!TM.isAdmin()) return null;
    let st;
    try { st = await api('equipo/preparar'); } catch { return null; }
    if (!st.incomplete) return null;
    return ui.notice(h('span', null, h('b', null, 'El equipo no está listo para trabajar solo. '), st.last_run ? 'Hay ' + st.pending_count + ' cosas por preparar.' : 'Prepáralo en un clic: consultas, reglas de diseño, infraestructura y autonomía.'), 'warn', { icon: 'bolt',
      action: ui.btn('Poner a trabajar', { small: true, primary: true, onclick: () => run(false, () => TM.go('hoy')) }) });
  }

  /** Tarjeta de Entorno: acciones sin aislamiento (solo se explica; nunca se enciende desde aquí). */
  async function entorno() {
    let st;
    try { st = await api('equipo/preparar'); } catch { return null; }
    const u = st.unsandboxed;
    if (!u) return null;
    return ui.card({ title: 'Acciones sin aislamiento', icon: 'shield', right: ui.badge(u.on ? 'Encendido' : 'Apagado', u.on ? 'bad' : 'ok', { dot: true }),
      body: h('div', { class: 'col', style: 'gap:8px' },
        h('div', null, u.explanation),
        h('div', { class: 'muted small' }, 'Variable ', h('code', null, u.variable), ' (' + (u.on ? '=1' : 'sin poner') + '). Aislamiento: ' + u.sandbox + '. Para cambiarla hay que ponerla o quitarla al arrancar Teamit y reiniciarlo; Teamit no la toca.')) });
  }

  TM.equipoListo = { card, banner, entorno, report };
})();
