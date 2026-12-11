// Vistas de Teamit: el formato, los límites y el validador. Lo comparten la pantalla y el servidor (src/vista.js lo carga
// tal cual), así que las dos partes aplican exactamente las mismas reglas.
//
// Una «vista» la compone la IA, pero nunca escribe HTML, CSS ni JS: solo un JSON que nombra piezas del catálogo
// (catalog.js), acciones registradas (actions.js) y proveedores de datos (los registra el servidor):
//
//   { "v": 1, "title": "…", "intent": "…", "layout": "page|narrow|wide",
//     "blocks": [ { "type": "kpi", "id"?: "…", "props": { … }, "data"?: { "provider": "…", "params": { … } },
//                   "actions"?: [ { "id": "nav.open", "args": { … }, "label"?: "…", "icon"?: "…" } ] } ] }
//
// Los contenedores llevan a sus hijos dentro de props (children, tabs[].children, items[].children…).
// validateVista(raw, ctx) NUNCA lanza: devuelve { ok, spec, issues }. Lo que no se conoce o no es seguro se quita y se apunta
// en issues (tipos y props desconocidos, HTML o script, enlaces fuera de la lista, colores e iconos inventados, acciones que
// no existen o que la persona no puede usar, tamaños de más).
(function (V) {
  'use strict';

  V.VERSION = 1;
  V.LIMITS = {
    json: 80000, // caracteres del JSON entero
    nodes: 80, // bloques en total (contando los de dentro)
    depth: 5, // contenedores dentro de contenedores
    children: 24, // hijos de un contenedor
    items: 60, // elementos de una lista
    rows: 200, // filas de una tabla
    cols: 12,
    series: 6, // series de un gráfico (la paleta categórica validada tiene 6)
    points: 120, // puntos de una serie
    nodesDiagram: 40,
    edges: 80,
    actions: 6, // acciones de un bloque
    text: 300, // texto de una línea, por defecto
    md: 4000, // texto con formato
    long: 8000, // código
    title: 120,
    issues: 60,
  };
  // Colores: solo fichas de la paleta. c1…c6 son las series (categórica validada para el fondo oscuro); el resto, estados.
  V.COLORS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'neutral', 'ok', 'warn', 'bad', 'info', 'accent'];
  V.TONES = ['info', 'ok', 'warn', 'danger', 'neutral'];
  V.DEFAULT_HOSTS = ['gestion.bandit.solutions'];
  V.LAYOUTS = ['page', 'narrow', 'wide'];

  /* ---------------------------------------------------------------- texto seguro */

  const TAG = /<\/?[a-zA-Z!?][^<>]*>/g;
  const HTMLISH = /<\/?[a-zA-Z!?][^<>]*>|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon[a-z]{3,20}\s*=/i;
  const CTRL = new RegExp('[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e]', 'g');

  function clip(s, max) { return s.length > max ? s.slice(0, Math.max(0, max - 1)).trimEnd() + '…' : s; }

  /** Una línea de texto plano: sin etiquetas, sin caracteres de control, espacios juntos y con tope. */
  function cleanText(v, max, issues, where) {
    if (v == null || typeof v === 'object' || typeof v === 'function') return '';
    let s = String(v);
    if (HTMLISH.test(s)) { note(issues, where + ': contiene HTML o script (se ha quitado)'); s = s.replace(TAG, ' ').replace(/(javascript|vbscript)\s*:/gi, '').replace(/\bon[a-z]{3,20}\s*=/gi, ''); }
    s = s.replace(CTRL, ' ').replace(/\s+/g, ' ').trim();
    return clip(s, max || V.LIMITS.text);
  }
  /** Texto de varias líneas (código, markdown): se conservan los saltos de línea. */
  function cleanLong(v, max, issues, where, keepTags) {
    if (v == null || typeof v === 'object' || typeof v === 'function') return '';
    let s = String(v).replace(/\r\n?/g, '\n');
    if (!keepTags && HTMLISH.test(s)) { note(issues, where + ': contiene HTML o script (se ha quitado)'); s = s.replace(TAG, ' ').replace(/(javascript|vbscript)\s*:/gi, '').replace(/\bon[a-z]{3,20}\s*=/gi, ''); }
    s = s.replace(CTRL, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n');
    return clip(s.replace(/^\n+|\s+$/g, ''), max || V.LIMITS.md);
  }

  /* ---------------------------------------------------------------- enlaces */

  const ROUTE = /^#\/[A-Za-z0-9][A-Za-z0-9/_%:.~-]{0,200}$/;
  /** Un enlace válido: una ruta interna (#/…) o https a un host permitido. Devuelve la URL limpia o ''. */
  function cleanUrl(v, ctx) {
    const s = String(v == null ? '' : v).trim();
    if (!s || s.length > 600 || /\s/.test(s)) return '';
    if (ROUTE.test(s)) return s;
    let u;
    try { u = new URL(s); } catch (e) { return ''; }
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return '';
    const host = u.hostname.toLowerCase();
    const hosts = allowedHosts(ctx);
    if (!hosts.some((h) => host === h)) return '';
    return u.href;
  }
  function allowedHosts(ctx) {
    const out = V.DEFAULT_HOSTS.slice();
    for (const h of (ctx && ctx.hosts) || []) { const x = String(h || '').toLowerCase().trim(); if (/^[a-z0-9.-]{3,253}$/.test(x) && !out.includes(x)) out.push(x); }
    return out;
  }

  /** Markdown seguro: sin HTML; los enlaces que no se pueden abrir se quedan en su texto. */
  function cleanMd(v, max, issues, where, ctx) {
    let s = cleanLong(v, max || V.LIMITS.md, issues, where);
    s = s.replace(/\[([^\]\n]{1,200})\]\(([^)\s]{1,600})\)/g, (m, t, u) => {
      const ok = cleanUrl(u, ctx);
      if (!ok) { note(issues, where + ': enlace no permitido (' + clip(u, 60) + ')'); return t; }
      return '[' + t + '](' + ok + ')';
    });
    return s;
  }

  /* ---------------------------------------------------------------- valores */

  /** Un número de verdad («1.234», «12,5», 7) o null. */
  function num(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    let s = v.trim().replace(/\s/g, '');
    if (!/^-?[\d.,]+%?$/.test(s)) return null;
    s = s.replace('%', '');
    if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(',', '.');
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  function cleanDate(v) {
    const s = String(v == null ? '' : v).trim();
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
    if (!m) { const d = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); if (d) m = [d[0], d[3], d[2], d[1]]; }
    if (!m) return '';
    const y = +m[1], mo = +m[2], d = +m[3];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || y < 1990 || y > 2100) return '';
    return dt.toISOString().slice(0, 10);
  }
  function cleanDateTime(v) {
    const s = String(v == null ? '' : v).trim();
    const m = /^(\d{4}-\d{1,2}-\d{1,2})(?:[T ](\d{1,2}):(\d{2}))?/.exec(s);
    if (!m) return '';
    const d = cleanDate(m[1]);
    if (!d) return '';
    if (m[2] == null) return d;
    const hh = +m[2], mm = +m[3];
    if (hh > 23 || mm > 59) return d;
    return d + 'T' + String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
  }
  function cleanTime(v) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v == null ? '' : v).trim());
    if (!m || +m[1] > 23 || +m[2] > 59) return '';
    return String(+m[1]).padStart(2, '0') + ':' + m[2];
  }
  const ID_RE = /^[a-z][a-z0-9_-]{0,39}$/i;
  const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

  function note(issues, msg) { if (issues && issues.length < V.LIMITS.issues) issues.push(msg); }

  /* ---------------------------------------------------------------- esquemas de props */
  // Una prop se describe con una cadena corta o un objeto:
  //   'text' 'text:80' 'long:8000' 'md:2000' 'num' 'num:0:100' 'int:1:4' 'bool' 'enum:a|b|c' 'icon' 'illus' 'color' 'tone'
  //   'url' 'route' 'date' 'datetime' 'time' 'id' 'key' 'cell' 'blocks'
  //   { arr: <esquema>, max, min }  { obj: { k: <esquema> }, req: ['k'] }  { map: <esquema>, max } (claves libres)  'tree'

  function parseSpec(spec) {
    if (typeof spec !== 'string') return spec;
    const i = spec.indexOf(':');
    if (i < 0) return { kind: spec };
    const kind = spec.slice(0, i), rest = spec.slice(i + 1);
    if (kind === 'enum') return { kind, a: rest };
    const [a, b] = rest.split(':');
    return { kind, a, b };
  }

  /**
   * Limpia un valor según su esquema. Devuelve undefined si no vale (y lo apunta). st: { issues, ctx, nodes, depth }.
   */
  function cleanValue(spec, v, st, where) {
    if (v === undefined || v === null) return undefined;
    if (typeof spec === 'object' && spec) {
      if (spec.arr) {
        if (!Array.isArray(v)) { note(st.issues, where + ': se esperaba una lista'); return undefined; }
        const max = spec.max || V.LIMITS.items;
        if (v.length > max) note(st.issues, where + ': demasiados elementos (' + v.length + '; máximo ' + max + ')');
        const out = [];
        for (let i = 0; i < Math.min(v.length, max); i++) {
          const x = cleanValue(spec.arr, v[i], st, where + '[' + i + ']');
          if (x !== undefined && x !== '') out.push(x);
        }
        if (spec.min && out.length < spec.min) { note(st.issues, where + ': hacen falta al menos ' + spec.min); return undefined; }
        return out;
      }
      if (spec.obj) {
        if (typeof v !== 'object' || Array.isArray(v)) { note(st.issues, where + ': se esperaba un objeto'); return undefined; }
        const out = {};
        for (const k of Object.keys(v)) {
          if (!Object.prototype.hasOwnProperty.call(spec.obj, k)) { note(st.issues, where + ': campo desconocido «' + clip(String(k), 30) + '»'); continue; }
          const x = cleanValue(spec.obj[k], v[k], st, where + '.' + k);
          if (x !== undefined && x !== '') out[k] = x;
        }
        for (const r of spec.req || []) if (out[r] === undefined) { note(st.issues, where + ': falta «' + r + '»'); return undefined; }
        return out;
      }
      if (spec.map) {
        if (typeof v !== 'object' || Array.isArray(v)) { note(st.issues, where + ': se esperaba un objeto'); return undefined; }
        const out = {};
        let n = 0;
        for (const k of Object.keys(v)) {
          if (!KEY_RE.test(k)) { note(st.issues, where + ': clave no válida «' + clip(String(k), 30) + '»'); continue; }
          if (++n > (spec.max || V.LIMITS.cols)) break;
          const x = cleanValue(spec.map, v[k], st, where + '.' + k);
          if (x !== undefined) out[k] = x;
        }
        return out;
      }
    }
    const p = parseSpec(spec);
    switch (p.kind) {
      case 'text': { const s = cleanText(v, p.a ? +p.a : V.LIMITS.text, st.issues, where); return s || undefined; }
      case 'long': { const s = cleanLong(v, p.a ? +p.a : V.LIMITS.long, st.issues, where, true); return s || undefined; }
      case 'md': { const s = cleanMd(v, p.a ? +p.a : V.LIMITS.md, st.issues, where, st.ctx); return s || undefined; }
      case 'num': case 'int': {
        let n = num(v);
        if (n == null) { note(st.issues, where + ': no es un número'); return undefined; }
        if (p.kind === 'int') n = Math.round(n);
        if (p.a !== undefined && p.a !== '' && n < +p.a) n = +p.a;
        if (p.b !== undefined && p.b !== '' && n > +p.b) n = +p.b;
        if (Math.abs(n) > 1e15) { note(st.issues, where + ': número fuera de rango'); return undefined; }
        return n;
      }
      case 'bool': return v === true || v === 1 || /^(true|si|sí|1)$/i.test(String(v));
      case 'enum': {
        const opts = p.a.split('|');
        const s = String(v).trim();
        if (opts.includes(s)) return s;
        note(st.issues, where + ': valor no permitido «' + clip(s, 30) + '»');
        return undefined;
      }
      case 'icon': {
        const s = String(v).trim();
        if (V.ICONS && Object.prototype.hasOwnProperty.call(V.ICONS, s)) return s;
        note(st.issues, where + ': icono desconocido «' + clip(s, 30) + '»');
        return undefined;
      }
      case 'illus': {
        const s = String(v).trim();
        if (V.ILLUSTRATIONS && Object.prototype.hasOwnProperty.call(V.ILLUSTRATIONS, s)) return s;
        note(st.issues, where + ': dibujo desconocido «' + clip(s, 30) + '»');
        return undefined;
      }
      case 'color': {
        const s = String(v).trim();
        if (V.COLORS.includes(s)) return s;
        note(st.issues, where + ': color fuera de la paleta «' + clip(s, 30) + '»');
        return undefined;
      }
      case 'tone': {
        const s = String(v).trim();
        const alias = { error: 'danger', bad: 'danger', critical: 'danger', success: 'ok', good: 'ok', warning: 'warn' };
        const t = V.TONES.includes(s) ? s : alias[s];
        if (t) return t;
        note(st.issues, where + ': tono no permitido «' + clip(s, 30) + '»');
        return undefined;
      }
      case 'url': { const s = cleanUrl(v, st.ctx); if (!s) note(st.issues, where + ': enlace no permitido'); return s || undefined; }
      case 'route': { const s = String(v).trim(); if (/^[a-z][a-z0-9-]{1,30}$/.test(s)) return s; note(st.issues, where + ': ruta no válida'); return undefined; }
      case 'date': { const s = cleanDate(v); if (!s) note(st.issues, where + ': fecha no válida (AAAA-MM-DD)'); return s || undefined; }
      case 'datetime': { const s = cleanDateTime(v); if (!s) note(st.issues, where + ': fecha no válida'); return s || undefined; }
      case 'time': { const s = cleanTime(v); if (!s) note(st.issues, where + ': hora no válida (HH:MM)'); return s || undefined; }
      case 'id': { const s = String(v).trim(); if (ID_RE.test(s) || /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(s)) return s; note(st.issues, where + ': identificador no válido'); return undefined; }
      case 'key': { const s = String(v).trim(); if (KEY_RE.test(s)) return s; note(st.issues, where + ': nombre de campo no válido'); return undefined; }
      case 'cell': {
        if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
        if (typeof v === 'boolean') return v;
        if (typeof v === 'string') return cleanText(v, p.a ? +p.a : 200, st.issues, where);
        note(st.issues, where + ': valor no admitido');
        return undefined;
      }
      case 'blocks': return cleanBlocks(v, st, where);
      case 'tree': return cleanTree(v, st, where, 0);
      default: return undefined;
    }
  }

  const TREE_ITEM = { label: 'text:80', icon: 'icon', meta: 'text:60', tone: 'tone' };
  function cleanTree(v, st, where, depth) {
    if (!Array.isArray(v)) return undefined;
    if (depth > 4) { note(st.issues, where + ': árbol demasiado profundo'); return undefined; }
    const out = [];
    for (let i = 0; i < Math.min(v.length, 30); i++) {
      const x = v[i];
      if (!x || typeof x !== 'object') continue;
      const o = {};
      for (const k of Object.keys(TREE_ITEM)) { const c = cleanValue(TREE_ITEM[k], x[k], st, where + '[' + i + '].' + k); if (c !== undefined) o[k] = c; }
      if (!o.label) continue;
      if (Array.isArray(x.children) && x.children.length) { const ch = cleanTree(x.children, st, where + '[' + i + '].children', depth + 1); if (ch && ch.length) o.children = ch; }
      out.push(o);
    }
    return out;
  }

  /* ---------------------------------------------------------------- catálogo (lo rellena catalog.js) */

  const COMPONENTS = {};
  V.COMPONENTS = COMPONENTS;
  V.FAMILIES = { layout: 'Composición', text: 'Texto', data: 'Datos', chart: 'Gráficos', diagram: 'Diagramas', input: 'Interacción', media: 'Iconos y dibujos' };
  // Props que admite cualquier pieza: el estado (para enseñar vacío, cargando o error) y un texto para el lector de pantalla.
  const COMMON = { state: 'enum:ready|loading|empty|error', stateText: 'text:160', ariaLabel: 'text:120' };

  /** Registra una pieza: { family, title, desc, props, req, examples, bind, container }. */
  V.defineComponent = function (type, def) {
    if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)?$/.test(type)) throw new Error('tipo no válido: ' + type);
    if (!V.FAMILIES[def.family]) throw new Error('familia no válida: ' + def.family);
    COMPONENTS[type] = Object.assign({ type, req: [], examples: [], props: {} }, def);
  };

  /* ---------------------------------------------------------------- acciones (las registra actions.js) */

  const ACTIONS = {};
  V.ACTIONS = ACTIONS;
  /**
   * registerAction(id, def): la ÚNICA forma de que la IA pueda pedir algo. def:
   *   label, desc            para la persona y para la IA (una línea)
   *   args, req              esquema de argumentos (como las props)
   *   writes                 true si cambia algo: SIEMPRE se enseña una confirmación visual antes (la voz nunca confirma)
   *   confirm                texto de la confirmación (obligatorio si writes); admite {arg} (una lista se cuenta)
   *   selfConfirm            la acción abre la confirmación de su propia pantalla (con lo exacto y, si la hay, su código
   *                          del servidor) en vez de la genérica: p. ej. pendientes.do abre la de «Te esperan»
   *   permission             'all' (cualquiera con sesión) | 'admin'
   *   run                    'api' con endpoint { method, path: 'watch/items/{id}/accept', body: { campo: 'arg' | { arg, as: 'ms' } } }
   *                          o 'client' con client: 'navigate' | 'item' | 'link' | 'filter' | 'chat' | 'copy' | 'csv' | 'save' | 'pin' …
   * Las acciones que escriben llaman SIEMPRE a un endpoint que ya existe: aquí no se reimplementa nada.
   */
  V.registerAction = function (id, def) {
    if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/.test(id)) throw new Error('id de acción no válido: ' + id);
    const d = Object.assign({ args: {}, req: [], writes: false, permission: 'all' }, def);
    if (d.writes && !d.confirm) throw new Error('la acción ' + id + ' escribe y no tiene texto de confirmación');
    if (!['all', 'admin'].includes(d.permission)) throw new Error('permiso no válido en ' + id);
    if (d.run === 'api') {
      if (!d.endpoint || !/^(GET|POST|PUT|PATCH|DELETE)$/.test(d.endpoint.method) || !/^[a-z][a-z0-9/{}_-]+$/.test(d.endpoint.path)) throw new Error('endpoint no válido en ' + id);
    } else if (d.run !== 'client') throw new Error('la acción ' + id + ' debe ser api o client');
    ACTIONS[id] = Object.freeze(Object.assign({ id }, d));
    return ACTIONS[id];
  };

  /** Las acciones que puede usar alguien (admin o no). */
  V.actionAllowed = function (def, ctx) { return !!def && (def.permission === 'all' || (def.permission === 'admin' && !!(ctx && ctx.isAdmin))); };

  function cleanActions(list, st, where) {
    if (!Array.isArray(list)) { if (list != null) note(st.issues, where + ': acciones no es una lista'); return undefined; }
    const out = [];
    const actions = (st.ctx && st.ctx.actions) || ACTIONS;
    for (let i = 0; i < Math.min(list.length, V.LIMITS.actions); i++) {
      const a = list[i];
      const w = where + '.actions[' + i + ']';
      if (!a || typeof a !== 'object') continue;
      const def = actions[a.id];
      if (!def) { note(st.issues, w + ': acción desconocida «' + clip(String(a.id), 40) + '» (se ha quitado)'); continue; }
      if (!V.actionAllowed(def, st.ctx)) { note(st.issues, w + ': «' + a.id + '» no está permitida para esta persona'); continue; }
      const args = {};
      const raw = a.args && typeof a.args === 'object' && !Array.isArray(a.args) ? a.args : {};
      let bad = false;
      for (const k of Object.keys(raw)) {
        if (!Object.prototype.hasOwnProperty.call(def.args, k)) { note(st.issues, w + ': argumento desconocido «' + clip(k, 30) + '»'); continue; }
        const v = raw[k];
        // Referencias: el valor de un campo del formulario o una columna de la fila de una tabla.
        if (v && typeof v === 'object' && !Array.isArray(v) && (v.$field || v.$row)) {
          const ref = v.$field ? { $field: String(v.$field) } : { $row: String(v.$row) };
          if (!KEY_RE.test(ref.$field || ref.$row)) { note(st.issues, w + ': referencia no válida'); continue; }
          args[k] = ref; continue;
        }
        const c = cleanValue(def.args[k], v, st, w + '.' + k);
        if (c !== undefined && c !== '') args[k] = c;
      }
      for (const r of def.req) if (args[r] === undefined) { note(st.issues, w + ': falta el argumento «' + r + '»'); bad = true; }
      if (bad) continue;
      const o = { id: def.id, args };
      const label = cleanText(a.label, 48, st.issues, w + '.label');
      if (label) o.label = label;
      if (a.icon != null) { const ic = cleanValue('icon', a.icon, st, w + '.icon'); if (ic) o.icon = ic; }
      if (a.variant != null) { const vr = cleanValue('enum:primary|secondary|ghost|danger', a.variant, st, w + '.variant'); if (vr) o.variant = vr; }
      out.push(o);
    }
    if (list.length > V.LIMITS.actions) note(st.issues, where + ': demasiadas acciones');
    return out.length ? out : undefined;
  }

  /**
   * Vuelve a comprobar los argumentos de una acción justo antes de lanzarla (ya resueltas las referencias a campos y
   * filas, que pueden traer cualquier cosa que haya escrito la persona). { ok, args, issues }.
   */
  V.checkArgs = function (def, raw, ctx) {
    const issues = [];
    const st = { issues, ctx: ctx || {}, nodes: 0, depth: 0 };
    const args = {};
    for (const k of Object.keys(raw || {})) {
      if (!Object.prototype.hasOwnProperty.call(def.args, k)) continue;
      const c = cleanValue(def.args[k], raw[k], st, k);
      if (c !== undefined && c !== '') args[k] = c;
    }
    for (const r of def.req) if (args[r] === undefined) issues.push('falta «' + r + '»');
    return { ok: !def.req.some((r) => args[r] === undefined), args, issues };
  };
  /** Limpia un valor suelto con un esquema de prop (lo usan los proveedores de datos). */
  V.cleanProp = function (spec, v, ctx) { const st = { issues: [], ctx: ctx || {}, nodes: 0, depth: 0 }; return cleanValue(spec, v, st, 'valor'); };

  /* ---------------------------------------------------------------- proveedores de datos (los registra el servidor) */

  function cleanData(d, st, where) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return undefined;
    const providers = st.ctx && st.ctx.providers;
    const id = String(d.provider || '');
    if (!providers) { note(st.issues, where + '.data: no hay proveedores de datos aquí'); return undefined; }
    const p = providers[id];
    if (!p) { note(st.issues, where + '.data: proveedor desconocido «' + clip(id, 40) + '»'); return undefined; }
    if (p.permission === 'admin' && !(st.ctx && st.ctx.isAdmin)) { note(st.issues, where + '.data: «' + id + '» es solo para administradores'); return undefined; }
    const params = {};
    const raw = d.params && typeof d.params === 'object' && !Array.isArray(d.params) ? d.params : {};
    for (const k of Object.keys(raw)) {
      if (!p.params || !Object.prototype.hasOwnProperty.call(p.params, k)) { note(st.issues, where + '.data: parámetro desconocido «' + clip(k, 30) + '»'); continue; }
      const c = cleanValue(p.params[k], raw[k], st, where + '.data.' + k);
      if (c !== undefined && c !== '') params[k] = c;
    }
    return { provider: id, params };
  }

  /* ---------------------------------------------------------------- bloques */

  function cleanBlock(b, st, where) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) { note(st.issues, where + ': no es un bloque'); return null; }
    const def = COMPONENTS[b.type];
    if (!def) { note(st.issues, where + ': tipo desconocido «' + clip(String(b.type), 40) + '» (se ha quitado)'); return null; }
    if (st.nodes >= V.LIMITS.nodes) { note(st.issues, where + ': demasiados bloques (máximo ' + V.LIMITS.nodes + ')'); return null; }
    st.nodes++;
    where = where + '(' + b.type + ')';
    const out = { type: b.type };
    if (b.id != null) { const id = String(b.id); if (ID_RE.test(id)) out.id = id; else note(st.issues, where + ': id no válido'); }
    for (const k of Object.keys(b)) if (!['type', 'id', 'props', 'data', 'actions'].includes(k)) note(st.issues, where + ': campo desconocido «' + clip(k, 30) + '»');
    const props = {};
    const raw = b.props && typeof b.props === 'object' && !Array.isArray(b.props) ? b.props : {};
    const container = def.container;
    if (container) st.depth++;
    if (container && st.depth > V.LIMITS.depth) { note(st.issues, where + ': demasiado anidado (máximo ' + V.LIMITS.depth + ' niveles)'); st.depth--; return null; }
    for (const k of Object.keys(raw)) {
      const spec = Object.prototype.hasOwnProperty.call(def.props, k) ? def.props[k] : COMMON[k];
      if (!spec) { note(st.issues, where + ': prop desconocida «' + clip(k, 30) + '» (se ha quitado)'); continue; }
      const c = cleanValue(spec, raw[k], st, where + '.' + k);
      if (c !== undefined && c !== '') props[k] = c;
    }
    if (container) st.depth--;
    if (b.data !== undefined) { const d = cleanData(b.data, st, where); if (d) out.data = d; }
    for (const r of def.req) {
      if (props[r] === undefined && !out.data && !(def.reqOneOf && def.reqOneOf.some((x) => props[x] !== undefined))) {
        if (props.state && props.state !== 'ready') continue; // una demostración de vacío o de error puede venir sin datos
        note(st.issues, where + ': falta «' + r + '» (se ha quitado el bloque)');
        return null;
      }
    }
    if (def.check) { const msg = def.check(props, out); if (msg) { note(st.issues, where + ': ' + msg); if (/^quitar/.test(msg)) return null; } }
    out.props = props;
    if (b.actions !== undefined) { const a = cleanActions(b.actions, st, where); if (a) out.actions = a; }
    return out;
  }
  function cleanBlocks(list, st, where) {
    if (!Array.isArray(list)) { note(st.issues, where + ': se esperaba una lista de bloques'); return undefined; }
    if (list.length > V.LIMITS.children) note(st.issues, where + ': demasiados bloques en un contenedor (máximo ' + V.LIMITS.children + ')');
    const out = [];
    for (let i = 0; i < Math.min(list.length, V.LIMITS.children); i++) { const b = cleanBlock(list[i], st, where + '[' + i + ']'); if (b) out.push(b); }
    return out;
  }

  function sizeOf(raw) {
    if (typeof raw === 'string') return raw.length;
    try { return JSON.stringify(raw == null ? null : raw).length; } catch (e) { return Infinity; }
  }

  /**
   * Valida y normaliza una vista. ctx: { hosts, isAdmin, providers: { id: { params, permission } }, actions }.
   * Nunca lanza. { ok, spec, issues } — spec es null si no queda nada que enseñar.
   */
  V.validateVista = function (raw, ctx) {
    const issues = [];
    try {
      const size = sizeOf(raw);
      if (size > V.LIMITS.json) return { ok: false, spec: null, issues: ['demasiado grande (' + size + ' caracteres; máximo ' + V.LIMITS.json + ')'] };
      let o = raw;
      if (typeof o === 'string') { try { o = JSON.parse(o); } catch (e) { return { ok: false, spec: null, issues: ['no es un JSON válido'] }; } }
      if (Array.isArray(o)) o = { blocks: o };
      if (!o || typeof o !== 'object') return { ok: false, spec: null, issues: ['no es una vista'] };
      const st = { issues, ctx: ctx || {}, nodes: 0, depth: 0 };
      for (const k of Object.keys(o)) if (!['v', 'title', 'intent', 'layout', 'blocks'].includes(k)) note(issues, 'campo desconocido en la vista «' + clip(k, 30) + '»');
      if (o.v != null && Number(o.v) !== V.VERSION) note(issues, 'versión ' + clip(String(o.v), 8) + ' no reconocida: se lee como la ' + V.VERSION);
      const spec = { v: V.VERSION };
      const title = cleanText(o.title, V.LIMITS.title, issues, 'title');
      if (title) spec.title = title;
      const intent = cleanText(o.intent, 160, issues, 'intent');
      if (intent) spec.intent = intent;
      spec.layout = V.LAYOUTS.includes(o.layout) ? o.layout : 'page';
      if (o.layout != null && !V.LAYOUTS.includes(o.layout)) note(issues, 'layout no válido');
      spec.blocks = Array.isArray(o.blocks) ? cleanBlocks(o.blocks.slice(0, V.LIMITS.nodes), st, 'blocks') || [] : [];
      if (!Array.isArray(o.blocks)) note(issues, 'falta «blocks»');
      if (!spec.blocks.length) { note(issues, 'la vista no tiene bloques válidos'); return { ok: false, spec: null, issues }; }
      return { ok: issues.length === 0, spec, issues };
    } catch (e) {
      return { ok: false, spec: null, issues: issues.concat(['no se ha podido validar: ' + clip(String(e && e.message), 120)]) };
    }
  };

  /** Recorre todos los bloques de una vista (también los de dentro de contenedores). */
  V.walk = function (blocks, fn, depth) {
    depth = depth || 0;
    for (const b of blocks || []) {
      fn(b, depth);
      const p = b.props || {};
      if (Array.isArray(p.children)) V.walk(p.children, fn, depth + 1);
      for (const k of ['tabs', 'items', 'steps']) if (Array.isArray(p[k])) for (const it of p[k]) if (it && Array.isArray(it.children)) V.walk(it.children, fn, depth + 1);
    }
  };

  /* ---------------------------------------------------------------- texto y Markdown de una vista (copiar, artefactos) */

  const cellText = (v) => (v == null ? '' : typeof v === 'boolean' ? (v ? 'Sí' : 'No') : String(v)).replace(/\|/g, '\\|');
  function mdTable(head, rows) {
    if (!head.length) return '';
    return ['| ' + head.map(cellText).join(' | ') + ' |', '| ' + head.map(() => '---').join(' | ') + ' |', ...rows.map((r) => '| ' + r.map(cellText).join(' | ') + ' |')].join('\n');
  }
  const fmtNum = (n) => (typeof n === 'number' ? n.toLocaleString('es-ES') : String(n == null ? '' : n));

  function blockMd(b, depth) {
    const p = b.props || {};
    const h = (n) => '#'.repeat(Math.min(6, n + depth)) + ' ';
    const out = [];
    switch (b.type) {
      case 'heading': out.push(h(p.level || 2) + (p.text || '')); if (p.sub) out.push(p.sub); break;
      case 'paragraph': out.push(p.text || ''); break;
      case 'callout': out.push('> **' + (p.title || ({ info: 'Nota', ok: 'Bien', warn: 'Atención', danger: 'Importante' }[p.tone] || 'Nota')) + '**' + (p.text ? '\n> ' + String(p.text).replace(/\n/g, '\n> ') : '')); break;
      case 'quote': out.push('> ' + String(p.text || '').replace(/\n/g, '\n> ') + (p.cite ? '\n> — ' + p.cite : '')); break;
      case 'why': out.push('**' + (p.title || '¿Por qué?') + '**', p.text || '', ...(p.points || []).map((x) => '- ' + x)); break;
      case 'kv': out.push(...(p.items || []).map((i) => '- **' + i.label + ':** ' + fmtNum(i.value))); break;
      case 'deflist': out.push(...(p.items || []).map((i) => '**' + i.term + '**\n: ' + (i.def || ''))); break;
      case 'code': out.push('```' + (p.lang && p.lang !== 'text' ? p.lang : ''), p.code || '', '```'); break;
      case 'steps': out.push(...(p.items || []).map((i, n) => (n + 1) + '. ' + (i.title || '') + (i.status === 'done' ? ' (hecho)' : '') + (i.text ? ' — ' + i.text : ''))); break;
      case 'checklist': out.push(...(p.items || []).map((i) => '- [' + (i.done ? 'x' : ' ') + '] ' + i.text)); break;
      case 'kpi': out.push('- **' + (p.label || '') + ':** ' + fmtNum(p.value) + (p.unit ? ' ' + p.unit : '') + (p.delta != null ? ' (' + (p.delta > 0 ? '+' : '') + fmtNum(p.delta) + (p.deltaLabel ? ' ' + p.deltaLabel : '') + ')' : '')); break;
      case 'stats': out.push(...(p.items || []).map((i) => '- **' + i.label + ':** ' + fmtNum(i.value) + (i.unit ? ' ' + i.unit : ''))); break;
      case 'progress': case 'meter': out.push('- **' + (p.label || '') + ':** ' + fmtNum(p.value) + ' / ' + fmtNum(p.max == null ? 100 : p.max) + (p.unit ? ' ' + p.unit : '')); break;
      case 'table': {
        const cols = p.columns || Object.keys((p.rows || [])[0] || {}).map((k) => ({ key: k, label: k }));
        out.push(mdTable(cols.map((c) => c.label || c.key), (p.rows || []).map((r) => cols.map((c) => r[c.key]))));
        break;
      }
      case 'compare': out.push(mdTable(['', ...(p.columns || [])], (p.rows || []).map((r) => [r.label, ...(r.values || [])]))); break;
      case 'list': out.push(...(p.items || []).map((i) => '- **' + i.title + '**' + (i.sub ? ' — ' + i.sub : '') + (i.meta ? ' (' + i.meta + ')' : ''))); break;
      case 'compactlist': out.push(...(p.items || []).map((i) => '- ' + i.text + (i.meta ? ' (' + i.meta + ')' : ''))); break;
      case 'timeline': out.push(...(p.items || []).map((i) => '- **' + (i.date || '') + '** ' + (i.title || '') + (i.text ? ' — ' + i.text : ''))); break;
      case 'agenda': out.push(...(p.events || []).map((e) => '- ' + e.start + ' ' + e.title)); break;
      case 'kanban': for (const c of p.columns || []) { out.push('**' + c.title + '**'); out.push(...(c.cards || []).map((k) => '- ' + k.title)); } break;
      case 'tags': out.push((p.items || []).map((t) => '`' + t.text + '`').join(' ')); break;
      case 'status': out.push('**' + (p.label || '') + '**'); break;
      case 'diff': out.push('**Antes**', p.before || '', '', '**Después**', p.after || ''); break;
      case 'empty': out.push('_' + (p.title || 'Sin datos') + '_'); break;
      case 'person': out.push('**' + p.name + '**' + (p.role ? ' — ' + p.role : '')); break;
      case 'ticket': out.push('**' + (p.ref ? '#' + p.ref + ' ' : '') + p.title + '**' + (p.status ? ' · ' + p.status : '') + (p.client ? ' · ' + p.client : '')); break;
      case 'project': case 'horizon': case 'client': out.push('**' + (p.name || p.title) + '**' + (p.client ? ' · ' + p.client : '') + (p.progress != null ? ' · ' + p.progress + ' %' : '')); break;
      default:
        if (b.type.startsWith('chart.')) {
          if (p.title) out.push('**' + p.title + '**');
          if (p.items) out.push(mdTable(['', p.unit || 'Valor'], p.items.map((i) => [i.label, i.value])));
          else if (p.categories && p.series) out.push(mdTable(['', ...p.series.map((s) => s.name)], p.categories.map((c, i) => [c, ...p.series.map((s) => (s.values || [])[i])])));
        } else if (b.type.startsWith('diagram.')) {
          if (p.title) out.push('**' + p.title + '**');
          if (p.nodes) out.push(...p.nodes.map((n) => '- ' + n.label));
        }
    }
    if (p.title && ['section'].includes(b.type)) out.unshift(h(2) + p.title);
    const kids = [];
    if (Array.isArray(p.children)) kids.push(...p.children.map((c) => blockMd(c, depth + (b.type === 'section' ? 1 : 0))));
    for (const k of ['tabs', 'items', 'steps']) if (Array.isArray(p[k]) && ['tabs', 'accordion', 'columns', 'stepper'].includes(b.type)) for (const it of p[k]) { if (it.label || it.title) kids.push(h(3) + (it.label || it.title)); if (Array.isArray(it.children)) kids.push(...it.children.map((c) => blockMd(c, depth + 1))); }
    return [...out, ...kids].filter((x) => x !== '').join('\n\n');
  }

  /** La vista en Markdown (para copiar o guardar como texto). Solo lo que se lee: los gráficos van como tablas. */
  V.toMarkdown = function (spec) {
    if (!spec) return '';
    const parts = [];
    if (spec.title) parts.push('# ' + spec.title);
    for (const b of spec.blocks || []) { const s = blockMd(b, 0); if (s) parts.push(s); }
    return parts.join('\n\n') + '\n';
  };
  V.toText = function (spec) {
    return V.toMarkdown(spec).replace(/^#{1,6}\s+/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/^> /gm, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  };

  /* ---------------------------------------------------------------- manifiesto para la IA */

  const propLine = (def) => Object.keys(def.props).map((k) => k + (def.req.includes(k) ? '*' : '')).join(', ');
  /** Lo que se enseña a la IA: piezas, acciones y proveedores, una línea por cosa. */
  V.manifest = function (ctx) {
    ctx = ctx || {};
    const components = Object.values(COMPONENTS).map((d) => ({ type: d.type, family: d.family, desc: d.desc, props: Object.keys(d.props), req: d.req }));
    const actions = Object.values(ctx.actions || ACTIONS).filter((a) => V.actionAllowed(a, ctx)).map((a) => ({ id: a.id, desc: a.desc, args: Object.keys(a.args), req: a.req, writes: !!a.writes }));
    const providers = Object.entries(ctx.providers || {}).filter(([, p]) => p.permission !== 'admin' || ctx.isAdmin).map(([id, p]) => ({ id, desc: p.desc || '', params: Object.keys(p.params || {}), fields: p.fields || [] }));
    return { v: V.VERSION, components, actions, providers, colors: V.COLORS, tones: V.TONES, icons: Object.keys(V.ICONS || {}), illustrations: Object.keys(V.ILLUSTRATIONS || {}), limits: V.LIMITS };
  };
  /** El manifiesto en líneas cortas (lo que cabe en un prompt). families limita las familias. */
  V.manifestLines = function (ctx, families) {
    const m = V.manifest(ctx);
    const lines = ['Piezas (tipo(props; * = obligatoria): para qué):'];
    for (const d of Object.values(COMPONENTS)) if (!families || families.includes(d.family)) lines.push('- ' + d.type + '(' + propLine(d) + '): ' + d.desc);
    lines.push('Acciones (id(args): para qué; [escribe] = la persona confirma en pantalla):');
    for (const a of m.actions) lines.push('- ' + a.id + '(' + a.args.map((k) => k + (a.req.includes(k) ? '*' : '')).join(', ') + '): ' + (a.desc || '') + (a.writes ? ' [escribe]' : ''));
    if (m.providers.length) {
      lines.push('Datos (data: {provider, params}; el bloque recibe las filas):');
      for (const p of m.providers) lines.push('- ' + p.id + '(' + p.params.join(', ') + ')' + (p.fields.length ? ' → ' + p.fields.join(', ') : '') + ': ' + p.desc);
    }
    lines.push('Colores: ' + V.COLORS.join(', ') + '. Tonos: ' + V.TONES.join(', ') + '.');
    return lines;
  };

  V.util = { cleanText, cleanLong, cleanMd, cleanUrl, cleanDate, cleanDateTime, cleanTime, num, allowedHosts, HTMLISH, ROUTE };
})(typeof TeamitVista !== 'undefined' ? TeamitVista : (window.TeamitVista = window.TeamitVista || {}));
