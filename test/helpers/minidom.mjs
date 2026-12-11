// Un DOM mínimo para probar el dibujo de las vistas sin navegador. Las pruebas del proyecto no usan ninguna librería de
// DOM y no queremos añadir dependencias: este basta para createElement(NS), atributos, clases, eventos, texto y una
// búsqueda sencilla (etiqueta, .clase, [atributo], :checked). innerHTML solo se guarda como texto (lo usan los iconos).
class Node {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get nextSibling() { const p = this.parentNode; if (!p) return null; const i = p.childNodes.indexOf(this); return p.childNodes[i + 1] || null; }
  get previousSibling() { const p = this.parentNode; if (!p) return null; const i = p.childNodes.indexOf(this); return i > 0 ? p.childNodes[i - 1] : null; }
  appendChild(c) {
    if (c == null) throw new TypeError('appendChild: nodo vacío');
    if (c instanceof Fragment) { for (const k of [...c.childNodes]) this.appendChild(k); return c; }
    if (!(c instanceof Node)) throw new TypeError('appendChild: no es un nodo');
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this; this.childNodes.push(c); return c;
  }
  append(...cs) { for (const c of cs) this.appendChild(typeof c === 'object' ? c : this.ownerDocument.createTextNode(String(c))); }
  prepend(...cs) { const old = this.childNodes; this.childNodes = []; this.append(...cs); for (const c of old) { this.childNodes.push(c); } }
  insertBefore(c, ref) { if (!ref) return this.appendChild(c); if (c.parentNode) c.parentNode.removeChild(c); const i = this.childNodes.indexOf(ref); c.parentNode = this; this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c); return c; }
  removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c; }
  replaceChildren(...cs) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.append(...cs); }
  replaceWith(n) { const p = this.parentNode; if (p) { p.insertBefore(n, this); p.removeChild(this); } }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { this.replaceChildren(); if (v !== '' && v != null) this.appendChild(this.ownerDocument.createTextNode(String(v))); }
}
class Text extends Node {
  constructor(doc, t) { super(doc); this.data = String(t); this.nodeType = 3; }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}
class Fragment extends Node {}
class ClassList {
  constructor(el) { this.el = el; }
  _get() { return (this.el.getAttribute('class') || '').split(/\s+/).filter(Boolean); }
  _set(a) { this.el.setAttribute('class', a.join(' ')); }
  add(...c) { const a = this._get(); for (const x of c) if (!a.includes(x)) a.push(x); this._set(a); }
  remove(...c) { this._set(this._get().filter((x) => !c.includes(x))); }
  toggle(c, force) { const has = this.contains(c); const on = force === undefined ? !has : !!force; if (on && !has) this.add(c); if (!on && has) this.remove(c); return on; }
  contains(c) { return this._get().includes(c); }
}
class Element extends Node {
  constructor(doc, tag, ns) {
    super(doc);
    this.nodeType = 1;
    this.tagName = ns ? tag : tag.toUpperCase();
    this.localName = tag.toLowerCase();
    this.namespaceURI = ns || 'http://www.w3.org/1999/xhtml';
    this.attributes = new Map();
    this.listeners = {};
    this.style = {};
    this.dataset = {};
    this.classList = new ClassList(this);
    this._html = null;
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.offsetWidth = 120; this.offsetHeight = 24;
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'value' && /^(INPUT|SELECT|TEXTAREA|OPTION)$/.test(this.tagName)) this.value = String(v); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  hasAttribute(k) { return this.attributes.has(k); }
  removeAttribute(k) { this.attributes.delete(k); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get id() { return this.getAttribute('id') || ''; }
  get hidden() { return this.attributes.has('hidden'); }
  set hidden(v) { if (v) this.attributes.set('hidden', ''); else this.attributes.delete('hidden'); }
  get open() { return this.attributes.has('open'); }
  set open(v) { if (v) this.attributes.set('open', ''); else this.attributes.delete('open'); }
  get children() { return this.childNodes.filter((c) => c instanceof Element); }
  set innerHTML(v) { this.replaceChildren(); this._html = String(v); }
  get innerHTML() { return this._html || ''; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  dispatch(t, extra) { const e = Object.assign({ type: t, target: this, preventDefault() {}, stopPropagation() {} }, extra); return Promise.all((this.listeners[t] || []).map((f) => f(e))); }
  click() { if (this.tagName === 'INPUT' && /checkbox|radio/.test(this.getAttribute('type') || '')) { this.checked = this.getAttribute('type') === 'radio' ? true : !this.checked; return this.dispatch('change'); } return this.dispatch('click'); }
  focus() {} blur() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: this.offsetWidth, height: this.offsetHeight, right: this.offsetWidth, bottom: this.offsetHeight }; }
  _matches(sel) {
    let s = sel.trim();
    let checked = false;
    if (s.endsWith(':checked')) { checked = true; s = s.slice(0, -8); }
    const attrs = [...s.matchAll(/\[([a-z-]+)(?:="([^"]*)")?\]/g)];
    s = s.replace(/\[[^\]]*\]/g, '');
    const [tag, ...classes] = s.split('.');
    if (tag && tag !== '*' && this.localName !== tag.toLowerCase()) return false;
    for (const c of classes) if (!this.classList.contains(c)) return false;
    for (const [, k, v] of attrs) { if (!this.hasAttribute(k)) return false; if (v !== undefined && this.getAttribute(k) !== v) return false; }
    if (checked && !this.checked) return false;
    return true;
  }
  querySelectorAll(sel) {
    const parts = sel.split(',').map((x) => x.trim());
    const out = [];
    const walk = (n) => { for (const c of n.childNodes) if (c instanceof Element) { if (parts.some((p) => c._matches(p))) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  /** Todo el texto que se ve, con espacios entre bloques (para las pruebas). */
  get innerText() { return this.textContent; }
}
export function createDocument() {
  const doc = {
    createElement: (t) => new Element(doc, t),
    createElementNS: (ns, t) => new Element(doc, t, ns),
    createTextNode: (t) => new Text(doc, t),
    createDocumentFragment: () => new Fragment(doc),
    addEventListener() {}, removeEventListener() {},
  };
  doc.body = new Element(doc, 'body');
  doc.documentElement = new Element(doc, 'html');
  doc.querySelector = (s) => doc.body.querySelector(s);
  doc.querySelectorAll = (s) => doc.body.querySelectorAll(s);
  return doc;
}
/** Recorre el árbol y devuelve todos los elementos (para buscar innerHTML o atributos peligrosos). */
export function allElements(root) { const out = []; const walk = (n) => { for (const c of n.childNodes) if (c instanceof Element) { out.push(c); walk(c); } }; walk(root); return out; }
export { Element, Text, Node };
