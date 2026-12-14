// «El Manager digiere»: qué se hace con cada aviso, en código y sin modelo. Sin efectos: lo aplica src/manager.js.
//
// Cada aviso cae en una de cinco clases:
//   act      → lo resuelve el Manager solo: ya lo investigó, lo vigila, prepara el borrador o el recordatorio. Se anota.
//   delegate → lo encarga a un agente del equipo (crea la tarea, la asigna y la pone en cola). Nunca «¿lo paso a X?».
//   batch    → necesita escribir en Gestión: va a la «Propuesta de hoy», una sola lista que la persona aprueba de una vez.
//   inform   → solo una línea en el «Parte del día».
//   decide   → una decisión de verdad de la persona: con la recomendación ya elegida y las alternativas.
//
// El orden (la primera que encaja):
//   1. Lo sensible (credenciales, cambios en el tenant) siempre lo decide la persona, nunca se aprueba solo.
//   2. Lo crítico (seguridad, un servicio caído ahora, un plazo de SLA que vence hoy) de la persona: decide e interrumpe.
//      Lo crítico de otra persona se encarga a un agente o se informa (nunca es una decisión suya).
//   3. Una regla aprendida y activa («Cómo actúo yo») para esa situación y cliente: se aplica tal cual.
//   4. El modo de la vigilancia o del cliente («Qué vigilo»): «Pregúntame» → decide; «Solo resumen» → inform.
//   5. Lo de otra persona: un toque en Gestión (propuesta) si hay incidencia; si no, una línea del parte.
//   6. Según la situación (abajo).

export const CLASSES = ['act', 'delegate', 'batch', 'inform', 'decide'];
export const CLASS_LABELS = {
  act: 'Lo resuelve el Manager', delegate: 'Lo encarga a un agente', batch: 'Propuesta para Gestión', inform: 'Solo en el parte', decide: 'Lo decides tú',
};
export const MODES = ['act', 'summary', 'ask', 'off'];
export const MODE_LABELS = {
  act: { label: 'Actúa y me informa', hint: 'El Manager hace lo que puede solo y te lo cuenta en el parte.' },
  summary: { label: 'Solo resumen', hint: 'Nada de decisiones: una línea en el parte.' },
  ask: { label: 'Pregúntame', hint: 'Te lo pregunta, con su recomendación ya elegida.' },
  off: { label: 'Apagado', hint: 'No se revisa.' },
};

export const SITUATIONS = {
  seguridad: 'Seguridad', caida: 'Servicio caído', sensible: 'Credenciales o cambios en el tenant', estrategia: 'Decisión de fondo',
  reasignar: 'Asignar o reasignar', planificar: 'Planificar o estimar', cerrar: 'Cerrar o cambiar de estado', contactar: 'Contactar o dar seguimiento',
  carga: 'Carga del equipo', clasificacion: 'Mal clasificado', plazo: 'Plazos y vencimientos', parado: 'Parado o bloqueado',
  documentar: 'Documentar', reunion: 'Reuniones', otro: 'Otros',
};

export const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const briefOf = (item) => {
  let b = item?.brief;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  return isObj(b) ? b : {};
};

// Lo que se lee de cada aviso para saber de qué va: el título, la pregunta, lo que piden y lo que propone.
const textOf = (item, b = briefOf(item)) => fold([item.title, b.decide, b.ask, b.action, b.tldr].filter(Boolean).join(' · '));

