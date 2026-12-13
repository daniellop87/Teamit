// «Teamit · Habilidades» en Claude Desktop (Cerebro › Conectar con Claude): un botón que deja conectado el MCP de
// habilidades en Claude Desktop sin enseñar el código. Teamit lo guarda en un fichero suyo, hace una copia de seguridad
// de la configuración de Claude Desktop y añade solo su entrada (las demás quedan igual).
(function () {
  const { h, ui, api } = TM;
  const when = (t) => new Date(t).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  function card() {
    const box = h('div', { class: 'col', style: 'gap:10px;max-width:980px' });
    let info = null;
    let last = null;
    let busy = false;
    const paint = () => {
      if (!info) return;
      const status = info.connected
        ? (info.points_here && info.token.active ? ui.badge('Conectado', 'ok', { dot: true }) : ui.badge('Hay que volver a conectar', 'warn', { dot: true }))
        : ui.badge('Sin conectar', '', { dot: true });
      const connect = async () => {
        const ok = await TM.confirm(h('div', { class: 'col', style: 'gap:6px' },
          h('div', null, 'Teamit va a:'),
          h('ul', { style: 'margin:0 0 0 18px;padding:0' },
            h('li', null, 'crear un código nuevo para «Teamit · Habilidades» (el anterior deja de valer) y guardarlo en un fichero suyo, sin enseñarlo;'),
            h('li', null, 'hacer una copia de seguridad con fecha de ', h('span', { class: 'mono small', style: 'word-break:break-all' }, info.config_file), ';'),
            h('li', null, 'añadir o actualizar solo la entrada «' + info.server + '» dentro de «mcpServers». Las demás no se tocan.')),
          h('div', { class: 'muted small' }, 'Después hay que reiniciar Claude Desktop.')), { title: 'Conectar con Claude Desktop', ok: 'Conectar' });
        if (!ok) return;
        busy = true; paint();
        try {
          const r = await api('cerebro/mcp/desktop', { method: 'POST', body: { grupo: 'habilidades' } });
          last = r.result; info = r;
          TM.toast('Hecho: reinicia Claude Desktop para que lo vea', { kind: 'ok' });
        } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
        busy = false; paint();
      };
      const revoke = async () => {
        if (!(await TM.confirm('Claude Desktop deja de poder leer y cambiar las habilidades hasta que vuelvas a conectar. La entrada de su configuración se queda, pero sin código válido.', { title: 'Revocar el código', ok: 'Revocar', danger: true }))) return;
        info = await api('cerebro/mcp/desktop', { method: 'DELETE' }); last = null; paint();
      };
      box.replaceChildren(ui.card({ class: 'hab-desktop', title: 'Teamit · Habilidades en Claude Desktop', icon: 'users',
        right: h('div', { class: 'row', style: 'gap:6px' }, status,
          ui.btn(busy ? 'Conectando…' : 'Conectar con Claude Desktop', { small: true, primary: !info.connected, icon: 'plug', disabled: busy, onclick: connect }),
          info.token.active ? ui.btn('Revocar', { small: true, ghost: true, icon: 'x', onclick: revoke }) : null),
        sub: 'Para rellenar y analizar desde Claude Desktop las habilidades de todas las personas del equipo y de los agentes. Solo administradores, solo desde este equipo y sin enseñar nunca el código.',
        body: h('div', { class: 'col', style: 'gap:8px' },
          ui.kv([
            ['Configuración de Claude Desktop', h('span', { class: 'mono small selectable', style: 'word-break:break-all' }, info.config_file)],
            ['Servidor', h('span', { class: 'mono small' }, info.server + ' → ' + info.url)],
            ['Código', info.token.active ? 'Activo, creado por ' + info.token.created_by + ' el ' + when(info.token.created_at) + (info.token.last_used_at ? ' · último uso ' + TM.ago(info.token.last_used_at) : ' · sin usar todavía') : 'Ninguno'],
          ]),
          last ? ui.notice(h('span', null, last.changed ? (last.created ? 'Configuración creada. ' : 'Configuración actualizada. ') : 'La configuración ya estaba así: no se ha tocado. ',
            last.backup ? h('span', null, 'Copia de seguridad: ', h('span', { class: 'mono small selectable', style: 'word-break:break-all' }, last.backup), '. ') : null,
            h('b', null, 'Reinicia Claude Desktop'), ' (ciérralo del todo desde la bandeja del sistema y ábrelo) para que vea «Teamit · Habilidades».'), 'ok', { icon: 'check' }) : null,
          !info.config_readable ? ui.notice('No entiendo la configuración de Claude Desktop (no es JSON válido): no la voy a tocar hasta que se arregle.', 'bad', { icon: 'x' }) : null,
          h('details', null, h('summary', { class: 'small' }, 'Lo que puede hacer Claude (' + info.tools.length + ' herramientas)'),
            h('div', { class: 'cb-badges', style: 'margin-top:6px' }, info.tools.map((t) => ui.badge(t.name, t.writes ? 'warn' : '', { title: t.writes ? 'Escribe: enseña el cambio y espera tu «sí»' : 'Solo lectura' })))),
          h('div', { class: 'muted small' }, 'Lo que escribe (personas, niveles, disponibilidad, habilidades de los agentes) primero lo enseña como cambio y espera tu «sí»; queda en la auditoría con el autor «Claude Desktop (MCP)». Teamit tiene que estar abierto para que Claude Desktop lo use.')) }));
    };
    (async () => {
      try { info = await api('cerebro/mcp/desktop'); paint(); }
      catch (e) { box.replaceChildren(ui.notice(e.message, 'bad', { icon: 'x' })); }
    })();
    return box;
  }

  TM.habilidadesDesktop = { card };
})();
