// Bandeja «Decidir y saber»: lo que hay que decidir arriba y, debajo, lo que conviene saber agrupado por temas. Funciones
// puras (sin DOM): las usa la pantalla (bandeja_a.js) y las prueban los tests. Cliente, persona y fechas salen de
// BandejaVistas.facets (bandeja_vistas.js).
//
//   systemOf(it, ctx)          'gestion' | 'correo' | 'teams' | 'calendario' | 'teamit': de dónde viene
//   needsDecision(it)          true si espera una decisión o una respuesta tuya («Decide tú»); si no, «Para que lo sepas»
//   topicOf(it, ctx)           el tema de lo informativo: proyectos | tickets | renovaciones | carga | correo | otros
//   urgencyOf(it, ctx)         'alta' (vencido, vence hoy o urgente) | 'media' (vence pronto) | 'baja'
//   matches(it, f, ctx)        f: { src, person, client } (claves; vacío = todo)
//   build(items, f, ctx)       { decide, topics: [{ key, label, items }], team: [{ key, label, items }], counts }
//   historyOf(it, w, ctx)      [{ at, when, text }]: lo que se sabe de su vida (lo vio, cambió, se pospuso, antes decía…)
//   primaryAction(list)        la acción recomendada de una lista (la principal, sin «Descartar»)
//   attendAction(it, list)     la que lo da por hecho (H en «Repasar»); dismissAction(list): la que lo descarta (D)
// ctx: { now, watch(id) → el aviso guardado de /api/watch (con su brief y su prueba) }.
(function () {
  const root = typeof window !== 'undefined' ? window : globalThis;
  const DAY = 86400000;
  const BV = () => root.BandejaVistas;
  const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

  /* ---------- de dónde viene ---------- */
  const SYSTEMS = [
    { key: 'gestion', label: 'Gestión', icon: 'ticket' },
    { key: 'correo', label: 'Correo', icon: 'mail' },
    { key: 'teams', label: 'Teams', icon: 'teams' },
    { key: 'calendario', label: 'Calendario', icon: 'calendar' },
    { key: 'teamit', label: 'Teamit', icon: 'inbox' },
  ];
  const SYSTEM = Object.fromEntries(SYSTEMS.map((s) => [s.key, s]));
  const BY_SOURCE = { gestion: 'gestion', outlook: 'correo', correo: 'correo', mail: 'correo', teams: 'teams', calendario: 'calendario', calendar: 'calendario' };
  const BY_EVIDENCE = { incidencia: 'gestion', tarea: 'gestion', proyecto: 'gestion', correo: 'correo', mensaje: 'teams', reunion: 'calendario' };
  const BY_TEMPLATE = { correo: 'correo', tickets: 'gestion', tecnicos: 'gestion', proyectos: 'gestion', reuniones: 'calendario' };

  // Las vigilancias que se ofrecen de serie (src/watch.js, WATCH_TEMPLATES), por su nombre; si se cambió, por sus palabras.
  const TEMPLATE_NAMES = { 'mi correo': 'correo', 'mis tickets': 'tickets', 'tickets de mi equipo': 'tecnicos', 'mis reuniones': 'reuniones', 'proyectos y tareas': 'proyectos' };
  function templateOf(it) {
    const n = fold(it && it.watch_name);
    if (!n) return '';
    if (TEMPLATE_NAMES[n]) return TEMPLATE_NAMES[n];
    if (/correo|mail|buzon/.test(n)) return 'correo';
    if (/reunion|calendario|agenda/.test(n)) return 'reuniones';
    if (/equipo|tecnic/.test(n)) return 'tecnicos';
    if (/proyect|tarea/.test(n)) return 'proyectos';
    if (/ticket|incidenc/.test(n)) return 'tickets';
    return '';
  }
  const evidenceOf = (it, ctx = {}) => {
    const w = it && ctx.watch ? ctx.watch(it.id) : null;
    const ev = w && w.brief && w.brief.evidence;
    return ev && typeof ev === 'object' ? ev : {};
  };
  const isAviso = (it) => it.kind === 'notice' || it.kind === 'meeting';

  function systemOf(it, ctx = {}) {
    const x = it || {};
    if (!isAviso(x)) return 'teamit';
    if (x.kind === 'meeting') return 'calendario';
    return BY_SOURCE[fold(x.source)] || BY_EVIDENCE[fold(evidenceOf(x, ctx).kind)] || BY_TEMPLATE[templateOf(x)] || 'teamit';
  }

  /* ---------- decidir o saber ---------- */
  // Lo que piden los agentes y Teamit siempre espera algo tuyo.
  const DECIDE_KINDS = new Set(['question', 'approval', 'change', 'vm', 'access', 'reauth', 'proposal', 'review', 'blocked']);
  // Los botones del catálogo que deciden algo (abrir, posponer, atendido y descartar no deciden nada).
  const DECISIVE = new Set(['toque', 'comentar', 'estado', 'asignar', 'agente', 'recordatorio', 'preguntar']);

  /** ¿Espera una decisión o una respuesta tuya? Si no, es para que lo sepas. */
  function needsDecision(it) {
    const x = it || {};
    if (x.kind === 'notice') {
      if (Array.isArray(x.questions) && x.questions.length) return true;
      if (x.severity === 'info') return false;
      if (x.severity === 'urgent') return true;
      if (String(x.decide || '').trim()) return true;
      const p = (Array.isArray(x.actions) ? x.actions : []).find((a) => a && a.type && a.type !== 'descartar');
      return !!(p && DECISIVE.has(p.type) && !p.fixed);
    }
    if (x.kind === 'meeting') return !!x.soon;
    if (DECIDE_KINDS.has(x.kind)) return true;
    return x.severity !== 'info';
  }

  /* ---------- temas de lo que conviene saber ---------- */
  const TOPICS = [
    ['proyectos', 'Proyectos que se quedan atrás'],
    ['tickets', 'Tickets viejos'],
    ['renovaciones', 'Renovaciones'],
    ['carga', 'Carga del equipo'],
    ['correo', 'Correo'],
    ['otros', 'Otros'],
  ];
  const TOPIC_LABEL = Object.fromEntries(TOPICS);
  const RENEW = /renovac|renovar|caduc|licencias? |suscripci|expira|vencimiento del contrato|contrato .*vence/;
  const LOAD = /\bcarga\b|reparto|repartir|descompens|sobrecarg|demasiad[oa]s (tickets|incidencias)|ningun ticket|sin tickets|\d+ tickets y /;
  const PROJECT = /proyecto|tareas? (vencid|bloquead|sin asignar|sin responsable)|hito/;
  /** Una categoría que traiga el aviso (si algún día la trae) manda sobre las palabras. */
  function topicOfCategory(c) {
    const k = fold(c);
    if (!k) return '';
    if (/renov|licenc|contrat/.test(k)) return 'renovaciones';
    if (/carga|equipo/.test(k)) return 'carga';
    if (/proyect|tarea/.test(k)) return 'proyectos';
    if (/ticket|incidenc/.test(k)) return 'tickets';
    if (/correo|mail/.test(k)) return 'correo';
    return '';
  }

  /** El tema, siempre el mismo para lo mismo: categoría, palabras clave, vigilancia de serie y de dónde viene. */
  function topicOf(it, ctx = {}) {
    const x = it || {};
    if (x.kind !== 'notice') return 'otros';
    const byCat = topicOfCategory(x.category);
    if (byCat) return byCat;
    const text = fold([x.title, x.tldr, x.ask, x.why].filter(Boolean).join(' · ')) + ' ';
    if (RENEW.test(text)) return 'renovaciones';
    if (LOAD.test(text)) return 'carga';
    const tpl = templateOf(x);
    const sys = systemOf(x, ctx);
    const ev = fold(evidenceOf(x, ctx).kind);
    if (tpl === 'correo' || sys === 'correo') return 'correo';
    if (tpl === 'proyectos' || ev === 'proyecto' || ev === 'tarea' || PROJECT.test(text)) return 'proyectos';
    if (tpl === 'tickets' || tpl === 'tecnicos' || sys === 'gestion' || ev === 'incidencia') return 'tickets';
    return 'otros';
  }

  /* ---------- urgencia: el punto de color ---------- */
  const URGENCY_RANK = { alta: 0, media: 1, baja: 2 };
  const SOON_DAYS = 3;
  const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  /** Rojo: vencido, vence hoy o urgente. Ámbar: vence en 3 días o menos, o pide atención sin fecha. Azul: lo demás. */
  function urgencyOf(it, ctx = {}) {
    const x = it || {};
    const now = ctx.now || Date.now();
    const f = BV().facets(x, ctx);
    if (x.severity === 'urgent' || f.bucket === 'vencido' || f.bucket === 'hoy') return 'alta';
    if (f.due != null) return Math.round((dayStart(f.due) - dayStart(now)) / DAY) <= SOON_DAYS ? 'media' : 'baja';
    if (x.kind === 'meeting') return x.soon ? 'media' : 'baja';
    return x.severity === 'info' ? 'baja' : 'media';
  }

  /* ---------- filtros ---------- */
  const emptyFilters = () => ({ src: '', person: '', client: '' });
  const isActive = (f) => !!(f && (f.src || f.person || f.client));
  function matches(it, f, ctx = {}) {
    if (!isActive(f)) return true;
    if (f.src && systemOf(it, ctx) !== f.src) return false;
    const x = BV().facets(it, ctx);
    if (f.person && x.personKey !== f.person) return false;
    if (f.client && x.clientKey !== f.client) return false;
    return true;
  }
  /** Los orígenes que hay, en orden fijo, con cuántos de cada uno (sin los del equipo). */
  function sources(items, ctx = {}) {
    const n = {};
    for (const it of items) { const s = systemOf(it, ctx); n[s] = (n[s] || 0) + 1; }
    return SYSTEMS.map((s) => ({ ...s, count: n[s.key] || 0 }));
  }

  /* ---------- montar la pantalla ---------- */
  const isTeam = (it) => !!it && it.scope === 'team';
  const created = (it) => Number(it.created_at) || 0;
  function sortDecide(list, ctx = {}) {
    const rank = new Map(list.map((it) => [it, URGENCY_RANK[urgencyOf(it, ctx)]]));
    const due = (it) => BV().facets(it, ctx).due;
    return list.slice().sort((a, b) => rank.get(a) - rank.get(b) || (due(a) == null) - (due(b) == null) || (due(a) != null && due(b) != null ? due(a) - due(b) : 0) || created(b) - created(a));
  }
  /** Lo del equipo (scope «team»), por persona: los que más tienen primero. */
  function teamGroups(items, ctx = {}) {
    const map = new Map();
    for (const it of items) {
      const x = BV().facets(it, ctx);
      if (!map.has(x.personKey)) map.set(x.personKey, { key: x.personKey, label: x.person, items: [] });
      map.get(x.personKey).items.push(it);
    }
    return [...map.values()].sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label, 'es'));
  }
  /**
   * Todo lo de la pantalla, ya filtrado: lo que decides (ordenado por urgencia y fecha), los temas de lo que conviene saber
   * (en su orden fijo, solo los que tienen algo) y lo del equipo aparte (nunca en «Decide tú» ni en los temas).
   */
  function build(items, f = emptyFilters(), ctx = {}) {
    const shown = (items || []).filter((it) => matches(it, f, ctx));
    const mine = shown.filter((it) => !isTeam(it));
    const team = shown.filter(isTeam);
    const decide = sortDecide(mine.filter(needsDecision), ctx);
    const per = new Map(TOPICS.map(([k]) => [k, []]));
    for (const it of mine) if (!needsDecision(it)) per.get(topicOf(it, ctx)).push(it);
    const topics = TOPICS.map(([key, label]) => ({ key, label, items: per.get(key).sort((a, b) => created(b) - created(a)) })).filter((t) => t.items.length);
    const info = topics.reduce((n, t) => n + t.items.length, 0);
    return { decide, topics, team: teamGroups(team, ctx), counts: { decide: decide.length, info, team: team.length, total: shown.length } };
  }

  /* ---------- historial ---------- */
  const two = (n) => String(n).padStart(2, '0');
  /** «Hoy 09:15», «Ayer 22:40», «9/12 17:02» o, sin hora, «9/12». */
  function whenLabel(at, now, dateOnly = false) {
    const d = new Date(at);
    const diff = Math.round((dayStart(now) - dayStart(at)) / DAY);
    const hm = dateOnly ? '' : ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
    if (diff === 0) return dateOnly ? 'Hoy' : 'Hoy' + hm;
    if (diff === 1) return dateOnly ? 'Ayer' : 'Ayer' + hm;
    return d.getDate() + '/' + (d.getMonth() + 1) + hm;
  }
  const isoDay = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : null; };
  const EVIDENCE_TEXT = {
    correo: (ev) => 'Llegó el correo' + (ev.from ? ' de ' + ev.from : ''),
    mensaje: (ev) => 'Mensaje' + (ev.from ? ' de ' + ev.from : '') + ' en Teams',
    incidencia: (ev) => 'Se abrió la incidencia' + (ev.ref ? ' #' + String(ev.ref).replace(/^#/, '') : '') + (ev.from ? ' (' + ev.from + ')' : ''),
    proyecto: (ev) => 'Último dato del proyecto' + (ev.ref ? ' #' + String(ev.ref).replace(/^#/, '') : ''),
    tarea: () => 'Fecha de la tarea',
    reunion: () => 'Se convocó la reunión',
  };
  const changesText = (list) => list.map((c) => c.field + ' ' + c.from + ' → ' + c.to).join(' · ');
  /**
   * La vida del aviso con lo que hay guardado: cuándo pasó en su origen, cuándo lo vio la vigilancia, lo que cambió al
   * comprobarlo, si se pospuso y volvió, si se puso al día (y qué decía antes) y cómo acabó. Del más antiguo al último.
   */
  function historyOf(it, w, ctx = {}) {
    const x = it || {};
    const now = ctx.now || Date.now();
    const src = w || {};
    const b = (src.brief && typeof src.brief === 'object' ? src.brief : null) || {};
    const out = [];
    const add = (at, text, dateOnly = false) => { if (at != null && Number.isFinite(at) && text) out.push({ at, when: whenLabel(at, now, dateOnly), text, dateOnly }); };
    if (!isAviso(x) && !w) {
      add(created(x), x.kind === 'reminder' ? 'Llegó la hora del recordatorio' : 'Llegó a tu bandeja');
      return out;
    }
    const ev = b.evidence && typeof b.evidence === 'object' ? b.evidence : {};
    const evAt = isoDay(ev.at);
    if (evAt != null) add(evAt, (EVIDENCE_TEXT[fold(ev.kind)] || (() => 'Pasó en su origen'))(ev), true);
    const since = isoDay(b.since || x.since);
    if (since != null && (evAt == null || dayStart(since) !== dayStart(evAt))) add(since, 'Pendiente desde entonces', true);
    const seenAt = Number(src.created_at) || created(x);
    add(seenAt, 'La vigilancia' + (x.watch_name || src.watch_name ? ' «' + (x.watch_name || src.watch_name) + '»' : '') + ' lo detectó');
    const refreshed = Number(src.refreshed_at) || null;
    const before = (b.before && typeof b.before === 'object' ? b.before : null) || (x.before && typeof x.before === 'object' ? x.before : null);
    if (refreshed) add(refreshed, before && before.title ? 'Se puso al día. Antes decía: «' + before.title + '»' : 'Se puso al día lo que dice');
    else if (before && before.title) add(seenAt + 1, 'Antes decía: «' + before.title + '»');
    const snoozes = Number(src.snooze_count) || 0;
    if (src.reminded_at) add(Number(src.reminded_at), 'Volvió después de posponerlo' + (snoozes > 1 ? ' (' + snoozes + ' veces)' : ''));
    else if (snoozes) add(seenAt + 2, 'Se pospuso ' + (snoozes === 1 ? 'una vez' : snoozes + ' veces'));
    if (src.snoozed_until && src.snoozed_until > now) add(Number(src.snoozed_until), 'Vuelve a pendientes');
    const check = x.check || (src.checked_at ? { at: src.checked_at, state: src.check_state, changes: src.check_changes || [], note: src.check_note } : null);
    if (check && check.at && !/^Sin origen/.test(check.note || '')) {
      const ch = Array.isArray(check.changes) ? check.changes : [];
      add(Number(check.at), check.state === 'error' ? 'No se pudo comprobar' + (check.note ? ': ' + check.note : '')
        : ch.length ? 'Comprobado: cambió ' + changesText(ch) : 'Comprobado: sigue igual');
    }
    if (src.status === 'resolved' && src.resolved_at) add(Number(src.resolved_at), (src.resolved_reason || 'Se resolvió solo') + (src.check_note ? ': ' + src.check_note : ''));
    else if (src.decided_at && (src.status === 'accepted' || src.status === 'dismissed')) add(Number(src.decided_at), src.status === 'dismissed' ? 'Descartado' : 'Atendido');
    return out.sort((p, q) => p.at - q.at);
  }

  /* ---------- acciones ---------- */
  /** La acción recomendada: la marcada como principal; si no, la primera que no sea descartar ni posponer («Luego» ya está). */
  function primaryAction(list) {
    const acts = (Array.isArray(list) ? list : []).filter((a) => a && !a.later && a.type !== 'descartar' && a.type !== 'posponer' && a.id !== 'dismiss' && a.id !== 'snooze');
    return acts.find((a) => a.primary) || acts[0] || null;
  }
  /** La que lo da por hecho sin más (H): atendido en los avisos, «Listo» en las reuniones, «Hecho» en los recordatorios. */
  function attendAction(it, list) {
    const acts = Array.isArray(list) ? list : [];
    if (it.kind === 'notice') return acts.find((a) => a.type === 'atendido') || acts.find((a) => a.id === 'accept' && !(a.agents || []).length) || null;
    if (it.kind === 'meeting') return acts.find((a) => a.id === 'dismiss') || null;
    if (it.kind === 'reminder') return acts.find((a) => a.id === 'complete') || null;
    return null;
  }
  const dismissAction = (list) => (Array.isArray(list) ? list : []).find((a) => a && (a.type === 'descartar' || a.id === 'dismiss')) || null;
  /** ¿Pide algo antes de hacerse (texto, confirmación, elegir)? Entonces se abre su flujo, nunca se hace sola. */
  const needsFlow = (a) => !!(a && (a.reply || a.redirect || a.confirm || a.type === 'asignar' || (Array.isArray(a.choices) && a.choices.length)));

  root.BandejaA = {
    SYSTEMS, SYSTEM, TOPICS, TOPIC_LABEL, URGENCY_RANK, DECISIVE,
    templateOf, systemOf, needsDecision, topicOf, urgencyOf, emptyFilters, isActive, matches, sources, sortDecide, teamGroups, build,
    whenLabel, historyOf, primaryAction, attendAction, dismissAction, needsFlow, isTeam,
  };
})();
