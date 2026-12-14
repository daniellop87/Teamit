// Equipo: los agentes por departamento, qué hace cada uno ahora mismo y su ficha (trabajo, habilidades, ajustes).
// #/equipo/<id> abre la ficha de ese agente.
TM.view('equipo', {
  title: 'Equipo', icon: 'team', group: 'Equipo y sistemas', order: 20,
  async render(root, param, ctx) {
    const { h, ui, api, icon, state } = TM;
    const admin = TM.isAdmin();
    const p = TM.project();
    const ORDER = ['direccion', 'infraestructura', 'seguridad_soporte', 'auditoria', 'expertos'];
    const EDIT_DEPTS = ['direccion', 'infraestructura', 'seguridad_soporte', 'expertos'];
    const EFFORT = { low: 'Bajo', medium: 'Medio', high: 'Alto', xhigh: 'Muy alto', max: 'Máximo' };
    const EFFORT_OPTS = [['', 'Automático (lo decide Teamit)'], ...Object.entries(EFFORT)];
    const MODEL_OPTS = [
      ['auto', 'El de por defecto de Teamit'],
      ['haiku', 'Haiku: rápido y el que menos consume'],
      ['sonnet', 'Sonnet: equilibrado, para el día a día'],
      ['opus', 'Opus: máxima calidad (consume más)'],
      ['other', 'Otro modelo (escribe su identificador)'],
    ];

    let agents = [], running = [], tickets = [], usage, q = '';
    let openId = null, drawerCtx = null;

    async function load() {
      const [a, box, t] = await Promise.all([
        api('agents'),
        api('inbox').catch(() => ({ running: [] })),
        p ? api('tickets?project_id=' + encodeURIComponent(p.id)).catch(() => []) : [],
      ]);
      agents = a; state.agents = a; running = box.running || []; tickets = t;
      usage = undefined;
    }
    const byId = (id) => agents.find((a) => a.id === id) || null;
    const depth = (a) => { let d = 0, cur = a; while (cur && cur.manager_id && d < 10) { cur = byId(cur.manager_id); d++; } return d; };
    const work = (a) => {
      const now = running.filter((r) => r.who && r.who.id === a.id);
      const open = tickets.filter((t) => t.assignee_id === a.id && t.status !== 'done');
      const busy = now.some((r) => r.status === 'running');
      return { now, open, busy, queued: !busy && now.length > 0 };
    };
    const modelChoice = (a) => (a.model_mode !== 'fixed' || !a.model ? 'auto' : ['haiku', 'sonnet', 'opus'].includes(a.model) ? a.model : 'other');
    const modelLabel = (a) => (a.model_mode === 'fixed' && a.model ? a.model : 'El de por defecto');
    const kindLabel = (a) => (a.kind === 'expert' ? 'Experto' : a.kind === 'sub' ? 'Subagente' : null);

    /* ---------- tarjetas ---------- */
    function card(a) {
      const w = work(a);
      const boss = byId(a.manager_id);
      const cur = w.now.find((r) => r.status === 'running') || w.now[0];
      const extra = w.now.length > 1 ? ' (+' + (w.now.length - 1) + ')' : '';
      const now = cur
        ? h('div', { class: 'team-now' + (w.busy ? ' busy' : ' wait') }, w.busy ? h('span', { class: 'spinner team-spin' }) : icon('clock', 13),
          h('span', { class: 'ellipsis' }, (w.busy ? '' : 'En cola: ') + cur.title + extra))
        : h('div', { class: 'team-now' }, w.open.length ? icon('board', 13) : icon('check', 13),
          h('span', { class: 'ellipsis' }, w.open.length ? w.open.length + (w.open.length === 1 ? ' tarea abierta' : ' tareas abiertas') : 'Disponible'));
      return h('button', { class: 'team-card' + (w.busy ? ' busy' : '') + (a.retired_at ? ' retired' : ''), type: 'button', title: 'Ver la ficha de ' + a.name, onclick: () => openAgent(a.id) },
        h('div', { class: 'team-top' }, ui.avatar(a, 'lg'),
          kindLabel(a) ? ui.badge(kindLabel(a), a.kind === 'expert' ? 'vio' : '') : null,
          h('span', { class: 'team-dot' + (w.busy ? ' on' : w.queued ? ' wait' : ''), title: w.busy ? 'Trabajando ahora' : w.queued ? 'En cola' : 'Disponible' })),
        h('div', { class: 'team-name ellipsis' }, a.name),
        h('div', { class: 'team-role ellipsis' }, a.title || (a.technology ? 'Experto en ' + a.technology : '')),
        a.retired_at ? h('div', { class: 'team-now' }, icon('stop', 13), h('span', null, 'Retirado ' + TM.ago(a.retired_at))) : now,
        h('div', { class: 'team-foot ellipsis' }, boss ? 'Depende de ' + boss.name : 'Dirige el equipo'));
    }

    const sumBox = h('div', { class: 'team-sum' });
    const listBox = h('div', { class: 'team-list' });
    function paint() {
      const live = agents.filter((a) => !a.retired_at);
      const busy = live.filter((a) => work(a).busy).length;
      const queued = running.filter((r) => r.status === 'queued').length;
      const open = tickets.filter((t) => t.status !== 'done' && t.assignee_id).length;
      const pill = (n, label, dot) => h('span', { class: 'team-pill' }, dot ? h('span', { class: 'team-dot' + dot }) : null, h('b', null, String(n)), label);
      sumBox.replaceChildren(
        pill(live.length, live.length === 1 ? 'agente' : 'agentes'),
        pill(busy, 'trabajando ahora', busy ? ' on' : ' '),
        queued ? pill(queued, 'en cola', ' wait') : null,
        p ? pill(open, (open === 1 ? 'tarea abierta en ' : 'tareas abiertas en ') + p.name) : null);

      const nq = q.trim().toLowerCase();
      const match = (a) => !nq || [a.name, a.title, a.technology, TM.DEPT[a.department], ...(a.skills || []).map((s) => s.skill)].some((x) => String(x || '').toLowerCase().includes(nq));
      const shown = live.filter(match);
      const depts = [...ORDER, ...new Set(shown.map((a) => a.department).filter((d) => !ORDER.includes(d)))];
      const blocks = [];
      for (const d of depts) {
        const members = shown.filter((a) => a.department === d).sort((x, y) => depth(x) - depth(y) || x.name.localeCompare(y.name, 'es'));
        if (!members.length) continue;
        const busyN = members.filter((a) => work(a).busy).length;
        blocks.push(h('section', { class: 'team-dept' },
          h('div', { class: 'team-dh' }, h('h2', null, TM.DEPT[d] || d), h('span', { class: 'team-count' }, String(members.length)),
            busyN ? h('span', { class: 'muted small' }, busyN + ' trabajando') : null),
          h('div', { class: 'team-grid' }, members.map(card))));
      }
      const retired = agents.filter((a) => a.retired_at && match(a));
      if (retired.length) {
        blocks.push(h('details', { class: 'team-retired' }, h('summary', null, icon('chev', 14), 'Retirados', h('span', { class: 'team-count' }, String(retired.length))),
          h('div', { class: 'team-grid' }, retired.sort((x, y) => y.retired_at - x.retired_at).map(card))));
      }
      if (!blocks.length) blocks.push(ui.empty(nq ? 'Nadie coincide con «' + q.trim() + '»' : 'Todavía no hay agentes', nq ? 'Prueba con un nombre, un cargo o una habilidad.' : null, { icon: 'team' }));
      listBox.replaceChildren(...blocks);
    }

    /* ---------- ficha ---------- */
    function openAgent(id) {
      const a = byId(id);
      if (!a) { TM.toast('No encuentro ese agente', { kind: 'bad' }); return; }
      fbCache.delete(id); // lo aprendido se vuelve a leer al abrir la ficha
      const acts = [];
      if (admin) {
        acts.push(ui.btn('Editar', { small: true, icon: 'edit', onclick: () => edit(byId(id)) }));
        const more = [];
        if (a.kind === 'sub' && !a.retired_at) more.push({ label: 'Retirar subagente', icon: 'stop', danger: true, run: () => retire(a) });
        if (a.kind === 'expert' || (a.kind !== 'sub' && a.manager_id)) more.push({ label: a.kind === 'expert' ? 'Borrar experto' : 'Borrar agente', icon: 'trash', danger: true, run: () => remove(a) });
        if (more.length) acts.push(ui.iconBtn('more', { title: 'Más', onclick: (e) => ui.menu(e.currentTarget, more) }));
      }
      const c = TM.drawer({
        title: a.name, sub: a.title, actions: acts,
        render: (body) => paintAgent(body, id),
        onclose: () => { openId = null; drawerCtx = null; if (location.hash === '#/equipo/' + encodeURIComponent(id)) history.replaceState(null, '', '#/equipo'); },
      });
      openId = id; drawerCtx = c;
      const hash = '#/equipo/' + encodeURIComponent(id);
      if (location.hash !== hash) history.replaceState(null, '', hash);
    }

    async function loadUsage() {
      try {
        const s = await api('stats' + (p ? '?project_id=' + encodeURIComponent(p.id) : ''));
        usage = { billing: s.billing || {}, by: s.by_agent || [] };
      } catch { usage = null; }
      if (openId && drawerCtx) paintAgent(drawerCtx.body, openId);
    }

    function paintAgent(body, id) {
      const a = byId(id);
      if (!a) { body.replaceChildren(ui.empty('Este agente ya no existe', null, { icon: 'team' })); return; }
      if (usage === undefined) { usage = null; loadUsage(); }
      const w = work(a);
      const boss = byId(a.manager_id);
      const team = agents.filter((x) => x.manager_id === a.id && !x.retired_at);
      const done = tickets.filter((t) => t.assignee_id === a.id && t.status === 'done').sort((x, y) => (y.updated_at || y.created_at) - (x.updated_at || x.created_at));
      const u = usage && usage.by.find((x) => x.agent_id === a.id);
      const sub = usage && usage.billing.mode === 'subscription';
      const nodes = [];

      nodes.push(h('div', { class: 'team-hero' }, ui.avatar(a, 'lg'),
        h('div', { class: 'grow' },
          h('div', { class: 'row wrap', style: 'gap:6px' },
            a.retired_at ? ui.badge('Retirado', '', { dot: true }) : w.busy ? ui.badge('Trabajando ahora', 'ac', { dot: true }) : w.queued ? ui.badge('En cola', 'warn', { dot: true }) : ui.badge('Disponible', 'ok', { dot: true }),
            ui.badge(TM.DEPT[a.department] || a.department),
            kindLabel(a) ? ui.badge(kindLabel(a), a.kind === 'expert' ? 'vio' : '') : null),
          h('div', { class: 'muted small', style: 'margin-top:6px' }, boss ? ['Depende de ', h('a', { onclick: () => openAgent(boss.id) }, boss.name)] : 'Dirige el equipo'))));

      if (w.now.length) {
        nodes.push(h('div', { class: 'col', style: 'gap:6px' }, h('div', { class: 'lbl' }, 'Ahora mismo'),
          h('div', { class: 'list' }, w.now.map((r) => h('div', { class: 'li click', onclick: () => TM.go('tablero', r.ticket_id) },
            r.status === 'running' ? h('span', { class: 'spinner team-spin' }) : icon('clock', 15),
            h('div', { class: 'grow ellipsis' }, r.title), ui.badge(r.status === 'running' ? 'Trabajando' : 'En cola', r.status === 'running' ? 'ac' : ''))))));
      }

      const spend = !usage ? ui.stat('Gasto del mes', '—')
        : sub ? ui.stat('Gasto del mes', 'Plan', 'Con suscripción no se cobra aparte')
          : ui.stat('Gasto del mes', TM.money(u ? u.cost_usd : 0), a.budget_usd_month != null ? 'de ' + TM.money(a.budget_usd_month) : 'Sin límite');
      if (usage && !sub && a.budget_usd_month) spend.append(ui.bar((u ? u.cost_usd : 0) / a.budget_usd_month, u && u.cost_usd > a.budget_usd_month * 0.9 ? 'var(--bad)' : null));
      nodes.push(h('div', { class: 'grid g4 team-stats' },
        ui.stat('Abiertas', String(w.open.length), p ? 'en ' + p.name : ''),
        ui.stat('Terminadas', String(done.length), p ? 'en ' + p.name : ''),
        ui.stat('Ejecuciones', u ? String(u.runs) : usage ? '0' : '—', 'este mes'),
        spend));

      nodes.push(ui.card({ title: 'Ficha', icon: 'users', body: ui.kv([
        ['Cargo', a.title || '—'],
        a.kind === 'expert' ? ['Tecnología', a.technology || '—'] : null,
        a.kind === 'expert' ? ['Busca en la web', a.web_search ? 'Sí, además de sus fuentes' : 'Solo sus fuentes oficiales'] : null,
        ['Modelo de IA', modelLabel(a)],
        ['Esfuerzo', a.effort ? EFFORT[a.effort] || a.effort : 'Automático'],
        ['Presupuesto', a.budget_usd_month != null ? TM.money(a.budget_usd_month) + ' al mes' : 'Sin límite'],
        a.created_at ? ['En el equipo desde', TM.date(a.created_at)] : null,
      ]) }));

      if (team.length) {
        nodes.push(h('div', { class: 'col', style: 'gap:8px' }, h('div', { class: 'lbl' }, 'Su equipo'),
          h('div', { class: 'row wrap', style: 'gap:6px' }, team.map((x) => h('button', { class: 'chip', type: 'button', onclick: () => openAgent(x.id) }, ui.avatar(x, 'sm'), x.name)))));
      }

      // Lo que puede hacer por su cuenta (permisos recordados): lo que has dejado y lo que le has prohibido.
      if (a.kind !== 'sub' && TM.perm) nodes.push(ui.card({ title: 'Qué puede hacer solo', icon: 'shield', body: TM.perm.agentSection(a.id) }));

      const skills = a.skills || [];
      if (skills.length) {
        nodes.push(h('div', { class: 'col', style: 'gap:8px' }, h('div', { class: 'lbl' }, 'Habilidades'),
          h('div', { class: 'team-skills' }, skills.map((s) => h('div', { class: 'team-skill' + (s.source === 'learned' ? ' learned' : ''), title: s.source === 'learned' ? 'Aprendida por el sistema' : 'Declarada' },
            h('div', { class: 'row' }, h('span', { class: 'grow ellipsis' }, s.skill), h('span', { class: 'muted small' }, Math.round(Number(s.level || 0) * 100) + '%')),
            ui.bar(Number(s.level || 0), s.source === 'learned' ? 'var(--blue)' : null)))),
          skills.some((s) => s.source === 'learned') ? h('div', { class: 'muted small' }, 'En azul, las que ha aprendido de tus valoraciones.') : null));
      }

      if (a.kind === 'expert' && (a.sources || []).length) {
        nodes.push(h('div', { class: 'col', style: 'gap:6px' }, h('div', { class: 'lbl' }, 'Fuentes oficiales'),
          h('div', { class: 'list' }, a.sources.map((s) => h('div', { class: 'li click', onclick: () => TM.inv('open_url', { url: s.url }) },
            icon('link', 14), h('div', { class: 'grow ellipsis' }, s.name || s.url), icon('out', 14))))));
      }

      const order = { blocked: 0, review: 1, in_progress: 2, todo: 3, backlog: 4 };
      const open = w.open.slice().sort((x, y) => (order[x.status] ?? 5) - (order[y.status] ?? 5));
      const tRow = (t) => h('div', { class: 'li click', onclick: () => TM.go('tablero', t.id) },
        ui.status(t.status), h('div', { class: 'grow ellipsis' }, t.title),
        t.job_status === 'running' ? h('span', { class: 'spinner team-spin' }) : t.job_status === 'queued' ? ui.badge('En cola') : null,
        h('span', { class: 'muted small' }, TM.ago(t.updated_at || t.created_at)));
      nodes.push(ui.card({ title: p ? 'Trabajo en ' + p.name : 'Trabajo', icon: 'board',
        right: p && !a.retired_at ? ui.btn('Encargarle algo', { small: true, primary: true, icon: 'plus', onclick: () => assign(a) }) : null,
        body: open.length ? h('div', { class: 'list' }, open.map(tRow)) : h('div', { class: 'muted' }, p ? 'No tiene tareas abiertas en este proyecto.' : 'Elige un proyecto para ver su trabajo.') }));
      if (done.length) nodes.push(ui.card({ title: 'Terminado hace poco', icon: 'check', body: h('div', { class: 'list' }, done.slice(0, 6).map(tRow)) }));
      nodes.push(learnedCard(a));

      body.replaceChildren(...nodes);
    }

    /* ---------- lo aprendido: reconocimientos, lo que le gusta y ajustes (agent_feedback) ---------- */
    const fbCache = new Map();
    function learnedCard(a) {
      const holder = h('div', { class: 'col', style: 'gap:12px' });
      const me = (state.me && state.me.username) || 'ti';
      const paintFb = (fb) => {
        const item = (f, ic) => h('div', { class: 'fb-item' }, icon(ic, 15),
          h('div', { class: 'grow' },
            h('div', { class: 'fb-text selectable' }, f.note || (f.target_title ? 'Por «' + f.target_title + '»' : 'Buen trabajo')),
            h('div', { class: 'muted small' }, [f.username, (f.updated_at && f.updated_at !== f.created_at ? 'aprendido ' + TM.date(f.created_at) + ', cambiado ' + TM.ago(f.updated_at) : 'aprendido ' + TM.ago(f.created_at)), f.work_name ? 'en «' + f.work_name + '»' : '', f.note && f.target_title ? 'por «' + f.target_title + '»' : ''].filter(Boolean).join(' · '))),
          f.can_edit ? h('span', { class: 'row', style: 'gap:2px' },
            ui.iconBtn('edit', { title: 'Cambiar', size: 14, onclick: async () => {
              const v = await TM.ask(f.kind === 'ajuste' ? 'Qué quieres que haga distinto' : 'Qué le reconoces', { title: f.kind === 'ajuste' ? 'Ajuste' : f.kind === 'sigue_asi' ? 'Lo que te gusta' : 'Reconocimiento', value: f.note, multiline: true, required: f.kind === 'ajuste', ok: 'Guardar' });
              if (v === null) return;
              try { await api('feedback/' + f.id, { method: 'PATCH', body: { note: v } }); refreshFb(a.id); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
            } }),
            ui.iconBtn('trash', { title: 'Olvidarlo', size: 14, onclick: async () => {
              if (!(await TM.confirm('Dejará de tenerlo en cuenta en sus próximos trabajos.', { title: '¿Olvidar esto?', ok: 'Olvidar', danger: true }))) return;
              try { await api('feedback/' + f.id, { method: 'DELETE' }); refreshFb(a.id); } catch (e) { TM.toast(e.message, { kind: 'bad' }); }
            } })) : null);
        const sec = (title, sub, list, ic, empty) => h('div', { class: 'fb-sec' }, h('div', { class: 'lbl' }, title + (list.length ? ' (' + list.length + ')' : '')),
          sub ? h('div', { class: 'muted small' }, sub) : null,
          list.length ? list.map((f) => item(f, ic)) : h('div', { class: 'muted small' }, empty));
        const give = fb.can_give && TM.workView ? h('div', { class: 'row wrap', style: 'gap:6px' }, ['gracias', 'sigue_asi', 'ajuste'].map((k) => ui.btn(TM.workView.FB[k].short, { small: true, ghost: k !== 'gracias', icon: TM.workView.FB[k].icon, onclick: async () => {
          const r = await TM.workView.feedbackDialog({ agent_id: a.id, agent: a.name, kind: k, target_kind: 'agent' });
          if (r) refreshFb(a.id);
        } }))) : null;
        holder.replaceChildren(
          sec('Reconocimientos', null, fb.reconocimientos, 'heart', 'Todavía nadie le ha dado las gracias.'),
          sec('Lo que le gusta a ' + me, 'Lo que hace bien y quieres que siga haciendo: lo tiene en cuenta en cada trabajo.', fb.gusta, 'star', 'Nada todavía. Márcalo con «Esto me gusta, sigue así» en una tarea o un hallazgo.'),
          sec('Ajustes', 'Lo que le has pedido que haga distinto: lo aplica a partir de ahora.', fb.ajustes, 'tune', 'Sin ajustes.'),
          // «Indicar cómo hacerlo» con «Recordar»: por dónde conseguir ciertos datos (las suyas y las de todos los agentes).
          h('div', { class: 'fb-sec' }, h('div', { class: 'lbl' }, 'Cómo conseguir los datos' + ((fb.rutas || []).length ? ' (' + fb.rutas.length + ')' : '')),
            h('div', { class: 'muted small' }, 'Lo que le has indicado en vez de darle acceso: lo sigue en cada trabajo y, si pide acceso sin probarlo, se le devuelve.'),
            (fb.rutas || []).length && TM.howTo ? fb.rutas.map((r) => TM.howTo.routeLine(r, () => refreshFb(a.id))) : h('div', { class: 'muted small' }, 'Ninguna. Se crean con «Indicar cómo hacerlo» en una petición suya.')),
          give);
      };
      const refreshFb = async (id) => {
        try { fbCache.set(id, await api('feedback?agent_id=' + encodeURIComponent(id))); } catch { fbCache.set(id, { reconocimientos: [], gusta: [], ajustes: [], rutas: [], can_give: false }); }
        if (id === a.id) paintFb(fbCache.get(id));
      };
      if (fbCache.has(a.id)) paintFb(fbCache.get(a.id)); else { holder.append(ui.loading('Cargando lo que ha aprendido…')); refreshFb(a.id); }
      return ui.card({ title: 'Lo que ha aprendido de vosotros', icon: 'heart', sub: 'Reconocimientos y ajustes que le habéis dado en Proyecto o aquí. Entran en sus instrucciones en cada trabajo.', body: holder });
    }

    /* ---------- acciones ---------- */
    async function assign(a) {
      const v = await TM.form({ title: 'Encargar a ' + a.name, ok: 'Encargar', fields: [
        { name: 'title', label: '¿Qué hay que hacer?', required: true, placeholder: 'Revisar las copias del servidor de ficheros' },
        { name: 'description', label: 'Detalles', type: 'textarea', placeholder: 'Opcional' },
        { name: 'priority', label: 'Prioridad', type: 'select', options: Object.entries(TM.PRIO), value: 'medium' },
        { name: 'start', label: '', type: 'checkbox', check: 'Que empiece ya', value: true },
      ], submit: async (b) => {
        const t = await api('tickets', { method: 'POST', body: { title: b.title, description: b.description, priority: b.priority, assignee_id: a.id, project_id: p.id } });
        if (b.start) await api('tickets/' + t.id + '/run?async=1', { method: 'POST' });
        return t;
      } });
      if (!v) return;
      TM.done('Encargado a ' + a.name, v.id);
      TM.emit('change');
      await reload();
    }

    async function retire(a) {
      if (!(await TM.confirm('Dejará de recibir trabajo. Su historial se conserva.', { title: '¿Retirar a ' + a.name + '?', ok: 'Retirar', danger: true }))) return;
      try { await api('agents/' + a.id + '/retire', { method: 'POST' }); TM.toast(a.name + ' retirado', { kind: 'ok' }); TM.closeDrawer(); await reload(); }
      catch (e) { TM.toast(e.message, { kind: 'bad' }); }
    }

    async function remove(a) {
      if (!(await TM.confirm('Se borra del equipo. Si tiene tareas, gente a su cargo o ejecuciones, antes hay que reasignarlas.', { title: '¿Borrar a ' + a.name + '?', ok: 'Borrar', danger: true }))) return;
      try { await api((a.kind === 'expert' ? 'experts/' : 'agents/') + a.id, { method: 'DELETE' }); TM.toast(a.name + ' borrado', { kind: 'ok' }); TM.closeDrawer(); await reload(); }
      catch (e) { TM.toast(e.message, { kind: 'bad' }); }
    }

    const parseSkills = (t) => String(t || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const i = l.lastIndexOf(':');
      const lv = i > 0 ? l.slice(i + 1).trim() : '';
      return lv !== '' && !isNaN(Number(lv)) ? { skill: l.slice(0, i).trim(), level: Number(lv) } : l;
    });
    const skillsText = (a) => (a.skills || []).filter((s) => s.source === 'declared').map((s) => s.skill + ':' + Number(s.level).toFixed(2)).join('\n');
    const skillsHint = (a) => {
      const l = a ? (a.skills || []).filter((s) => s.source === 'learned') : [];
      return 'Una por línea, con nivel opcional de 0 a 1 (vpn:0.8).' + (l.length ? ' Aprendidas por el sistema: ' + l.map((s) => s.skill + ' ' + Number(s.level).toFixed(2)).join(', ') + '.' : '');
    };
    const managerOpts = (selfId) => agents.filter((x) => x.id !== selfId && !x.retired_at && x.kind !== 'sub').map((x) => [x.id, x.name]);
    const tuningFields = (a) => {
      const choice = a ? modelChoice(a) : 'auto';
      return [
        { name: 'model_choice', label: 'Modelo de IA', type: 'select', options: MODEL_OPTS, value: choice, hint: 'Por defecto usa el que eliges en Ajustes. Fijar uno vale solo para este agente, también en sus conversaciones.' },
        { name: 'model', label: 'Identificador del modelo', value: choice === 'other' ? a.model : '', hint: 'Solo si eliges «Otro modelo».' },
        { name: 'effort', label: 'Esfuerzo', type: 'select', options: EFFORT_OPTS, value: (a && a.effort) || '' },
        { name: 'budget_usd_month', label: 'Presupuesto mensual (USD)', type: 'number', step: 'any', value: a && a.budget_usd_month != null ? String(a.budget_usd_month) : '', hint: 'Vacío: sin límite. Solo con pago por uso; cuenta también lo que gasten sus subagentes.' },
      ];
    };
    const tuningBody = (b) => {
      if (b.model_choice === 'other' && !b.model) throw new Error('Escribe el identificador del modelo o elige otra opción');
      const fixed = b.model_choice === 'other' ? b.model : b.model_choice === 'auto' ? null : b.model_choice;
      if (b.budget_usd_month != null && !(b.budget_usd_month >= 0)) throw new Error('El presupuesto debe ser un número positivo');
      return { model_mode: fixed ? 'fixed' : 'auto', model: fixed, effort: b.effort || null, budget_usd_month: b.budget_usd_month };
    };

    async function edit(a) {
      if (!a) return;
      let fields, send;
      if (a.kind === 'expert') {
        fields = [
          { name: 'name', label: 'Nombre', value: a.name, required: true },
          { name: 'technology', label: 'Tecnología', value: a.technology, required: true },
          { name: 'sources', label: 'Fuentes oficiales', type: 'textarea', value: (a.sources || []).map((s) => s.url).join('\n'), hint: 'Una dirección https por línea. Es lo único que puede leer en la web.' },
          { name: 'web_search', label: '', type: 'checkbox', check: 'Puede además buscar en la web', value: a.web_search },
          a.manager_id ? { name: 'manager_id', label: 'Depende de', type: 'select', options: managerOpts(a.id), value: a.manager_id } : null,
          { name: 'skills', label: 'Habilidades', type: 'textarea', value: skillsText(a), hint: skillsHint(a) },
          ...tuningFields(a),
        ].filter(Boolean);
        send = (b) => api('experts/' + a.id, { method: 'PATCH', body: {
          name: b.name, technology: b.technology, web_search: b.web_search, ...(a.manager_id ? { manager_id: b.manager_id } : {}),
          skills: parseSkills(b.skills), sources: b.sources.split('\n').map((x) => x.trim()).filter(Boolean), ...tuningBody(b) } });
      } else {
        const root = !a.manager_id;
        const depts = EDIT_DEPTS.includes(a.department) ? EDIT_DEPTS : [...EDIT_DEPTS, a.department];
        fields = [
          { name: 'name', label: 'Nombre', value: a.name, required: true },
          { name: 'title', label: 'Cargo', value: a.title, required: true },
          { name: 'department', label: 'Departamento', type: 'select', options: depts.map((d) => [d, TM.DEPT[d] || d]), value: a.department },
          root ? null : { name: 'manager_id', label: 'Depende de', type: 'select', options: managerOpts(a.id), value: a.manager_id },
          { name: 'system_prompt', label: 'Instrucciones', type: 'textarea', rows: 9, value: a.system_prompt, hint: 'Su rol y sus límites. Conviene mantener la regla de no actuar sin tu aprobación.' },
          { name: 'skills', label: 'Habilidades', type: 'textarea', value: skillsText(a), hint: skillsHint(a) },
          ...tuningFields(a),
        ].filter(Boolean);
        send = (b) => api('agents/' + a.id, { method: 'PATCH', body: {
          name: b.name, title: b.title, ...(b.department !== a.department ? { department: b.department } : {}),
          ...(root ? {} : { manager_id: b.manager_id }), ...(b.system_prompt ? { system_prompt: b.system_prompt } : {}),
          skills: parseSkills(b.skills), ...tuningBody(b) } });
      }
      const v = await TM.form({ title: 'Editar a ' + a.name, wide: true, fields, submit: send });
      if (!v) return;
      TM.done('Guardado', a.id);
      await reload();
    }

    async function newAgent() {
      const it = agents.find((x) => x.id === 'it-manager');
      const v = await TM.form({ title: 'Nuevo agente', ok: 'Crear', wide: true, fields: [
        { name: 'name', label: 'Nombre', required: true, placeholder: 'Redes y comunicaciones' },
        { name: 'title', label: 'Cargo', required: true, placeholder: 'Técnico de redes' },
        { name: 'department', label: 'Departamento', type: 'select', options: EDIT_DEPTS.map((d) => [d, TM.DEPT[d] || d]), value: 'infraestructura' },
        { name: 'manager_id', label: 'Depende de', type: 'select', options: managerOpts(null), value: it ? it.id : '' },
        { name: 'role', label: 'Qué hace', type: 'textarea', required: true, hint: 'Se le añaden solas las reglas de seguridad del equipo.' },
        { name: 'skills', label: 'Habilidades', type: 'textarea', hint: skillsHint(null) },
        ...tuningFields(null),
      ], submit: (b) => api('agents', { method: 'POST', body: { name: b.name, title: b.title, department: b.department, manager_id: b.manager_id, role: b.role, skills: parseSkills(b.skills), ...tuningBody(b) } }) });
      if (!v) return;
      TM.toast(v.name + ' ya está en el equipo', { kind: 'ok' });
      await reload();
      if (v.id) openAgent(v.id);
    }

    async function newExpert() {
      const v = await TM.form({ title: 'Nuevo experto', sub: 'Solo lee la web en sus fuentes oficiales, cita lo que consulta y sigue sus buenas prácticas.', ok: 'Añadir', fields: [
        { name: 'name', label: 'Nombre', required: true, placeholder: 'Experto PostgreSQL' },
        { name: 'technology', label: 'Tecnología', required: true, placeholder: 'PostgreSQL' },
        { name: 'sources', label: 'Fuentes oficiales', type: 'textarea', required: true, placeholder: 'https://www.postgresql.org/docs/', hint: 'Una dirección https por línea.' },
        { name: 'web_search', label: '', type: 'checkbox', check: 'Puede además buscar en la web' },
      ], submit: (b) => api('experts', { method: 'POST', body: { name: b.name, technology: b.technology, sources: b.sources.split('\n').map((x) => x.trim()).filter(Boolean), web_search: b.web_search } }) });
      if (!v) return;
      TM.toast(v.name + ' ya está en el equipo', { kind: 'ok' });
      await reload();
      if (v.id) openAgent(v.id);
    }

    async function reload() {
      try { await load(); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
      paint();
      if (openId && drawerCtx) paintAgent(drawerCtx.body, openId);
    }

    /* ---------- pantalla ---------- */
    await load();
    const search = h('label', { class: 'team-search' }, icon('search', 15),
      h('input', { placeholder: 'Buscar agente o habilidad', 'aria-label': 'Buscar agente o habilidad', oninput: (e) => { q = e.target.value; paint(); } }));
    const tools = [search, ui.btn('Mejoras', { ghost: true, icon: 'spark', title: 'Lo que proponen los expertos sobre las herramientas', onclick: () => TM.go('integraciones', 'mejoras') })];
    if (admin) tools.push(ui.btn('Experto', { icon: 'plus', onclick: newExpert }), ui.btn('Agente', { primary: true, icon: 'plus', onclick: newAgent }));
    root.replaceChildren(ui.head('Equipo', 'Tu equipo de IT. Pulsa un agente para ver qué hace, su trabajo y sus habilidades.', tools), sumBox, listBox);
    paint();
    if (param) openAgent(param);

    ctx.onChange(reload);
    ctx.poll(reload, 30000);
    return () => { if (drawerCtx) TM.closeDrawer(true); };
  },
});