const RX = {
  sensible: /credencial|contrasen|password|secreto|clave de api|\btoken\b|snmp|admin(istrador)? global|(cambi|modific|escrib|configur|borr|migr)\w* .{0,30}\btenant\b|auto-?renew|cancel(o|ar|amos) (el|la) (auto|renov)/,
  seguridad: /phishing|suplantaci|cve-|vulnerab|malware|ransom|brecha|intrusi|cuenta comprometida|ataque|correo sospechoso|filtraci/,
  caida: /caid[oa]s?\b|\bdown\b|sin (internet|red|servicio|conexion)|no (arranca|funciona)\b|offline|desconectad|sin monitorizaci|parada del servicio/,
  estrategia: /a[uú]n (es )?necesari|sigue siendo necesari|proyecto muerto|cliente activo|se retoma|retomamos|reactiv|descart|se cancela|replante|vale la pena|azure o |o seguir en|qu[eé] (trabajo )?incluir|qu[eé] hay que hacer|prioridad m[aá]xima|priorizamos|respondemos o/,
  reasignar: /reasign|\basign(o|a|amos|ar|as|arlo|arla)\b|lo paso a|paso a (admin|sysadmin|soporte|redes|seguridad|finops)|repart|redistribu|qui[eé]n (coge|asum|se encarga)|delega|necesita soporte|puede hacerlo solo/,
  planificar: /planific|planeamos|estimar|sin estimar|en fases|sin tareas|sin fecha (limite|fin)|replanific/,
  cerrar: /\bcierr[ao]\b|\bcerrar\b|cierre\b|mover? (el )?estado|mueve estado|da(r|mos)? por cerrad|formaliza/,
  contactar: /contact|llam(a|o|amos|ar)\b|recordatorio al cliente|reenvi|escrib(o|imos|ir) al cliente|seguimiento|presion|pedimos|avis(a|o|amos|ar) al cliente|hablamos con|respond(o|er|emos)|aprobaci[oó]n (del )?cliente|confirm(o|ar|amos)/,
  carga: /\bcarga\b|sobrecarga|desequilibr|acapar|crisis de carga|\d+\s*tickets (activos|abiertos|urgentes|acumulados)/,
  clasificacion: /mal clasific|sin clasificar|clasificaci[oó]n (masiva|de (los )?tickets)|limpieza de clasific|sin prioridad|priority ?= ?none|sin tipo de actuaci|ni tipo de actuaci|prioridad vac/,
  plazo: /\bvence|vencid|plazo|fecha (de )?cierre|pr[oó]rroga|extend|deadline|overrun|horas quemadas|caducan?/,
  parado: /parad[oa]|sin (avanzar|mover|moverse|respuesta|responder)|bloquead|esperando|atascad/,
  documentar: /document|registr(o|ar|amos)/,
};
const ORDER = ['sensible', 'seguridad', 'caida', 'estrategia', 'carga', 'clasificacion', 'reasignar', 'planificar', 'cerrar', 'contactar', 'plazo', 'parado', 'documentar'];

/** La situación de un aviso (una clave de SITUATIONS). */
export function situationOf(item) {
  const b = briefOf(item);
  if (b.starts_at || b.source === 'calendario' || b.evidence?.kind === 'reunion') return 'reunion';
  const t = textOf(item, b);
  for (const k of ORDER) if (RX[k].test(t)) return k;
  return 'otro';
}

// «Hace 40 días», «desde nov 2024», «1 año»: lo que lleva así mucho tiempo no es una emergencia de ahora.
const STALE = /\b([3-9]|\d{2,})\s*d[ií]as\b|\bmeses\b|\ba[nñ]os?\b|desde (hace|ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic)/;
const TODAY = /\bhoy\b|vence hoy|vencen hoy|cierra hoy|en curso|ahora mismo/;
const SLA = /\bsla\b/;

/** ¿Es crítico? Seguridad, un servicio caído ahora mismo o un plazo de SLA de un cliente que vence hoy. */
export function isCritical(item, now = Date.now()) {
  const b = briefOf(item);
  const t = textOf(item, b);
  const stale = STALE.test(t);
  if (RX.seguridad.test(t) && !stale) return true;
  if (RX.caida.test(t) && !stale && item.severity === 'urgent') return true;
  const today = new Date(now).toISOString().slice(0, 10);
  if (SLA.test(t) && (TODAY.test(t) || b.due === today) && item.severity === 'urgent') return true;
  return false;
}

const sameName = (a, b) => { const x = fold(a); const y = fold(b); return !!x && !!y && (x === y || x.split(' ').slice(0, 2).join(' ') === y.split(' ').slice(0, 2).join(' ')); };

/**
 * De quién es: 'mine' (de la persona), 'other' (de otra persona o del equipo entero) o 'unknown'.
 * ctx: { selves: [cómo aparece la persona], people: [nombres del equipo humano] }. Lo que dice el modelo («owner_kind: user»)
 * no basta: si el responsable tiene nombre y no es la persona, es de otra persona.
 */
