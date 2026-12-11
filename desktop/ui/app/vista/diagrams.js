// Diagramas de las vistas: colocación automática propia (sin librerías) y dibujo en SVG. Las colocaciones son funciones
// puras (V.diagrams.layout*) que devuelven cajas { id, x, y, w, h } y que los tests comprueban que no se pisan.
(function (V) {
  'use strict';
  const { el, svg, svgRoot, tip, colorOf } = V.dom;

  const BOX_W = 132, BOX_H = 44, GAP_X = 48, GAP_Y = 22;
  const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

  /**
   * Capas para un grafo dirigido (flujo, dependencias): capa = camino más largo desde un origen (los ciclos se rompen
   * ignorando las aristas que vuelven atrás); dentro de cada capa se ordena por la media de sus padres (baricentro).
   */
  function layers(nodes, edges) {
    const ids = nodes.map((n) => n.id);
    const idx = new Map(ids.map((id, i) => [id, i]));
    const es = edges.filter((e) => idx.has(e.from) && idx.has(e.to) && e.from !== e.to);
    // ruptura de ciclos con DFS: una arista a un nodo «en la pila» vuelve atrás
    const state = new Map(), back = new Set();
    const out = new Map(ids.map((id) => [id, []]));
    es.forEach((e, i) => out.get(e.from).push([e.to, i]));
    const visit = (id) => { state.set(id, 1); for (const [to, i] of out.get(id)) { if (state.get(to) === 1) back.add(i); else if (!state.get(to)) visit(to); } state.set(id, 2); };
    ids.forEach((id) => { if (!state.get(id)) visit(id); });
    const fwd = es.filter((_, i) => !back.has(i));
    const layer = new Map(ids.map((id) => [id, 0]));
    for (let k = 0; k < ids.length; k++) {
      let changed = false;
      for (const e of fwd) if (layer.get(e.to) < layer.get(e.from) + 1) { layer.set(e.to, layer.get(e.from) + 1); changed = true; }
      if (!changed) break;
    }
    const nL = Math.max(0, ...layer.values()) + 1;
    const rows = Array.from({ length: nL }, () => []);
    ids.forEach((id) => rows[layer.get(id)].push(id));
    const pos = new Map();
    rows.forEach((r) => r.forEach((id, i) => pos.set(id, i)));
    for (let sweep = 0; sweep < 4; sweep++) {
      for (let l = 1; l < nL; l++) {
        const bc = (id) => { const ps = fwd.filter((e) => e.to === id).map((e) => pos.get(e.from)); return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : pos.get(id); };
        rows[l].sort((a, b) => bc(a) - bc(b));
        rows[l].forEach((id, i) => pos.set(id, i));
      }
    }
    return { rows, edges: es, back };
  }
  /** Flujo y dependencias: cajas por capas, de izquierda a derecha (LR) o de arriba abajo (TB). */
  function layoutLayered(nodes, edges, dir) {
    const { rows } = layers(nodes, edges);
    const lr = dir !== 'TB';
    const maxCount = Math.max(1, ...rows.map((r) => r.length));
    const boxes = [];
    rows.forEach((r, l) => {
      const offset = (maxCount - r.length) / 2;
      r.forEach((id, i) => {
        const along = l * ((lr ? BOX_W : BOX_H) + (lr ? GAP_X : GAP_Y + 18));
        const across = (offset + i) * ((lr ? BOX_H : BOX_W) + (lr ? GAP_Y : GAP_X / 2));
        boxes.push({ id, x: lr ? along : across, y: lr ? across : along, w: BOX_W, h: BOX_H });
      });
    });
    return finish(boxes);
  }
  /** Organigrama: árbol de arriba abajo; las hojas se reparten y cada padre se centra sobre sus hijos. */
  function layoutTree(nodes) {
    const ids = new Set(nodes.map((n) => n.id));
    const kids = new Map(nodes.map((n) => [n.id, []]));
    const roots = [];
    const seen = new Set();
    for (const n of nodes) { if (n.parent && ids.has(n.parent) && n.parent !== n.id) kids.get(n.parent).push(n.id); else roots.push(n.id); }
    const boxes = [];
    let cursor = 0;
    const W = BOX_W, gx = 20, gy = 46;
    const place = (id, depth) => {
      if (seen.has(id)) return null; // ciclos: cada caja una sola vez
      seen.add(id);
      const ch = kids.get(id).map((k) => place(k, depth + 1)).filter(Boolean);
      let x;
      if (!ch.length) { x = cursor; cursor += W + gx; } else x = (ch[0].x + ch[ch.length - 1].x) / 2;
      const b = { id, x, y: depth * (BOX_H + gy), w: W, h: BOX_H };
      boxes.push(b);
      return b;
    };
    roots.forEach((r) => place(r, 0));
    nodes.forEach((n) => { if (!seen.has(n.id)) place(n.id, 0); });
    return finish(boxes);
  }
  /** Red: por niveles (internet arriba, puestos abajo) según el tipo de equipo; dentro del nivel, por conexiones. */
  const NET_TIER = { internet: 0, cloud: 0, vpn: 1, firewall: 1, router: 1, switch: 2, wifi: 3, server: 3, vm: 3, storage: 3, database: 3, backup: 3, laptop: 4, desktop: 4, printer: 4, phone: 4 };
  function layoutNetwork(nodes, links) {
    const tiers = new Map();
    nodes.forEach((n) => { const t = NET_TIER[n.kind] != null ? NET_TIER[n.kind] : 3; if (!tiers.has(t)) tiers.set(t, []); tiers.get(t).push(n.id); });
    const order = [...tiers.keys()].sort((a, b) => a - b);
    const W = 116, H = 64, gx = 26, gy = 40;
    const maxCount = Math.max(1, ...[...tiers.values()].map((r) => r.length));
    const boxes = [];
    const pos = new Map();
    order.forEach((t, l) => {
      const r = tiers.get(t);
      if (l > 0) { const bc = (id) => { const ps = links.filter((e) => e.to === id || e.from === id).map((e) => pos.get(e.to === id ? e.from : e.to)).filter((v) => v != null); return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0; }; r.sort((a, b) => bc(a) - bc(b)); }
      const offset = (maxCount - r.length) / 2;
      r.forEach((id, i) => { pos.set(id, offset + i); boxes.push({ id, x: (offset + i) * (W + gx), y: l * (H + gy), w: W, h: H }); });
    });
    return finish(boxes);
  }
  /** Mapa mental: la idea en el centro y las ramas alrededor, a izquierda y derecha. */
  function layoutMindmap(root, branches) {
    const boxes = [];
    const rw = 150, rh = 48, bw = 128, bh = 34, cw = 116, ch = 28;
    const right = branches.filter((_, i) => i % 2 === 0), left = branches.filter((_, i) => i % 2 === 1);
    const sideHeight = (list) => list.reduce((s, b) => s + Math.max(bh, (b.children || []).length * (ch + 8) - 8) + 18, -18);
    const H = Math.max(rh, sideHeight(right), sideHeight(left));
    const cx = cw + 24 + bw + 40;
    boxes.push({ id: '$root', x: cx, y: H / 2 - rh / 2, w: rw, h: rh, label: root, kind: 'root' });
    const side = (list, dir) => {
      let y = (H - sideHeight(list)) / 2;
      list.forEach((b, bi) => {
        const kids = b.children || [];
        const blockH = Math.max(bh, kids.length * (ch + 8) - 8);
        const bx = dir > 0 ? cx + rw + 40 : cx - 40 - bw;
        const by = y + blockH / 2 - bh / 2;
        const id = '$b' + (dir > 0 ? 'r' : 'l') + bi;
        boxes.push({ id, x: bx, y: by, w: bw, h: bh, label: b.label, kind: 'branch', parent: '$root', color: branches.indexOf(b) });
        kids.forEach((k, ki) => boxes.push({ id: id + '_' + ki, x: dir > 0 ? bx + bw + 24 : bx - 24 - cw, y: y + ki * (ch + 8), w: cw, h: ch, label: k.label, kind: 'leaf', parent: id, color: branches.indexOf(b) }));
        y += blockH + 18;
      });
    };
    side(right, 1); side(left, -1);
    return finish(boxes);
  }
  /** Lleva todo a coordenadas positivas con margen y calcula el tamaño total. */
  function finish(boxes, pad) {
    pad = pad == null ? 8 : pad;
    if (!boxes.length) return { boxes, width: 0, height: 0 };
    const minX = Math.min(...boxes.map((b) => b.x)), minY = Math.min(...boxes.map((b) => b.y));
    for (const b of boxes) { b.x = b.x - minX + pad; b.y = b.y - minY + pad; }
    return { boxes, width: Math.max(...boxes.map((b) => b.x + b.w)) + pad, height: Math.max(...boxes.map((b) => b.y + b.h)) + pad };
  }
  /** ¿Se pisa alguna pareja de cajas? (lo usan los tests). */
  function overlaps(boxes) {
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) return [a.id, b.id];
    }
    return null;
  }

  /* ================================================================ dibujo */

  const TONE_STROKE = { info: 'var(--blue)', ok: 'var(--ok)', warn: 'var(--warn)', danger: 'var(--bad)', neutral: 'var(--line3)' };
  function frame(p, root, w, table) {
    const box = el('figure', { class: 'vs-chart vs-diagram' });
    if (p.title || p.sub) box.appendChild(el('figcaption', { class: 'vs-chart-h' }, p.title ? el('b', null, p.title) : null, p.sub ? el('span', null, p.sub) : null));
    root.setAttribute('style', 'max-width:' + Math.round(w) + 'px;min-width:' + Math.round(Math.min(w, 520)) + 'px');
    box.appendChild(el('div', { class: 'vs-scroll-x vs-diagram-b' }, root));
    if (table && table.length) box.appendChild(el('details', { class: 'vs-data' }, el('summary', null, 'Ver como lista'), el('ul', { class: 'vs-data-list' }, table.map((t) => el('li', null, t)))));
    return box;
  }
  function defs(root) {
    root.appendChild(svg('defs', null,
      svg('marker', { id: 'vs-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, svg('path', { d: 'M0,1 L9,5 L0,9 z', style: 'fill:var(--tx3)' }))));
  }
  /** Punto del borde de una caja en dirección a otro punto. */
  function edgePoint(b, tx, ty) {
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2, dx = tx - cx, dy = ty - cy;
    if (!dx && !dy) return [cx, cy];
    const sx = dx ? (b.w / 2) / Math.abs(dx) : Infinity, sy = dy ? (b.h / 2) / Math.abs(dy) : Infinity;
    const s = Math.min(sx, sy);
    return [cx + dx * s, cy + dy * s];
  }
  function connector(a, b, o) {
    o = o || {};
    const [x0, y0] = edgePoint(a, b.x + b.w / 2, b.y + b.h / 2), [x1, y1] = edgePoint(b, a.x + a.w / 2, a.y + a.h / 2);
    let d;
    if (o.curve === 'h') { const mx = (x0 + x1) / 2; d = 'M' + x0 + ',' + y0 + 'C' + mx + ',' + y0 + ' ' + mx + ',' + y1 + ' ' + x1 + ',' + y1; }
    else if (o.curve === 'v') { const my = (y0 + y1) / 2; d = 'M' + x0 + ',' + y0 + 'C' + x0 + ',' + my + ' ' + x1 + ',' + my + ' ' + x1 + ',' + y1; }
    else d = 'M' + x0 + ',' + y0 + 'L' + x1 + ',' + y1;
    const g = svg('g', { class: 'vs-edge' + (o.cls ? ' ' + o.cls : '') });
    g.appendChild(svg('path', { d: d.replace(/(\d+\.\d{2})\d+/g, '$1'), 'marker-end': o.arrow === false ? null : 'url(#vs-arrow)', class: 'vs-edge-p' }));
    if (o.label) {
      const lx = (x0 + x1) / 2, ly = (y0 + y1) / 2;
      const w = o.label.length * 6 + 10;
      g.appendChild(svg('rect', { x: lx - w / 2, y: ly - 9, width: w, height: 16, rx: 4, class: 'vs-edge-lb' }));
      g.appendChild(svg('text', { x: lx, y: ly + 3, 'text-anchor': 'middle', class: 'vs-edge-t', text: o.label }));
    }
    return g;
  }
  function nodeBox(b, n, o) {
    o = o || {};
    const g = svg('g', { class: 'vs-node' + (n.kind ? ' k-' + n.kind : '') });
    const strokeC = TONE_STROKE[n.tone] || 'var(--line3)';
    if (n.kind === 'decision') g.appendChild(svg('path', { d: 'M' + (b.x + b.w / 2) + ',' + b.y + 'L' + (b.x + b.w) + ',' + (b.y + b.h / 2) + 'L' + (b.x + b.w / 2) + ',' + (b.y + b.h) + 'L' + b.x + ',' + (b.y + b.h / 2) + 'Z', class: 'vs-node-s', style: 'stroke:' + strokeC }));
    else g.appendChild(svg('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: n.kind === 'start' || n.kind === 'end' ? b.h / 2 : n.kind === 'io' ? 2 : 8, class: 'vs-node-s', style: 'stroke:' + strokeC + (n.kind === 'io' ? ';stroke-dasharray:4 3' : '') }));
    const hasIcon = n.icon && V.ICONS && V.ICONS[n.icon] && n.kind !== 'decision';
    const tx = hasIcon ? b.x + 30 : b.x + b.w / 2;
    if (hasIcon) g.appendChild(iconAt(n.icon, b.x + 9, b.y + b.h / 2 - 8, 16, o.iconColor));
    const maxChars = Math.floor((b.w - (hasIcon ? 38 : 14)) / 6.3) - (n.kind === 'decision' ? 4 : 0);
    g.appendChild(svg('text', { x: tx, y: b.y + b.h / 2 + (n.sub ? -2 : 4), 'text-anchor': hasIcon ? 'start' : 'middle', class: 'vs-node-t', text: clip(n.label, maxChars) }));
    if (n.sub) g.appendChild(svg('text', { x: tx, y: b.y + b.h / 2 + 12, 'text-anchor': hasIcon ? 'start' : 'middle', class: 'vs-node-st', text: clip(n.sub, maxChars + 2) }));
    return tip(g, n.label + (n.sub ? ' · ' + n.sub : ''));
  }
  /** Icono del registro dentro de un SVG (con su propio <svg> anidado, sin innerHTML: se copian las piezas). */
  function iconAt(name, x, y, size, color) {
    const s = svg('svg', { x, y, width: size, height: size, viewBox: '0 0 24 24', style: 'fill:none;stroke:' + (color || 'var(--tx2)') + ';stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round', 'aria-hidden': 'true' });
    for (const part of parseIcon(V.ICONS[name] || '')) s.appendChild(svg(part.tag, part.attrs));
    return s;
  }
  /** Convierte el marcado de un icono del registro en piezas { tag, attrs } (solo etiquetas y atributos conocidos). */
  const ICON_TAGS = /^(path|circle|rect|line|polyline|polygon|ellipse)$/;
  const ICON_ATTRS = /^(d|cx|cy|r|rx|ry|x|y|x1|x2|y1|y2|width|height|points|stroke-dasharray|transform|fill|stroke-width)$/;
  function parseIcon(markup) {
    const out = [];
    const re = /<([a-z]+)\s([^>]*?)\/?>/g;
    let m;
    while ((m = re.exec(markup))) {
      if (!ICON_TAGS.test(m[1])) continue;
      const attrs = {};
      const ar = /([a-z-]+)="([^"]*)"/g;
      let a;
      while ((a = ar.exec(m[2]))) if (ICON_ATTRS.test(a[1])) attrs[a[1]] = a[2];
      out.push({ tag: m[1], attrs });
    }
    return out;
  }

  function diagramLayered(p, deps) {
    const nodes = p.nodes || [], edges = p.edges || [];
    if (!nodes.length) return el('div', { class: 'vs-chart-empty' }, 'No hay nada que dibujar');
    const dir = deps ? 'LR' : p.direction || 'LR';
    // en dependencias la flecha va de lo que depende a aquello de lo que depende; se coloca al revés (base a la izquierda)
    const L = layoutLayered(nodes, deps ? edges.map((e) => ({ from: e.to, to: e.from, label: e.label })) : edges, dir);
    const byId = new Map(L.boxes.map((b) => [b.id, b]));
    const root = svgRoot(L.width, L.height, p.title || 'Diagrama');
    defs(root);
    for (const e of edges) { const a = byId.get(e.from), b = byId.get(e.to); if (a && b) root.appendChild(connector(a, b, { label: e.label, curve: dir === 'TB' ? 'v' : 'h' })); }
    for (const n of nodes) { const b = byId.get(n.id); if (b) root.appendChild(nodeBox(b, n)); }
    const name = new Map(nodes.map((n) => [n.id, n.label]));
    return frame(p, root, L.width, edges.filter((e) => name.has(e.from) && name.has(e.to)).map((e) => name.get(e.from) + (deps ? ' depende de ' : ' → ') + name.get(e.to) + (e.label ? ' (' + e.label + ')' : '')));
  }
  function diagramOrg(p) {
    const nodes = p.nodes || [];
    if (!nodes.length) return el('div', { class: 'vs-chart-empty' }, 'No hay nada que dibujar');
    const L = layoutTree(nodes);
    const byId = new Map(L.boxes.map((b) => [b.id, b]));
    const root = svgRoot(L.width, L.height, p.title || 'Organigrama');
    for (const n of nodes) {
      const a = byId.get(n.parent), b = byId.get(n.id);
      if (!a || !b || n.parent === n.id) continue;
      const my = a.y + a.h + (b.y - a.y - a.h) / 2;
      root.appendChild(svg('path', { d: 'M' + (a.x + a.w / 2) + ',' + (a.y + a.h) + 'V' + my + 'H' + (b.x + b.w / 2) + 'V' + b.y, class: 'vs-edge-p' }));
    }
    for (const n of nodes) { const b = byId.get(n.id); if (b) root.appendChild(nodeBox(b, n)); }
    const name = new Map(nodes.map((n) => [n.id, n.label]));
    return frame(p, root, L.width, nodes.map((n) => n.label + (n.parent && name.has(n.parent) ? ' (depende de ' + name.get(n.parent) + ')' : '')));
  }
  const NET_ICON = { internet: 'globe', cloud: 'cloud', vpn: 'vpn', firewall: 'firewall', router: 'router', switch: 'switch', wifi: 'wifi', server: 'server', vm: 'virtual-machine', storage: 'storage', database: 'database', backup: 'backup', laptop: 'laptop', desktop: 'desktop', printer: 'printer', phone: 'phone' };
  function diagramNetwork(p) {
    const nodes = p.nodes || [], links = p.links || [];
    if (!nodes.length) return el('div', { class: 'vs-chart-empty' }, 'No hay nada que dibujar');
    const L = layoutNetwork(nodes, links);
    const byId = new Map(L.boxes.map((b) => [b.id, b]));
    const root = svgRoot(L.width, L.height, p.title || 'Red');
    for (const l of links) { const a = byId.get(l.from), b = byId.get(l.to); if (a && b) root.appendChild(connector(a, b, { label: l.label, arrow: false, cls: 'k-' + (l.kind || 'lan') })); }
    for (const n of nodes) {
      const b = byId.get(n.id);
      if (!b) continue;
      const g = svg('g', { class: 'vs-node net' });
      const strokeC = TONE_STROKE[n.tone] || 'var(--line3)';
      g.appendChild(svg('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 10, class: 'vs-node-s', style: 'stroke:' + strokeC }));
      const ic = (V.ICONS[n.icon] && n.icon) || NET_ICON[n.kind] || 'server';
      g.appendChild(iconAt(V.ICONS[ic] ? ic : 'server', b.x + b.w / 2 - 11, b.y + 7, 22, n.tone && n.tone !== 'neutral' ? TONE_STROKE[n.tone] : 'var(--tx2)'));
      g.appendChild(svg('text', { x: b.x + b.w / 2, y: b.y + 44, 'text-anchor': 'middle', class: 'vs-node-t', text: clip(n.label, 17) }));
      if (n.sub) g.appendChild(svg('text', { x: b.x + b.w / 2, y: b.y + 57, 'text-anchor': 'middle', class: 'vs-node-st', text: clip(n.sub, 19) }));
      root.appendChild(tip(g, n.label + (n.sub ? ' · ' + n.sub : '') + (n.kind ? ' (' + n.kind + ')' : '')));
    }
    const name = new Map(nodes.map((n) => [n.id, n.label]));
    const kinds = [...new Set(links.map((l) => l.kind || 'lan'))];
    const fig = frame(p, root, L.width, links.filter((l) => name.has(l.from) && name.has(l.to)).map((l) => name.get(l.from) + ' — ' + name.get(l.to) + (l.kind && l.kind !== 'lan' ? ' (' + l.kind.toUpperCase() + ')' : '') + (l.label ? ' · ' + l.label : '')));
    if (kinds.length > 1) fig.insertBefore(el('div', { class: 'vs-legend' }, kinds.map((k) => el('span', { class: 'vs-legend-i' }, el('i', { class: 'line k-' + k }), { lan: 'LAN', wan: 'WAN', vpn: 'VPN', wifi: 'Wi-Fi' }[k]))), fig.lastChild);
    return fig;
  }
  function diagramSequence(p) {
    const actors = p.actors || [], msgs = p.messages || [];
    if (!actors.length) return el('div', { class: 'vs-chart-empty' }, 'No hay nada que dibujar');
    const colW = Math.max(130, Math.min(180, 620 / actors.length)), top = 46, rowH = 38;
    const Wd = colW * actors.length, Hd = top + rowH * msgs.length + 20;
    const cx = new Map(actors.map((a, i) => [a.id, colW * i + colW / 2]));
    const root = svgRoot(Wd, Hd, p.title || 'Secuencia');
    defs(root);
    actors.forEach((a) => {
      const x = cx.get(a.id);
      root.appendChild(svg('line', { x1: x, x2: x, y1: 36, y2: Hd - 4, class: 'vs-life' }));
      root.appendChild(svg('rect', { x: x - colW / 2 + 8, y: 4, width: colW - 16, height: 30, rx: 8, class: 'vs-node-s' }));
      root.appendChild(svg('text', { x, y: 23, 'text-anchor': 'middle', class: 'vs-node-t', text: clip(a.label, Math.floor((colW - 24) / 6.4)) }));
    });
    msgs.forEach((m, i) => {
      const y = top + rowH * i + 18;
      const x0 = cx.get(m.from), x1 = cx.get(m.to);
      if (x0 == null || x1 == null) return;
      if (m.kind === 'note' || x0 === x1) {
        const w = Math.min(colW * 1.6, m.label.length * 6.2 + 20);
        root.appendChild(svg('rect', { x: x0 - w / 2, y: y - 13, width: w, height: 22, rx: 4, class: 'vs-note' }));
        root.appendChild(svg('text', { x: x0, y: y + 2, 'text-anchor': 'middle', class: 'vs-edge-t', text: m.label }));
        return;
      }
      root.appendChild(svg('path', { d: 'M' + x0 + ',' + y + 'L' + (x1 + (x1 > x0 ? -2 : 2)) + ',' + y, class: 'vs-edge-p' + (m.kind === 'reply' ? ' dashed' : ''), 'marker-end': 'url(#vs-arrow)' }));
      root.appendChild(svg('text', { x: (x0 + x1) / 2, y: y - 6, 'text-anchor': 'middle', class: 'vs-edge-t', text: clip(m.label, Math.floor(Math.abs(x1 - x0) / 6) + 4) }));
    });
    const name = new Map(actors.map((a) => [a.id, a.label]));
    return frame(p, root, Wd, msgs.map((m, i) => (i + 1) + '. ' + (name.get(m.from) || m.from) + ' → ' + (name.get(m.to) || m.to) + ': ' + m.label));
  }
  function diagramMindmap(p) {
    const branches = p.branches || [];
    if (!p.root) return el('div', { class: 'vs-chart-empty' }, 'No hay nada que dibujar');
    const L = layoutMindmap(p.root, branches);
    const byId = new Map(L.boxes.map((b) => [b.id, b]));
    const root = svgRoot(L.width, L.height, p.title || p.root);
    for (const b of L.boxes) {
      if (!b.parent) continue;
      const a = byId.get(b.parent);
      const right = b.x > a.x;
      const x0 = right ? a.x + a.w : a.x, x1 = right ? b.x : b.x + b.w, y0 = a.y + a.h / 2, y1 = b.y + b.h / 2, mx = (x0 + x1) / 2;
      root.appendChild(svg('path', { d: 'M' + x0 + ',' + y0 + 'C' + mx + ',' + y0 + ' ' + mx + ',' + y1 + ' ' + x1 + ',' + y1, style: 'fill:none;stroke:' + colorOf(b.color) + ';stroke-width:2;stroke-opacity:.7' }));
    }
    for (const b of L.boxes) {
      const g = svg('g', { class: 'vs-node mm-' + b.kind });
      g.appendChild(svg('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: b.h / 2, class: 'vs-node-s', style: b.kind === 'root' ? 'stroke:var(--tx2)' : 'stroke:' + colorOf(b.color) }));
      g.appendChild(svg('text', { x: b.x + b.w / 2, y: b.y + b.h / 2 + 4, 'text-anchor': 'middle', class: b.kind === 'root' ? 'vs-node-t big' : 'vs-node-t', text: clip(b.label, Math.floor((b.w - 14) / 6.4)) }));
      root.appendChild(tip(g, b.label));
    }
    return frame(p, root, L.width, branches.map((b) => b.label + ((b.children || []).length ? ': ' + b.children.map((c) => c.label).join(', ') : '')));
  }

  V.diagrams = {
    layers, layoutLayered, layoutTree, layoutNetwork, layoutMindmap, overlaps, parseIcon,
    render: {
      'diagram.flow': (p) => diagramLayered(p, false), 'diagram.deps': (p) => diagramLayered(p, true), 'diagram.org': diagramOrg,
      'diagram.network': diagramNetwork, 'diagram.sequence': diagramSequence, 'diagram.mindmap': diagramMindmap,
    },
  };
})(typeof TeamitVista !== 'undefined' ? TeamitVista : (window.TeamitVista = window.TeamitVista || {}));
