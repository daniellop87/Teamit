// Paneles: lo que cuentan los agentes, de un vistazo (el esquema vive en src/panel.js; el servidor ya lo ha validado,
// recortado y le ha puesto los enlaces). Aquí solo se dibuja, con piezas propias y nodos de texto: nunca se pinta HTML que
// venga del modelo. Los gráficos son SVG o cajas de CSS, sin bibliotecas (Teamit funciona sin conexión).
//
//   TM.panel.render(panel, ctx)      el panel. ctx: { reply(texto) } para la opción «responder» de una decisión.
//   TM.panel.box({ panel, source, kind, id, onMade, ctx })   con su cabecera («Resumen automático», «Hazme un panel»).
//   TM.panel.lazy({ kind, id, ctx, skipAuto })               lo pide al servidor (GET /api/panels/<kind>/<id>) y lo pinta.
//   TM.panel.makeBtn(kind, id, onMade)                       el botón «Hazme un panel».
(function () {
  const { h, ui, api, icon } = TM;
  const TYPES = new Set(['resumen', 'estado', 'kpis', 'medidor', 'barras', 'lineas', 'donut', 'apiladas', 'tabla', 'entidades', 'linea_tiempo', 'pasos', 'checklist', 'decision', 'riesgos', 'nota']);
  // Lo que ocupa todo el ancho; lo demás se reparte en columnas si cabe.
  const WIDE = new Set(['resumen', 'estado', 'kpis', 'entidades', 'tabla', 'decision', 'nota']);
  // Colores de las series (validados para contraste y daltonismo sobre la superficie oscura de Teamit): azul, aguamarina,
  // violeta, ámbar y magenta, siempre en este orden. El estado (ok, atención, mal) usa los de la aplicación, con icono y texto.
  const SERIES = ['var(--pn-1)', 'var(--pn-2)', 'var(--pn-3)', 'var(--pn-4)', 'var(--pn-5)'];
  const DARK_INK = new Set([3]); // el ámbar lleva texto oscuro encima
  const TONE = {
    ok: { cls: 'ok', icon: 'check', label: 'Bien' },
    aviso: { cls: 'warn', icon: 'bang', label: 'Atención' },
    mal: { cls: 'bad', icon: 'x', label: 'Mal' },
    neutro: { cls: '', icon: 'spark', label: '' },
  };
  const RISK = { alto: ['Alto', 'bad'], medio: ['Medio', 'warn'], bajo: ['Bajo', ''] };
  const ENT_ICON = { ticket: 'board', persona: 'person', cliente: 'building', equipo: 'vm' };
  const nf = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 });
  const fmt = (n, unit) => nf.format(n) + (unit ? ' ' + unit : '');
  const compact = (n) => (Math.abs(n) >= 10000 ? new Intl.NumberFormat('es-ES', { notation: 'compact', maximumFractionDigits: 1 }).format(n) : nf.format(n));
  const svgNS = 'http://www.w3.org/2000/svg';
  const s = (tag, attrs, ...kids) => {
    const n = document.createElementNS(svgNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
    kids.flat().forEach((c) => { if (c != null) n.append(c instanceof Node ? c : document.createTextNode(String(c))); });
    return n;
  };

  /* ---------- tooltip (uno para todos) ---------- */
  let tipEl = null;
  function showTip(target, text, x, y) {
    if (!tipEl) { tipEl = h('div', { class: 'pn-tip', role: 'tooltip' }); document.body.append(tipEl); }
    tipEl.textContent = text;
    tipEl.classList.add('on');
    const r = target.getBoundingClientRect();
    const px = x ?? r.left + r.width / 2, py = y ?? r.top;
    const w = tipEl.offsetWidth, hh = tipEl.offsetHeight;
    tipEl.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, px - w / 2)) + 'px';
    tipEl.style.top = Math.max(8, py - hh - 8) + 'px';
  }
  const hideTip = () => { if (tipEl) tipEl.classList.remove('on'); };
  /** Un elemento con su texto al pasar por encima o al llegar con el teclado (y el mismo texto para el lector de pantalla). */
  function tip(el, text) {
    el.setAttribute('tabindex', '0');
    el.setAttribute('aria-label', text);
    el.addEventListener('pointerenter', () => showTip(el, text));
    el.addEventListener('pointerleave', hideTip);
    el.addEventListener('focus', () => showTip(el, text));
    el.addEventListener('blur', hideTip);
    return el;
  }

  /* ---------- piezas comunes ---------- */
  const head = (t, right) => (t || right ? h('div', { class: 'pn-h' }, h('span', { class: 'grow' }, t || ''), right || null) : null);
  // «Atención» lleva una exclamación (la aplicación no tiene ese icono); el resto, los de siempre.
  const toneIcon = (name, size, sw) => (name !== 'bang' ? icon(name, size, sw)
    : h('span', { style: 'display:inline-grid;place-items:center;flex:none' }, s('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': sw, 'stroke-linecap': 'round', 'aria-hidden': 'true' },
      s('line', { x1: 12, y1: 5, x2: 12, y2: 14 }), s('line', { x1: 12, y1: 19, x2: 12.01, y2: 19 }))));
  const toneMark = (t) => {
    const x = TONE[t];
    if (!x || !x.label) return null;
    return h('span', { class: 'pn-tone ' + x.cls, title: x.label, 'aria-label': x.label }, toneIcon(x.icon, 12, 2.2));
  };
  /** Ver los datos de un gráfico como tabla (el gráfico nunca es la única forma de leerlos). */
  function dataTable(cols, rows) {
    return h('details', { class: 'pn-data' }, h('summary', null, 'Ver los datos'),
      h('table', { class: 'pn-table sm' }, h('thead', null, h('tr', null, cols.map((c) => h('th', null, c)))),
        h('tbody', null, rows.map((r) => h('tr', null, r.map((c, i) => h(i ? 'td' : 'th', { scope: i ? null : 'row', class: i ? 'num' : null }, c)))))));
  }
  function openLink(link) {
    if (!link) return;
    if (link.startsWith('#/')) { TM.closeDrawer(); location.hash = link; } else if (/^https:\/\//.test(link)) TM.inv('open_url', { url: link });
  }
  function chip(e) {
    const label = [e.nombre, e.estado, e.prioridad].filter(Boolean).join(' · ');
    const tag = e.enlace ? 'button' : 'span';
    const el = h(tag, { class: 'pn-ent' + (e.enlace ? ' link' : ''), type: e.enlace ? 'button' : null, title: e.enlace ? 'Abrir ' + e.nombre : label, onclick: e.enlace ? () => openLink(e.enlace) : null },
      icon(ENT_ICON[e.tipo] || 'board', 13), h('span', { class: 'pn-ent-n' }, e.nombre),
      e.estado ? h('span', { class: 'pn-ent-s' + (e.tono && TONE[e.tono] ? ' ' + TONE[e.tono].cls : '') }, e.estado) : null,
      e.prioridad ? h('span', { class: 'pn-ent-p' }, e.prioridad) : null,
      e.enlace && !e.enlace.startsWith('#/') ? icon('out', 11) : null);
    if (e.enlace) el.setAttribute('aria-label', 'Abrir ' + label);
    return el;
  }

  /* ---------- cada componente ---------- */
  const R = {};
  R.resumen = (c) => h('p', { class: 'pn-tldr selectable' }, c.texto);
  R.nota = (c) => ui.notice(c.texto, (TONE[c.tono] || TONE.neutro).cls, { icon: c.tono === 'mal' ? 'x' : c.tono === 'ok' ? 'check' : 'flag' });
  R.estado = (c) => {
    const t = TONE[c.nivel] || TONE.neutro;
    return h('div', { class: 'pn-state ' + t.cls, role: 'status' },
      h('span', { class: 'pn-state-i' }, toneIcon(t.icon, 16, 2.2)),
      h('div', { class: 'grow' }, h('b', null, c.titulo), c.motivo ? h('div', { class: 'muted small selectable' }, c.motivo) : null));
  };
  R.kpis = (c) => h('div', { class: 'pn-kpis' }, c.items.map((k) => {
    let trend = null;
    if (Array.isArray(k.tendencia)) trend = spark(k.tendencia, k.etiqueta);
    else if (k.tendencia) trend = h('span', { class: 'pn-trend' }, icon(k.tendencia === 'sube' ? 'chev' : k.tendencia === 'baja' ? 'down' : 'more', 12), { sube: 'Sube', baja: 'Baja', igual: 'Igual' }[k.tendencia]);
    return h('div', { class: 'pn-kpi' },
      h('div', { class: 'pn-kpi-l' }, h('span', { class: 'grow' }, k.etiqueta), toneMark(k.tono)),
      h('div', { class: 'pn-kpi-v selectable' }, k.valor),
      k.detalle || trend ? h('div', { class: 'pn-kpi-d' }, k.detalle ? h('span', { class: 'grow' }, k.detalle) : h('span', { class: 'grow' }), trend) : null);
  }));
  function spark(pts, label) {
    const w = 72, hh = 22, min = Math.min(...pts), max = Math.max(...pts), span = max - min || 1;
    const xy = pts.map((v, i) => [(i / (pts.length - 1)) * (w - 4) + 2, hh - 3 - ((v - min) / span) * (hh - 6)]);
    const svg = s('svg', { width: w, height: hh, viewBox: `0 0 ${w} ${hh}`, class: 'pn-spark', role: 'img', 'aria-label': `${label}: de ${nf.format(pts[0])} a ${nf.format(pts.at(-1))}` },
      s('polyline', { points: xy.map((p) => p.join(',')).join(' '), fill: 'none', stroke: 'var(--tx4)', 'stroke-width': 1.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }),
      s('circle', { cx: xy.at(-1)[0], cy: xy.at(-1)[1], r: 2.5, fill: 'var(--pn-1)' }));
    return svg;
  }
  R.medidor = (c) => {
    const ratio = Math.max(0, Math.min(1, c.valor / c.objetivo));
    const t = TONE[c.tono] || TONE.neutro;
    const bar = h('div', { class: 'pn-meter ' + t.cls }, h('i', { style: 'width:' + (ratio * 100).toFixed(1) + '%' }));
    tip(bar, `${c.etiqueta}: ${fmt(c.valor, c.unidad)} de ${fmt(c.objetivo, c.unidad)} (${Math.round((c.valor / c.objetivo) * 100)} %)`);
    bar.setAttribute('role', 'meter'); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', String(c.objetivo)); bar.setAttribute('aria-valuenow', String(c.valor));
    return h('div', { class: 'pn-block' }, head(c.etiqueta, toneMark(c.tono)),
      h('div', { class: 'pn-meter-v' }, h('b', null, fmt(c.valor, c.unidad)), h('span', { class: 'muted' }, ' de ' + fmt(c.objetivo, c.unidad)), h('span', { class: 'grow' }), h('span', { class: 'muted small' }, Math.round((c.valor / c.objetivo) * 100) + ' %')),
      bar);
  };
  R.barras = (c) => {
    const max = Math.max(...c.items.map((b) => b.valor), 0) || 1;
    return h('div', { class: 'pn-block', role: 'group', 'aria-label': 'Gráfico de barras: ' + (c.titulo || 'cantidades') }, head(c.titulo),
      h('div', { class: 'pn-bars' }, c.items.map((b) => {
        const bar = h('div', { class: 'pn-bar-t' }, b.valor > 0 ? h('i', { style: 'width:' + Math.max(1.5, (b.valor / max) * 100).toFixed(1) + '%' }) : null);
        tip(bar, `${b.etiqueta}: ${fmt(b.valor, c.unidad)}`);
        return h('div', { class: 'pn-bar' }, h('span', { class: 'pn-bar-l', title: b.etiqueta }, b.etiqueta), bar, h('span', { class: 'pn-bar-v' }, compact(b.valor)));
      })),
      dataTable([c.titulo || 'Elemento', c.unidad ? 'Valor (' + c.unidad + ')' : 'Valor'], c.items.map((b) => [b.etiqueta, nf.format(b.valor)])));
  };
  // Un total repartido en partes: una barra segmentada (se lee mejor que un donut), cada parte con su porcentaje y su leyenda.
  R.donut = (c) => {
    const total = c.items.reduce((a, b) => a + b.valor, 0) || 1;
    const seg = h('div', { class: 'pn-seg' }, c.items.map((p, i) => {
      const pct = (p.valor / total) * 100;
      const el = h('div', { class: 'pn-seg-b', style: `flex:${p.valor} 1 0;background:${SERIES[i % SERIES.length]};color:${DARK_INK.has(i) ? '#0b0b0b' : '#fff'}` }, pct >= 12 ? Math.round(pct) + ' %' : '');
      return tip(el, `${p.etiqueta}: ${fmt(p.valor, c.unidad)} (${Math.round(pct)} %)`);
    }));
    return h('div', { class: 'pn-block', role: 'group', 'aria-label': 'Reparto: ' + (c.titulo || '') }, head(c.titulo, h('span', { class: 'muted small' }, 'Total ' + fmt(total, c.unidad))), seg,
      h('div', { class: 'pn-legend' }, c.items.map((p, i) => h('span', { class: 'pn-key' }, h('i', { style: 'background:' + SERIES[i % SERIES.length] }), p.etiqueta, h('b', null, compact(p.valor))))),
      dataTable([c.titulo || 'Parte', 'Valor', '%'], c.items.map((p) => [p.etiqueta, nf.format(p.valor), Math.round((p.valor / total) * 100) + ' %'])));
  };
  R.apiladas = (c) => {
    const totals = c.etiquetas.map((_, i) => c.series.reduce((a, sr) => a + Math.max(0, sr.valores[i] || 0), 0));
    const max = Math.max(...totals, 0) || 1;
    return h('div', { class: 'pn-block', role: 'group', 'aria-label': 'Barras apiladas: ' + (c.titulo || '') }, head(c.titulo),
      c.series.length > 1 ? h('div', { class: 'pn-legend top' }, c.series.map((sr, i) => h('span', { class: 'pn-key' }, h('i', { style: 'background:' + SERIES[i] }), sr.nombre))) : null,
      h('div', { class: 'pn-bars' }, c.etiquetas.map((lab, i) => h('div', { class: 'pn-bar' }, h('span', { class: 'pn-bar-l', title: lab }, lab),
        h('div', { class: 'pn-bar-t stack' }, h('div', { class: 'pn-stack', style: 'width:' + Math.max(1.5, (totals[i] / max) * 100).toFixed(1) + '%' },
          c.series.map((sr, j) => (sr.valores[i] > 0 ? tip(h('i', { style: `flex:${sr.valores[i]} 1 0;background:${SERIES[j]}` }), `${lab} · ${sr.nombre}: ${fmt(sr.valores[i], c.unidad)}`) : null)))),
        h('span', { class: 'pn-bar-v' }, compact(totals[i]))))),
      dataTable(['', ...c.series.map((sr) => sr.nombre), 'Total'], c.etiquetas.map((lab, i) => [lab, ...c.series.map((sr) => nf.format(sr.valores[i] || 0)), nf.format(totals[i])])));
  };
  // Líneas: SVG del ancho real del hueco (se redibuja al cambiar de tamaño), con retícula fina, el último valor de cada serie
  // y, al pasar por encima, una línea vertical con los valores de ese punto.
  R.lineas = (c) => {
    const box = h('div', { class: 'pn-line', role: 'img', 'aria-label': 'Gráfico de líneas: ' + (c.titulo || '') + '. ' + c.series.map((sr) => sr.nombre + ' de ' + nf.format(sr.valores[0]) + ' a ' + nf.format(sr.valores.at(-1))).join('; ') });
    const draw = (W) => {
      if (W < 120) return;
      const H = 170, L = 36, Rr = 44, T = 10, B = 24;
      const all = c.series.flatMap((sr) => sr.valores);
      const lo = Math.min(0, ...all), hiRaw = Math.max(...all, 1);
      const step = niceStep((hiRaw - lo) / 4);
      const hi = Math.ceil(hiRaw / step) * step;
      const n = c.etiquetas.length;
      const x = (i) => L + (n === 1 ? 0 : (i / (n - 1)) * (W - L - Rr));
      const y = (v) => T + (1 - (v - lo) / (hi - lo || 1)) * (H - T - B);
      const svg = s('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
      for (let v = lo; v <= hi + 1e-9; v += step) {
        svg.append(s('line', { x1: L, x2: W - Rr, y1: y(v), y2: y(v), stroke: v === lo ? 'var(--pn-axis)' : 'var(--pn-grid)', 'stroke-width': 1 }));
        svg.append(s('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'pn-ax' }, compact(v)));
      }
      const ticks = n <= 6 ? [...Array(n).keys()] : [0, Math.floor((n - 1) / 2), n - 1];
      for (const i of ticks) svg.append(s('text', { x: x(i), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle', class: 'pn-ax' }, c.etiquetas[i]));
      c.series.forEach((sr, j) => {
        svg.append(s('polyline', { points: sr.valores.map((v, i) => `${x(i)},${y(v)}`).join(' '), fill: 'none', stroke: SERIES[j], 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
        const lx = x(n - 1), ly = y(sr.valores[n - 1]);
        svg.append(s('circle', { cx: lx, cy: ly, r: 4, fill: SERIES[j], stroke: 'var(--s1)', 'stroke-width': 2 }));
        svg.append(s('text', { x: lx + 8, y: ly + 4, class: 'pn-val' }, compact(sr.valores[n - 1])));
      });
      const cross = s('line', { y1: T, y2: H - B, stroke: 'var(--line3)', 'stroke-width': 1, visibility: 'hidden' });
      svg.append(cross);
      svg.addEventListener('pointermove', (e) => {
        const r = svg.getBoundingClientRect();
        const px = e.clientX - r.left;
        const i = Math.max(0, Math.min(n - 1, Math.round(((px - L) / (W - L - Rr)) * (n - 1))));
        cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
        showTip(svg, c.etiquetas[i] + ' · ' + c.series.map((sr) => sr.nombre + ': ' + fmt(sr.valores[i], c.unidad)).join(' · '), r.left + x(i), r.top + T);
      });
      svg.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
      box.replaceChildren(svg);
    };
    let last = 0;
    const ro = new ResizeObserver((es) => { const w = Math.floor(es[0].contentRect.width); if (w && w !== last) { last = w; draw(w); } });
    ro.observe(box);
    return h('div', { class: 'pn-block' }, head(c.titulo),
      c.series.length > 1 ? h('div', { class: 'pn-legend top' }, c.series.map((sr, i) => h('span', { class: 'pn-key line' }, h('i', { style: 'background:' + SERIES[i] }), sr.nombre))) : null,
      box,
      dataTable(['', ...c.series.map((sr) => sr.nombre)], c.etiquetas.map((lab, i) => [lab, ...c.series.map((sr) => nf.format(sr.valores[i]))])));
  };
  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }
  R.tabla = (c) => h('div', { class: 'pn-block' }, head(c.titulo), h('div', { class: 'pn-table-w' }, h('table', { class: 'pn-table' },
    h('thead', null, h('tr', null, c.columnas.map((col) => h('th', null, col)))),
    h('tbody', null, c.filas.map((r) => h('tr', null, r.map((cell) => h('td', null,
      cell.ref ? chip({ tipo: 'ticket', nombre: cell.texto, enlace: cell.enlace }) : cell.tono && TONE[cell.tono] && TONE[cell.tono].cls ? ui.badge(cell.texto, TONE[cell.tono].cls, { dot: true }) : cell.texto))))))));
  R.entidades = (c) => h('div', { class: 'pn-block' }, head(c.titulo, c.total ? h('span', { class: 'muted small' }, c.items.length + ' de ' + c.total) : null),
    h('div', { class: 'pn-ents' }, c.items.map(chip), c.total && c.total > c.items.length ? h('span', { class: 'pn-more' }, '+' + (c.total - c.items.length) + ' más') : null));
  R.linea_tiempo = (c) => {
    const today = new Date(); const iso = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const rows = [];
    let marked = false;
    for (const e of c.items) {
      if (!marked && e.fecha > iso) { rows.push(h('li', { class: 'pn-tl-now' }, h('span', { class: 'pn-tl-d' }, 'Hoy'), h('span', { class: 'pn-tl-dot' }), h('span', { class: 'muted small' }, ''))); marked = true; }
      const d = new Date(e.fecha + 'T12:00:00');
      const t = TONE[e.tono];
      rows.push(h('li', { class: e.fecha < iso ? 'past' : 'next' },
        h('time', { class: 'pn-tl-d', datetime: e.fecha }, d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' })),
        h('span', { class: 'pn-tl-dot' + (t && t.cls ? ' ' + t.cls : '') }),
        h('span', { class: 'pn-tl-t selectable' }, e.texto, t && t.label && t.cls ? h('span', { class: 'pn-tl-tag ' + t.cls }, ' · ' + t.label) : null)));
    }
    return h('div', { class: 'pn-block' }, head(c.titulo || 'Fechas'), h('ol', { class: 'pn-tl' }, rows));
  };
  R.pasos = (c, kind) => {
    const done = c.items.filter((x) => x.hecho).length;
    return h('div', { class: 'pn-block' }, head(c.titulo || (kind === 'checklist' ? 'Comprobaciones' : 'Pasos'), h('span', { class: 'muted small' }, done + ' de ' + c.items.length + (kind === 'checklist' ? ' hechas' : ' hechos'))),
      done ? h('div', { class: 'pn-meter ok thin', role: 'img', 'aria-label': done + ' de ' + c.items.length + ' hechos' }, h('i', { style: 'width:' + ((done / c.items.length) * 100).toFixed(1) + '%' })) : null,
      h(kind === 'checklist' ? 'ul' : 'ol', { class: 'pn-steps' }, c.items.map((it, i) => h('li', { class: it.hecho ? 'done' : '' },
        h('span', { class: 'pn-step-i', 'aria-label': it.hecho ? 'Hecho' : 'Pendiente' }, it.hecho ? icon('check', 12, 2.6) : kind === 'checklist' ? null : String(i + 1)),
        h('span', { class: 'selectable' }, it.texto)))));
  };
  R.checklist = (c) => R.pasos(c, 'checklist');
  R.riesgos = (c) => h('div', { class: 'pn-block' }, head('Riesgos'), h('ul', { class: 'pn-risks' }, c.items.map((r) => {
    const [lab, cls] = RISK[r.nivel] || RISK.medio;
    return h('li', null, ui.badge(lab, cls, { dot: true }), h('span', { class: 'selectable' }, r.texto));
  })));
  R.decision = (c, _k, ctx) => h('div', { class: 'pn-decision' },
    h('div', { class: 'pn-q' }, icon('chev', 15, 2.2), h('b', null, c.pregunta)),
    h('div', { class: 'row wrap', style: 'gap:8px' }, c.opciones.map((o, i) => ui.btn(o.etiqueta, {
      primary: i === 0, title: { proponer: 'El IT Manager lo prepara como propuesta; no se hace nada hasta que lo apruebes', recordatorio: 'Te lo apuntas en Recordatorios (lo confirmas antes)', asignar: 'Eliges a quién darle la incidencia (pide tu «sí»)', responder: 'Contestas con este texto (lo revisas antes de enviarlo)' }[o.accion],
      onclick: () => decide(o, ctx || {}),
    }))),
    h('div', { class: 'muted small' }, 'Nada se hace sin tu «sí».'));

  /** Lo que hace cada opción de una decisión: siempre por los caminos de siempre, que piden confirmación. */
  async function decide(o, ctx) {
    if (o.accion === 'proponer') {
      const ok = await TM.confirm('El IT Manager lo preparará como propuesta y no hará nada hasta que la apruebes: «' + o.texto + '»', { title: 'Pedírselo al IT Manager', ok: 'Pedírselo' });
      if (!ok) return;
      const p = TM.project();
      const r = await api('panels/decide', { method: 'POST', body: { accion: 'proponer', texto: o.texto, project_id: p ? p.id : null } });
      TM.closeDrawer();
      TM.go('conversacion', r.conversation_id);
    } else if (o.accion === 'recordatorio') {
      const text = await TM.ask('Qué te recuerdo y cuándo', { title: 'Apuntar un recordatorio', value: [o.texto, o.cuando].filter(Boolean).join(' '), ok: 'Apuntar' });
      if (!text) return;
      const q = await api('reminders/parse', { method: 'POST', body: { text } });
      await api('reminders', { method: 'POST', body: { title: q.title, due_at: q.due_at, all_day: q.all_day, repeat: q.repeat } });
      TM.toast('Apuntado' + (q.when ? ': ' + q.when : ''), { kind: 'ok' });
    } else if (o.accion === 'asignar') {
      if (TM.suggestPeople) TM.suggestPeople({ kind: 'ticket', ref: o.ref });
    } else if (o.accion === 'responder') {
      if (ctx.reply) ctx.reply(o.texto); else if (TM.askManager) TM.askManager(o.texto);
    }
  }

  /* ---------- el panel entero ---------- */
  function render(panel, ctx) {
    const root = h('div', { class: 'pn' });
    if (!panel || !Array.isArray(panel.componentes)) return root;
    for (const c of panel.componentes) {
      if (!c || !TYPES.has(c.tipo) || !R[c.tipo]) continue;
      let el;
      try { el = R[c.tipo](c, c.tipo, ctx); } catch (e) { console.error('panel', c.tipo, e); continue; }
      if (!el) continue;
      el.classList.add('pn-c', 'pn-' + c.tipo.replace('_', '-'));
      if (WIDE.has(c.tipo)) el.classList.add('wide');
      root.append(el);
    }
    return root;
  }

  const SOURCE = { auto: ['Resumen automático', 'Sacado del texto sin IA: cifras, incidencias, fechas y pasos.'], ia: ['Hecho con IA', 'Lo resumió un modelo barato a partir del texto.'], agente: ['', ''] };
  function makeBtn(kind, id, onMade, o = {}) {
    return ui.btn(o.label || 'Hazme un panel', { small: true, ghost: !o.solid, icon: 'spark', title: 'Convierte el texto en un panel (una llamada pequeña a la IA; se guarda y no se repite)',
      onclick: async () => {
        const r = await api('panels/' + kind + '/' + encodeURIComponent(id), { method: 'POST' });
        TM.toast(r.cached ? 'Ya estaba hecho' : 'Panel hecho', { kind: 'ok' });
        if (onMade) onMade(r);
      } });
  }
  /** El panel con su cabecera: de dónde sale y, si es automático, el botón para hacerlo mejor. */
  function box(o) {
    const src = o.source || (o.panel && o.panel.auto ? 'auto' : 'agente');
    // Si el modelo no dio un panel válido se guardó el automático: se dice que es automático (y no se vuelve a pedir).
    const [lab, why] = SOURCE[o.panel && o.panel.auto ? 'auto' : src] || SOURCE.agente;
    const canMake = o.kind && o.id && (src === 'auto' || !o.panel);
    const top = h('div', { class: 'pn-top' },
      h('span', { class: 'pn-top-t' }, icon('spark', 14), o.title || 'De un vistazo'),
      lab ? ui.badge(lab, src === 'ia' ? 'vio' : '', { title: why }) : null,
      h('span', { class: 'grow' }),
      canMake ? makeBtn(o.kind, o.id, o.onMade) : null);
    if (!o.panel) return h('div', { class: 'pn-box empty' }, top);
    return h('div', { class: 'pn-box' + (o.flat ? ' flat' : '') }, top, render(o.panel, o.ctx));
  }
  /** Pide el panel al servidor y lo pinta. skipAuto: si solo hay uno automático, solo el botón. */
  function lazy(o) {
    const wrap = h('div', { class: 'pn-lazy' });
    const load = () => api('panels/' + o.kind + '/' + encodeURIComponent(o.id)).then((r) => {
      const auto = r.source === 'auto';
      const show = r.panel && !(auto && o.skipAuto);
      wrap.replaceChildren(box({ ...o, panel: show ? r.panel : null, source: show ? r.source : null, onMade: () => load() }));
    }).catch(() => wrap.replaceChildren());
    load();
    return wrap;
  }

  TM.panel = { render, box, lazy, makeBtn, decide };
})();
