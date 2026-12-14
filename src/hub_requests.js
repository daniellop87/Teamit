// «Mejoras para el hub de diseño»: cuando al hub le falta algo que habría hecho mejor un diseño (una herramienta, un campo,
// un valor de una lista, un análisis), se topa con un límite o una respuesta no se entiende, el agente lo dice con un bloque
// ```mejora_herramienta al final de su respuesta (formato en el bloque bloqueado «hub.mejoras.formato» de Cerebro).
//
// Aquí se valida (lo que no encaja se descarta), se juntan las parecidas (mismo canal y misma herramienta propuesta, o casi
// las mismas palabras) y se cuentan. La persona las ve, sin que la interrumpan, en un solo elemento de la Bandeja y en
// Cerebro › Mejoras pedidas, donde cambia su estado y copia la petición lista para quien mantiene el hub.
import { randomUUID } from 'node:crypto';
import { parseBlock } from './protocol.js';
import { getPrompt } from './prompts.js';
import { CHANNEL_INFO, HUB_CHANNELS, HUB_NAME, findDesignHub, isDesignRequest } from './design_hub.js';
import { INFRA_SOURCES, SOURCE_IDS, findInfraSources } from './infra_sources.js';
import { logEvent } from './events.js';

export const REQUEST_STATUSES = ['nueva', 'aceptada', 'descartada', 'hecha'];
export const REQUEST_KINDS = { herramienta: 'Herramienta nueva', campo: 'Campo que falta', valor: 'Valor que falta en una lista', analisis: 'Análisis que falta', limite: 'Límite', respuesta: 'Respuesta confusa' };
const CHANNELS = [...HUB_CHANNELS, 'general'];
// Las fuentes de infraestructura (campo «conector»): van con hub = 'infra' y su id como canal.
const CONNECTOR_ALIASES = { cmdb: 'cmdb', banditcmdb: 'cmdb', zabbix: 'zabbix', ninja: 'ninjaone', ninjaone: 'ninjaone', ninjaonedirecto: 'ninjaone', unifi: 'unifi', unifisitemanager: 'unifi', phpipam: 'phpipam', ipam: 'phpipam', plenit: 'plenit', auditoria: 'auditoria', auditorias: 'auditoria', auditoriam365: 'auditoria', auditoriasm365: 'auditoria', auditoriasm365bandit: 'auditoria' };
/** La fuente de infraestructura que nombra el campo «conector» (cmdb, zabbix, ninjaone, unifi, phpipam, plenit), o null. */
export const infraConnectorOf = (v) => CONNECTOR_ALIASES[deaccent(v).replace(/[^a-z]/g, '')] ?? null;
/** El nombre que se enseña de un canal: el del hub de diseño o el de la fuente de infraestructura. */
export const channelLabel = (ch) => CHANNEL_INFO[ch]?.label ?? INFRA_SOURCES[ch]?.label ?? 'General';
export const MAX_PER_OUTPUT = 3;
const MAX_SIGHTINGS = 20;
const SIMILAR = 0.5;

const deaccent = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const clean = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const STOP = new Set(['para', 'como', 'que', 'con', 'sin', 'una', 'uno', 'unos', 'unas', 'los', 'las', 'del', 'por', 'hay', 'falta', 'tiene', 'poder', 'puede', 'cada', 'esta', 'este', 'esto', 'pero', 'cuando', 'donde', 'herramienta', 'campo', 'valor']);
/** Las palabras que cuentan para comparar dos peticiones (sin acentos, de 4 letras o más, sin las de relleno). */
export function wordsOf(text) {
  return [...new Set(deaccent(text).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w)))].sort();
}
const jaccard = (a, b) => {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b);
  const inter = a.filter((w) => sb.has(w)).length;
  return inter / (a.length + b.length - inter);
};

/**
 * Lo válido de un bloque ```mejora_herramienta (un array o un objeto suelto). Descarta lo que no tenga «falta» y «por_que».
 * Devuelve [{ channel, kind, missing, why, suggestion: { nombre, entrada, salida }, example }], como mucho MAX_PER_OUTPUT.
 */
