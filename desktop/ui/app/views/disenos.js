// Diseños: pegas un diseño y cinco especialistas lo revisan en solo lectura (seguridad, coste, arquitectura, fiabilidad e
// infraestructura). Lista con su veredicto, detalle con puntuaciones, hallazgos y coste, y el informe listo para Docs.
TM.view('disenos', {
  title: 'Diseños', icon: 'design', group: 'Trabajo', order: 12,
  async render(root, param, ctx) {
    const { h, ui, api, icon } = TM;
    const VERDICT = { approve: ['Aprobado', 'ok'], approve_with_changes: ['Aprobado con cambios', 'warn'], reject: ['Rechazado', 'bad'] };
    const SEV = { critical: ['Crítico', 'bad'], high: ['Alto', 'ac'], medium: ['Medio', 'warn'], low: ['Bajo', 'blue'], info: ['Info', ''] };
    const DIM = { security: 'Seguridad', cost: 'Coste y precio', architecture: 'Arquitectura', reliability: 'Fiabilidad y continuidad', infrastructure: 'Infraestructura y redes' };
    const DIM_ICON = { security: 'shield', cost: 'flag', architecture: 'board', reliability: 'refresh', infrastructure: 'vm' };
    const SOURCE = { heuristic: 'Regla automática', rule: 'Regla de presupuesto' };
    const CONF = { low: 'baja', medium: 'media', high: 'alta' };
    const DSTATUS = { done: 'Evaluada', failed: 'No evaluada', running: 'En curso' };
    const FILTERS = [
      { id: 'todas', label: 'Todas', test: () => true },
      { id: 'curso', label: 'En curso', test: (r) => r.status === 'running' },
      { id: 'approve', label: 'Aprobadas', test: (r) => r.verdict === 'approve' },
      { id: 'approve_with_changes', label: 'Con cambios', test: (r) => r.verdict === 'approve_with_changes' },
      { id: 'reject', label: 'Rechazadas', test: (r) => r.verdict === 'reject' },
      { id: 'failed', label: 'Fallidas', test: (r) => r.status === 'failed' },
    ];
    const scoreColor = (s) => (s == null ? 'var(--tx4)' : s >= 80 ? 'var(--ok)' : s >= 50 ? 'var(--warn)' : 'var(--bad)');
    const money = (n, cur) => { try { return new Intl.NumberFormat('es-ES', { style: 'currency', currency: cur || 'EUR', maximumFractionDigits: 0 }).format(n); } catch { return n + ' ' + (cur || ''); } };

    let list = await api('reviews');
    let filter = 'todas', q = '';

    function verdictBadge(r) {
      if (r.status === 'running') return h('span', { class: 'badge blue' }, h('span', { class: 'spinner rv-spin' }), 'Evaluando…');
      if (r.status === 'failed') return ui.badge('Fallida', 'bad', { dot: true });
      const v = VERDICT[r.verdict];
      return ui.badge(v ? v[0] : 'Sin veredicto', v ? v[1] : '', { dot: true });
    }
    const scoreCell = (s) => (s == null ? h('span', { class: 'muted' }, '—')
      : h('div', { class: 'rv-sc' }, h('b', { style: 'color:' + scoreColor(s) }, String(s)), ui.bar(s / 100, scoreColor(s))));

    /* ---------- lista ---------- */
    const headBox = h('div'), hubBox = h('div', { style: 'margin-bottom:14px' }), toolsBox = h('div', { class: 'row wrap rv-tools' }), listBox = h('div');
    root.replaceChildren(headBox, hubBox, toolsBox, listBox);
    // El hub de diseño: donde diseñan los agentes (si está conectado, sus canales y cuántos diseños hay en cada uno).
    if (TM.hubDiseno) TM.hubDiseno.hubCard(hubBox);
    const search = ui.input({ placeholder: 'Buscar por nombre…', oninput: () => { q = search.value.trim().toLowerCase(); paintList(); } });

    function paint() {
      const running = list.filter((r) => r.status === 'running').length;
      headBox.replaceChildren(ui.head('Diseños',
        running ? running + (running === 1 ? ' evaluación en curso' : ' evaluaciones en curso') + '. La lista se actualiza sola.' : 'Pega un diseño y cinco especialistas lo revisan en solo lectura: seguridad, coste, arquitectura, fiabilidad e infraestructura. Te devuelven un veredicto con lo que hay que corregir.',
        ui.btn('Nueva evaluación', { primary: true, icon: 'plus', onclick: () => newReview() })));
      if (!list.length) { toolsBox.replaceChildren(); paintList(); return; }
      const n = (f) => list.filter(f.test).length;
      toolsBox.replaceChildren(
        ui.chips(FILTERS.filter((f) => f.id === 'todas' || n(f)).map((f) => ({ id: f.id, label: f.label + ' · ' + n(f) })), filter, (id) => { filter = id; paintList(); }),
        h('div', { class: 'rv-search' }, icon('search', 14), search));
      paintList();
    }
    function paintList() {
      if (!list.length) {
        listBox.replaceChildren(ui.card({ body: ui.empty('Todavía no hay evaluaciones', 'Pega un diseño (texto, Markdown, Terraform, un diagrama como código…) y te dicen si está listo y qué corregir.', { icon: 'design', action: ui.btn('Evaluar un diseño', { primary: true, icon: 'plus', onclick: () => newReview() }) }) }));
        return;
      }
      const f = FILTERS.find((x) => x.id === filter) || FILTERS[0];
      const rows = list.filter((r) => f.test(r) && (!q || String(r.title).toLowerCase().includes(q)));
      if (!rows.length) { listBox.replaceChildren(ui.card({ body: ui.empty('Nada con ese filtro', null, { icon: 'filter' }) })); return; }
      listBox.replaceChildren(ui.card({ class: 'rv-list', body: ui.table([
        { label: 'Veredicto', width: '190px', render: (r) => h('div', { class: 'row', style: 'gap:6px' }, verdictBadge(r), r.incomplete ? ui.badge('Provisional', '', { title: 'Alguna dimensión no se pudo evaluar' }) : null) },
        { label: 'Diseño', render: (r) => h('div', { class: 'rv-name' }, h('div', { class: 'ellipsis rv-t' }, r.title), h('div', { class: 'muted small ellipsis' }, r.project_id ? TM.projectName(r.project_id) : 'Sin proyecto')) },
        { label: 'Puntuación', width: '150px', render: (r) => scoreCell(r.overall_score) },
        { label: 'Lanzada por', width: '140px', render: (r) => h('span', { class: 'muted' }, r.created_by) },
        { label: 'Cuándo', width: '130px', render: (r) => h('span', { class: 'muted small', title: TM.datetime(r.created_at) }, TM.ago(r.created_at)) },
      ], rows, { onrow: (r) => showReview(r.id) }) }));
    }
    async function reload() {
      try { list = await api('reviews'); } catch (e) { TM.toast(e.message, { kind: 'bad' }); return; }
      if (document.activeElement === search) paintList(); else paint();
    }

    /* ---------- nueva evaluación ---------- */
    async function newReview(p = {}) {
      const projects = TM.state.projects || [];
      const title = ui.input({ value: p.title || '', placeholder: 'Nombre del diseño, p. ej. «Portal de clientes»' }); title.maxLength = 200;
      const content = ui.textarea({ value: p.content || '', rows: 12, placeholder: 'Describe o pega el diseño completo: componentes, flujos de datos, usuarios, requisitos… Vale texto, Markdown, Terraform o un diagrama como código.' });
      content.maxLength = 100000;
      const budget = ui.input({ type: 'number', min: 0, step: 1, value: p.budget_monthly ?? '', placeholder: 'Opcional' });
      const cur = ui.input({ value: p.currency || 'EUR' }); cur.maxLength = 3;
      const proj = ui.select([['', 'Sin proyecto (solo tú y los administradores)'], ...projects.map((x) => [x.id, x.name])], p.id ? (p.project_id || '') : (TM.state.project || ''));
      const notes = ui.textarea({ value: p.context_notes || '', rows: 3, placeholder: 'Sector, normativa (RGPD, ENS…), criticidad, licencias que ya tenéis…' });
      notes.maxLength = 5000;
      const curField = ui.field('Moneda', cur); curField.style.flex = '0 0 96px';
      const body = h('div', { class: 'form' },
        ui.field('Nombre', title),
        ui.field('Diseño', content, 'Cuanto más completo, mejor: componentes, datos, usuarios y requisitos.'),
        h('div', { class: 'row rv-row' }, ui.field('Presupuesto al mes', budget), curField, ui.field('Proyecto', proj)),
        ui.field('Contexto', notes, 'Opcional. Ayuda a ajustar el veredicto.'),
        h('div', { class: 'muted small' }, 'Tarda un par de minutos. Puedes seguir trabajando: la lista se actualiza sola.'));
      const r = await TM.modal({ title: p.id ? 'Evaluar otra versión' : 'Nueva evaluación', sub: 'Cinco especialistas lo revisan en solo lectura y te dan un veredicto.', wide: true, enter: false, body,
        actions: [{ label: 'Evaluar', primary: true, run: () => {
          const b = { title: title.value.trim(), content: content.value.trim(), currency: (cur.value.trim() || 'EUR').toUpperCase(), context_notes: notes.value.trim() };
          if (!b.title) throw new Error('Ponle un nombre al diseño');
          if (b.content.length < 20) throw new Error('Pega o describe el diseño (al menos 20 caracteres)');
          if (!/^[A-Z]{3}$/.test(b.currency)) throw new Error('La moneda va en tres letras, p. ej. EUR');
          if (budget.value.trim() !== '') {
            const n = Number(budget.value);
            if (!Number.isFinite(n) || n < 0) throw new Error('El presupuesto tiene que ser un número positivo');
            b.budget_monthly = n;
          }
          if (proj.value) b.project_id = proj.value;
          return api('reviews', { method: 'POST', body: b });
        } }] });
      if (!r || !r.id) return;
      TM.toast('Evaluando «' + r.title + '»…', { kind: 'ok' });
      await reload();
      showReview(r.id);
    }

    /* ---------- detalle ---------- */
    function showReview(id) {
      let r = null;
      TM.drawer({
        title: 'Evaluación', width: 'min(820px, 70vw)',
        actions: [
          ui.btn('Copiar informe', { small: true, ghost: true, icon: 'copy', onclick: () => r && copyReport(r) }),
          ui.btn('Otra versión', { small: true, ghost: true, icon: 'refresh', onclick: () => r && newReview(r) }),
        ],
        render(body, dctx) {
          body.append(ui.loading());
          let sev = 'all';
          const load = async () => {
            const was = r && r.status;
            try { r = await api('reviews/' + id); } catch (e) { body.replaceChildren(ui.notice(e.message, 'bad', { icon: 'x' })); return; }
            dctx.setTitle(r.title);
            const scroll = body.scrollTop;
            body.replaceChildren(...detail(r));
            body.scrollTop = scroll;
            if (was === 'running' && r.status !== 'running') reload();
          };
          function detail(r) {
            const out = [];
            out.push(h('div', { class: 'muted small' }, ['Lanzada por ' + r.created_by, r.project_id ? 'proyecto ' + TM.projectName(r.project_id) : 'sin proyecto', TM.datetime(r.created_at), r.finished_at ? 'terminada ' + TM.ago(r.finished_at) : ''].filter(Boolean).join(' · ')));
            if (r.status === 'running') out.push(ui.notice('Los especialistas están revisando el diseño. Tarda un par de minutos; esto se actualiza solo.', 'blue', { icon: 'clock' }));
            if (r.status === 'failed') out.push(ui.notice(r.summary || 'La evaluación ha fallado.', 'bad', { icon: 'x', action: ui.btn('Intentarlo de nuevo', { small: true, onclick: () => newReview(r) }) }));
            if (r.verdict) {
              const v = VERDICT[r.verdict] || [r.verdict, ''];
              out.push(h('div', { class: 'rv-hero ' + v[1] },
                h('div', { class: 'grow' }, h('div', { class: 'muted small' }, 'Veredicto'), h('div', { class: 'rv-verdict' }, v[0])),
                r.overall_score == null ? null : h('div', { class: 'rv-big' }, h('b', { style: 'color:' + scoreColor(r.overall_score) }, String(r.overall_score)), h('span', { class: 'muted' }, '/100'), ui.bar(r.overall_score / 100, scoreColor(r.overall_score)))));
            }
            if (r.incomplete) out.push(ui.notice('Alguna dimensión no se pudo evaluar; el veredicto es provisional.', 'warn', { icon: 'flag' }));
            if (r.summary && r.status === 'completed') {
              out.push(h('div', { class: 'rv-sec' }, h('h3', null, 'Resumen ejecutivo'), ui.md(r.summary),
                r.summary_source === 'fallback' ? h('div', { class: 'muted small' }, 'Resumen automático: el IT Manager no pudo redactarlo' + (r.summary_error ? ' (' + r.summary_error + ')' : '') + '.') : null));
            }
            out.push(h('div', { class: 'rv-sec' }, h('h3', null, 'Por especialidad'), h('div', { class: 'rv-dims' }, (r.dimensions || []).map((d) => {
              const a = TM.agent(d.agent_id);
              return h('div', { class: 'rv-dim' + (d.status === 'failed' ? ' failed' : '') },
                h('div', { class: 'row', style: 'gap:8px' }, icon(DIM_ICON[d.dimension] || 'spark', 15), h('b', { class: 'grow ellipsis' }, DIM[d.dimension] || d.dimension),
                  d.status === 'running' ? h('span', { class: 'spinner rv-spin' }) : h('b', { class: 'rv-ds', style: 'color:' + scoreColor(d.score) }, d.score == null ? 'n/d' : String(d.score))),
                ui.bar((d.score || 0) / 100, scoreColor(d.score)),
                h('div', { class: 'row muted small', style: 'gap:6px' }, ui.avatar(d.agent_id, 'sm'), h('span', { class: 'ellipsis' }, a ? a.name : d.agent_id || '')),
                d.status === 'failed' ? h('div', { class: 'rv-bad small' }, 'No evaluada: ' + (d.error || 'sin motivo')) : null,
                d.status === 'running' ? h('div', { class: 'muted small' }, 'Revisando…') : null,
                d.summary ? h('div', { class: 'small rv-dsum selectable' }, d.summary) : null);
            }))));
            if (r.cost) out.push(costBlock(r));
            if (r.model_spend && r.model_spend.cost_usd > 0) {
              out.push(h('div', { class: 'muted small' }, 'Gasto en modelos: ' + TM.money(r.model_spend.cost_usd, 'USD') + ' (' + r.model_spend.input_tokens.toLocaleString('es-ES') + ' tokens de entrada, ' + r.model_spend.output_tokens.toLocaleString('es-ES') + ' de salida). Cuenta para el presupuesto de los agentes.'));
            }
            if ((r.findings || []).length) out.push(findingsBlock(r.findings));
            else if (r.status === 'completed') out.push(ui.notice('Sin hallazgos.', 'ok', { icon: 'check' }));
            out.push(h('details', { class: 'rv-fold' }, h('summary', null, 'Diseño evaluado'),
              r.context_notes ? h('div', { class: 'rv-ctx' }, h('div', { class: 'muted small' }, 'Contexto'), h('div', { class: 'selectable' }, r.context_notes)) : null,
              h('pre', { class: 'rv-src selectable' }, r.content || '')));
            return out;
          }
          function costBlock(r) {
            const c = r.cost;
            const b = r.budget_monthly;
            const fit = b == null ? null : c.monthly_high <= b ? ['Dentro del presupuesto', 'ok'] : c.monthly_low <= b ? ['Puede pasarse del presupuesto', 'warn'] : ['Por encima del presupuesto', 'bad'];
            const listOf = (title, items) => (items && items.length ? h('div', null, h('div', { class: 'lbl' }, title), h('ul', { class: 'rv-ul' }, items.map((x) => h('li', null, x)))) : null);
            return h('div', { class: 'rv-sec' }, h('h3', null, 'Coste estimado'), h('div', { class: 'card rv-cost' },
              h('div', { class: 'row wrap' },
                h('div', { class: 'grow' }, h('div', { class: 'rv-range' }, money(c.monthly_low, c.currency) + ' – ' + money(c.monthly_high, c.currency)), h('div', { class: 'muted small' }, 'al mes · confianza ' + (CONF[c.confidence] || c.confidence || '—'))),
                b != null ? h('div', { class: 'col', style: 'gap:4px;align-items:flex-end' }, h('span', { class: 'muted small' }, 'Presupuesto ' + money(b, r.currency)), ui.badge(fit[0], fit[1], { dot: true })) : null),
              h('div', { class: 'rv-cols' }, listOf('Supuestos', c.assumptions), listOf('Lo que más pesa', c.drivers), listOf('Posibles ahorros', c.savings))));
          }
          function findingsBlock(findings) {
            const box = h('div', { class: 'col', style: 'gap:8px' });
            const paintF = () => box.replaceChildren(...findings.filter((f) => sev === 'all' || f.severity === sev).map((f) => {
              const s = SEV[f.severity] || [f.severity, ''];
              return h('div', { class: 'rv-f ' + f.severity },
                h('div', { class: 'row wrap', style: 'gap:8px' }, ui.badge(s[0], s[1], { dot: true }), h('b', { class: 'grow selectable' }, f.title),
                  ui.badge(DIM[f.dimension] || f.dimension), f.source && f.source !== 'agent' ? ui.badge(SOURCE[f.source] || f.source, 'vio') : null),
                f.detail ? h('div', { class: 'selectable rv-fd' }, f.detail) : null,
                f.recommendation ? h('div', { class: 'rv-rec selectable' }, icon('check', 14), h('div', null, h('b', null, 'Qué hacer: '), f.recommendation)) : null);
            }));
            const present = Object.keys(SEV).filter((k) => findings.some((f) => f.severity === k));
            const chips = ui.chips([{ id: 'all', label: 'Todos · ' + findings.length }, ...present.map((k) => ({ id: k, label: SEV[k][0] + ' · ' + findings.filter((f) => f.severity === k).length }))], sev, (id) => { sev = id; paintF(); });
            paintF();
            return h('div', { class: 'rv-sec' }, h('h3', null, 'Hallazgos (' + findings.length + ')'), chips, box);
          }
          load();
          dctx.poll(() => { if (r && r.status === 'running') load(); }, 2500);
        },
      });
    }

    /* ---------- informe para Docs: sin título repetido y sin líneas separadoras ---------- */
    function reportMarkdown(r) {
      const L = [];
      const v = VERDICT[r.verdict];
      L.push('**Veredicto:** ' + (v ? v[0] : 'Pendiente') + (r.overall_score == null ? '' : ' (' + r.overall_score + '/100)'));
      if (r.incomplete) L.push('', '**Atención:** alguna dimensión no se pudo evaluar; el veredicto es provisional.');
      if (r.summary) L.push('', '## Resumen', '', r.summary);
      L.push('', '## Puntuaciones', '', '| Dimensión | Puntuación | Estado |', '| --- | --- | --- |');
      for (const d of r.dimensions || []) L.push('| ' + (DIM[d.dimension] || d.dimension) + ' | ' + (d.score ?? 'n/d') + ' | ' + (DSTATUS[d.status] || d.status) + ' |');
      if (r.cost) {
        const c = r.cost;
        L.push('', '## Coste estimado', '', 'Entre ' + money(c.monthly_low, c.currency) + ' y ' + money(c.monthly_high, c.currency) + ' al mes (confianza ' + (CONF[c.confidence] || c.confidence) + ').');
        if (r.budget_monthly != null) L.push('', 'Presupuesto indicado: ' + money(r.budget_monthly, r.currency) + ' al mes.');
        for (const [t, items] of [['Supuestos', c.assumptions], ['Lo que más pesa', c.drivers], ['Posibles ahorros', c.savings]]) if (items && items.length) L.push('', '**' + t + '**', '', ...items.map((i) => '- ' + i));
      }
      L.push('', '## Hallazgos');
      if (!(r.findings || []).length) L.push('', 'Sin hallazgos.');
      for (const key of Object.keys(DIM)) {
        const items = (r.findings || []).filter((f) => f.dimension === key);
        if (!items.length) continue;
        L.push('', '### ' + DIM[key], '');
        for (const f of items) {
          L.push(('- **[' + (SEV[f.severity] || [f.severity])[0] + '] ' + f.title + '**' + (f.source && f.source !== 'agent' ? ' (' + (SOURCE[f.source] || f.source).toLowerCase() + ')' : '') + '. ' + (f.detail || '')).trim());
          if (f.recommendation) L.push('  Recomendación: ' + f.recommendation);
        }
      }
      return L.join('\n');
    }
    async function copyReport(r) {
      const text = reportMarkdown(r);
      try { await navigator.clipboard.writeText(text); TM.toast('Informe copiado: pégalo en Docs', { kind: 'ok' }); }
      catch {
        const t = ui.textarea({ value: text, rows: 16, code: true });
        TM.modal({ title: 'Informe en Markdown', sub: 'Cópialo y pégalo en Docs.', wide: true, body: t, cancel: false, actions: [{ label: 'Cerrar', run: () => true }] });
        setTimeout(() => t.select(), 60);
      }
    }

    /* ---------- arranque ---------- */
    paint();
    if (param === 'nueva') newReview();
    else if (param) showReview(param);
    ctx.onChange(() => reload());
    ctx.poll(() => { if (list.some((r) => r.status === 'running')) reload(); }, 3000);
  },
});
