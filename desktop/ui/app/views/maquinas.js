// Máquinas: el laboratorio en Proxmox. Hipótesis que un agente comprueba en una máquina de prueba, las máquinas vivas
// y, para administración, la conexión guiada con Proxmox y la política completa.
TM.view('maquinas', {
  title: 'Máquinas', icon: 'vm', group: 'Trabajo', order: 16,
  async render(root, _param, ctx) {
    const { h, ui, api, icon } = TM;
    const p = TM.project();
    const head = ui.head('Máquinas', 'Máquinas de prueba en tu Proxmox. Los agentes las crean, prueban lo que haga falta y las destruyen: sirve para comprobar una idea con hechos antes de tocar nada real.');
    if (!p) {
      root.replaceChildren(head, ui.card({ body: ui.empty('Elige un proyecto', 'El laboratorio se activa proyecto a proyecto. Elige uno arriba.', { icon: 'vm' }) }));
      return;
    }
    const admin = TM.isAdmin();
    const canDecide = admin || p.my_role === 'manager';
    const VMST = { pending_approval: ['Pendiente de aprobación', 'warn'], creating: ['Creándose', 'blue'], running: ['Encendida', 'ok'], stopped: ['Apagada', ''], destroying: ['Destruyéndose', 'blue'], failed: ['Fallo', 'bad'], destroyed: ['Destruida', ''], rejected: ['Rechazada', ''] };
    const VERDICT = { confirmed: ['Confirmada', 'ok'], refuted: ['Refutada', 'bad'], inconclusive: ['No concluyente', 'warn'] };
    const LVL = { ok: ['Bien', 'ok'], warn: ['Aviso', 'warn'], fail: ['Falla', 'bad'], running: ['En marcha', 'blue'] };
    const VMDEFAULT = { enabled: false, connection: 'proxmox', node: '', pool: 'teamit', bridge: 'vmbr-lab', vlan: null, storage: '', templates: [{ vmid: 9000, name: 'debian-12', os: 'linux', max_cores: 4, max_memory_mb: 8192 }, { vmid: 9100, name: 'windows-2022', os: 'windows', max_cores: 4, max_memory_mb: 8192, approval: 'required' }], quotas: { max_vms: 3, max_cores: 8, max_memory_mb: 16384, max_creates_per_run: 3, max_creates_per_day: 10, max_exec_per_run: 300 }, ttl_hours: { default: 8, max: 48 }, allow_in_plan_mode: true };
    const who = (id) => (TM.agent(id) || {}).name || id || '';
    const resultLines = (list) => h('div', { class: 'lab-results' }, (list || []).map((x) => {
      const [l, tone] = LVL[x.level] || LVL.fail;
      return h('div', { class: 'lab-res' }, ui.badge(l, tone), h('div', { class: 'grow' }, h('span', { style: 'font-weight:600' }, x.name), x.detail ? h('span', { class: 'muted' }, ' · ' + x.detail) : null));
    }));

    let pol;
    try { pol = await api('projects/' + p.id + '/vm-policy'); } catch (e) {
      root.replaceChildren(head, ui.card({ body: ui.empty('Las máquinas no están disponibles', e.status === 409 ? 'Este servidor no tiene activo el almacén de credenciales, y sin él no se puede hablar con Proxmox.' : e.message, { icon: 'vm' }) }));
      return;
    }
    const enabled = () => !!(pol.policy && pol.policy.enabled);
    if (!enabled() && !admin) {
      root.replaceChildren(head, ui.card({ body: ui.empty('El laboratorio no está activado', 'En este proyecto todavía no hay máquinas de prueba. Lo activa un administrador.', { icon: 'vm' }) }));
      return;
    }

    let tab = enabled() ? 'lab' : 'setup';
    const tabsBox = h('div');
    const page = h('div', { class: 'col', style: 'gap:0' });
    const timers = [];
    let closed = false;
    const later = (fn, ms) => { if (closed) return null; const t = setTimeout(fn, ms); timers.push(t); return t; };

    /* ================= laboratorio: hipótesis y máquinas ================= */
    const hypList = h('div', { class: 'col', style: 'gap:10px' });
    const vmList = h('div', { class: 'col', style: 'gap:10px' });
    let vms = [], hyps = [];

    const live = TM.state.agents.filter((a) => !a.retired_at && a.kind !== 'sub');
    const statement = ui.textarea({ rows: 2, placeholder: 'Por ejemplo: nginx 1.24 arranca con nuestra configuración actual' });
    statement.maxLength = 600;
    const expected = ui.input({ placeholder: 'Por ejemplo: nginx -t termina con código 0' });
    expected.maxLength = 600;
    const agentSel = ui.select(live.map((a) => [a.id, a.name]), live.some((a) => a.id === 'sysadmin') ? 'sysadmin' : (live[0] || {}).id);
    const note = h('div', { class: 'muted small' });
    async function sendHypothesis() {
      const text = statement.value.trim();
      if (!text) { statement.focus(); throw new Error('Escribe la hipótesis que quieres comprobar'); }
      const whoId = agentSel.value;
      const r = await api('projects/' + p.id + '/lab/hypotheses', { method: 'POST', body: { statement: text, expected: expected.value.trim(), assignee_id: whoId } });
      statement.value = ''; expected.value = '';
      note.textContent = r.started ? who(whoId) + ' ya la está probando. La conclusión aparecerá aquí.' : 'Tarea creada; todavía no ha empezado' + (r.waiting ? ' (' + r.waiting + ')' : '') + '.';
      TM.toast('Hipótesis enviada', { kind: 'ok' });
      await loadLists();
    }
    const hypForm = ui.card({ title: 'Validar una hipótesis', icon: 'spark', sub: 'Escribe lo que crees que pasa. Un agente lo prueba en una máquina del laboratorio y contesta con la prueba, la evidencia y una conclusión.',
      body: h('div', { class: 'form' },
        ui.field('Hipótesis', statement),
        h('div', { class: 'lab-grid' }, ui.field('Qué esperas ver si es cierta (opcional)', expected), ui.field('Quién la prueba', agentSel)),
        h('div', { class: 'row' }, ui.btn('Validar', { primary: true, icon: 'play', onclick: sendHypothesis }), note)) });

    function drawHyps() {
      if (!hyps.length) { hypList.replaceChildren(h('div', { class: 'muted small', style: 'padding:4px 2px' }, 'Todavía no hay hipótesis en este proyecto.')); return; }
      hypList.replaceChildren(...hyps.map((x) => {
        const r = x.result;
        const [label, tone] = r ? (VERDICT[r.verdict] || [r.verdict, '']) : !x.ticket_status ? ['Tarea borrada', ''] : x.ticket_status === 'done' ? ['Sin conclusión', ''] : ['En curso', 'blue'];
        return ui.card({ class: 'lab-hyp', body: h('div', { class: 'col', style: 'gap:8px' },
          h('div', { class: 'row', style: 'align-items:flex-start' },
            h('div', { class: 'grow' }, h('div', { style: 'font-weight:620;font-size:14px' }, x.statement), x.expected ? h('div', { class: 'muted small' }, 'Se espera: ' + x.expected) : null),
            ui.badge(label, tone, { dot: !r && x.ticket_status && x.ticket_status !== 'done' })),
          r && r.reason ? h('div', null, r.reason) : null,
          r && r.evidence ? h('div', { class: 'lab-evidence selectable' }, h('span', { class: 'lbl' }, 'Evidencia '), r.evidence) : null,
          h('div', { class: 'row' }, ui.avatar(x.assignee_id, 'sm'), h('span', { class: 'muted small grow' }, who(x.assignee_id) + ' · ' + TM.ago(x.created_at)),
            x.ticket_status ? ui.btn('Ver el trabajo', { small: true, ghost: true, icon: 'board', onclick: () => TM.go('tablero', x.ticket_id) }) : null)) });
      }));
    }

    async function vmAction(v, action) {
      let body = {};
      if (action === 'destroy' && !await TM.confirm('Se borra con su disco y no se puede recuperar.', { title: '¿Destruir ' + v.name + '?', ok: 'Destruir', danger: true })) return;
      if (action === 'approve' && !await TM.confirm(v.os + ', ' + v.cores + ' CPU, ' + v.memory_mb + ' MB' + (v.purpose ? '. Para: ' + v.purpose : '') + '.', { title: '¿Aprobar la creación de ' + v.name + '?', ok: 'Aprobar' })) return;
      if (action === 'reject') { const r = await TM.ask('Motivo del rechazo', { title: 'Rechazar ' + v.name, required: false, placeholder: 'Opcional', ok: 'Rechazar' }); if (r === null) return; body = { reason: r || 'Rechazada' }; }
      if (action === 'extend') { const r = await TM.ask('Horas de más', { title: 'Ampliar ' + v.name, value: '4', type: 'number', ok: 'Ampliar' }); if (!r) return; const n = Number(r); if (!n || n < 1) throw new Error('Indica un número de horas'); body = { hours: n }; }
      await api('vms/' + v.id + '/' + action, { method: 'POST', body });
      TM.toast({ approve: 'Máquina aprobada', reject: 'Petición rechazada', extend: 'Caducidad ampliada', destroy: 'Destruyendo la máquina' }[action], { kind: 'ok' });
      await loadLists();
    }
    function vmDetail(v) {
      TM.drawer({
        title: v.name, sub: (VMST[v.status] || [v.status])[0] + ' · ' + v.template + ' (' + v.os + ')',
        render(b) {
          b.append(ui.loading());
          api('vms/' + v.id).then((d) => {
            const cmds = d.commands || [];
            b.replaceChildren(
              ui.kv([['Estado', ui.badge(...(VMST[d.status] || [d.status, '']), { dot: true })], ['Plantilla', d.template + ' (' + d.os + ')'], ['Recursos', d.cores + ' CPU · ' + d.memory_mb + ' MB'], d.ip ? ['Dirección', h('span', { class: 'mono selectable' }, d.ip)] : null,
                d.purpose ? ['Para qué', d.purpose] : null, d.agent_id ? ['Quién la pidió', who(d.agent_id)] : null, ['Creada', TM.datetime(d.created_at)], d.expires_at ? ['Caduca', TM.datetime(d.expires_at)] : null, d.last_error ? ['Último error', h('span', { style: 'color:var(--bad)' }, d.last_error)] : null]),
              ui.section('Historial de órdenes', ui.badge(String(cmds.length))),
              cmds.length ? h('div', { class: 'lab-cmds' }, cmds.map((c) => h('div', { class: 'lab-cmd' },
                h('div', { class: 'row', style: 'gap:8px' }, h('span', { class: 'muted small' }, new Date(c.at).toLocaleTimeString('es-ES')), ui.badge(c.kind),
                  c.error ? ui.badge('error', 'bad') : c.exit_code != null ? ui.badge('código ' + c.exit_code, c.exit_code === 0 ? 'ok' : 'warn') : null,
                  c.duration_ms != null ? h('span', { class: 'muted small' }, (c.duration_ms / 1000).toFixed(1) + ' s') : null),
                h('pre', { class: 'lab-pre selectable' }, c.command),
                c.error ? h('div', { class: 'small', style: 'color:var(--bad)' }, c.error) : null))) : h('div', { class: 'muted' }, 'Sin órdenes todavía.'));
          }).catch((e) => b.replaceChildren(ui.notice(e.message, 'bad')));
        },
      });
    }
    function drawVms() {
      if (!vms.length) { vmList.replaceChildren(ui.card({ body: ui.empty('Ahora no hay ninguna máquina', 'Los agentes las crean cuando necesitan probar algo y las destruyen al terminar.', { icon: 'vm' }) })); return; }
      vmList.replaceChildren(...vms.map((v) => {
        const [label, tone] = VMST[v.status] || [v.status, ''];
        const live = ['running', 'stopped'].includes(v.status);
        const acts = [ui.btn('Historial', { small: true, ghost: true, icon: 'clock', onclick: () => vmDetail(v) })];
        if (canDecide && v.status === 'pending_approval') acts.push(ui.btn('Rechazar', { small: true, ghost: true, onclick: () => vmAction(v, 'reject') }), ui.btn('Aprobar', { small: true, primary: true, onclick: () => vmAction(v, 'approve') }));
        if (canDecide && live) acts.push(ui.btn('Ampliar', { small: true, onclick: () => vmAction(v, 'extend') }), ui.btn('Destruir', { small: true, danger: true, onclick: () => vmAction(v, 'destroy') }));
        return h('div', { class: 'card lab-vm' + (v.status === 'pending_approval' ? ' pend' : '') },
          h('div', { class: 'lab-vm-ic st-' + v.status }, icon('vm', 18)),
          h('div', { class: 'grow' },
            h('div', { class: 'row wrap', style: 'gap:8px' }, h('b', { class: 'selectable' }, v.name), ui.badge(label, tone, { dot: true }),
              ['creating', 'destroying'].includes(v.status) ? h('span', { class: 'spinner', style: 'width:12px;height:12px' }) : null),
            h('div', { class: 'muted small' }, [v.template + ' (' + v.os + ')', v.cores + ' CPU', v.memory_mb + ' MB', v.ip, v.expires_at && live ? 'caduca ' + TM.datetime(v.expires_at) : ''].filter(Boolean).join(' · ')),
            v.purpose ? h('div', { class: 'small', style: 'margin-top:4px;color:var(--tx2)' }, v.purpose) : null,
            v.last_error ? h('div', { class: 'small', style: 'margin-top:4px;color:var(--bad)' }, v.last_error) : null),
          h('div', { class: 'row wrap end', style: 'gap:6px' }, acts));
      }));
    }
    async function loadLists() {
      if (!enabled()) return;
      const [hy, vm] = await Promise.all([api('projects/' + p.id + '/lab/hypotheses').catch(() => ({ hypotheses: [] })), api('vms?project_id=' + encodeURIComponent(p.id))]);
      hyps = hy.hypotheses || []; vms = vm;
      drawHyps(); drawVms();
    }
    function labPage() {
      return h('div', { class: 'lab-cols' },
        h('div', null, hypForm, ui.section('Hipótesis', null, 'Lo que se ha pedido comprobar y en qué ha quedado'), hypList),
        h('div', null, ui.section('Máquinas', ui.btn('Actualizar', { small: true, ghost: true, icon: 'refresh', onclick: loadLists }), 'Ahora en Proxmox para este proyecto'), vmList));
    }

    /* ================= conexión con Proxmox (administración) ================= */
    // Lo que se rellena en el asistente vive aquí: los refrescos no borran lo escrito.
    const s = { saved: [], found: null, pick: null, cert: null, certOk: false, unfold: {}, url: '', tokenId: '', secret: '', sPool: '', sTemplates: '', sStorage: '', sBridge: '', script: '', check: null, test: null, testTpl: '', busy: false, pollT: null };
    const setupBox = h('div', { class: 'col lab-steps' });
    const testBox = h('div');
    const policyText = ui.textarea({ code: true, rows: 16 });
    const policyOut = h('div');
    const labConn = () => (s.saved.includes(pol.policy.connection) ? pol.policy.connection : null);

    async function labStart() {
      // Solo los nombres de las conexiones guardadas: el almacén nunca devuelve secretos.
      s.saved = (pol.connections || []).map((c) => c.name);
      try { s.saved = (await api('vault/secrets')).filter((x) => x.type === 'proxmox').map((x) => x.name); } catch { /* se queda con lo que dice la política */ }
      try { s.test = (await api('projects/' + p.id + '/lab/test')).test; } catch { /* sin prueba */ }
      drawLab();
      if (s.test && s.test.running) labPoll();
    }
    async function labRun(fn) {
      if (s.busy) return;
      s.busy = true; drawLab();
      try { await fn(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
      s.busy = false; drawLab();
    }
    function labDefaults(pp, f) {
      const known = new Map(pp.templates.map((t) => [t.vmid, t]));
      const tpl = {};
      for (const t of f.templates) {
        const k = known.get(t.vmid);
        tpl[t.vmid] = { on: k ? true : !pp.enabled && t.agent !== false, os: k ? k.os : t.os_known ? t.os : '', approval: k ? k.approval === 'required' : t.os === 'windows' };
      }
      const isolated = f.bridges.find((b) => !b.main_network);
      return {
        node: f.node || '',
        pool: f.pools.includes(pp.pool) ? pp.pool : f.pools[0] || '',
        bridge: f.bridges.some((b) => b.iface === pp.bridge) || (pp.enabled && pp.bridge) ? pp.bridge : isolated ? isolated.iface : '',
        vlan: pp.vlan || '',
        storage: pp.storage && f.storages.some((x) => x.storage === pp.storage) ? pp.storage : '',
        tpl,
      };
    }
    const labScript = () => labRun(async () => {
      const templates = s.sTemplates.split(/[\s,;]+/).filter(Boolean);
      s.script = (await api('lab/proxmox/script', { method: 'POST', body: { pool: s.sPool.trim(), storage: s.sStorage.trim(), bridge: s.sBridge.trim(), templates } })).script;
    });
    const labProbe = () => labRun(async () => {
      s.cert = null; s.certOk = false;
      const r = await api('lab/proxmox/probe', { method: 'POST', body: { url: s.url } });
      s.url = r.url; s.cert = r;
    });
    const labConnect = () => labRun(async () => {
      const r = await api('lab/proxmox/connect', { method: 'POST', body: { url: s.url, token_id: s.tokenId.trim(), secret: s.secret.trim(), fingerprint: s.cert.trusted ? '' : s.cert.fingerprint, name: pol.policy.connection || 'proxmox' } });
      s.secret = ''; s.found = r; s.pick = null; s.unfold = { 3: true }; s.check = null;
      if (!s.saved.includes(r.connection)) s.saved.push(r.connection);
      TM.toast(r.replaced ? 'Conexión sustituida' : 'Conexión guardada', { kind: 'ok' });
    });
    const labDiscover = (node) => labRun(async () => {
      s.found = await api('lab/proxmox/discover', { method: 'POST', body: { connection: labConn(), ...(node ? { node } : {}) } });
      s.pick = null; s.unfold[3] = true;
    });
    const labSave = () => labRun(async () => {
      const f = s.found, k = s.pick, pp = pol.policy;
      const old = new Map(pp.templates.map((t) => [t.vmid, t]));
      const chosen = f.templates.filter((t) => k.tpl[t.vmid].on);
      if (!chosen.length) throw new Error('Elige al menos una plantilla');
      const noOs = chosen.find((t) => !k.tpl[t.vmid].os);
      if (noOs) throw new Error('Indica si la plantilla ' + noOs.name + ' es Linux o Windows');
      const templates = chosen.map((t) => ({ ...(old.get(t.vmid) || {}), vmid: t.vmid, name: (old.get(t.vmid) || t).name, os: k.tpl[t.vmid].os, approval: k.tpl[t.vmid].approval ? 'required' : 'auto' }));
      const body = { ...pp, enabled: true, connection: labConn() || pp.connection, node: k.node || f.node, pool: k.pool, bridge: String(k.bridge).trim(), vlan: k.vlan === '' ? null : Number(k.vlan), storage: k.storage || null, templates };
      const wasOn = pp.enabled;
      pol = { ...pol, ...(await api('projects/' + p.id + '/vm-policy', { method: 'PUT', body })) };
      s.unfold = {}; s.check = null; s.pick = null;
      TM.toast(wasOn ? 'Cambios guardados' : 'Laboratorio activado', { kind: 'ok' });
      fillPolicy(true);
      drawIntro(); drawTabs();
      loadLists().catch(() => {});
    });
    const labCheck = () => labRun(async () => { s.check = await api('projects/' + p.id + '/vm-policy/test', { method: 'POST', body: {} }); });
    async function labTest() {
      if (!await TM.confirm('Se crea una máquina de prueba en Proxmox, se usa un momento y se destruye. Puede tardar unos minutos.', { title: 'Prueba completa', ok: 'Empezar' })) return;
      await labRun(async () => { s.test = (await api('projects/' + p.id + '/lab/test', { method: 'POST', body: s.testTpl ? { template: s.testTpl } : {} })).test; });
      labPoll();
    }
    function labPoll() {
      clearTimeout(s.pollT);
      s.pollT = later(async () => {
        try { s.test = (await api('projects/' + p.id + '/lab/test')).test; } catch { /* se reintenta */ }
        if (closed) return;
        if (s.test && s.test.running) { drawLabTest(); labPoll(); } else { drawLab(); loadLists().catch(() => {}); }
      }, 2000);
    }
    function drawLabTest() {
      const t = s.test;
      if (!t) { testBox.replaceChildren(); return; }
      testBox.replaceChildren(h('div', { class: 'lab-log' },
        h('div', { class: 'row', style: 'gap:8px' },
          t.running ? h('span', { class: 'spinner', style: 'width:13px;height:13px' }) : icon(t.ok ? 'check' : 'x', 15),
          h('b', { style: 'color:' + (t.running ? 'var(--tx2)' : t.ok ? 'var(--ok)' : 'var(--bad)') }, t.running ? 'Prueba en marcha…' : t.ok ? 'Prueba superada: el laboratorio funciona de principio a fin.' : 'La prueba no ha salido bien.'),
          h('span', { class: 'muted small' }, TM.datetime(t.finished_at || t.started_at) + (t.template ? ' · plantilla ' + t.template : ''))),
        resultLines(t.steps)));
    }

    function drawLab() {
      const pp = pol.policy, conn = labConn(), f = s.found;
      const bind = (key, o = {}) => { const n = ui.input({ placeholder: o.placeholder, type: o.type, oninput: (e) => { s[key] = e.target.value; if (o.after) o.after(); } }); n.value = s[key]; return n; };
      const warn = (text) => ui.notice(text, 'warn', { icon: 'flag' });
      const check = (on, onchange, text) => { const c = h('input', { type: 'checkbox' }); c.checked = !!on; c.onchange = () => onchange(c.checked); return h('label', { class: 'check' }, c, text); };
      const step = (n, title, { done = false, wait = '', fold = '' } = {}, kids = []) => {
        const folded = !wait && fold && !s.unfold[n];
        return h('div', { class: 'lab-step' + (done ? ' done' : '') + (wait || folded ? ' off' : '') },
          h('div', { class: 'lab-step-h' }, h('span', { class: 'lab-num' }, done ? icon('check', 13, 2.4) : String(n)), h('h3', null, title),
            wait ? h('span', { class: 'muted small' }, wait) : null,
            folded ? h('span', { class: 'muted small ellipsis grow' }, fold) : h('span', { class: 'grow' }),
            folded ? ui.btn('Cambiar', { small: true, ghost: true, onclick: () => { s.unfold[n] = true; if (n === 3 && !s.found) labDiscover(); else drawLab(); } }) : null),
          wait || folded ? null : h('div', { class: 'lab-step-b' }, kids));
      };

      // 1. Preparar Proxmox: un guion que crea el pool, el usuario, los permisos justos y el token.
      const one = step(1, 'Preparar Proxmox', { done: !!conn, fold: conn ? 'hecho' : '' }, [
        h('p', { class: 'muted' }, 'Teamit entra en Proxmox con un token que solo puede tocar un pool de pruebas. Si aún no lo tienes, este guion crea el pool, el usuario, los permisos justos y el token. Se ejecuta una vez en la consola del servidor Proxmox, como root. Es corto: léelo antes de lanzarlo.'),
        h('div', { class: 'lab-grid' },
          ui.field('Pool para las máquinas de prueba', bind('sPool', { placeholder: 'teamit' })),
          ui.field('Plantillas que se podrán clonar (sus números)', bind('sTemplates', { placeholder: '9000 9100' })),
          ui.field('Almacenamiento (opcional)', bind('sStorage', { placeholder: 'local-lvm' })),
          ui.field('Red aislada (opcional)', bind('sBridge', { placeholder: 'vmbr9' }))),
        h('div', { class: 'row wrap' }, ui.btn('Generar el guion', { disabled: s.busy, onclick: labScript }), h('span', { class: 'muted small' }, '¿Sin plantillas todavía? La guía docs/proxmox.md explica cómo preparar una.')),
        s.script ? (() => { const t = ui.textarea({ code: true, rows: 10, value: s.script }); t.readOnly = true; t.spellcheck = false; return t; })() : null,
        s.script ? h('div', { class: 'row wrap' },
          ui.btn('Copiar', { small: true, icon: 'copy', onclick: () => navigator.clipboard.writeText(s.script).then(() => TM.toast('Guion copiado', { kind: 'ok' }), () => TM.toast('No se ha podido copiar: selecciónalo a mano', { kind: 'bad' })) }),
          h('span', { class: 'muted small' }, 'Al terminar enseña la dirección, el id del token, su secreto y la huella del certificado: son los datos del paso 2.')) : null,
      ]);

      // 2. Conectar: primero se mira el certificado (sin enviar nada) y después se prueba el token.
      const canConnect = s.cert && (s.cert.trusted || s.certOk) && !s.busy;
      const urlIn = ui.input({ placeholder: 'https://192.168.1.10:8006', oninput: (e) => { const had = !!s.cert; s.url = e.target.value; s.cert = null; s.certOk = false; if (had) { drawLab(); const n = setupBox.querySelector('.lab-url'); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } } } });
      urlIn.value = s.url; urlIn.classList.add('lab-url');
      const two = step(2, 'Conectar', { done: !!conn, fold: conn ? 'conexión «' + conn + '» guardada' : '' }, [
        h('p', { class: 'muted' }, conn ? 'Para cambiar de servidor o de token, vuelve a conectar: la conexión guardada se sustituye entera.' : 'Primero la dirección. Teamit mira el certificado del servidor sin enviar ninguna credencial.'),
        h('div', { class: 'row' }, urlIn, ui.btn('Ver certificado', { disabled: s.busy, onclick: labProbe })),
        ...(s.cert ? [
          h('p', null, 'Certificado de ', h('b', null, s.cert.subject || '(sin nombre)'), s.cert.expires_at ? ', válido hasta el ' + TM.date(s.cert.expires_at) : '', '. Su huella:'),
          h('div', { class: 'lab-fp selectable' }, s.cert.fingerprint),
          ...(s.cert.trusted ? [h('p', { class: 'muted' }, 'Lo firma una autoridad reconocida: no hay nada que comparar.')] : [
            h('p', { class: 'muted' }, 'Es un certificado propio, lo normal en Proxmox. Compara la huella con la del servidor: en Proxmox, tu nodo → Sistema → Certificados → pve-ssl.pem (el guion del paso 1 también la enseña al final). Si no coincide, no sigas: alguien podría estar en medio.'),
            check(s.certOk, (v) => { s.certOk = v; drawLab(); }, 'La he comparado y coincide'),
          ]),
          h('div', { class: 'lab-grid' },
            ui.field('Id del token', bind('tokenId', { placeholder: 'teamit@pve!agentes' })),
            ui.field('Secreto del token', bind('secret', { type: 'password', placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' }))),
          h('div', { class: 'row wrap' }, ui.btn('Conectar y guardar', { primary: true, disabled: !canConnect, onclick: labConnect }),
            h('span', { class: 'muted small' }, 'El secreto se guarda cifrado en Credenciales y no vuelve a salir de ahí.')),
        ] : []),
      ]);

      // 3. Dónde viven las máquinas: lo que Proxmox dice que hay, para elegir sin escribir nombres de memoria.
      const kids3 = [];
      if (!f) {
        kids3.push(h('p', { class: 'muted' }, 'Teamit pregunta a Proxmox qué nodos, pools, redes y plantillas ve el token.'),
          h('div', { class: 'row' }, ui.btn('Cargar lo que hay en Proxmox', { disabled: s.busy, icon: 'refresh', onclick: () => labDiscover() })));
      } else {
        const k = s.pick || (s.pick = labDefaults(pp, f));
        const chosenBridge = f.bridges.find((b) => b.iface === k.bridge);
        kids3.push(h('p', { class: 'muted' }, 'Proxmox ' + f.version + '. Elige dónde se crean las máquinas de este proyecto y qué plantillas pueden usar los agentes.'));
        for (const n of f.notes || []) kids3.push(warn('No se pudo consultar ' + n));
        if ((f.broad || []).length) kids3.push(warn('Este token puede más de lo necesario (' + f.broad.join(', ') + ' sobre todo el servidor). Funciona, pero es más seguro uno limitado al pool: el guion del paso 1 lo crea.'));
        if (!f.pools.length) kids3.push(warn('El token no ve ningún pool. El guion del paso 1 crea uno y le da permiso; después vuelve a cargar.'));
        const txt = (val, onv, o = {}) => { const n = ui.input({ placeholder: o.placeholder, type: o.type, min: o.min, max: o.max, oninput: (e) => onv(e.target.value) }); n.value = val ?? ''; return n; };
        kids3.push(h('div', { class: 'lab-grid' },
          f.nodes.length > 1 ? ui.field('Nodo', ui.select(f.nodes.map((n) => [n.node, n.node + (n.online ? '' : ' (apagado)')]), k.node, { onchange: (v) => labDiscover(v) })) : null,
          ui.field('Pool', f.pools.length ? ui.select(f.pools.map((x) => [x, x]), k.pool, { onchange: (v) => { k.pool = v; } }) : txt(k.pool, (v) => { k.pool = v; }, { placeholder: 'teamit' })),
          ui.field('Red de las máquinas', f.bridges.length
            ? ui.select([...(k.bridge && !chosenBridge ? [[k.bridge, k.bridge]] : []), ...(k.bridge ? [] : [['', 'Elige una red…']]), ...f.bridges.map((b) => [b.iface, b.iface + (b.comment ? ' · ' + b.comment : '') + (b.main_network ? ' · red principal del servidor' : '')])], k.bridge, { onchange: (v) => { k.bridge = v; drawLab(); } })
            : txt(k.bridge, (v) => { k.bridge = v; }, { placeholder: 'vmbr9' })),
          ui.field('VLAN (opcional)', txt(k.vlan, (v) => { k.vlan = v; }, { type: 'number', min: 1, max: 4094 })),
          ui.field('Almacenamiento de los discos', ui.select([['', 'El mismo que la plantilla'], ...f.storages.map((x) => [x.storage, x.storage + (x.type ? ' · ' + x.type : '') + (x.free_gb !== null && x.free_gb !== undefined ? ' · ' + x.free_gb + ' GB libres' : '')])], k.storage, { onchange: (v) => { k.storage = v; } }))));
        if (chosenBridge && chosenBridge.main_network) kids3.push(warn('Esa es la red principal del servidor: las máquinas de prueba estarían en tu red real, junto a todo lo demás. Mejor una red aislada (un bridge sin salida o una VLAN propia).'));
        kids3.push(h('div', { class: 'lbl', style: 'margin-top:4px' }, 'Plantillas que pueden usar los agentes'));
        if (!f.templates.length) kids3.push(warn('El token no ve ninguna plantilla. Convierte una máquina en plantilla en Proxmox, dale permiso al token (el guion del paso 1 lo hace si le indicas su número) y vuelve a cargar.'));
        kids3.push(h('div', { class: 'col', style: 'gap:8px' }, f.templates.map((t) => {
          const c = k.tpl[t.vmid];
          return h('div', { class: 'lab-tpl' },
            check(c.on, (v) => { c.on = v; }, h('b', null, t.name)),
            h('span', { class: 'muted small' }, 'nº ' + t.vmid + (t.cores ? ' · ' + t.cores + ' CPU' : '') + (t.memory_mb ? ' · ' + t.memory_mb + ' MB' : '')),
            h('span', { class: 'grow' }),
            ui.select([...(c.os ? [] : [['', '¿Linux o Windows?']]), ['linux', 'Linux'], ['windows', 'Windows']], c.os, { onchange: (v) => { c.os = v; } }),
            check(c.approval, (v) => { c.approval = v; }, 'Pedir aprobación antes de crearla'),
            t.agent === false ? h('div', { class: 'small', style: 'flex-basis:100%;color:var(--warn)' }, 'Sin agente invitado (QEMU guest agent): no se podrá ejecutar nada dentro.') : null);
        })));
        kids3.push(h('div', { class: 'row wrap' }, ui.btn(pp.enabled ? 'Guardar los cambios' : 'Guardar y activar el laboratorio', { primary: true, disabled: s.busy, onclick: labSave }),
          ui.btn('Volver a cargar', { ghost: true, disabled: s.busy, icon: 'refresh', onclick: () => labDiscover(k.node) }),
          h('span', { class: 'muted small' }, 'Las cuotas y la caducidad empiezan con valores prudentes (3 máquinas, 8 horas); se cambian en «Avanzado».')));
      }
      const three = step(3, 'Dónde viven las máquinas', { done: pp.enabled, wait: conn ? '' : 'antes, conecta con Proxmox', fold: pp.enabled ? 'pool ' + pp.pool + ' · red ' + pp.bridge + ' · ' + pp.templates.map((t) => t.name).join(', ') : '' }, kids3);

      // 4. Comprobar: una mirada sin tocar nada y una prueba de verdad (crear, usar y destruir una máquina).
      const four = step(4, 'Comprobar que funciona', { done: !!(s.test && !s.test.running && s.test.ok), wait: pp.enabled ? '' : 'antes, guarda el paso 3' }, [
        h('p', { class: 'muted' }, 'Dos comprobaciones. La primera solo mira: permisos, pool, red y plantillas. La segunda crea una máquina de verdad, ejecuta una orden dentro, hace una instantánea, vuelve atrás y la destruye: es la que demuestra que los agentes podrán trabajar.'),
        h('div', { class: 'row wrap' },
          ui.btn('Comprobar permisos', { disabled: s.busy, onclick: labCheck }),
          ui.btn('Prueba completa', { primary: true, icon: 'play', disabled: s.busy || !!(s.test && s.test.running), onclick: labTest }),
          pp.templates.length > 1 ? ui.select([['', 'con la plantilla que Teamit elija'], ...pp.templates.map((t) => [t.name, 'con ' + t.name])], s.testTpl, { onchange: (v) => { s.testTpl = v; } }) : null),
        s.check ? h('div', { class: 'lab-log' }, h('b', { style: 'color:' + (s.check.ok ? 'var(--ok)' : 'var(--bad)') }, s.check.ok ? 'Permisos en orden' : 'Hay problemas'), resultLines(s.check.results)) : null,
        testBox,
      ]);

      setupBox.replaceChildren(one, two, three, four);
      drawLabTest();
    }

    function fillPolicy(force) {
      if (!force && document.activeElement === policyText) return;
      const pp = pol.policy;
      policyText.value = JSON.stringify(pp.enabled || (pp.templates || []).length ? pp : VMDEFAULT, null, 2);
    }
    const readPolicy = () => { try { return JSON.parse(policyText.value); } catch { throw new Error('La política no es un JSON válido'); } };
    function setupPage() {
      fillPolicy(true);
      const adv = h('details', { class: 'lab-adv' },
        h('summary', null, icon('gear', 14), 'Avanzado: la política completa (cuotas, caducidad, límites por plantilla)'),
        h('div', { class: 'col', style: 'gap:10px;margin-top:12px' },
          h('div', { class: 'muted small' }, 'Lo que los agentes de este proyecto pueden pedir, en JSON: plantillas, pool, red, cuotas y caducidad. Las plantillas de Windows piden aprobación por defecto.'),
          policyText,
          h('div', { class: 'row' },
            ui.btn('Guardar política', { primary: true, onclick: async () => {
              pol = { ...pol, ...(await api('projects/' + p.id + '/vm-policy', { method: 'PUT', body: readPolicy() })) };
              fillPolicy(true); policyOut.replaceChildren(ui.notice('Política guardada.', 'ok', { icon: 'check' }));
              drawLab(); drawIntro(); drawTabs(); loadLists().catch(() => {});
            } }),
            ui.btn('Probar conexión', { onclick: async () => {
              policyOut.replaceChildren(ui.loading('Probando…'));
              const r = await api('projects/' + p.id + '/vm-policy/test', { method: 'POST', body: readPolicy() }).catch((e) => { policyOut.replaceChildren(); throw e; });
              policyOut.replaceChildren(h('div', { class: 'lab-log' }, h('b', { style: 'color:' + (r.ok ? 'var(--ok)' : 'var(--bad)') }, r.ok ? 'Todo en orden' : 'Hay problemas'), resultLines(r.results)));
            } })),
          policyOut));
      return h('div', { class: 'col', style: 'gap:14px' },
        ui.notice('Cuatro pasos, una sola vez. Los agentes nunca reciben las credenciales de Proxmox: Teamit las guarda cifradas y actúa por ellos dentro de los límites que marques aquí.', 'blue', { icon: 'lock' }),
        setupBox, adv);
    }

    /* ================= montaje ================= */
    function drawTabs() {
      if (!admin) { tabsBox.replaceChildren(); page.replaceChildren(labPage()); return; }
      if (!enabled()) tab = 'setup';
      const items = [...(enabled() ? [{ id: 'lab', label: 'Laboratorio', count: vms.length || '' }] : []), { id: 'setup', label: enabled() ? 'Conexión con Proxmox' : 'Conectar con Proxmox' }];
      tabsBox.replaceChildren(h('div', { class: 'section' }, ui.tabs(items, tab, (id) => { tab = id; show(); })));
      show();
    }
    let labEl = null, setupEl = null;
    function show() {
      if (tab === 'lab') page.replaceChildren(labEl || (labEl = labPage()));
      else page.replaceChildren(setupEl || (setupEl = setupPage()));
    }

    const intro = h('div');
    const drawIntro = () => intro.replaceChildren(enabled()
      ? ui.notice('Los agentes crean máquinas Linux o Windows en Proxmox cuando las necesitan, dentro de los límites de este proyecto. Nunca tienen las credenciales: Teamit las usa por ellos y deja todo registrado.', '', { icon: 'shield' })
      : ui.notice('El laboratorio todavía no está activado en este proyecto. Sigue los pasos para conectarlo con tu Proxmox.', 'warn', { icon: 'vm' }));

    root.replaceChildren(head, intro, tabsBox, page);
    drawIntro();
    await loadLists().catch((e) => TM.toast(e.message, { kind: 'bad' }));
    drawTabs();
    if (admin) { drawLab(); labStart().catch(() => {}); }

    // En vivo: solo se vuelven a pintar las listas; el formulario y el asistente no se tocan.
    ctx.onChange(async () => {
      try {
        const was = enabled();
        const np = await api('projects/' + p.id + '/vm-policy');
        pol = np;
        if (was !== enabled()) { drawIntro(); drawTabs(); }
        if (admin && !s.busy) fillPolicy(false);
      } catch { /* sin cambios */ }
      loadLists().catch(() => {});
    });
    ctx.poll(() => {
      const moving = vms.some((v) => ['creating', 'destroying', 'pending_approval'].includes(v.status)) || hyps.some((x) => !x.result && x.ticket_status && x.ticket_status !== 'done');
      if (moving) loadLists().catch(() => {});
    }, 15000);
    return () => { closed = true; timers.forEach(clearTimeout); clearTimeout(s.pollT); };
  },
});
