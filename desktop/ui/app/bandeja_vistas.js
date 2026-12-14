// Bandeja más digerible: de cada elemento, su cliente, su persona, su tipo, su urgencia y su fecha; y con eso, agrupar,
// ordenar, filtrar y contar. Funciones puras (sin DOM): las usa la Bandeja (bandeja_a_model.js y bandeja_a.js) y las prueban los tests.
//
//   facets(item, ctx)            { client, clientKey, person, personKey, type, typeKey, sev, rank, due, bucket, overdue, text }
//   groupItems(items, by, ctx)   [{ key, label, items, counts: { urgent, normal, info }, fallback }] ordenados
//   sortItems(items, ctx)        urgencia, luego lo vencido y lo que vence antes, luego lo más nuevo
//   filterItems(items, f, ctx)   f: { q, clients[], people[], types[], sev[], overdue, today }
//   options(items, dim, ctx)     [{ key, label, count }] para los selectores (cliente, persona, tipo, sev)
//   summary(items, ctx)          { total, urgent, overdue, today, clients: top, people: top }
// ctx: { now }. Lo que no se sabe va a «Sin cliente», «Sin persona» u «Otros».
(function () {
  const root = typeof window !== 'undefined' ? window : globalThis;
  const DAY = 86400000;
  const NONE = '~';
  const SEV_RANK = { urgent: 0, normal: 1, info: 2 };
  const SEV_LABEL = { urgent: 'Urgente', normal: 'Atención', info: 'Para saber' };
  const FALLBACK = { client: 'Sin cliente', person: 'Sin persona', type: 'Otros' };
  // El tipo de lo que no viene de una vigilancia: el de su pestaña.
  const KIND_TYPE = {
    question: 'Te preguntan', tool_gap: 'Decisiones', approval: 'Decisiones', change: 'Decisiones', vm: 'Decisiones', access: 'Decisiones', reauth: 'Decisiones', proposal: 'Decisiones',
    review: 'Para revisar', blocked: 'Para revisar', learned: 'Para revisar', reminder: 'Recordatorios', time: 'Mi tiempo', meeting: 'Reuniones',
  };
  // Quien lo pide es la persona solo en lo que piden los agentes (en los avisos, quien pide es siempre el IT Manager).
  const AGENT_KINDS = new Set(['question', 'approval', 'change', 'vm', 'access', 'review', 'blocked', 'tool_gap']);
  const NOT_PEOPLE = new Set(['it-manager', 'teamit', 'reminder']);
  const BUCKETS = [['vencido', 'Vencido'], ['hoy', 'Hoy'], ['proximos', 'Próximos días'], ['sin', 'Sin fecha']];
  // Lo que ofrece el selector «Agrupar» (Urgencia también agrupa, pero la urgencia ya se ve en el punto y en el orden).
  const GROUP_BY = [['cliente', 'Por cliente'], ['persona', 'Por persona'], ['tipo', 'Por tipo'], ['fecha', 'Por fecha'], ['none', 'Sin agrupar']];

  const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9ñ@.&+]+/g, ' ').trim();
  const clean = (s, max = 60) => {
    const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
    return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
  };
  const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

  /** «Marco Robles · IMB Grup» o «Marco Robles (IMB Grup)» → persona y empresa (como splitWho de src/watch_why.js). */
  function splitWho(who) {
    const parts = clean(who, 160).split(/\s+[·|—–-]\s+|\s*\(\s*|\s*\)\s*$/).map((x) => x.trim()).filter(Boolean);
    return { person: parts[0] || '', company: parts[1] || '' };
  }

  /** AAAA-MM-DD (o «12/12», «12 de diciembre»… con Inbox) → el día a las 00:00 locales. */
  function parseDay(v, now) {
    if (typeof v !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v.trim());
    if (m) { const d = new Date(+m[1], +m[2] - 1, +m[3]); return isNaN(d) ? null : d.getTime(); }
    const I = root.Inbox;
    return I && typeof I.parseDate === 'function' ? I.parseDate(v, now) : null;
  }

  /** La fecha que manda: la hora de la reunión, la del recordatorio, la fecha límite o la que diga el texto. */
  function dueOf(it, now) {
    if (it.kind === 'meeting' && it.starts_at) return it.starts_at;
    if (it.kind === 'reminder' && it.due_at) return it.due_at;
    const d = parseDay(it.due, now);
    if (d != null) return d;
    for (const f of Array.isArray(it.facts) ? it.facts : []) {
      if (f && f.kind === 'deadline') { const t = parseDay(String(f.value || ''), now); if (t != null) return t; }
    }
    const I = root.Inbox;
    if (I && typeof I.glance === 'function' && (it.kind === 'notice' || it.kind === 'review' || it.kind === 'blocked')) {
      try { const g = I.glance(it, now); if (g && g.dates && g.dates.due != null) return g.dates.due; } catch { /* sin fecha */ }
    }
    return null;
  }

  /** Vencido · Hoy · Próximos días · Sin fecha. */
  function bucketOf(due, now) {
    if (due == null) return 'sin';
    const today = dayStart(now);
    const d = dayStart(due);
    if (d < today) return 'vencido';
    if (d === today) return 'hoy';
    return 'proximos';
  }

  const cache = new WeakMap();
  /** Cliente, persona, tipo, urgencia y fecha de un elemento de /api/inbox. */
  function facets(item, ctx = {}) {
    const it = item || {};
    const now = ctx.now || Date.now();
    const hit = cache.get(it);
    if (hit && hit.now === now) return hit.f;
    const split = splitWho(it.from);
    const origin = it.origin && typeof it.origin === 'object' ? it.origin : {};
    // Cliente: el que dijo la revisión, la empresa de «Persona · Empresa», el de su origen (cambios) o el del recordatorio.
    const client = clean(it.client) || clean(split.company) || clean(origin.client);
    // Persona: de quién es (asignada a ti o a otra persona); si no se sabe, quien envió o abrió lo que se vio; en lo que
    // piden los agentes, el agente.
    let person = '', mine = false, agent = false;
    if (it.mine === true) { person = 'Tú'; mine = true; }
    else if (clean(it.owner)) person = clean(it.owner);
    else if (clean(it.person)) person = clean(it.person);
    else if (split.person) person = clean(split.person);
    else if (AGENT_KINDS.has(it.kind) && it.who && it.who.name && !NOT_PEOPLE.has(it.who.id)) { person = clean(it.who.name); agent = true; }
    // Tipo: la vigilancia que lo vio o, si no viene de una, el de su pestaña.
    const watch = it.kind === 'notice' || it.kind === 'meeting' ? clean(it.watch_name, 80) : '';
    const type = watch || KIND_TYPE[it.kind] || '';
    const sev = SEV_RANK[it.severity] != null ? it.severity : 'normal';
    const due = dueOf(it, now);
    const bucket = bucketOf(due, now);
    const f = {
      client: client || FALLBACK.client, clientKey: client ? fold(client) : NONE,
      person: person || FALLBACK.person, personKey: mine ? '@me' : person ? fold(person) : NONE, mine, agent,
      type: type || FALLBACK.type, typeKey: type ? fold(type) : NONE,
      sev, rank: SEV_RANK[sev], due, bucket, overdue: bucket === 'vencido' && it.kind !== 'meeting',
      text: fold([it.title, client, person, type, it.from, it.tldr, it.ask, it.body, it.why, it.context].filter(Boolean).join(' ')),
    };
    cache.set(it, { now, f });
    return f;
  }

  const created = (it) => Number(it.created_at) || 0;
  /** Urgencia; luego lo vencido y lo que vence antes (lo que no tiene fecha, después); luego lo más nuevo. */
  function sortItems(items, ctx = {}) {
    return items.slice().sort((a, b) => {
      const fa = facets(a, ctx), fb = facets(b, ctx);
      return fa.rank - fb.rank || (fa.due == null) - (fb.due == null) || (fa.due != null && fb.due != null ? fa.due - fb.due : 0) || created(b) - created(a);
    });
  }

  const DIM = {
    cliente: (f) => [f.clientKey, f.client], persona: (f) => [f.personKey, f.person], tipo: (f) => [f.typeKey, f.type],
    urgencia: (f) => [f.sev, SEV_LABEL[f.sev]], fecha: (f) => [f.bucket, BUCKETS.find((b) => b[0] === f.bucket)[1]],
  };
  const FIXED = { urgencia: ['urgent', 'normal', 'info'], fecha: BUCKETS.map((b) => b[0]) };

  /** Agrupa: cada grupo con su nombre, sus elementos (ordenados) y cuántos hay de cada urgencia. */
  function groupItems(items, by, ctx = {}) {
    const sorted = sortItems(items, ctx);
    if (!DIM[by]) return [{ key: 'all', label: 'Todo', items: sorted, counts: countSev(sorted, ctx), fallback: false }];
    const map = new Map();
    for (const it of sorted) {
      const [key, label] = DIM[by](facets(it, ctx));
      if (!map.has(key)) map.set(key, { key, label, items: [], fallback: key === NONE });
      map.get(key).items.push(it);
    }
    const groups = [...map.values()];
    for (const g of groups) g.counts = countSev(g.items, ctx);
    if (FIXED[by]) return groups.sort((a, b) => FIXED[by].indexOf(a.key) - FIXED[by].indexOf(b.key));
    // Primero lo más urgente, luego el que más tiene; «Sin cliente» y compañía, al final.
    const best = (g) => (g.counts.urgent ? 0 : g.counts.normal ? 1 : 2);
    return groups.sort((a, b) => a.fallback - b.fallback || best(a) - best(b) || b.counts.urgent - a.counts.urgent || b.items.length - a.items.length || a.label.localeCompare(b.label, 'es'));
  }
  function countSev(items, ctx) {
    const c = { urgent: 0, normal: 0, info: 0, overdue: 0 };
    for (const it of items) { const f = facets(it, ctx); c[f.sev] += 1; if (f.overdue) c.overdue += 1; }
    return c;
  }

  const emptyFilters = () => ({ q: '', clients: [], people: [], types: [], sev: [], overdue: false, today: false });
  const isActive = (f) => !!f && !!(String(f.q || '').trim() || (f.clients || []).length || (f.people || []).length || (f.types || []).length || (f.sev || []).length || f.overdue || f.today);
  /** Todos los filtros a la vez (dentro de cada uno, cualquiera de los elegidos). */
  function filterItems(items, f, ctx = {}) {
    if (!isActive(f)) return items.slice();
    const words = fold(f.q).split(' ').filter(Boolean);
    const set = (a) => (Array.isArray(a) && a.length ? new Set(a) : null);
    const cl = set(f.clients), pe = set(f.people), ty = set(f.types), sv = set(f.sev);
    return items.filter((it) => {
      const x = facets(it, ctx);
      if (cl && !cl.has(x.clientKey)) return false;
      if (pe && !pe.has(x.personKey)) return false;
      if (ty && !ty.has(x.typeKey)) return false;
      if (sv && !sv.has(x.sev)) return false;
      if (f.overdue && !x.overdue) return false;
      if (f.today && x.bucket !== 'hoy') return false;
      return words.every((w) => x.text.includes(w));
    });
  }

  /** Las opciones de un selector, con cuántos hay: las más cargadas primero, lo «Sin …» al final. */
  function options(items, dim, ctx = {}) {
    const pick = { clients: DIM.cliente, people: DIM.persona, types: DIM.tipo, sev: DIM.urgencia }[dim];
    if (!pick) return [];
    const map = new Map();
    for (const it of items) {
      const [key, label] = pick(facets(it, ctx));
      const o = map.get(key) || { key, label, count: 0 };
      o.count += 1;
      map.set(key, o);
    }
    const list = [...map.values()];
    if (dim === 'sev') return list.sort((a, b) => SEV_RANK[a.key] - SEV_RANK[b.key]);
    return list.sort((a, b) => (a.key === NONE) - (b.key === NONE) || b.count - a.count || a.label.localeCompare(b.label, 'es'));
  }

  /** ¿Dónde está la carga? Los clientes y las personas con más, lo vencido y lo urgente. Solo datos. */
  function summary(items, ctx = {}, top = 3) {
    const real = (o) => o.key !== NONE;
    return {
      clients: options(items, 'clients', ctx).filter(real).slice(0, top),
      people: options(items, 'people', ctx).filter(real).slice(0, top),
      overdue: items.filter((it) => facets(it, ctx).overdue).length,
      urgent: items.filter((it) => facets(it, ctx).sev === 'urgent').length,
      today: items.filter((it) => facets(it, ctx).bucket === 'hoy').length,
      total: items.length,
    };
  }

  root.BandejaVistas = {
    NONE, FALLBACK, SEV_LABEL, BUCKETS, GROUP_BY, fold, splitWho, facets, dueOf, bucketOf, sortItems, groupItems, filterItems, options, summary, emptyFilters, isActive,
  };
})();
