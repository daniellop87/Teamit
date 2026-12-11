// Gráficos de las vistas: SVG propio, sin librerías. Las escalas y colocaciones son funciones puras (V.charts.*) que
// prueban los tests; el dibujo usa dom.js. Reglas de diseño: un solo eje, barras de 24 px como mucho con el extremo de
// datos redondeado (4 px), líneas de 2 px, marcadores de 8 px con anillo del color del fondo, 2 px entre piezas, leyenda
// cuando hay dos series o más, rejilla fina, líneas de referencia discontinuas, información al pasar y «Ver los datos».
(function (V) {
  'use strict';
  const { el, svg, svgRoot, tip, fmtNum, withUnit, colorOf } = V.dom;

  /* ================================================================ escalas (puras) */

  /** Marcas «redondas» para un eje: { min, max, step, ticks }. Siempre incluye el 0 si el rango lo cruza o lo toca. */
  function niceTicks(lo, hi, count) {
    count = count || 5;
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
    if (lo > hi) { const t = lo; lo = hi; hi = t; }
    if (lo === hi) { if (lo === 0) hi = 1; else if (lo > 0) lo = 0; else hi = 0; }
    const raw = (hi - lo) / Math.max(1, count);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
    const min = Math.floor(lo / step + 1e-9) * step, max = Math.ceil(hi / step - 1e-9) * step;
    const ticks = [];
    for (let v = min; v <= max + step / 2; v += step) ticks.push(Math.round(v / step) * step === 0 ? 0 : +(Math.round(v / step) * step).toPrecision(12));
    return { min, max: max === min ? min + step : max, step, ticks };
  }
  /** Escala lineal: d0..d1 → r0..r1. */
  function linear(d0, d1, r0, r1) {
    const k = d1 === d0 ? 0 : (r1 - r0) / (d1 - d0);
    const f = (v) => r0 + (v - d0) * k;
    f.invert = (r) => (k ? d0 + (r - r0) / k : d0);
    return f;
  }
  /** Bandas: n categorías en un ancho; x(i) es el principio de la banda, bw su ancho. */
  function band(n, r0, r1, pad) {
    const step = (r1 - r0) / Math.max(1, n);
    const p = pad == null ? 0.2 : pad;
    return { step, bw: step * (1 - p), x: (i) => r0 + step * i + (step * p) / 2, c: (i) => r0 + step * i + step / 2 };
  }
  /** Tramos de un histograma: [{ x0, x1, count }]. */
  function histogramBins(values, bins) {
    const vs = (values || []).filter((v) => Number.isFinite(v));
    if (!vs.length) return [];
    let lo = Math.min(...vs), hi = Math.max(...vs);
    const n = Math.max(1, Math.min(30, bins || Math.ceil(Math.sqrt(vs.length))));
    if (lo === hi) { lo -= 0.5; hi += 0.5; }
    const w = (hi - lo) / n;
    const out = Array.from({ length: n }, (_, i) => ({ x0: lo + i * w, x1: lo + (i + 1) * w, count: 0 }));
    for (const v of vs) out[Math.min(n - 1, Math.floor((v - lo) / w))].count++;
    return out;
  }
  /** Mapa de áreas «squarified»: items {value} ordenados de mayor a menor → [{ x, y, w, h, item }]. */
  function squarify(items, x, y, w, h) {
    const list = items.filter((i) => i.value > 0).slice().sort((a, b) => b.value - a.value);
    const total = list.reduce((s, i) => s + i.value, 0);
    const out = [];
    if (!total || w <= 0 || h <= 0) return out;
    const scale = (w * h) / total;
    let rest = list.map((i) => ({ item: i, area: i.value * scale }));
    let rx = x, ry = y, rw = w, rh = h;
    const worst = (row, side) => { const s = row.reduce((a, r) => a + r.area, 0); let m = 0; for (const r of row) { const q = Math.max((side * side * r.area) / (s * s), (s * s) / (side * side * r.area)); if (q > m) m = q; } return m; };
    while (rest.length) {
      const side = Math.min(rw, rh);
      const row = [rest[0]];
      let i = 1;
      while (i < rest.length && worst(row.concat(rest[i]), side) <= worst(row, side)) { row.push(rest[i]); i++; }
      rest = rest.slice(i);
      const s = row.reduce((a, r) => a + r.area, 0);
      if (rw >= rh) { const cw = s / rh; let cy = ry; for (const r of row) { const ch = r.area / cw; out.push({ x: rx, y: cy, w: cw, h: ch, item: r.item }); cy += ch; } rx += cw; rw -= cw; }
      else { const ch = s / rw; let cx = rx; for (const r of row) { const cw = r.area / ch; out.push({ x: cx, y: ry, w: cw, h: ch, item: r.item }); cx += cw; } ry += ch; rh -= ch; }
    }
    return out;
  }
  /** Colocación de un diagrama de flujos: columnas por camino más largo, alturas proporcionales. */
  function sankeyLayout(nodes, links, W, H, o) {
    o = o || {};
    const nodeW = o.nodeW || 12, gap = o.gap || 10;
    const byId = new Map(nodes.map((n) => [n.id, { id: n.id, label: n.label || n.id, in: 0, out: 0, col: 0, links: [] }]));
    const ls = links.filter((l) => byId.has(l.from) && byId.has(l.to) && l.from !== l.to && l.value > 0);
    for (const l of ls) { byId.get(l.from).out += l.value; byId.get(l.to).in += l.value; }
    // columnas: camino más largo desde un origen (con tope para ciclos)
    for (let pass = 0; pass < nodes.length; pass++) {
      let changed = false;
      for (const l of ls) { const a = byId.get(l.from), b = byId.get(l.to); if (b.col < a.col + 1 && a.col + 1 < nodes.length) { b.col = a.col + 1; changed = true; } }
      if (!changed) break;
    }
    const cols = Math.max(...[...byId.values()].map((n) => n.col), 0) + 1;
    const groups = Array.from({ length: cols }, () => []);
    for (const n of byId.values()) groups[n.col].push(n);
    const size = (n) => Math.max(n.in, n.out, 0.0001);
    const k = Math.min(...groups.filter((g) => g.length).map((g) => (H - gap * (g.length - 1)) / g.reduce((s, n) => s + size(n), 0)));
    const colX = linear(0, Math.max(1, cols - 1), 0, W - nodeW);
    for (const g of groups) {
      const used = g.reduce((s, n) => s + size(n) * k, 0) + gap * (g.length - 1);
      let yy = (H - used) / 2;
      for (const n of g) { n.x = cols === 1 ? 0 : colX(n.col); n.y = yy; n.h = Math.max(2, size(n) * k); yy += n.h + gap; n.inY = n.y; n.outY = n.y; }
    }
    const outLinks = ls.map((l) => {
      const a = byId.get(l.from), b = byId.get(l.to);
      const w = Math.max(1, l.value * k);
      const r = { from: a, to: b, value: l.value, w, y0: a.outY + w / 2, y1: b.inY + w / 2 };
      a.outY += w; b.inY += w;
      return r;
    });
    return { nodes: [...byId.values()], links: outLinks, nodeW };
  }

  /* ================================================================ piezas comunes */

  const HEIGHT = { sm: 170, md: 230, lg: 310 };
  // Ancho de dibujo (unidades del viewBox). Se ajusta al ancho real del hueco (render.js, fitChart) para que el texto
  // salga siempre a su tamaño: 600 de partida.
  let W = 600;
  const textW = (s, px) => String(s).length * (px || 11) * 0.56;
  const clipLabel = (s, max) => { s = String(s == null ? '' : s); return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s; };
  /** Barra con el extremo de datos redondeado (dir: up, down, right, left). */
  function barPath(x, y, w, h, dir, r) {
    r = Math.max(0, Math.min(r == null ? 4 : r, w / 2, h / 2));
    if (w <= 0 || h <= 0) return '';
    if (dir === 'right') return 'M' + x + ',' + y + 'H' + (x + w - r) + 'Q' + (x + w) + ',' + y + ' ' + (x + w) + ',' + (y + r) + 'V' + (y + h - r) + 'Q' + (x + w) + ',' + (y + h) + ' ' + (x + w - r) + ',' + (y + h) + 'H' + x + 'Z';
    if (dir === 'left') return 'M' + (x + w) + ',' + y + 'H' + (x + r) + 'Q' + x + ',' + y + ' ' + x + ',' + (y + r) + 'V' + (y + h - r) + 'Q' + x + ',' + (y + h) + ' ' + (x + r) + ',' + (y + h) + 'H' + (x + w) + 'Z';
    if (dir === 'down') return 'M' + x + ',' + y + 'H' + (x + w) + 'V' + (y + h - r) + 'Q' + (x + w) + ',' + (y + h) + ' ' + (x + w - r) + ',' + (y + h) + 'H' + (x + r) + 'Q' + x + ',' + (y + h) + ' ' + x + ',' + (y + h - r) + 'Z';
    return 'M' + x + ',' + (y + h) + 'V' + (y + r) + 'Q' + x + ',' + y + ' ' + (x + r) + ',' + y + 'H' + (x + w - r) + 'Q' + (x + w) + ',' + y + ' ' + (x + w) + ',' + (y + r) + 'V' + (y + h) + 'Z';
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  const fill = (c) => 'fill:' + c;
  const stroke = (c, w) => 'stroke:' + c + ';stroke-width:' + (w || 2) + ';fill:none';

  function legend(items) {
    if (!items || items.length < 2) return null;
    return el('div', { class: 'vs-legend', role: 'list' }, items.map((it) => el('span', { class: 'vs-legend-i', role: 'listitem' }, el('i', { style: 'background:' + it.color + (it.line ? ';height:2px;border-radius:1px' : '') }), it.label, it.value != null ? el('b', null, it.value) : null)));
  }
  /** «Ver los datos»: la tabla de siempre, para quien no lee gráficos o quiere copiar cifras. */
  function dataTable(head, rows) {
    if (!rows || !rows.length) return null;
    return el('details', { class: 'vs-data' }, el('summary', null, 'Ver los datos'),
      el('div', { class: 'vs-data-w' }, el('table', { class: 'vs-table dense' },
        el('thead', null, el('tr', null, head.map((h, i) => el('th', { class: i ? 'num' : null }, h)))),
        el('tbody', null, rows.map((r) => el('tr', null, r.map((c, i) => el('td', { class: i ? 'num' : null }, typeof c === 'number' ? fmtNum(c) : c == null ? '—' : String(c)))))))));
  }
  function frame(p, body, o) {
    o = o || {};
    const box = el('figure', { class: 'vs-chart' + (o.cls ? ' ' + o.cls : '') });
    if (p.title || p.sub) box.appendChild(el('figcaption', { class: 'vs-chart-h' }, p.title ? el('b', null, p.title) : null, p.sub ? el('span', null, p.sub) : null));
    if (o.hero) box.appendChild(o.hero);
    box.appendChild(el('div', { class: 'vs-chart-b' }, body));
    if (p.legend !== false && o.legend) { const lg = legend(o.legend); if (lg) box.appendChild(lg); }
    if (o.table) { const t = dataTable(o.table.head, o.table.rows); if (t) box.appendChild(t); }
    return box;
  }
  function emptyChart(p, text) { return frame(p, el('div', { class: 'vs-chart-empty' }, text || 'No hay datos que dibujar')); }

  /** Eje Y a la izquierda con rejilla fina; devuelve { g, left } (left = ancho que ocupa). */
  function yAxis(ticks, y, x0, x1, unit) {
    const g = svg('g', { class: 'vs-axis' });
    for (const t of ticks) {
      const yy = y(t);
      g.appendChild(svg('line', { x1: x0, x2: x1, y1: yy, y2: yy, class: t === 0 ? 'vs-zero' : 'vs-gl' }));
      g.appendChild(svg('text', { x: x0 - 6, y: yy + 3.5, 'text-anchor': 'end', text: fmtNum(t, { compact: true }) }));
    }
    if (unit) g.appendChild(svg('text', { x: x0 - 6, y: Math.min(...ticks.map(y)) - 8, 'text-anchor': 'end', class: 'vs-unit', text: unit }));
    return g;
  }
  function xLabels(labels, cx, y, maxW) {
    const g = svg('g', { class: 'vs-axis' });
    const n = labels.length;
    const longest = Math.max(...labels.map((l) => textW(l)), 1);
    const every = Math.max(1, Math.ceil((longest + 8) / Math.max(1, maxW / n)));
    labels.forEach((l, i) => { if (i % every === 0 || i === n - 1 && n - 1 - (Math.floor((n - 1) / every) * every) >= every / 2) g.appendChild(svg('text', { x: cx(i), y, 'text-anchor': 'middle', text: clipLabel(l, Math.max(4, Math.floor((maxW / n) * every / 6.2))) })); });
    return g;
  }
  const leftFor = (ticks) => Math.max(...ticks.map((t) => textW(fmtNum(t, { compact: true }))), 10) + 12;

  /* ================================================================ barras */

  function seriesOf(p) {
    if (p.series && p.series.length && p.categories && p.categories.length) return { cats: p.categories, series: p.series.map((s, i) => ({ name: s.name, color: colorOf(i, s.color), values: p.categories.map((_, j) => (Number.isFinite(s.values[j]) ? s.values[j] : 0)) })) };
    const items = (p.items || []).slice();
    if (p.sort) items.sort((a, b) => b.value - a.value);
    return { cats: items.map((i) => i.label), series: [{ name: p.unit || 'Valor', values: items.map((i) => i.value), colors: items.map((i) => (i.color ? colorOf(0, i.color) : null)), color: colorOf(0) }] };
  }

  function chartBar(p) {
    const { cats, series } = seriesOf(p);
    if (!cats.length) return emptyChart(p);
    const mode = series.length > 1 ? (p.mode || 'grouped') : 'grouped';
    const horiz = p.orientation === 'horizontal';
    // valores a dibujar: [cat][serie] → { v0, v1 }
    const totals = cats.map((_, j) => series.reduce((s, se) => s + Math.max(0, se.values[j]), 0));
    const segs = cats.map((_, j) => {
      let accP = 0, accN = 0;
      return series.map((se) => {
        let v = se.values[j];
        if (mode === 'percent') v = totals[j] ? (Math.max(0, v) / totals[j]) * 100 : 0;
        if (mode === 'stacked' || mode === 'percent') { if (v >= 0) { const r = { v0: accP, v1: accP + v, v }; accP += v; return r; } const r = { v0: accN + v, v1: accN, v }; accN += v; return r; }
        return { v0: Math.min(0, v), v1: Math.max(0, v), v };
      });
    });
    const all = segs.flat();
    const lo = Math.min(0, ...all.map((s) => s.v0)), hi = Math.max(0, ...all.map((s) => s.v1));
    const nt = niceTicks(lo, mode === 'percent' ? 100 : hi, horiz ? 4 : 5);
    const unit = mode === 'percent' ? '%' : p.unit;
    const legendItems = series.length > 1 ? series.map((s) => ({ label: s.name, color: s.color })) : null;
    const table = { head: ['', ...series.map((s) => s.name)], rows: cats.map((c, j) => [c, ...series.map((s) => s.values[j])]) };
    const k = mode === 'grouped' ? series.length : 1;
    const tipOf = (j, i) => cats[j] + (series.length > 1 ? ' · ' + series[i].name : '') + ': ' + withUnit(series[i].values[j], p.unit) + (mode === 'percent' ? ' (' + fmtNum(segs[j][i].v) + ' %)' : '');
    let root;
    if (!horiz) {
      const H = HEIGHT[p.height || 'md'];
      const top = unit ? 22 : 10, bottom = 24;
      const left = leftFor(nt.ticks), right = 8;
      const y = linear(nt.min, nt.max, H - bottom, top);
      const b = band(cats.length, left, W - right, 0.28);
      const barW = Math.min(24, (b.bw - 2 * (k - 1)) / k);
      root = svgRoot(W, H, p.title || 'Gráfico de barras');
      root.appendChild(yAxis(nt.ticks, y, left, W - right, unit));
      const g = svg('g');
      cats.forEach((_, j) => {
        const groupW = barW * k + 2 * (k - 1);
        const gx = b.c(j) - groupW / 2;
        series.forEach((se, i) => {
          const s = segs[j][i];
          if (s.v1 === s.v0) return;
          const x = mode === 'grouped' ? gx + i * (barW + 2) : b.c(j) - barW / 2;
          const neg = s.v < 0;
          const isTop = mode === 'grouped' || i === series.length - 1 || segs[j].slice(i + 1).every((q) => q.v1 === q.v0 || (q.v < 0) !== neg);
          let y0 = y(s.v1), h = y(s.v0) - y(s.v1);
          if (mode !== 'grouped' && i > 0) { h -= 2; if (neg) y0 += 2; }
          const d = barPath(x, y0, barW, Math.max(0, h), neg ? 'down' : 'up', isTop ? 4 : 0);
          if (d) g.appendChild(tip(svg('path', { d, style: fill((se.colors && se.colors[j]) || se.color), class: 'vs-mark' }), tipOf(j, i)));
        });
      });
      root.appendChild(g);
      root.appendChild(xLabels(cats, b.c, H - 8, W - left - right));
      if (p.labels && mode === 'grouped' && cats.length * k <= 16) series.forEach((se, i) => cats.forEach((_, j) => { const s = segs[j][i]; root.appendChild(svg('text', { class: 'vs-val', x: b.c(j) - (barW * k + 2 * (k - 1)) / 2 + i * (barW + 2) + barW / 2, y: (s.v < 0 ? y(s.v0) + 12 : y(s.v1) - 5), 'text-anchor': 'middle', text: fmtNum(se.values[j], { compact: true }) })); }));
    } else {
      const rowH = Math.max(28, k * 14 + 10);
      const labelW = Math.min(180, Math.max(...cats.map((c) => textW(c, 11.5))) + 12);
      const top = 6, bottom = 22, right = 44;
      const H = top + bottom + rowH * cats.length;
      const x = linear(nt.min, nt.max, labelW, W - right);
      root = svgRoot(W, H, p.title || 'Gráfico de barras');
      const ax = svg('g', { class: 'vs-axis' });
      for (const t of nt.ticks) { ax.appendChild(svg('line', { x1: x(t), x2: x(t), y1: top, y2: H - bottom, class: t === 0 ? 'vs-zero' : 'vs-gl' })); ax.appendChild(svg('text', { x: x(t), y: H - 6, 'text-anchor': 'middle', text: fmtNum(t, { compact: true }) + (t === nt.max && unit ? ' ' + unit : '') })); }
      root.appendChild(ax);
      const barH = Math.min(24, (rowH - 10 - 2 * (k - 1)) / k);
      cats.forEach((c, j) => {
        const cy = top + rowH * j + rowH / 2;
        root.appendChild(svg('text', { class: 'vs-lab', x: labelW - 10, y: cy + 4, 'text-anchor': 'end', text: clipLabel(c, Math.floor((labelW - 12) / 6.4)) }));
        const groupH = barH * k + 2 * (k - 1);
        series.forEach((se, i) => {
          const s = segs[j][i];
          if (s.v1 === s.v0) return;
          const yy = mode === 'grouped' ? cy - groupH / 2 + i * (barH + 2) : cy - barH / 2;
          const neg = s.v < 0;
          const isTop = mode === 'grouped' || i === series.length - 1 || segs[j].slice(i + 1).every((q) => q.v1 === q.v0);
          let x0 = x(s.v0), w = x(s.v1) - x(s.v0);
          if (mode !== 'grouped' && i > 0) { x0 += 2; w -= 2; }
          const d = barPath(x0, yy, Math.max(0, w), barH, neg ? 'left' : 'right', isTop ? 4 : 0);
          if (d) root.appendChild(tip(svg('path', { d, style: fill((se.colors && se.colors[j]) || se.color), class: 'vs-mark' }), tipOf(j, i)));
        });
        if (series.length === 1 && p.labels !== false) { const v = series[0].values[j]; root.appendChild(svg('text', { class: 'vs-val', x: x(Math.max(0, v)) + 6, y: cy + 4, text: withUnit(v, p.unit === '%' ? '%' : '', { compact: true }) })); }
      });
    }
    return frame(p, root, { legend: legendItems, table });
  }

  /* ================================================================ líneas y áreas */

  function chartLine(p, area) {
    const cats = p.categories || [];
    const series = (p.series || []).map((s, i) => ({ name: s.name, color: colorOf(i, s.color), values: cats.map((_, j) => (Number.isFinite(s.values[j]) ? s.values[j] : null)) }));
    if (!cats.length || !series.length) return emptyChart(p);
    const stacked = area && p.stacked && series.length > 1;
    const stacks = series.map(() => cats.map(() => ({ v0: 0, v1: 0 })));
    cats.forEach((_, j) => { let acc = 0; series.forEach((s, i) => { const v = s.values[j] || 0; stacks[i][j] = stacked ? { v0: acc, v1: acc + v } : { v0: 0, v1: s.values[j] }; if (stacked) acc += v; }); });
    const vals = stacks.flat().flatMap((s) => [s.v0, s.v1]).filter((v) => v != null);
    if (p.reference) vals.push(p.reference.value);
    const nt = niceTicks(Math.min(0, ...vals), Math.max(...vals, 0), 5);
    const H = HEIGHT[p.height || 'md'];
    const top = p.unit ? 22 : 12, bottom = 24, left = leftFor(nt.ticks), right = 14;
    const y = linear(nt.min, nt.max, H - bottom, top);
    const x = cats.length === 1 ? () => (left + W - right) / 2 : linear(0, cats.length - 1, left + 6, W - right - 6);
    const root = svgRoot(W, H, p.title || (area ? 'Gráfico de áreas' : 'Gráfico de líneas'));
    root.appendChild(yAxis(nt.ticks, y, left, W - right, p.unit));
    const markers = p.markers || cats.length <= 12;
    const drawOrder = stacked ? series.map((_, i) => i).reverse() : series.map((_, i) => i);
    for (const i of drawOrder) {
      const s = series[i];
      const pts = cats.map((_, j) => (s.values[j] == null && !stacked ? null : [x(j), y(stacks[i][j].v1)]));
      // tramos sin huecos
      const runs = [];
      let cur = [];
      pts.forEach((pt, j) => { if (pt) cur.push([pt, j]); else if (cur.length) { runs.push(cur); cur = []; } });
      if (cur.length) runs.push(cur);
      for (const run of runs) {
        const line = run.map(([pt], k) => (k ? 'L' : 'M') + r2(pt[0]) + ',' + r2(pt[1])).join('');
        if (area && run.length > 1) {
          const base = run.slice().reverse().map(([, j]) => 'L' + r2(x(j)) + ',' + r2(y(stacked ? stacks[i][j].v0 : Math.max(nt.min, 0)))).join('');
          root.appendChild(svg('path', { d: line + base + 'Z', style: fill(s.color) + ';fill-opacity:' + (stacked ? 0.55 : 0.22), class: 'vs-area' }));
        }
        if (run.length > 1) root.appendChild(svg('path', { d: line, style: stroke(s.color, 2) + ';stroke-linejoin:round;stroke-linecap:round' }));
      }
      if (markers || pts.filter(Boolean).length === 1) pts.forEach((pt, j) => { if (pt) root.appendChild(tip(svg('circle', { cx: pt[0], cy: pt[1], r: 4, style: fill(s.color) + ';stroke:var(--vs-surface);stroke-width:2', class: 'vs-mark' }), cats[j] + (series.length > 1 ? ' · ' + s.name : '') + ': ' + withUnit(s.values[j], p.unit))); });
      else {
        // sin marcadores: zonas invisibles para la información al pasar
        pts.forEach((pt, j) => { if (pt) root.appendChild(tip(svg('circle', { cx: pt[0], cy: pt[1], r: 7, style: 'fill:transparent', class: 'vs-hit' }), cats[j] + ' · ' + s.name + ': ' + withUnit(s.values[j], p.unit))); });
      }
    }
    if (p.reference && Number.isFinite(p.reference.value)) {
      const ry = y(p.reference.value);
      root.appendChild(svg('line', { x1: left, x2: W - right, y1: ry, y2: ry, class: 'vs-ref' }));
      if (p.reference.label) root.appendChild(svg('text', { x: W - right, y: ry - 5, 'text-anchor': 'end', class: 'vs-ref-t', text: p.reference.label + ' · ' + fmtNum(p.reference.value) }));
    }
    if (series.length === 1 && p.labels !== false) { const s = series[0]; const j = s.values.length - 1; if (s.values[j] != null) root.appendChild(svg('text', { class: 'vs-val', x: x(j), y: y(stacks[0][j].v1) - 9, 'text-anchor': 'end', text: fmtNum(s.values[j], { compact: true }) })); }
    root.appendChild(xLabels(cats, cats.length === 1 ? () => (left + W - right) / 2 : x, H - 8, W - left - right));
    return frame(p, root, { legend: series.map((s) => ({ label: s.name, color: s.color, line: !area })), table: { head: ['', ...series.map((s) => s.name)], rows: cats.map((c, j) => [c, ...series.map((s) => s.values[j])]) } });
  }

  /* ================================================================ partes de un todo */

  /** Como mucho 6 partes: las pequeñas se juntan en «Otros» (gris). */
  function topItems(items, max) {
    const list = (items || []).filter((i) => i.value > 0).slice().sort((a, b) => b.value - a.value);
    if (list.length <= max) return list.map((it, i) => ({ label: it.label, value: it.value, color: colorOf(i, it.color) }));
    const head = list.slice(0, max - 1).map((it, i) => ({ label: it.label, value: it.value, color: colorOf(i, it.color) }));
    return head.concat({ label: 'Otros', value: list.slice(max - 1).reduce((s, i) => s + i.value, 0), color: 'var(--vs-neutral)' });
  }
  function arc(cx, cy, r0, r1, a0, a1) {
    const p = (r, a) => [cx + r * Math.sin(a), cy - r * Math.cos(a)];
    const large = a1 - a0 > Math.PI ? 1 : 0;
    if (a1 - a0 >= Math.PI * 2 - 1e-6) a1 = a0 + Math.PI * 2 - 1e-4;
    const [x0, y0] = p(r1, a0), [x1, y1] = p(r1, a1);
    if (r0 <= 0) return 'M' + cx + ',' + cy + 'L' + r2(x0) + ',' + r2(y0) + 'A' + r1 + ',' + r1 + ' 0 ' + large + ' 1 ' + r2(x1) + ',' + r2(y1) + 'Z';
    const [x2, y2] = p(r0, a1), [x3, y3] = p(r0, a0);
    return 'M' + r2(x0) + ',' + r2(y0) + 'A' + r1 + ',' + r1 + ' 0 ' + large + ' 1 ' + r2(x1) + ',' + r2(y1) + 'L' + r2(x2) + ',' + r2(y2) + 'A' + r0 + ',' + r0 + ' 0 ' + large + ' 0 ' + r2(x3) + ',' + r2(y3) + 'Z';
  }
  function chartPie(p, donut) {
    const items = topItems(p.items, 6);
    const total = items.reduce((s, i) => s + i.value, 0);
    if (!total) return emptyChart(p);
    const S = 220, c = S / 2, r1 = S / 2 - 4, r0 = donut ? r1 * 0.62 : 0;
    const root = svgRoot(S, S, p.title || 'Reparto');
    root.setAttribute('style', 'max-width:' + S + 'px');
    let a = 0;
    for (const it of items) {
      const da = (it.value / total) * Math.PI * 2;
      root.appendChild(tip(svg('path', { d: arc(c, c, r0, r1, a, a + da), style: fill(it.color) + ';stroke:var(--vs-surface);stroke-width:2', class: 'vs-mark' }), it.label + ': ' + withUnit(it.value, p.unit) + ' (' + fmtNum((it.value / total) * 100) + ' %)'));
      a += da;
    }
    if (donut) {
      root.appendChild(svg('text', { x: c, y: c + 6, 'text-anchor': 'middle', class: 'vs-center', text: p.center || fmtNum(total, { compact: true }) }));
      root.appendChild(svg('text', { x: c, y: c + 24, 'text-anchor': 'middle', class: 'vs-center-s', text: p.unit || 'total' }));
    }
    const leg = el('div', { class: 'vs-legend col' }, items.map((it) => el('span', { class: 'vs-legend-i' }, el('i', { style: 'background:' + it.color }), el('span', { class: 'grow' }, it.label), el('b', null, withUnit(it.value, p.unit, { compact: true })), el('span', { class: 'vs-pct' }, fmtNum((it.value / total) * 100) + ' %'))));
    return frame(p, el('div', { class: 'vs-pie' }, root, leg), { table: { head: ['', p.unit || 'Valor', '%'], rows: items.map((i) => [i.label, i.value, fmtNum((i.value / total) * 100)]) } });
  }

  function chartTreemap(p) {
    const items = (p.items || []).filter((i) => i.value > 0);
    if (!items.length) return emptyChart(p);
    const H = HEIGHT[p.height || 'md'];
    const colored = items.slice().sort((a, b) => b.value - a.value).map((it, i) => ({ label: it.label, value: it.value, color: i < 6 ? colorOf(i, it.color) : 'var(--vs-neutral)' }));
    const total = colored.reduce((s, i) => s + i.value, 0);
    const rects = squarify(colored, 0, 0, W, H);
    const root = svgRoot(W, H, p.title || 'Mapa de áreas');
    for (const r of rects) {
      const g = svg('g');
      g.appendChild(tip(svg('rect', { x: r.x + 1, y: r.y + 1, width: Math.max(0, r.w - 2), height: Math.max(0, r.h - 2), rx: 4, style: fill(r.item.color) + ';fill-opacity:.85', class: 'vs-mark' }), r.item.label + ': ' + withUnit(r.item.value, p.unit) + ' (' + fmtNum((r.item.value / total) * 100) + ' %)'));
      if (r.w > 56 && r.h > 34) {
        g.appendChild(svg('text', { x: r.x + 8, y: r.y + 18, class: 'vs-tm-l', text: clipLabel(r.item.label, Math.floor((r.w - 14) / 6.6)) }));
        g.appendChild(svg('text', { x: r.x + 8, y: r.y + 33, class: 'vs-tm-v', text: withUnit(r.item.value, p.unit, { compact: true }) }));
      }
      root.appendChild(g);
    }
    return frame(p, root, { table: { head: ['', p.unit || 'Valor'], rows: colored.map((i) => [i.label, i.value]) } });
  }

  /* ================================================================ mapas de calor */

  const RAMP = ['var(--vs-h1)', 'var(--vs-h2)', 'var(--vs-h3)', 'var(--vs-h4)', 'var(--vs-h5)'];
  const rampOf = (v, max) => (v <= 0 || !max ? 'var(--vs-h0)' : RAMP[Math.min(4, Math.floor((v / max) * 5 - 1e-9))]);
  function rampLegend(max, unit) {
    return el('div', { class: 'vs-ramp' }, el('span', null, '0'), ['var(--vs-h0)'].concat(RAMP).map((c) => el('i', { style: 'background:' + c })), el('span', null, withUnit(max, unit, { compact: true })));
  }
  function chartHeatmap(p) {
    if (p.mode === 'calendar' || (p.days && p.days.length && !(p.values && p.values.length))) {
      const days = (p.days || []).slice().sort((a, b) => (a.date < b.date ? -1 : 1));
      if (!days.length) return emptyChart(p);
      const first = new Date(days[0].date + 'T00:00:00Z');
      const dow = (d) => (d.getUTCDay() + 6) % 7; // lunes = 0
      const start = new Date(first.getTime() - dow(first) * 86400000);
      const map = new Map(days.map((d) => [d.date, d.value]));
      const last = new Date(days[days.length - 1].date + 'T00:00:00Z');
      const weeks = Math.floor((last - start) / (7 * 86400000)) + 1;
      const cell = 14, gap = 2, left = 22, top = 16;
      const Wd = left + weeks * (cell + gap) + 4, Hd = top + 7 * (cell + gap) + 2;
      const max = Math.max(...days.map((d) => d.value), 0);
      const root = svgRoot(Wd, Hd, p.title || 'Calendario');
      ['L', '', 'X', '', 'V', '', ''].forEach((l, i) => { if (l) root.appendChild(svg('text', { class: 'vs-axis-t', x: 0, y: top + i * (cell + gap) + 11, text: l })); });
      let lastMonth = -1;
      for (let w = 0; w < weeks; w++) for (let d = 0; d < 7; d++) {
        const dt = new Date(start.getTime() + (w * 7 + d) * 86400000);
        const iso = dt.toISOString().slice(0, 10);
        if (d === 0 && dt.getUTCMonth() !== lastMonth) { lastMonth = dt.getUTCMonth(); root.appendChild(svg('text', { class: 'vs-axis-t', x: left + w * (cell + gap), y: 10, text: dt.toLocaleDateString('es-ES', { month: 'short', timeZone: 'UTC' }) })); }
        if (!map.has(iso) && (dt < first || dt > last)) continue;
        const v = map.get(iso) || 0;
        root.appendChild(tip(svg('rect', { x: left + w * (cell + gap), y: top + d * (cell + gap), width: cell, height: cell, rx: 3, style: fill(rampOf(v, max)), class: 'vs-mark' }), dt.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }) + ': ' + withUnit(v, p.unit)));
      }
      const fc = frame(p, el('div', { class: 'vs-scroll-x' }, root), { table: { head: ['Día', p.unit || 'Valor'], rows: days.map((d) => [d.date, d.value]) }, cls: 'calendar' });
      fc.appendChild(rampLegend(max, p.unit));
      return fc;
    }
    const rows = p.rows || [], cols = p.cols || [], values = p.values || [];
    if (!rows.length || !cols.length) return emptyChart(p);
    const labelW = Math.min(140, Math.max(...rows.map((r) => textW(r))) + 10);
    const cellW = Math.max(18, Math.min(56, (W - labelW) / cols.length - 2)), cellH = 24, top = 18;
    const Wd = labelW + cols.length * (cellW + 2), Hd = top + rows.length * (cellH + 2);
    const max = Math.max(0, ...values.flat().filter(Number.isFinite));
    const root = svgRoot(Wd, Hd, p.title || 'Mapa de calor');
    cols.forEach((c, j) => root.appendChild(svg('text', { class: 'vs-axis-t', x: labelW + j * (cellW + 2) + cellW / 2, y: 11, 'text-anchor': 'middle', text: clipLabel(c, Math.floor(cellW / 6)) })));
    rows.forEach((r, i) => {
      root.appendChild(svg('text', { class: 'vs-lab', x: labelW - 8, y: top + i * (cellH + 2) + 16, 'text-anchor': 'end', text: clipLabel(r, Math.floor(labelW / 6.4)) }));
      cols.forEach((c, j) => {
        const v = (values[i] || [])[j];
        const n = Number.isFinite(v) ? v : 0;
        root.appendChild(tip(svg('rect', { x: labelW + j * (cellW + 2), y: top + i * (cellH + 2), width: cellW, height: cellH, rx: 3, style: fill(rampOf(n, max)), class: 'vs-mark' }), r + ' · ' + c + ': ' + withUnit(n, p.unit)));
      });
    });
    const f = frame(p, el('div', { class: 'vs-scroll-x' }, root), { table: { head: ['', ...cols], rows: rows.map((r, i) => [r, ...cols.map((_, j) => (values[i] || [])[j])]) } });
    f.appendChild(rampLegend(max, p.unit));
    return f;
  }

  /* ================================================================ dispersión e histograma */

  const SCATTER = ['var(--vs-c1)', 'var(--vs-c4)', 'var(--vs-c5)']; // validada para distinguir todas las parejas
  function chartScatter(p) {
    const series = (p.series || []).filter((s) => s.points && s.points.length);
    if (!series.length) return emptyChart(p);
    const pts = series.flatMap((s) => s.points);
    const xt = niceTicks(Math.min(...pts.map((q) => q.x)), Math.max(...pts.map((q) => q.x)), 5);
    const yt = niceTicks(Math.min(...pts.map((q) => q.y)), Math.max(...pts.map((q) => q.y)), 5);
    const H = HEIGHT[p.height || 'md'] + 20;
    const top = p.yLabel ? 22 : 12, bottom = p.xLabel ? 40 : 26, left = leftFor(yt.ticks), right = 14;
    const x = linear(xt.min, xt.max, left, W - right), y = linear(yt.min, yt.max, H - bottom, top);
    const root = svgRoot(W, H, p.title || 'Dispersión');
    root.appendChild(yAxis(yt.ticks, y, left, W - right, p.yLabel));
    const ax = svg('g', { class: 'vs-axis' });
    for (const t of xt.ticks) { ax.appendChild(svg('line', { x1: x(t), x2: x(t), y1: top, y2: H - bottom, class: 'vs-gl' })); ax.appendChild(svg('text', { x: x(t), y: H - bottom + 15, 'text-anchor': 'middle', text: fmtNum(t, { compact: true }) })); }
    if (p.xLabel) ax.appendChild(svg('text', { x: (left + W - right) / 2, y: H - 6, 'text-anchor': 'middle', class: 'vs-unit', text: p.xLabel }));
    root.appendChild(ax);
    series.forEach((s, i) => s.points.forEach((q) => {
      root.appendChild(tip(svg('circle', { cx: x(q.x), cy: y(q.y), r: 5, style: fill(SCATTER[i % 3]) + ';fill-opacity:.9;stroke:var(--vs-surface);stroke-width:2', class: 'vs-mark' }), (q.label ? q.label + ' · ' : '') + (p.xLabel || 'x') + ' ' + fmtNum(q.x) + ', ' + (p.yLabel || 'y') + ' ' + fmtNum(q.y)));
      if (q.label && pts.length <= 12) root.appendChild(svg('text', { class: 'vs-pt-l', x: x(q.x) + 8, y: y(q.y) + 4, text: clipLabel(q.label, 16) }));
    }));
    return frame(p, root, { legend: series.map((s, i) => ({ label: s.name, color: SCATTER[i % 3] })), table: { head: ['', p.xLabel || 'x', p.yLabel || 'y'], rows: pts.map((q) => [q.label || '', q.x, q.y]) } });
  }
  function chartHistogram(p) {
    const bins = histogramBins(p.values, p.bins);
    if (!bins.length) return emptyChart(p);
    const nt = niceTicks(0, Math.max(...bins.map((b) => b.count)), 4);
    const H = HEIGHT[p.height || 'md'];
    const top = 16, bottom = 24, left = leftFor(nt.ticks), right = 8;
    const y = linear(0, nt.max, H - bottom, top);
    const x = linear(bins[0].x0, bins[bins.length - 1].x1, left, W - right);
    const root = svgRoot(W, H, p.title || 'Histograma');
    root.appendChild(yAxis(nt.ticks, y, left, W - right, 'casos'));
    for (const b of bins) {
      const x0 = x(b.x0) + 1, w = Math.max(1, x(b.x1) - x(b.x0) - 2);
      if (b.count) root.appendChild(tip(svg('path', { d: barPath(x0, y(b.count), w, H - bottom - y(b.count), 'up', 4), style: fill('var(--vs-c1)'), class: 'vs-mark' }), fmtNum(b.x0) + '–' + withUnit(b.x1, p.unit) + ': ' + b.count + (b.count === 1 ? ' caso' : ' casos')));
    }
    const ax = svg('g', { class: 'vs-axis' });
    const every = Math.max(1, Math.ceil(bins.length / 8));
    bins.forEach((b, i) => { if (i % every === 0) ax.appendChild(svg('text', { x: x(b.x0), y: H - 8, 'text-anchor': 'middle', text: fmtNum(b.x0, { compact: true }) })); });
    ax.appendChild(svg('text', { x: x(bins[bins.length - 1].x1), y: H - 8, 'text-anchor': 'end', text: withUnit(bins[bins.length - 1].x1, p.unit, { compact: true }) }));
    root.appendChild(ax);
    return frame(p, root, { table: { head: ['Tramo', 'Casos'], rows: bins.map((b) => [fmtNum(b.x0) + '–' + fmtNum(b.x1), b.count]) } });
  }

  /* ================================================================ embudo, cascada, bala */

  function chartFunnel(p) {
    const items = (p.items || []).filter((i) => Number.isFinite(i.value));
    if (!items.length) return emptyChart(p);
    const max = Math.max(...items.map((i) => i.value), 1);
    const rowH = 34, labelW = 150, right = 110;
    const H = rowH * items.length;
    const root = svgRoot(W, H, p.title || 'Embudo');
    const span = W - labelW - right, cx = labelW + span / 2;
    items.forEach((it, i) => {
      const w = Math.max(2, (it.value / max) * span);
      const yy = i * rowH + 5;
      root.appendChild(svg('text', { class: 'vs-lab', x: labelW - 12, y: yy + 17, 'text-anchor': 'end', text: clipLabel(it.label, 22) }));
      root.appendChild(tip(svg('rect', { x: cx - w / 2, y: yy, width: w, height: 24, rx: 4, style: fill(colorOf(0, it.color)) + ';fill-opacity:' + (1 - i * (0.5 / items.length)), class: 'vs-mark' }), it.label + ': ' + withUnit(it.value, p.unit)));
      root.appendChild(svg('text', { class: 'vs-val', x: W - right + 10, y: yy + 17, text: withUnit(it.value, p.unit, { compact: true }) + (i ? '  ·  ' + fmtNum((it.value / items[0].value) * 100) + ' %' : '') }));
    });
    return frame(p, root, { table: { head: ['', p.unit || 'Valor', '% del primero'], rows: items.map((i) => [i.label, i.value, fmtNum((i.value / (items[0].value || 1)) * 100)]) } });
  }
  function chartWaterfall(p) {
    const items = p.items || [];
    if (!items.length) return emptyChart(p);
    let acc = 0;
    const bars = items.map((it) => { if (it.total) { acc = it.value; return { it, v0: 0, v1: it.value, kind: 'total' }; } const v0 = acc; acc += it.value; return { it, v0, v1: acc, kind: it.value >= 0 ? 'up' : 'down' }; });
    const nt = niceTicks(Math.min(0, ...bars.map((b) => Math.min(b.v0, b.v1))), Math.max(0, ...bars.map((b) => Math.max(b.v0, b.v1))), 5);
    const H = HEIGHT[p.height || 'md'];
    const top = 14, bottom = 24, left = leftFor(nt.ticks), right = 8;
    const y = linear(nt.min, nt.max, H - bottom, top);
    const b = band(items.length, left, W - right, 0.3);
    const bw = Math.min(28, b.bw);
    const root = svgRoot(W, H, p.title || 'Cascada');
    root.appendChild(yAxis(nt.ticks, y, left, W - right, p.unit));
    const COLORS = { total: 'var(--vs-neutral)', up: 'var(--vs-c1)', down: 'var(--vs-down)' };
    bars.forEach((r, i) => {
      const lo = Math.min(r.v0, r.v1), hi = Math.max(r.v0, r.v1);
      const x = b.c(i) - bw / 2;
      root.appendChild(tip(svg('rect', { x, y: y(hi), width: bw, height: Math.max(1, y(lo) - y(hi)), rx: 3, style: fill(COLORS[r.kind]), class: 'vs-mark' }), r.it.label + ': ' + (r.kind === 'total' ? '' : r.it.value > 0 ? '+' : '') + withUnit(r.it.value, p.unit)));
      root.appendChild(svg('text', { class: 'vs-val', x: b.c(i), y: y(hi) - 5, 'text-anchor': 'middle', text: (r.kind === 'up' ? '+' : '') + fmtNum(r.it.value, { compact: true }) }));
      if (i < bars.length - 1) root.appendChild(svg('line', { x1: x + bw, x2: b.c(i + 1) - bw / 2, y1: y(r.v1), y2: y(r.v1), class: 'vs-ref thin' }));
    });
    root.appendChild(xLabels(items.map((i) => i.label), b.c, H - 8, W - left - right));
    return frame(p, root, { legend: [{ label: 'Sube', color: COLORS.up }, { label: 'Baja', color: COLORS.down }, { label: 'Total', color: COLORS.total }], table: { head: ['', p.unit || 'Valor', 'Acumulado'], rows: bars.map((r) => [r.it.label, r.it.value, r.v1]) } });
  }
  function chartBullet(p) {
    const items = p.items || [];
    if (!items.length) return emptyChart(p);
    const labelW = Math.min(150, Math.max(...items.map((i) => textW(i.label, 11.5))) + 14), right = 60, rowH = 34;
    const H = rowH * items.length + 6;
    const root = svgRoot(W, H, p.title || 'Valor frente a objetivo');
    items.forEach((it, i) => {
      const ranges = (it.ranges || []).slice().sort((a, b) => a - b);
      const max = it.max || Math.max(it.value, it.target || 0, ...ranges) * 1.05 || 1;
      const x = linear(0, max, labelW, W - right);
      const yy = i * rowH + 6;
      root.appendChild(svg('text', { class: 'vs-lab', x: labelW - 10, y: yy + 16, 'text-anchor': 'end', text: clipLabel(it.label, 20) }));
      const shades = ['var(--vs-r3)', 'var(--vs-r2)', 'var(--vs-r1)'];
      const bounds = ranges.length ? ranges : [max];
      for (let k = bounds.length - 1; k >= 0; k--) root.appendChild(svg('rect', { x: labelW, y: yy, width: Math.max(0, x(Math.min(bounds[k], max)) - labelW), height: 22, rx: 3, style: fill(shades[(bounds.length - 1 - k) % 3]) }));
      root.appendChild(tip(svg('path', { d: barPath(labelW, yy + 7, Math.max(1, x(Math.min(it.value, max)) - labelW), 8, 'right', 3), style: fill('var(--vs-c1)'), class: 'vs-mark' }), it.label + ': ' + withUnit(it.value, p.unit) + (it.target != null ? ' (objetivo ' + withUnit(it.target, p.unit) + ')' : '')));
      if (it.target != null) root.appendChild(svg('line', { x1: x(Math.min(it.target, max)), x2: x(Math.min(it.target, max)), y1: yy + 2, y2: yy + 20, style: 'stroke:var(--tx);stroke-width:2' }));
      root.appendChild(svg('text', { class: 'vs-val', x: W - right + 8, y: yy + 16, text: withUnit(it.value, p.unit, { compact: true }) }));
    });
    return frame(p, root, { legend: [{ label: 'Valor', color: 'var(--vs-c1)' }, { label: 'Objetivo', color: 'var(--tx)' }], table: { head: ['', 'Valor', 'Objetivo'], rows: items.map((i) => [i.label, i.value, i.target]) } });
  }

  /* ================================================================ gantt */

  function chartGantt(p) {
    const items = (p.items || []).filter((i) => i.start && i.end);
    if (!items.length) return emptyChart(p);
    const t = (d) => Date.parse(d + 'T00:00:00Z');
    const t0 = Math.min(...items.map((i) => t(i.start))), t1 = Math.max(...items.map((i) => t(i.end))) + 86400000;
    const labelW = Math.min(170, Math.max(...items.map((i) => textW(i.label, 11.5))) + 16), right = 12, top = 24, rowH = 28;
    const H = top + rowH * items.length + 6;
    const x = linear(t0, t1, labelW, W - right);
    const root = svgRoot(W, H, p.title || 'Planificación');
    const ax = svg('g', { class: 'vs-axis' });
    const days = (t1 - t0) / 86400000;
    const stepDays = days <= 21 ? 1 : days <= 70 ? 7 : 0;
    if (stepDays) { const px = x(t0 + stepDays * 86400000) - x(t0); const every = Math.max(1, Math.ceil(52 / Math.max(1, px))); let k = 0; for (let d = t0; d <= t1; d += stepDays * 86400000, k++) { ax.appendChild(svg('line', { x1: x(d), x2: x(d), y1: top - 4, y2: H, class: 'vs-gl' })); if (k % every === 0 && x(d) + 46 <= W) ax.appendChild(svg('text', { x: x(d) + 3, y: 12, text: new Date(d).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', timeZone: 'UTC' }) })); } }
    else { const dt = new Date(t0); dt.setUTCDate(1); for (let m = dt.getTime(); m <= t1; ) { const md = new Date(m); if (m >= t0) { ax.appendChild(svg('line', { x1: x(m), x2: x(m), y1: top - 4, y2: H, class: 'vs-gl' })); } ax.appendChild(svg('text', { x: Math.max(labelW, x(m)) + 3, y: 12, text: md.toLocaleDateString('es-ES', { month: 'short', year: '2-digit', timeZone: 'UTC' }) })); md.setUTCMonth(md.getUTCMonth() + 1); m = md.getTime(); } }
    root.appendChild(ax);
    const groups = [...new Set(items.map((i) => i.group || ''))];
    items.forEach((it, i) => {
      const yy = top + i * rowH;
      const color = it.tone ? V.dom.COLOR[{ info: 'info', ok: 'ok', warn: 'warn', danger: 'bad', neutral: 'neutral' }[it.tone]] : colorOf(groups.indexOf(it.group || ''));
      root.appendChild(svg('text', { class: 'vs-lab', x: labelW - 10, y: yy + 17, 'text-anchor': 'end', text: clipLabel(it.label, Math.floor((labelW - 16) / 6.4)) }));
      const xa = x(t(it.start)), xb = x(t(it.end) + 86400000);
      root.appendChild(tip(svg('rect', { x: xa, y: yy + 5, width: Math.max(4, xb - xa - 2), height: 16, rx: 4, style: fill(color) + ';fill-opacity:.35', class: 'vs-mark' }), it.label + ': ' + it.start + ' → ' + it.end + (it.progress != null ? ' · ' + fmtNum(it.progress) + ' %' : '')));
      if (it.progress) root.appendChild(svg('rect', { x: xa, y: yy + 5, width: Math.max(2, (xb - xa - 2) * Math.min(100, it.progress) / 100), height: 16, rx: 4, style: fill(color), 'pointer-events': 'none' }));
    });
    if (p.today) { const tx = x(t(p.today)); if (tx >= labelW && tx <= W - right) { root.appendChild(svg('line', { x1: tx, x2: tx, y1: top - 6, y2: H, class: 'vs-ref today' })); root.appendChild(svg('text', { x: tx + 3, y: H - 2, class: 'vs-ref-t', text: 'hoy' })); } }
    return frame(p, root, { legend: groups.length > 1 ? groups.map((g, i) => ({ label: g || 'Sin grupo', color: colorOf(i) })) : null, table: { head: ['', 'Inicio', 'Fin', 'Progreso'], rows: items.map((i) => [i.label, i.start, i.end, i.progress != null ? i.progress + ' %' : '']) } });
  }

  /* ================================================================ radar y flujos */

  function chartRadar(p) {
    const axes = p.axes || [], series = (p.series || []).slice(0, 4);
    if (axes.length < 3 || !series.length) return emptyChart(p);
    const S = 320, c = S / 2, R = S / 2 - 46;
    const max = p.max || niceTicks(0, Math.max(...series.flatMap((s) => s.values.filter(Number.isFinite))), 4).max;
    const ang = (i) => (i / axes.length) * Math.PI * 2;
    const pt = (i, v) => [c + R * (v / max) * Math.sin(ang(i)), c - R * (v / max) * Math.cos(ang(i))];
    const root = svgRoot(S, S, p.title || 'Radar');
    root.setAttribute('style', 'max-width:' + S + 'px');
    for (let k = 1; k <= 4; k++) root.appendChild(svg('polygon', { points: axes.map((_, i) => pt(i, (max * k) / 4).map(r2).join(',')).join(' '), class: 'vs-grid-poly' }));
    axes.forEach((a, i) => {
      const [x1, y1] = pt(i, max);
      root.appendChild(svg('line', { x1: c, y1: c, x2: x1, y2: y1, class: 'vs-gl' }));
      const [lx, ly] = pt(i, max * 1.13);
      root.appendChild(svg('text', { class: 'vs-lab', x: lx, y: ly + 4, 'text-anchor': Math.abs(lx - c) < 8 ? 'middle' : lx > c ? 'start' : 'end', text: clipLabel(a, 14) }));
    });
    series.forEach((s, si) => {
      const color = colorOf(si, s.color);
      const pts = axes.map((_, i) => pt(i, Math.max(0, Math.min(max, s.values[i] || 0))));
      root.appendChild(svg('polygon', { points: pts.map((q) => q.map(r2).join(',')).join(' '), style: fill(color) + ';fill-opacity:.16;stroke:' + color + ';stroke-width:2;stroke-linejoin:round' }));
      pts.forEach((q, i) => root.appendChild(tip(svg('circle', { cx: q[0], cy: q[1], r: 4, style: fill(color) + ';stroke:var(--vs-surface);stroke-width:2', class: 'vs-mark' }), s.name + ' · ' + axes[i] + ': ' + fmtNum(s.values[i]))));
    });
    return frame(p, el('div', { class: 'vs-center-box' }, root), { legend: series.map((s, i) => ({ label: s.name, color: colorOf(i, s.color) })), table: { head: ['', ...series.map((s) => s.name)], rows: axes.map((a, i) => [a, ...series.map((s) => s.values[i])]) } });
  }
  function chartSankey(p) {
    if (!(p.nodes || []).length || !(p.links || []).length) return emptyChart(p);
    const H = HEIGHT[p.height || 'md'] + 30;
    const padL = 6, padR = 6, labelSpace = 96;
    const L = sankeyLayout(p.nodes, p.links, W - labelSpace * 2 - padL - padR, H - 12, { nodeW: 12, gap: 12 });
    const ox = labelSpace + padL, oy = 6;
    const root = svgRoot(W, H, p.title || 'Flujos');
    const colIdx = new Map(L.nodes.map((n, i) => [n.id, i]));
    L.links.forEach((l) => {
      const x0 = ox + l.from.x + L.nodeW, x1 = ox + l.to.x, mx = (x0 + x1) / 2;
      root.appendChild(tip(svg('path', { d: 'M' + r2(x0) + ',' + r2(oy + l.y0) + 'C' + r2(mx) + ',' + r2(oy + l.y0) + ' ' + r2(mx) + ',' + r2(oy + l.y1) + ' ' + r2(x1) + ',' + r2(oy + l.y1), style: 'fill:none;stroke:' + colorOf(colIdx.get(l.from.id)) + ';stroke-opacity:.35;stroke-width:' + r2(l.w), class: 'vs-flow' }), l.from.label + ' → ' + l.to.label + ': ' + withUnit(l.value, p.unit)));
    });
    const lastCol = Math.max(...L.nodes.map((n) => n.col));
    L.nodes.forEach((n, i) => {
      root.appendChild(tip(svg('rect', { x: ox + n.x, y: oy + n.y, width: L.nodeW, height: n.h, rx: 2, style: fill(colorOf(i)), class: 'vs-mark' }), n.label + ': ' + withUnit(Math.max(n.in, n.out), p.unit)));
      const right = n.col === lastCol && lastCol > 0;
      root.appendChild(svg('text', { class: 'vs-lab', x: right ? ox + n.x + L.nodeW + 6 : ox + n.x - 6, y: oy + n.y + n.h / 2 + 4, 'text-anchor': right ? 'start' : 'end', text: clipLabel(n.label, 15) + ' ' + fmtNum(Math.max(n.in, n.out), { compact: true }) }));
    });
    return frame(p, root, { table: { head: ['De', 'A', p.unit || 'Valor'], rows: L.links.map((l) => [l.from.label, l.to.label, l.value]) } });
  }

  /* ================================================================ pequeños múltiplos y minigráfico */

  function chartMultiples(p) {
    const cats = p.categories || [], series = p.series || [];
    if (!cats.length || !series.length) return emptyChart(p);
    const max = niceTicks(0, Math.max(0, ...series.flatMap((s) => s.values.filter(Number.isFinite))), 3).max;
    const kind = p.chart || 'line';
    const w = 220, h = 90, pad = 6;
    const grid = el('div', { class: 'vs-multiples', style: '--vs-mcols:' + (p.columns || Math.min(4, series.length)) });
    series.forEach((s) => {
      const root = svgRoot(w, h, s.name);
      const x = cats.length === 1 ? () => w / 2 : linear(0, cats.length - 1, pad, w - pad);
      const y = linear(0, max, h - pad, pad + 4);
      root.appendChild(svg('line', { x1: 0, x2: w, y1: h - pad, y2: h - pad, class: 'vs-zero' }));
      const color = 'var(--vs-c1)';
      if (kind === 'bar') { const b = band(cats.length, 0, w, 0.3); s.values.forEach((v, j) => { if (v > 0) root.appendChild(tip(svg('path', { d: barPath(b.x(j), y(v), Math.min(18, b.bw), h - pad - y(v), 'up', 3), style: fill(color), class: 'vs-mark' }), s.name + ' · ' + cats[j] + ': ' + withUnit(v, p.unit))); }); }
      else {
        const d = s.values.map((v, j) => (j ? 'L' : 'M') + r2(x(j)) + ',' + r2(y(v || 0))).join('');
        if (kind === 'area') root.appendChild(svg('path', { d: d + 'L' + r2(x(cats.length - 1)) + ',' + (h - pad) + 'L' + r2(x(0)) + ',' + (h - pad) + 'Z', style: fill(color) + ';fill-opacity:.22' }));
        root.appendChild(svg('path', { d, style: stroke(color, 2) + ';stroke-linejoin:round' }));
        s.values.forEach((v, j) => root.appendChild(tip(svg('circle', { cx: x(j), cy: y(v || 0), r: 6, style: 'fill:transparent', class: 'vs-hit' }), s.name + ' · ' + cats[j] + ': ' + withUnit(v, p.unit))));
      }
      const last = s.values[s.values.length - 1];
      grid.appendChild(el('div', { class: 'vs-mult' }, el('div', { class: 'vs-mult-h' }, el('span', null, s.name), el('b', null, withUnit(last, p.unit, { compact: true }))), root));
    });
    return frame(p, grid, { table: { head: ['', ...series.map((s) => s.name)], rows: cats.map((c, j) => [c, ...series.map((s) => s.values[j])]) } });
  }
  /** Minigráfico sin ejes: polilínea de 2 px y el último punto marcado. */
  function sparkline(values, o) {
    o = o || {};
    const vs = (values || []).filter(Number.isFinite);
    const w = o.w || 96, h = o.h || 28;
    const root = svg('svg', { viewBox: '0 0 ' + w + ' ' + h, width: w, height: h, class: 'vs-spark', role: 'img', 'aria-label': o.label || 'Tendencia' });
    if (vs.length < 2) return root;
    const lo = Math.min(...vs), hi = Math.max(...vs);
    const x = linear(0, vs.length - 1, 3, w - 5), y = linear(lo, hi === lo ? lo + 1 : hi, h - 4, 4);
    root.appendChild(svg('path', { d: vs.map((v, i) => (i ? 'L' : 'M') + r2(x(i)) + ',' + r2(y(v))).join(''), style: stroke(o.color || 'var(--vs-c1)', 2) + ';stroke-linejoin:round;stroke-linecap:round' }));
    root.appendChild(svg('circle', { cx: x(vs.length - 1), cy: y(vs[vs.length - 1]), r: 3, style: fill(o.color || 'var(--vs-c1)') }));
    return root;
  }

  /** Dibuja con un ancho concreto (300-960) y lo deja como estaba. */
  const withWidth = (fn) => (p, b, rc, w) => { const prev = W; W = Math.max(300, Math.min(960, Math.round(w || 600))); try { return fn(p, b, rc); } finally { W = prev; } };
  /** Los que ocupan todo el ancho: se vuelven a dibujar al ancho real. Los redondos y los pequeños múltiplos, no. */
  const FIT = ['chart.bar', 'chart.line', 'chart.area', 'chart.heatmap', 'chart.scatter', 'chart.histogram', 'chart.funnel', 'chart.waterfall', 'chart.gantt', 'chart.treemap', 'chart.bullet', 'chart.sankey'];

  V.charts = {
    FIT, niceTicks, linear, band, histogramBins, squarify, sankeyLayout, barPath, topItems, sparkline,
    render: {
      'chart.bar': chartBar, 'chart.line': (p) => chartLine(p, false), 'chart.area': (p) => chartLine(p, true),
      'chart.donut': (p) => chartPie(p, true), 'chart.pie': (p) => chartPie(p, false), 'chart.heatmap': chartHeatmap,
      'chart.scatter': chartScatter, 'chart.histogram': chartHistogram, 'chart.funnel': chartFunnel, 'chart.waterfall': chartWaterfall,
      'chart.gantt': chartGantt, 'chart.treemap': chartTreemap, 'chart.bullet': chartBullet, 'chart.radar': chartRadar,
      'chart.sankey': chartSankey, 'chart.multiples': chartMultiples,
    },
  };
  for (const k of FIT) V.charts.render[k] = withWidth(V.charts.render[k]);
})(typeof TeamitVista !== 'undefined' ? TeamitVista : (window.TeamitVista = window.TeamitVista || {}));
