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
const CONNECTOR_ALIASES = { cmdb: 'cmdb', banditcmdb: 'cmdb', zabbix: 'zabbix', ninja: 'ninjaone', ninjaone: 'ninjaone', ninjaonedirecto: 'ninjaone', unifi: 'unifi', unifisitemanager: 'unifi', phpipam: 'phpipam', ipam: 'phpipam', plenit: 'plenit' };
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
    out.push({ hub: infra ? 'infra' : 'diseno', channel, kind, missing, why, suggestion, example: clean(r.ejemplo ?? r.example, 600) });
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
      db.prepare('UPDATE tool_requests SET occurrences = occurrences + 1, last_at = ?, suggestion = ?, example = ?, why = ? WHERE id = ?')
        .run(now, JSON.stringify(merged), same.example || req.example, same.why || req.why, id);
    } else {
      id = randomUUID();
      db.prepare(`INSERT INTO tool_requests (id, hub, connector_id, channel, kind, missing, why, suggestion, example, words, occurrences, status, first_at, last_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'nueva', ?, ?, ?)`)
        .run(id, isInfra ? 'infra' : 'diseno', isInfra ? infra?.[req.channel]?.id ?? null : hub?.id ?? null, req.channel, req.kind, req.missing, req.why, JSON.stringify(req.suggestion), req.example, words.join(' '), now, now, now);
    }
    db.prepare('INSERT INTO tool_request_sightings (id, request_id, agent_id, ticket_id, conversation_id, project_id, why, example, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), id, from.agent_id ?? null, from.ticket_id ?? null, from.conversation_id ?? null, from.project_id ?? null, req.why, req.example, now);
    // Se guardan las últimas: la cuenta sigue subiendo aunque se borren las más antiguas.
    db.prepare(`DELETE FROM tool_request_sightings WHERE request_id = ? AND id NOT IN (SELECT id FROM tool_request_sightings WHERE request_id = ? ORDER BY created_at DESC LIMIT ${MAX_SIGHTINGS})`).run(id, id);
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
    where: s.ticket_id ? 'ticket' : s.conversation_id ? 'chat' : '', link: s.ticket_id ? `#/tickets/${s.ticket_id}` : s.conversation_id ? `#/conversacion/${s.conversation_id}` : null,
    ticket_title: s.ticket_id ? db.prepare('SELECT title FROM tickets WHERE id = ?').get(s.ticket_id)?.title ?? null : null,
    why: s.why, example: s.example, created_at: s.created_at,
  }));
  return {
    id: r.id, hub: r.hub, connector_id: r.connector_id, channel: r.channel, channel_label: channelLabel(r.channel),
    kind: r.kind, kind_label: REQUEST_KINDS[r.kind] ?? r.kind, missing: r.missing, why: r.why, suggestion: JSON.parse(r.suggestion || '{}'), example: r.example,
    occurrences: r.occurrences, status: r.status, first_at: r.first_at, last_at: r.last_at, updated_at: r.updated_at, updated_by: r.updated_by,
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
  L.push(`Qué falta: ${p.missing}`);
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
  try { rows = db.prepare("SELECT id, hub, channel, missing, occurrences, last_at FROM tool_requests WHERE status = 'nueva' ORDER BY last_at DESC").all(); } catch { return []; }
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