export function parseToolRequests(output) {
  let raw = parseBlock(output, 'mejora_herramienta');
  if (!raw.length) {
    // Un objeto suelto (sin corchetes) también vale.
    const m = /```mejora_herramienta[ \t]*\r?\n([\s\S]*?)```/i.exec(String(output ?? ''));
    if (m) { try { const o = JSON.parse(m[1]); if (o && typeof o === 'object' && !Array.isArray(o)) raw = [o]; } catch { /* no es JSON */ } }
  }
  const out = [];
  for (const r of raw) {
    if (out.length >= MAX_PER_OUTPUT) break;
    if (!r || typeof r !== 'object') continue;
    const missing = clean(r.falta ?? r.missing, 300);
    const why = clean(r.por_que ?? r.porque ?? r.why, 600);
    if (missing.length < 5 || why.length < 5) continue;
    const infra = infraConnectorOf(clean(r.conector ?? r.connector, 40));
    const ch = deaccent(clean(r.canal ?? r.channel, 20));
    const channel = infra ?? (CHANNELS.includes(ch) ? ch : 'general');
    const k = deaccent(clean(r.tipo ?? r.kind, 20)).replace('analysis', 'analisis');
    const kind = Object.hasOwn(REQUEST_KINDS, k) ? k : 'herramienta';
    const p = r.propuesta && typeof r.propuesta === 'object' ? r.propuesta : {};
    const nombre = clean(p.nombre ?? p.name, 80).toLowerCase();
    const suggestion = {
      ...(/^[a-z0-9_]{3,80}$/.test(nombre) ? { nombre } : {}),
      ...(clean(p.entrada ?? p.input, 500) ? { entrada: clean(p.entrada ?? p.input, 500) } : {}),
      ...(clean(p.salida ?? p.output, 500) ? { salida: clean(p.salida ?? p.output, 500) } : {}),
    };
    // «Falta en la herramienta»: el agente no puede seguir sin ese dato (siguiendo una ruta que lleva a esa herramienta).
    const flag = r.bloquea ?? r.bloqueante ?? r.falta_en_herramienta ?? r.blocking;
    const blocking = flag === true || /^(si|sí|true|1)$/i.test(String(flag ?? ''));
    const tried = (Array.isArray(r.probado ?? r.tried) ? (r.probado ?? r.tried) : []).map((x) => clean(typeof x === 'string' ? x : JSON.stringify(x), 200)).filter(Boolean).slice(0, 10);
    out.push({ hub: infra ? 'infra' : 'diseno', channel, kind, missing, why, suggestion, example: clean(r.ejemplo ?? r.example, 600), blocking, subject: clean(r.para ?? r.cliente ?? r.subject, 120), tried });
  }
  return out;
}

/** La petición abierta (no hecha) que ya dice lo mismo: mismo canal y misma herramienta propuesta, o casi las mismas palabras. */
function findSimilar(db, req, words) {
  const rows = db.prepare("SELECT * FROM tool_requests WHERE channel = ? AND status != 'hecha'").all(req.channel);
  let best = null;
  let bestScore = 0;
  for (const r of rows) {
    const sug = JSON.parse(r.suggestion || '{}');
    if (req.suggestion.nombre && sug.nombre === req.suggestion.nombre) return r;
    const s = jaccard(words, r.words ? r.words.split(' ') : []);
    if (s >= SIMILAR && s > bestScore) { best = r; bestScore = s; }
  }
  return best;
}

/**
 * Guarda las peticiones de una respuesta. Las parecidas se juntan: suben su cuenta, guardan quién y dónde la pidió y,
 * si faltaba, la propuesta o el ejemplo. Devuelve [{ id, merged }].
 * `from`: { agent_id, ticket_id, conversation_id, project_id }.
 */
