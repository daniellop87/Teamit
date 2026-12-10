// Credenciales: el almacén cifrado, pensado para una persona. Agrupadas por servicio con su nombre de verdad
// («Gestión BandIT · API key»), su estado de un vistazo, quién las usa y lo que piden los agentes. Solo administradores.
//
// Rutas: #/credenciales · #/credenciales/peticion/<id> (conceder) · #/credenciales/peticion/<id>/crear (crearla y concederla)
//        #/credenciales/entrar/<id> (iniciar sesión otra vez en una credencial OAuth)
(function () {
  /* ---------------------------------------------------------------- textos */
  const TYPE_NAME = {
    oauth2: 'Inicio de sesión OAuth', api_key: 'API key', token: 'Token', password: 'Contraseña', http_basic: 'Usuario y contraseña',
    web_login: 'Inicio de sesión web', ssh: 'SSH', ssh_key: 'Clave SSH', certificate: 'Certificado', connection_string: 'Cadena de conexión',
    oauth_client: 'OAuth (aplicación)', proxmox: 'Proxmox', service_key: 'Clave de un servicio', generic: 'Secreto',
  };
  // Tipo → [nombre, campos secretos, parámetros no secretos] (para el editor avanzado)
  const ADV_TYPES = {
    ssh: ['SSH', 'private_key y/o password, passphrase', 'host, username, port, known_hosts'],
    http_basic: ['HTTP Basic', 'password', 'username, url'],
    api_key: ['Clave de API', 'key', 'header, scheme, url'],
    web_login: ['Login web con formulario', 'password', 'login_url, username, username_field, password_field'],
    oauth_client: ['OAuth de aplicación (sin persona)', 'client_id, client_secret, refresh_token', 'token_url, scopes, grant, inject, auth_url…'],
    token: ['Token simple', 'token', '—'],
    password: ['Usuario y contraseña (libre)', 'password', 'username'],
    ssh_key: ['Clave SSH sin servidor', 'private_key', '—'],
    certificate: ['Certificado', 'certificate, private_key', '—'],
    connection_string: ['Cadena de conexión', 'url', '—'],
    generic: ['Otro', 'los que quieras', 'los que quieras'],
  };
  const FREE_TYPES = ['token', 'password', 'ssh_key', 'certificate', 'connection_string', 'generic'];
  // Campos secretos que se pueden cambiar al rotar, por tipo (los libres: los de sus variables).
  const ROTATE_FIELDS = {
    api_key: [['key', 'Clave']], http_basic: [['password', 'Contraseña']], web_login: [['password', 'Contraseña']], token: [['token', 'Token']],
    password: [['password', 'Contraseña']], ssh: [['private_key', 'Clave privada'], ['passphrase', 'Frase de paso'], ['password', 'Contraseña']],
    ssh_key: [['private_key', 'Clave privada']], certificate: [['certificate', 'Certificado'], ['private_key', 'Clave privada']],
    connection_string: [['url', 'Cadena de conexión']], oauth2: [['client_secret', 'Secreto de la aplicación'], ['client_id', 'Id de la aplicación']],
    oauth_client: [['client_secret', 'Secreto del cliente'], ['client_id', 'Id del cliente']], proxmox: [['secret', 'Secreto del token']], service_key: [['key', 'Clave']],
  };
  const VAULT_ACTION = {
    create: 'creada', update: 'acceso cambiado', set_value: 'valor rotado', rotate: 'valor rotado', rollback: 'versión anterior', delete: 'borrada', remove: 'borrada',
    reveal: 'valor visto', reveal_denied: 'intento de ver el valor', test: 'probada', grant: 'acceso concedido', grant_revoked: 'acceso retirado', request: 'acceso pedido',
    request_approved: 'petición concedida', request_rejected: 'petición rechazada', use: 'entregada a un agente', internal_use: 'usada por Teamit', deny: 'no entregada (caducada)',
    oauth_start: 'inicio de sesión empezado', oauth_authorized: 'sesión iniciada', oauth_denied: 'inicio de sesión cancelado', oauth_error: 'error al iniciar sesión',
    token_issued: 'token renovado', token_error: 'error al renovar el token', rewrap: 'clave maestra cambiada', backup: 'copia del almacén', error: 'error al leerla',
  };
  const DURATIONS = [{ id: '1h', label: '1 hora' }, { id: 'today', label: 'Hoy' }, { id: '7d', label: '7 días' }, { id: 'always', label: 'Siempre' }];
  const MS_SCOPES = 'offline_access openid profile https://graph.microsoft.com/.default';
  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const slug = (s, max = 40) => { let t = fold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); if (t.length > max) t = t.slice(0, max).replace(/-[^-]*$/, ''); return t || 'credencial'; };
  const isMs = (text) => /\b(m365|microsoft|office ?365|entra|azure|graph|partner|gdap|outlook|exchange|sharepoint|teams|onedrive|intune)\b/.test(fold(text));
  const dateOrNull = (v) => { if (!v) return null; const ms = Date.parse(v); if (isNaN(ms)) throw new Error('La fecha de caducidad no es válida'); return ms; };
  const actorText = (a) => String(a || '').replace(/^user:/, '').replace(/^agent:/, 'agente ').replace(/^system.*$/, 'Teamit');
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

  /* ---------------------------------------------------------------- piezas */
  const ini = (text, cls = '') => TM.h('span', { class: 'cr-ini ' + cls, 'aria-hidden': 'true' }, text || '?');
  const tag = (text, tone = '') => TM.h('span', { class: 'cr-tag' + (tone ? ' ' + tone : '') }, text);
  const masked = (placeholder, o = {}) => {
    const { h, ui } = TM;
    const input = o.multiline ? ui.textarea({ rows: 4, code: true, placeholder }) : ui.input({ type: 'password', placeholder });
    if (o.multiline) input.classList.add('adm-masked');
    const eye = ui.iconBtn('eye', { title: 'Ver lo que escribo', onclick: () => {
      if (o.multiline) input.classList.toggle('adm-masked'); else input.type = input.type === 'password' ? 'text' : 'password';
    } });
    const wrap = h('div', { class: 'cr-secret-in' + (o.multiline ? ' multi' : '') }, input, eye);
    wrap.input = input;
    return wrap;
  };
  const scopeText = (x) => (x.scope === 'global' ? 'Todos los proyectos' : 'Solo ' + TM.projectName(x.project_id));
  const durationChips = (value, onchange) => TM.ui.chips(DURATIONS, value, onchange);

  /* ---------------------------------------------------------------- iniciar sesión (OAuth) */
  /**
   * Inicio de sesión de una credencial OAuth. Con código de dispositivo (Microsoft): enseña el código y la página, y espera
   * a que la persona entre en su navegador. Con autorización en el navegador: abre la página del proveedor.
   */
  async function signIn(x) {
    const { h, ui, api } = TM;
    const flow = (x.oauth && x.oauth.flow) || (x.params && x.params.flow);
    if (flow === 'authorization_code' || x.type === 'oauth_client') {
      const r = await api('vault/secrets/' + x.id + '/oauth/start', { method: 'POST' });
      TM.inv('open_url', { url: r.url });
      TM.toast('Se ha abierto la página del proveedor. Entra allí; esta pantalla se actualiza sola.', { ms: 9000 });
      return;
    }
    const ms = (x.oauth && x.oauth.provider) === 'microsoft';
    const box = h('div', { class: 'col cr-device' });
    let stop = false;
    let timer = null;
    const finish = (v) => { stop = true; clearTimeout(timer); return v; };
    async function begin() {
      box.replaceChildren(ui.loading('Pidiendo un código a ' + (ms ? 'Microsoft' : 'el proveedor') + '…'));
      let d;
      try { d = await api('vault/secrets/' + x.id + '/oauth/device', { method: 'POST' }); } catch (e) {
        box.replaceChildren(ui.notice(e.message, 'bad', { icon: 'x' }), ms ? h('div', { class: 'muted small' }, 'Suele ser la aplicación de Entra: comprueba el id y que «Permitir flujos de clientes públicos» esté en Sí.') : null,
          h('div', null, ui.btn('Probar otra vez', { small: true, onclick: begin })));
        return;
      }
      const deadline = Date.now() + d.expires_in * 1000;
      const code = h('div', { class: 'cr-code selectable mono' }, d.user_code);
      const status = h('div', { class: 'row cr-wait' }, h('span', { class: 'spinner' }), h('span', { class: 'grow' }, 'Esperando a que entres…'), h('span', { class: 'muted small cr-left' }));
      const url = d.verification_uri || (ms ? 'https://microsoft.com/devicelogin' : '');
      box.replaceChildren(
        h('ol', { class: 'cr-steps' },
          h('li', null, 'Abre ', h('a', { onclick: () => TM.inv('open_url', { url }) }, url || 'la página del proveedor'), ' en tu navegador.'),
          h('li', null, 'Escribe este código:'),
          h('li', null, 'Entra con la cuenta que usarán los agentes y acepta los permisos.')),
        h('div', { class: 'row cr-code-row' }, code,
          ui.btn('Copiar', { small: true, ghost: true, icon: 'copy', onclick: async () => { try { await navigator.clipboard.writeText(d.user_code); TM.toast('Código copiado', { kind: 'ok' }); } catch { TM.toast('No se ha podido copiar', { kind: 'bad' }); } } }),
          ui.btn('Abrir la página', { small: true, primary: true, icon: 'out', onclick: () => TM.inv('open_url', { url }) })),
        status);
      const left = status.querySelector('.cr-left');
      const poll = async () => {
        if (stop) return;
        const s = Math.max(0, Math.round((deadline - Date.now()) / 1000));
        left.textContent = 'caduca en ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
        let r;
        try { r = await api('vault/secrets/' + x.id + '/oauth/device/poll', { method: 'POST', body: { flow_id: d.flow_id } }); } catch (e) { r = { status: 'pending', error: e.message }; }
        if (stop) return;
        if (r.status === 'ok') {
          const who = (r.account && (r.account.username || r.account.name)) || '';
          box.replaceChildren(ui.notice('Sesión iniciada' + (who ? ' como ' + who : '') + '. Los agentes ya pueden usarla.', 'ok', { icon: 'check' }));
          finish();
          setTimeout(() => { const btn = box.closest('.modal')?.querySelector('.mf .btn.primary'); if (btn) btn.click(); }, 1400);
          return;
        }
        if (r.status === 'pending') { timer = setTimeout(poll, Math.max(2, r.interval || d.interval || 5) * 1000); return; }
        const msg = r.status === 'declined' ? 'Se canceló el inicio de sesión en el navegador.' : r.status === 'expired' ? 'El código ha caducado.' : r.error || 'El proveedor no aceptó el inicio de sesión.';
        box.replaceChildren(ui.notice(msg, 'warn', { icon: 'clock' }), h('div', null, ui.btn('Pedir otro código', { small: true, primary: true, onclick: begin })));
      };
      timer = setTimeout(poll, Math.max(2, d.interval || 5) * 1000);
      poll.tick = setInterval(() => { if (stop) { clearInterval(poll.tick); return; } const s = Math.max(0, Math.round((deadline - Date.now()) / 1000)); left.textContent = 'caduca en ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }, 1000);
    }
    begin();
    const ok = await TM.modal({ title: 'Iniciar sesión' + (ms ? ' en Microsoft 365' : ''), sub: (x.display && x.display.label) || x.name, cancelLabel: 'Cerrar', enter: false, body: box,
      actions: [{ label: 'Listo', primary: true, run: () => finish(true) }] });
    finish(ok);
    TM.refresh();
  }

  /* ---------------------------------------------------------------- conectar con un clic (Microsoft 365) */
  const copy = async (text, done) => { try { await navigator.clipboard.writeText(text); TM.toast(done, { kind: 'ok' }); } catch { TM.toast('No se ha podido copiar', { kind: 'bad' }); } };
  const left = (until) => { const s = Math.max(0, Math.round((until - Date.now()) / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

  /**
   * «Conectar Microsoft 365»: eliges qué podrán hacer los agentes y Teamit hace el resto. Un administrador entra con un
   * código; Teamit crea su aplicación en Entra ID, le da los permisos, guarda la credencial, vuelve a entrar con la
   * aplicación nueva y crea el conector. o: { request } (si un agente la pidió: se le concede al terminar).
   * Devuelve la credencial creada (o null).
   */
  async function connectWizard(data, o = {}) {
    const { h, ui, api } = TM;
    const q = o.request || null;
    let catalog;
    try { catalog = await api('vault/connect'); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return null; }
    const P = (catalog.providers || []).find((p) => p.id === (o.provider || 'microsoft'));
    if (!P) { TM.toast('Este servidor no sabe conectar ' + (o.provider || 'Microsoft 365') + ' solo', { kind: 'bad' }); return null; }

    // ¿Ya hay una conexión? Entonces esto es «Volver a conectar»: se parte de lo que ya tiene (los permisos se suman, nunca se
    // quitan) y se avisa de lo que le falta, como leer los canales de Teams para Recordatorios.
    const conn = (P.connections || []).find((c) => c.enabled) || null;
    const stateOf = (id) => ((conn && conn.presets) || []).find((x) => x.id === id) || null;
    const lacking = conn ? P.presets.filter((p) => { const st = stateOf(p.id); return st && st.state === 'partial'; }) : [];
    let presets = [...new Set([...P.presets.filter((p) => p.default).map((p) => p.id), ...P.presets.filter((p) => { const st = stateOf(p.id); return st && st.state !== 'none'; }).map((p) => p.id)])];
    let write = false;
    let audience = 'single';
    let duration = 'today';
    let flow = null;     // estado que devuelve el servidor
    let timer = null;
    let tick = null;
    let result = null;
    let manual = false;
    const host = h('div', { class: 'col cn' });
    const stopTimers = () => { clearTimeout(timer); clearInterval(tick); timer = null; tick = null; };
    const primary = () => host.closest('.modal')?.querySelector('.mf .btn.primary');
    const setPrimary = (label, show = true) => {
      const b = primary(); if (!b) return; b.hidden = !show; if (label) b.lastChild.textContent = label;
      // Al terminar sobra «Cerrar» junto a «Listo».
      const g = host.closest('.modal')?.querySelector('.mf .btn.ghost'); if (g) g.hidden = !!(flow && flow.status === 'done');
    };

    /* 1. qué podrán hacer los agentes */
    function choose() {
      stopTimers();
      flow = null;
      const card = (p) => {
        const st = stateOf(p.id);
        const b = h('button', { class: 'cn-perm' + (presets.includes(p.id) ? ' on' : ''), type: 'button', 'aria-pressed': String(presets.includes(p.id)) },
          h('span', { class: 'cn-check', 'aria-hidden': 'true' }, TM.icon('check', 12)),
          h('span', { class: 'col', style: 'gap:2px;min-width:0' }, h('b', null, p.label), h('span', { class: 'muted small' }, p.text),
            st && st.state === 'partial' ? h('span', { class: 'cn-perm-new small' }, 'Nuevo: ' + (p.id === 'teams' ? 'leer los mensajes de los canales' : st.missing.join(', ')) + '. Tu conexión no lo tiene todavía.') : null));
        b.onclick = () => {
          presets = presets.includes(p.id) ? presets.filter((x) => x !== p.id) : [...presets, p.id];
          b.classList.toggle('on', presets.includes(p.id)); b.setAttribute('aria-pressed', String(presets.includes(p.id)));
        };
        return b;
      };
      const aud = P.audiences.find((a) => a.id === audience);
      const audHint = h('div', { class: 'hint' }, aud ? aud.text : '');
      host.replaceChildren(
        q ? ui.notice(h('span', null, h('b', null, (TM.agent(q.agent_id) || {}).name || q.agent_id), ' pide «' + q.wanted + '». Al terminar se la concedemos.'), '', { icon: 'key' }) : null,
        lacking.length ? ui.notice(h('span', null, h('b', null, '«' + conn.name + '» no tiene todo lo nuevo de ' + lacking.map((p) => p.label).join(', ') + '.'),
          lacking.some((p) => p.id === 'teams') ? ' Para que Recordatorios lea también los canales de Teams, deja marcado Teams y pulsa «Volver a conectar». Se reutiliza la misma aplicación y no se quita ningún permiso.' : ' Déjalo marcado y pulsa «Volver a conectar». Se reutiliza la misma aplicación y no se quita ningún permiso.'), 'warn', { icon: 'refresh' })
          : conn ? h('div', { class: 'muted small' }, 'Ya hay una conexión («' + conn.name + '»). Volver a conectar suma lo que marques; no quita ningún permiso.') : null,
        h('div', { class: 'field' }, h('label', null, 'Qué podrán hacer los agentes'), h('div', { class: 'cn-perms' }, P.presets.map(card))),
        h('div', { class: 'grid g2' },
          ui.field('Lectura o cambios', ui.chips([{ id: 'read', label: 'Solo leer' }, { id: 'write', label: 'Leer y cambiar' }], write ? 'write' : 'read', (v) => { write = v === 'write'; }), 'Los cambios solo se hacen en trabajos con un plan aprobado.'),
          h('div', { class: 'field' }, h('label', null, 'Para quién'), ui.chips(P.audiences.map((a) => ({ id: a.id, label: a.label })), audience, (v) => { audience = v; audHint.textContent = (P.audiences.find((a) => a.id === v) || {}).text || ''; }), audHint)),
        q ? ui.field('Concedérsela a ' + ((TM.agent(q.agent_id) || {}).name || q.agent_id) + ' durante', durationChips(duration, (v) => { duration = v; })) : null,
        h('div', { class: 'cn-how muted small' }, TM.icon('lock', 13), h('span', null, 'Inicias sesión en la página de Microsoft con «' + P.bootstrap_client + '», la aplicación oficial de Microsoft. Teamit no ve tu contraseña, usa ese acceso solo para prepararlo todo y no lo guarda.')),
        h('details', { class: 'cr-more' }, h('summary', null, 'Opciones avanzadas'),
          h('div', { class: 'row cn-adv' },
            h('div', { class: 'muted small grow' }, '¿No tienes una cuenta de administrador, o tu organización no deja usar la aplicación de Microsoft? Registra tú la aplicación en Entra ID y pega aquí su id.'),
            ui.btn('Hacerlo a mano', { small: true, onclick: () => { manual = true; host.closest('.modal').querySelector('.mf .btn.ghost').click(); } }))));
      setPrimary(conn ? 'Volver a conectar' : 'Conectar');
    }

    /* 2. cómo va */
    function stepper(v) {
      return h('ol', { class: 'cn-steps' }, v.steps.map((s, i) => h('li', { class: 'cn-step ' + s.state },
        h('span', { class: 'cn-dot', 'aria-hidden': 'true' }, s.state === 'done' ? TM.icon('check', 12) : s.state === 'active' ? h('span', { class: 'spinner' }) : s.state === 'error' ? TM.icon('x', 12) : s.state === 'warn' ? '!' : String(i + 1)),
        h('span', { class: 'cn-step-l' }, s.label))));
    }
    function codeBox(v) {
      const c = v.code;
      const forApp = v.code_for === 'app';
      const until = h('span', { class: 'muted small' }, 'caduca en ' + left(c.expires_at));
      clearInterval(tick);
      tick = setInterval(() => { until.textContent = 'caduca en ' + left(c.expires_at); }, 1000);
      return h('div', { class: 'col cn-code-box' },
        h('div', null, forApp
          ? [h('b', null, 'Último paso: entra otra vez, ahora con la aplicación de Teamit.'), ' La de antes solo servía para prepararla. Entra con la cuenta que usarán los agentes.']
          : [h('b', null, 'Entra con una cuenta de administrador de ' + P.label + '.'), ' Abre la página, escribe el código y acepta los permisos.']),
        h('div', { class: 'cn-code-row' },
          h('div', { class: 'cr-code cn-code selectable mono', 'aria-label': 'Código' }, c.user_code),
          h('div', { class: 'col', style: 'gap:6px' },
            ui.btn('Copiar código', { icon: 'copy', onclick: () => copy(c.user_code, 'Código copiado') }),
            ui.btn('Abrir', { primary: true, icon: 'out', onclick: () => TM.inv('open_url', { url: c.verification_uri }) }))),
        h('div', { class: 'row cn-where' }, h('span', { class: 'muted small' }, 'Página: '), h('a', { class: 'mono small selectable', onclick: () => TM.inv('open_url', { url: c.verification_uri }) }, c.verification_uri)),
        h('div', { class: 'row cr-wait' }, h('span', { class: 'spinner' }), h('span', { class: 'grow' }, 'Esperando a que entres…'), until));
    }
    function paint(v) {
      flow = v;
      clearInterval(tick);
      let panel;
      if (v.status === 'done') {
        const who = v.account && (v.account.username || v.account.name);
        panel = h('div', { class: 'col', style: 'gap:12px' },
          ui.notice('Listo. Los agentes ya pueden usar ' + P.label + '.', 'ok', { icon: 'check' }),
          ui.kv([
            ['Organización', v.org],
            v.app ? ['Aplicación', v.app.name + (v.app.reused ? ' (ya existía: puesta al día)' : ' (nueva)')] : null,
            v.connector ? ['Conector', v.connector.name] : null,
            v.credential ? ['Credencial', h('span', { class: 'mono' }, v.credential.name)] : null,
            who ? ['Sesión iniciada como', who] : null,
            v.granted ? ['Concedida a', (TM.agent(v.granted.agent_id) || {}).name || v.granted.agent_id] : null,
          ]));
        setPrimary('Listo');
      } else if (v.status === 'needs_admin') {
        const c = v.consent || {};
        panel = h('div', { class: 'col', style: 'gap:10px' },
          ui.notice(h('span', null, h('b', null, 'Falta que un administrador apruebe los permisos. '), c.reason || ''), 'warn', { icon: 'shield' }),
          c.detail ? h('div', { class: 'muted small' }, 'Detalle de Microsoft: ' + c.detail) : null,
          h('div', { class: 'muted' }, 'La aplicación «' + (v.app ? v.app.name : '') + '» ya está creada. Manda este enlace a un administrador global: al abrirlo verá los permisos y pulsará «Aceptar». Después verá una página en blanco; es normal.'),
          h('div', { class: 'row wrap', style: 'gap:8px' },
            ui.btn('Copiar enlace', { icon: 'copy', onclick: () => copy(c.consent_url, 'Enlace copiado') }),
            ui.btn('Abrir enlace', { icon: 'out', onclick: () => TM.inv('open_url', { url: c.consent_url }) }),
            c.entra_url ? ui.btn('Abrir en Entra', { ghost: true, icon: 'out', onclick: () => TM.inv('open_url', { url: c.entra_url }) }) : null),
          h('div', null, ui.btn('Ya lo ha aprobado: seguir', { primary: true, icon: 'check', onclick: () => act('continue') })));
        setPrimary(null, false);
      } else if (v.status === 'error') {
        const e = v.error || {};
        panel = h('div', { class: 'col', style: 'gap:10px' },
          ui.notice(e.message || 'Algo ha fallado.', 'bad', { icon: 'x' }),
          e.detail ? h('div', { class: 'muted small selectable' }, 'Detalle de Microsoft: ' + e.detail) : null,
          h('div', { class: 'row wrap', style: 'gap:8px' },
            e.retry === 'login' ? ui.btn('Pedir otro código', { primary: true, onclick: () => act('continue') }) : null,
            e.retry === 'manual' ? ui.btn('Hacerlo a mano', { primary: true, onclick: () => { manual = true; host.closest('.modal').querySelector('.mf .btn.ghost').click(); } }) : null,
            ui.btn('Empezar otra vez', { primary: e.retry === 'restart', ghost: e.retry !== 'restart', onclick: () => { cancelFlow(); choose(); } })));
        setPrimary(null, false);
      } else if (v.code) {
        panel = codeBox(v);
        setPrimary(null, false);
      } else {
        panel = h('div', { class: 'row cr-wait cn-busy' }, h('span', { class: 'spinner' }), h('span', { class: 'grow' }, v.message || 'Un momento…'));
        setPrimary(null, false);
      }
      host.replaceChildren(stepper(v), panel);
      clearTimeout(timer);
      if (v.status === 'waiting' || v.status === 'working') timer = setTimeout(poll, Math.max(2, (v.code && v.code.interval) || 2) * 1000);
    }
    async function poll() {
      if (!flow) return;
      try { paint(await api('vault/connect/' + flow.id + '/poll', { method: 'POST' })); } catch (e) {
        if (!flow) return;
        if (/caducado|no existe/.test(e.message)) paint({ ...flow, status: 'error', error: { message: e.message, retry: 'restart' } });
        else timer = setTimeout(poll, 4000); // red: se reintenta
      }
    }
    async function act(what) {
      if (!flow) return;
      host.replaceChildren(stepper(flow), ui.loading(what === 'continue' ? 'Pidiendo un código para la aplicación de Teamit…' : 'Un momento…'));
      try { paint(await api('vault/connect/' + flow.id + '/' + what, { method: 'POST' })); } catch (e) { paint({ ...flow, status: 'error', error: { message: e.message, retry: 'restart' } }); }
    }
    function cancelFlow() {
      stopTimers();
      if (flow && flow.status !== 'done') api('vault/connect/' + flow.id, { method: 'DELETE' }).catch(() => {});
      flow = null;
    }

    choose();
    const r = await TM.modal({ title: P.title, sub: 'Teamit crea la aplicación, le da los permisos y deja el conector «' + P.connector + '» listo. Tú solo inicias sesión.', wide: true, enter: false, cancelLabel: 'Cerrar', body: host,
      actions: [{ label: conn ? 'Volver a conectar' : 'Conectar', primary: true, run: async () => {
        if (flow && flow.status === 'done') { result = flow; return true; }
        if (flow) return false;
        if (!presets.length) throw new Error('Elige al menos una cosa que puedan hacer los agentes');
        host.replaceChildren(ui.loading('Pidiendo un código a Microsoft…'));
        let v;
        try { v = await api('vault/connect', { method: 'POST', body: { provider: P.id, presets, write, audience, ...(q ? { request_id: q.id, duration } : {}) } }); } catch (e) { choose(); throw e; }
        paint(v);
        return false;
      } }] });
    if (flow && flow.status === 'done') result = flow;
    cancelFlow();
    if (manual) return createWizard(data, { request: q, manual: true });
    TM.refresh();
    if (r === null && !result) return null;
    return result && result.credential ? { id: result.credential.id, name: result.credential.name, type: 'oauth2', connected: true } : null;
  }

  /* ---------------------------------------------------------------- crear una credencial (guiada) */
  const KINDS = [
    { id: 'api_key', icon: 'key', title: 'API key o token', text: 'Una clave que da un servicio. El agente la envía en una cabecera (Authorization u otra).' },
    { id: 'userpass', icon: 'users', title: 'Usuario y contraseña', text: 'Para servicios que piden usuario y contraseña. El agente recibe los dos y la cabecera Basic.' },
    { id: 'microsoft', icon: 'globe', title: 'Microsoft 365 / Entra ID', text: 'Teamit lo prepara todo: inicias sesión una vez con un código y crea la aplicación, los permisos y el conector.' },
    { id: 'oauth', icon: 'link', title: 'OAuth 2.0 (otro proveedor)', text: 'Inicio de sesión con cualquier proveedor OAuth: escribes sus direcciones y entras una vez.' },
    { id: 'ssh', icon: 'lock', title: 'Clave SSH', text: 'Acceso a un servidor por SSH con clave privada (o contraseña).' },
    { id: 'advanced', icon: 'gear', title: 'Otro (avanzado)', text: 'Certificados, cadenas de conexión, inicio de sesión web, OAuth de aplicación o campos libres.' },
  ];

  /**
   * Asistente para crear una credencial: primero qué clase es (con su explicación), después solo lo que hace falta.
   * o: { request } (si viene de una petición: se rellena con lo que pidió el agente y, al crearla, se le concede).
   * Devuelve la credencial creada o null.
   */
  async function createWizard(data, o = {}) {
    const { h, ui, api, state } = TM;
    const q = o.request || null;
    let kind = o.manual || (q && isMs(q.wanted + ' ' + q.reason)) ? 'microsoft' : null;
    // Microsoft 365 lo prepara Teamit solo; el camino a mano queda en «Opciones avanzadas» de esa pantalla.
    if (kind === 'microsoft' && !o.manual) return connectWizard(data, { request: q });
    let duration = 'today';
    const host = h('div', { class: 'col cr-wizard' });
    let read = null; // función que devuelve el cuerpo para crear

    function pick() {
      read = null;
      host.replaceChildren(
        q ? ui.notice(h('span', null, h('b', null, (TM.agent(q.agent_id) || {}).name || q.agent_id), ' pide «' + q.wanted + '». Créala aquí y se la concedemos al terminar.'), '', { icon: 'key' }) : null,
        h('div', { class: 'muted' }, 'Una credencial es una contraseña, clave o inicio de sesión que Teamit guarda cifrado y entrega a los agentes cuando la necesitan. ¿De qué clase es?'),
        h('div', { class: 'cr-kinds' }, KINDS.map((k) => h('button', { class: 'cr-kind' + (k.id === kind ? ' on' : ''), type: 'button', onclick: () => {
          kind = k.id;
          if (k.id === 'advanced' || (k.id === 'microsoft' && !o.manual)) { host.dataset[k.id === 'advanced' ? 'advanced' : 'connect'] = '1'; host.closest('.modal').querySelector('.mf .btn.primary').click(); return; }
          form();
        } },
          h('span', { class: 'cr-kind-ic' }, TM.icon(k.icon, 18)), h('span', { class: 'col', style: 'gap:2px' }, h('b', null, k.title), h('span', { class: 'muted small' }, k.text))))));
    }

    function form() {
      // Lo común: nombre, para qué, dónde vale, nivel y para qué agentes.
      const suggestedName = (q ? slug(q.wanted) : '') || { microsoft: 'microsoft-365', oauth: 'oauth', ssh: 'ssh', userpass: 'usuario', api_key: 'api-key' }[kind];
      const name = ui.input({ value: suggestedName, placeholder: 'en minúsculas, sin espacios' });
      const desc = ui.input({ value: q ? q.wanted : '', placeholder: 'Para qué sirve, en una frase' });
      let level = 'read';
      let scope = q ? 'project' : 'project';
      const projectId = q ? q.project_id : state.project;
      let agentIds = [];
      const common = h('div', { class: 'col' },
        h('div', { class: 'grid g2' }, ui.field('Nombre técnico', name, 'Así lo verán los agentes en sus variables.'), ui.field('Para qué es', desc)),
        h('div', { class: 'grid g2' },
          ui.field('Dónde vale', ui.chips([{ id: 'project', label: 'Solo ' + (TM.projectName(projectId) || 'este proyecto') }, { id: 'global', label: 'Todos los proyectos' }], scope, (v) => { scope = v; })),
          ui.field('Qué puede hacer', ui.chips([{ id: 'read', label: 'Leer' }, { id: 'write', label: 'Leer y cambiar' }], level, (v) => { level = v; }), 'Cambiar: solo en trabajos con un plan aprobado.')),
        h('details', { class: 'cr-more' }, h('summary', null, 'Solo para algunos agentes'),
          ui.field('', ui.chips(state.agents.filter((a) => !a.retired_at).map((a) => ({ id: a.id, label: a.name })), [], (v) => { agentIds = v; }, { multi: true }), 'Si no eliges ninguno, la recibe cualquier agente que la necesite.')));
      const base = () => {
        const n = name.value.trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(n)) throw new Error('El nombre técnico va en minúsculas, sin espacios (letras, números, punto o guion)');
        if (scope === 'project' && !projectId) throw new Error('No hay proyecto: elige «Todos los proyectos»');
        return { name: n, description: desc.value.trim(), level, scope, project_id: scope === 'project' ? projectId : undefined, agent_ids: agentIds };
      };

      let specific; // nodos propios de la clase
      if (kind === 'api_key') {
        const key = masked('La clave o token');
        const url = ui.input({ placeholder: 'https://api.ejemplo.com (opcional)' });
        const header = ui.input({ value: 'Authorization', placeholder: 'Authorization' });
        specific = [ui.field('Clave', key, 'Se guarda cifrada. Nadie la vuelve a ver escrita.'),
          h('div', { class: 'grid g2' }, ui.field('Dirección del servicio', url, 'Sirve para probarla y para dejar salir al agente.'), ui.field('Cabecera', header, 'Con Authorization se envía como «Bearer <clave>».'))];
        read = () => {
          if (key.input.value.trim().length < 6) throw new Error('Escribe la clave (al menos 6 caracteres)');
          return { ...base(), type: 'api_key', fields: { key: key.input.value.trim() }, params: { ...(url.value.trim() ? { url: url.value.trim() } : {}), header: header.value.trim() || 'Authorization' } };
        };
      } else if (kind === 'userpass') {
        const user = ui.input({ placeholder: 'usuario' });
        const pass = masked('Contraseña');
        const url = ui.input({ placeholder: 'https://… (opcional)' });
        specific = [h('div', { class: 'grid g2' }, ui.field('Usuario', user), ui.field('Contraseña', pass)), ui.field('Dirección del servicio', url, 'Opcional: sirve para probarla.')];
        read = () => {
          if (!user.value.trim()) throw new Error('Falta el usuario');
          if (pass.input.value.length < 6) throw new Error('La contraseña debe tener al menos 6 caracteres');
          return { ...base(), type: 'http_basic', fields: { password: pass.input.value }, params: { username: user.value.trim(), ...(url.value.trim() ? { url: url.value.trim() } : {}) } };
        };
      } else if (kind === 'ssh') {
        const hostI = ui.input({ placeholder: 'servidor.ejemplo.com' });
        const port = ui.input({ type: 'number', placeholder: '22' });
        const user = ui.input({ placeholder: 'usuario' });
        const key = masked('-----BEGIN OPENSSH PRIVATE KEY-----', { multiline: true });
        const kh = ui.textarea({ rows: 2, code: true, placeholder: 'servidor.ejemplo.com ssh-ed25519 AAAA… (recomendado)' });
        specific = [h('div', { class: 'grid g3' }, ui.field('Servidor', hostI), ui.field('Puerto', port), ui.field('Usuario', user)),
          ui.field('Clave privada', key), ui.field('Huella del servidor (known_hosts)', kh, 'Evita conectarse a un servidor que se haga pasar por el tuyo.')];
        read = () => {
          if (!hostI.value.trim() || !user.value.trim()) throw new Error('Faltan el servidor y el usuario');
          if (!key.input.value.trim()) throw new Error('Pega la clave privada');
          return { ...base(), type: 'ssh', fields: { private_key: key.input.value.trim() }, params: { host: hostI.value.trim(), username: user.value.trim(), ...(port.value ? { port: port.value } : {}), ...(kh.value.trim() ? { known_hosts: kh.value.trim() } : {}) } };
        };
      } else if (kind === 'microsoft') {
        const cid = ui.input({ placeholder: '00000000-0000-0000-0000-000000000000' });
        const tenant = ui.input({ value: 'organizations', placeholder: 'organizations, o el id del inquilino' });
        const scopes = ui.input({ value: MS_SCOPES });
        const secret = masked('Déjalo vacío si es una app pública (lo normal)');
        specific = [
          h('details', { class: 'cr-help', open: true }, h('summary', null, 'Cómo preparar la aplicación en Entra (5 minutos, una vez)'),
            h('ol', null,
              h('li', null, 'En el centro de administración de Microsoft Entra: Aplicaciones → Registros de aplicaciones → Nuevo registro. Ponle un nombre, por ejemplo «Teamit».'),
              h('li', null, 'Cuentas admitidas: «Solo este directorio» si es para tu empresa; «Cualquier directorio» si vas a entrar en varios clientes (GDAP).'),
              h('li', null, 'En Autenticación → Configuración avanzada, pon «Permitir flujos de clientes públicos» en Sí. Sin esto el inicio de sesión con código no funciona.'),
              h('li', null, 'En Permisos de API → Microsoft Graph → Permisos delegados, añade solo lo que necesiten los agentes (por ejemplo User.Read, Directory.Read.All, Mail.Read) y concede el consentimiento de administrador.'),
              h('li', null, 'Copia aquí el «Id. de aplicación (cliente)». Si la app es de un solo inquilino, copia también el «Id. de directorio (inquilino)».'))),
          h('div', { class: 'grid g2' }, ui.field('Id de la aplicación (cliente)', cid), ui.field('Inquilino', tenant, 'organizations vale para cualquier cuenta de trabajo; o el id o dominio del inquilino.')),
          ui.field('Permisos', scopes, '.default pide los permisos que configuraste en la app. offline_access hace falta para que Teamit renueve el token solo.'),
          ui.field('Secreto de la aplicación (opcional)', secret)];
        read = () => {
          const id = cid.value.trim();
          if (!GUID.test(id)) throw new Error('El id de la aplicación es un GUID como 00000000-0000-0000-0000-000000000000');
          return { ...base(), type: 'oauth2', fields: { client_id: id, ...(secret.input.value.trim() ? { client_secret: secret.input.value.trim() } : {}) }, params: { provider: 'microsoft', tenant: tenant.value.trim() || 'organizations', scopes: scopes.value.trim() || MS_SCOPES, flow: 'device_code' } };
        };
      } else if (kind === 'oauth') {
        const dev = ui.input({ placeholder: 'https://proveedor/oauth/device/code (si lo tiene)' });
        const tok = ui.input({ placeholder: 'https://proveedor/oauth/token' });
        const auth = ui.input({ placeholder: 'https://proveedor/oauth/authorize (si no hay código de dispositivo)' });
        const cid = ui.input({ placeholder: 'id del cliente' });
        const secret = masked('Secreto del cliente (opcional)');
        const scopes = ui.input({ placeholder: 'offline_access read write' });
        specific = [
          ui.notice('Con «código de dispositivo» inicias sesión escribiendo un código en el navegador. Si el proveedor no lo tiene, Teamit abre su página de autorización y vuelve solo.', '', { icon: 'spark' }),
          h('div', { class: 'grid g2' }, ui.field('Dirección de códigos de dispositivo', dev), ui.field('Dirección de tokens', tok)),
          ui.field('Dirección de autorización', auth),
          h('div', { class: 'grid g2' }, ui.field('Id del cliente', cid), ui.field('Secreto del cliente', secret)),
          ui.field('Permisos (scopes)', scopes, 'Incluye el que da el refresh token (a menudo offline_access).')];
        read = () => {
          if (!tok.value.trim()) throw new Error('Falta la dirección de tokens');
          if (!dev.value.trim() && !auth.value.trim()) throw new Error('Escribe la dirección de códigos de dispositivo o la de autorización');
          if (cid.value.trim().length < 6) throw new Error('Falta el id del cliente');
          return { ...base(), type: 'oauth2', fields: { client_id: cid.value.trim(), ...(secret.input.value.trim() ? { client_secret: secret.input.value.trim() } : {}) },
            params: { provider: 'generic', token_url: tok.value.trim(), ...(dev.value.trim() ? { device_url: dev.value.trim(), flow: 'device_code' } : { flow: 'authorization_code' }), ...(auth.value.trim() ? { auth_url: auth.value.trim() } : {}), scopes: scopes.value.trim() || 'offline_access' } };
        };
      }
      const k = KINDS.find((x) => x.id === kind);
      host.replaceChildren(
        h('div', { class: 'row cr-kind-head' }, h('span', { class: 'cr-kind-ic' }, TM.icon(k.icon, 18)), h('b', { class: 'grow' }, k.title + (kind === 'microsoft' ? ' · a mano' : '')), ui.btn('Cambiar', { small: true, ghost: true, onclick: pick })),
        ...specific, common,
        q ? ui.field('Concedérsela a ' + ((TM.agent(q.agent_id) || {}).name || q.agent_id) + ' durante', durationChips(duration, (v) => { duration = v; })) : null);
    }

    if (kind) form(); else pick();
    const made = await TM.modal({ title: 'Nueva credencial', sub: 'Se guarda cifrada. Los agentes la reciben como variables de entorno y nunca la ven escrita.', wide: true, enter: false, body: host,
      actions: [{ label: q ? 'Crear y conceder' : 'Crear credencial', primary: true, run: async () => {
        if (host.dataset.advanced) return 'advanced';
        if (host.dataset.connect) return 'connect';
        if (!read) throw new Error('Elige qué clase de credencial es');
        const body = read();
        const s = await api('vault/secrets', { method: 'POST', body });
        if (q) await api('vault/requests/' + q.id + '/approve', { method: 'POST', body: { secret_id: s.id, duration } });
        return s;
      } }] });
    if (made === 'advanced') return (await advancedEditor(null, data, { request: q, duration })) || null;
    if (made === 'connect') return connectWizard(data, { request: q });
    if (made && made.type === 'oauth2' && !made.connected) await signIn(made);
    return made || null;
  }

  /* ---------------------------------------------------------------- editor avanzado (y «Editar acceso») */
  /** Crear cualquier tipo (x = null) o cambiar quién la recibe y cómo (x). Devuelve true o la credencial creada. */
  function advancedEditor(x, data, o = {}) {
    const { h, ui, api, state } = TM;
    const { connectors } = data;
    const q = o.request || null;
    const name = ui.input({ value: x ? x.name : q ? slug(q.wanted) : '', placeholder: 'en minúsculas, sin espacios: p. ej. ssh-backup' });
    const desc = ui.input({ value: x ? x.description || '' : q ? q.wanted : '', placeholder: 'Para qué sirve' });
    const type = ui.select(Object.entries(ADV_TYPES).map(([k, v]) => [k, v[0]]), x ? x.type : 'token');
    if (x) type.disabled = true;
    let level = x ? x.level : 'read';
    const levelSeg = ui.chips([{ id: 'read', label: 'Leer' }, { id: 'write', label: 'Leer y cambiar' }], level, (v) => { level = v; });
    let scope = x ? x.scope : 'project';
    const pid = x ? x.project_id : q ? q.project_id : state.project;
    const scopeSeg = ui.chips([{ id: 'project', label: 'Solo ' + (TM.projectName(pid) || 'este proyecto') }, { id: 'global', label: 'Todos los proyectos' }], scope, (v) => { scope = v; });
    const conn = ui.select([['', 'Cualquiera'], ...connectors.map((c) => [c.id, c.name])], x ? x.connector_id || '' : '');
    let agentIds = x ? [...x.agent_ids] : [];
    const agentChips = ui.chips(state.agents.filter((a) => !a.retired_at).map((a) => ({ id: a.id, label: a.name })), agentIds, (v) => { agentIds = v; }, { multi: true });
    const hiddenParams = x && x.type === 'oauth2' ? ['device_url', 'token_url', 'auth_url'] : [];
    const params = ui.textarea({ rows: 3, code: true, value: x ? Object.entries(x.params || {}).filter(([k]) => !(x.params.provider === 'microsoft' && hiddenParams.includes(k))).map(([k, v]) => k + '=' + v).join('\n') : '', placeholder: 'host=srv.ejemplo.com\nusername=deploy' });
    const fields = ui.textarea({ rows: 4, code: true, placeholder: 'token=…\npassword=…\nprivate_key= (y la clave en las líneas siguientes)' });
    fields.classList.add('adm-masked');
    const showFields = h('label', { class: 'check small' }, h('input', { type: 'checkbox', onchange: (e) => fields.classList.toggle('adm-masked', !e.target.checked) }), 'Ver lo que escribo');
    const envMap = ui.textarea({ rows: 2, code: true, placeholder: 'VARIABLE=campo o VARIABLE=campo:file' });
    const expires = ui.input({ type: 'date', value: x && x.expires_at ? new Date(x.expires_at).toISOString().slice(0, 10) : '' });
    const rotate = ui.input({ type: 'number', min: '1', step: '1', value: x && x.rotate_every_days ? x.rotate_every_days : '', placeholder: 'Sin aviso' });
    let enabled = x ? !!x.enabled : true;
    const hint = h('div', { class: 'muted small' });
    const envField = ui.field('Variables de entorno', envMap, 'Solo para tipos libres. Vacío: se generan solas a partir del nombre.');
    const paintType = () => {
      const t = ADV_TYPES[type.value] || ADV_TYPES.generic;
      hint.textContent = x ? '' : 'Campos secretos: ' + t[1] + '. Parámetros: ' + t[2] + '.';
      envField.hidden = !!x || !FREE_TYPES.includes(type.value);
    };
    type.addEventListener('change', paintType); paintType();

    const body = h('div', { class: 'form adm-secret-form' },
      x ? null : h('div', { class: 'grid g2' }, ui.field('Nombre técnico', name), ui.field('Tipo', type)),
      hint,
      ui.field('Para qué es', desc),
      h('div', { class: 'grid g2' }, ui.field('Qué puede hacer', levelSeg, 'Cambiar: solo en trabajos con un plan aprobado.'), ui.field('Dónde vale', scopeSeg)),
      x ? null : ui.field('Valores secretos', h('div', { class: 'col', style: 'gap:6px' }, fields, showFields), 'Uno por línea: campo=valor. Lo que no es secreto (servidor, usuario, URL) va en los parámetros.'),
      ui.field('Parámetros no secretos', params, x ? 'Uno por línea: clave=valor. Para quitar uno, deja «clave=» vacío.' : 'Uno por línea: clave=valor.'),
      x ? null : envField,
      ui.field('Solo para estos agentes', agentChips, 'Si no eliges ninguno, la recibe cualquier agente que la necesite.'),
      h('div', { class: 'grid g3' }, ui.field('Solo con el conector', conn), ui.field('Caduca el', expires), ui.field('Avisar de rotar cada (días)', rotate)),
      x ? h('div', { class: 'row' }, ui.toggle(enabled, (v) => { enabled = v; }), h('span', null, 'Activa: los agentes pueden recibirla')) : null);

    return TM.modal({ title: x ? 'Acceso a ' + ((x.display && x.display.label) || x.name) : 'Nueva credencial (avanzado)', sub: x ? x.name + ' · los valores no se muestran aquí; para cambiarlos, «Rotar valor».' : 'Para tipos poco comunes. Se guarda cifrada.', wide: true, enter: false, body,
      actions: [{ label: x ? 'Guardar' : q ? 'Crear y conceder' : 'Crear credencial', primary: true, run: async () => {
        const rot = rotate.value.trim() ? Number(rotate.value) : null;
        if (rot !== null && (!Number.isInteger(rot) || rot < 1)) throw new Error('Los días para rotar deben ser un número entero');
        const common = {
          name: name.value.trim(), description: desc.value.trim(), level, scope,
          project_id: scope === 'project' ? pid : undefined,
          agent_ids: agentIds, params: parseFields(params.value), expires_at: dateOrNull(expires.value), rotate_every_days: rot,
        };
        if (!common.name) throw new Error('Falta el nombre');
        if (scope === 'project' && !common.project_id) throw new Error('No hay proyecto: elige «Todos los proyectos»');
        if (x) {
          await api('vault/secrets/' + x.id, { method: 'PATCH', body: { ...common, connector_id: conn.value || null, enabled } });
          return true;
        }
        const f = parseFields(fields.value);
        if (!Object.keys(f).length) throw new Error('Escribe al menos un valor secreto (campo=valor)');
        const s = await api('vault/secrets', { method: 'POST', body: { ...common, type: type.value, connector_id: conn.value || undefined, fields: f, ...(envMap.value.trim() && FREE_TYPES.includes(type.value) ? { env_map: parseEnvMap(envMap.value) } : {}) } });
        if (q) await api('vault/requests/' + q.id + '/approve', { method: 'POST', body: { secret_id: s.id, duration: o.duration || 'today' } });
        return s;
      } }] });
  }

  /* ---------------------------------------------------------------- conceder una petición */
  /**
   * Conceder lo que pide un agente: si la credencial existe, solo se elige cuánto tiempo; si no, un buscador agrupado por
   * servicio con la que mejor encaja primero, y un camino claro para crear una nueva.
   */
  async function grantModal(q, data) {
    const { h, ui, api } = TM;
    const secrets = data.secrets.filter((s) => s.type !== 'proxmox' && s.type !== 'service_key');
    const agentName = (TM.agent(q.agent_id) || {}).name || q.agent_id;
    let chosen = q.exists ? q.secret_id : (q.suggestions[0] && q.suggestions[0].score >= 6 ? q.suggestions[0].id : null);
    let duration = 'today';
    const suggested = new Set(q.suggestions.map((s) => s.id));
    const search = ui.input({ placeholder: 'Buscar por servicio o nombre…' });
    const list = h('div', { class: 'cr-pick', role: 'listbox', 'aria-label': 'Credenciales' });
    const option = (s, why) => {
      const d = s.display || { label: s.name, initials: '?' };
      const b = h('button', { type: 'button', class: 'cr-opt' + (s.id === chosen ? ' on' : ''), role: 'option', 'aria-selected': String(s.id === chosen), onclick: () => { chosen = s.id; paint(); } },
        ini(d.initials), h('span', { class: 'col grow', style: 'gap:1px;min-width:0' }, h('b', { class: 'ellipsis' }, d.label), h('span', { class: 'mono muted small ellipsis' }, s.name)),
        why ? tag(why, 'ac') : null, s.status && s.status.tone === 'bad' ? tag(s.status.label, 'bad') : null);
      return b;
    };
    function paint() {
      const t = fold(search.value.trim());
      const match = (s) => !t || fold(s.name + ' ' + (s.description || '') + ' ' + ((s.display || {}).label || '')).includes(t);
      const out = [];
      const sug = q.suggestions.map((x) => secrets.find((s) => s.id === x.id)).filter((s) => s && match(s));
      if (sug.length) { out.push(h('div', { class: 'cr-pick-h' }, 'Encajan con lo que pide')); sug.forEach((s, i) => out.push(option(s, i === 0 ? 'Sugerida' : ''))); }
      const groups = new Map();
      for (const s of secrets) if (!suggested.has(s.id) && match(s)) { const k = (s.display || {}).service_label || 'Otras'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
      for (const [k, arr] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], 'es'))) { out.push(h('div', { class: 'cr-pick-h' }, k)); arr.forEach((s) => out.push(option(s))); }
      list.replaceChildren(...(out.length ? out : [h('div', { class: 'muted small', style: 'padding:10px' }, 'Ninguna coincide.')]));
    }
    search.addEventListener('input', paint);
    paint();
    let create = false;
    const target = q.exists ? secrets.find((s) => s.id === q.secret_id) : null;
    const body = h('div', { class: 'form' },
      h('div', { class: 'cr-ask' }, ui.avatar(q.agent_id), h('div', { class: 'col grow', style: 'gap:2px' },
        h('div', null, h('b', null, agentName), ' pide ', h('b', null, q.wanted_label)),
        q.reason_short ? h('div', { class: 'muted' }, q.reason_short) : null,
        h('div', { class: 'row wrap', style: 'gap:6px' }, q.ticket ? tag('Tarea: ' + q.ticket.title) : null, q.project ? tag(q.project.name) : null, tag(TM.ago(q.created_at))))),
      q.exists
        ? ui.field('Credencial', h('div', { class: 'cr-opt on static' }, ini(target && target.display ? target.display.initials : '?'), h('span', { class: 'col grow' }, h('b', null, q.wanted_label), h('span', { class: 'mono muted small' }, q.secret_name))))
        : h('div', { class: 'col', style: 'gap:8px' },
          h('div', { class: 'muted small' }, 'No hay ninguna credencial con ese nombre. Elige la que sirva, o crea una nueva.'),
          search, list,
          h('button', { type: 'button', class: 'cr-create', onclick: () => { create = true; list.closest('.modal').querySelector('.mf .btn.primary').click(); } }, TM.icon('plus', 15), h('span', { class: 'grow' }, h('b', null, 'Crear una nueva para esto'), h('span', { class: 'muted small' }, ' · se rellena con lo que pide y se la concedemos al terminar')))),
      ui.field('Durante cuánto tiempo', durationChips(duration, (v) => { duration = v; }), 'Después deja de recibirla sola. «Siempre» se puede retirar en Accesos en vigor.'));
    const r = await TM.modal({ title: 'Conceder acceso', sub: agentName + ' · ' + (TM.projectName(q.project_id) || ''), wide: !q.exists, enter: false, body,
      actions: [{ label: 'Conceder', primary: true, run: async () => {
        if (create) return 'create';
        if (!chosen) throw new Error('Elige la credencial (o crea una nueva)');
        await api('vault/requests/' + q.id + '/approve', { method: 'POST', body: { duration, ...(q.exists ? {} : { secret_id: chosen }) } });
        return 'ok';
      } }] });
    if (r === 'create') { const s = await createWizard(data, { request: q }); if (s) TM.toast('Credencial creada y concedida a ' + agentName, { kind: 'ok' }); return !!s; }
    if (r === 'ok') { TM.toast('Acceso concedido a ' + agentName, { kind: 'ok' }); return true; }
    return false;
  }

  /* ---------------------------------------------------------------- la pantalla */
  TM.view('credenciales', {
    title: 'Credenciales', icon: 'key', group: 'Administración', order: 42, admin: true,
    async render(root, param, ctx) {
      const { h, ui, api } = TM;
      let st;
      try { st = await api('vault/status'); } catch (e) {
        root.replaceChildren(ui.head('Credenciales'), ui.card({ body: ui.empty('El almacén de credenciales no está activo', e.message, { icon: 'lock' }) }));
        return;
      }
      const [secrets, requests, grants, audit, connectors] = await Promise.all([
        api('vault/secrets'), api('vault/requests?status=pending'), api('vault/grants').catch(() => []), api('vault/audit?limit=80').catch(() => []), api('connectors').catch(() => []),
      ]);
      const data = { secrets, connectors };
      const byId = new Map(secrets.map((s) => [s.id, s]));
      const agentName = (id) => (TM.agent(id) || {}).name || id;
      const reload = () => TM.refresh();
      const safe = (fn) => (...a) => Promise.resolve(fn(...a)).catch((er) => TM.toast(er.message, { kind: 'bad' }));

      /* acciones de una credencial */
      async function test(x) {
        const r = await api('vault/secrets/' + x.id + '/test', { method: 'POST' });
        const lines = [r.status ? 'Respuesta HTTP ' + r.status : '', r.type ? 'Tipo de clave: ' + r.type : '', r.fingerprint ? 'Huella: ' + r.fingerprint : '', r.expires_in ? 'Token válido ' + Math.round(r.expires_in / 60) + ' min' : '', r.scope ? 'Permisos: ' + r.scope : '', r.error || '', r.note || ''].filter(Boolean);
        await TM.modal({ title: r.ok === true ? 'Funciona' : r.ok === false ? 'No funciona' : 'Sin prueba automática', sub: x.display.label, cancel: false,
          body: h('div', { class: 'col' },
            ui.notice(r.ok === true ? 'La credencial responde bien.' : r.ok === false ? 'La prueba ha fallado.' : 'Este tipo no se puede comprobar solo.', r.ok === true ? 'ok' : r.ok === false ? 'bad' : '', { icon: r.ok === true ? 'check' : r.ok === false ? 'x' : 'spark' }),
            lines.length ? h('div', { class: 'selectable mono adm-pre' }, lines.join('\n')) : null,
            r.warning ? ui.notice(r.warning, 'warn') : null) });
        reload();
      }
      async function rotate(x) {
        const known = (ROTATE_FIELDS[x.type] || []).length ? ROTATE_FIELDS[x.type] : (x.env_map || []).filter((m) => m.field).map((m) => [m.field, m.field]);
        const inputs = known.map(([f, label]) => [f, masked(label + ' nuevo', { multiline: /private_key|certificate/.test(f) })]);
        const reason = ui.input({ placeholder: 'Por ejemplo: rotación trimestral' });
        const ok = await TM.modal({ title: 'Rotar valor', sub: x.display.label + ' · versión ' + x.version + ' → ' + (x.version + 1) + '. Se guardan las últimas 5 versiones.', enter: false,
          body: h('div', { class: 'form' },
            inputs.length ? inputs.map(([f, w]) => ui.field((known.find((k) => k[0] === f) || [])[1] || f, w)) : ui.notice('Esta credencial no tiene valores que rotar.', ''),
            h('div', { class: 'muted small' }, 'Rellena solo lo que cambia; lo demás se queda como está.'),
            ui.field('Motivo', reason, 'Queda en el registro.')),
          actions: [{ label: 'Rotar', primary: true, run: async () => {
            const f = {};
            for (const [k, w] of inputs) if (w.input.value.trim()) f[k] = w.input.value.trim();
            if (!Object.keys(f).length) throw new Error('Escribe al menos un valor nuevo');
            await api('vault/secrets/' + x.id + '/value', { method: 'PUT', body: { fields: f, reason: reason.value.trim() } });
            return true;
          } }] });
        if (ok) { TM.toast(x.display.label + ': valor rotado', { kind: 'ok' }); reload(); }
      }
      async function edit(x) { if (await advancedEditor(x, data)) { TM.toast('Guardado', { kind: 'ok' }); reload(); } }
      async function toggle(x) {
        await api('vault/secrets/' + x.id, { method: 'PATCH', body: { enabled: !x.enabled } });
        TM.toast(x.display.label + (x.enabled ? ': desactivada, nadie la recibe' : ': activa otra vez'), { kind: 'ok' }); reload();
      }
      async function reveal(x) {
        const reason = await TM.ask('Motivo', { title: 'Ver el valor de ' + x.display.label, sub: 'Queda en el registro con tu nombre y el motivo.', placeholder: 'Por qué necesitas verlo', ok: 'Ver el valor' });
        if (!reason) return;
        const r = await api('vault/secrets/' + x.id + '/reveal', { method: 'POST', body: { reason } });
        await TM.modal({ title: x.display.label, sub: 'Cierra esta ventana en cuanto termines.', cancel: false, wide: true,
          body: h('div', { class: 'col adm-reveal' }, Object.entries(r.fields || {}).map(([k, v]) => h('div', { class: 'adm-reveal-row' },
            h('div', { class: 'row' }, h('b', { class: 'grow mono' }, k), ui.btn('Copiar', { small: true, ghost: true, icon: 'copy', onclick: async () => { try { await navigator.clipboard.writeText(String(v)); TM.toast('Copiado', { kind: 'ok' }); } catch { TM.toast('No se ha podido copiar', { kind: 'bad' }); } } })),
            h('pre', { class: 'selectable adm-pre' }, String(v))))),
          actions: [{ label: 'Cerrar', primary: true, run: () => true }] });
        reload();
      }
      async function del(x) {
        if (!(await TM.confirm('Se borran la credencial y todas sus versiones. Los agentes dejarán de recibirla. No se puede deshacer.', { title: '¿Borrar ' + x.display.label + '?', ok: 'Borrar', danger: true }))) return;
        await api('vault/secrets/' + x.id, { method: 'DELETE' });
        TM.toast('Credencial borrada', { kind: 'ok' }); reload();
      }
      async function reject(r) {
        const note = await TM.ask('Motivo (opcional)', { title: 'Rechazar la petición', sub: agentName(r.agent_id) + ' · ' + r.wanted_label, required: false, ok: 'Rechazar' });
        if (note === null) return;
        await api('vault/requests/' + r.id + '/reject', { method: 'POST', body: { note } });
        TM.toast('Petición rechazada', { kind: 'ok' }); reload();
      }
      async function revoke(g) {
        const s = byId.get(g.secret_id);
        if (!(await TM.confirm('El agente dejará de recibir «' + (s ? s.display.label : g.secret_name) + '» en cuanto termine lo que esté haciendo.', { title: '¿Retirar el acceso?', ok: 'Retirar', danger: true }))) return;
        await api('vault/grants/' + g.id, { method: 'DELETE' });
        TM.toast('Acceso retirado', { kind: 'ok' }); reload();
      }

      /* lo que piden los agentes */
      const reqBox = requests.length ? h('div', { class: 'col' },
        ui.section('Lo que piden los agentes', ui.badge(String(requests.length), 'warn'), 'Cada petición también está en la Bandeja. Decide aquí o allí.'),
        requests.map((r) => h('div', { class: 'card cr-req' },
          ui.avatar(r.agent_id),
          h('div', { class: 'col grow', style: 'gap:4px;min-width:0' },
            h('div', null, h('b', null, agentName(r.agent_id)), ' pide ', h('b', null, r.wanted_label)),
            r.reason_short ? h('div', { class: 'muted' }, r.reason_short) : null,
            h('div', { class: 'row wrap', style: 'gap:6px' },
              r.exists ? tag('La credencial existe', 'ok') : r.suggestions[0] && r.suggestions[0].score >= 6 ? tag('Encaja con ' + r.suggestions[0].label, 'ac') : tag('Todavía no existe', 'warn'),
              r.ticket ? tag('Tarea: ' + r.ticket.title) : null, r.project ? tag(r.project.name) : null, tag(TM.ago(r.created_at)))),
          h('div', { class: 'row cr-req-acts' },
            ui.btn('Rechazar', { small: true, ghost: true, onclick: safe(() => reject(r)) }),
            r.exists ? null : ui.btn('Crear credencial', { small: true, onclick: safe(async () => { if (await createWizard(data, { request: r })) reload(); }) }),
            ui.btn('Conceder', { small: true, primary: true, icon: 'check', onclick: safe(async () => { if (await grantModal(r, data)) reload(); }) }))))) : null;

      /* inicios de sesión que hay que repetir */
      const reauth = secrets.filter((s) => s.oauth && s.oauth.status === 'reauth');
      const reauthBox = reauth.length ? h('div', { class: 'col' }, reauth.map((s) => ui.notice(
        h('span', null, h('b', null, 'Hay que volver a iniciar sesión en ' + s.display.service_label), ' · los agentes no reciben «' + s.display.label + '» hasta que entres otra vez.'),
        'bad', { icon: 'lock', action: ui.btn('Iniciar sesión', { small: true, primary: true, onclick: safe(() => signIn(s)) }) }))) : null;

      /* resumen */
      const problems = secrets.filter((s) => ['failing', 'expired', 'login', 'expiring'].includes(s.status.id));
      const never = secrets.filter((s) => s.status.id === 'never');
      const summary = h('div', { class: 'cr-summary' },
        h('span', null, h('b', null, String(secrets.length)), secrets.length === 1 ? ' credencial' : ' credenciales'),
        h('span', { class: requests.length ? 'warn' : '' }, h('b', null, String(requests.length)), requests.length === 1 ? ' petición' : ' peticiones'),
        h('span', { class: problems.length ? 'bad' : '' }, h('b', null, String(problems.length)), ' con algo que revisar'),
        h('span', null, h('b', null, String(never.length)), ' sin usar todavía'));

      /* buscar y filtrar */
      const groupsAll = new Map();
      for (const s of secrets) { const k = s.display.service_label; groupsAll.set(k, (groupsAll.get(k) || 0) + 1); }
      let svc = 'all';
      let flt = 'all';
      const q = ui.input({ placeholder: 'Buscar: servicio, nombre, agente…', oninput: () => paintList() });
      const svcChips = ui.chips([{ id: 'all', label: 'Todos los servicios' }, ...[...groupsAll.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'es')).map(([k, n]) => ({ id: k, label: k + ' · ' + n }))], 'all', (v) => { svc = v; paintList(); });
      const stChips = ui.chips([{ id: 'all', label: 'Todas' }, { id: 'problems', label: 'Con algo que revisar' }, { id: 'never', label: 'Nunca usadas' }, { id: 'ok', label: 'Bien' }, { id: 'disabled', label: 'Desactivadas' }], 'all', (v) => { flt = v; paintList(); });
      const list = h('div', { class: 'col cr-groups' });

      function usedBy(x) {
        const conns = x.connector_name ? [x.connector_name] : [];
        const agents = [...new Set([...(x.agent_ids || []), ...((x.used_by || {}).agents || [])])];
        const last = (x.used_by || {}).last_use;
        const lastText = last ? 'Último uso ' + TM.ago(last.at) + (last.actor && /^agent:/.test(last.actor) ? ' · ' + agentName(last.actor.slice(6)) : last.actor && /^system/.test(last.actor) ? ' · Teamit' : '') : x.last_used_at ? 'Último uso ' + TM.ago(x.last_used_at) : 'Nunca usada';
        return h('div', { class: 'cr-uses' },
          h('span', { class: 'cr-k' }, 'La usan'),
          conns.length || agents.length ? h('span', { class: 'row wrap', style: 'gap:6px' },
            conns.map((c) => h('span', { class: 'cr-tag' }, TM.icon('plug', 12), c)),
            agents.slice(0, 6).map((a) => h('span', { class: 'cr-who', title: agentName(a) }, ui.avatar(a, 'sm'), agentName(a))),
            agents.length > 6 ? tag('+' + (agents.length - 6)) : null)
            : h('span', { class: 'muted' }, x.agent_ids && x.agent_ids.length ? '' : 'Cualquier agente que la necesite'),
          h('span', { class: 'muted small cr-last' }, lastText));
      }
      function oauthLine(x) {
        const o = x.oauth;
        if (!o) return null;
        const who = (o.account && (o.account.username || o.account.name)) || '';
        const text = o.status === 'ok' ? 'Sesión iniciada' + (who ? ' como ' + who : '') + (o.token_expires_at ? ' · token hasta ' + new Date(o.token_expires_at).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : '')
          : o.status === 'reauth' ? 'El proveedor ya no acepta la sesión' + (who ? ' de ' + who : '') + '. Vuelve a entrar.' : 'Todavía no has iniciado sesión.';
        return h('div', { class: 'cr-oauth' + (o.status === 'ok' ? '' : ' ' + (o.status === 'reauth' ? 'bad' : 'warn')) }, TM.icon(o.status === 'ok' ? 'check' : 'lock', 14), h('span', { class: 'grow' }, text),
          ui.btn(o.status === 'ok' ? 'Volver a iniciar sesión' : 'Iniciar sesión', { small: true, primary: o.status !== 'ok', ghost: o.status === 'ok', onclick: safe(() => signIn(x)) }));
      }
      function card(x) {
        const d = x.display;
        const scope = [x.scope === 'global' ? 'Todos los proyectos' : TM.projectName(x.project_id), x.connector_name ? 'Conector ' + x.connector_name : '', (x.agent_ids || []).length ? 'Solo ' + x.agent_ids.length + (x.agent_ids.length === 1 ? ' agente' : ' agentes') : ''].filter(Boolean).join(' · ');
        return h('div', { class: 'card cr-card' + (x.enabled ? '' : ' off') },
          h('div', { class: 'cr-top' },
            h('div', { class: 'col grow', style: 'gap:1px;min-width:0' }, h('b', { class: 'cr-label' }, d.what ? d.what.charAt(0).toUpperCase() + d.what.slice(1) : d.label), h('span', { class: 'mono muted small selectable ellipsis', title: x.name }, x.name)),
            tag(x.status.label, x.status.tone)),
          x.description && x.description !== d.label ? h('div', { class: 'muted small cr-desc' }, x.description) : null,
          h('div', { class: 'row wrap cr-tags' }, tag(TYPE_NAME[x.type] || x.type), tag(scope), tag(x.level === 'write' ? 'Leer y cambiar' : 'Solo leer', x.level === 'write' ? 'ac' : ''),
            x.expires_at ? tag((x.expires_at < Date.now() ? 'Caducó ' : 'Caduca ') + TM.date(x.expires_at), x.expired ? 'bad' : x.expiring_soon ? 'warn' : '') : null),
          oauthLine(x),
          usedBy(x),
          h('div', { class: 'row cr-acts' },
            ui.btn('Probar', { small: true, ghost: true, onclick: safe(() => test(x)) }),
            ui.btn('Rotar valor', { small: true, ghost: true, onclick: safe(() => rotate(x)) }),
            ui.btn('Editar acceso', { small: true, ghost: true, onclick: safe(() => edit(x)) }),
            h('span', { class: 'grow' }),
            ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, [
              { label: x.enabled ? 'Desactivar' : 'Activar', icon: x.enabled ? 'stop' : 'play', run: safe(() => toggle(x)) },
              st.reveal_enabled ? { label: 'Ver el valor', icon: 'eye', run: safe(() => reveal(x)) } : null,
              '-',
              { label: 'Borrar', icon: 'trash', danger: true, run: safe(() => del(x)) },
            ].filter(Boolean)) })));
      }
      const PROBLEM = new Set(['failing', 'expired', 'login', 'expiring']);
      function paintList() {
        const t = fold(q.value.trim());
        const shown = secrets.filter((x) => (svc === 'all' || x.display.service_label === svc)
          && (flt === 'all' || (flt === 'problems' && PROBLEM.has(x.status.id)) || (flt === 'never' && x.status.id === 'never') || (flt === 'ok' && x.status.id === 'ok') || (flt === 'disabled' && !x.enabled))
          && (!t || fold([x.name, x.description, x.display.label, x.type, TYPE_NAME[x.type], x.connector_name, ...(x.agent_ids || []).map(agentName), ...((x.used_by || {}).agents || []).map(agentName)].join(' ')).includes(t)));
        if (!secrets.length) {
          list.replaceChildren(ui.card({ body: ui.empty('Todavía no hay credenciales', 'Una credencial es una contraseña, clave o inicio de sesión que Teamit guarda cifrado y entrega a los agentes cuando la necesitan.', { icon: 'key', action: ui.btn('Nueva credencial', { primary: true, icon: 'plus', onclick: newOne }) }) }));
          return;
        }
        if (!shown.length) { list.replaceChildren(ui.card({ body: ui.empty('Ninguna coincide', 'Prueba con otra búsqueda o quita algún filtro.', { icon: 'search' }) })); return; }
        const groups = new Map();
        for (const x of shown) { const k = x.display.service_label; if (!groups.has(k)) groups.set(k, { initials: x.display.initials, items: [] }); groups.get(k).items.push(x); }
        const ordered = [...groups.entries()].sort((a, b) => {
          const pa = a[1].items.some((x) => PROBLEM.has(x.status.id)) ? 0 : 1; const pb = b[1].items.some((x) => PROBLEM.has(x.status.id)) ? 0 : 1;
          return pa - pb || a[0].localeCompare(b[0], 'es');
        });
        list.replaceChildren(...ordered.map(([k, g]) => h('section', { class: 'cr-group' },
          h('div', { class: 'cr-group-h' }, ini(g.initials), h('b', null, k), h('span', { class: 'muted small' }, g.items.length + (g.items.length === 1 ? ' credencial' : ' credenciales'))),
          h('div', { class: 'cr-grid' }, g.items.sort((a, b) => a.display.label.localeCompare(b.display.label, 'es')).map(card)))));
      }
      async function newOne() { const s = await createWizard(data); if (s) { TM.toast('Credencial guardada', { kind: 'ok' }); reload(); } }
      async function connectMs() { const s = await connectWizard(data); if (s) { TM.toast('Microsoft 365 conectado', { kind: 'ok' }); reload(); } }
      paintList();

      /* accesos en vigor */
      const grantBox = grants.length ? ui.card({ title: 'Accesos en vigor', icon: 'clock', sub: 'Lo que has concedido a los agentes al responder a sus peticiones.', body: h('div', { class: 'list' }, grants.map((g) => {
        const s = byId.get(g.secret_id);
        return h('div', { class: 'li' },
          g.agent_id ? ui.avatar(g.agent_id, 'sm') : TM.icon('users', 16),
          h('div', { class: 'grow' }, h('b', null, s ? s.display.label : g.secret_name), h('span', { class: 'muted' }, ' · ' + (g.agent_id ? agentName(g.agent_id) : 'cualquier agente') + (g.project_id ? ' · ' + TM.projectName(g.project_id) : ''))),
          h('span', { class: 'muted small' }, g.forever ? 'sin fecha de fin' : 'hasta ' + TM.datetime(g.expires_at)),
          ui.btn('Retirar', { small: true, ghost: true, onclick: safe(() => revoke(g)) }));
      })) }) : null;

      /* registro y almacén */
      const auditBody = h('div', { class: 'adm-audit' });
      let auditOpen = false;
      const auditToggle = ui.btn('Ver', { small: true, ghost: true, icon: 'down', onclick: () => {
        auditOpen = !auditOpen; auditToggle.lastChild.textContent = auditOpen ? 'Ocultar' : 'Ver';
        auditBody.replaceChildren(auditOpen ? (audit.length ? ui.table([
          { label: 'Cuándo', width: '150px', render: (e) => h('span', { class: 'muted' }, TM.datetime(e.at)) },
          { label: 'Quién', width: '160px', render: (e) => actorText(e.actor) },
          { label: 'Qué', render: (e) => VAULT_ACTION[e.action] || e.action },
          { label: 'Credencial', render: (e) => { const s = e.secret_id && byId.get(e.secret_id); return s ? s.display.label : h('span', { class: 'mono' }, e.secret_name || '—'); } },
        ], audit) : h('div', { class: 'muted' }, 'Sin movimientos todavía.')) : '');
      } });
      const store = h('div', { class: 'muted small cr-store' }, TM.icon('lock', 13), ' Clave maestra: ' + (st.source || '—') + ' · id ' + (st.kid || '—') + ' · ver valores ' + (st.reveal_enabled ? 'activado' : 'desactivado'));

      root.replaceChildren(
        ui.head('Credenciales', 'Contraseñas, claves e inicios de sesión que usan los agentes. Se guardan cifradas; los agentes las reciben cuando las necesitan y nunca las ven escritas.',
          h('div', { class: 'row', style: 'gap:8px' },
            ui.btn('Conectar Microsoft 365', { icon: 'globe', onclick: safe(connectMs) }),
            ui.btn('Nueva credencial', { primary: true, icon: 'plus', onclick: safe(newOne) }))),
        h('div', { class: 'adm cr' },
          summary,
          (st.warnings || []).map((w) => ui.notice(w, 'warn', { icon: 'shield' })),
          reauthBox, reqBox,
          h('div', { class: 'col cr-filter' }, h('div', { class: 'row wrap', style: 'gap:12px' }, h('div', { class: 'cr-search' }, q), stChips), svcChips),
          list,
          grantBox,
          ui.card({ title: 'Registro de accesos', icon: 'activity', sub: 'Quién ha creado, usado, probado o visto cada credencial.', right: auditToggle, body: auditBody }),
          store),
      );

      // Venir desde la Bandeja: conceder, crear para una petición o volver a iniciar sesión.
      const [what, id, sub] = String(param || '').split('/');
      if (what && id) {
        history.replaceState(null, '', '#/credenciales');
        if (what === 'peticion') {
          const r = requests.find((x) => x.id === id);
          if (!r) TM.toast('Esa petición ya está resuelta', { kind: 'ok' });
          else if (sub === 'crear') safe(async () => { if (await createWizard(data, { request: r })) reload(); })();
          else safe(async () => { if (await grantModal(r, data)) reload(); })();
        } else if (what === 'entrar' && byId.get(id)) safe(() => signIn(byId.get(id)))();
      }
      ctx.onChange(() => { if (!document.querySelector('.modal-wrap') && !root.querySelector('input:focus')) TM.refresh(); });
    },
  });
})();
