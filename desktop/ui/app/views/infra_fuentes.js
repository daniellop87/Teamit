// Las fuentes de infraestructura en la aplicación: la tarjeta de Integraciones (qué fuentes para observar la
// infraestructura de los clientes están conectadas: CMDB, Zabbix, NinjaOne, UniFi, phpIPAM, Plenit y las auditorías M365) y la sección
// «Fuentes de infraestructura» del mapa de Cerebro («Qué le afecta»).
(function () {
  const { h, ui, api, icon } = TM;
  const dot = (ok) => h('span', { style: 'width:8px;height:8px;border-radius:50%;flex:none;background:' + (ok ? 'var(--ok)' : 'var(--tx4)') });

  /** La tarjeta de Integraciones. Devuelve un contenedor que se rellena solo. */
  function card(opts = {}) {
    const box = h('div', { class: 'infra-card-box' });
    (async () => {
      let d;
      try { d = await api('infra-sources'); } catch { box.replaceChildren(); return; }
      // El panel de auditorías M365 está preparado en Teamit: si falta, se conecta desde aquí (pide sus tres credenciales).
      const addAudit = (s) => (s.id === 'auditoria' && !s.present && opts.onAddAudit
        ? ui.btn('Conectar', { small: true, ghost: true, icon: 'plus', title: 'Pide sus tres credenciales', onclick: (e) => { e.stopPropagation(); opts.onAddAudit(); } }) : null);
      const chips = h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px' }, d.sources.map((s) => h('div', { class: 'card', style: 'padding:8px 10px;display:flex;flex-direction:column;gap:2px', title: s.role },
        h('div', { class: 'row', style: 'gap:6px' }, dot(s.connected), h('b', { class: 'grow ellipsis small' }, s.label), s.main ? ui.badge('Principal', 'blue') : null),
        h('div', { class: 'row', style: 'gap:6px;min-height:18px' }, h('span', { class: 'muted small ellipsis grow' }, s.connected ? 'Conectada · «' + s.connector.name + '»' : s.present ? 'No se puede usar: ' + String(s.connector.reason || '').toLowerCase() : 'Sin conectar'), addAudit(s)))));
      box.replaceChildren(ui.card({ class: 'infra-card', title: 'Fuentes de infraestructura', icon: 'vm',
        right: ui.badge(d.connected + ' de ' + d.sources.length + ' conectadas', d.cmdb ? 'ok' : 'warn', { dot: true }),
        sub: 'Con estas fuentes los agentes observan la infraestructura de los clientes antes de responder (solo consultan; lo que escriben sigue pidiendo aprobación). Teamit las reconoce por sus herramientas. Esprinet y Holded no cuentan: no son infraestructura.',
        body: h('div', { class: 'col', style: 'gap:10px' },
          chips,
          !d.cmdb ? ui.notice(h('span', null, h('b', null, 'Falta la CMDB, la fuente principal. '), 'Mientras no esté, cuando haya que mirar la infraestructura de un cliente los agentes dirán que falta en vez de suponer. Cómo conectarla: ', d.how_to_connect.join(' ')), 'warn', { icon: 'flag' }) : null,
          d.requests ? ui.notice('El equipo pide ' + d.requests + (d.requests === 1 ? ' mejora' : ' mejoras') + ' para estas fuentes.', 'blue', { icon: 'spark', action: ui.btn('Ver', { small: true, onclick: () => TM.go('cerebro', 'mejoras') }) }) : null) }));
    })();
    return box;
  }

  /** La sección «Fuentes de infraestructura» de una entrada del mapa (null si no le afecta). */
  function mapSection(e) {
    const x = e.infra_sources;
    if (!x) return null;
    const on = x.sources.filter((s) => s.connected);
    const cmdb = x.sources.find((s) => s.main);
    return h('div', { class: 'col', style: 'gap:6px' },
      h('div', { class: 'cb-badges' },
        ...x.sources.map((s) => ui.badge(s.label + (s.connected ? (s.allowed ? '' : ' · sus ajustes no le dejan') : ' · sin conectar'), s.connected ? (s.allowed ? 'ok' : 'bad') : '', { dot: s.connected, title: s.connected ? '«' + s.name + '»' : s.reason })),
        x.skill ? ui.badge('Habilidad «Observar la infraestructura» · ' + (x.skill === 'siempre' ? 'siempre' : 'bajo demanda'), 'blue') : ui.badge('Sin la habilidad de infraestructura', 'warn')),
      h('div', { class: 'muted small' }, on.length
        ? 'Observa la infraestructura del cliente en estas fuentes antes de responder (solo consulta; lo que escribe en la CMDB pide aprobación). Si a una le falta algo, lo pide en «Mejoras pedidas».' + (cmdb && !cmdb.connected ? ' Sin la CMDB, cuando haya que mirarla dirá que falta y cómo conectarla.' : '')
        : 'Ninguna conectada: no recibe la habilidad ni la regla; si le preguntan por la infraestructura de un cliente, dirá que falta la CMDB y cómo conectarla.'));
  }

  TM.infraFuentes = { card, mapSection };
})();