export function recordToolRequests(db, requests, from = {}, now = Date.now()) {
  const out = [];
  let hub = null;
  let infra = null;
  try { hub = findDesignHub(db); } catch { hub = null; }
  for (const req of requests.slice(0, MAX_PER_OUTPUT)) {
    const isInfra = req.hub === 'infra' && SOURCE_IDS.includes(req.channel);
    if (isInfra && !infra) { try { infra = findInfraSources(db); } catch { infra = {}; } }
    const words = wordsOf(`${req.missing} ${req.suggestion.nombre ?? ''}`);
    const same = findSimilar(db, req, words);
    let id;
    if (same) {
      id = same.id;
      const sug = JSON.parse(same.suggestion || '{}');
      const merged = { ...req.suggestion, ...sug };
      const tried = [...new Set([...JSON.parse(same.tried || '[]'), ...(req.tried ?? [])])].slice(0, 12);
      // Lo que bloquea a un agente vuelve a estar pendiente aunque se hubiera descartado o aceptado: alguien está esperando.
      db.prepare(`UPDATE tool_requests SET occurrences = occurrences + 1, last_at = ?, suggestion = ?, example = ?, why = ?, blocking = MAX(blocking, ?), subject = CASE WHEN subject = '' THEN ? ELSE subject END, tried = ?,
          status = CASE WHEN ? = 1 AND status = 'descartada' THEN 'nueva' ELSE status END WHERE id = ?`)
        .run(now, JSON.stringify(merged), same.example || req.example, same.why || req.why, req.blocking ? 1 : 0, req.subject ?? '', JSON.stringify(tried), req.blocking ? 1 : 0, id);
    } else {
      id = randomUUID();
      db.prepare(`INSERT INTO tool_requests (id, hub, connector_id, channel, kind, missing, why, suggestion, example, words, occurrences, status, first_at, last_at, updated_at, blocking, subject, tried)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'nueva', ?, ?, ?, ?, ?, ?)`)
        .run(id, isInfra ? 'infra' : 'diseno', isInfra ? infra?.[req.channel]?.id ?? null : hub?.id ?? null, req.channel, req.kind, req.missing, req.why, JSON.stringify(req.suggestion), req.example, words.join(' '), now, now, now,
          req.blocking ? 1 : 0, req.subject ?? '', JSON.stringify(req.tried ?? []));
    }
    db.prepare('INSERT INTO tool_request_sightings (id, request_id, agent_id, ticket_id, conversation_id, project_id, why, example, created_at, tried, waiting) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), id, from.agent_id ?? null, from.ticket_id ?? null, from.conversation_id ?? null, from.project_id ?? null, req.why, req.example, now, JSON.stringify(req.tried ?? []), req.blocking && from.ticket_id ? 1 : 0);
    // Se guardan las últimas: la cuenta sigue subiendo aunque se borren las más antiguas (las que esperan, nunca).
    db.prepare(`DELETE FROM tool_request_sightings WHERE request_id = ? AND waiting = 0 AND id NOT IN (SELECT id FROM tool_request_sightings WHERE request_id = ? ORDER BY created_at DESC LIMIT ${MAX_SIGHTINGS})`).run(id, id);
    logEvent(db, { actor: from.agent_id ? `agent:${from.agent_id}` : 'system', type: same ? 'tool_request_repeated' : 'tool_request_created', entity_type: 'tool_request', entity_id: id, project_id: from.project_id ?? null, detail: { channel: req.channel, missing: req.missing.slice(0, 120) } });
    out.push({ id, merged: !!same });
  }
  return out;
}

/** Lee y guarda las peticiones de una respuesta (nunca lanza: pedir mejoras es un extra). */
export function ingestToolRequests(db, output, from = {}) {
  try {
    const reqs = parseToolRequests(output);
    return reqs.length ? recordToolRequests(db, reqs, from) : [];
  } catch { return []; }
}

/* ---------------------------------------------------------------- consulta */

const agentName = (db, id) => (id ? db.prepare('SELECT name FROM agents WHERE id = ?').get(id)?.name ?? id : null);

export function publicRequest(db, r) {
  const sightings = db.prepare('SELECT * FROM tool_request_sightings WHERE request_id = ? ORDER BY created_at DESC').all(r.id).map((s) => ({
    id: s.id, agent_id: s.agent_id, agent: agentName(db, s.agent_id), ticket_id: s.ticket_id, conversation_id: s.conversation_id, project_id: s.project_id,
    tried: JSON.parse(s.tried || '[]'), waiting: !!s.waiting && !s.resolved_at,
    where: s.ticket_id ? 'ticket' : s.conversation_id ? 'chat' : '', link: s.ticket_id ? `#/tickets/${s.ticket_id}` : s.conversation_id ? `#/conversacion/${s.conversation_id}` : null,
    ticket_title: s.ticket_id ? db.prepare('SELECT title FROM tickets WHERE id = ?').get(s.ticket_id)?.title ?? null : null,
    why: s.why, example: s.example, created_at: s.created_at,
  }));
  return {
    id: r.id, hub: r.hub, connector_id: r.connector_id, channel: r.channel, channel_label: channelLabel(r.channel),
    kind: r.kind, kind_label: REQUEST_KINDS[r.kind] ?? r.kind, missing: r.missing, why: r.why, suggestion: JSON.parse(r.suggestion || '{}'), example: r.example,
    occurrences: r.occurrences, status: r.status, first_at: r.first_at, last_at: r.last_at, updated_at: r.updated_at, updated_by: r.updated_by,
    blocking: !!r.blocking, subject: r.subject ?? '', tried: JSON.parse(r.tried || '[]'), headline: gapHeadline(r),
    waiting: sightings.filter((x) => x.waiting && x.ticket_id).map((x) => ({ ticket_id: x.ticket_id, agent_id: x.agent_id, agent: x.agent, ticket_title: x.ticket_title })),
    agents: [...new Set(sightings.map((s) => s.agent).filter(Boolean))], sightings,
  };
}

/** Todas, las nuevas primero y después las más pedidas. */
export function listToolRequests(db, { status = null } = {}) {
  const rows = status && REQUEST_STATUSES.includes(status)
    ? db.prepare('SELECT * FROM tool_requests WHERE status = ? ORDER BY last_at DESC').all(status)
    : db.prepare('SELECT * FROM tool_requests ORDER BY last_at DESC').all();
  const rank = { nueva: 0, aceptada: 1, hecha: 2, descartada: 3 };
  return rows.sort((a, b) => rank[a.status] - rank[b.status] || b.occurrences - a.occurrences || b.last_at - a.last_at).map((r) => publicRequest(db, r));
}

export function getToolRequest(db, id) {
  const r = db.prepare('SELECT * FROM tool_requests WHERE id = ?').get(String(id ?? ''));
  if (!r) throw Object.assign(new Error('Esa petición no existe'), { status: 404 });
  return r;
}

export function setRequestStatus(db, id, status, who = 'system') {
  if (!REQUEST_STATUSES.includes(status)) throw Object.assign(new Error(`El estado es uno de: ${REQUEST_STATUSES.join(', ')}`), { status: 400 });
  const r = getToolRequest(db, id);
  if (r.status !== status) {
    db.prepare('UPDATE tool_requests SET status = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(status, Date.now(), who, r.id);
    logEvent(db, { actor: `user:${who}`, type: 'tool_request_status', entity_type: 'tool_request', entity_id: r.id, detail: { from: r.status, to: status } });
  }
  return publicRequest(db, getToolRequest(db, id));
}

const day = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * «Copiar como petición»: la especificación lista para pegar en la sesión que mantiene el hub. Sin líneas separadoras
 * ni el título repetido dentro (se pega tal cual en Docs o en un chat).
 */
export function requestSpec(db, id) {
  const p = publicRequest(db, getToolRequest(db, id));
  const L = [];
  const infra = p.hub === 'infra';
  if (infra) L.push(`Petición de mejora para el conector «${p.channel_label}» (fuente de infraestructura de Teamit).`, '');
  else {
    L.push(`Petición de mejora para el hub de diseño («${HUB_NAME}»).`, '');
    L.push(`Canal: ${p.channel}${p.channel !== 'general' ? ` (${p.channel_label})` : ''}`);
  }
  L.push(`Tipo: ${p.kind_label}`);
  L.push(`Qué falta: ${p.missing}${p.subject ? ` (para ${p.subject})` : ''}`);
  if (p.blocking) L.push(`Bloquea: ${p.waiting.length ? `${p.waiting.length} ${p.waiting.length === 1 ? 'tarea espera' : 'tareas esperan'} este dato` : 'el trabajo de un agente'}.`);
  if (p.tried.length) L.push('', 'Lo que se probó:', ...p.tried.map((x) => `- ${x}`));
  L.push(`Por qué importa: ${p.why}`);
  const s = p.suggestion;
  if (s.nombre || s.entrada || s.salida) {
    L.push('', `Propuesta${s.nombre ? `: herramienta \`${s.nombre}\`` : ''}`);
    if (s.entrada) L.push(`- Entrada: ${s.entrada}`);
    if (s.salida) L.push(`- Salida: ${s.salida}`);
  }
  if (p.example) L.push('', `Ejemplo: ${p.example}`);
  L.push('', `Pedida ${p.occurrences} ${p.occurrences === 1 ? 'vez' : 'veces'}${p.occurrences > 1 ? ` (del ${day(p.first_at)} al ${day(p.last_at)})` : ` (el ${day(p.first_at)})`}${p.agents.length ? ` por: ${p.agents.join(', ')}` : ''}.`);
  const other = p.sightings.filter((x) => x.why && x.why !== p.why).slice(0, 3);
  if (other.length) L.push('', 'Otros casos en los que hizo falta:', ...other.map((x) => `- ${x.why}${x.example ? ` (p. ej. ${x.example})` : ''}`));
  L.push('', infra ? 'Mantén el patrón de nombres del conector y que sea de solo lectura si solo consulta.' : 'Mantén el patrón de nombres del hub (<canal>_<acción>) y añade el valor nuevo a <canal>_enums si hace falta.');
  return { id: p.id, text: L.join('\n') };
}

/* ---------------------------------------------------------------- la Bandeja: un solo elemento, tranquilo */

const seenKey = (uid) => `tool_requests_seen:${uid}`;
const seenAt = (db, uid) => { try { return Number(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(seenKey(uid))?.value ?? 0); } catch { return 0; } };

export function markRequestsSeen(db, user, now = Date.now()) {
  db.prepare('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by')
    .run(seenKey(user.id), String(now), now, user.username ?? 'system');
  return { seen_at: now };
}

/**
 * «El equipo pide N mejoras para el hub de diseño»: solo a administradores (son quienes mantienen las herramientas), uno
 * solo, informativo y tranquilo (nunca sube ni interrumpe), y solo si hay algo nuevo desde la última vez que lo vio.
 */
export function toolRequestsInboxItems(db, user, access, now = Date.now()) {
  if (!user?.id || !access?.admin) return [];
  let rows = [];
  // Las que bloquean a un agente van aparte, cada una con su elemento (toolGapInboxItems).
  try { rows = db.prepare("SELECT id, hub, channel, missing, occurrences, last_at FROM tool_requests WHERE status = 'nueva' AND blocking = 0 ORDER BY last_at DESC").all(); } catch { return []; }
  if (!rows.length) return [];
  const seen = seenAt(db, user.id);
  if (!rows.some((r) => r.last_at > seen)) return [];
  const n = rows.length;
  const top = [...rows].sort((a, b) => b.occurrences - a.occurrences)[0];
  return [{
    key: `mejoras_hub:${rows[0].last_at}`, kind: 'mejoras_hub', id: 'hub-diseno', severity: 'info', quiet: true, interrupt: false, scope: 'mine', belongs_to: 'Tú',
    who: { id: 'teamit', name: 'Teamit', title: '' },
    title: `El equipo pide ${n === 1 ? '1 mejora' : `${n} mejoras`} ${rows.every((r) => r.hub !== 'infra') ? 'para el hub de diseño' : rows.every((r) => r.hub === 'infra') ? 'para las fuentes de infraestructura' : 'para sus herramientas'}`,
    tldr: `La más pedida: ${top.missing} (${top.channel}, ${top.occurrences} ${top.occurrences === 1 ? 'vez' : 'veces'}).`,
    ask: '', body: rows.slice(0, 5).map((r) => `- ${r.missing} (${r.channel})`).join('\n'),
    link: '#/cerebro/mejoras', created_at: rows[0].last_at,
    actions: [
      { id: 'open', label: 'Ver las mejoras', method: 'GO', path: '#/cerebro/mejoras', primary: true },
      { id: 'seen', label: 'Visto', method: 'POST', path: '/api/tool-requests/seen', body: {} },
    ],
  }];
}

/* ---------------------------------------------------------------- el chat: solo si viene al caso */

const tagOf = () => `mejoras_${randomUUID().slice(0, 8)}`;

/**
 * Para el IT Manager: las mejoras nuevas, solo si la conversación va de diseño o nombra su canal. Que las mencione o no
 * lo decide él según lo que esté haciendo la persona («hub.mejoras.chat»).
 */
export function toolRequestChatLines(db, { message = '', admin = false, now = Date.now() } = {}) {
  if (!admin) return [];
  let rows = [];
  try { rows = db.prepare("SELECT channel, missing, occurrences, last_at FROM tool_requests WHERE status = 'nueva' AND last_at > ? ORDER BY occurrences DESC, last_at DESC LIMIT 20").all(now - 14 * 86_400_000); } catch { return []; }
  if (!rows.length) return [];
  const text = deaccent(message);
  const named = rows.filter((r) => r.channel !== 'general' && new RegExp(`\\b${r.channel}\\b`).test(text));
  if (!named.length && !isDesignRequest(message)) return [];
  const pick = [...named, ...rows.filter((r) => !named.includes(r))].slice(0, 3);
  const tag = tagOf();
  return ['', getPrompt(db, 'hub.mejoras.chat', { etiqueta: tag }), `<${tag}>`, ...pick.map((r) => `- [${r.channel}] ${r.missing} (pedida ${r.occurrences} ${r.occurrences === 1 ? 'vez' : 'veces'})`), `</${tag}>`];
}

/* ---------------------------------------------------------------- «falta en la herramienta»: lo que bloquea a un agente */

const ARTICLE = { cmdb: 'A la CMDB', hub: 'Al hub de diseño', general: 'Al hub de diseño' };
/** «A la CMDB le falta: …» (con «para Agora» si se sabe). */
export function gapHeadline(r) {
  const short = INFRA_SOURCES[r.channel]?.short;
  const who = ARTICLE[r.channel] ?? (short ? `A ${short}` : r.hub === 'infra' ? 'A la herramienta' : 'Al hub de diseño');
  return `${who} le falta: ${r.missing}${r.subject ? ` para ${r.subject}` : ''}`;
}

const waitingOf = (db, id) => db.prepare('SELECT DISTINCT s.ticket_id, s.agent_id, s.project_id FROM tool_request_sightings s WHERE s.request_id = ? AND s.waiting = 1 AND s.resolved_at IS NULL AND s.ticket_id IS NOT NULL').all(id);

/**
 * Una petición «falta en la herramienta» por elemento de la Bandeja (necesita a la persona: interrumpe). La ven los
 * administradores y el responsable del proyecto de las tareas que esperan. Las iguales de varios agentes ya vienen juntas,
 * con su cuenta.
 */
export function toolGapInboxItems(db, user, access, { who = null } = {}) {
  if (!user) return [];
  let rows = [];
  try { rows = db.prepare("SELECT * FROM tool_requests WHERE blocking = 1 AND status IN ('nueva', 'aceptada') ORDER BY last_at DESC LIMIT 20").all(); } catch { return []; }
  const out = [];
  for (const r of rows) {
    const p = publicRequest(db, r);
    const projects = [...new Set(p.sightings.map((x) => x.project_id).filter(Boolean))];
    if (!(access?.admin || projects.some((pid) => access?.isManager?.(pid)))) continue;
    const agent = p.sightings.find((x) => x.agent_id)?.agent_id ?? null;
    const n = p.waiting.length;
    out.push({
      key: `toolgap:${r.id}:${r.occurrences}`, kind: 'tool_gap', id: r.id, severity: 'normal', interrupt: true, scope: 'mine', belongs_to: 'Tú',
      who: who ? who(agent) : { id: agent, name: p.agents[0] ?? 'Un agente', title: '' },
      title: p.headline,
      ask: `${p.agents.length > 1 ? `${p.agents.length} agentes lo necesitan` : `${p.agents[0] ?? 'Un agente'} lo necesita`} y la herramienta no lo tiene`,
      tldr: p.tried.length ? `Probó: ${p.tried.slice(0, 3).join('; ')}` : p.why,
      body: [p.why, p.tried.length ? `Lo que se probó:\n${p.tried.map((x) => `- ${x}`).join('\n')}` : ''].filter(Boolean).join('\n\n'),
      decide: '¿Lo añades a la herramienta?',
      facts: [
        { kind: 'count', label: 'Pedida', value: `${p.occurrences} ${p.occurrences === 1 ? 'vez' : 'veces'}` },
        n ? { kind: 'status', label: 'Esperan', value: `${n} ${n === 1 ? 'tarea' : 'tareas'}` } : null,
        { kind: 'status', label: 'Herramienta', value: p.channel_label },
      ].filter(Boolean),
      tried: p.tried, occurrences: p.occurrences, agents: p.agents,
      project_id: projects[0] ?? null, ticket_id: p.waiting[0]?.ticket_id ?? null, created_at: r.last_at, link: '#/cerebro/mejoras',
      actions: [
        { id: 'added', label: 'Ya está añadido', method: 'POST', path: `/api/tool-requests/${r.id}/added`, body: {}, primary: true },
        { id: 'howto', label: 'No se puede, alternativa…', method: 'GO', path: `#/indicar/gap/${r.id}`, howto: { kind: 'gap', id: r.id } },
        { id: 'copy', label: 'Copiar como petición', method: 'GO', path: `#/indicar/copiar/${r.id}` },
      ],
    });
  }
  return out;
}

