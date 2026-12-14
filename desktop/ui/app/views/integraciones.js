// Integraciones: los sistemas que el equipo puede consultar (MCP), sus herramientas y credenciales,
// los conectores sin herramientas y las mejoras que proponen los expertos.
// #/integraciones/<id o nombre>[/credenciales|herramientas|detalles] abre esa integración; #/integraciones/conectores y /mejoras, esas pestañas.
TM.view('integraciones', {
  title: 'Integraciones', icon: 'plug', group: 'Equipo y sistemas', order: 26,
  async render(root, param, ctx) {
    const { h, ui, api, icon } = TM;
    const admin = TM.isAdmin();
    const p = TM.project();
    // La misma regla que aplica el servidor al clasificar en masa: verbo de consulta y ninguno de cambio. Ante la duda, cambio.
    const LOOKS_READ = /(^|[_-])(search|list|get|read|find|fetch|query|view|show|lookup|describe|count|check|availability|status|whoami|buscar|listar|ver|leer|consultar|obtener|mostrar|describir|contar|comprobar|estado|quien)([_-]|$)/i;
    const LOOKS_WRITE = /(^|[_-])(create|update|delete|remove|send|write|set|add|modify|move|copy|rename|trash|untrash|post|reply|forward|upload|respond|batch|edit|patch|put|insert|drop|run|execute|exec|start|stop|restart|approve|reject|assign|close|open|archive|merge|share|unshare|certify|uncertify|generate|import|export|sync|reset|enable|disable|invite|kick|ban|pay|buy|order|cancel|schedule|crear|editar|borrar|eliminar|actualizar|modificar|escribir|enviar|mandar|responder|asignar|mover|copiar|renombrar|cambiar|fijar|anadir|quitar|importar|exportar|generar|aplicar|cancelar|resolver|solicitar|pedir|comentar|marcar|fusionar|reabrir|convertir|guardar|subir|dar|revocar|activar|desactivar|vincular|desvincular|enlazar|proponer|recoger|sustituir|ejecutar|cerrar|abrir|archivar|compartir|programar|pagar|comprar|invitar|ordenar|registrar|alta|baja|restaurar|valorar|etiquetar|corregir|sincronizar|aprobar|rechazar)([_-]|$)/i;
    const looksRead = (t) => !t.destructive && (t.read_only || (LOOKS_READ.test(t.name) && !LOOKS_WRITE.test(t.name)));
    // Quién usa una integración: no hay permisos por agente. Activa = la usan todos los agentes en sus tareas y el IT Manager
    // en el chat; solo la acota que una persona limite sus credenciales a ciertos agentes.
    const team = () => TM.state.agents.filter((a) => !a.retired_at && a.kind !== 'sub' && a.id !== 'it-manager');
    function whoUses(c) {
      const a = c.access || {};
      if (!a.usable) return { kind: 'none', text: 'Nadie la usa: ' + String(a.reason || 'no está lista').replace(/^./, (x) => x.toLowerCase()) + '.' };
      const where = a.project_id ? ' (solo en ' + TM.projectName(a.project_id) + ')' : '';
      const what = plural(a.consult, 'consulta', 'consultas') + ' por su cuenta' + (a.change ? ' · ' + plural(a.change, 'cambio', 'cambios') + (auto() ? ' sin pedir aprobación' : ' con tu aprobación') : '');
      if (a.who === 'some') {
        const names = (a.limited_to || []).map((id) => (TM.agent(id) || {}).name || id);
        return { kind: 'some', text: 'Solo ' + (names.length ? names.join(', ') : 'nadie') + where + ': sus credenciales están limitadas a esos agentes. ' + what + '.' };
      }
      const n = team().length;
      return { kind: 'all', text: 'La usa todo el equipo' + where + ': ' + plural(n, 'agente', 'agentes') + ' y el IT Manager. ' + what + '.' };
    }
    // Lo que pasará al activarla: las herramientas que nadie ha clasificado y siguen en «No usar» pasan a lo recomendado.
    async function enable(c, next) {
      if (next) {
        const pending = c.tools.filter((t) => t.policy === 'off' && !t.decided);
        const reads = pending.filter(looksRead), guessed = reads.filter((t) => !t.read_only);
        const kept = c.tools.filter((t) => t.policy === 'off' && t.decided).length;
        const used = c.tools.filter((t) => t.policy !== 'off').length;
        const lines = ['La usará todo el equipo: ' + plural(team().length, 'agente', 'agentes') + ' en sus tareas y el IT Manager en el chat.'];
        if (pending.length) {
          lines.push('· ' + plural(reads.length, 'herramienta', 'herramientas') + ' de consulta: las usan solos.',
            '· ' + plural(pending.length - reads.length, 'herramienta', 'herramientas') + ' de cambio: ' + (auto() ? 'ahora mismo las hacen solos (tienes encendidos los cambios sin aprobación).' : 'piden tu aprobación antes de hacer nada.'));
        }
        if (used) lines.push('· ' + plural(used, 'herramienta ya clasificada se', 'herramientas ya clasificadas se') + ' queda' + (used === 1 ? '' : 'n') + ' como está' + (used === 1 ? '' : 'n') + '.');
        if (kept) lines.push('· ' + plural(kept, 'herramienta', 'herramientas') + ' que pusiste en «No usar» siguen sin usarse.');
        if (guessed.length) lines.push(plural(guessed.length, 'consulta no declara', 'consultas no declaran') + ' ser de solo lectura; se deduce de su nombre:', toolNames(guessed.map((t) => t.name)));
        if (!(await confirmList('¿Activar «' + c.name + '»?', lines, { ok: 'Activar', wide: guessed.length > 0 }))) { await reload(true); return; }
      }
      const r = await api('mcp/' + c.id + '/enable', { method: 'POST', body: { enabled: next } });
      const a = r.access || {};
      TM.toast(c.name + (next ? (a.usable ? ' activada: la usa todo el equipo (' + plural(a.consult, 'consulta', 'consultas') + ', ' + plural(a.change, 'cambio', 'cambios') + ')' : ' activada, pero ' + String(a.reason || '').toLowerCase()) : ' desactivada'), { kind: next && !a.usable ? 'bad' : 'ok', ms: 7000 });
      await reload(true);
    }
    const TAB_IN = { credenciales: 'secrets', herramientas: 'tools', detalles: 'details' };
    const TAB_OUT = { secrets: 'credenciales', tools: 'herramientas', details: 'detalles' };
    const IMP = { open: 'Abierta', accepted: 'Aceptada', rejected: 'Rechazada', done: 'Hecha' };
    const IMP_TONE = { open: 'blue', accepted: 'ac', rejected: '', done: 'ok' };
    const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
    const qs = p ? '?project_id=' + encodeURIComponent(p.id) : '';

    let mcp = null, conns = [], imps = [], web = null;
    const view = { tab: admin ? 'mcp' : 'conectores', filter: 'all', q: '', imp: 'pending' };
    const picked = new Set();
    const dr = { id: null, tab: 'tools', toolQ: {}, ctx: null };
    let parts = null;

    let want = null, wantTab = null;
    if (param) {
      const [k, t] = param.split('/');
      if (k === 'conectores' || k === 'mejoras') view.tab = k;
      else { want = k; wantTab = t; }
    }

    async function load() {
      const [m, c, i, b] = await Promise.all([
        admin ? api('mcp').catch((e) => ({ error: e.message, connectors: [] })) : null,
        api('connectors' + qs).catch(() => []),
        api('improvements' + qs).catch(() => []),
        admin && p ? api('browser' + qs).catch(() => null) : null,
      ]);
      mcp = m; conns = c; imps = i; web = b;
      if (mcp) for (const id of [...picked]) if (!mcp.connectors.some((x) => x.id === id)) picked.delete(id);
    }
    const list = () => (mcp && mcp.connectors) || [];
    const find = (id) => list().find((c) => c.id === id) || null;
    const auto = () => !!(mcp && mcp.auto_write);

    /* ---------- estado de una integración y lo siguiente que hay que hacer ---------- */
    function stateOf(c) {
      const missing = c.needs.filter((n) => !n.stored);
      const used = c.tools.filter((t) => t.policy !== 'off').length;
      const failed = c.last_discovery && !c.last_discovery.ok;
      if (c.enabled && !c.pinned) return { label: 'Cambió', kind: 'bad', next: 'Su comando cambió desde la última revisión: vuelve a listar sus herramientas.', act: 'discover' };
      if (c.auth_error) return { label: 'Credencial rechazada', kind: 'bad', next: 'Su sistema rechazó la credencial al usar «' + c.auth_error.tool + '»' + (c.auth_error.detail ? ': ' + c.auth_error.detail : '') + '. Pega una nueva.', act: 'secrets' };
      if (missing.length) return { label: 'Falta credencial', kind: 'warn', next: 'Falta ' + missing.map((n) => n.label).join(', ') + '.', act: 'secrets' };
      if (failed) return { label: 'No arranca', kind: 'bad', next: 'No arrancó: ' + c.last_discovery.error, act: 'details' };
      if (c.stale_tools) return { label: 'Revisar herramientas', kind: 'warn', next: 'Guardaste una credencial después de listar sus herramientas: con ella puede ofrecer otras. Vuelve a listarlas.', act: 'discover' };
      if (!c.native && !c.pinned) return { label: 'Sin revisar', kind: 'warn', next: 'Lista sus herramientas para revisarla.', act: 'discover' };
      if (!c.enabled) return { label: 'Inactiva', kind: '', next: c.tools.length ? '' : 'Lista sus herramientas para revisarla.', act: null };
      if (!used) return { label: 'Activa', kind: 'warn', next: 'No usa ninguna herramienta: elige cuáles puede usar el equipo.', act: 'tools' };
      return { label: 'Activa', kind: 'ok', next: '', act: null };
    }
    // Requiere atención: algo roto, o a medias en una activa o a la que solo le falta la credencial.
    const needsAttention = (c) => { const st = stateOf(c); return st.kind === 'bad' || (st.kind === 'warn' && (c.enabled || st.act === 'secrets')); };
    const NEXT_BTN = { discover: 'Listar herramientas', secrets: 'Añadir credencial', tools: 'Elegir herramientas', details: 'Ver detalles' };

    function confirmList(title, lines, o = {}) {
      return TM.modal({ title, wide: o.wide, body: h('div', { class: 'col mcp-confirm' }, lines.map((l) => (typeof l === 'string' ? h('p', null, l) : l))),
        actions: [{ label: o.ok || 'Continuar', primary: !o.danger, danger: o.danger, run: () => true }] }).then((v) => v === true);
    }
    const toolNames = (arr) => h('div', { class: 'mono mcp-names' }, arr.slice(0, 30).join(', ') + (arr.length > 30 ? '…' : ''));

    /* ---------- pestañas ---------- */
    const tabsBox = h('div', { class: 'mcp-tabs' });
    const body = h('div', { class: 'mcp-body' });
    function paintTabs() {
      const items = [];
      if (admin) items.push({ id: 'mcp', label: 'Integraciones', count: list().length || '' });
      items.push({ id: 'conectores', label: 'Sin herramientas', count: conns.filter((c) => c.type !== 'mcp').length || '' });
      items.push({ id: 'mejoras', label: 'Mejoras', count: imps.filter((r) => r.status === 'open').length || '' });
      tabsBox.replaceChildren(ui.tabs(items, view.tab, (id) => { view.tab = id; paintBody(); }));
    }
    function paintBody() {
      parts = null;
      if (view.tab === 'mcp') paintMcp();
      else if (view.tab === 'conectores') paintConns();
      else paintImps();
    }

    /* ---------- integraciones MCP ---------- */
    function paintMcp() {
      if (mcp && mcp.error) { body.replaceChildren(ui.notice(mcp.error, 'bad', { icon: 'x' })); return; }
      parts = { top: h('div', { class: 'col', style: 'gap:14px' }), filter: h('div'), bulk: h('div', { class: 'mcp-bulk' }), list: h('div', { class: 'mcp-list' }) };
      const search = h('label', { class: 'team-search mcp-search' }, icon('search', 15),
        h('input', { placeholder: 'Buscar integración o herramienta', 'aria-label': 'Buscar integración o herramienta', value: view.q, oninput: (e) => { view.q = e.target.value; paintList(); } }));
      body.replaceChildren(parts.top, h('div', { class: 'mcp-toolbar' }, search, parts.filter), parts.bulk, parts.list);
      paintMcpParts();
    }
    function paintMcpParts() {
      paintTop(); paintFilter(); paintBulk(); paintList();
    }
    function paintTop() {
      const cs = list();
      const tools = cs.reduce((a, c) => a + c.tools.length, 0), used = cs.reduce((a, c) => a + c.tools.filter((t) => t.policy !== 'off').length, 0);
      const attn = cs.filter(needsAttention).length, on = cs.filter((c) => c.enabled && c.pinned).length;
      const tile = (label, value, sub, filter, color) => {
        const s = ui.stat(label, value, sub, { color, onclick: filter ? () => { view.filter = view.filter === filter ? 'all' : filter; paintTop(); paintFilter(); paintList(); } : null });
        s.classList.toggle('mcp-on', !!filter && view.filter === filter && filter !== 'all');
        return s;
      };
      const banners = [];
      if (!mcp.enabled) banners.push(ui.notice('Las integraciones están desactivadas en este servidor (TEAMIT_MCP_DISABLED=1).', 'warn', { icon: 'plug' }));
      if (!mcp.vault) banners.push(ui.notice('El almacén cifrado no está activo: no se pueden guardar las credenciales de las integraciones.', 'warn', { icon: 'lock' }));
      const rejected = cs.filter((c) => c.enabled && c.auth_error);
      if (rejected.length) banners.push(ui.notice('Credencial rechazada en ' + rejected.map((c) => c.name).join(', ') + '. El equipo no puede usarla hasta que pegues una nueva.', 'bad', { icon: 'key',
        action: rejected.length === 1 ? ui.btn('Arreglar', { small: true, onclick: () => openIntegration(rejected[0].id, 'secrets') }) : null }));

      const sw = ui.toggle(auto(), async (next) => {
        if (next && !(await confirmList('¿Dejar que hagan cambios sin pedirte permiso?', [
          'Los agentes harán cambios en tus sistemas reales sin pedirte aprobación.',
          '· Usarán directamente las herramientas marcadas como «Cambio».',
          '· Las que borran o destruyen seguirán pidiendo aprobación.',
          '· Todo lo que hagan queda anotado, y puedes apagarlo cuando quieras.'], { ok: 'Encender', danger: true }))) {
          sw.classList.remove('on'); sw.setAttribute('aria-checked', 'false');
          return;
        }
        await api('mcp/write', { method: 'POST', body: { on: next, confirm: next } });
        TM.toast(next ? 'Los agentes ya pueden hacer cambios solos' : 'Los agentes vuelven a pedir aprobación', { kind: 'ok' });
        await reload();
      }, { title: 'Cambios sin aprobación' });
      const write = h('div', { class: 'card mcp-write' + (auto() ? ' on' : '') },
        h('span', { class: 'mcp-wico' }, icon(auto() ? 'bolt' : 'shield', 18)),
        h('div', { class: 'grow' },
          h('b', null, auto() ? 'Los agentes pueden hacer cambios sin pedirte aprobación' : 'Los agentes piden aprobación antes de cambiar nada'),
          h('div', { class: 'muted small' }, auto()
            ? 'Usan directamente las herramientas de «Cambio». Las que borran o destruyen siguen pidiendo aprobación, y todo queda anotado.'
            : 'Solo consultan. Cuando hace falta un cambio, lo proponen y lo apruebas tú.')),
        sw);

      // Navegador: integración propia de Teamit, se enciende proyecto a proyecto (apagada por defecto).
      const wp = web && web.project;
      const webSub = !p ? 'Elige un proyecto arriba para encenderlo o apagarlo.'
        : !web ? 'No se pudo leer su estado.'
          : !web.browser_found ? 'No hay Edge ni Chrome en este equipo: no podrá arrancar.'
            : !wp.enabled ? 'Apagado en ' + p.name + '. Al encenderlo solo podrán ir a los destinos permitidos del proyecto.'
              : (wp.mode === 'write' ? 'Encendido en autonomía total: pueden mirar y actuar.' : 'Encendido: pueden abrir, leer, capturar e iniciar sesión; rellenar o enviar algo pasa por Aprobaciones.')
                + ' Destinos: ' + (wp.allow.length ? wp.allow.join(', ') : 'ninguno (lo bloqueará todo)') + '.';
      const webCard = h('div', { class: 'card mcp-write' + (wp && wp.enabled ? ' on' : '') },
        h('span', { class: 'mcp-wico' }, icon('globe', 18)),
        h('div', { class: 'grow' },
          h('b', null, 'Navegador de los agentes'),
          h('div', { class: 'muted small' }, webSub)),
        p ? ui.btn('Destinos', { small: true, ghost: true, onclick: () => TM.go('proyecto', 'ajustes') }) : null,
        wp ? ui.toggle(!!wp.enabled, async (next) => {
          await api('projects/' + p.id, { method: 'PATCH', body: { browser_enabled: next } });
          await TM.loadBase();
          TM.toast(next ? 'Navegador encendido en ' + p.name : 'Navegador apagado en ' + p.name, { kind: 'ok' });
          await reload();
        }, { title: 'Navegador en este proyecto' }) : null);

      parts.top.replaceChildren(...banners,
        h('div', { class: 'grid g4' },
          tile('Integraciones', String(cs.length), 'Ver todas', 'all'),
          tile('Activas', String(on), on === 1 ? 'la usa el equipo' : 'las usa el equipo', 'on', on ? 'var(--ok)' : null),
          tile('Necesitan atención', String(attn), attn ? 'Pulsa para verlas' : 'Todo en orden', 'attn', attn ? 'var(--warn)' : null),
          tile('Herramientas en uso', used + ' / ' + tools, tools ? Math.round((used / tools) * 100) + '% del total' : 'Ninguna todavía')),
        TM.equipoListo ? TM.equipoListo.card(() => reload()) : null, write, webCard, TM.infraFuentes ? TM.infraFuentes.card({ onAddAudit: () => addAudit().catch((err) => TM.toast(err.message, { kind: 'bad' })) }) : null);
    }
    function paintFilter() {
      parts.filter.replaceChildren(ui.chips([{ id: 'all', label: 'Todas' }, { id: 'on', label: 'Activas' }, { id: 'attn', label: 'Requieren atención' }, { id: 'off', label: 'Inactivas' }],
        view.filter, (id) => { view.filter = id; paintTop(); paintList(); }));
    }
    function paintBulk() {
      const all = list(), n = all.length, k = picked.size;
      parts.bulk.hidden = !n;
      if (!n) return;
      const cb = h('input', { type: 'checkbox', 'aria-label': 'Seleccionar todas' });
      cb.checked = k === n; cb.indeterminate = k > 0 && k < n;
      cb.onchange = () => { picked.clear(); if (cb.checked) all.forEach((c) => picked.add(c.id)); paintBulk(); paintList(); };
      const sel = ui.select([['', 'Clasificar herramientas…'], ['recommended', 'Lo recomendado: consultas solos, el resto con aprobación'], ['approve', 'Todo como cambio: siempre con aprobación'], ['off', 'No usar ninguna']], '',
        { onchange: (v) => { if (v) bulk('policy', v).finally(() => { sel.value = ''; }); } });
      sel.classList.add('mcp-sel');
      parts.bulk.classList.toggle('picked', k > 0);
      parts.bulk.replaceChildren(
        h('label', { class: 'check' }, cb, k ? k + ' de ' + n + ' seleccionadas' : 'Seleccionar todas'),
        h('span', { class: 'grow' }),
        h('span', { class: 'muted small' }, k ? 'Para las seleccionadas' : 'Sin selección, vale para todas'),
        ui.btn(k ? 'Activar' : 'Activar todas', { small: true, icon: 'play', title: 'Activa y clasifica sus herramientas: las de consulta las usan solos; las demás piden aprobación', onclick: () => bulk('activate', 'recommended') }),
        ui.btn(k ? 'Desactivar' : 'Desactivar todas', { small: true, icon: 'stop', onclick: () => bulk('disable') }),
        sel);
    }
    function paintList() {
      const q = view.q.trim().toLowerCase();
      const all = list();
      const shown = all.filter((c) => {
        if (view.filter === 'on' && !(c.enabled && c.pinned)) return false;
        if (view.filter === 'off' && c.enabled) return false;
        if (view.filter === 'attn' && !needsAttention(c)) return false;
        if (!q) return true;
        return [c.name, c.slug, c.description].some((x) => String(x || '').toLowerCase().includes(q)) || c.tools.some((t) => t.name.toLowerCase().includes(q));
      });
      if (!all.length) {
        parts.list.replaceChildren(ui.card({ body: ui.empty('Todavía no hay ninguna integración', 'Importa las que ya usas en Claude Desktop o Claude Code, o los conectores de tu cuenta de Claude.', { icon: 'plug',
          action: h('div', { class: 'row', style: 'margin-top:6px' }, ui.btn('Buscar en este equipo', { primary: true, icon: 'search', onclick: scan }), ui.btn('Conectores de mi cuenta', { onclick: account })) }) }));
        return;
      }
      parts.list.replaceChildren(...(shown.length ? shown.map(row) : [ui.card({ body: ui.empty('Ninguna coincide', 'Cambia el filtro o la búsqueda.', { icon: 'filter' }) })]));
    }

    function row(c) {
      const st = stateOf(c);
      const n = c.tools.length, used = c.tools.filter((t) => t.policy !== 'off').length;
      const stop = (e) => e.stopPropagation();
      const pick = h('input', { type: 'checkbox', class: 'mcp-pick', 'aria-label': 'Seleccionar ' + c.name, onclick: stop });
      pick.checked = picked.has(c.id);
      pick.onchange = () => { if (pick.checked) picked.add(c.id); else picked.delete(c.id); paintBulk(); };
      const sw = ui.toggle(c.enabled, (next) => enable(c, next), { title: !c.enabled && !c.pinned ? 'Primero lista sus herramientas para revisarla' : c.enabled ? 'Desactivar' : 'Activar: la usará todo el equipo', disabled: !c.enabled && !c.pinned });
      const who = whoUses(c);
      const next = st.next ? h('div', { class: 'mcp-next ' + st.kind }, h('span', { class: 'ellipsis' }, st.next),
        st.act ? ui.btn(NEXT_BTN[st.act], { small: true, ghost: true, onclick: (e) => { stop(e); return st.act === 'discover' ? discover(c, true) : openIntegration(c.id, st.act); } }) : null) : null;
      return h('div', { class: 'card mcp-row' + (c.enabled ? '' : ' off'), role: 'button', tabindex: '0', title: 'Abrir ' + c.name,
        onclick: () => openIntegration(c.id),
        onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openIntegration(c.id); } } },
        pick,
        h('span', { class: 'mcp-ico' }, TM.initials(c.name)),
        h('div', { class: 'grow' },
          h('div', { class: 'row', style: 'gap:8px' }, h('b', { class: 'ellipsis' }, c.name), ui.badge(st.label, st.kind, { dot: true }),
            c.native ? ui.badge('Cuenta de Claude', 'vio') : null, c.remote ? ui.badge('Remota') : null, c.scope !== 'shared' ? ui.badge('Solo un proyecto') : null),
          h('div', { class: 'muted small ellipsis' }, c.native ? 'La usa Claude Code con tu cuenta' : c.description || c.slug),
          c.enabled ? h('div', { class: 'small ellipsis mcp-who ' + who.kind, title: who.text, style: 'margin-top:3px;color:' + (who.kind === 'none' ? 'var(--warn)' : who.kind === 'some' ? 'var(--tx2)' : 'var(--ok)') }, icon(who.kind === 'none' ? 'x' : 'users', 13), ' ', who.text) : null,
          next),
        h('div', { class: 'mcp-meter', title: used + ' de ' + n + ' herramientas en uso' },
          h('div', { class: 'small muted' }, n ? used + ' de ' + n + ' en uso' : 'Sin herramientas'), ui.bar(n ? used / n : 0, st.kind === 'ok' ? 'var(--ok)' : null)),
        h('span', { class: 'mcp-sw', onclick: stop }, sw),
        h('span', { class: 'muted' }, icon('chev', 16)));
    }

    async function discover(c, openAfter) {
      const r = await api('mcp/' + c.id + '/discover', { method: 'POST' });
      TM.toast(r.changed && r.changed.length ? 'Cambiaron ' + plural(r.changed.length, 'herramienta', 'herramientas') + ': revísalas' : 'Herramientas actualizadas', { kind: 'ok' });
      await reload(true);
      if (openAfter) openIntegration(c.id, 'tools');
    }

    async function bulk(action, preset) {
      const chosen = picked.size ? list().filter((c) => picked.has(c.id)) : list();
      if (!chosen.length) return;
      const names = plural(chosen.length, 'integración', 'integraciones');
      const body2 = { action, ...(picked.size ? { ids: chosen.map((c) => c.id) } : {}), ...(preset ? { preset } : {}) };
      let ok;
      if (action === 'disable') ok = await confirmList('¿Desactivar ' + names + '?', ['Los agentes dejarán de usarlas. Su clasificación se conserva.'], { ok: 'Desactivar', danger: true });
      else if (preset === 'off') ok = await confirmList('¿No usar ninguna herramienta?', ['Todas las herramientas de ' + names + ' quedarán en «No usar».'], { ok: 'Aplicar', danger: true });
      else if (preset === 'approve') ok = await confirmList('¿Todo con aprobación?', ['Todas las herramientas de ' + names + ' quedarán como «Cambio»: los agentes pedirán aprobación antes de usar cualquiera.'], { ok: 'Aplicar' });
      else {
        // Lo recomendado: las que solo consultan las usan solos. Si no lo declaran, decide el nombre, y eso hay que confirmarlo.
        const pending = chosen.flatMap((c) => c.tools.filter((t) => action !== 'activate' || t.policy === 'off').map((t) => ({ c, t })));
        const reads = pending.filter((x) => looksRead(x.t)), guessed = reads.filter((x) => !x.t.read_only);
        const unlisted = action === 'activate' ? chosen.filter((c) => !c.pinned).length : 0;
        const lines = [
          (action === 'activate' ? 'Se activarán ' : 'Se reclasificarán ') + names + '.',
          '· ' + plural(reads.length, 'herramienta', 'herramientas') + ' como «Consulta»: los agentes las usan solos.',
          '· ' + plural(pending.length - reads.length, 'herramienta', 'herramientas') + ' como «Cambio»: piden tu aprobación antes de hacer nada' + (auto() ? ' (ahora mismo no la piden: tienes encendidos los cambios sin aprobación)' : '') + '.',
        ];
        if (action === 'activate') lines.push('· Lo que ya habías clasificado a mano se respeta.', 'Las usará todo el equipo: ' + plural(team().length, 'agente', 'agentes') + ' en sus tareas y el IT Manager en el chat.');
        if (unlisted) lines.push('· ' + plural(unlisted, 'sin revisar: se arrancará', 'sin revisar: se arrancarán') + ' en este equipo para ver qué herramientas ofrecen.');
        if (guessed.length) lines.push(plural(guessed.length, 'consulta no declara', 'consultas no declaran') + ' ser de solo lectura; se deduce de su nombre:', toolNames(guessed.map((x) => x.t.name)));
        ok = await confirmList(action === 'activate' ? '¿Activar ' + names + '?' : '¿Aplicar lo recomendado?', lines, { ok: action === 'activate' ? 'Activar' : 'Aplicar', wide: guessed.length > 0 });
        body2.confirm = true;
      }
      if (!ok) return;
      try {
        const r = await api('mcp/bulk', { method: 'POST', body: body2 });
        const bad = (r.results || []).filter((x) => !x.ok);
        const msg = action === 'disable' ? r.done + ' desactivadas' : action === 'activate' ? r.done + ' activadas' : r.done + ' reclasificadas';
        TM.toast(msg + (bad.length ? '. Con problemas: ' + bad.map((x) => x.name + ' (' + x.error + ')').join(', ') : ''), { kind: bad.length ? 'bad' : 'ok' });
        picked.clear();
      } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      await reload();
    }

    /* ---------- añadir ---------- */
    async function scan() {
      const r = await api('mcp/desktop');
      const info = (title, text) => TM.modal({ title, body: h('p', { class: 'muted' }, text), cancel: false, actions: [{ label: 'Entendido', primary: true, run: () => true }] });
      if (!r.found) return info('No encuentro nada en este equipo', 'No veo Claude Desktop (busqué en ' + r.dir + ') ni la configuración de Claude Code. Prueba con los conectores de tu cuenta de Claude o añade una a mano.');
      if (!r.candidates.length) return info('Nada que importar', 'No hay extensiones ni servidores con comando propio en Claude Desktop ni en Claude Code. Si usas conectores de claude.ai, importa los de tu cuenta de Claude.');
      const boxes = [];
      const SRC = { 'desktop-extension': 'Extensión de Claude Desktop', 'claude-code': 'Claude Code' };
      const rows = r.candidates.map((c) => {
        const cb = h('input', { type: 'checkbox' });
        cb.checked = c.importable && !c.already_imported; cb.disabled = !c.importable || c.already_imported;
        boxes.push([cb, c]);
        return h('label', { class: 'mcp-cand' + (cb.disabled ? ' dis' : '') }, cb,
          h('div', { class: 'grow col', style: 'gap:4px' },
            h('div', { class: 'row wrap', style: 'gap:6px' }, h('b', null, c.display_name), ui.badge(SRC[c.source] || 'Claude Desktop'),
              c.already_imported ? ui.badge('Ya importada', 'ok') : null, c.enabled_in_desktop === false ? ui.badge('Desactivada en Claude Desktop', 'warn') : null),
            c.description ? h('div', { class: 'muted small' }, c.description) : null,
            c.command ? h('div', { class: 'mcp-cmd' }, [c.command, ...(c.args || [])].join(' ')) : null,
            c.needs && c.needs.length ? h('div', { class: 'muted small' }, 'Credenciales: ' + c.needs.map((n) => n.label + (n.found ? ' (se guardará cifrada)' : ' (habrá que introducirla)')).join(', ')) : null,
            ...(c.warnings || []).map((w) => h('div', { class: 'small', style: 'color:var(--bad)' }, w))));
      });
      const scope = ui.select([['shared', 'Todos los proyectos'], ...(p ? [['project', 'Solo ' + p.name]] : [])], 'shared');
      const res = await TM.modal({ title: 'Encontrado en este equipo', sub: 'Se importan sin activar: luego las revisas y las activas.', wide: true, enter: false,
        body: h('div', { class: 'col', style: 'gap:12px' }, h('div', { class: 'mcp-cands' }, rows), ...(r.warnings || []).map((w) => ui.notice(w, 'warn')), ui.field('Disponible en', scope)),
        actions: [{ label: 'Importar las marcadas', primary: true, run: async () => {
          const keys = boxes.filter(([cb]) => cb.checked && !cb.disabled).map(([, c]) => c.key);
          if (!keys.length) throw new Error('Marca alguna');
          return api('mcp/import', { method: 'POST', body: { keys, scope: scope.value, ...(scope.value === 'project' ? { project_id: p.id } : {}) } });
        } }] });
      if (!res || !res.results) return;
      const okN = res.results.filter((x) => x.ok).length, bad = res.results.filter((x) => !x.ok);
      TM.toast(plural(okN, 'importada', 'importadas') + (bad.length ? '. Con problemas: ' + bad.map((x) => x.error).join(', ') : '. Ahora revísalas y actívalas.'), { kind: bad.length ? 'bad' : 'ok', ms: 9000 });
      view.tab = 'mcp'; view.filter = 'all';
      await reload();
      paintTabs(); paintBody();
    }

    async function account() {
      const t = TM.toast('Preguntando a Claude Code por los conectores de tu cuenta…', { ms: 180000 });
      try {
        const r = await api('mcp/claude-code', { method: 'POST' });
        const said = [];
        if (r.added && r.added.length) said.push('Nuevos: ' + r.added.join(', '));
        if (r.updated && r.updated.length) said.push('Actualizados: ' + r.updated.join(', '));
        if (!said.length) said.push('Claude Code no tiene ningún conector de cuenta con herramientas en este equipo');
        TM.toast(said.join(' · '), { kind: 'ok', ms: 9000 });
        if (r.ignored && r.ignored.length) TM.toast('Sin herramientas ahora mismo (revisa que estén conectados en Claude Code): ' + r.ignored.map((x) => x.name + (x.status ? ' (' + x.status + ')' : '')).join(', '), { ms: 12000 });
      } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      finally { t.remove(); }
      await reload();
    }

    async function manual() {
      const v = await TM.form({ title: 'Añadir una integración a mano', sub: 'Un servidor MCP que Teamit arranca en este equipo.', ok: 'Añadir', wide: true, fields: [
        { name: 'name', label: 'Nombre', required: true, placeholder: 'CMDB' },
        { name: 'description', label: 'Para qué sirve', type: 'textarea', rows: 2 },
        { name: 'command', label: 'Comando que la arranca', required: true, placeholder: 'npx', hint: 'Teamit lo ejecuta en este equipo: comprueba que es de confianza.' },
        { name: 'args', label: 'Argumentos', type: 'textarea', rows: 3, hint: 'Uno por línea.' },
        { name: 'env', label: 'Variables que no son secretas', type: 'textarea', rows: 3, placeholder: 'CLAVE=valor', hint: 'Una por línea. Las credenciales se guardan después, cifradas.' },
        { name: 'scope', label: 'Disponible en', type: 'select', options: [['shared', 'Todos los proyectos'], ...(p ? [['project', 'Solo ' + p.name]] : [])], value: 'shared' },
      ], submit: async (b) => {
        const env = {};
        for (const line of b.env.split('\n').map((x) => x.trim()).filter(Boolean)) {
          const i = line.indexOf('=');
          if (i < 1) throw new Error('Cada variable debe ser CLAVE=valor');
          env[line.slice(0, i).trim()] = line.slice(i + 1);
        }
        return api('mcp/connectors', { method: 'POST', body: { name: b.name, description: b.description, command: b.command, args: b.args.split('\n').map((x) => x.trim()).filter(Boolean), env, scope: b.scope, ...(b.scope === 'project' ? { project_id: p.id } : {}) } });
      } });
      if (!v) return;
      TM.toast(v.name + ' añadida. Lista sus herramientas para revisarla.', { kind: 'ok' });
      await reload();
      if (v.id) openIntegration(v.id, 'details');
    }

    // «Auditorías M365 (Bandit)»: ya preparada. Si está, se abren sus credenciales; si no, se da de alta con las tres.
    const AUDIT_KEYS = ['MCP_BEARER', 'MCP_HEADER_CF_ACCESS_CLIENT_ID', 'MCP_HEADER_CF_ACCESS_CLIENT_SECRET'];
    async function addAudit() {
      const pr = await api('mcp/presets');
      const pre = (pr.presets || []).find((x) => x.id === 'auditoria-m365');
      if (!pre) throw new Error('Este servidor no conoce el panel de auditorías');
      if (pre.connector_id) { openIntegration(pre.connector_id, 'secrets'); return; }
      const label = (k) => (pre.needs.find((n) => n.env === k) || {}).label || k;
      const v = await TM.form({ title: 'Auditorías M365 (Bandit)', ok: 'Conectar', wide: true,
        sub: 'El panel de auditorías de Microsoft 365. Lo usará todo el equipo: las consultas, solas; lanzar una auditoría, con tu aprobación; lo que escribe en el tenant de un cliente, siempre con tu aprobación.',
        fields: [
          { name: 'MCP_BEARER', label: label('MCP_BEARER'), type: 'password', placeholder: 'bmcp_…' },
          { name: 'MCP_HEADER_CF_ACCESS_CLIENT_ID', label: label('MCP_HEADER_CF_ACCESS_CLIENT_ID'), type: 'password' },
          { name: 'MCP_HEADER_CF_ACCESS_CLIENT_SECRET', label: label('MCP_HEADER_CF_ACCESS_CLIENT_SECRET'), type: 'password',
            hint: 'Se guardan cifradas en el almacén y Teamit nunca las muestra. Puedes dejarlas en blanco y pegarlas después en Credenciales. Dirección: ' + pre.url },
        ],
        submit: (b) => {
          const values = {};
          for (const k of AUDIT_KEYS) if (b[k]) { if (b[k].length < 6) throw new Error(label(k) + ': tiene que tener al menos 6 caracteres'); values[k] = b[k]; }
          return api('mcp/presets/auditoria-m365', { method: 'POST', body: { values } });
        } });
      if (!v || !v.connector) return;
      const d = v.discovery;
      TM.toast(d && d.ok ? 'Auditorías M365 conectada: ' + plural(d.allow, 'consulta', 'consultas') + ' que usan solos y ' + plural(d.approve, 'herramienta', 'herramientas') + ' con tu aprobación'
        : d && !d.ok ? 'Credenciales guardadas, pero no arranca: ' + d.error
          : v.missing && v.missing.length ? 'Añadida. Falta ' + v.missing.map((m) => m.label).join(', ') + ': pégalas en Credenciales.' : 'Añadida.', { kind: d && !d.ok ? 'bad' : 'ok', ms: 9000 });
      await reload();
      openIntegration(v.connector.id, d && d.ok ? 'tools' : 'secrets');
    }

    // Una remota cualquiera: dirección https y los nombres de sus cabeceras; los valores se pegan después, cifrados.
    async function remote() {
      const v = await TM.form({ title: 'Añadir una integración remota', sub: 'Un servidor MCP por HTTP (Streamable HTTP). Teamit lo abre con su propio puente: no hay que instalar nada.', ok: 'Añadir', wide: true, fields: [
        { name: 'name', label: 'Nombre', required: true, placeholder: 'Panel de…' },
        { name: 'url', label: 'Dirección', required: true, placeholder: 'https://servidor.ejemplo/mcp', hint: 'Solo https.' },
        { name: 'headers', label: 'Cabeceras que pide', type: 'textarea', rows: 3, placeholder: 'Authorization: Bearer\nCF-Access-Client-Id\nCF-Access-Client-Secret', hint: 'Una por línea, solo el nombre. Sus valores se pegan después en Credenciales y se guardan cifrados.' },
        { name: 'scope', label: 'Disponible en', type: 'select', options: [['shared', 'Todos los proyectos'], ...(p ? [['project', 'Solo ' + p.name]] : [])], value: 'shared' },
      ], submit: (b) => {
        const headers = b.headers.split('\n').map((x) => x.trim()).filter(Boolean).map((line) => {
          const m = /^([^:\s]+)\s*(?::\s*(.*))?$/.exec(line);
          if (!m) throw new Error('Cabecera no válida: ' + line);
          if (m[2] && !/^bearer$/i.test(m[2].trim())) throw new Error('Escribe solo el nombre de la cabecera (' + m[1] + '): su valor va en Credenciales');
          return { name: m[1], bearer: /^authorization$/i.test(m[1]) };
        });
        return api('mcp/remote', { method: 'POST', body: { name: b.name, url: b.url, headers, scope: b.scope, ...(b.scope === 'project' ? { project_id: p.id } : {}) } });
      } });
      if (!v || !v.id) return;
      TM.toast(v.name + ' añadida. ' + (v.needs.length ? 'Pega sus credenciales y lista sus herramientas.' : 'Lista sus herramientas para revisarla.'), { kind: 'ok' });
      await reload();
      openIntegration(v.id, v.needs.length ? 'secrets' : 'details');
    }

    /* ---------- panel de una integración ---------- */
    function openIntegration(id, tab) {
      const c = find(id);
      if (!c) { TM.toast('No encuentro esa integración', { kind: 'bad' }); return; }
      dr.tab = tab || (stateOf(c).act === 'secrets' ? 'secrets' : 'tools');
      const d = TM.drawer({
        title: c.name, sub: c.native ? 'Conector de tu cuenta de Claude' : c.description || c.slug,
        render: (b) => paintDrawer(b, id),
        onclose: () => { dr.id = null; dr.ctx = null; if (location.hash.startsWith('#/integraciones/' + encodeURIComponent(id) + '/')) history.replaceState(null, '', '#/integraciones'); },
      });
      dr.id = id; dr.ctx = d;
      setHash();
    }
    function setHash() {
      if (!dr.id) return;
      const hash = '#/integraciones/' + encodeURIComponent(dr.id) + '/' + TAB_OUT[dr.tab];
      if (location.hash !== hash) history.replaceState(null, '', hash);
    }

    function paintDrawer(b, id) {
      const c = find(id);
      if (!c) { b.replaceChildren(ui.empty('Esta integración ya no existe', null, { icon: 'plug' })); return; }
      const st = stateOf(c);
      const missing = c.needs.filter((n) => !n.stored).length;
      const sw = ui.toggle(c.enabled, (next) => enable(c, next), { disabled: !c.enabled && !c.pinned, title: !c.enabled && !c.pinned ? 'Primero lista sus herramientas para revisarla' : 'Activa: la usa todo el equipo' });
      const who = whoUses(c);
      const summary = h('div', { class: 'card mcp-sum' },
        h('div', { class: 'row' }, ui.badge(st.label, st.kind, { dot: true }), c.scope !== 'shared' ? ui.badge('Solo un proyecto') : null, h('span', { class: 'grow' }),
          h('span', { class: 'muted small' }, c.enabled ? 'Activa' : 'Inactiva'), sw),
        h('div', { class: 'row small', style: 'gap:6px;align-items:flex-start;color:' + (who.kind === 'none' ? 'var(--warn)' : who.kind === 'some' ? 'var(--tx2)' : 'var(--ok)') },
          icon(who.kind === 'none' ? 'x' : 'users', 14),
          h('span', null, c.enabled ? who.text : 'Al activarla la usará todo el equipo (los agentes en sus tareas y el IT Manager en el chat): las herramientas de consulta, solas; las de cambio, con tu aprobación.')),
        st.next ? h('div', { class: 'mcp-next ' + st.kind }, h('span', null, st.next),
          st.act && st.act !== dr.tab ? ui.btn(NEXT_BTN[st.act], { small: true, ghost: true, onclick: () => (st.act === 'discover' ? discover(c) : setTab(st.act)) }) : null) : null);
      const content = h('div', { class: 'col', style: 'gap:14px' });
      const setTab = (k) => { dr.tab = k; setHash(); paintDrawer(b, id); };
      const tabs = ui.tabs([
        { id: 'tools', label: 'Herramientas', count: c.tools.length || '' },
        { id: 'secrets', label: 'Credenciales', count: missing ? '!' : '' },
        { id: 'details', label: 'Detalles' },
      ], dr.tab, (k) => { dr.tab = k; setHash(); paintTab(c, content); });
      b.replaceChildren(summary, tabs, content);
      paintTab(c, content);
    }
    function paintTab(c, box) {
      if (dr.tab === 'secrets') paintSecrets(c, box);
      else if (dr.tab === 'details') paintDetails(c, box);
      else paintTools(c, box);
    }

    function paintTools(c, box) {
      if (!c.tools.length) {
        box.replaceChildren(ui.card({ body: ui.empty('Sin herramientas todavía', c.native ? 'Claude Code todavía no ha dicho qué herramientas ofrece.' : 'Arráncala en este equipo para ver qué ofrece. No se activa hasta que tú lo decidas.', { icon: 'plug',
          action: c.native ? null : ui.btn('Listar herramientas', { primary: true, icon: 'refresh', onclick: () => discover(c) }) }) }));
        return;
      }
      const counts = { allow: 0, approve: 0, off: 0 };
      for (const t of c.tools) counts[t.policy] = (counts[t.policy] || 0) + 1;
      const preset = async (kind) => {
        if (kind === 'recommended') {
          const guessed = c.tools.filter((t) => looksRead(t) && !t.read_only).map((t) => t.name);
          if (guessed.length && !(await confirmList('¿Aplicar lo recomendado?', [plural(guessed.length, 'herramienta parece', 'herramientas parecen') + ' de consulta por su nombre, pero no lo declaran:', toolNames(guessed), 'Los agentes podrán usarlas solos. El resto quedará como «Cambio».'], { ok: 'Aplicar', wide: true }))) return;
        }
        if (kind === 'off' && !(await TM.confirm('Todas las herramientas de «' + c.name + '» quedarán en «No usar».', { title: '¿No usar ninguna?', ok: 'Aplicar', danger: true }))) return;
        if (kind === 'approve' && !(await TM.confirm('Todas las herramientas de «' + c.name + '» quedarán como «Cambio» y pedirán aprobación.', { title: '¿Todo con aprobación?', ok: 'Aplicar' }))) return;
        const r = await api('mcp/' + c.id + '/tools', { method: 'PUT', body: { preset: kind, confirm: true } });
        TM.toast(plural(r.allow || 0, 'consulta', 'consultas') + ' · ' + plural(r.approve || 0, 'cambio', 'cambios') + ' · ' + (r.off || 0) + ' sin usar', { kind: 'ok' });
        await reload(true);
      };
      const listBox = h('div', { class: 'mcp-tools' });
      const paintList2 = () => {
        const term = (dr.toolQ[c.id] || '').toLowerCase();
        const shown = c.tools.filter((t) => !term || t.name.toLowerCase().includes(term) || String(t.description || '').toLowerCase().includes(term));
        listBox.replaceChildren(...(shown.length ? shown.map((t) => toolRow(c, t)) : [h('div', { class: 'muted', style: 'padding:14px 4px' }, 'Ninguna herramienta coincide.')]));
      };
      const search = h('label', { class: 'team-search mcp-tsearch' }, icon('search', 14),
        h('input', { placeholder: 'Buscar herramienta', 'aria-label': 'Buscar herramienta de ' + c.name, value: dr.toolQ[c.id] || '', oninput: (e) => { dr.toolQ[c.id] = e.target.value; paintList2(); } }));
      box.replaceChildren(
        h('div', { class: 'row wrap', style: 'gap:8px' },
          h('span', { class: 'mcp-lg allow' }, counts.allow + ' consulta'), h('span', { class: 'mcp-lg approve' }, counts.approve + ' cambio'), h('span', { class: 'mcp-lg off' }, counts.off + ' sin usar'),
          h('span', { class: 'grow' }), search),
        h('div', { class: 'row wrap mcp-presets' }, h('span', { class: 'muted small' }, 'Aplicar a todas:'),
          ui.btn('Lo recomendado', { small: true, title: 'Las de consulta las usan solos; el resto pide aprobación', onclick: () => preset('recommended') }),
          ui.btn('Todo con aprobación', { small: true, onclick: () => preset('approve') }),
          ui.btn('Ninguna', { small: true, ghost: true, onclick: () => preset('off') })),
        h('div', { class: 'muted small' }, '«Consulta»: solo leen y los agentes las usan solos. «Cambio»: modifican algo y ' + (auto() ? 'ahora mismo las hacen solos (está encendido «cambios sin aprobación»).' : 'piden tu aprobación.') + ' Las que borran o destruyen siempre piden aprobación. Lo que elijas aquí vale para todo el equipo (todos los agentes y el IT Manager). Al activar la integración, las que nadie ha clasificado pasan a lo recomendado; las que pongas en «No usar» se respetan.'),
        listBox);
      paintList2();
    }

    function toolRow(c, t) {
      const seg = ui.chips([{ id: 'off', label: 'No usar' }, { id: 'allow', label: 'Consulta' }, { id: 'approve', label: 'Cambio' }], t.policy, (pol) => choose(c, t, pol));
      seg.classList.add('mcp-pol');
      ['off', 'allow', 'approve'].forEach((k, i) => { seg.children[i].dataset.pol = k; });
      const tags = c.native
        ? [looksRead(t) ? ui.badge('parece consulta', 'ok') : ui.badge('se trata como cambio')]
        : [t.read_only ? ui.badge('solo lectura', 'ok') : ui.badge('puede cambiar cosas', 'warn')];
      if (t.destructive) tags.push(ui.badge('destructiva', 'bad'));
      // Escribe en el tenant de un cliente: siempre con aprobación (no se puede poner como consulta).
      if (t.always_ask) { tags.push(ui.badge('siempre con aprobación', 'bad')); seg.children[1].disabled = true; seg.children[1].title = 'Escribe en el tenant de un cliente: siempre la aprueba una persona'; }
      return h('div', { class: 'mcp-tool' },
        h('div', { class: 'grow' }, h('div', { class: 'row wrap', style: 'gap:6px' }, h('code', { class: 'mcp-tname' }, t.name), tags),
          !c.native && t.description ? h('div', { class: 'muted small mcp-tdesc', title: t.description }, t.description) : null),
        seg);
    }
    async function choose(c, t, policy) {
      if (policy === t.policy) return;
      const send = (ok) => api('mcp/' + c.id + '/tools/' + encodeURIComponent(t.name), { method: 'PUT', body: { policy, confirm: ok } });
      try {
        try { await send(false); }
        catch (e) {
          if (!/confirm/i.test(e.message)) throw e;
          if (!(await TM.confirm('«' + t.name + '» no declara ser de solo lectura. ¿Seguro que solo consulta y no cambia nada?', { title: 'Confirmar consulta', ok: 'Sí, solo consulta' }))) { await reload(true); return; }
          await send(true);
        }
      } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      await reload(true);
    }

    function paintSecrets(c, box) {
      const nodes = [];
      if (c.auth_error) nodes.push(ui.notice('Su sistema rechazó la credencial al usar «' + c.auth_error.tool + '»' + (c.auth_error.detail ? ': ' + c.auth_error.detail : '') + '. Pega una nueva.', 'bad', { icon: 'key' }));
      if (!mcp.vault) nodes.push(ui.notice('El almacén cifrado no está activo en este servidor: no se pueden guardar credenciales.', 'warn', { icon: 'lock' }));
      if (!c.needs.length) nodes.push(ui.card({ body: ui.empty('No necesita credenciales', c.native ? 'Usa tu cuenta de Claude directamente.' : 'Si su sistema pide una, añádela desde Credenciales.', { icon: 'key' }) }));
      for (const n of c.needs) {
        const input = h('input', { class: 'input', type: 'password', placeholder: n.stored ? 'Nuevo valor de ' + n.label : 'Pega aquí ' + n.label, autocomplete: 'new-password', spellcheck: 'false', 'aria-label': n.label });
        if (!mcp.vault) input.disabled = true;
        const save = ui.btn(n.stored ? 'Sustituir' : 'Guardar', { primary: !n.stored, disabled: !mcp.vault, onclick: async () => {
          if (!input.value) { input.focus(); return; }
          if (input.value.length < 6) throw new Error('Tiene que tener al menos 6 caracteres');
          const r = await api('mcp/' + c.id + '/secrets', { method: 'POST', body: { env: n.env, value: input.value } });
          input.value = '';
          // Con la credencial nueva se vuelven a listar sus herramientas (algunas solo aparecen con ella).
          const d = r && r.discovery;
          TM.toast((n.stored ? 'Credencial sustituida' : 'Credencial guardada cifrada')
            + (d ? (d.ok ? '. Herramientas actualizadas: ' + plural(d.tools, 'herramienta', 'herramientas') : '. No se pudieron volver a listar sus herramientas: ' + d.error) : ''), { kind: d && !d.ok ? 'bad' : 'ok', ms: d ? 8000 : undefined });
          await reload(true);
        } });
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save.click(); } });
        nodes.push(h('div', { class: 'card mcp-secret' + (n.stored ? '' : ' missing') },
          h('div', { class: 'row' }, h('span', { class: 'mcp-sico' }, icon(n.stored ? 'check' : 'key', 15)),
            h('div', { class: 'grow' }, h('b', null, n.label), h('div', { class: 'muted small' }, n.stored ? 'Guardada cifrada. Teamit nunca la muestra.' : 'Falta. Se guarda cifrada y Teamit nunca la muestra.'))),
          h('div', { class: 'row' }, input, save)));
      }
      if (c.secrets && c.secrets.length) {
        nodes.push(ui.card({ title: 'En el almacén de credenciales', icon: 'lock', right: ui.btn('Abrir Credenciales', { small: true, ghost: true, icon: 'out', onclick: () => TM.go('credenciales') }),
          body: h('div', { class: 'list' }, c.secrets.map((s) => h('div', { class: 'li' }, icon('key', 14), h('div', { class: 'grow ellipsis' }, s.name),
            h('span', { class: 'muted small mono' }, (s.env || []).join(', ')), s.level ? ui.badge('Nivel ' + s.level) : null, s.enabled === false ? ui.badge('Desactivada', 'warn') : null))) }));
      }
      box.replaceChildren(...nodes);
    }

    function paintDetails(c, box) {
      const ld = c.last_discovery;
      const SRC = { 'desktop-extension': 'Extensión de Claude Desktop', desktop: 'Claude Desktop', 'claude-code': 'Claude Code', manual: 'Añadida a mano', remote: 'Remota, añadida a mano', preset: 'Preparada por Teamit' };
      const envKeys = Object.keys(c.env || {});
      const nodes = [ui.card({ body: ui.kv([
        ['Identificador', h('code', { class: 'mono' }, c.slug)],
        ['Disponible en', c.scope === 'shared' ? 'Todos los proyectos' : 'Solo ' + TM.projectName(c.project_id)],
        ['Origen', c.native ? 'La usa Claude Code con tu cuenta' : SRC[c.source] || c.source || '—'],
        ['Última revisión', ld ? (ld.ok ? plural(ld.tools, 'herramienta', 'herramientas') + ' · ' + TM.datetime(ld.at) : h('span', { style: 'color:var(--bad)' }, 'Falló: ' + ld.error)) : 'Nunca'],
        c.native ? null : c.remote ? ['Dirección', h('div', { class: 'mcp-cmd' }, c.remote.url)] : ['Ejecuta', h('div', { class: 'mcp-cmd' }, [c.command, ...(c.args || [])].join(' '))],
        c.remote ? ['Cómo se conecta', 'Remota (Streamable HTTP), con el puente de Teamit. Las cabeceras salen cifradas del almacén.'] : null,
        !c.native && envKeys.length ? ['Variables', h('div', { class: 'mcp-cmd' }, envKeys.map((k) => k + '=' + c.env[k]).join('\n'))] : null,
      ]) })];
      nodes.push(linksEditor(c));
      if (ld && ld.log) nodes.push(h('details', { class: 'mcp-log' }, h('summary', null, 'Lo que dijo al arrancar'), h('pre', { class: 'mcp-cmd' }, ld.log)));
      nodes.push(h('div', { class: 'row' },
        c.native ? null : ui.btn(c.tools.length ? 'Volver a listar herramientas' : 'Listar herramientas', { icon: 'refresh', onclick: () => discover(c) }),
        h('span', { class: 'grow' }),
        ui.btn('Quitar integración', { danger: true, icon: 'trash', onclick: async () => {
          if (!(await TM.confirm('Los agentes dejarán de usarla. Sus credenciales del almacén no se borran.', { title: '¿Quitar «' + c.name + '»?', ok: 'Quitar', danger: true }))) return;
          await api('connectors/' + c.id, { method: 'DELETE' });
          picked.delete(c.id);
          TM.closeDrawer();
          TM.toast(c.name + ' quitada', { kind: 'ok' });
          await reload();
        } })));
      box.replaceChildren(...nodes);
    }

    // Cómo se abre en el navegador un elemento de este sistema: así los avisos y el chat dan el enlace directo.
    function linksEditor(c) {
      const rows = h('div', { class: 'col', style: 'gap:8px' });
      const addRow = (k = '', v = '') => {
        const r = h('div', { class: 'mcp-wl' });
        r.append(ui.input({ value: k, placeholder: 'incidencia' }), ui.input({ value: v, placeholder: 'https://…/ticket/{id}' }), ui.iconBtn('x', { title: 'Quitar', onclick: () => r.remove() }));
        rows.append(r);
      };
      for (const [k, v] of Object.entries(c.web_links || {})) addRow(k, v);
      if (!rows.children.length) addRow();
      return ui.card({ title: 'Enlaces para abrir sus elementos', icon: 'link', sub: 'La dirección de cada tipo de elemento, con {id} donde va su número. Así los avisos, el tablero y el chat te dan el botón para abrirlo.',
        body: h('div', { class: 'col' }, rows, h('div', { class: 'row' },
          ui.btn('Añadir otro', { small: true, ghost: true, icon: 'plus', onclick: () => addRow() }), h('span', { class: 'grow' }),
          ui.btn('Guardar enlaces', { small: true, primary: true, onclick: async () => {
            const web_links = {};
            for (const r of rows.children) { const [k, v] = r.querySelectorAll('input'); if (k.value.trim() && v.value.trim()) web_links[k.value.trim()] = v.value.trim(); }
            const res = await api('mcp/' + c.id + '/links', { method: 'PUT', body: { web_links } });
            const n = Object.keys(res.web_links || {}).length;
            TM.toast(n === Object.keys(web_links).length ? 'Enlaces guardados' : 'Guardados ' + n + '; los demás no son https con {id}', { kind: n === Object.keys(web_links).length ? 'ok' : 'bad' });
            await reload(true);
          } }))) });
    }

    /* ---------- conectores sin herramientas ---------- */
    function paintConns() {
      const items = conns.filter((c) => c.type !== 'mcp');
      const head = h('div', { class: 'row', style: 'margin-bottom:12px' },
        h('div', { class: 'grow muted' }, 'Sistemas que los agentes conocen por su nombre y una credencial, sin herramientas. Los compartidos los ven todos los proyectos.'),
        admin ? ui.btn('Nuevo conector', { primary: true, icon: 'plus', onclick: newConn }) : null);
      if (!items.length) { body.replaceChildren(head, ui.card({ body: ui.empty('No hay conectores sin herramientas', 'Casi todo se conecta como integración. Usa esto solo para sistemas sin servidor MCP.', { icon: 'plug' }) })); return; }
      body.replaceChildren(head, ui.card({ body: h('div', { class: 'list' }, items.map((c) => {
        const scopeOpts = [['shared', 'Todos los proyectos']];
        const pid = c.project_id || (p && p.id);
        if (pid) scopeOpts.push(['project', 'Solo ' + TM.projectName(pid)]);
        return h('div', { class: 'li mcp-conn' + (c.enabled ? '' : ' off') },
          h('span', { class: 'mcp-ico' }, TM.initials(c.name)),
          h('div', { class: 'grow' }, h('div', { class: 'row', style: 'gap:8px' }, h('b', null, c.name), ui.badge(c.type)),
            h('div', { class: 'muted small' }, c.secret_env ? ['Credencial en la variable ', h('code', { class: 'mono' }, c.secret_env)] : 'Sin credencial')),
          admin ? ui.select(scopeOpts, c.scope, { onchange: (v) => patchConn(c, v === 'shared' ? { scope: v } : { scope: v, project_id: pid }).catch((e) => { TM.toast(e.message, { kind: 'bad' }); reload(); }) }) : ui.badge(c.scope === 'shared' ? 'Compartido' : 'Solo un proyecto'),
          admin ? ui.toggle(c.enabled, (v) => patchConn(c, { enabled: v }), { title: c.enabled ? 'Desactivar' : 'Activar' }) : (c.enabled ? null : ui.badge('Inactivo')),
          admin ? ui.iconBtn('edit', { title: 'Editar', onclick: () => editConn(c) }) : null,
          admin ? ui.iconBtn('trash', { title: 'Borrar', onclick: () => delConn(c) }) : null);
      })) }));
      body.querySelectorAll('.mcp-conn .select').forEach((s) => s.classList.add('mcp-sel'));
    }
    async function patchConn(c, b) {
      await api('connectors/' + c.id, { method: 'PATCH', body: b });
      TM.toast('Guardado', { kind: 'ok' });
      await reload();
    }
    async function delConn(c) {
      if (!(await TM.confirm('Los agentes dejarán de conocerlo.', { title: '¿Borrar el conector ' + c.name + '?', ok: 'Borrar', danger: true }))) return;
      try { await api('connectors/' + c.id, { method: 'DELETE' }); TM.toast(c.name + ' borrado', { kind: 'ok' }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      await reload();
    }
    async function editConn(c) {
      const v = await TM.form({ title: 'Editar ' + c.name, wide: true, fields: [
        { name: 'name', label: 'Nombre', value: c.name, required: true },
        { name: 'type', label: 'Tipo', value: c.type, required: true },
        { name: 'config', label: 'Configuración', type: 'json', value: c.config || {}, hint: 'Sin secretos. Por ejemplo {"url": "https://…", "improvements_webhook": "https://…/mejoras"}' },
        { name: 'secret_env', label: 'Variable de la credencial', value: c.secret_env || '', hint: 'El NOMBRE de la variable (MAYÚSCULAS_Y_GUIONES), nunca la credencial.' },
      ], submit: (b) => api('connectors/' + c.id, { method: 'PATCH', body: { ...b, secret_env: b.secret_env || null } }) });
      if (!v) return;
      TM.toast('Guardado', { kind: 'ok' });
      await reload();
    }
    async function newConn() {
      const v = await TM.form({ title: 'Nuevo conector', ok: 'Añadir', fields: [
        { name: 'name', label: 'Nombre', required: true, placeholder: 'BookStack' },
        { name: 'type', label: 'Tipo', required: true, placeholder: 'bookstack, m365…' },
        { name: 'scope', label: 'Disponible en', type: 'select', options: [['shared', 'Todos los proyectos'], ...(p ? [['project', 'Solo ' + p.name]] : [])], value: 'shared' },
        { name: 'secret_env', label: 'Variable de la credencial', placeholder: 'BOOKSTACK_TOKEN', hint: 'Opcional. El NOMBRE de la variable, nunca la credencial.' },
      ], submit: (b) => api('connectors', { method: 'POST', body: { name: b.name, type: b.type, scope: b.scope, secret_env: b.secret_env || null, ...(b.scope === 'project' ? { project_id: p.id } : {}) } }) });
      if (!v) return;
      TM.toast(v.name + ' añadido', { kind: 'ok' });
      await reload();
    }

    /* ---------- mejoras ---------- */
    function paintImps() {
      const name = (id) => (conns.find((c) => c.id === id) || list().find((c) => c.id === id) || {}).name || 'Herramienta';
      const shown = imps.filter((r) => view.imp === 'all' || (view.imp === 'pending' ? ['open', 'accepted'].includes(r.status) : r.status === view.imp));
      const head = h('div', { class: 'row wrap', style: 'margin-bottom:12px' },
        ui.chips([{ id: 'pending', label: 'Pendientes' }, { id: 'done', label: 'Hechas' }, { id: 'rejected', label: 'Rechazadas' }, { id: 'all', label: 'Todas' }], view.imp, (id) => { view.imp = id; paintImps(); }),
        h('span', { class: 'grow' }),
        p ? ui.btn('Proponer mejora', { icon: 'plus', onclick: newImp }) : null);
      const intro = h('div', { class: 'muted', style: 'margin-bottom:12px' }, 'Lo que los expertos detectan sobre cada herramienta conectada. Si el conector tiene un webhook de mejoras, se le envía solo.');
      if (!shown.length) { body.replaceChildren(intro, head, ui.card({ body: ui.empty(imps.length ? 'Nada en este filtro' : 'Sin solicitudes de mejora', null, { icon: 'spark' }) })); return; }
      body.replaceChildren(intro, head, h('div', { class: 'col', style: 'gap:10px' }, shown.map((r) => {
        const author = r.author === 'humano' ? 'Una persona' : (TM.agent(r.author) || {}).name || r.author;
        const st = ui.select(Object.entries(IMP), r.status, { onchange: async (v) => {
          try { await api('improvements/' + r.id, { method: 'PATCH', body: { status: v } }); TM.toast('Marcada como ' + IMP[v].toLowerCase(), { kind: 'ok' }); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
          await reload();
        } });
        st.classList.add('mcp-sel');
        return h('div', { class: 'card mcp-imp' },
          h('div', { class: 'row', style: 'gap:8px;align-items:flex-start' },
            h('div', { class: 'grow' },
              h('div', { class: 'row wrap', style: 'gap:6px' }, ui.badge(name(r.connector_id), 'blue'), ui.badge(IMP[r.status] || r.status, IMP_TONE[r.status] || '', { dot: true }), r.priority ? ui.prio(r.priority) : null),
              h('h3', { style: 'margin-top:8px' }, r.title)),
            st),
          r.description ? h('div', { class: 'mcp-imptext selectable' }, r.description) : null,
          r.rationale ? h('div', { class: 'muted small selectable' }, h('b', null, 'Por qué: '), r.rationale) : null,
          (r.sources || []).length ? h('div', { class: 'row wrap', style: 'gap:6px' }, r.sources.map((u) => h('a', { class: 'small', onclick: () => TM.inv('open_url', { url: u }) }, u))) : null,
          h('div', { class: 'row muted small', style: 'gap:8px' }, ui.avatar(r.author === 'humano' ? { id: 'humano', name: 'Persona' } : r.author, 'sm'), author, '·', TM.ago(r.created_at),
            r.delivery_error ? h('span', { style: 'color:var(--bad)' }, '· No se pudo entregar: ' + r.delivery_error) : r.delivered_at ? '· Entregada' : null,
            h('span', { class: 'grow' }),
            r.delivery_error ? ui.btn('Reintentar envío', { small: true, ghost: true, icon: 'refresh', onclick: async () => {
              const res = await api('improvements/' + r.id + '/deliver', { method: 'POST' });
              TM.toast(res.delivered ? 'Entregada' : 'Sigue sin poder entregarse', { kind: res.delivered ? 'ok' : 'bad' });
              await reload();
            } }) : null));
      })));
    }
    async function newImp() {
      const all = [...conns];
      if (!all.length) { TM.toast('No hay ningún conector en este proyecto', { kind: 'bad' }); return; }
      const v = await TM.form({ title: 'Proponer una mejora', ok: 'Proponer', fields: [
        { name: 'connector_id', label: 'Herramienta', type: 'select', options: all.map((c) => [c.id, c.name]), value: all[0].id },
        { name: 'title', label: 'Qué mejorar', required: true },
        { name: 'description', label: 'Detalles', type: 'textarea' },
        { name: 'rationale', label: 'Por qué', type: 'textarea', rows: 2 },
        { name: 'priority', label: 'Prioridad', type: 'select', options: Object.entries(TM.PRIO), value: 'medium' },
      ], submit: (b) => api('improvements', { method: 'POST', body: { ...b, project_id: p.id } }) });
      if (!v) return;
      TM.toast('Mejora registrada', { kind: 'ok' });
      await reload();
    }

    /* ---------- recarga ---------- */
    async function reload(force) {
      try { await load(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
      paintTabs();
      if (view.tab === 'mcp' && parts && !(mcp && mcp.error)) paintMcpParts(); else paintBody();
      if (dr.id && dr.ctx) {
        const b = dr.ctx.body, a = document.activeElement;
        const typing = a && b.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName);
        if (force || !typing) paintDrawer(b, dr.id);
      }
    }

    /* ---------- pantalla ---------- */
    await load();
    const tools = [];
    if (admin) tools.push(ui.btn('Añadir integración', { primary: true, icon: 'plus', onclick: (e) => ui.menu(e.currentTarget, [
      { label: 'Desde Claude Desktop o Claude Code', icon: 'search', hint: 'lo que ya usas', run: () => scan().catch((err) => TM.toast(err.message, { kind: 'bad' })) },
      { label: 'Conectores de tu cuenta de Claude', icon: 'spark', hint: 'Gmail, Drive…', run: account },
      { label: 'Auditorías M365 (Bandit)', icon: 'shield', hint: 'panel de auditorías', run: () => addAudit().catch((err) => TM.toast(err.message, { kind: 'bad' })) },
      '-',
      { label: 'Remota (dirección https)', icon: 'globe', hint: 'MCP por HTTP', run: () => remote().catch((err) => TM.toast(err.message, { kind: 'bad' })) },
      { label: 'Añadir a mano', icon: 'edit', hint: 'servidor MCP', run: manual },
    ]) }));
    root.replaceChildren(
      ui.head('Integraciones', 'Conecta tus sistemas para que el equipo pueda consultarlos y, si tú lo permites, hacer cambios.', tools),
      tabsBox, body);
    paintTabs();
    paintBody();

    if (want) {
      if (!admin) TM.toast('Las integraciones las gestiona un administrador', { kind: 'bad' });
      else {
        const k = norm(want);
        const c = list().find((x) => x.id === want || norm(x.slug) === k || norm(x.name) === k) || list().find((x) => norm(x.name).startsWith(k) || norm(x.slug).startsWith(k));
        if (c) openIntegration(c.id, TAB_IN[norm(wantTab)]);
        else TM.toast('No encuentro la integración «' + want + '»', { kind: 'bad' });
      }
    }

    ctx.onChange(() => reload());
    ctx.poll(() => reload(), 60000);
    return () => { if (dr.ctx) TM.closeDrawer(true); };
  },
});
