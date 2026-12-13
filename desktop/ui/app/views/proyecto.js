// Proyecto: los encargos del equipo en el proyecto actual (proyecto_trabajo.js) y, en #/proyecto/ajustes, sus ajustes.
// Ajustes: lo principal es cuánto deja hacer al equipo sin preguntar (autonomía); Lo principal es cuánto deja hacer al equipo sin preguntar (autonomía);
// debajo, los datos, la red que pueden usar sus agentes, quién entra y el estado de la auditoría.
// Con el parámetro «nuevo» enseña el alta de un proyecto (administradores).
(function () {
  const LEVELS = [
    { id: 'consultar', label: 'Solo consultan', text: 'Solo consultan: nunca actúan', more: 'Leen tus sistemas y te proponen qué hacer. No cambian nada, nunca.', color: '#8AB4FF' },
    { id: 'proponer', label: 'Te piden permiso', text: 'Te piden permiso para todo', more: 'Pueden actuar, pero cada plan y cada cambio en un sistema esperan tu aprobación.', color: 'var(--ok)' },
    { id: 'confiar', label: 'Confías en lo sencillo', text: 'Lo de prioridad baja y media lo hacen solos; lo importante te lo preguntan', more: 'Los planes de prioridad baja y media se aprueban solos. Lo alto y lo urgente te lo preguntan.', color: 'var(--warn)' },
    { id: 'autonomo', label: 'Actúan solos', text: 'Actúan solos, también en tus sistemas', more: 'Los planes se aprueban solos y los cambios en sistemas externos se hacen sin preguntarte.', color: 'var(--ac)' },
  ];
  const ORIGIN = {
    existing: { label: 'Ya hay algo funcionando', sub: 'Se audita lo que existe: servidores, red, cuentas, copias…' },
    new: { label: 'Parte de cero', sub: 'Se audita el punto de partida: requisitos, alcance y dependencias.' },
  };
  const AUDIT = {
    pending: ['Sin auditar', 'warn'], in_progress: ['Auditoría en curso', 'blue'], completed: ['Auditado', 'ok'], waived: ['Auditoría eximida', ''],
  };

  /** Selector de autonomía: cuatro pasos sobre una pista. onpick(nivel) debe devolver true si se aplica. */
  function autonomyTrack(current, { editable, onpick }) {
    const { h } = TM;
    let value = current, busy = false;
    const fill = h('i');
    const rail = h('div', { class: 'proj-rail' }, fill);
    const detail = h('div', { class: 'proj-auto-detail' });
    const steps = LEVELS.map((l) => h('button', {
      class: 'proj-step', type: 'button', disabled: !editable, 'aria-label': l.label, title: editable ? l.text : 'Solo lo cambian los responsables del proyecto',
      onmouseenter: () => paintDetail(l.id), onmouseleave: () => paintDetail(value), onfocus: () => paintDetail(l.id), onblur: () => paintDetail(value),
      onclick: async () => {
        if (!editable || busy || l.id === value) return;
        const prev = value;
        set(l.id);
        busy = true;
        let ok = false;
        try { ok = await onpick(l.id, prev); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
        busy = false;
        if (!ok) set(prev);
      },
    }, h('span', { class: 'proj-dot' }, h('span')), h('b', null, l.label)));
    const track = h('div', { class: 'proj-track' + (editable ? '' : ' ro'), role: 'radiogroup', 'aria-label': 'Nivel de autonomía' }, rail, h('div', { class: 'proj-steps' }, steps));
    function paintDetail(id) {
      const l = LEVELS.find((x) => x.id === id) || LEVELS[0];
      detail.replaceChildren(...[
        h('div', { class: 'proj-auto-line' }, h('span', { class: 'proj-auto-chip', style: 'background:' + l.color }), h('b', null, l.text)),
        h('div', { class: 'muted' }, l.more),
        id === 'autonomo' ? TM.ui.notice('Los cambios en sistemas externos (correo, tickets, servidores…) se hacen sin preguntarte. Todo queda en el registro y puedes bajar el nivel cuando quieras.', 'warn', { icon: 'bolt' }) : null,
      ].filter(Boolean));
    }
    function set(id) {
      value = id;
      const idx = Math.max(0, LEVELS.findIndex((x) => x.id === id));
      track.style.setProperty('--lc', LEVELS[idx].color);
      fill.style.width = (idx / (LEVELS.length - 1)) * 100 + '%';
      steps.forEach((s, i) => { s.classList.toggle('on', i === idx); s.classList.toggle('past', i < idx); s.setAttribute('aria-checked', String(i === idx)); s.setAttribute('role', 'radio'); });
      paintDetail(id);
    }
    set(current);
    const el = h('div', { class: 'proj-auto' }, track, detail);
    el.get = () => value;
    el.set = set;
    return el;
  }

  /** Confirmación de «actúan solos». */
  function confirmAutonomo() {
    const { h, ui } = TM;
    return TM.modal({
      title: '¿Que actúen solos?',
      body: h('div', { class: 'col' },
        h('p', { class: 'muted' }, 'Con este nivel, los planes se aprueban solos y los cambios que propongan en tus sistemas se hacen sin preguntarte.'),
        ui.notice('Úsalo solo en proyectos que conoces bien. Todo queda en el registro con quién lo decidió («autonomía»).', 'warn', { icon: 'bolt' })),
      actions: [{ label: 'Sí, que actúen solos', danger: true, run: () => true }],
    }).then((v) => v === true);
  }

  const num = (s) => (String(s).trim() === '' ? null : Number(s));

  /* ---------- alta de proyecto ---------- */
  function renderNew(root) {
    const { h, ui, api } = TM;
    if (!TM.isAdmin()) {
      root.replaceChildren(ui.head('Nuevo proyecto'), ui.card({ body: ui.empty('Solo los administradores crean proyectos', 'Pide a un administrador que te dé de alta en el proyecto que necesitas.', { icon: 'lock' }) }));
      return;
    }
    const name = ui.input({ placeholder: 'Por ejemplo: Oficina de Madrid, ERP, Cliente Acme' });
    const desc = ui.textarea({ placeholder: 'Qué es y qué se espera del equipo (opcional)', rows: 3 });
    let origin = 'existing';
    const originBox = h('div', { class: 'proj-choices' }, Object.entries(ORIGIN).map(([id, o]) => h('button', {
      class: 'proj-choice' + (id === origin ? ' on' : ''), type: 'button',
      onclick: (e) => { origin = id; originBox.querySelectorAll('.proj-choice').forEach((b) => b.classList.toggle('on', b === e.currentTarget)); },
    }, h('b', null, o.label), h('span', { class: 'muted small' }, o.sub))));
    const notes = ui.textarea({ placeholder: 'Dominios, servidores, repositorios, proveedores, contactos… Cuanto más des, menos lagunas tendrá la auditoría.', rows: 3 });
    const budget = ui.input({ type: 'number', min: '0', step: '1', placeholder: 'Sin límite' });
    const workdir = ui.input({ placeholder: 'Por ejemplo: acme/erp (opcional)' });
    const auto = autonomyTrack('consultar', { editable: true, onpick: async (id) => (id === 'autonomo' ? confirmAutonomo() : true) });
    const err = h('div', { class: 'notice bad', hidden: true });

    async function create() {
      err.hidden = true;
      const n = name.value.trim();
      if (!n) { name.focus(); throw new Error('Ponle un nombre al proyecto'); }
      const b = num(budget.value);
      if (b !== null && (!Number.isFinite(b) || b < 0)) throw new Error('El presupuesto debe ser un número mayor o igual que 0');
      const body = { name: n, description: desc.value.trim(), origin_type: origin, origin_notes: notes.value.trim(), budget_usd_month: b, autonomy: auto.get() };
      if (workdir.value.trim()) body.workdir = workdir.value.trim();
      const p = await api('projects', { method: 'POST', body });
      await TM.loadBase();
      TM.toast('Proyecto creado. Antes de trabajar, el equipo lo auditará.', { kind: 'ok' });
      TM.go('proyecto', 'ajustes');
      TM.setProject(p.id);
    }
    const createBtn = ui.btn('Crear proyecto', { primary: true, large: true, icon: 'plus', onclick: () => create().catch((e) => { err.textContent = e.message; err.hidden = false; }) });
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') createBtn.click(); });

    root.replaceChildren(
      h('div', { class: 'proj proj-new' },
        ui.head('Nuevo proyecto', 'Todo el trabajo va dentro de un proyecto: un cliente, una sede, un sistema.', ui.btn('Cancelar', { ghost: true, onclick: () => history.length > 1 ? history.back() : TM.go('hoy') })),
        ui.card({ title: 'Lo básico', icon: 'flag', body: h('div', { class: 'form' },
          ui.field('Nombre', name), ui.field('Descripción', desc)) }),
        ui.card({ title: 'De dónde parte', icon: 'audit', sub: 'Antes de trabajar, un equipo de auditores lo revisa en solo lectura.', body: h('div', { class: 'form' },
          originBox, ui.field('Lo que sepas del origen', notes)) }),
        ui.card({ title: 'Autonomía', icon: 'bolt', sub: 'Cuánto deja hacer al equipo sin preguntarte. Lo puedes cambiar cuando quieras.', body: auto }),
        ui.card({ title: 'Más opciones', icon: 'gear', body: h('div', { class: 'grid g2' },
          ui.field('Presupuesto mensual (USD)', budget, 'Solo con pago por uso. Vacío = sin límite.'),
          ui.field('Carpeta de trabajo', workdir, 'Subcarpeta donde trabajan sus agentes. Opcional.')) }),
        err,
        h('div', { class: 'row end' }, createBtn)),
    );
    setTimeout(() => name.focus(), 50);
  }

  /* ---------- ajustes del proyecto ---------- */
  async function renderSettings(root, ctx) {
    const { h, ui, api } = TM;
    const p = TM.project();
    if (!p) {
      root.replaceChildren(ui.head('Proyecto'), ui.card({ body: ui.empty('Todavía no hay ningún proyecto', TM.isAdmin() ? 'Todo el trabajo va dentro de uno: un cliente, una sede, un sistema.' : 'Pide a un administrador que te asigne uno.', {
        icon: 'flag', action: TM.isAdmin() ? ui.btn('Crear proyecto', { primary: true, icon: 'plus', onclick: () => TM.go('proyecto', 'nuevo') }) : null }) }));
      return;
    }
    const admin = TM.isAdmin();
    const canEdit = admin; // el servidor solo deja cambiar proyectos a administradores
    const [members, users] = admin ? await Promise.all([api('projects/' + p.id + '/members').catch(() => []), api('users').catch(() => [])]) : [null, null];

    const patch = async (body, msg) => {
      await api('projects/' + p.id, { method: 'PATCH', body });
      await TM.loadBase();
      if (msg) TM.toast(msg, { kind: 'ok' });
    };

    /* autonomía */
    const auto = autonomyTrack(p.autonomy || 'consultar', {
      editable: canEdit,
      onpick: async (id) => {
        if (id === 'autonomo' && !(await confirmAutonomo())) return false;
        await patch({ autonomy: id }, 'Autonomía: ' + LEVELS.find((l) => l.id === id).label.toLowerCase());
        return true;
      },
    });
    const autoCard = h('div', { class: 'card proj-auto-card' },
      h('div', { class: 'card-h' }, TM.icon('bolt', 16), h('div', { class: 'grow' }, h('h3', null, 'Autonomía del equipo'), h('div', { class: 'muted small' }, 'Cuánto deja hacer al equipo sin preguntarte en este proyecto.')),
        canEdit ? null : h('div', { class: 'r' }, ui.badge('Solo lectura', '', { title: 'Lo cambian los responsables del proyecto' }))),
      auto,
      h('div', { class: 'muted small proj-auto-foot' }, TM.icon('shield', 13), 'Lo que se aprueba solo queda en el registro con quién lo decidió («autonomía»), igual que si lo hubieras aprobado tú.'));

    /* auditoría */
    const [aLabel, aTone] = AUDIT[p.audit_status] || [p.audit_status || 'Sin datos', ''];
    const auditInfo = [];
    if (p.audit_status === 'completed' && p.audited_at) auditInfo.push('Auditado ' + TM.ago(p.audited_at) + (p.audit_stale ? '. Conviene repetirla: tiene ' + p.audit_age_days + ' días.' : '.'));
    if (p.audit_status === 'waived') auditInfo.push('Motivo: ' + (p.audit_waived_reason || 'sin motivo'));
    if (p.audit_status === 'pending') auditInfo.push(p.audit_required === false ? 'La auditoría no es obligatoria en esta instalación.' : 'Los agentes no harán trabajo normal hasta completar la auditoría inicial o eximirla.');
    if (p.audit_status === 'in_progress') auditInfo.push('Los auditores revisan el proyecto en solo lectura.');
    const auditCard = ui.card({ title: 'Auditoría', icon: 'audit', right: h('span', { class: 'row', style: 'gap:6px' }, ui.badge(aLabel, aTone, { dot: true }), p.audit_stale ? ui.badge('Caducada', 'warn') : null),
      body: h('div', { class: 'col' },
        auditInfo.length ? h('div', { class: 'muted selectable' }, auditInfo.join(' ')) : null,
        h('div', { class: 'row wrap' },
          ui.btn('Ver la auditoría', { small: true, icon: 'chev', onclick: () => TM.go('auditoria') }),
          admin && p.audit_status === 'pending' ? ui.btn('Eximir', { small: true, ghost: true, onclick: waive }) : null)) });
    async function waive() {
      const reason = await TM.ask('Motivo', { title: 'Eximir de la auditoría', sub: 'Los agentes empezarán a trabajar sin la revisión inicial. El motivo queda en el registro.', multiline: true, placeholder: 'Por ejemplo: entorno de pruebas sin datos reales', ok: 'Eximir' });
      if (!reason) return;
      if (reason.length < 10) { TM.toast('El motivo debe tener al menos 10 caracteres', { kind: 'bad' }); return; }
      try { await api('projects/' + p.id + '/audit/waive', { method: 'POST', body: { reason } }); await TM.loadBase(); TM.toast('Proyecto eximido de la auditoría', { kind: 'ok' }); TM.refresh(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
    }

    /* datos */
    const f = {
      name: ui.input({ value: p.name }),
      description: ui.textarea({ value: p.description || '', rows: 3, placeholder: 'Qué es y qué se espera del equipo' }),
      origin_notes: ui.textarea({ value: p.origin_notes || '', rows: 3, placeholder: 'Dominios, servidores, repositorios, proveedores, contactos…' }),
      budget_usd_month: ui.input({ type: 'number', min: '0', step: '1', value: p.budget_usd_month ?? '', placeholder: 'Sin límite' }),
      workdir: ui.input({ value: p.workdir || '', placeholder: 'Opcional' }),
    };
    let origin = p.origin_type || 'existing';
    const originBox = h('div', { class: 'proj-choices' }, Object.entries(ORIGIN).map(([id, o]) => h('button', {
      class: 'proj-choice' + (id === origin ? ' on' : ''), type: 'button', disabled: !canEdit,
      onclick: (e) => { origin = id; originBox.querySelectorAll('.proj-choice').forEach((b) => b.classList.toggle('on', b === e.currentTarget)); dirty(); },
    }, h('b', null, o.label), h('span', { class: 'muted small' }, o.sub))));
    const saveData = ui.btn('Guardar cambios', { primary: true, disabled: true, onclick: async () => {
      const b = num(f.budget_usd_month.value);
      if (b !== null && (!Number.isFinite(b) || b < 0)) throw new Error('El presupuesto debe ser un número mayor o igual que 0');
      if (!f.name.value.trim()) throw new Error('El proyecto necesita un nombre');
      await patch({ name: f.name.value.trim(), description: f.description.value.trim(), origin_type: origin, origin_notes: f.origin_notes.value.trim(), budget_usd_month: b, workdir: f.workdir.value.trim() || null }, 'Cambios guardados');
      TM.refresh();
    } });
    function dirty() { saveData.disabled = false; }
    for (const c of Object.values(f)) { c.addEventListener('input', dirty); if (!canEdit) c.disabled = true; }
    const dataCard = ui.card({ title: 'Datos del proyecto', icon: 'flag', body: h('div', { class: 'form' },
      h('div', { class: 'grid g2' }, ui.field('Nombre', f.name), ui.field('Presupuesto mensual (USD)', f.budget_usd_month, 'Al acercarse al límite usa modelos más baratos; al agotarse, para. Solo con pago por uso.')),
      ui.field('Descripción', f.description),
      ui.field('De dónde parte', originBox),
      ui.field('Lo que se sabe del origen', f.origin_notes, 'Cuanto más des, menos lagunas tendrá la auditoría.'),
      ui.field('Carpeta de trabajo', f.workdir, 'Subcarpeta, relativa a la carpeta de trabajo de Teamit, donde trabajan sus agentes.'),
      canEdit ? h('div', { class: 'row end' }, saveData) : null) });

    /* red */
    let egress = [...(p.egress_allow || [])];
    const egressList = h('div', { class: 'proj-tags' });
    const egressIn = ui.input({ placeholder: 'host, host:puerto o *.dominio', onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addEgress(); } } });
    if (!canEdit) egressIn.disabled = true;
    const saveEgress = ui.btn('Guardar', { primary: true, small: true, disabled: true, onclick: async () => { await patch({ egress_allow: egress }, 'Destinos de red guardados'); saveEgress.disabled = true; } });
    function addEgress() {
      const v = egressIn.value.trim().toLowerCase();
      if (!v) return;
      if (!/^(\*\.)?[a-z0-9.-]+(:\d{1,5})?$/.test(v)) { TM.toast('Escribe un host, host:puerto o *.dominio', { kind: 'bad' }); return; }
      if (!egress.includes(v)) egress.push(v);
      egressIn.value = ''; paintEgress(); saveEgress.disabled = false;
    }
    function paintEgress() {
      egressList.replaceChildren(...(egress.length ? egress.map((x) => h('span', { class: 'proj-tag' }, h('span', { class: 'mono' }, x),
        canEdit ? h('button', { type: 'button', title: 'Quitar', 'aria-label': 'Quitar ' + x, onclick: () => { egress = egress.filter((y) => y !== x); paintEgress(); saveEgress.disabled = false; } }, TM.icon('x', 12)) : null))
        : [h('span', { class: 'muted small' }, 'Solo lo imprescindible: el modelo de IA y lo que usan sus conectores y credenciales.')]));
    }
    paintEgress();
    const netCard = ui.card({ title: 'Red de sus agentes', icon: 'shield', sub: 'Destinos a los que pueden conectarse: es lo único que puede abrir su navegador, y lo que se suma al aislamiento cuando está activado.',
      body: h('div', { class: 'col' }, egressList, canEdit ? h('div', { class: 'row' }, h('div', { class: 'grow' }, egressIn), ui.btn('Añadir', { small: true, icon: 'plus', onclick: addEgress }), saveEgress) : null,
        h('div', { class: 'muted small' }, 'Ejemplos: registry.npmjs.org, *.pypi.org, git.miempresa.com:443')) });

    /* navegador */
    const webMode = !p.browser_enabled ? null : p.autonomy === 'autonomo' ? 'Pueden mirar y también actuar (rellenar, pulsar, enviar): el proyecto está en autonomía total.' : 'Pueden abrir, leer, capturar e iniciar sesión. Rellenar, pulsar o enviar algo te lo piden en Aprobaciones.';
    const webCard = ui.card({ title: 'Navegador de los agentes', icon: 'globe', sub: 'Un navegador propio, sin ventana, para webs y herramientas que solo funcionan en el navegador.',
      right: ui.toggle(!!p.browser_enabled, async (on) => { await patch({ browser_enabled: on }, on ? 'Navegador encendido' : 'Navegador apagado'); TM.refresh(); }, { disabled: !canEdit, title: 'Encender o apagar el navegador en este proyecto' }),
      body: h('div', { class: 'col' },
        h('div', { class: 'muted small' }, p.browser_enabled ? webMode : 'Apagado. Al encenderlo, solo podrán ir a los destinos de «Red de sus agentes»; lo demás se bloquea.'),
        p.browser_enabled && !(p.egress_allow || []).length ? ui.notice('Todavía no hay ningún destino permitido: el navegador lo bloqueará todo. Añade los sitios en «Red de sus agentes».', 'warn', { icon: 'shield' }) : null,
        h('div', { class: 'muted small' }, 'Perfil propio por proyecto y agente (nunca tus cookies ni tus sesiones). Las contraseñas salen de Credenciales (tipo «inicio de sesión web») y el agente no las ve. Cada paso y cada captura quedan en Actividad y Auditoría.')) });

    /* personas */
    let peopleCard = null;
    if (admin) {
      let list = (members || []).map((m) => ({ username: m.username, role: m.role }));
      const box = h('div', { class: 'list' });
      const saveMembers = async (next, msg) => {
        await api('projects/' + p.id + '/members', { method: 'PUT', body: { members: next } });
        list = next; paintPeople(); TM.toast(msg, { kind: 'ok' });
      };
      const addSel = ui.select([], '');
      const addRole = ui.select([['member', 'Miembro'], ['manager', 'Responsable']], 'member');
      const addRow = h('div', { class: 'row proj-add' }, h('div', { class: 'grow' }, addSel), addRole,
        ui.btn('Dar acceso', { small: true, icon: 'plus', onclick: async () => {
          if (!addSel.value) return;
          await saveMembers([...list, { username: addSel.value, role: addRole.value }], addSel.value + ' ya tiene acceso');
        } }));
      function paintPeople() {
        box.replaceChildren(...(list.length ? list.map((m) => {
          const u = (users || []).find((x) => x.username === m.username) || {};
          return h('div', { class: 'li' }, ui.avatar({ id: u.id || m.username, name: m.username }, 'sm'),
            h('div', { class: 'grow' }, h('div', { style: 'font-weight:600' }, m.username), u.role === 'admin' ? h('div', { class: 'muted small' }, 'Administrador: ya lo ve todo') : null),
            ui.select([['member', 'Miembro'], ['manager', 'Responsable']], m.role, { onchange: (v) => saveMembers(list.map((x) => (x.username === m.username ? { ...x, role: v } : x)), m.username + ': ' + (v === 'manager' ? 'responsable' : 'miembro')).catch((e) => { TM.toast(e.message, { kind: 'bad' }); paintPeople(); }) }),
            ui.iconBtn('x', { title: 'Quitar el acceso', onclick: async () => {
              if (!(await TM.confirm('¿Quitar el acceso de ' + m.username + ' a este proyecto?', { ok: 'Quitar', danger: true }))) return;
              saveMembers(list.filter((x) => x.username !== m.username), m.username + ' ya no tiene acceso').catch((e) => TM.toast(e.message, { kind: 'bad' }));
            } }));
        }) : [h('div', { class: 'muted', style: 'padding:6px 4px' }, 'Nadie más que los administradores.')]));
        const free = (users || []).filter((u) => !u.disabled && !list.some((m) => m.username === u.username));
        addSel.replaceChildren(...free.map((u) => h('option', { value: u.username }, u.username + (u.role === 'admin' ? ' (administrador)' : ''))));
        addRow.hidden = !free.length;
      }
      paintPeople();
      peopleCard = ui.card({ title: 'Quién entra', icon: 'team', sub: 'Los miembros trabajan con sus tareas. El responsable además aprueba lo que proponen los agentes.',
        right: ui.btn('Usuarios', { small: true, ghost: true, onclick: () => TM.go('usuarios') }), body: h('div', { class: 'col' }, box, addRow) });
    } else {
      peopleCard = ui.card({ title: 'Tu papel', icon: 'team', body: h('div', { class: 'muted' }, p.my_role === 'manager'
        ? 'Eres responsable de este proyecto: apruebas o rechazas lo que proponen los agentes.'
        : 'Eres miembro de este proyecto: trabajas con sus tareas. Los responsables aprueban lo que proponen los agentes.') });
    }

    root.replaceChildren(
      ui.head(p.name, p.description ? h('span', { class: 'ellipsis', style: 'display:block;max-width:70ch' }, p.description) : 'Ajustes del proyecto',
        [ui.btn('Encargos del equipo', { icon: 'team', onclick: () => TM.go('proyecto') }), ui.badge(p.my_role === 'manager' ? (admin ? 'Administrador' : 'Responsable') : 'Miembro', 'blue'),
          admin ? ui.btn('Nuevo proyecto', { icon: 'plus', onclick: () => TM.go('proyecto', 'nuevo') }) : null]),
      h('div', { class: 'proj' },
        autoCard,
        h('div', { class: 'proj-cols' },
          h('div', { class: 'col', style: 'gap:14px' }, dataCard),
          h('div', { class: 'col', style: 'gap:14px' }, auditCard, peopleCard, netCard, webCard))),
    );
    if (!canEdit) root.querySelector('.proj').prepend(ui.notice('Solo los responsables del proyecto y los administradores cambian estos ajustes.', 'blue', { icon: 'lock' }));
    // Si algo cambia fuera (otra persona, la auditoría) y no estás escribiendo, se vuelve a dibujar.
    ctx.onChange(() => { if (saveData.disabled && saveEgress.disabled && !root.querySelector('input:focus, textarea:focus')) TM.loadBase().then(() => TM.refresh()).catch(() => {}); });
  }

  TM.view('proyecto', {
    title: 'Proyecto', icon: 'flag', group: 'Trabajo', order: 30,
    // Sin parámetro: los encargos del equipo en este proyecto (proyecto_trabajo.js). «ajustes»: los ajustes de siempre.
    // Cualquier otro parámetro es un encargo: su ficha viva.
    async render(root, param, ctx) {
      if (param === 'nuevo') return renderNew(root);
      if (param === 'ajustes' || !TM.workView) return renderSettings(root, ctx);
      if (param) return TM.workView.detail(root, param, ctx);
      return TM.workView.list(root, ctx, renderSettings);
    },
  });
})();