/** Vuelve a poner en la cola las tareas que esperaban este dato, con un comentario. Devuelve los tickets. */
export function requeueWaiting(db, id, { body, by, worker = null, now = Date.now() }) {
  const out = [];
  for (const w of waitingOf(db, id)) {
    const t = db.prepare('SELECT id, status, assignee_id, work_id FROM tickets WHERE id = ?').get(w.ticket_id);
    if (!t || t.status === 'done') continue;
    db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), t.id, 'humano', body, now);
    db.prepare("UPDATE tickets SET status = 'todo', updated_at = ? WHERE id = ?").run(now, t.id);
    let queued = false;
    if (worker && t.assignee_id) { try { worker.enqueue(t.id, `user:${by}`); queued = true; } catch { queued = false; } }
    out.push({ ticket_id: t.id, agent_id: t.assignee_id, work_id: t.work_id, queued });
  }
  db.prepare('UPDATE tool_request_sightings SET resolved_at = ? WHERE request_id = ? AND waiting = 1 AND resolved_at IS NULL').run(now, id);
  return out;
}

/** «Ya está añadido»: la petición queda hecha y las tareas que esperaban vuelven a la cola con el aviso. */
export function markGapAdded(db, id, user, { worker = null, now = Date.now() } = {}) {
  const r = getToolRequest(db, id);
  const p = publicRequest(db, r);
  const body = getPrompt(db, 'falta.anadido', { persona: user.username, herramienta: p.channel_label, falta: `${p.missing}${p.subject ? ` (para ${p.subject})` : ''}` });
  const requeued = requeueWaiting(db, r.id, { body, by: user.username, worker, now });
  db.prepare("UPDATE tool_requests SET status = 'hecha', updated_at = ?, updated_by = ? WHERE id = ?").run(now, user.username, r.id);
  logEvent(db, { actor: `user:${user.username}`, type: 'tool_gap_added', entity_type: 'tool_request', entity_id: r.id, detail: { requeued: requeued.length } });
  return { request: publicRequest(db, getToolRequest(db, r.id)), requeued };
}
