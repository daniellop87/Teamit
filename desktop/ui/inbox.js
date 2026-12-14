// Lo común a «la mano» y al panel: hablar con Teamit, cómo se llama cada cosa que te espera y cómo se responde.
// Cada elemento de /api/inbox ya trae sus acciones con su ruta: aquí no hace falta saber de cada tipo.
(function () {
  const T = (window.__TAURI__ && window.__TAURI__.core) || window.TeamitWeb || null; // TeamitWeb: en el navegador (web.js)
  const inv = (c, a) => (T ? T.invoke(c, a) : Promise.resolve(null));

  async function api(path, { method = 'GET', body } = {}) {
    const r = T ? await T.invoke('api', { method, path, body: body ?? null }) : { status: 0, data: {} };
    const j = (r && r.data) || {};
    if (!r || r.status === 0) { const e = new Error(j.error || 'No hay conexión con Teamit. ¿Está abierto?'); e.status = 0; throw e; }
    if (r.status === 401) { const e = new Error('Entra en Teamit para ver lo que te espera.'); e.status = 401; e.login = true; throw e; }
    if (r.status >= 400) { const e = new Error(j.error || 'Teamit respondió ' + r.status); e.status = r.status; throw e; }
    return j;
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };

  // Qué hace cada tipo, en una frase corta junto al nombre de quien lo pide.
  const VERB = {
    question: 'te pregunta', approval: 'pide permiso', change: 'quiere cambiar algo', vm: 'pide una máquina',
    proposal: 'te propuso', notice: 'ha visto algo', blocked: 'se ha atascado', review: 'ha terminado', meeting: 'te prepara una reunión', time: 'te recuerda',
    access: 'pide una credencial', reauth: 'necesita que vuelvas a entrar', reminder: '', learned: 'ha aprendido algo', dudas: 'quiere saber algo', gestion: 'te lo prepara', mejoras_hub: 'te pasa lo que pide el equipo',
    tool_gap: 'necesita que añadas algo a una herramienta',
  };

  /** «en 12 min», «ahora», «hace 5 min»: para lo que tiene hora (reuniones). */
  function until(ms) {
    const m = Math.round((ms - Date.now()) / 60000);
    if (m > 90) return 'a las ' + new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    if (m > 0) return 'en ' + m + ' min';
    if (m > -2) return 'ahora';
    return 'empezó hace ' + -m + ' min';
  }

  // Cada agente con su color, siempre el mismo: lo reconoces de un vistazo.
  const HUES = [24, 200, 152, 280, 340, 48, 112, 228];
  function hue(id) { let h = 0; for (const c of String(id || 'x')) h = (h * 31 + c.charCodeAt(0)) >>> 0; return HUES[h % HUES.length]; }
  function orb(who, size = 34) {
    const name = (who && who.name) || 'Teamit';
    const h = hue(who && who.id);
    const ini = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
    return '<span class="orb" style="--h:' + h + ';width:' + size + 'px;height:' + size + 'px;font-size:' + Math.round(size * 0.36) + 'px" aria-hidden="true">' + esc(ini) + '</span>';
  }

  function ago(ms) {
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return 'ahora';
    if (s < 3600) return 'hace ' + Math.floor(s / 60) + ' min';
    if (s < 86400) return 'hace ' + Math.floor(s / 3600) + ' h';
    return 'hace ' + Math.floor(s / 86400) + ' d';
  }

  /** Ejecuta una acción del elemento. Para responder a una pregunta, `text` es la respuesta. */
  async function act(item, action, text) {
    // Abrir algo de fuera (el enlace de la reunión): lo abre Windows, no Teamit.
    // Una pantalla de Teamit (#/tiempo…): se abre la aplicación en ella.
    // Lo que se abre y conviene apuntar (qué eligió en un aviso): se avisa al servidor sin esperar.
    if (action.track) api(action.track.path, { method: 'POST', body: action.track.body }).catch(() => {});
    if (action.method === 'OPEN' && /^#\//.test(action.path)) { await inv('open_teamit', { path: action.path }); return; }
    if (action.method === 'OPEN') { await inv('open_url', { url: action.path }); return; }
    // Ir a una pantalla de Teamit (p. ej. crear la credencial que pide un agente): dentro de la app, o abriendo Teamit.
    if (action.method === 'GO') {
      // Dentro de la aplicación, la pantalla puede atenderlo en el sitio (p. ej. «Asignar a una persona» abre su ventana).
      if (inApp() && typeof window.TM.handleGo === 'function' && window.TM.handleGo(action.path, item) === true) return;
      const hash = '#' + String(action.path).replace(/^#?\/?/, '/');
      if (inApp()) location.hash = hash; else await inv('open_teamit', { path: '/' + hash });
      return;
    }
    const body = action.reply ? { answer: text } : action.redirect ? { text } : action.body;
    const path = action.path.startsWith('/api/') ? action.path : '/api/' + action.path.replace(/^\//, '');
    const r = await api(path, { method: action.method, body });
    setTimeout(() => inv('refresh_inbox'), 1400);
    // Una acción que abre una pantalla de Teamit al terminar (p. ej. la conversación de «Pregúntale al Manager»).
    if (r && typeof r.go === 'string' && /^#\//.test(r.go)) {
      if (inApp()) location.hash = r.go; else await inv('open_teamit', { path: '/' + r.go });
    }
    return r;
  }

  const DONE = {
    answer: 'Respuesta enviada', approve: 'Aprobado', reject: 'Rechazado', apply: 'Hecho', dismiss: 'Descartado',
    redirect: 'Se lo he pasado: lo vuelve a estudiar', accept: 'Hecho', assign: 'Asignado', grant: 'Acceso concedido', snooze: 'Vuelve en 1 hora', done: 'Dado por bueno', redo: 'Vuelve a la cola', retry: 'Reintentando', open: 'Abierto', complete: 'Hecho', postpone: 'Pospuesto',
    learned_ok: 'Entendido', learned_undo: 'Deshecho: lo olvido', duda_answer: 'Apuntado: lo tengo en cuenta',
    added: 'Hecho: vuelve a la cola', howto: 'Se lo he indicado: lo vuelve a intentar por ahí',
  };

  /* ---------- de un vistazo ----------
   * Cada elemento se entiende en tres segundos: una frase (tldr), unos pocos datos con icono (chips) y la decisión que se
   * pide. Los avisos nuevos los traen del servidor (tldr, facts, due, decide); para los demás se sacan del texto, con cuidado:
   * mejor ningún dato que uno equivocado. */
  const DAY = 86400000;
  const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const SOURCES = { outlook: 'Correo', teams: 'Teams', calendario: 'Calendario', sharepoint: 'SharePoint', gestion: 'Gestión', cmdb: 'CMDB', bookstack: 'Docs', chat: 'Chat' };
  const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const dayDiff = (ms, now) => Math.round((dayStart(ms) - dayStart(now)) / DAY);
  const ddmm = (ms) => { const d = new Date(ms); return d.getDate() + '/' + (d.getMonth() + 1); };

  /** Recorta en un límite de palabra, con «…». */
  function clipWords(s, max) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max - 1);
    const sp = cut.lastIndexOf(' ');
    return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.·(-]+$/, '') + '…';
  }
  /** La primera frase de un texto (sin viñetas ni numeración delante). */
  function firstSentence(text, max = 110) {
    const t = String(text || '').replace(/\s+/g, ' ').replace(/^\s*(\d+[.)]|[-*•·])\s+/, '').trim();
    if (!t) return '';
    const m = t.match(/^.+?[.!?](?=\s|$)/);
    return clipWords((m ? m[0] : t).replace(/[.]$/, ''), max);
  }

  /** Una fecha real a partir de día, mes y año (o sin año: la más cercana a hoy). Si no existe, null. */
  function mkDate(d, m, y, now) {
    if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12)) return null;
    const valid = (yy) => { const x = new Date(yy, m - 1, d); return x.getDate() === d && x.getMonth() === m - 1 ? x.getTime() : null; };
    if (y) { if (y < 100) y += 2000; return y >= 2000 && y <= 2100 ? valid(y) : null; }
    const Y = new Date(now).getFullYear();
    const opts = [Y - 1, Y, Y + 1].map(valid).filter((t) => t != null);
    opts.sort((a, b) => Math.abs(a - now) - Math.abs(b - now));
    return opts.length ? opts[0] : null;
  }
  // 2026-12-12 · 12/12 · 12/12/26 · 12/12/2026 · «12 de diciembre (de 2026)»
  const DATE_RE = new RegExp('(\\d{4})-(\\d{2})-(\\d{2})(?![\\d])|(?<![\\d/.:-])(\\d{1,2})/(\\d{1,2})(?:/(\\d{4}|\\d{2}))?(?![\\d/])|(?<!\\d)(\\d{1,2}) de (' + MONTHS.join('|') + ')(?: de (\\d{4}))?', 'gi');
  function datesIn(text, now) {
    const out = [];
    const s = String(text || '');
    DATE_RE.lastIndex = 0;
    let m;
    while ((m = DATE_RE.exec(s))) {
      let t = null;
      if (m[1]) t = mkDate(+m[3], +m[2], +m[1], now);
      else if (m[4]) t = mkDate(+m[4], +m[5], m[6] ? +m[6] : 0, now);
      else if (m[7]) t = mkDate(+m[7], MONTHS.indexOf(fold(m[8])) + 1, m[9] ? +m[9] : 0, now);
      if (t != null) out.push({ t, at: m.index, before: fold(s.slice(Math.max(0, m.index - 48), m.index)) });
    }
    return out;
  }
  const parseDate = (v, now) => { const d = datesIn(v, now)[0]; return d ? d.t : null; };
  // Qué es cada fecha, por lo que la precede justo delante. Sin una de estas palabras, la fecha no se usa.
  const BEFORE = {
    due: /(antes de|hasta|venc\w*|caduc\w*|expir\w*|limite|plazo|tope|como tarde|deadline)\b[^.;:\d]{0,14}$/,
    last: /(sin (avances?|movimientos?|actividad|respuesta|cambios|noticias|novedades)|parad[oa]s?|ultim[oa]s? (movimientos?|avances?|cambios?|contactos?|actividad|respuesta|actualizacion)|no se mueve)\b[^.;:\d]{0,16}$/,
    opened: /(abiert[oa]s?|cread[oa]s?|se abrio|abrieron|registrad[oa]s?|recibid[oa]s?|abre)\b[^.;:\d]{0,12}$/,
  };
  // Cantidades que se entienden solas («37 de 62 clientes», «4 cuentas»): solo con estas palabras.
  const COUNT_RE = /(?<![\d/.,:-])(\d{1,5})(?:\s+de\s+(\d{1,5}))?\s+(clientes?|cuentas?|tareas?|usuari[oa]s?|equipos?|tickets?|incidencias?|buzon(?:es)?|buzón|licencias?|servidores?|dispositivos?|correos?|portátiles|portatiles|ordenadores?|máquinas?|maquinas?|sedes?|proyectos?|alertas?|copias?|sitios?|empleados?|personas?)\b/gi;
  const MONEY_RE = /(?<![\d.,])(\d{1,3}(?:[.\s]\d{3})*(?:,\d{1,2})?|\d+(?:,\d{1,2})?)\s?(?:€|eur\b|euros\b)/i;

  function countdown(t, now) {
    const d = dayDiff(t, now);
    if (d < 0) return { text: d === -1 ? 'venció ayer' : 'venció hace ' + -d + ' días', tone: 'bad', days: d };
    if (d === 0) return { text: 'hoy', tone: 'bad', days: 0 };
    if (d === 1) return { text: 'mañana', tone: 'bad', days: 1 };
    return { text: 'quedan ' + d + ' días', tone: d <= 3 ? 'warn' : '', days: d };
  }
  function agoDays(t, now) {
    const d = -dayDiff(t, now);
    return d <= 0 ? 'hoy' : d === 1 ? 'ayer' : 'hace ' + d + ' días';
  }

  /** Lo que se puede sacar del texto: fechas con su papel, cantidades y dinero. */
  function scan(text, now) {
    const r = { due: null, last: null, opened: null, counts: [], money: '' };
    for (const d of datesIn(text, now)) {
      for (const k of ['due', 'last', 'opened']) if (r[k] == null && BEFORE[k].test(d.before)) { r[k] = d.t; break; }
    }
    // Un vencimiento de hace más de dos meses o una apertura en el futuro no tienen sentido: fuera.
    if (r.due != null && r.due < now - 60 * DAY) r.due = null;
    if (r.opened != null && r.opened > now + DAY) r.opened = null;
    if (r.last != null && r.last > now + DAY) r.last = null;
    const seen = new Set();
    COUNT_RE.lastIndex = 0;
    let m;
    const src = String(text || '');
    while ((m = COUNT_RE.exec(src)) && r.counts.length < 2) {
      const noun = fold(m[3]).replace(/(es|s)$/, '');
      // «de 62 clientes», «más de 30 tickets»: es un total o una aproximación, no el dato. Fuera.
      if (/\bde\s+$/i.test(src.slice(Math.max(0, m.index - 4), m.index))) continue;
      if (seen.has(noun) || (m[2] && +m[2] < +m[1])) continue;
      seen.add(noun);
      r.counts.push({ n: m[2] ? m[1] + ' de ' + m[2] : m[1], noun: m[3].toLowerCase() });
    }
    const mm = MONEY_RE.exec(String(text || ''));
    if (mm) r.money = mm[1].replace(/\s/g, '.') + ' €';
    return r;
  }

  /**
   * De quién es (solo si el servidor lo sabe): { mine, label, tip }. «Tuya» si está asignada a la persona; «De Andrés Fierro»
   * si es de otro. Sin dato, o sin asignar, nada: la tarjeta no marca lo que no está claro.
   */
  function owner(item) {
    const it = item || {};
    const name = typeof it.owner === 'string' ? it.owner.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (it.mine === true) return { mine: true, name, label: 'Tuya', tip: name ? 'Asignada a ti (' + name + ')' : 'Asignada a ti' };
    if (it.mine === false) return { mine: false, name, label: name ? 'De ' + name : 'De otra persona', tip: name ? 'Asignada a ' + name + ': no es tuya' : 'Asignada a otra persona: no es tuya' };
    return null;
  }

  const KIND_ORDER = { deadline: 0, age: 1, count: 2, money: 3, person: 4, status: 5 };
  // Qué se pide decidir en cada tipo cuando no lo dice el propio elemento.
  const DECIDE = { access: '¿Le das acceso?', reauth: 'Vuelve a iniciar sesión', approval: '¿Le das permiso para actuar?', change: '¿Aplico el cambio?', vm: '¿Le creas la máquina?', proposal: '¿Seguimos adelante?', review: '¿Lo das por bueno?', blocked: 'Necesita ayuda para seguir' };

  /**
   * De un vistazo: { tldr, decide, facts: [{kind,label,value,sub,tone,title}], chips: [...hasta 4], dates: {opened,last,due,today} }.
   * Pura: solo usa el elemento y `now`.
   */
  function glance(item, now = Date.now()) {
    const it = item || {};
    const kind = it.kind || 'notice';
    // La frase: la del servidor; si no, la petición corta o la primera frase del texto.
    let tldr = it.tldr || '';
    if (!tldr) {
      if (kind === 'question') tldr = it.context ? 'En «' + it.context + '»' : '';
      else if (kind === 'approval' || kind === 'change' || kind === 'vm') tldr = firstSentence(it.body) || it.ask || '';
      else if (kind === 'notice' || kind === 'meeting') tldr = firstSentence(it.ask) || firstSentence(it.body);
      else tldr = it.ask || firstSentence(it.body);
      if (fold(tldr) === fold(it.title)) tldr = kind === 'notice' || kind === 'meeting' ? firstSentence(it.body) : '';
      tldr = clipWords(tldr, 120);
    }
    const decide = it.decide || (kind === 'notice' ? firstSentence(it.proposal, 90) : DECIDE[kind] || '');

    const dates = { opened: null, last: null, due: null, today: dayStart(now) };
    const facts = [];
    const dueOf = (t, label, value) => {
      const c = countdown(t, now);
      return { kind: 'deadline', label, value: value || ddmm(t), sub: c.text, tone: c.tone, t };
    };
    if (Array.isArray(it.facts) && it.facts.length) {
      for (const f of it.facts.slice(0, 4)) {
        if (!f || !f.label || !f.value) continue;
        const t = f.kind === 'deadline' || f.kind === 'age' ? parseDate(f.value, now) : null;
        if (f.kind === 'deadline' && t != null) { facts.push(dueOf(t, f.label, f.value)); if (dates.due == null) dates.due = t; continue; }
        const fact = { kind: KIND_ORDER[f.kind] != null ? f.kind : 'status', label: String(f.label), value: String(f.value), sub: '', tone: '' };
        if (f.kind === 'age' && t != null) {
          fact.sub = agoDays(t, now);
          if (/abiert|cread|recib|registr|empez|inicio/.test(fold(f.label))) { if (dates.opened == null) dates.opened = t; } else if (dates.last == null) dates.last = t;
        }
        facts.push(fact);
      }
    }
    const due = it.due ? parseDate(it.due, now) : null;
    if (due != null) { dates.due = due; if (!facts.some((f) => f.kind === 'deadline')) facts.unshift(dueOf(due, 'Límite')); }

    // Del texto, solo lo que no haya dicho el servidor.
    const text = kind === 'question' ? '' : [it.title, it.ask, it.body, it.research, it.proposal].filter(Boolean).join(' \n ');
    const s = scan(text, now);
    for (const k of ['due', 'last', 'opened']) if (dates[k] == null && s[k] != null) dates[k] = s[k];
    if (!(Array.isArray(it.facts) && it.facts.length)) {
      if (!facts.some((f) => f.kind === 'deadline') && s.due != null) facts.push(dueOf(s.due, 'Límite'));
      if (s.last != null) facts.push({ kind: 'age', label: 'Sin avance desde', value: ddmm(s.last), sub: agoDays(s.last, now), tone: dayDiff(s.last, now) <= -7 ? 'warn' : '' });
      else if (s.opened != null) facts.push({ kind: 'age', label: 'Abierto', value: agoDays(s.opened, now), sub: ddmm(s.opened), tone: '' });
      for (const c of s.counts) facts.push({ kind: 'count', label: c.noun[0].toUpperCase() + c.noun.slice(1), value: c.n, unit: c.noun, sub: '', tone: '' });
      if (s.money) facts.push({ kind: 'money', label: 'Importe', value: s.money, unit: '', sub: '', tone: '' });
    }
    facts.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);

    // Los chips de la tarjeta: de quién es, la hora (reuniones), los datos, quién lo pide y de dónde. Como mucho 4.
    const chips = [];
    const own = owner(it);
    if (own) chips.push({ kind: 'owner', icon: 'person', label: !own.mine && own.name ? 'De' : '', value: !own.mine && own.name ? own.name : own.label, tone: own.mine ? 'mine' : 'other', tip: own.tip });
    if (it.starts_at) chips.push({ kind: 'meeting', icon: 'cal', label: '', value: until(it.starts_at), at: it.starts_at, tone: it.soon ? 'bad' : 'blue' });
    // Siempre queda un hueco para quién lo pide (o de dónde viene), si se sabe.
    const room = 4 - chips.length - (it.from || (it.source && SOURCES[it.source]) ? 1 : 0);
    for (const f of facts.slice(0, Math.max(0, room))) {
      if (f.kind === 'deadline') chips.push({ kind: f.kind, icon: 'clock', label: f.label + ' ' + f.value, value: f.sub, tone: f.tone });
      else if (f.unit != null) chips.push({ kind: f.kind, icon: f.kind, label: '', value: (f.value + ' ' + f.unit).trim(), tone: f.tone, title: f.sub || '' });
      else chips.push({ kind: f.kind, icon: f.kind, label: f.label, value: f.value, tone: f.tone, title: f.sub || '' });
    }
    if (it.from) chips.push({ kind: 'person', icon: 'person', label: '', value: String(it.from), tone: '' });
    if (kind === 'change' && it.proposal && !it.sentence) chips.push({ kind: 'status', icon: 'status', label: '', value: String(it.proposal), tone: '' });
    if (kind === 'vm' && it.proposal) chips.push({ kind: 'status', icon: 'status', label: '', value: String(it.proposal), tone: '' });
    if (kind === 'proposal' && it.body) { const n = String(it.body).split('\n').filter((l) => l.trim()).length; if (n) chips.push({ kind: 'count', icon: 'count', label: '', value: n + (n === 1 ? ' tarea' : ' tareas'), tone: '' }); }
    if (it.source && SOURCES[it.source]) chips.push({ kind: 'source', icon: 'source', label: '', value: SOURCES[it.source], tone: '' });
    if (kind === 'reminder' && it.source_label) chips.push({ kind: 'source', icon: 'source', label: '', value: String(it.source_label), tone: '' });
    return { tldr, decide, facts, chips: chips.slice(0, 4), dates, owner: own };
  }

  // Iconos de línea de los chips (12 px, del color del texto).
  const ICON = {
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    age: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
    count: '<path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16"/>',
    money: '<path d="M17 6.5A7 7 0 1 0 17 17.5M4 10h9M4 14h9"/>',
    person: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
    status: '<path d="M5 21V4h11l-2 4 2 4H5"/>',
    source: '<path d="M4 13h4l2 3h4l2-3h4M4 13l3-8h10l3 8v6H4z"/>',
    cal: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    check: '<path d="M5 12l5 5 9-10"/>',
    sync: '<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/>',
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    out: '<path d="M14 4h6v6M20 4l-9 9M18 14v5H5V6h5"/>',
    board: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M10 4v16"/>',
    org: '<path d="M4 21V5l8-2v18M12 9h8v12M7 8h2M7 12h2M7 16h2M15 13h2M15 17h2"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M15 8l2 2"/>',
    bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
    alert: '<path d="M12 7v6M12 17h.01"/>',
    info: '<path d="M12 11v6M12 7h.01"/>',
    at: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 1.7-2.5 2-2.5 4M12 17h.01"/>',
    more: '<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>',
  };
  // En la tarjeta compacta, cada acción secundaria es un icono (con su nombre al pasar el ratón y para el lector de pantalla).
  const ACT_ICON = { assign: 'person', why: 'eye', grant: 'check', create: 'key', pick: 'eye', login: 'out', redirect: 'chat', snooze: 'clock', dismiss: 'x', reject: 'x', redo: 'undo', retry: 'undo', open: 'out', done: 'check', apply: 'check', approve: 'check', accept: 'check', complete: 'check', postpone: 'clock', prepare: 'chat' };
  ACT_ICON.learned_undo = 'undo'; // «Deshacer» de lo aprendido (Lo que sé de ti)
  const svg = (name, size = 12) => '<svg class="it-ic" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICON[name] || ICON.status) + '</svg>';
  function chipHtml(c) {
    const title = c.tip || [c.label, c.value, c.title].filter(Boolean).join(' · ');
    return '<span class="it-chip' + (c.tone ? ' t-' + c.tone : '') + '" title="' + esc(title) + '">' + svg(c.icon) +
      (c.label ? '<span class="cl">' + esc(c.label) + '</span>' : '') +
      (c.value ? '<b' + (c.at ? ' data-at="' + Number(c.at) + '"' : '') + '>' + esc(c.value) + '</b>' : '') + '</span>';
  }
  // El símbolo de cada nivel es un icono vectorial (nunca un emoji ni una letra suelta).
  const SEV = { urgent: ['Urgente', 'alert'], normal: ['Requiere atención', ''], info: ['Para tu información', 'info'] };

  /**
   * La comprobación de un aviso (watch_recheck.js): «Comprobado hace 5 min», «Cambió: Estado A → B» o que no se pudo
   * comprobar; con la marca «Actualizado» si lo que dice el aviso se puso al día. Sin comprobar todavía, nada.
   */
  function checkText(item) {
    const c = item.check;
    if (!c || !c.at || /^Sin origen/.test(c.note || '')) return null;
    if (c.state === 'changed' && (c.changes || []).length) {
      return { tone: 'changed', text: 'Cambió: ' + c.changes.map((x) => x.field + ' ' + x.from + ' → ' + x.to).join(' · '), tip: c.note + ' (comprobado ' + ago(c.at) + ')' };
    }
    // Si falla la última comprobación, lo que ya se sabía que cambió se sigue viendo.
    if (c.state === 'error' && (c.changes || []).length) return { tone: 'changed', text: 'Cambió: ' + c.changes.map((x) => x.field + ' ' + x.from + ' → ' + x.to).join(' · '), tip: 'La última comprobación falló (' + ago(c.at) + '): ' + (c.note || '') };
    if (c.state === 'error') return { tone: 'error', text: 'No se ha podido comprobar ' + ago(c.at), tip: c.note || '' };
    return { tone: 'ok', text: 'Comprobado ' + ago(c.at), tip: 'Teamit vuelve a mirar el origen de este aviso cada 30 minutos.' };
  }
  function checkLine(item) {
    const t = checkText(item);
    if (!t && !item.updated) return null;
    const line = el('<div class="it-check' + (t ? ' c-' + t.tone : '') + '">' + svg('sync', 11) + '<span class="ct"></span>' + (item.updated ? '<span class="it-upd">Actualizado</span>' : '') + '</div>');
    line.querySelector('.ct').textContent = t ? t.text : 'Puesto al día';
    line.title = t ? t.tip : 'Lo que dice este aviso se ha puesto al día';
    return line;
  }

  /* ---------- cambios propuestos: de dónde vienen, de quién son, detalles y «Pedir otra cosa» ---------- */
  const inApp = () => !!(window.TM && typeof window.TM.go === 'function');
  function openTask(id) { if (inApp()) window.TM.go('tablero', id); else inv('open_teamit', { path: '/#/tickets/' + id }); }
  function openChat(id) { if (inApp()) window.TM.go('conversacion', id); else inv('open_teamit', { path: '/#/conversacion/' + id }); }

  /**
   * La línea de origen de un cambio propuesto, en chips: de quién es, para quién, la tarea de Teamit (se abre), lo que la
   * empezó (la incidencia de Gestión con su enlace, el aviso, el chat) y el cliente. opts.noTask: ya lo dice el grupo.
   */
  function originLine(item, opts = {}) {
    const o = item.origin || {};
    const row = el('<div class="it-chips it-origin"></div>');
    const chip = (icon, label, value, { tone = '', tip = '', onclick = null } = {}) => {
      const c = el(chipHtml({ icon, label, value, tone, tip: tip || [label, value].filter(Boolean).join(' ') }));
      if (onclick) {
        const b = el('<button type="button" class="' + c.className + ' link"></button>');
        b.title = c.title; b.innerHTML = c.innerHTML;
        b.onclick = (e) => { e.stopPropagation(); onclick(); };
        row.append(b);
      } else row.append(c);
    };
    const own = owner(item);
    if (own) chip('person', '', own.label, { tone: own.mine ? 'mine' : 'other', tip: own.tip });
    if (item.for_whom) chip('arrow', 'Para', item.for_whom, { tip: 'El trabajo se asigna a ' + item.for_whom });
    if (o.task && !opts.noTask) chip('board', 'Tarea', clipWords(o.task.title, 46), { tip: 'Abrir la tarea: ' + o.task.title, onclick: () => openTask(o.task.id) });
    if (o.source && o.source.label) chip('source', '', o.source.label, o.source.link ? { tip: 'Abrir en su sistema', onclick: () => inv('open_url', { url: o.source.link }) } : {});
    if (o.chat) chip('chat', '', o.conversation ? 'Chat: ' + clipWords(o.conversation.title, 36) : 'Chat con el IT Manager', o.conversation ? { tip: 'Ver la conversación', onclick: () => openChat(o.conversation.id) } : {});
    if (o.alert && !o.source) chip('bell', 'Aviso', clipWords(o.alert.watch || o.alert.title, 36), { tip: 'Salió del aviso «' + o.alert.title + '»' });
    if (o.client || o.project) chip('org', '', o.client || o.project, { tip: o.client ? 'Cliente' : 'Proyecto' });
    return row.childNodes.length ? row : null;
  }

  /** «Detalles»: el sistema, la herramienta y los argumentos exactos, plegados. */
  function rawDetails(item) {
    if (!item.tool) return null;
    const d = el('<details class="it-raw"><summary>Detalles</summary><div class="it-raw-body"><div class="it-raw-tool"></div></div></details>');
    d.querySelector('.it-raw-tool').textContent = (item.connector_name || '?') + ' › ' + item.tool;
    const args = Object.entries(item.arguments || {});
    if (args.length) {
      const dl = document.createElement('dl');
      for (const [k, v] of args) {
        const dt = document.createElement('dt'); dt.textContent = k;
        const dd = document.createElement('dd'); dd.textContent = typeof v === 'string' ? v : JSON.stringify(v);
        dl.append(dt, dd);
      }
      d.querySelector('.it-raw-body').append(dl);
    }
    d.addEventListener('click', (e) => e.stopPropagation());
    return d;
  }

  /**
   * «Pedir otra cosa»: un cuadro en la misma tarjeta para decirle al agente qué quieres en su lugar.
   * o: { who, onSend(text) → Promise, onCancel(), onFocus(), onBlur() }. Con voz si la app la tiene (TM.listen).
   */
  const REDIRECT_MAX = 2000;
  function redirectBox(o = {}) {
    const box = el('<div class="redir" role="group"><textarea rows="2"></textarea><div class="redir-foot"><span class="redir-n"></span><span class="redir-err" hidden></span><span class="grow"></span></div></div>');
    box.setAttribute('aria-label', 'Pedir otra cosa');
    const ta = box.querySelector('textarea');
    ta.maxLength = REDIRECT_MAX;
    ta.placeholder = o.placeholder || 'Dime qué quieres que haga en su lugar…';
    ta.setAttribute('aria-label', 'Qué quieres que haga ' + (o.who || 'el agente') + ' en su lugar');
    const n = box.querySelector('.redir-n');
    const err = box.querySelector('.redir-err');
    const foot = box.querySelector('.redir-foot');
    const upd = () => { const len = ta.value.length; n.textContent = len > REDIRECT_MAX * 0.75 ? len + ' / ' + REDIRECT_MAX : ''; };
    ta.addEventListener('input', upd);
    const mk = (cls, label) => { const b = el('<button type="button" class="btn ' + cls + '"></button>'); b.textContent = label; return b; };
    if (window.TM && typeof window.TM.listen === 'function') {
      const mic = el('<button type="button" class="btn ico redir-mic">' + svg('mic', 14) + '</button>');
      mic.title = 'Dictar'; mic.setAttribute('aria-label', 'Dictar');
      mic.onclick = () => window.TM.listen((t) => { ta.value = (ta.value.trim() ? ta.value.trim() + ' ' : '') + t; upd(); ta.focus(); }, { button: mic });
      foot.append(mic);
    }
    const cancel = mk('ghost', 'Cancelar');
    const send = mk('primary', 'Enviar');
    foot.append(cancel, send);
    const close = () => { o.onBlur && o.onBlur(); o.onCancel && o.onCancel(); };
    cancel.onclick = (e) => { e.stopPropagation(); close(); };
    const go = async () => {
      const text = ta.value.trim();
      if (!text) { ta.focus(); return; }
      send.disabled = true; cancel.disabled = true; err.hidden = true;
      try { await o.onSend(text); }
      catch (e) { err.textContent = e.message; err.hidden = false; send.disabled = false; cancel.disabled = false; }
    };
    send.onclick = (e) => { e.stopPropagation(); go(); };
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go(); }
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    ta.addEventListener('focus', () => o.onFocus && o.onFocus());
    ta.addEventListener('mousedown', () => o.onFocus && o.onFocus());
    box.addEventListener('click', (e) => e.stopPropagation());
    box.focusInput = () => setTimeout(() => ta.focus(), 0);
    return box;
  }

  /** Lo último que has hecho sobre este elemento y que todavía se puede deshacer. */
  async function lastUndo(item) {
    try {
      const list = await api('/api/undo');
      return list.find((u) => u.can_undo && (u.entity_id === item.id || u.entity_id === item.ticket_id)) || null;
    } catch { return null; }
  }

  /**
   * Dibuja un elemento, compacto: color e icono de la gravedad, título en una línea, la frase de un vistazo, unos chips con
   * los datos clave y, junto a la acción principal, la decisión que se pide. El texto largo vive en el detalle.
   * opts: { orbSize, live, head (html extra a la derecha), later(), view(), open() (el título abre el detalle),
   *         compact (tarjeta mínima para las listas: sin cabecera, chips en una fila, acciones secundarias con icono),
   *         extra: [{ icon, title, run }] (atajos con icono, solo en compacto), onDone(texto), onUndo(), onFocus(), onBlur(), now }
   */
  function render(item, opts = {}) {
    const sev = SEV[item.severity] ? item.severity : 'normal';
    const compact = !!opts.compact;
    const g = glance(item, opts.now || Date.now());
    // Lo que es de otra persona se ve un poco más apagado: sigue ahí, pero no compite con lo tuyo.
    const box = el('<div class="item sev-' + sev + ' k-' + esc(item.kind || 'notice') + (compact ? ' compact' : '') + (item.kind === 'notice' ? ' has-labels' : '') + (g.owner && !g.owner.mine ? ' not-mine' : '') + '" style="--h:' + hue(item.who && item.who.id) + '"></div>');
    const who = item.who || {};
    const meta = [item.reminder ? 'vuelve' : '', item.starts_at ? '' : ago(item.created_at)].filter(Boolean).join(' · ');
    // Un recordatorio no lo pide nadie: campana en vez de la cara, y la etiqueta «Recordatorio» en vez de la gravedad.
    const rem = item.kind === 'reminder';
    const avatar = (size, cls = '') => (rem ? '<span class="rem-bell' + (cls ? ' ' + cls : '') + '" style="width:' + size + 'px;height:' + size + 'px" aria-hidden="true">' + svg('bell', Math.round(size * 0.56)) + '</span>' : orb(who, size));
    const sevIcon = rem ? '<span class="it-rem-tag">Recordatorio</span>' : '<span class="it-sev" role="img" title="' + SEV[sev][0] + '" aria-label="' + SEV[sev][0] + '">' + (SEV[sev][1] ? svg(SEV[sev][1], 11) : '') + '</span>';
    const ttl = el(opts.open ? '<button class="ttl link"></button>' : '<div class="ttl"></div>');
    ttl.textContent = item.title || '';
    ttl.title = item.title || '';
    if (opts.open) { ttl.setAttribute('aria-label', 'Ver el detalle: ' + (item.title || '')); ttl.onclick = () => opts.open(); }
    if (compact) {
      // Una sola línea arriba: gravedad, título, quién (su orbe) y cuándo.
      const row = el('<div class="it-top">' + (rem ? avatar(18) : sevIcon) + '</div>');
      row.append(ttl);
      const whoText = (who.name || 'Teamit') + ' ' + (VERB[item.kind] || '');
      row.append(el('<span class="it-who" title="' + esc(whoText) + '">' + (rem ? sevIcon : orb(who, 18)) + (meta ? '<span class="meta">' + meta + '</span>' : '') + '</span>'));
      if (opts.head) row.append(el('<span>' + opts.head + '</span>'));
      box.append(row);
    } else {
      box.append(el('<div class="head">' + avatar(opts.orbSize || 26).replace('class="orb"', 'class="orb' + (opts.live ? ' live' : '') + '"') +
        '<div class="who"><b>' + esc(who.name || 'Teamit') + '</b> ' + esc(VERB[item.kind] || '') + (meta ? '<span class="meta"> · ' + meta + '</span>' : '') + '</div>' +
        sevIcon + (opts.head || '') + '</div>'));
      box.append(ttl);
    }
    const tldr = g.tldr || (compact && item.kind === 'question' ? (who.name || 'Teamit') + ' te pregunta' : '');
    if (tldr) { const t = el('<div class="it-tldr"></div>'); t.textContent = tldr; t.title = tldr; box.append(t); }
    // Los avisos dicen siempre por qué avisan: qué vigilancia, qué vio, de quién y por qué (se lee entero; si no cabe, al
    // pasar el ratón y en «Ver por qué»).
    const notice = item.kind === 'notice';
    if (notice && item.why) {
      const w = el('<div class="it-why">' + svg('eye', 12) + '<span></span></div>');
      w.lastChild.textContent = item.why;
      w.title = item.why;
      box.append(w);
    }
    // Avisos vivos: cuándo se comprobó por última vez contra su origen y qué cambió (con la marca «Actualizado»).
    const chk = checkLine(item);
    if (chk) box.append(chk);
    // Un cambio propuesto dice de dónde viene y de quién es (en vez de los datos sacados del texto), y guarda lo técnico en «Detalles».
    if (item.origin) {
      const line = originLine(item, { noTask: opts.noTask });
      if (line) box.append(line);
      const raw = rawDetails(item);
      if (raw) box.append(raw);
    } else if (g.chips.length) box.append(el('<div class="it-chips">' + g.chips.map(chipHtml).join('') + '</div>'));

    const err = el('<div class="err" hidden></div>');
    const finish = async (label, action) => {
      let done;
      if (compact) {
        // Hecho: una sola línea en el mismo sitio de la tarjeta, con su «Deshacer».
        done = el('<div class="done"><span class="ok">' + svg('check', 12) + '</span><span class="grow"><b></b><span class="meta"></span></span></div>');
        done.querySelector('b').textContent = label;
        done.querySelector('.meta').textContent = ' · ' + (item.title || '');
        box.replaceChildren(done);
        box.classList.add('is-done');
      } else {
        box.querySelectorAll('.opts, .reply, .it-foot, .redir, .it-choices, .it-ask, .it-more, .it-confirm, .err').forEach((n) => n.remove());
        done = el('<div class="done"><span class="ok">' + svg('check', 12) + '</span><span class="grow">' + esc(label) + '</span></div>');
        box.append(done);
      }
      resized();
      opts.onDone && opts.onDone(label);
      if (action.method === 'OPEN') return;
      // Un toque y se deshace, mientras nada haya avanzado.
      const u = await lastUndo(item);
      if (!u) return;
      const b = el('<button class="undo">Deshacer</button>');
      b.onclick = async () => {
        b.disabled = true;
        try { await api('/api/undo/' + u.id, { method: 'POST' }); done.innerHTML = '<span class="ok">↶</span><span class="grow">Deshecho: vuelve a estar pendiente</span>'; setTimeout(() => inv('refresh_inbox'), 600); opts.onUndo && opts.onUndo(); }
        catch (e) { b.remove(); done.append(el('<span class="meta">' + esc(e.message) + '</span>')); }
      };
      done.append(b);
    };
    const run = async (action, textValue, btn) => {
      if (btn) btn.disabled = true;
      err.hidden = true;
      try {
        const r = await act(item, action, textValue);
        if (action.method === 'GO' || (r && r.status === 'noted')) { if (btn) btn.disabled = false; return; }
        if (r && r.status === 'failed') throw new Error(r.error || 'No se ha podido hacer');
        finish((r && r.done) || DONE[action.id] || 'Hecho', action);
      } catch (e) { err.textContent = e.message; err.hidden = false; if (btn) btn.disabled = false; resized(); }
    };
    // La ventana flotante se ajusta a lo que ocupa la tarjeta: cuando cambia (se abre «Más», la confirmación…), se avisa.
    function resized() { if (opts.onResize) setTimeout(() => opts.onResize(), 0); }

    const reply = (item.actions || []).find((a) => a.reply);
    let optsRow = null;
    if (reply) {
      if (item.options && item.options.length) {
        const o = el('<div class="opts"></div>');
        for (const opt of item.options) {
          const b = el('<button class="opt"></button>'); b.textContent = opt; b.title = opt;
          b.onclick = () => run(reply, opt, b);
          o.append(b);
        }
        optsRow = o;
        if (!compact) box.append(o);
      }
      const r = el('<div class="reply"><input placeholder="Escribe tu respuesta…" aria-label="Tu respuesta a ' + esc(who.name || '') + '">' +
        '<button class="send" aria-label="Enviar respuesta"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button></div>');
      const input = r.querySelector('input');
      const send = () => { if (input.value.trim()) run(reply, input.value.trim(), r.querySelector('.send')); else input.focus(); };
      r.querySelector('.send').onclick = send;
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); if (e.key === 'Escape') { input.blur(); opts.onBlur && opts.onBlur(); } });
      input.addEventListener('mousedown', () => opts.onFocus && opts.onFocus());
      input.addEventListener('focus', () => opts.onFocus && opts.onFocus());
      // Compacta: las opciones y la respuesta en la misma fila.
      if (compact && optsRow) r.prepend(optsRow);
      box.append(r);
    }

    // La decisión que se pide, junto a la acción principal; todas las acciones en una fila.
    const foot = el('<div class="it-foot"></div>');
    // Con «Pedir otra cosa», las tres decisiones van con su nombre (Aplicar · Pedir otra cosa · Descartar) y sobra la pregunta.
    const hasRedirect = (item.actions || []).some((a) => a.redirect);
    if (hasRedirect) box.classList.add('has-redirect');
    const openRedirect = (a, btn) => {
      foot.hidden = true;
      err.hidden = true;
      const label = item.kind === 'proposal' ? 'El IT Manager lo vuelve a estudiar con tu indicación' : 'Se lo he pasado a ' + (who.name || 'el agente') + ': lo vuelve a estudiar';
      const rb = redirectBox({
        who: who.name,
        onFocus: opts.onFocus,
        onBlur: opts.onBlur,
        onCancel: () => { rb.remove(); foot.hidden = false; if (btn) btn.focus(); },
        onSend: async (text) => { await act(item, a, text); finish(label, a); },
      });
      foot.after(rb);
      rb.focusInput();
    };
    // Una acción con opciones (Conceder: 1 hora, hoy, 7 días, siempre): al pulsarla se eligen en la misma tarjeta.
    const openChoices = (a, btn) => {
      foot.hidden = true;
      err.hidden = true;
      const row = el('<div class="it-choices" role="group"><span class="it-choices-q"></span></div>');
      row.setAttribute('aria-label', a.label);
      row.firstChild.textContent = a.choicesLabel || '¿Durante cuánto tiempo?';
      const close = () => { row.remove(); foot.hidden = false; if (btn) btn.focus(); };
      for (const c of a.choices) {
        const b = el('<button type="button" class="btn soft"></button>');
        b.textContent = c.label;
        b.onclick = (e) => { e.stopPropagation(); row.querySelectorAll('button').forEach((x) => { x.disabled = true; }); run({ ...a, body: c.body }, null, null).then(() => { if (!box.classList.contains('is-done') && !box.querySelector('.done')) { row.querySelectorAll('button').forEach((x) => { x.disabled = false; }); } }); };
        row.append(b);
      }
      const cancel = el('<button type="button" class="btn ghost">Cancelar</button>');
      cancel.onclick = (e) => { e.stopPropagation(); close(); };
      row.append(cancel);
      row.addEventListener('click', (e) => e.stopPropagation());
      foot.after(row);
      const first = row.querySelector('button'); if (first) setTimeout(() => first.focus(), 0);
    };
    // Las preguntas del aviso (las elige el IT Manager): una línea con respuestas rápidas, cada una con su acción. Sustituyen
    // a la línea de la decisión.
    const questions = notice && Array.isArray(item.questions) ? item.questions.slice(0, 2) : [];
    if (g.decide && !hasRedirect && !questions.length) {
      const d = el('<div class="it-decide">' + svg('arrow', 12) + '<span></span></div>');
      d.lastChild.textContent = g.decide;
      d.title = g.decide;
      foot.append(d);
    }
    const acts = el('<div class="acts"></div>');
    const iconBtn = (name, label, onclick) => {
      const b = el('<button class="btn ico" type="button">' + svg(name, 14) + '</button>');
      b.title = label; b.setAttribute('aria-label', label); b.onclick = onclick;
      return b;
    };
    // En los avisos cada acción lleva su nombre al lado del icono (en pantallas estrechas queda el icono, con su nombre al
    // pasar el ratón y para el lector de pantalla).
    const labelBtn = (name, label, onclick, cls = 'soft') => {
      const b = el('<button class="btn ' + cls + ' lb" type="button">' + svg(name, 13) + '<span class="lbl"></span></button>');
      b.lastChild.textContent = label; b.title = label; b.setAttribute('aria-label', label); b.onclick = onclick;
      return b;
    };
    /* ---------- avisos: botones dinámicos, «Más», preguntas y la confirmación de lo que escribe en Gestión ---------- */
    // «¿Lo envío a Gestión?» en la misma tarjeta: el servidor da el resumen (herramienta, incidencia, texto exacto); el texto
    // se puede cambiar y no se envía nada hasta pulsar «Enviar a Gestión».
    let moreRow = null;
    const openConfirm = async (a, btn) => {
      foot.hidden = true;
      err.hidden = true;
      box.querySelectorAll('.it-confirm').forEach((n) => n.remove());
      // Mientras se confirma, solo se ve la confirmación (la tarjeta flotante no crece de más).
      const asks = [...box.querySelectorAll('.it-ask')];
      asks.forEach((n) => { n.hidden = true; });
      if (moreRow) { moreRow.hidden = true; }
      const cf = el('<div class="it-confirm" role="group"><div class="it-cf-q"></div><div class="it-cf-to"></div><textarea rows="3" maxlength="1000"></textarea><div class="it-cf-note"></div><div class="redir-foot"><span class="redir-err" hidden></span><span class="grow"></span></div></div>');
      cf.setAttribute('aria-label', a.label);
      const q = cf.querySelector('.it-cf-q'), to = cf.querySelector('.it-cf-to'), ta = cf.querySelector('textarea'), note = cf.querySelector('.it-cf-note'), cerr = cf.querySelector('.redir-err'), cfoot = cf.querySelector('.redir-foot');
      q.textContent = 'Preparando…';
      ta.hidden = true;
      const close = () => { cf.remove(); foot.hidden = false; asks.forEach((n) => { n.hidden = false; }); opts.onBlur && opts.onBlur(); resized(); if (btn) btn.focus(); };
      const cancel = el('<button type="button" class="btn ghost">Cancelar</button>');
      const send = el('<button type="button" class="btn primary">Enviar a Gestión</button>');
      send.disabled = true;
      cancel.onclick = (e) => { e.stopPropagation(); close(); };
      cfoot.append(cancel, send);
      cf.addEventListener('click', (e) => e.stopPropagation());
      ta.addEventListener('focus', () => opts.onFocus && opts.onFocus());
      ta.addEventListener('mousedown', () => opts.onFocus && opts.onFocus());
      ta.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send.click(); } });
      foot.after(cf);
      resized();
      const path = a.path.startsWith('/api/') ? a.path : '/api/' + a.path.replace(/^\//, '');
      let p;
      try { p = await api(path, { method: 'POST', body: a.body }); } catch (e) { q.textContent = a.label; cerr.textContent = e.message; cerr.hidden = false; resized(); return; }
      q.textContent = p.question || '¿Lo envío a Gestión?';
      to.textContent = a.label + ' · ' + (p.target && p.target.label ? p.target.label : '') + (p.target && p.target.owner && a.type !== 'toque' ? ' · de ' + p.target.owner : '');
      ta.hidden = false;
      ta.value = p.text || '';
      ta.setAttribute('aria-label', 'Texto que se envía a Gestión');
      note.textContent = p.available
        ? 'Nota interna con tu cuenta (' + p.connector + ' · ' + p.tool + '). No se puede deshacer desde Teamit.'
        : (p.missing || 'Falta el conector de Gestión.');
      note.classList.toggle('bad', !p.available);
      send.disabled = !p.available;
      send.onclick = async (e) => {
        if (e) e.stopPropagation();
        if (!ta.value.trim()) { ta.focus(); return; }
        send.disabled = true; cancel.disabled = true; cerr.hidden = true;
        try {
          const r = await api(path, { method: 'POST', body: { ...(a.body || {}), text: ta.value, confirm: true } });
          if (r.status === 'failed') throw new Error(r.error || 'Gestión no lo ha hecho');
          setTimeout(() => inv('refresh_inbox'), 1400);
          opts.onBlur && opts.onBlur();
          finish(r.done || 'Enviado a Gestión', a);
        } catch (e2) { cerr.textContent = e2.message; cerr.hidden = false; send.disabled = false; cancel.disabled = false; resized(); }
      };
      resized();
      if (p.available) setTimeout(() => ta.focus(), 0);
    };
    const doAct = (a, btn) => (a.confirm ? openConfirm(a, btn) : run(a, null, btn));
    const actLabel = (a) => (a.porque ? a.label + ' · ' + a.porque : a.label);
    if (questions.length) {
      for (const qn of questions) {
        const row = el('<div class="it-ask">' + svg('help', 13) + '<span class="it-ask-q"></span><span class="it-ask-a"></span></div>');
        row.querySelector('.it-ask-q').textContent = qn.text;
        for (const ans of qn.answers || []) {
          const b = el('<button type="button" class="opt"></button>');
          b.textContent = ans.label;
          b.title = ans.label + ' → ' + ans.action.label;
          b.onclick = (e) => { e.stopPropagation(); doAct(ans.action, b); };
          row.querySelector('.it-ask-a').append(b);
        }
        box.append(row);
      }
    }
    if (notice && (item.actions || []).some((a) => a.type)) {
      // Los que eligió la IA (o los de reserva), en orden: el primero es el principal; se ven 3 y el resto en «Más».
      // «Descartar» y «Ver por qué» siempre a la vista.
      const list = item.actions.filter((a) => !a.reply);
      const rest = list.filter((a) => a.id !== 'dismiss');
      const shown = rest.slice(0, 3), extra = rest.slice(3);
      shown.forEach((a, n) => {
        if (n === 0 && a.primary) {
          const b = el('<button class="btn primary" type="button"></button>');
          b.textContent = a.label; b.title = actLabel(a); b.setAttribute('aria-label', a.label);
          b.onclick = () => doAct(a, b);
          acts.append(b);
        } else { const b = labelBtn(a.icon || ACT_ICON[a.id] || 'arrow', a.label, () => doAct(a, b), 'soft'); b.title = actLabel(a); acts.append(b); }
      });
      if (extra.length) {
        const more = el('<div class="it-more" role="group" hidden></div>');
        more.setAttribute('aria-label', 'Más acciones');
        for (const a of extra) { const b = labelBtn(a.icon || ACT_ICON[a.id] || 'arrow', a.label, () => doAct(a, b), 'soft'); b.title = actLabel(a); more.append(b); }
        const mb = labelBtn('more', 'Más', () => {
          more.hidden = !more.hidden;
          mb.setAttribute('aria-expanded', String(!more.hidden));
          resized();
        }, 'soft');
        mb.setAttribute('aria-expanded', 'false');
        acts.append(mb);
        moreRow = more;
      }
      for (const a of list.filter((x) => x.id === 'dismiss')) { const b = labelBtn('x', a.label, () => run(a, null, b), 'ghost'); acts.append(b); }
    }
    let first = true;
    for (const a of notice && (item.actions || []).some((x) => x.type) ? [] : item.actions || []) {
      if (a.reply) continue;
      const main = a.primary && first;
      if (a.primary) first = false;
      if (notice && !main) { const b = labelBtn(ACT_ICON[a.id] || 'arrow', a.label, () => run(a, null, b), a.id === 'dismiss' ? 'ghost' : 'soft'); acts.append(b); continue; }
      if (compact && !main && !hasRedirect) { const b = iconBtn(ACT_ICON[a.id] || 'arrow', a.label, () => run(a, null, b)); acts.append(b); continue; }
      const b = el('<button class="btn" type="button"></button>');
      b.className = 'btn ' + (main ? 'primary' : a.redirect || !hasRedirect ? 'soft' : 'ghost');
      b.textContent = a.label;
      if (main) { b.title = a.label; b.setAttribute('aria-label', a.label); }
      b.onclick = a.redirect ? () => openRedirect(a, b) : Array.isArray(a.choices) && a.choices.length ? () => openChoices(a, b) : () => run(a, null, b);
      acts.append(b);
    }
    if (opts.later) {
      if (notice && compact) acts.append(labelBtn('clock', 'Posponer', opts.later));
      else if (compact) acts.append(iconBtn('clock', 'Posponer', opts.later));
      else { const b = el('<button class="btn ghost">Luego</button>'); b.onclick = opts.later; acts.append(b); }
    }
    if (compact) for (const x of opts.extra || []) if (x) acts.append(iconBtn(x.icon, x.title, x.run));
    if (opts.view !== false) {
      // Un aviso se abre en Teamit por su «Ver por qué»; lo demás, en su pantalla.
      const path = notice && item.id ? '#/bandeja/aviso/' + encodeURIComponent(item.id) : String(item.link || '').startsWith('#/') ? item.link : '#/avisos';
      const go = () => {
        if (notice && inApp() && typeof window.TM.handleGo === 'function' && window.TM.handleGo(path, item) === true) return;
        opts.view ? opts.view() : 0; inv('open_teamit', { path: '/' + path });
      };
      if (notice) acts.append(labelBtn('eye', 'Ver por qué', go, 'ghost'));
      else if (compact) acts.append(iconBtn('eye', 'Ver', go));
      else { const b = el('<button class="btn ghost">Ver</button>'); b.onclick = go; acts.append(b); }
    } else if (notice && opts.open) acts.append(labelBtn('eye', 'Ver por qué', () => opts.open(), 'ghost'));
    else if (compact && opts.open) acts.append(iconBtn('eye', 'Ver el detalle', () => opts.open()));
    if (acts.childNodes.length) foot.append(acts);
    if (foot.childNodes.length) box.append(foot);
    if (moreRow) box.append(moreRow);
    box.append(err);
    return box;
  }

  window.Inbox = { T, inv, api, esc, el, VERB, orb, ago, until, act, DONE, hue, render, lastUndo, glance, owner, firstSentence, clipWords, countdown, agoDays, parseDate, chipHtml, svg, SOURCES, originLine, rawDetails, redirectBox, REDIRECT_MAX, checkText, checkLine };
})();
