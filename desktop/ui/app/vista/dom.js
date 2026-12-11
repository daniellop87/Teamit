// Ayudas de dibujo de las vistas (solo pantalla). Todo se construye con createElement/createElementNS y textContent: el
// texto que viene de la IA nunca pasa por innerHTML. Lo único que se inserta como marcado son los iconos y dibujos del
// registro (icons.js), que son nuestros.
(function (V) {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const doc = () => (typeof document !== 'undefined' ? document : null);

  function add(n, kids) {
    for (const c of kids) {
      if (c == null || c === false || c === '') continue;
      if (Array.isArray(c)) { add(n, c); continue; }
      n.appendChild(typeof c === 'object' ? c : doc().createTextNode(String(c)));
    }
    return n;
  }
  function setAttrs(n, attrs) {
    if (!attrs) return n;
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') n.setAttribute('class', v);
      else if (k === 'text') n.textContent = String(v);
      else if (k === 'style') n.setAttribute('style', v);
      else if (k.length > 2 && k.slice(0, 2) === 'on' && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value' && 'value' in n && typeof n.tagName === 'string' && /^(INPUT|TEXTAREA|SELECT)$/i.test(n.tagName)) n.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'open') { n[k] = !!v; if (v) n.setAttribute(k, ''); }
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    return n;
  }
  /** Un elemento HTML: el('div', { class, text, style, onclick, … }, ...hijos). */
  function el(tag, attrs, ...kids) { return add(setAttrs(doc().createElement(tag), attrs), kids); }
  /** Un elemento SVG. Los números se redondean a 0,1 para que el marcado quede limpio. */
  function svg(tag, attrs, ...kids) {
    const n = doc().createElementNS(NS, tag);
    if (attrs) for (const k of Object.keys(attrs)) {
      let v = attrs[k];
      if (v == null || v === false) continue;
      if (typeof v === 'number') v = Math.round(v * 10) / 10;
      if (k === 'text') n.textContent = String(v);
      else if (k.length > 2 && k.slice(0, 2) === 'on' && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
      else n.setAttribute(k, String(v));
    }
    return add(n, kids);
  }
  function svgRoot(w, h, label) {
    return svg('svg', { viewBox: '0 0 ' + w + ' ' + h, width: '100%', role: 'img', 'aria-label': label || null, preserveAspectRatio: 'xMidYMid meet', class: 'vs-svg', style: 'max-width:' + w + 'px' });
  }

  /** Icono del registro (nunca uno inventado: si no está, no se pinta nada). */
  function icon(name, size, cls) {
    const s = size || 16;
    const mark = V.ICONS && V.ICONS[name];
    const span = el('span', { class: 'vs-i' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true' });
    if (!mark) return span;
    span.innerHTML = '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + mark + '</svg>';
    return span;
  }
  /** Dibujo del registro. */
  function illus(name, size) {
    const d = V.ILLUSTRATIONS && V.ILLUSTRATIONS[name];
    const span = el('span', { class: 'vs-illus ' + (size || 'md'), role: 'img', 'aria-label': d ? d.title : '' });
    if (d) span.innerHTML = '<svg viewBox="0 0 160 120" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + d.svg + '</svg>';
    return span;
  }

  /* ---------------------------------------------------------------- información al pasar */

  let tipEl = null;
  function showTip(text, x, y) {
    const d = doc();
    if (!d || !d.body) return;
    if (!tipEl) { tipEl = el('div', { class: 'vs-tip', role: 'tooltip' }); d.body.appendChild(tipEl); }
    tipEl.textContent = text;
    tipEl.style.display = 'block';
    const w = tipEl.offsetWidth || 160, h = tipEl.offsetHeight || 28;
    const vw = (typeof innerWidth !== 'undefined' ? innerWidth : 1200), vh = (typeof innerHeight !== 'undefined' ? innerHeight : 800);
    tipEl.style.left = Math.max(6, Math.min(x + 12, vw - w - 6)) + 'px';
    tipEl.style.top = Math.max(6, y - h - 10 < 6 ? y + 16 : y - h - 10) + 'px';
    if (y + 16 + h > vh) tipEl.style.top = Math.max(6, y - h - 10) + 'px';
  }
  function hideTip() { if (tipEl) tipEl.style.display = 'none'; }
  /** Explicación al pasar el ratón o al enfocar con el teclado; también queda como <title> para los lectores de pantalla. */
  function tip(node, text) {
    if (!text) return node;
    if (node.namespaceURI === NS) { node.appendChild(svg('title', { text })); if (!node.getAttribute('tabindex')) node.setAttribute('tabindex', '0'); }
    else node.setAttribute('title', text);
    node.addEventListener('mousemove', (e) => showTip(text, e.clientX, e.clientY));
    node.addEventListener('mouseleave', hideTip);
    node.addEventListener('focus', () => { const r = node.getBoundingClientRect ? node.getBoundingClientRect() : { left: 0, top: 0, width: 0 }; showTip(text, r.left + r.width / 2, r.top); });
    node.addEventListener('blur', hideTip);
    if (node.namespaceURI !== NS) node.removeAttribute('title');
    return node;
  }

  /* ---------------------------------------------------------------- números y colores */

  function fmtNum(n, o) {
    if (n == null || n === '') return '—';
    if (typeof n !== 'number') return String(n);
    if (!Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    if (o && o.compact && a >= 10000) return (n / (a >= 1e6 ? 1e6 : 1e3)).toLocaleString('es-ES', { maximumFractionDigits: 1 }) + (a >= 1e6 ? ' M' : ' mil');
    return n.toLocaleString('es-ES', { maximumFractionDigits: a >= 100 ? 0 : a >= 10 ? 1 : 2 });
  }
  const withUnit = (n, unit, o) => fmtNum(n, o) + (unit ? (unit === '%' ? ' %' : ' ' + unit) : '');
  const COLOR = { c1: 'var(--vs-c1)', c2: 'var(--vs-c2)', c3: 'var(--vs-c3)', c4: 'var(--vs-c4)', c5: 'var(--vs-c5)', c6: 'var(--vs-c6)', neutral: 'var(--vs-neutral)', ok: 'var(--ok)', warn: 'var(--warn)', bad: 'var(--bad)', info: 'var(--blue)', accent: 'var(--ac)' };
  /** Color de la serie i (o el que se pide, solo de la paleta). */
  const colorOf = (i, token) => COLOR[token] || COLOR['c' + ((i % 6) + 1)];
  const TONE_ICON = { info: 'info', ok: 'check-circle', warn: 'alert-circle', danger: 'x-circle', neutral: 'more' };
  const TONE_CLASS = { info: 'info', ok: 'ok', warn: 'warn', danger: 'bad', neutral: '' };

  /* ---------------------------------------------------------------- Markdown seguro, a nodos */

  function openLink(u) {
    if (u.charAt(0) === '#') { if (typeof location !== 'undefined') location.hash = u; return; }
    const TM = typeof window !== 'undefined' && window.TM;
    if (TM && TM.inv) TM.inv('open_url', { url: u });
  }
  function link(text, u, ctx) {
    const ok = V.util.cleanUrl(u, ctx);
    if (!ok) return doc().createTextNode(text);
    return el('a', { class: 'vs-a', href: ok.charAt(0) === '#' ? ok : null, role: 'link', tabindex: '0', onclick: (e) => { e.preventDefault(); openLink(ok); }, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); openLink(ok); } } }, text);
  }
  const INLINE = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|\*([^*\s][^*\n]*?)\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
  function inline(text, ctx) {
    const out = [];
    let last = 0, m;
    INLINE.lastIndex = 0;
    while ((m = INLINE.exec(text))) {
      if (m.index > last) out.push(text.slice(last, m.index));
      if (m[1] != null) out.push(el('b', null, m[1]));
      else if (m[2] != null) out.push(el('code', null, m[2]));
      else if (m[3] != null) out.push(el('i', null, m[3]));
      else out.push(link(m[4], m[5], ctx));
      last = INLINE.lastIndex;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }
  /** Markdown de andar por casa (párrafos, listas, títulos, citas, código) sin HTML. */
  function md(text, ctx) {
    const box = el('div', { class: 'vs-md' });
    const lines = String(text == null ? '' : text).split('\n');
    let list = null, para = [];
    const flushPara = () => { if (para.length) { const p = el('p'); para.forEach((l, i) => { if (i) p.appendChild(el('br')); add(p, inline(l, ctx)); }); box.appendChild(p); para = []; } };
    const flushList = () => { if (list) { box.appendChild(list); list = null; } };
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t.indexOf('```') === 0) {
        flushPara(); flushList();
        const code = [];
        for (i++; i < lines.length && lines[i].trim().indexOf('```') !== 0; i++) code.push(lines[i]);
        box.appendChild(el('pre', null, el('code', null, code.join('\n'))));
        continue;
      }
      if (!t) { flushPara(); flushList(); continue; }
      const hm = /^(#{1,4})\s+(.*)$/.exec(t);
      if (hm) { flushPara(); flushList(); box.appendChild(el('p', { class: 'vs-md-h' }, inline(hm[2], ctx))); continue; }
      const ul = /^[-*•]\s+(.*)$/.exec(t), ol = /^\d+[.)]\s+(.*)$/.exec(t);
      if (ul || ol) {
        flushPara();
        const tag = ul ? 'ul' : 'ol';
        if (!list || list.tagName.toLowerCase() !== tag) { flushList(); list = el(tag); }
        list.appendChild(el('li', null, inline((ul || ol)[1], ctx)));
        continue;
      }
      if (/^>\s?/.test(t)) { flushPara(); flushList(); box.appendChild(el('blockquote', null, inline(t.replace(/^>\s?/, ''), ctx))); continue; }
      flushList(); para.push(t);
    }
    flushPara(); flushList();
    return box;
  }

  /** CSV (con BOM para Excel) de unas columnas y filas. */
  function toCsv(head, rows) {
    const q = (v) => { const s = v == null ? '' : String(v); return /[";\n,]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    return '﻿' + [head.map(q).join(';'), ...rows.map((r) => r.map(q).join(';'))].join('\n');
  }
  function downloadText(text, name, type) {
    try { if (typeof navigator !== 'undefined' && navigator.clipboard) navigator.clipboard.writeText(text.replace(/^﻿/, '')); } catch (e) { /* sin portapapeles */ }
    try {
      const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: type || 'text/csv;charset=utf-8' })), download: name });
      doc().body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    } catch (e) { /* sin descarga: queda en el portapapeles */ }
  }

  V.dom = { el, svg, svgRoot, add, icon, illus, tip, hideTip, fmtNum, withUnit, colorOf, COLOR, TONE_ICON, TONE_CLASS, md, inline, toCsv, downloadText, NS };
})(typeof TeamitVista !== 'undefined' ? TeamitVista : (window.TeamitVista = window.TeamitVista || {}));
