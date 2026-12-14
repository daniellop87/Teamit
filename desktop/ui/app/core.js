// Núcleo de la aplicación de escritorio. Todo lo que comparten las pantallas vive en window.TM:
//
//   TM.api(path, { method, body })        habla con Teamit por el comando «api» (código local, sin segunda sesión).
//                                         path: '/api/tickets' o 'tickets'. Devuelve los datos; si falla lanza Error con .status.
//   TM.h(tag, props, ...hijos)            crea elementos. props: class, style (texto u objeto), html, text, on<evento>,
//                                         dataset, y cualquier atributo. Los hijos pueden ser nodos, texto, arrays o null.
//   TM.view(nombre, { title, icon, group, admin, wide, full, order, nav, render(root, param, ctx) })
//                                         registra una pantalla. render puede devolver una función de limpieza.
//                                         ctx.poll(fn, ms) repite fn mientras la pantalla esté abierta;
//                                         ctx.onChange(fn) se llama cuando algo cambia en Teamit (aviso en vivo).
//   TM.go(nombre, param)                  navega (#/nombre/param). TM.refresh() vuelve a dibujar la pantalla actual.
//   TM.state                              { me, project, projects, agents } y TM.agent(id), TM.projectName(id).
//   TM.on(evento, fn) / TM.emit(evento)   'project' (cambia el proyecto), 'change' (algo cambió en Teamit), 'base'.
//   TM.ui.*                               piezas: btn, badge, empty, loading, card, section, tabs, chips, field, input,
//                                         textarea, select, toggle, table, avatar, stat, kv, notice, menu, bar.
//   TM.drawer({ title, sub, actions, render(body, ctx) }) panel lateral; TM.closeDrawer().
//   TM.modal({ title, sub, wide, body, actions: [{ label, primary, danger, run }] }) → Promise con lo que devuelva run.
//   TM.confirm(texto, { ok, danger }) → Promise<bool>; TM.ask(etiqueta, { value, multiline, placeholder, ok }) → Promise<string|null>.
//   TM.form({ title, fields: [{ name, label, type: text|textarea|select|number|checkbox|json|password, options, value, hint, required }], ok })
//                                         → Promise<objeto|null> con los valores.
//   TM.toast(texto, { kind: ok|bad, undo: true, action: { label, run } })   aviso abajo; undo ofrece deshacer lo último.
//   TM.done(texto, entidad)               toast de éxito con «Deshacer» si Teamit lo permite para esa entidad.
//   TM.md(texto) → html                   markdown seguro (párrafos, listas, tablas, código, negrita, enlaces).
//   TM.esc, TM.ago(ms), TM.date(ms), TM.datetime(ms), TM.money(n, cur), TM.STATUS, TM.PRIO, TM.DEPT, TM.ORIGINS.
//   TM.icon(nombre, tamaño)               iconos de línea (ver ICONS).
(function () {
  // Las pantallas montan hijos opcionales con «cond ? nodo : null»: append y replaceChildren escribirían «null» como texto.
  for (const P of [Element.prototype, DocumentFragment.prototype]) {
    for (const k of ['append', 'prepend', 'replaceChildren']) {
      const orig = P[k];
      P[k] = function (...kids) { return orig.apply(this, kids.filter((x) => x != null && x !== false)); };
    }
  }
  // En el navegador no hay programa detrás: web.js hace de puente con la misma forma (fetch con la cookie de sesión).
  const WEB = !window.__TAURI__ && window.TeamitWeb ? window.TeamitWeb : null;
  const T = (window.__TAURI__ && window.__TAURI__.core) || WEB;
  const EV = (window.__TAURI__ && window.__TAURI__.event) || (WEB && WEB.event);
  const inv = (c, a) => (T ? T.invoke(c, a) : Promise.resolve(null));

  /* ---------- API ---------- */
  async function api(path, { method = 'GET', body } = {}) {
    const p = path.startsWith('/api/') ? path : '/api/' + path.replace(/^\//, '');
    const r = T ? await T.invoke('api', { method, path: p, body: body === undefined ? null : body }) : { status: 0, data: {} };
    const j = r && r.data !== undefined && r.data !== null ? r.data : {};
    if (!r || r.status === 0) { const e = new Error(j.error || 'No hay conexión con Teamit. ¿Está abierto?'); e.status = 0; throw e; }
    if (r.status === 401) { const e = new Error('Teamit todavía no tiene una cuenta en este equipo. Ábrelo una vez desde su icono.'); e.status = 401; throw e; }
    if (r.status >= 400) { const e = new Error(j.error || 'Teamit respondió ' + r.status); e.status = r.status; e.data = j; throw e; }
    return j;
  }

  /* ---------- elementos ---------- */
  function h(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'style') { if (typeof v === 'string') n.style.cssText = v; else Object.assign(n.style, v); }
      else if (k === 'html') n.innerHTML = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'dataset') Object.assign(n.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') n.value = v;
      else if (v === true) n.setAttribute(k, '');
      else n.setAttribute(k, v);
    }
    const add = (c) => { if (c == null || c === false) return; if (Array.isArray(c)) c.forEach(add); else n.append(c instanceof Node ? c : document.createTextNode(String(c))); };
    kids.forEach(add);
    return n;
  }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ---------- formato ---------- */
  const rtf = new Intl.RelativeTimeFormat('es', { numeric: 'auto' });
  function ago(ms) {
    if (!ms) return '';
    const s = (Date.now() - ms) / 1000;
    const a = Math.abs(s);
    if (a < 45) return s >= 0 ? 'ahora' : 'en un momento';
    if (a < 3600) return rtf.format(-Math.round(s / 60), 'minute');
    if (a < 86400) return rtf.format(-Math.round(s / 3600), 'hour');
    if (a < 86400 * 30) return rtf.format(-Math.round(s / 86400), 'day');
    return date(ms);
  }
  const date = (ms) => (ms ? new Date(ms).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) : '');
  const datetime = (ms) => (ms ? new Date(ms).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  const money = (n, cur = 'USD') => (n == null ? '—' : Number(n).toLocaleString('es-ES', { style: 'currency', currency: cur || 'USD', maximumFractionDigits: Number(n) < 10 ? 2 : 0 }));

  function md(text) {
    const out = [];
    const inline = (s) => esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, '$1<i>$2</i>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|#\/[^)\s]+)\)/g, (m, t, u) => '<a data-href="' + u + '">' + t + '</a>');
    const lines = String(text ?? '').replace(/\r/g, '').split('\n');
    let list = null, table = [], para = [];
    const flushPara = () => { if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; } };
    const flushList = () => { if (list) { out.push('<' + list.tag + '>' + list.items.map((i) => '<li>' + inline(i) + '</li>').join('') + '</' + list.tag + '>'); list = null; } };
    const flushTable = () => {
      if (!table.length) return;
      const rows = table.filter((r) => !/^\|?[\s:|-]+\|?$/.test(r)).map((r) => r.replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim())));
      out.push('<table><thead><tr>' + rows[0].map((c) => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>' + rows.slice(1).map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table>');
      table = [];
    };
    const flush = () => { flushPara(); flushList(); flushTable(); };
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i], t = raw.trim();
      if (t.startsWith('```')) {
        flush();
        const code = [];
        for (i++; i < lines.length && !lines[i].trim().startsWith('```'); i++) code.push(lines[i]);
        out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>');
        continue;
      }
      if (/^\|.*\|$/.test(t)) { flushPara(); flushList(); table.push(t); continue; }
      flushTable();
      if (!t) { flushPara(); flushList(); continue; }
      const hm = /^(#{1,4})\s+(.*)$/.exec(t);
      if (hm) { flush(); out.push('<h' + (hm[1].length + 1) + '>' + inline(hm[2]) + '</h' + (hm[1].length + 1) + '>'); continue; }
      const ul = /^[-*•]\s+(.*)$/.exec(t), ol = /^\d+[.)]\s+(.*)$/.exec(t);
      if (ul || ol) { flushPara(); const tag = ul ? 'ul' : 'ol'; if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; } list.items.push((ul || ol)[1]); continue; }
      if (/^>\s?/.test(t)) { flush(); out.push('<blockquote>' + inline(t.replace(/^>\s?/, '')) + '</blockquote>'); continue; }
      flushList(); para.push(t);
    }
    flush();
    return out.join('');
  }

  /* ---------- iconos ---------- */
  const ICONS = {
    home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
    chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
    // Teams: una «T» en su recuadro y una persona al lado (sin el logotipo de Microsoft).
    teams: '<rect x="2.5" y="6.5" width="12" height="12" rx="2.5"/><path d="M5.8 10h5.4M8.5 10v5.6"/><circle cx="18.6" cy="7.4" r="2.1"/><path d="M14.5 12h6a.9.9 0 0 1 .9.9v2.6a3.2 3.2 0 0 1-5 2.6"/>',
    inbox: '<path d="M3 13h5l2 3h4l2-3h5"/><path d="M5 5h14l2 8v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6z"/>',
    board: '<rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="11" rx="1.5"/><rect x="17" y="4" width="4" height="7" rx="1.5"/>',
    check: '<path d="M4 12.5 9 17.5 20 6.5"/>',
    shield: '<path d="M12 3 4 6v6c0 5 3.4 8 8 9 4.6-1 8-4 8-9V6z"/>',
    // Ruta: un poste con su indicador («por aquí»).
    route: '<path d="M12 3v18"/><path d="M6 6h10l3 3-3 3H6z"/>',
    design: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
    audit: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
    vm: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    memory: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="7" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M8 7.2 15.6 7M7.3 8.2l3.6 7.6M16.7 9.2l-3.6 6.6"/>',
    activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
    team: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><circle cx="17.5" cy="9.5" r="2.5"/><path d="M16 14.5a5 5 0 0 1 6 5"/>',
    plug: '<path d="M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0zM12 18v3"/>',
    users: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M15 8l2 2"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', x: '<path d="M6 6l12 12M18 6 6 18"/>', search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/>',
    volume: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>', mute: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
    play: '<path d="M7 4.5v15l12-7.5z"/>', stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>', pause: '<path d="M8.5 5v14M15.5 5v14"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>', sync: '<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/>', undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/>', bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0"/>', repeat: '<path d="M17 3l3 3-3 3M20 6H8a4 4 0 0 0-4 4v1M7 21l-3-3 3-3M4 18h12a4 4 0 0 0 4-4v-1"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
    chev: '<path d="m9 6 6 6-6 6"/>', back: '<path d="m15 6-6 6 6 6"/>', download: '<path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/>', list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>', down: '<path d="m6 9 6 6 6-6"/>', link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>', edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>', copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
    send: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    // Modo conversación: ondas de voz.
    wave: '<path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/>', spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
    flag: '<path d="M5 21V4h11l-1.5 4L16 12H5"/>', lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    out: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>', filter: '<path d="M4 5h16l-6 8v6l-4-2v-4z"/>',
    building: '<rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M9 7h1.5M13.5 7H15M9 11h1.5M13.5 11H15M9 15h1.5M13.5 15H15M10.5 21v-3h3v3"/>',
    person: '<circle cx="12" cy="8" r="3.6"/><path d="M5 20a7 7 0 0 1 14 0"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 7 8.5 6 8.5-6"/>', up: '<path d="m6 15 6-6 6 6"/>',
    // Proyecto: reconocer (corazón), «sigue así» (estrella), ajustar (reguladores), reflexión (bombilla), riesgo, documento.
    heart: '<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.2a4.3 4.3 0 0 1 7.5 2.6C19.5 15.4 12 20 12 20z"/>',
    star: '<path d="m12 3.8 2.5 5.1 5.6.8-4 3.9.9 5.6-5-2.6-5 2.6.9-5.6-4-3.9 5.6-.8z"/>',
    tune: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    bulb: '<path d="M9 18h6M10 21h4M8.5 14.5A6 6 0 1 1 15.5 14.5c-.9.8-1.5 1.6-1.5 2.5h-4c0-.9-.6-1.7-1.5-2.5z"/>',
    alert: '<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2v.3"/>',
    doc: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>',
    ticket: '<path d="M3 8a2 2 0 0 0 2-2h14a2 2 0 0 0 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 0-2 2H5a2 2 0 0 0-2-2v-2a2 2 0 0 0 0-4z"/><path d="M13 6.5v11" stroke-dasharray="2 2"/>',
  };
  const icon = (name, size = 16, sw = 1.8) => h('span', { style: 'display:inline-grid;place-items:center;flex:none', html: '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + sw + '" stroke-linecap="round" stroke-linejoin="round">' + (ICONS[name] || ICONS.spark) + '</svg>' });

  /* ---------- constantes ---------- */
  const STATUS = { backlog: 'Backlog', todo: 'Por hacer', in_progress: 'En curso', review: 'Revisión', done: 'Hecho', blocked: 'Bloqueado' };
  const STATUS_TONE = { backlog: '', todo: 'blue', in_progress: 'ac', review: 'vio', done: 'ok', blocked: 'bad' };
  const PRIO = { low: 'Baja', medium: 'Media', high: 'Alta', urgent: 'Urgente' };
  const PRIO_TONE = { low: '', medium: 'blue', high: 'warn', urgent: 'bad' };
  const DEPT = { direccion: 'Dirección y gestión', infraestructura: 'Infraestructura y sistemas', seguridad_soporte: 'Seguridad y soporte', expertos: 'Expertos en tecnología', auditoria: 'Auditoría' };
  const ORIGINS = { outlook: 'Outlook', teams: 'Teams', calendario: 'Calendario', sharepoint: 'SharePoint', gestion: 'Gestión', cmdb: 'CMDB', bookstack: 'Docs', chat: 'Chat', otro: 'Otro' };

  /* ---------- eventos ---------- */
  const listeners = {};
  const on = (ev, fn) => { (listeners[ev] = listeners[ev] || new Set()).add(fn); return () => listeners[ev].delete(fn); };
  const emit = (ev, data) => { for (const fn of [...(listeners[ev] || [])]) { try { fn(data); } catch (e) { console.error(e); } } };

  /* ---------- estado ---------- */
  const state = { me: null, project: localStorage.getItem('teamit.project') || null, projects: [], agents: [], counts: {} };
  const agent = (id) => state.agents.find((a) => a.id === id) || null;
  const projectName = (id) => (state.projects.find((p) => p.id === id) || {}).name || id || '';
  async function loadBase() {
    const [me, projects, agents] = await Promise.all([api('auth/me').catch(() => null), api('projects'), api('agents')]);
    state.me = me && (me.user || me);
    state.projects = projects; state.agents = agents;
    if (!projects.some((p) => p.id === state.project)) state.project = (projects[0] || {}).id || null;
    emit('base');
  }
  function setProject(id) {
    if (id === state.project) return;
    state.project = id; localStorage.setItem('teamit.project', id);
    emit('project', id); refresh();
  }
  const isAdmin = () => !!(state.me && state.me.role === 'admin');
  const project = () => state.projects.find((p) => p.id === state.project) || null;

  /* ---------- piezas ---------- */
  const ui = {};
  ui.btn = (label, o = {}) => {
    const b = h('button', { class: 'btn ' + [o.primary && 'primary', o.blue && 'blue', o.ghost && 'ghost', o.danger && 'danger', o.small && 'sm', o.large && 'lg'].filter(Boolean).join(' '), title: o.title, type: 'button', disabled: o.disabled },
      o.icon ? icon(o.icon, o.small ? 13 : 15) : null, label);
    if (o.onclick) b.addEventListener('click', async (e) => {
      if (b.classList.contains('busy')) return;
      const r = o.onclick(e);
      if (r && typeof r.then === 'function') {
        b.classList.add('busy');
        try { await r; } catch (err) { toast(err.message, { kind: 'bad' }); } finally { b.classList.remove('busy'); }
      }
    });
    return b;
  };
  ui.iconBtn = (name, o = {}) => { const b = h('button', { class: 'icon-btn', title: o.title, 'aria-label': o.title, type: 'button' }, icon(name, o.size || 16)); if (o.onclick) b.onclick = o.onclick; return b; };
  ui.badge = (text, tone = '', o = {}) => h('span', { class: 'badge ' + tone + (o.dot ? ' dot' : ''), title: o.title }, text);
  ui.status = (s) => ui.badge(STATUS[s] || s, STATUS_TONE[s] || '', { dot: true });
  ui.prio = (p) => ui.badge(PRIO[p] || p, PRIO_TONE[p] || '');
  ui.empty = (title, sub, o = {}) => h('div', { class: 'empty' }, h('div', { class: 'glyph' }, icon(o.icon || 'spark', 20)), h('b', null, title), sub ? h('div', null, sub) : null, o.action || null);
  ui.loading = (text = 'Cargando…') => h('div', { class: 'loading' }, h('span', { class: 'spinner' }), text);
  ui.card = (o = {}) => h('div', { class: 'card' + (o.onclick ? ' hover click' : '') + (o.class ? ' ' + o.class : ''), onclick: o.onclick, style: o.style },
    (o.title || o.right) ? h('div', { class: 'card-h' }, o.icon ? icon(o.icon, 16) : null, h('div', { class: 'grow' }, o.title ? h('h3', null, o.title) : null, o.sub ? h('div', { class: 'muted small' }, o.sub) : null), o.right ? h('div', { class: 'r' }, o.right) : null) : null,
    o.body || null);
  ui.section = (title, right, sub) => h('div', { class: 'section' }, h('div', null, h('h2', null, title), sub ? h('div', { class: 'muted small' }, sub) : null), right ? h('div', { class: 'r' }, right) : null);
  ui.head = (title, sub, tools) => h('div', { class: 'head' }, h('div', null, h('h1', null, title), sub ? h('div', { class: 'sub' }, sub) : null), tools ? h('div', { class: 'tools' }, tools) : null);
  ui.tabs = (items, active, onchange) => {
    const wrap = h('div', { class: 'tabs', role: 'tablist' });
    for (const it of items) {
      const b = h('button', { class: 'tab' + (it.id === active ? ' on' : ''), role: 'tab', type: 'button' }, it.label, it.count != null && it.count !== '' ? h('span', { class: 'n' }, String(it.count)) : null);
      b.onclick = () => { wrap.querySelectorAll('.tab').forEach((x) => x.classList.remove('on')); b.classList.add('on'); onchange(it.id); };
      wrap.append(b);
    }
    return wrap;
  };
  ui.chips = (items, active, onchange, o = {}) => {
    const wrap = h('div', { class: 'seg' });
    const set = new Set(Array.isArray(active) ? active : [active]);
    for (const it of items) {
      const b = h('button', { class: 'chip' + (set.has(it.id) ? ' on' : ''), type: 'button' }, it.label);
      b.onclick = () => {
        if (o.multi) { set.has(it.id) ? set.delete(it.id) : set.add(it.id); b.classList.toggle('on'); onchange([...set]); }
        else { wrap.querySelectorAll('.chip').forEach((x) => x.classList.remove('on')); b.classList.add('on'); onchange(it.id); }
      };
      wrap.append(b);
    }
    return wrap;
  };
  ui.input = (o = {}) => h('input', { class: 'input', type: o.type || 'text', placeholder: o.placeholder, value: o.value ?? '', name: o.name, autocomplete: 'off', spellcheck: 'false', oninput: o.oninput, onkeydown: o.onkeydown, min: o.min, max: o.max, step: o.step });
  ui.textarea = (o = {}) => { const t = h('textarea', { class: 'textarea' + (o.code ? ' code' : ''), placeholder: o.placeholder, name: o.name, rows: o.rows || 4, oninput: o.oninput, spellcheck: o.code ? 'false' : null }); t.value = o.value ?? ''; return t; };
  ui.select = (options, value, o = {}) => {
    const s = h('select', { class: 'select', name: o.name, onchange: o.onchange ? (e) => o.onchange(e.target.value) : null });
    for (const opt of options) { const [v, l] = Array.isArray(opt) ? opt : [opt.value, opt.label]; s.append(h('option', { value: v }, l)); }
    s.value = value ?? '';
    return s;
  };
  ui.toggle = (on, onchange, o = {}) => {
    const b = h('button', { class: 'toggle' + (on ? ' on' : ''), type: 'button', role: 'switch', 'aria-checked': String(!!on), title: o.title, disabled: o.disabled });
    b.onclick = async () => {
      const next = !b.classList.contains('on');
      b.classList.toggle('on', next); b.setAttribute('aria-checked', String(next));
      try { await onchange(next); } catch (e) { b.classList.toggle('on', !next); b.setAttribute('aria-checked', String(!next)); toast(e.message, { kind: 'bad' }); }
    };
    return b;
  };
  ui.field = (label, control, hint) => h('div', { class: 'field' }, label ? h('label', null, label) : null, control, hint ? h('div', { class: 'hint' }, hint) : null);
  ui.table = (cols, rows, o = {}) => h('table', { class: 'table' },
    h('thead', null, h('tr', null, cols.map((c) => h('th', { style: c.width ? 'width:' + c.width : null }, c.label || '')))),
    h('tbody', null, rows.map((r) => h('tr', { class: o.onrow ? 'click' : '', onclick: o.onrow ? () => o.onrow(r) : null }, cols.map((c) => h('td', { class: c.class }, c.render ? c.render(r) : (r[c.key] ?? '—')))))));
  const HUES = [24, 200, 152, 280, 340, 48, 112, 228];
  const hue = (id) => { let x = 0; for (const c of String(id || 'x')) x = (x * 31 + c.charCodeAt(0)) >>> 0; return HUES[x % HUES.length]; };
  const initials = (name) => String(name || '?').split(/\s+/).filter((w) => w && !/^(y|e|de|del|la|las|el|los|en|para|con)$/i.test(w)).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
  ui.avatar = (who, size = '') => {
    const a = typeof who === 'string' ? (agent(who) || { id: who, name: who }) : (who || {});
    const hh = hue(a.id || a.name);
    return h('span', { class: 'avatar ' + size, title: a.name, style: 'background:linear-gradient(135deg,hsl(' + hh + ' 70% 52%),hsl(' + ((hh + 40) % 360) + ' 70% 38%))' }, initials(a.name || a.id));
  };
  ui.stat = (label, value, sub, o = {}) => h('div', { class: 'card stat' + (o.onclick ? ' hover click' : ''), onclick: o.onclick }, h('div', { class: 'l' }, label), h('div', { class: 'v', style: o.color ? 'color:' + o.color : null }, value), sub ? h('div', { class: 's' }, sub) : null);
  ui.kv = (pairs) => h('dl', { class: 'kv' }, pairs.filter(Boolean).map(([k, v]) => [h('dt', null, k), h('dd', null, v ?? '—')]));
  ui.notice = (text, tone = '', o = {}) => h('div', { class: 'notice ' + tone }, o.icon ? icon(o.icon, 16) : null, h('div', { class: 'grow' }, text), o.action || null);
  ui.bar = (ratio, color) => h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.max(0, Math.min(100, ratio * 100)).toFixed(1) + '%' + (color ? ';background:' + color : '') }));
  ui.md = (text) => { const d = h('div', { class: 'md selectable', html: md(text) }); linkify(d); return d; };
  // Lo que hicieron los agentes con su navegador (Actividad y Auditoría): sesiones, y al abrir una, cada paso con su captura.
  const WEB_TOOL = { navegar: 'Abrió', leer_pagina: 'Leyó', captura: 'Capturó', seguir_enlace: 'Siguió un enlace', atras: 'Volvió atrás', iniciar_sesion: 'Inició sesión', actuar: 'Actuó' };
  const WEB_STATUS = { ok: ['Hecho', 'ok'], blocked: ['Bloqueado', 'bad'], error: ['Falló', 'warn'] };
  ui.webTrail = (projectId, o = {}) => {
    const box = h('div', { class: 'col web-trail', style: 'gap:8px' }, ui.loading('Cargando lo que hicieron en la web…'));
    const shot = (url) => {
      const img = h('img', { class: 'web-shot', alt: 'Captura de la página', loading: 'lazy' });
      api(url + '?as=json').then((d) => { img.src = d.data; }).catch(() => { img.replaceWith(h('div', { class: 'muted small' }, 'La captura ya no está disponible.')); });
      return img;
    };
    const openSession = (s) => drawer({
      title: s.kind === 'action' ? 'Acción aprobada en la web' : 'Navegador: ' + (s.ticket_title || 'ejecución'), sub: datetime(s.started_at) + ' · ' + (s.steps === 1 ? '1 paso' : s.steps + ' pasos'), width: 'min(860px, 70vw)',
      render: (body) => {
        body.replaceChildren(ui.loading());
        api('browser/steps?trace=' + encodeURIComponent(s.trace)).then((steps) => {
          body.replaceChildren(h('div', { class: 'col', style: 'gap:12px' },
            s.action_title ? ui.notice(s.action_title, 'blue', { icon: 'check' }) : null,
            ...steps.map((st) => {
              const [lab, tone] = WEB_STATUS[st.status] || [st.status, ''];
              return h('div', { class: 'card web-step' + (st.is_write ? ' write' : '') },
                h('div', { class: 'row', style: 'gap:8px' }, h('b', null, st.seq + '. ' + (WEB_TOOL[st.tool] || st.tool)), st.is_write ? ui.badge('Cambio', 'warn') : null, ui.badge(lab, tone, { dot: true }), h('span', { class: 'grow' }), h('span', { class: 'muted small' }, new Date(st.created_at).toLocaleTimeString('es-ES'))),
                st.title || st.url ? h('div', { class: 'small selectable ellipsis' }, st.title ? h('b', null, st.title + ' ') : null, h('span', { class: 'muted mono' }, st.url)) : null,
                st.detail ? h('div', { class: 'muted small selectable' }, st.detail) : null,
                st.blocked.length ? h('div', { class: 'small', style: 'color:var(--warn)' }, 'Bloqueado al cargar: ' + st.blocked.map((b) => b.host).join(', ')) : null,
                st.screenshot_url ? shot(st.screenshot_url) : null);
            })));
        }).catch((e) => body.replaceChildren(ui.notice(e.message, 'bad')));
      },
    });
    api('browser' + (projectId ? '?project_id=' + encodeURIComponent(projectId) : '')).then((d) => {
      const list = d.sessions.slice(0, o.limit || 20);
      const head = [];
      if (d.project && !d.project.enabled) head.push(ui.notice('El navegador está apagado en este proyecto. Se enciende en Proyecto o en Integraciones.', '', { icon: 'globe' }));
      if (!d.browser_found) head.push(ui.notice('No hay Edge ni Chrome en este equipo: el navegador no puede arrancar.', 'warn', { icon: 'globe' }));
      if (!list.length) { box.replaceChildren(...head, ui.empty('Todavía no han usado el navegador', 'Cuando un agente abra una web, aquí verás cada paso con su captura.', { icon: 'globe' })); return; }
      box.replaceChildren(...head, h('div', { class: 'list' }, list.map((s) => h('div', { class: 'li click', onclick: () => openSession(s) },
        s.kind === 'action' ? h('span', { class: 'act-who' }, icon('check', 12)) : ui.avatar(s.agent_id, 'sm'),
        h('div', { class: 'grow', style: 'min-width:0' },
          h('div', { class: 'ellipsis' }, h('b', null, s.kind === 'action' ? (s.action_title || 'Acción aprobada') : ((agent(s.agent_id) || {}).name || s.agent_id || 'Agente')), s.ticket_title ? ' · ' + s.ticket_title : ''),
          h('div', { class: 'muted small ellipsis' }, [ago(s.last_at), s.steps + (s.steps === 1 ? ' paso' : ' pasos'), s.screenshots ? s.screenshots + ' capturas' : '', s.first_url || ''].filter(Boolean).join(' · '))),
        s.writes ? ui.badge(s.writes + (s.writes === 1 ? ' cambio' : ' cambios'), 'warn') : null,
        s.refused ? ui.badge(s.refused + ' bloqueado' + (s.refused === 1 ? '' : 's'), 'bad') : null,
        icon('chev', 14)))));
    }).catch((e) => box.replaceChildren(ui.notice(e.message, 'bad')));
    return box;
  };
  function linkify(root) {
    root.querySelectorAll('a[data-href]').forEach((a) => {
      a.onclick = (e) => { e.preventDefault(); const u = a.dataset.href; if (u.startsWith('#/')) openHash(u); else inv('open_url', { url: u }); };
    });
  }

  /** Menú contextual junto a un elemento: items = [{ label, icon, run, danger } | '-' | { group }]. */
  ui.menu = (anchor, items) => {
    closeMenus();
    const m = h('div', { class: 'menu' });
    for (const it of items) {
      if (it === '-') { m.append(h('div', { class: 'msep' })); continue; }
      if (it.group) { m.append(h('div', { class: 'mlabel' }, it.group)); continue; }
      m.append(h('div', { class: 'mi' + (it.on ? ' on' : ''), style: it.danger ? 'color:var(--bad)' : null, onclick: () => { closeMenus(); it.run && it.run(); } }, it.icon ? icon(it.icon, 15) : null, h('span', { class: 'grow ellipsis' }, it.label), it.hint ? h('span', { class: 'muted small' }, it.hint) : null));
    }
    document.body.append(m);
    const r = anchor.getBoundingClientRect();
    const mw = m.offsetWidth, mh = m.offsetHeight;
    m.style.left = Math.min(r.left, innerWidth - mw - 8) + 'px';
    m.style.top = (r.bottom + mh + 6 > innerHeight ? Math.max(8, r.top - mh - 6) : r.bottom + 6) + 'px';
    setTimeout(() => document.addEventListener('mousedown', outside), 0);
    function outside(e) { if (!m.contains(e.target)) closeMenus(); }
    m._off = () => document.removeEventListener('mousedown', outside);
    return m;
  };
  function closeMenus() { document.querySelectorAll('.menu').forEach((m) => { m._off && m._off(); m.remove(); }); }

  /* ---------- capas ---------- */
  let drawerEl = null, drawerCleanup = null;
  function drawer(o) {
    closeDrawer(true);
    const body = h('div', { class: 'db' });
    const actions = h('div', { class: 'row' }, o.actions || null, ui.iconBtn('x', { title: 'Cerrar (Esc)', onclick: () => closeDrawer() }));
    drawerEl = h('aside', { class: 'drawer', style: o.width ? 'width:' + o.width : null },
      h('div', { class: 'dh' }, h('div', { class: 't' }, h('h2', { class: 'selectable' }, o.title || ''), o.sub ? h('div', { class: 'sub' }, o.sub) : null), actions), body);
    document.body.append(drawerEl);
    $('#scrim').classList.add('on');
    requestAnimationFrame(() => drawerEl.classList.add('on'));
    const ctx = { body, setTitle: (t) => { drawerEl.querySelector('h2').textContent = t; }, close: () => closeDrawer(), timers: [] };
    ctx.poll = (fn, ms) => { ctx.timers.push(setInterval(fn, ms)); };
    const r = o.render && o.render(body, ctx);
    drawerCleanup = () => { ctx.timers.forEach(clearInterval); if (typeof r === 'function') r(); if (o.onclose) o.onclose(); };
    return ctx;
  }
  function closeDrawer(instant) {
    if (!drawerEl) return;
    const d = drawerEl; drawerEl = null;
    if (drawerCleanup) { drawerCleanup(); drawerCleanup = null; }
    $('#scrim').classList.remove('on');
    if (instant) d.remove(); else { d.classList.remove('on'); setTimeout(() => d.remove(), 300); }
  }

  function modal(o) {
    return new Promise((resolve) => {
      const wrap = h('div', { class: 'modal-wrap' });
      const close = (v) => { wrap.remove(); document.removeEventListener('keydown', key); resolve(v); };
      const err = h('div', { class: 'notice bad', hidden: true });
      const body = h('div', { class: 'mb' }, typeof o.body === 'function' ? o.body() : o.body, err);
      const foot = h('div', { class: 'mf' });
      const acts = o.actions || [{ label: 'Cerrar', run: () => true }];
      for (const a of acts) {
        foot.append(ui.btn(a.label, { primary: a.primary, danger: a.danger, ghost: !a.primary && !a.danger, onclick: async () => {
          err.hidden = true;
          try { const v = await a.run(); if (v !== false) close(v === undefined ? true : v); } catch (e) { err.textContent = e.message; err.hidden = false; }
        } }));
      }
      if (o.cancel !== false && !acts.some((a) => a.cancel)) foot.prepend(ui.btn(o.cancelLabel || 'Cancelar', { ghost: true, onclick: () => close(null) }));
      const m = h('div', { class: 'modal' + (o.wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true' }, h('div', { class: 'mh' }, h('h2', null, o.title || ''), o.sub ? h('div', { class: 'sub' }, o.sub) : null), body, foot);
      wrap.append(m);
      wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(null); });
      const key = (e) => {
        if (e.key === 'Escape') { e.stopPropagation(); close(null); }
        if (e.key === 'Enter' && (e.ctrlKey || (e.target.tagName === 'INPUT' && o.enter !== false))) { const p = foot.querySelector('.btn.primary'); if (p) { e.preventDefault(); p.click(); } }
      };
      document.addEventListener('keydown', key);
      document.body.append(wrap);
      setTimeout(() => { const f = m.querySelector('input, textarea, select'); if (f) f.focus(); }, 30);
    });
  }
  const confirm = (text, o = {}) => modal({ title: o.title || '¿Seguro?', body: h('p', { class: 'muted' }, text), actions: [{ label: o.ok || 'Sí', primary: !o.danger, danger: o.danger, run: () => true }] }).then((v) => v === true);
  function ask(label, o = {}) {
    const c = o.multiline ? ui.textarea({ value: o.value, placeholder: o.placeholder, rows: 5 }) : ui.input({ value: o.value, placeholder: o.placeholder, type: o.type });
    return modal({ title: o.title || label, sub: o.sub, body: o.title ? ui.field(label, c, o.hint) : h('div', null, c, o.hint ? h('div', { class: 'muted small', style: 'margin-top:6px' }, o.hint) : null), actions: [{ label: o.ok || 'Aceptar', primary: true, run: () => { const v = c.value.trim(); if (!v && o.required !== false) throw new Error('Escribe algo'); return v; } }] });
  }
  /** Formulario genérico: devuelve los valores (checkbox: bool, number: número o null, json: objeto). */
  function form(o) {
    const ctl = {};
    const box = h('div', { class: 'form' });
    for (const f of o.fields) {
      let c;
      if (f.type === 'textarea' || f.type === 'json') c = ui.textarea({ value: f.type === 'json' && typeof f.value !== 'string' ? JSON.stringify(f.value ?? {}, null, 2) : f.value, rows: f.rows || (f.type === 'json' ? 8 : 4), code: f.type === 'json', placeholder: f.placeholder });
      else if (f.type === 'select') c = ui.select(f.options, f.value);
      else if (f.type === 'checkbox') { c = h('input', { type: 'checkbox' }); c.checked = !!f.value; c = h('label', { class: 'check' }, c, f.check || ''); }
      else c = ui.input({ value: f.value ?? '', type: f.type === 'number' ? 'number' : f.type === 'password' ? 'password' : 'text', placeholder: f.placeholder, step: f.step });
      ctl[f.name] = { f, c };
      if (f.type !== 'hidden') box.append(ui.field(f.label, c, f.hint));
    }
    return modal({ title: o.title, sub: o.sub, wide: o.wide, enter: false, body: box, actions: [{ label: o.ok || 'Guardar', primary: true, run: async () => {
      const out = {};
      for (const [k, { f, c }] of Object.entries(ctl)) {
        if (f.type === 'checkbox') out[k] = c.querySelector('input').checked;
        else if (f.type === 'number') out[k] = c.value.trim() === '' ? null : Number(c.value);
        else if (f.type === 'json') { try { out[k] = JSON.parse(c.value || '{}'); } catch { throw new Error(f.label + ': el JSON no es válido'); } }
        else out[k] = c.value.trim();
        if (f.required && (out[k] === '' || out[k] == null)) throw new Error('Falta: ' + f.label);
      }
      if (o.submit) { const r = await o.submit(out); return r === undefined ? out : r; }
      return out;
    } }] });
  }

  /* ---------- avisos abajo y deshacer ---------- */
  function toast(text, o = {}) {
    const wrap = $('#toasts');
    const t = h('div', { class: 'toast ' + (o.kind || ''), role: 'status', style: 'position:relative' }, h('span', { class: 'tdot' }), h('div', { class: 'tx' }, text));
    const ms = o.ms || (o.kind === 'bad' ? 7000 : o.action || o.undo ? 9000 : 3200);
    if (o.action) t.append(ui.btn(o.action.label, { small: true, onclick: async () => { await o.action.run(); t.remove(); } }));
    t.append(ui.iconBtn('x', { size: 13, title: 'Cerrar', onclick: () => t.remove() }));
    wrap.append(t);
    while (wrap.children.length > 4) wrap.firstChild.remove();
    setTimeout(() => { t.style.transition = 'opacity .3s, transform .3s'; t.style.opacity = '0'; t.style.transform = 'translateY(6px)'; setTimeout(() => t.remove(), 320); }, ms);
    return t;
  }
  /** Éxito con «Deshacer» si lo último que has hecho sobre esa entidad se puede deshacer. */
  async function done(text, entityId) {
    let u = null;
    try { const list = await api('undo'); u = list.find((x) => x.can_undo && (entityId ? x.entity_id === entityId : Date.now() - x.created_at < 20000)) || null; } catch { /* sin deshacer */ }
    toast(text, { kind: 'ok', action: u ? { label: 'Deshacer', run: async () => { await api('undo/' + u.id, { method: 'POST' }); toast('Deshecho', { kind: 'ok' }); emit('change'); refresh(); } } : null });
  }

  /* ---------- pantallas y navegación ---------- */
  const views = new Map();
  let current = null, cleanup = null, ctxTimers = [], ctxChange = [];
  function view(name, def) { views.set(name, { name, order: 50, ...def }); }
  // Los enlaces de la web (#/tickets/<id>, #/avisos...) llevan a su pantalla de aquí.
  const ALIAS = { inicio: 'conversacion', resumen: 'hoy', tickets: 'tablero', avisos: 'bandeja', disenos: 'disenos', aprobaciones: 'aprobaciones', auditoria: 'auditoria', maquinas: 'maquinas', memoria: 'memoria', actividad: 'actividad', equipo: 'equipo', integraciones: 'integraciones', usuarios: 'usuarios', credenciales: 'credenciales', entorno: 'entorno', laboratorio: 'maquinas' };
  function parse() {
    const parts = location.hash.replace(/^#\/?/, '').split('?')[0].split('/').map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
    let name = parts[0] || 'hoy';
    if (!views.has(name) && ALIAS[name]) name = ALIAS[name];
    return { name, param: parts.slice(1).filter(Boolean).join('/') || null };
  }
  function go(name, param) { const hash = '#/' + name + (param ? '/' + encodeURIComponent(param) : ''); if (location.hash === hash) refresh(); else location.hash = hash; }
  function openHash(hash) { location.hash = hash; }
  async function render() {
    const { name, param } = parse();
    let v = views.get(name);
    if (!v || (v.admin && !isAdmin())) { v = views.get('hoy'); }
    if (cleanup) { try { cleanup(); } catch (e) { console.error(e); } cleanup = null; }
    ctxTimers.forEach(clearInterval); ctxTimers = []; ctxChange = [];
    if (!current || current.name !== v.name) closeDrawer(true);
    current = v;
    document.querySelectorAll('.nav').forEach((a) => a.classList.toggle('on', a.dataset.view === v.name));
    const root = $('#view');
    root.className = v.full ? 'full' : v.wide ? 'wide' : '';
    root.replaceChildren(ui.loading());
    root.style.animation = 'none'; void root.offsetWidth; root.style.animation = '';
    $('#main').scrollTop = 0;
    document.title = 'Teamit · ' + v.title;
    const ctx = {
      param,
      poll: (fn, ms) => { ctxTimers.push(setInterval(fn, ms)); },
      onChange: (fn) => { ctxChange.push(fn); },
    };
    try {
      const r = await v.render(root, param, ctx);
      if (root.firstChild && root.firstChild.classList && root.firstChild.classList.contains('loading') && root.childNodes.length > 1) root.firstChild.remove();
      if (typeof r === 'function') cleanup = r;
    } catch (e) {
      console.error(e);
      root.replaceChildren(ui.empty('No se ha podido abrir', e.message, { icon: 'x', action: ui.btn('Reintentar', { onclick: () => refresh(), icon: 'refresh' }) }));
    }
  }
  const refresh = () => render();
  window.addEventListener('hashchange', render);

  /* ---------- cambios en vivo ---------- */
  let changeTimer = null;
  function changed() {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => { emit('change'); ctxChange.forEach((fn) => { try { fn(); } catch (e) { console.error(e); } }); }, 600);
  }
  if (EV) EV.listen('teamit-change', changed);

  const $ = (s) => document.querySelector(s);
  window.TM = {
    web: !!WEB, T, inv, api, h, esc, md, ago, date, datetime, money, icon, ICONS, STATUS, STATUS_TONE, PRIO, PRIO_TONE, DEPT, ORIGINS,
    on, emit, state, agent, projectName, loadBase, setProject, isAdmin, project, ui, drawer, closeDrawer, modal, confirm, ask, form,
    toast, done, view, views, go, refresh, render, parse, hue, initials, linkify, closeMenus, $,
  };
})();