export function whose(item, { selves = [], people = [] } = {}) {
  const b = briefOf(item);
  if (b.owner && selves.length) {
    const owners = String(b.owner).split(/\s*(?:,|\+|\by\b|&|\/)\s*/).filter(Boolean);
    if (owners.some((o) => selves.some((s) => sameName(o, s)))) return 'mine';
    return 'other';
  }
  if (b.mine === false || b.owner_kind === 'other' || b.about_team === true) return 'other';
  // «Daniel Díez: 11 tickets…», «Sara Dongvani: ticket parado»: el aviso habla de otra persona del equipo.
  const head = fold(String(item.title ?? '').split(/[:—–-]/)[0]);
  const others = people.filter((p) => !selves.some((s) => sameName(p, s)));
  if (head && others.some((p) => head === fold(p) || head.startsWith(fold(p)))) return 'other';
  if (b.mine === true || b.owner_kind === 'user' || b.to_me === true) return 'mine';
  return 'unknown';
}

// Los agentes por cómo se les nombra en los avisos («¿lo paso a Admin M365?», «asigno a N2»).
const AGENT_ALIASES = [
  ['m365', /admin(istrador)? m365|soporte m365|admin m365|m365 admin|entra id/],
  ['sysadmin', /sysadmin|administrador de sistemas/],
  ['soporte-n2', /\bn2\b|soporte n2|nivel 2/],
  ['soporte-n1', /\bn1\b|soporte n1|nivel 1/],
  ['redes', /\bredes\b/],
  ['seguridad', /(a|al|para) seguridad|analista de seguridad|\bsoc\b/],
  ['finops', /finops/],
  ['backups-monitor', /backups?\b|monitorizaci/],
  ['docs', /documentaci[oó]n t[eé]cnica|\bdocs\b/],
];
export const DEFAULT_DELEGATE = 'service-desk-lead';
const BY_SITUATION = { planificar: DEFAULT_DELEGATE, reasignar: DEFAULT_DELEGATE, documentar: 'docs', seguridad: 'seguridad', caida: 'sysadmin' };

/** A qué agente se encarga: el que nombra el aviso, el de sus tareas propuestas o el de la situación. ctx.agents: Set de ids. */
export function delegateTarget(item, situation, { agents = null } = {}) {
  const ok = (id) => !!id && (!agents || agents.has(id));
  const tickets = Array.isArray(item.tickets) ? item.tickets : (() => { try { return JSON.parse(item.tickets || '[]'); } catch { return []; } })();
  const fromTickets = tickets.map((t) => t?.assignee_id).find(ok);
  if (fromTickets) return fromTickets;
  const t = textOf(item);
  for (const [id, rx] of AGENT_ALIASES) if (rx.test(t) && ok(id)) return id;
  const def = BY_SITUATION[situation];
  return ok(def) ? def : null;
}

/** ¿Se puede escribir en Gestión sobre este aviso? (hay una incidencia con número) */
export const gestionRefOf = (item) => {
  const b = briefOf(item);
  if (b.check?.kind === 'incidencia' && b.check.ref) return String(b.check.ref);
  const m = /\/ticket\/(\d+)/.exec(String(b.link || b.evidence?.link || ''));
  return m ? m[1] : null;
};

/**
 * Clasifica un aviso. ctx: { selves, people, agents (Set), mode (de la vigilancia o del cliente), rule (regla activa que
 * encaja: { id, action }), now }. Devuelve { triage, situation, owner, critical, reason, by, agent?, rule_id? }.
 */
