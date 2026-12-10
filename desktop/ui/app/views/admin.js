// Administración: usuarios, credenciales (el almacén cifrado) y entorno (cómo funciona esta instalación).
// Tres pantallas solo para administradores.
(function () {
  /* ================================================================ usuarios */
  TM.view('usuarios', {
    title: 'Usuarios', icon: 'users', group: 'Administración', order: 40, admin: true,
    async render(root, _param, ctx) {
      const { h, ui, api, state } = TM;
      const users = await api('users');
      const meId = state.me && state.me.id;

      const patchUser = async (u, body, msg) => {
        await api('users/' + u.id, { method: 'PATCH', body });
        TM.toast(msg, { kind: 'ok' });
        TM.refresh();
      };
      async function newUser() {
        const v = await TM.form({ title: 'Nuevo usuario', ok: 'Crear usuario', fields: [
          { name: 'username', label: 'Usuario', required: true, placeholder: 'Por ejemplo: ana.garcia', hint: 'Entre 3 y 40 letras, números, punto, guion o guion bajo.' },
          { name: 'password', label: 'Contraseña', type: 'password', required: true, hint: 'Como mínimo 12 caracteres. Pásasela por un canal seguro.' },
          { name: 'role', label: 'Qué puede hacer', type: 'select', value: 'member', options: [['member', 'Miembro: trabaja con las tareas de sus proyectos'], ['admin', 'Administrador: lo ve y lo configura todo']] },
        ], submit: async (o) => { await api('users', { method: 'POST', body: o }); return o; } });
        if (!v) return;
        TM.toast('Usuario ' + v.username + ' creado' + (v.role === 'member' ? '. Dale acceso a sus proyectos en Proyecto.' : ''), { kind: 'ok' });
        TM.refresh();
      }
      async function resetPw(u) {
        const v = await TM.form({ title: 'Nueva contraseña', sub: 'Para ' + u.username + '. Se cerrarán sus sesiones abiertas.', ok: 'Cambiar', fields: [
          { name: 'password', label: 'Contraseña nueva', type: 'password', required: true, hint: 'Como mínimo 12 caracteres.' },
          { name: 'repeat', label: 'Repítela', type: 'password', required: true },
        ], submit: async (o) => {
          if (o.password !== o.repeat) throw new Error('Las dos contraseñas no coinciden');
          await api('users/' + u.id, { method: 'PATCH', body: { password: o.password } });
          return true;
        } });
        if (v) TM.toast('Contraseña de ' + u.username + ' cambiada', { kind: 'ok' });
      }
      async function setRole(u, role, sel) {
        if (u.id === meId && role !== 'admin' && !(await TM.confirm('Dejarás de ser administrador y no podrás volver a esta pantalla. ¿Seguro?', { ok: 'Sí, quitármelo', danger: true }))) { sel.value = u.role; return; }
        try { await patchUser(u, { role }, u.username + ': ' + (role === 'admin' ? 'administrador' : 'miembro')); } catch (e) { sel.value = u.role; TM.toast(e.message, { kind: 'bad' }); }
      }
      async function delUser(u) {
        if (!(await TM.confirm('Se borra la cuenta de ' + u.username + ' y su acceso a los proyectos. No se puede deshacer.', { title: '¿Borrar a ' + u.username + '?', ok: 'Borrar', danger: true }))) return;
        try { await api('users/' + u.id, { method: 'DELETE' }); TM.toast('Usuario borrado', { kind: 'ok' }); TM.refresh(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      }

      const admins = users.filter((u) => u.role === 'admin' && !u.disabled).length;
      const table = ui.table([
        { label: 'Usuario', render: (u) => h('div', { class: 'row' }, ui.avatar({ id: u.id, name: u.username }), h('div', null,
          h('div', { style: 'font-weight:600' }, u.username, u.id === meId ? h('span', { class: 'muted small', style: 'font-weight:400' }, ' · tú') : null),
          h('div', { class: 'muted small' }, 'Alta ' + (TM.date(u.created_at) || '—')))) },
        { label: 'Papel', width: '230px', render: (u) => { const s = ui.select([['member', 'Miembro'], ['admin', 'Administrador']], u.role); s.onchange = () => setRole(u, s.value, s); return s; } },
        { label: 'Activo', width: '80px', render: (u) => ui.toggle(!u.disabled, async (on) => {
          if (!on && u.id === meId) throw new Error('No puedes desactivar tu propia cuenta');
          await api('users/' + u.id, { method: 'PATCH', body: { disabled: !on } });
          TM.toast(u.username + (on ? ' puede entrar' : ' ya no puede entrar'), { kind: 'ok' });
        }, { title: u.disabled ? 'Desactivado: no puede entrar' : 'Activo' }) },
        { label: 'Última entrada', width: '150px', render: (u) => h('span', { class: 'muted' }, u.last_login_at ? TM.ago(u.last_login_at) : 'Nunca') },
        { label: '', width: '50px', render: (u) => ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, [
          { label: 'Nueva contraseña', icon: 'lock', run: () => resetPw(u) },
          '-',
          { label: 'Borrar usuario', icon: 'trash', danger: true, run: () => delUser(u) },
        ]) }) },
      ], users);

      root.replaceChildren(
        ui.head('Usuarios', 'Quién puede entrar. Los miembros solo ven los proyectos a los que les das acceso; los administradores lo ven y lo configuran todo.',
          ui.btn('Nuevo usuario', { primary: true, icon: 'plus', onclick: newUser })),
        h('div', { class: 'adm' },
          h('div', { class: 'grid g3' },
            ui.stat('Usuarios', String(users.length)),
            ui.stat('Administradores', String(admins), admins === 1 ? 'Debe quedar al menos uno activo' : null),
            ui.stat('Desactivados', String(users.filter((u) => u.disabled).length))),
          ui.card({ class: 'adm-table', body: table }),
          ui.notice('El acceso a cada proyecto, y quién es su responsable, se da en Proyecto → Quién entra.', '', { icon: 'flag', action: ui.btn('Ir a Proyecto', { small: true, ghost: true, onclick: () => TM.go('proyecto') }) })),
      );
      ctx.onChange(() => { if (!document.querySelector('.modal-wrap')) TM.refresh(); });
    },
  });

  /* ================================================================ credenciales */
  // Tipo → [nombre, campos secretos, parámetros no secretos]
  const SECRET_TYPES = {
    ssh: ['SSH', 'private_key y/o password, passphrase', 'host, username, port, known_hosts'],
    http_basic: ['HTTP Basic', 'password', 'username, url'],
    api_key: ['Clave de API', 'key', 'header, scheme, url'],
    web_login: ['Login web con formulario', 'password', 'login_url, username, username_field, password_field'],
    oauth_client: ['OAuth', 'client_id, client_secret, refresh_token', 'token_url, scopes, grant, inject, auth_url…'],
    token: ['Token simple', 'token', '—'],
    password: ['Usuario y contraseña', 'password', 'username'],
    ssh_key: ['Clave SSH sin servidor', 'private_key', '—'],
    certificate: ['Certificado', 'certificate, private_key', '—'],
    connection_string: ['Cadena de conexión', 'url', '—'],
    generic: ['Otro', 'los que quieras', 'los que quieras'],
  };
  const FREE_TYPES = ['token', 'password', 'ssh_key', 'certificate', 'connection_string', 'generic'];
  const VAULT_ACTION = {
    create: 'creada', update: 'política cambiada', set_value: 'valor rotado', rotate: 'valor rotado', rollback: 'versión anterior', delete: 'borrada', remove: 'borrada',
    reveal: 'valor visto', test: 'probada', grant: 'acceso concedido', grant_revoked: 'acceso retirado', request: 'acceso pedido', request_approve: 'petición concedida',
    request_reject: 'petición rechazada', use: 'entregada a un agente', internal_use: 'usada por Teamit', oauth_start: 'autorización iniciada', oauth_authorized: 'autorizada', oauth_denied: 'autorización denegada',
    oauth_error: 'error al autorizar', rewrap: 'clave maestra cambiada', backup: 'copia del almacén',
  };
  /** «clave=valor» por línea; un valor puede seguir en varias líneas (claves privadas). */
  const parseFields = (text) => {
    const out = {}; let cur = null;
    for (const line of String(text || '').split('\n')) {
      const m = /^([a-z][a-z0-9_]*)=(.*)$/.exec(line);
      if (m) { cur = m[1]; out[cur] = m[2]; } else if (cur) out[cur] += '\n' + line;
    }
    for (const k of Object.keys(out)) out[k] = out[k].replace(/\s+$/, '');
    return out;
  };
  const parseEnvMap = (text) => String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [env, rest] = l.split('='); const [field, as] = (rest || '').split(':');
    return { env: env.trim(), field: (field || '').trim(), ...(as ? { as: as.trim() === 'file' ? 'file' : 'env' } : {}) };
  });
  const dateOrNull = (v) => { if (!v) return null; const ms = Date.parse(v); if (isNaN(ms)) throw new Error('La fecha de caducidad no es válida'); return ms; };
  const actorText = (a) => String(a || '').replace(/^user:/, '').replace(/^agent:/, 'agente ');

  /** Ventana para crear (x = null) o editar la política de una credencial. Devuelve true si se guardó. */
  function secretEditor(x, ctxData) {
    const { h, ui, api, state } = TM;
    const { connectors } = ctxData;
    const name = ui.input({ value: x ? x.name : '', placeholder: 'en minúsculas, sin espacios: p. ej. ssh-backup' });
    const desc = ui.input({ value: x ? x.description || '' : '', placeholder: 'Para qué sirve' });
    const type = ui.select(Object.entries(SECRET_TYPES).map(([k, v]) => [k, v[0]]), x ? x.type : 'ssh');
    if (x) type.disabled = true;
    let level = x ? x.level : 'read';
    const levelSeg = ui.chips([{ id: 'read', label: 'Lectura' }, { id: 'write', label: 'Escritura' }], level, (v) => { level = v; });
    let scope = x ? x.scope : 'project';
    const scopeSeg = ui.chips([{ id: 'project', label: 'Solo ' + (x && x.project_id ? TM.projectName(x.project_id) : (TM.project() || {}).name || 'este proyecto') }, { id: 'global', label: 'Todos los proyectos' }], scope, (v) => { scope = v; });
    const conn = ui.select([['', 'Cualquiera'], ...connectors.map((c) => [c.id, c.name])], x ? x.connector_id || '' : '');
    let agentIds = x ? [...x.agent_ids] : [];
    const agentChips = ui.chips(state.agents.filter((a) => !a.retired_at).map((a) => ({ id: a.id, label: a.name })), agentIds, (v) => { agentIds = v; }, { multi: true });
    const params = ui.textarea({ rows: 3, code: true, value: x ? Object.entries(x.params || {}).map(([k, v]) => k + '=' + v).join('\n') : '', placeholder: 'host=srv.ejemplo.com\nusername=deploy' });
    const fields = ui.textarea({ rows: 4, code: true, placeholder: 'token=…\npassword=…\nprivate_key= (y la clave en las líneas siguientes)' });
    fields.classList.add('adm-masked');
    const showFields = h('label', { class: 'check small' }, h('input', { type: 'checkbox', onchange: (e) => fields.classList.toggle('adm-masked', !e.target.checked) }), 'Ver lo que escribo');
    const envMap = ui.textarea({ rows: 2, code: true, placeholder: 'VARIABLE=campo o VARIABLE=campo:file' });
    const expires = ui.input({ type: 'date', value: x && x.expires_at ? new Date(x.expires_at).toISOString().slice(0, 10) : '' });
    const rotate = ui.input({ type: 'number', min: '1', step: '1', value: x && x.rotate_every_days ? x.rotate_every_days : '', placeholder: 'Sin aviso' });
    let enabled = x ? !!x.enabled : true;
    const hint = h('div', { class: 'muted small' });
    const envField = ui.field('Variables de entorno (avanzado)', envMap, 'Solo para tipos libres. Vacío = se generan solas a partir del nombre.');
    const paintType = () => {
      const t = SECRET_TYPES[type.value] || SECRET_TYPES.generic;
      hint.textContent = 'Campos secretos: ' + t[1] + '. Parámetros: ' + t[2] + '.';
      envField.hidden = !!x || !FREE_TYPES.includes(type.value);
    };
    type.addEventListener('change', paintType); paintType();

    const body = h('div', { class: 'form adm-secret-form' },
      h('div', { class: 'grid g2' }, ui.field('Nombre', name), ui.field('Tipo', type)),
      hint,
      ui.field('Descripción', desc),
      h('div', { class: 'grid g2' },
        ui.field('Nivel de acceso', levelSeg, 'Escritura: solo en trabajos con un plan aprobado.'),
        ui.field('Dónde vale', scopeSeg)),
      x ? null : ui.field('Valores secretos', h('div', { class: 'col', style: 'gap:6px' }, fields, showFields), 'Uno por línea: campo=valor. Lo que no es secreto (servidor, usuario, URL) va en los parámetros.'),
      ui.field('Parámetros no secretos', params, x ? 'Uno por línea: clave=valor. Para quitar uno, deja «clave=» vacío.' : 'Uno por línea: clave=valor. En SSH, known_hosts verifica la huella del servidor.'),
      x ? null : envField,
      ui.field('Solo para estos agentes', agentChips, 'Si no eliges ninguno, la recibe cualquiera que la necesite.'),
      h('div', { class: 'grid g3' },
        ui.field('Conector', conn, 'Solo se entrega con ese conector.'),
        ui.field('Caduca el', expires),
        ui.field('Avisar de rotar cada (días)', rotate)),
      x ? h('div', { class: 'row' }, ui.toggle(enabled, (v) => { enabled = v; }), h('span', null, 'Activa: los agentes pueden recibirla')) : null);

    return TM.modal({ title: x ? 'Política de ' + x.name : 'Nueva credencial', sub: x ? 'Los valores no se muestran aquí. Para cambiarlos, usa «Rotar valor».' : 'Se guarda cifrada. Los agentes la reciben como variables de entorno y nunca la ven escrita.', wide: true, enter: false, body,
      actions: [{ label: x ? 'Guardar' : 'Crear credencial', primary: true, run: async () => {
        const rot = rotate.value.trim() ? Number(rotate.value) : null;
        if (rot !== null && (!Number.isInteger(rot) || rot < 1)) throw new Error('Los días para rotar deben ser un número entero');
        const common = {
          name: name.value.trim(), description: desc.value.trim(), level, scope,
          project_id: scope === 'project' ? ((x && x.project_id) || state.project) : undefined,
          agent_ids: agentIds, params: parseFields(params.value), expires_at: dateOrNull(expires.value), rotate_every_days: rot,
        };
        if (!common.name) throw new Error('Falta el nombre');
        if (scope === 'project' && !common.project_id) throw new Error('No hay proyecto: elige «Todos los proyectos»');
        if (x) {
          await api('vault/secrets/' + x.id, { method: 'PATCH', body: { ...common, connector_id: conn.value || null, enabled } });
        } else {
          const f = parseFields(fields.value);
          if (!Object.keys(f).length) throw new Error('Escribe al menos un valor secreto (campo=valor)');
          await api('vault/secrets', { method: 'POST', body: { ...common, type: type.value, connector_id: conn.value || undefined, fields: f, ...(envMap.value.trim() && FREE_TYPES.includes(type.value) ? { env_map: parseEnvMap(envMap.value) } : {}) } });
        }
        return true;
      } }] });
  }

  TM.view('credenciales', {
    title: 'Credenciales', icon: 'key', group: 'Administración', order: 42, admin: true,
    async render(root, _param, ctx) {
      const { h, ui, api } = TM;
      let st;
      try { st = await api('vault/status'); } catch (e) {
        root.replaceChildren(ui.head('Credenciales'), ui.card({ body: ui.empty('El almacén de credenciales no está activo', e.message, { icon: 'lock' }) }));
        return;
      }
      const p = TM.project();
      const [secrets, requests, grants, audit, connectors] = await Promise.all([
        api('vault/secrets'), api('vault/requests?status=pending'), api('vault/grants').catch(() => []), api('vault/audit?limit=60').catch(() => []),
        p ? api('connectors?project_id=' + encodeURIComponent(p.id)).catch(() => []) : api('connectors').catch(() => []),
      ]);
      const connName = (id) => (connectors.find((c) => c.id === id) || {}).name || id;
      const agentName = (id) => (TM.agent(id) || {}).name || id;
      const reload = () => TM.refresh();

      /* acciones */
      async function test(x) {
        const r = await api('vault/secrets/' + x.id + '/test', { method: 'POST' });
        const lines = [r.status ? 'Respuesta HTTP ' + r.status : '', r.type ? 'Tipo de clave: ' + r.type : '', r.fingerprint ? 'Huella: ' + r.fingerprint : '', r.expires_in ? 'Token válido ' + r.expires_in + ' s' : '', r.scope ? 'Ámbito: ' + r.scope : '', r.error || '', r.note || ''].filter(Boolean);
        await TM.modal({ title: r.ok === true ? 'Funciona' : r.ok === false ? 'No funciona' : 'Sin prueba automática', sub: x.name, cancel: false,
          body: h('div', { class: 'col' },
            ui.notice(r.ok === true ? 'La credencial responde bien.' : r.ok === false ? 'La prueba ha fallado.' : 'Este tipo no se puede comprobar solo.', r.ok === true ? 'ok' : r.ok === false ? 'bad' : '', { icon: r.ok === true ? 'check' : r.ok === false ? 'x' : 'spark' }),
            lines.length ? h('div', { class: 'selectable mono adm-pre' }, lines.join('\n')) : null,
            r.warning ? ui.notice(r.warning, 'warn') : null) });
        reload();
      }
      async function authorize(x) {
        const r = await api('vault/secrets/' + x.id + '/oauth/start', { method: 'POST' });
        TM.inv('open_url', { url: r.url });
        TM.toast('Se ha abierto la página del proveedor. Concede el acceso allí; esta pantalla se actualiza sola.', { ms: 9000 });
      }
      async function rotate(x) {
        const fields = ui.textarea({ rows: 5, code: true, placeholder: 'campo=valor (solo los que cambian)' });
        fields.classList.add('adm-masked');
        const reason = ui.input({ placeholder: 'Por ejemplo: rotación trimestral' });
        const ok = await TM.modal({ title: 'Rotar ' + x.name, sub: 'Versión ' + x.version + ' → ' + (x.version + 1) + '. No se muestran los valores actuales; se guardan las últimas 5 versiones.', enter: false,
          body: h('div', { class: 'form' },
            ui.field('Valores nuevos', h('div', { class: 'col', style: 'gap:6px' }, fields, h('label', { class: 'check small' }, h('input', { type: 'checkbox', onchange: (e) => fields.classList.toggle('adm-masked', !e.target.checked) }), 'Ver lo que escribo')), 'Uno por línea: campo=valor.'),
            ui.field('Motivo', reason, 'Queda en el registro.')),
          actions: [{ label: 'Rotar', primary: true, run: async () => {
            const f = parseFields(fields.value);
            if (!Object.keys(f).length) throw new Error('Escribe al menos un valor (campo=valor)');
            await api('vault/secrets/' + x.id + '/value', { method: 'PUT', body: { fields: f, reason: reason.value.trim() } });
            return true;
          } }] });
        if (ok) { TM.toast(x.name + ': valor rotado', { kind: 'ok' }); reload(); }
      }
      async function edit(x) { if (await secretEditor(x, { connectors })) { TM.toast('Política guardada', { kind: 'ok' }); reload(); } }
      async function reveal(x) {
        const reason = await TM.ask('Motivo', { title: 'Ver el valor de ' + x.name, sub: 'Queda en el registro con tu nombre y el motivo.', placeholder: 'Por qué necesitas verlo', ok: 'Ver el valor' });
        if (!reason) return;
        const r = await api('vault/secrets/' + x.id + '/reveal', { method: 'POST', body: { reason } });
        await TM.modal({ title: x.name, sub: 'Cierra esta ventana en cuanto termines.', cancel: false, wide: true,
          body: h('div', { class: 'col adm-reveal' }, Object.entries(r.fields || {}).map(([k, v]) => h('div', { class: 'adm-reveal-row' },
            h('div', { class: 'row' }, h('b', { class: 'grow mono' }, k), ui.btn('Copiar', { small: true, ghost: true, icon: 'copy', onclick: async () => { try { await navigator.clipboard.writeText(String(v)); TM.toast('Copiado', { kind: 'ok' }); } catch { TM.toast('No se ha podido copiar', { kind: 'bad' }); } } })),
            h('pre', { class: 'selectable adm-pre' }, String(v))))),
          actions: [{ label: 'Cerrar', primary: true, run: () => true }] });
        reload();
      }
      async function del(x) {
        if (!(await TM.confirm('Se borran la credencial y todas sus versiones. Los agentes dejarán de recibirla. No se puede deshacer.', { title: '¿Borrar ' + x.name + '?', ok: 'Borrar', danger: true }))) return;
        await api('vault/secrets/' + x.id, { method: 'DELETE' });
        TM.toast('Credencial borrada', { kind: 'ok' }); reload();
      }
      async function approve(r) {
        const hours = ui.input({ type: 'number', min: '1', max: '168', step: '1', value: '24' });
        const pick = r.secret_id ? null : ui.select([['', 'Elige una credencial…'], ...secrets.map((s) => [s.id, s.name])], '');
        const ok = await TM.modal({ title: 'Conceder acceso', sub: agentName(r.agent_id) + ' · ' + (r.secret_name || r.wanted), enter: false,
          body: h('div', { class: 'form' },
            pick ? ui.notice('La petición no apunta a una credencial que exista. Elige cuál concederle.', 'warn') : null,
            pick ? ui.field('Credencial', pick) : null,
            ui.field('Durante cuántas horas', hours, 'Entre 1 y 168 (una semana). Después caduca sola.')),
          actions: [{ label: 'Conceder', primary: true, run: async () => {
            const n = Number(hours.value);
            if (!Number.isFinite(n) || n < 1 || n > 168) throw new Error('Las horas van de 1 a 168');
            const body = { hours: n };
            if (pick) { if (!pick.value) throw new Error('Elige la credencial'); body.secret_id = pick.value; }
            await api('vault/requests/' + r.id + '/approve', { method: 'POST', body });
            return true;
          } }] });
        if (ok) { TM.toast('Acceso concedido', { kind: 'ok' }); reload(); }
      }
      async function reject(r) {
        const note = await TM.ask('Motivo (opcional)', { title: 'Rechazar la petición', sub: agentName(r.agent_id) + ' · ' + (r.secret_name || r.wanted), required: false, ok: 'Rechazar' });
        if (note === null) return;
        await api('vault/requests/' + r.id + '/reject', { method: 'POST', body: { note } });
        TM.toast('Petición rechazada', { kind: 'ok' }); reload();
      }
      async function revoke(g) {
        if (!(await TM.confirm('El agente dejará de recibir ' + g.secret_name + ' en cuanto termine lo que esté haciendo.', { title: '¿Retirar el acceso?', ok: 'Retirar', danger: true }))) return;
        await api('vault/grants/' + g.id, { method: 'DELETE' });
        TM.toast('Acceso retirado', { kind: 'ok' }); reload();
      }

      /* estado */
      const problems = (st.expired || []).length + (st.expiring || []).length + (st.stale || []).length;
      const statusRow = h('div', { class: 'grid g4' },
        ui.stat('Credenciales', String(st.secrets ?? secrets.length)),
        ui.stat('Peticiones', String(st.pending_requests || 0), st.pending_requests ? 'Esperan tu decisión' : 'Ninguna pendiente', { color: st.pending_requests ? 'var(--warn)' : null }),
        ui.stat('Con avisos', String(problems), problems ? 'Caducadas, por caducar o sin rotar' : 'Todo en orden', { color: (st.expired || []).length ? 'var(--bad)' : problems ? 'var(--warn)' : null }),
        ui.stat('Clave maestra', h('span', { class: 'adm-stat-s' }, st.source || '—'), 'Id ' + (st.kid || '—') + ' · ver valores ' + (st.reveal_enabled ? 'activado' : 'desactivado')));
      const notices = h('div', { class: 'col' },
        (st.warnings || []).map((w) => ui.notice(w, 'warn', { icon: 'shield' })),
        (st.expired || []).length ? ui.notice('Caducadas: ' + st.expired.join(', ') + '. Los agentes ya no las reciben.', 'bad', { icon: 'clock' }) : null,
        (st.expiring || []).length ? ui.notice('Caducan pronto: ' + st.expiring.join(', ') + '.', 'warn', { icon: 'clock' }) : null,
        (st.stale || []).length ? ui.notice('Toca rotarlas: ' + st.stale.join(', ') + '.', 'warn', { icon: 'refresh' }) : null);

      /* peticiones y concesiones */
      const reqBox = requests.length ? h('div', { class: 'col' }, ui.section('Peticiones de los agentes', ui.badge(String(requests.length), 'warn')),
        requests.map((r) => h('div', { class: 'card adm-req' },
          h('div', { class: 'row' }, ui.avatar(r.agent_id), h('div', { class: 'grow' },
            h('div', null, h('b', null, agentName(r.agent_id)), ' pide acceso a ', h('b', { class: 'mono' }, r.secret_name || r.wanted), r.project_id ? ' en ' + TM.projectName(r.project_id) : ''),
            r.reason ? h('div', { class: 'muted selectable' }, r.reason) : null,
            h('div', { class: 'muted small' }, TM.ago(r.created_at) + (r.secret_id ? '' : ' · no existe ninguna credencial con ese nombre'))),
          h('div', { class: 'row' }, ui.btn('Rechazar', { small: true, ghost: true, onclick: () => reject(r) }), ui.btn('Conceder', { small: true, primary: true, icon: 'check', onclick: () => approve(r) })))))) : null;
      const grantBox = grants.length ? ui.card({ title: 'Accesos temporales en vigor', icon: 'clock', body: h('div', { class: 'list' }, grants.map((g) => h('div', { class: 'li' },
        g.agent_id ? ui.avatar(g.agent_id, 'sm') : TM.icon('users', 16),
        h('div', { class: 'grow' }, h('b', { class: 'mono' }, g.secret_name), h('span', { class: 'muted' }, ' · ' + (g.agent_id ? agentName(g.agent_id) : 'cualquier agente') + (g.project_id ? ' · ' + TM.projectName(g.project_id) : ''))),
        h('span', { class: 'muted small' }, 'hasta ' + TM.datetime(g.expires_at)),
        ui.btn('Retirar', { small: true, ghost: true, onclick: () => revoke(g) })))) }) : null;

      /* lista */
      const q = ui.input({ placeholder: 'Buscar credencial…', oninput: () => paintList() });
      let filter = 'all';
      const filters = ui.chips([{ id: 'all', label: 'Todas' }, { id: 'project', label: 'Este proyecto' }, { id: 'global', label: 'Globales' }, { id: 'warn', label: 'Con avisos' }], 'all', (v) => { filter = v; paintList(); });
      const list = h('div', { class: 'col adm-secrets' });
      function secretRow(x) {
        const t = SECRET_TYPES[x.type] || [x.type];
        const flags = [x.expired && ui.badge('Caducada', 'bad'), x.expiring_soon && ui.badge('Caduca pronto', 'warn'), x.stale && ui.badge('Sin rotar', 'warn'), !x.enabled && ui.badge('Desactivada'),
          x.authorization && ui.badge(x.authorization === 'authorized' ? 'OAuth autorizado' : 'OAuth sin autorizar', x.authorization === 'authorized' ? 'ok' : 'warn')].filter(Boolean);
        const paramText = Object.entries(x.params || {}).filter(([k]) => k !== 'known_hosts').map(([k, v]) => k + '=' + String(v).slice(0, 60)).join(' · ') + (x.params && x.params.known_hosts ? ' · known_hosts' : '');
        const meta = [
          'Variables: ' + ((x.env || []).map((m) => m.env + (m.as === 'file' ? ' (fichero)' : m.kind === 'calculada' ? ' (calculada)' : '')).join(', ') || '—'),
          'versión ' + x.version,
          'usada ' + (x.use_count || 0) + (x.use_count === 1 ? ' vez' : ' veces') + (x.last_used_at ? ', la última ' + TM.ago(x.last_used_at) : ''),
          x.expires_at ? (x.expires_at < Date.now() ? 'caducó ' : 'caduca ') + TM.date(x.expires_at) : '',
          x.rotate_every_days ? 'rotar cada ' + x.rotate_every_days + ' días' : '',
        ].filter(Boolean).join(' · ');
        return h('div', { class: 'card adm-secret' + (x.enabled ? '' : ' off') },
          h('div', { class: 'row' }, h('div', { class: 'adm-key' }, TM.icon(x.type === 'ssh' || x.type === 'ssh_key' ? 'vm' : x.type === 'oauth_client' ? 'link' : 'key', 16)),
            h('div', { class: 'grow' },
              h('div', { class: 'row wrap', style: 'gap:8px' }, h('b', { class: 'mono selectable' }, x.name), ui.badge(t[0]), ui.badge(x.level === 'write' ? 'Escritura' : 'Lectura', x.level === 'write' ? 'ac' : ''),
                ui.badge(x.scope === 'global' ? 'Todos los proyectos' : TM.projectName(x.project_id), 'blue'), flags),
              x.description ? h('div', { class: 'muted' }, x.description) : null),
            h('div', { class: 'row', style: 'gap:6px' },
              ui.btn('Probar', { small: true, onclick: () => test(x) }),
              x.authorization ? ui.btn(x.authorization === 'authorized' ? 'Volver a autorizar' : 'Autorizar', { small: true, primary: x.authorization !== 'authorized', onclick: () => authorize(x) }) : null,
              ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, [
                { label: 'Rotar valor', icon: 'refresh', run: () => rotate(x).catch((er) => TM.toast(er.message, { kind: 'bad' })) },
                { label: 'Política', icon: 'edit', run: () => edit(x).catch((er) => TM.toast(er.message, { kind: 'bad' })) },
                st.reveal_enabled ? { label: 'Ver el valor', icon: 'eye', run: () => reveal(x).catch((er) => TM.toast(er.message, { kind: 'bad' })) } : null,
                '-',
                { label: 'Borrar', icon: 'trash', danger: true, run: () => del(x).catch((er) => TM.toast(er.message, { kind: 'bad' })) },
              ].filter(Boolean)) }))),
          h('div', { class: 'adm-secret-meta muted small selectable' },
            x.connector_id ? h('div', null, 'Conector: ' + connName(x.connector_id)) : null,
            (x.agent_ids || []).length ? h('div', null, 'Solo para: ' + x.agent_ids.map(agentName).join(', ')) : null,
            paramText ? h('div', null, 'Parámetros: ' + paramText) : null,
            h('div', null, meta)));
      }
      function paintList() {
        const s = q.value.trim().toLowerCase();
        const shown = secrets.filter((x) => (!s || (x.name + ' ' + (x.description || '') + ' ' + x.type).toLowerCase().includes(s))
          && (filter === 'all' || (filter === 'global' && x.scope === 'global') || (filter === 'project' && x.scope !== 'global' && p && x.project_id === p.id)
            || (filter === 'warn' && (x.expired || x.expiring_soon || x.stale || !x.enabled || x.authorization === 'pending'))));
        list.replaceChildren(...(shown.length ? shown.map(secretRow) : [ui.card({ body: ui.empty(secrets.length ? 'Ninguna coincide' : 'Todavía no hay credenciales', secrets.length ? 'Prueba con otra búsqueda o filtro.' : 'Guarda aquí las contraseñas, claves y tokens que necesita el equipo.', { icon: 'key' }) })]));
      }
      paintList();

      /* registro */
      const auditBody = h('div', { class: 'adm-audit' });
      let auditOpen = false;
      const auditToggle = ui.btn('Ver', { small: true, ghost: true, icon: 'down', onclick: () => {
        auditOpen = !auditOpen; auditToggle.lastChild.textContent = auditOpen ? 'Ocultar' : 'Ver';
        auditBody.replaceChildren(auditOpen ? (audit.length ? ui.table([
          { label: 'Cuándo', width: '150px', render: (e) => h('span', { class: 'muted' }, TM.datetime(e.at)) },
          { label: 'Quién', width: '160px', render: (e) => actorText(e.actor) },
          { label: 'Qué', render: (e) => VAULT_ACTION[e.action] || e.action },
          { label: 'Credencial', render: (e) => h('span', { class: 'mono' }, e.secret_name || '—') },
        ], audit) : h('div', { class: 'muted' }, 'Sin movimientos todavía.')) : '');
      } });

      root.replaceChildren(
        ui.head('Credenciales', 'Almacén cifrado. Los agentes las reciben como variables de entorno según proyecto, conector, agente y nivel; nunca las ven escritas y se tapan en todo lo que escriben.',
          ui.btn('Nueva credencial', { primary: true, icon: 'plus', onclick: async () => { if (await secretEditor(null, { connectors })) { TM.toast('Credencial guardada', { kind: 'ok' }); reload(); } } })),
        h('div', { class: 'adm' },
          statusRow, notices, reqBox, grantBox,
          ui.section('Guardadas', null),
          h('div', { class: 'row wrap adm-filter' }, h('div', { style: 'width:260px' }, q), filters),
          list,
          ui.card({ title: 'Registro de accesos', icon: 'activity', sub: 'Quién ha creado, usado, probado o visto cada credencial.', right: auditToggle, body: auditBody })),
      );
      ctx.onChange(() => { if (!document.querySelector('.modal-wrap') && !root.querySelector('input:focus')) TM.refresh(); });
    },
  });

  /* ================================================================ entorno */
  const MODEL_CHOICES = [
    ['auto', 'Automático: el más ligero que resuelve bien cada tarea'],
    ['haiku', 'Haiku: el más rápido y el que menos consume'],
    ['sonnet', 'Sonnet: equilibrado, para el día a día'],
    ['opus', 'Opus: máxima calidad, consume más'],
    ['other', 'Otro modelo (escribe su identificador)'],
  ];
  /** Cuándo se renueva una ventana del plan: «hoy, 16:10», «mañana, 09:00», «domingo, 19:00». */
  function renewText(ts) {
    const d = new Date(ts), now = new Date();
    const hm = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
    if (days <= 0) return 'hoy, ' + hm;
    if (days === 1) return 'mañana, ' + hm;
    if (days < 7) return d.toLocaleDateString('es-ES', { weekday: 'long' }) + ', ' + hm;
    return d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) + ', ' + hm;
  }
  const cap = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
  /** Uso del plan de Claude (suscripción): una barra por ventana, con cuándo se renueva. */
  function planUsage(b) {
    const { h, ui } = TM;
    const box = h('div', { class: 'col adm-plan' });
    if (b.hold) box.append(ui.notice(cap(b.hold.message) + '. Hasta entonces el equipo espera.', 'warn', { icon: 'clock' }));
    const u = b.usage;
    if (!u || !u.windows || !u.windows.length) { box.append(h('div', { class: 'muted small' }, 'El uso del plan se sabrá en cuanto un agente haga su primera llamada.')); return box; }
    for (const w of u.windows) {
      const pct = w.utilization == null ? null : Math.round(w.utilization * 100);
      box.append(h('div', { class: 'adm-plan-w' },
        h('div', { class: 'row' }, h('span', { class: 'grow' }, cap(w.name)), h('b', null, pct == null ? (w.status === 'rejected' ? 'Agotada' : 'Disponible') : pct + ' % usado')),
        pct == null ? null : ui.bar(pct / 100, pct > 90 ? 'var(--bad)' : pct > 70 ? 'var(--warn)' : 'var(--ok)'),
        w.resets_at ? h('div', { class: 'muted small' }, 'Se renueva ' + renewText(w.resets_at)) : null));
    }
    box.append(h('div', { class: 'muted small' }, 'Según Claude Code, ' + TM.datetime(u.at) + (u.overage ? ' · usando uso adicional' : '') + '.'));
    return box;
  }

  /** Espera a que Teamit se reinicie: primero tiene que caer el servidor antiguo y luego volver. */
  async function waitRestart() {
    const { h } = TM;
    const msg = h('p', null, 'Reiniciando Teamit para aplicar los cambios…');
    const overlay = h('div', { class: 'adm-restart' }, h('div', { class: 'adm-restart-box' }, h('span', { class: 'spinner' }), h('b', null, 'Un momento'), msg));
    document.body.append(overlay);
    const up = async () => { try { await TM.api('health'); return true; } catch { return false; } };
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 24 && await up(); i++) await pause(500);
    for (let i = 0; i < 120; i++) { if (await up()) { location.reload(); return; } await pause(1000); }
    msg.textContent = 'Teamit no ha vuelto a arrancar. Ábrelo de nuevo desde su icono y, si sigue sin funcionar, mira el registro (icono junto al reloj → Ver el registro).';
    overlay.querySelector('.spinner').remove();
    overlay.querySelector('.adm-restart-box').append(TM.ui.btn('Cerrar', { onclick: () => overlay.remove() }));
  }

  // La comprobación de Claude Code se recuerda mientras la aplicación esté abierta.
  let lastCheck = null;
  let loadedVersion = null;

  /** Voz con ElevenLabs: clave (cifrada en el vault, nunca se enseña), voz, límites e interruptores. */
  async function voiceCard() {
    const { h, ui, api } = TM;
    let v;
    try { v = await api('voice'); } catch (e) { return ui.card({ title: 'Voz', icon: 'mic', body: ui.notice('No se puede leer la configuración de voz: ' + e.message, 'bad') }); }
    const box = h('div', { class: 'col' });
    const status = h('div');
    const paintStatus = () => status.replaceChildren(!v.configured
      ? ui.notice('Sin clave de ElevenLabs: se usa el dictado de Windows (micrófono predeterminado de Windows) y no se leen respuestas con ElevenLabs.', 'warn', { icon: 'key' })
      : ui.notice(h('div', null, h('b', null, 'ElevenLabs configurado. '), (v.key_source === 'env' ? 'La clave viene de la variable TEAMIT_ELEVENLABS_KEY. ' : 'La clave está cifrada en el vault (uso interno: nunca llega a un agente). '),
        v.stt_on ? 'Transcribe lo que dices. ' : 'La transcripción está apagada. ', v.tts_on ? 'Lee en voz alta las respuestas de hasta ' + v.max_chars + ' caracteres.' : 'No lee respuestas en voz alta.'), v.stt_on || v.tts_on ? 'ok' : 'warn', { icon: v.stt_on ? 'check' : 'mic' }));
    paintStatus();

    // Clave
    const keyIn = ui.input({ type: 'password', placeholder: v.key_source === 'vault' ? 'Guardada (oculta). Escribe otra para cambiarla' : 'Pega aquí la clave (ElevenLabs > Developers > API Keys)', autocomplete: 'off' });
    keyIn.disabled = !v.can_store_key;
    const saveKey = ui.btn('Guardar clave', { small: true, primary: true, icon: 'key', disabled: !v.can_store_key, onclick: async () => {
      const key = keyIn.value.trim();
      if (!key) throw new Error('Pega la clave primero');
      v = await api('voice', { method: 'PUT', body: { key } });
      keyIn.value = ''; keyIn.placeholder = 'Guardada (oculta). Escribe otra para cambiarla';
      TM.toast('Clave de ElevenLabs guardada', { kind: 'ok' });
      paintStatus(); loadVoices(true);
    } });
    const dropKey = ui.btn('Quitar clave', { small: true, ghost: true, icon: 'trash', disabled: v.key_source !== 'vault', onclick: async () => {
      if (!(await TM.confirm('Se borra la clave del vault y Teamit vuelve al dictado de Windows.', { title: '¿Quitar la clave de ElevenLabs?', ok: 'Quitar', danger: true }))) return;
      v = await api('voice', { method: 'PUT', body: { key: null } });
      TM.toast('Clave quitada', { kind: 'ok' }); TM.refresh();
    } });
    keyIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveKey.click(); } });

    // Interruptores y límites
    let enabled = !!v.enabled, stt = !!v.stt, tts = !!v.tts;
    const row = (title, sub, ctl) => h('div', { class: 'row' }, h('div', { class: 'grow' }, h('div', { style: 'font-weight:600' }, title), h('div', { class: 'muted small' }, sub)), ctl);
    const maxIn = ui.input({ type: 'number', min: '20', max: String(v.hard_max_chars || 400), step: '10', value: v.max_chars });

    // Voz
    const voiceSel = ui.select([['', v.voice_id ? (v.voice_name || v.voice_id) : 'Elige una voz…']], v.voice_id || '');
    let voices = [];
    const voiceNote = h('span', { class: 'muted small' });
    let preview = null;
    const playUrl = (u) => {
      if (!u) throw new Error('Esa voz no tiene muestra');
      if (preview) preview.pause();
      preview = new Audio(u); preview.play().catch(() => TM.toast('No se ha podido reproducir la muestra', { kind: 'bad' }));
    };
    const listen = ui.btn('Escuchar', { small: true, icon: 'play', onclick: async () => {
      const it = voices.find((x) => x.voice_id === voiceSel.value);
      playUrl(it && it.preview_url);
    } });
    // Solo voces de España (por defecto): las demás están a un clic.
    let onlySpain = localStorage.getItem('teamit.voz.soloEspana') !== '0';
    let customId = null; // un ID pegado a mano que no está en la lista
    const label = (x) => x.name + (x.labels && (x.labels.accent || x.labels.language) ? ' · ' + (x.labels.accent || x.labels.language) : '') + (x.category && x.category !== 'premade' ? ' (' + x.category + ')' : '');
    const spainSw = ui.btn('Ver todas', { small: true, ghost: true, onclick: () => { onlySpain = !onlySpain; localStorage.setItem('teamit.voz.soloEspana', onlySpain ? '1' : '0'); paintVoices(); } });
    function paintVoices() {
      const shown = onlySpain ? voices.filter((x) => x.spain || x.voice_id === v.voice_id) : voices;
      const opts = shown.map((x) => h('option', { value: x.voice_id }, label(x)));
      if (customId && !voices.some((x) => x.voice_id === customId)) opts.unshift(h('option', { value: customId }, 'ID ' + customId));
      else if (v.voice_id && !voices.some((x) => x.voice_id === v.voice_id)) opts.unshift(h('option', { value: v.voice_id }, v.voice_name || ('ID ' + v.voice_id)));
      voiceSel.replaceChildren(h('option', { value: '' }, 'Elige una voz…'), ...opts);
      voiceSel.value = customId || v.voice_id || '';
      const spain = voices.filter((x) => x.spain).length;
      voiceNote.textContent = !voices.length ? 'Tu cuenta no tiene voces: busca una de España en la biblioteca o pega su ID.'
        : onlySpain ? (spain ? spain + ' voces de España en tu cuenta.' : 'En tu cuenta no hay voces de España: búscalas abajo en la biblioteca o pega su ID.')
          : voices.length + ' voces de tu cuenta de ElevenLabs.';
      spainSw.textContent = onlySpain ? 'Ver todas' : 'Solo España';
    }
    async function loadVoices(fresh) {
      if (!v.configured) { voiceNote.textContent = 'Guarda la clave para ver las voces.'; return; }
      voiceNote.textContent = 'Cargando voces…';
      try {
        const r = await api('voice/voices' + (fresh ? '?fresh=1' : ''));
        voices = r.voices || [];
        paintVoices();
      } catch (e) { voiceNote.textContent = e.message; }
    }

    // Biblioteca de ElevenLabs: voces de España para añadir a la cuenta con un clic.
    const libBox = h('div', { class: 'col', style: 'gap:6px' });
    const libQ = ui.input({ placeholder: 'Buscar (opcional): mujer, narradora, cálida…' });
    const libFail = (e) => libBox.replaceChildren(h('div', { class: 'muted small' }, e.message));
    async function loadLibrary() {
      libBox.replaceChildren(h('div', { class: 'muted small' }, 'Buscando voces de España…'));
      const q = libQ.value.trim();
      const r = await api('voice/library' + (q ? '?q=' + encodeURIComponent(q) : ''));
      const list = r.voices || [];
      if (!list.length) { libBox.replaceChildren(h('div', { class: 'muted small' }, 'No hay voces de España con esa búsqueda.')); return; }
      libBox.replaceChildren(...list.map((x) => h('div', { class: 'row', style: 'gap:8px;padding:6px 0;border-top:1px solid var(--line)' },
        h('div', { class: 'grow', style: 'min-width:0' },
          h('div', { style: 'font-weight:600' }, x.name),
          h('div', { class: 'muted small' }, [x.accent, x.gender, x.age, x.descriptive, x.use_case].filter(Boolean).join(' · '))),
        ui.btn('Escuchar', { small: true, ghost: true, icon: 'play', onclick: () => playUrl(x.preview_url) }),
        ui.btn(x.added ? 'Usar' : 'Añadir y usar', { small: true, onclick: async () => {
          const a = await api('voice/library/add', { method: 'POST', body: { voice_id: x.voice_id, public_owner_id: x.public_owner_id, name: x.name, added: x.added } });
          await loadVoices(true);
          customId = null; v.voice_id = a.voice_id; v.voice_name = a.name; paintVoices();
          TM.toast('«' + x.name + '» lista. Pulsa «Guardar voz».', { kind: 'ok' });
        } }))));
    }
    const libDetails = h('details', null,
      h('summary', { style: 'cursor:pointer;font-weight:600' }, 'Voces de España en la biblioteca de ElevenLabs'),
      h('div', { class: 'row wrap', style: 'gap:8px;margin:8px 0' }, h('div', { class: 'grow', style: 'min-width:220px' }, libQ), ui.btn('Buscar', { small: true, onclick: () => loadLibrary().catch(libFail) })),
      libBox);
    libDetails.addEventListener('toggle', () => { if (libDetails.open && !libBox.childNodes.length) loadLibrary().catch(libFail); });
    libQ.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadLibrary().catch(libFail); } });

    // O el ID de una voz, pegado a mano (en ElevenLabs, en la ficha de la voz).
    const idIn = ui.input({ placeholder: 'Pega aquí el ID de la voz' });
    const useId = ui.btn('Usar este ID', { small: true, onclick: () => {
      const id = idIn.value.trim();
      if (!/^[A-Za-z0-9]{8,64}$/.test(id)) throw new Error('Ese ID no parece de ElevenLabs (letras y números, sin espacios)');
      customId = id; paintVoices();
      TM.toast('Pulsa «Guardar voz»: se comprueba que tu cuenta puede usarla.', { kind: 'ok' });
    } });

    const save = ui.btn('Guardar voz', { primary: true, onclick: async () => {
      const n = Number(maxIn.value);
      if (!Number.isInteger(n) || n < 20 || n > (v.hard_max_chars || 400)) throw new Error('El máximo de caracteres debe estar entre 20 y ' + (v.hard_max_chars || 400));
      const it = voices.find((x) => x.voice_id === voiceSel.value);
      const body = { enabled, stt, tts, max_chars: n };
      if (voiceSel.value) { body.voice_id = voiceSel.value; body.voice_name = it ? it.name : (voiceSel.value === v.voice_id ? v.voice_name : null); } else if (voices.length) body.voice_id = null;
      if (tts && !body.voice_id && !v.voice_id) throw new Error('Elige la voz con la que se leen las respuestas');
      v = await api('voice', { method: 'PUT', body });
      customId = null; idIn.value = ''; paintVoices();
      paintStatus();
      TM.toast('Ajustes de voz guardados', { kind: 'ok' });
    } });
    const tryVoice = ui.btn('Probar la voz', { small: true, icon: 'play', onclick: async () => {
      if (!v.tts_on) throw new Error('Guarda primero con «Leer respuestas cortas» encendido y una voz elegida');
      const r = await api('voice/speak', { method: 'POST', body: { text: 'Hola, soy el IT Manager de Teamit. Así sonarán las respuestas cortas.' } });
      if (preview) preview.pause();
      preview = new Audio('data:' + r.mime + ';base64,' + r.audio); await preview.play();
    } });

    box.append(
      status,
      ui.field('Clave de ElevenLabs', h('div', { class: 'row wrap', style: 'gap:8px' }, h('div', { class: 'grow', style: 'min-width:220px' }, keyIn), saveKey, dropKey),
        v.can_store_key ? 'Se guarda cifrada en el vault. Nadie puede volver a verla, ni los agentes. Necesita permiso para Speech to Text, Text to Speech y Voices.' : 'El vault no está activo: la clave solo se puede dar con la variable TEAMIT_ELEVENLABS_KEY.'),
      row('Usar ElevenLabs', 'Interruptor general de la voz con ElevenLabs.', ui.toggle(enabled, (x) => { enabled = x; })),
      row('Transcribir lo que dices', 'Graba con el micrófono que elige cada persona (en Voz y micrófono) y lo pasa a texto. Hasta 60 s.', ui.toggle(stt, (x) => { stt = x; })),
      row('Leer respuestas cortas', 'Solo las respuestas muy cortas del IT Manager a lo que se pregunta hablando, en la barra flotante y en Conversación.', ui.toggle(tts, (x) => { tts = x; })),
      ui.field('Voz', h('div', { class: 'col', style: 'gap:8px' },
        h('div', { class: 'row wrap', style: 'gap:8px' }, h('div', { class: 'grow', style: 'min-width:220px' }, voiceSel), listen, spainSw, ui.btn('Recargar', { small: true, ghost: true, icon: 'refresh', onclick: () => loadVoices(true) })),
        voiceNote,
        h('div', { class: 'row wrap', style: 'gap:8px' }, h('div', { class: 'grow', style: 'min-width:220px' }, idIn), useId),
        libDetails)),
      ui.field('Máximo de caracteres para leer en voz alta', maxIn, 'Las respuestas más largas no se leen nunca. Entre 20 y ' + (v.hard_max_chars || 400) + ' (por defecto 160).'),
      h('div', { class: 'row wrap', style: 'gap:8px' }, save, tryVoice),
    );
    loadVoices(false);
    return ui.card({ title: 'Voz (ElevenLabs)', icon: 'mic', sub: 'Transcribir lo que se dice y leer en voz alta las respuestas muy cortas. Cada persona elige su micrófono en Voz y micrófono (menú de su usuario).', body: box });
  }

  TM.view('entorno', {
    title: 'Entorno', icon: 'gear', group: 'Administración', order: 44, admin: true,
    async render(root, _param, ctx) {
      const { h, ui, api } = TM;
      const [s, st] = await Promise.all([api('system').catch((e) => ({ error: e.message })), api('settings').catch(() => null)]);
      if (!loadedVersion && s.version) loadedVersion = s.version;
      const parts = [];

      /* esta instalación */
      if (!s.error) {
        const locked = s.locked || [];
        const lock = (k) => !s.can_save || locked.includes(k);
        const settings = s.settings || {};
        const b = s.billing || { mode: 'api', known: false };
        const c = s.claude;

        // Agentes: demostración o reales
        let runtime = settings.runtime === 'claude' ? 'claude' : 'mock';
        const choices = h('div', { class: 'adm-choices' }, [
          ['mock', 'Demostración', 'Respuestas de ejemplo para ver cómo funciona. No gasta nada.', 'play'],
          ['claude', 'Reales, con Claude Code', 'Razonan y trabajan de verdad con la sesión de Claude Code de este equipo.', 'spark'],
        ].map(([v, t, sub, ic]) => h('button', { class: 'adm-choice' + (runtime === v ? ' on' : ''), type: 'button', disabled: lock('runtime'),
          onclick: (e) => { runtime = v; choices.querySelectorAll('.adm-choice').forEach((x) => x.classList.toggle('on', x === e.currentTarget)); dirty(); } },
        h('span', { class: 'adm-choice-i' }, TM.icon(ic, 16)), h('span', null, h('b', null, t), h('span', { class: 'muted small' }, sub)))));
        const claudeLine = !c ? null : c.found
          ? h('div', { class: 'muted small' }, 'Claude Code está instalado en este equipo (versión ' + String(c.version).replace(/\s*\(Claude Code\)\s*$/, '') + ').')
          : ui.notice('No encuentro Claude Code en este equipo: instálalo, ábrelo una vez para iniciar sesión y vuelve aquí.', 'bad', { icon: 'x' });
        const checkNote = h('div');
        const paintCheck = () => {
          checkNote.replaceChildren(!lastCheck ? '' : lastCheck.ok
            ? ui.notice('Funciona: Claude Code ha respondido desde Teamit en ' + Math.max(1, Math.round(lastCheck.ms / 1000)) + ' s. Los agentes reales pueden trabajar en este equipo.', 'ok', { icon: 'check' })
            : ui.notice('No funciona: ' + lastCheck.error, 'bad', { icon: 'x' }));
        };
        paintCheck();
        const checkBtn = c && c.found ? ui.btn('Comprobar que funciona', { small: true, icon: 'check', title: 'Hace una llamada mínima real, como la de un agente', onclick: async () => {
          try { lastCheck = await api('system/check', { method: 'POST' }); } catch (e) { lastCheck = { ok: false, error: e.message }; }
          paintCheck();
        } }) : null;

        // Cómo se usa Claude: suscripción o pago por uso
        const billing = ui.select([['auto', 'Detectarlo solo (recomendado)'], ['subscription', 'Suscripción de Claude (Pro, Max, Team…)'], ['api', 'Pago por uso (clave de API)']], settings.billing || 'auto');
        billing.disabled = lock('billing');
        const subscription = () => (billing.value === 'auto' ? b.mode === 'subscription' : billing.value === 'subscription');
        const billingNote = h('div', { class: 'muted small' });
        const budget = ui.input({ type: 'number', min: '0', step: '1', placeholder: 'Sin límite', value: settings.budget_usd_month ?? '' });
        budget.disabled = lock('budget_usd_month');
        const budgetField = ui.field('Presupuesto mensual de todo el equipo (USD)', budget, 'Al agotarse, los agentes dejan de trabajar hasta el mes siguiente. Vacío = sin límite.');
        const loggedOut = b.auth && b.auth.logged_in === false;
        const paintBilling = () => {
          budgetField.hidden = subscription();
          billingNote.textContent = (subscription()
            ? 'Con suscripción no hay topes en dólares: cuenta el uso de tu plan, que vigila Claude Code. Si se agota, el equipo espera a que se renueve.'
            : 'Con pago por uso mandan los presupuestos en dólares: el del equipo, los de cada proyecto y los de cada agente.')
            + (billing.value === 'auto' ? (b.known ? ' Detectado por ' + b.source + '.' : ' Todavía no se sabe qué usa este equipo: se sabrá en la primera llamada a Claude Code.') : '');
        };
        billing.addEventListener('change', () => { paintBilling(); dirty(); });
        paintBilling();

        // Iniciar sesión en Claude Code desde aquí (abre una ventana con «claude auth login» en este equipo).
        const loginNote = h('div', { class: 'muted small' });
        const loginBox = loggedOut ? h('div', { class: 'col' },
          ui.notice('Claude Code no tiene la sesión iniciada en este equipo: hasta que entres, el IT Manager y los agentes no pueden trabajar.', 'bad', { icon: 'lock' }),
          h('div', { class: 'row wrap' },
            ui.btn('Iniciar sesión en Claude', { primary: true, icon: 'out', onclick: async () => {
              try {
                await api('system/claude-login', { method: 'POST' });
              } catch (e) { loginNote.textContent = 'Si no se abre, ejecuta «claude auth login» en una terminal de este equipo.'; throw e; }
              loginNote.textContent = 'Se ha abierto una ventana y tu navegador: entra con tu cuenta de Claude y, si te lo pide, pega el código en esa ventana.';
              for (let i = 0; i < 60; i++) { // hasta 5 minutos
                await new Promise((r) => setTimeout(r, 5000));
                if (!loginNote.isConnected) return;
                const now = await api('system?fresh=1').catch(() => null);
                if (now && now.billing && now.billing.auth && now.billing.auth.logged_in) { TM.toast('Sesión de Claude Code iniciada: los agentes ya pueden trabajar', { kind: 'ok' }); TM.refresh(); return; }
              }
              loginNote.textContent = 'No he visto la sesión iniciada. Si ya has entrado, pulsa «Ya he entrado: comprobar».';
            } }),
            ui.btn('Ya he entrado: comprobar', { onclick: async () => {
              const r = await api('system/check', { method: 'POST' }).catch((e) => ({ ok: false, error: e.message }));
              lastCheck = r;
              if (r.ok) { TM.toast('Claude Code ya tiene la sesión iniciada', { kind: 'ok' }); TM.refresh(); } else loginNote.textContent = 'Todavía no hay sesión. Termina de entrar en el navegador (y, si te lo pide, pega el código en la ventana).';
            } })),
          loginNote) : null;

        // Modelos
        const modelPicker = (key, label, help, autoText) => {
          const cur = settings[key] || 'auto';
          const known = ['auto', 'haiku', 'sonnet', 'opus'].includes(cur);
          const sel = ui.select(MODEL_CHOICES.map(([v, t]) => [v, v === 'auto' ? autoText : t]), known ? cur : 'other');
          const custom = ui.input({ placeholder: 'Por ejemplo: claude-sonnet-5-5', value: known ? '' : cur });
          sel.disabled = custom.disabled = lock(key);
          const paint = () => { custom.hidden = sel.value !== 'other'; };
          sel.addEventListener('change', () => { paint(); dirty(); }); custom.addEventListener('input', dirty); paint();
          return { box: ui.field(label, h('div', { class: 'col', style: 'gap:6px' }, sel, custom), help), value: () => (sel.value === 'other' ? custom.value.trim() || null : sel.value === 'auto' ? null : sel.value) };
        };
        const defModel = modelPicker('default_model', 'Modelo de los agentes', 'Lo usan los agentes que no tienen uno propio (se fija en Equipo, al editar un agente).', 'Automático (recomendado): el más ligero que resuelve bien cada tarea');
        const chatModel = modelPicker('chat_model', 'Modelo del chat', 'El que usa el IT Manager para contestarte en la conversación.', 'El mismo que el IT Manager');

        let autorun = !!settings.autorun;
        const autoToggle = ui.toggle(autorun, (v) => { autorun = v; dirty(); }, { disabled: lock('autorun') });
        budget.addEventListener('input', dirty);

        const save = ui.btn(s.supervised ? 'Guardar y reiniciar' : 'Guardar', { primary: true, disabled: true, onclick: async () => {
          const body = {};
          if (!lock('runtime')) body.runtime = runtime;
          if (!lock('budget_usd_month')) {
            const v = budget.value.trim() === '' ? null : Number(budget.value);
            if (v !== null && (!Number.isFinite(v) || v < 0)) throw new Error('El presupuesto debe ser un número mayor o igual que 0');
            body.budget_usd_month = v;
          }
          if (!lock('autorun')) body.autorun = autorun;
          if (!lock('billing')) body.billing = billing.value;
          if (!lock('default_model')) body.default_model = defModel.value();
          if (!lock('chat_model')) body.chat_model = chatModel.value();
          // Solo se avisa del gasto si hay gasto: con suscripción manda el uso del plan, no los dólares.
          const unknown = billing.value === 'auto' && !b.known;
          const warn = !subscription() && body.runtime === 'claude' && settings.runtime !== 'claude' && body.budget_usd_month == null;
          if (warn && !(await TM.confirm(unknown
            ? 'Todavía no se sabe si este equipo usa una suscripción de Claude o pago por uso (se sabrá en la primera llamada). Si es pago por uso, sin presupuesto mensual los agentes gastarán sin límite.'
            : 'Vas a activar los agentes reales con pago por uso y sin presupuesto mensual: trabajarán, y gastarán, sin límite.', { title: '¿Sin presupuesto?', ok: 'Continuar', danger: true }))) return;
          const r = await api('system/settings', { method: 'PUT', body });
          if (r.restarting) await waitRestart(); else { TM.toast(r.note || 'Guardado', { kind: 'ok' }); TM.refresh(); }
        } });
        function dirty() { save.disabled = !s.can_save; }

        const restart = s.supervised ? ui.btn('Reiniciar Teamit', { icon: 'refresh', onclick: async () => {
          if (!(await TM.confirm('Los trabajos en marcha se retoman al volver. Tarda unos segundos.', { title: '¿Reiniciar Teamit?', ok: 'Reiniciar' }))) return;
          await api('system/restart', { method: 'POST' });
          await waitRestart();
        } }) : null;

        parts.push(
          h('div', { class: 'adm-cols' },
            h('div', { class: 'col', style: 'gap:14px' },
              ui.card({ title: 'Agentes', icon: 'team', sub: 'Cómo trabaja el equipo en esta instalación.', body: h('div', { class: 'col' }, choices, claudeLine, checkBtn ? h('div', { class: 'row' }, checkBtn, h('span', { class: 'muted small' }, 'Hace una llamada mínima real, como la de un agente.')) : null, checkNote) }),
              ui.card({ title: 'Cómo usas Claude', icon: 'bolt', body: h('div', { class: 'col' }, billing, billingNote, loginBox, b.mode === 'subscription' ? planUsage(b) : null, budgetField) }),
            ),
            h('div', { class: 'col', style: 'gap:14px' },
              ui.card({ title: 'Modelos de IA', icon: 'spark', body: h('div', { class: 'form' }, defModel.box, chatModel.box) }),
              ui.card({ title: 'Trabajo automático', icon: 'play', body: h('div', { class: 'row' }, h('div', { class: 'grow' }, h('div', { style: 'font-weight:600' }, 'Empiezan solos lo pendiente'), h('div', { class: 'muted small' }, 'Los agentes cogen las tareas que tienen asignadas sin esperar a que se lo pidas.')), autoToggle) }),
            )),
          h('div', { class: 'card adm-savebar' },
            h('div', { class: 'grow muted small' }, s.can_save
              ? (locked.length ? 'Lo que aparece desactivado está fijado al arrancar con una variable de entorno. ' : '') + (s.supervised ? 'Al guardar, Teamit se reinicia unos segundos.' : 'Se aplica la próxima vez que arranque Teamit.')
              : 'Los ajustes de esta instalación se cambian con variables de entorno.'),
            restart, s.can_save ? save : null),
        );
      } else {
        parts.push(ui.notice('No se pueden leer los ajustes de esta instalación: ' + s.error, 'bad'));
      }

      /* voz */
      parts.push(ui.section('Voz'), await voiceCard());

      /* detalles técnicos */
      if (st) {
        const sb = st.sandbox || {};
        const q = st.queue || {};
        const n = st.notifications || {};
        const sandboxText = sb.mode === 'none'
          ? 'Desactivado: los agentes corren en el servidor con un entorno mínimo. ' + (sb.unsandboxed_actions_allowed ? 'Las acciones aprobadas se permiten sin aislamiento.' : 'Las acciones aprobadas se rechazan hasta activarlo.')
          : sb.mode + ' · imagen ' + sb.image + ' · red ' + (sb.network === 'proxy' ? 'sin red, con proxy filtrado' : sb.network === 'open' ? 'libre (inseguro)' : 'ninguna') + ' · ' + sb.memory + ' / ' + sb.cpus + ' CPU / ' + sb.pids + ' procesos';
        const backup = st.last_backup ? TM.datetime(st.last_backup) : (st.backups_every_hours ? 'Todavía ninguna' : 'Desactivadas');
        const notify = n.enabled
          ? h('span', { class: 'row wrap', style: 'gap:8px' }, h('span', null, 'Webhook a ' + n.host + ': ' + (n.sent || 0) + ' enviados' + (n.last_error ? ' (último error: ' + n.last_error + ')' : '')),
            ui.btn('Enviar prueba', { small: true, onclick: async () => { await api('notifications/test', { method: 'POST' }); TM.toast('Mensaje de prueba enviado', { kind: 'ok' }); } }))
          : 'Desactivados (se activan con TEAMIT_NOTIFY_WEBHOOK_URL)';
        parts.push(ui.section('Detalles técnicos', ui.btn('Descargar copia de seguridad', { small: true, ghost: true, icon: 'out', title: 'Se guarda en Descargas', onclick: async () => {
          const r = await TM.inv('save_backup');
          if (!r || !r.path) throw new Error((r && r.error) || 'No se ha podido descargar la copia');
          TM.toast('Copia guardada en ' + r.path, { kind: 'ok' });
        } })),
          ui.card({ body: ui.kv([
            ['Aislamiento', h('span', { class: sb.mode === 'none' ? 'adm-bad' : '' }, sandboxText)],
            ['Acciones', 'Solo con plan aprobado (modo ' + st.action_mode + '; la aprobación caduca a las ' + st.approval_ttl_hours + ' h)'],
            ['Cola', (q.running || 0) + ' en marcha, ' + (q.queued || 0) + ' en espera (máximo ' + (q.concurrency || '—') + ' a la vez)'],
            ['Tiempo máximo', (st.run_timeout_min || '—') + ' min por trabajo'],
            ['Última copia', backup],
            ['Avisos', notify],
            ['Ejecución', 'Runtime ' + st.runtime + ' · permisos de Claude Code: ' + st.permission_mode],
            ['Latido', st.autorun ? 'Cada ' + Math.round((st.heartbeat_ms || 0) / 1000) + ' s' : 'Desactivado'],
            ['Cookie solo HTTPS', st.cookie_secure ? 'Sí' : 'No'],
          ]) }));
      }

      /* versiones */
      const verNote = h('div');
      let deskVer = null;
      try { const a = window.__TAURI__ && window.__TAURI__.app; if (a && a.getVersion) deskVer = await a.getVersion(); } catch { /* sin versión */ }
      const checkVersion = async (manual) => {
        let v = null;
        try { v = (await api('health')).version || null; } catch { if (manual) TM.toast('Teamit no responde ahora mismo', { kind: 'bad' }); return; }
        if (v && loadedVersion && v !== loadedVersion) {
          verNote.replaceChildren(ui.notice('Teamit se ha actualizado a la versión ' + v + '. Recarga para ver lo nuevo.', 'blue', { icon: 'spark', action: ui.btn('Recargar', { small: true, primary: true, onclick: () => location.reload() }) }));
        } else if (manual) TM.toast('Estás en la última versión que hay instalada', { kind: 'ok' });
      };
      parts.push(ui.section('Versiones'), ui.card({ body: h('div', { class: 'col' },
        h('div', { class: 'row wrap' },
          ui.kv([['Teamit', (s.version || loadedVersion || '—') + (s.supervised ? ' · aplicación de escritorio' : '')], deskVer ? ['Teamit de escritorio', deskVer] : null, s.platform ? ['Sistema', s.platform] : null]),
          h('div', { class: 'grow' }), ui.btn('Comprobar', { small: true, icon: 'refresh', onclick: () => checkVersion(true) })),
        verNote) }));

      root.replaceChildren(
        ui.head('Entorno', 'Cómo funciona esta instalación: si los agentes son reales, cuánto pueden gastar y cómo está arrancado Teamit.'),
        h('div', { class: 'adm' }, parts),
      );
      checkVersion(false);
      ctx.poll(() => checkVersion(false), 60000);
    },
  });
})();