export function triageItem(item, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const situation = situationOf(item);
  const owner = whose(item, ctx);
  const critical = isCritical(item, now);
  const ref = gestionRefOf(item);
  const out = (triage, reason, by = 'politica', extra = {}) => ({ triage, situation, owner, critical, reason, by, ...extra });
  const delegate = (reason, by) => {
    const agent = delegateTarget(item, situation, ctx);
    return agent ? out('delegate', reason, by, { agent }) : null;
  };

  // 1. Lo sensible, siempre la persona (nunca se aprueba solo: credenciales, cambios en el tenant).
  if (situation === 'sensible') return out('decide', 'Toca credenciales o el tenant: eso lo decides tú', 'politica');
  // 2. Lo crítico.
  if (critical) {
    // De otra persona: arriba del parte, pero no es una decisión tuya.
    if (owner === 'other') return out('inform', 'Crítico pero de otra persona: arriba del parte', 'politica');
    return out('decide', 'Crítico: seguridad, servicio caído o un plazo de SLA que vence hoy', 'politica');
  }
  // 3. Lo que ya le has enseñado (con su explicación).
  if (ctx.rule && CLASSES.includes(ctx.rule.action)) {
    const r = ctx.rule;
    const why = r.explanation ? `Me lo enseñaste: ${r.explanation}` : 'Me enseñaste a hacerlo así';
    const extra = { rule_id: r.id, rule_state: r.state };
    if (r.action === 'delegate') {
      const agent = r.agent && (!ctx.agents || ctx.agents.has(r.agent)) ? r.agent : delegateTarget(item, situation, ctx);
      return agent ? out('delegate', why, 'regla', { ...extra, agent }) : out('act', why, 'regla', extra);
    }
    if (r.action === 'batch' && !ref) return out('act', why, 'regla', extra);
    return out(r.action, why, 'regla', extra);
  }
  // 4. El modo elegido en «Qué vigilo».
  if (ctx.mode === 'ask') return out('decide', 'Pediste que te lo preguntara', 'modo');
  if (ctx.mode === 'summary' || ctx.mode === 'off') return out('inform', 'Pediste solo el resumen', 'modo');
  // 5. Lo de otra persona nunca es una decisión tuya.
  if (owner === 'other') {
    if (ref && ['cerrar', 'contactar', 'plazo', 'parado', 'planificar'].includes(situation)) return out('batch', 'Es de otra persona: le doy el toque en Gestión si lo apruebas', 'politica');
    return out('inform', 'Es de otra persona: te lo cuento en el parte', 'politica');
  }
  // 6. Según la situación.
  switch (situation) {
    case 'reunion': return out('inform', 'Te preparo la reunión; nada que decidir', 'politica');
    case 'carga': case 'clasificacion': return out('inform', 'Es del equipo: una línea en el parte', 'politica');
    case 'estrategia': return out('decide', 'Es una decisión de fondo: solo tú', 'politica');
    case 'reasignar': case 'planificar': case 'documentar': case 'seguridad':
      return delegate('Lo preparo con un agente; nada cambia sin tu visto bueno', 'politica') ?? out('act', 'Lo reviso y te lo cuento', 'politica');
    case 'caida': return out('act', 'Ya está investigado y lo sigo vigilando', 'politica');
    case 'cerrar': return ref ? out('batch', 'Cambiar el estado en Gestión: en la propuesta de hoy', 'politica') : out('decide', 'Cerrar un proyecto lo decides tú', 'politica');
    case 'contactar': return ref ? out('batch', 'El comentario en Gestión va en la propuesta de hoy', 'politica') : out('act', 'Te dejo el borrador preparado', 'politica');
    case 'plazo': return item.severity === 'urgent' && owner === 'mine' ? out('decide', 'Un plazo tuyo ya vencido o a punto', 'politica') : out('act', 'Lo vigilo y te lo recuerdo', 'politica');
    case 'parado': return out('act', 'Lo sigo y te lo recuerdo', 'politica');
    default:
      return item.severity === 'urgent' && owner === 'mine' ? out('decide', 'Urgente y tuyo', 'politica') : out('act', 'Revisado: lo sigo vigilando', 'politica');
  }
}

/** Lo que la persona eligió en un aviso, como clase (para aprender «Cómo actúo yo»). null: no enseña nada (posponer, abrir). */
export function choiceClass(choice) {
  switch (choice) {
    case 'dismiss': case 'descartar': return 'inform';
    case 'atendido': return 'act';
    case 'agent': case 'agente': case 'asignar': case 'person': return 'delegate';
    case 'toque': case 'comentar': case 'estado': return 'batch';
    default: return null;
  }
}

// Desde cuántas decisiones iguales se propone «¿Lo hago así siempre?».
export const OFFER_VOTES = 3;
// Las reglas que escriben en Gestión o tocan credenciales o el tenant nunca se hacen solas sin confirmación.
export const neverAuto = (rule) => rule?.action === 'batch' || rule?.action === 'decide' || rule?.situation === 'sensible';
