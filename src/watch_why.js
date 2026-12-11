import { cleanLink, normOrigin } from './mcp/weblinks.js';

/**
 * «Por qué te aviso»: lo que el IT Manager vio y la regla que le hizo avisar, en una frase que se lee siempre en la tarjeta.
 *
 *  - whyFields(raw): valida lo que devuelve la revisión (reason, evidence, client, since). Nada se cree sin recortar.
 *  - whyLine(item):  la frase, igual en Bandeja, Tablero, la tira y la tarjeta flotante. Con los campos nuevos dice qué
 *                    vigilancia, qué vio (un correo, un mensaje de Teams, la incidencia #…), de quién, de qué día y por qué;
 *                    los avisos antiguos se apañan con lo que tienen (quién, de dónde, qué te piden, cuándo se vio).
 */

export const REASON_MAX = 220;
export const EXCERPT_MAX = 600;
export const EVIDENCE_KINDS = ['correo', 'mensaje', 'incidencia', 'reunion', 'tarea', 'proyecto', 'documento', 'otro'];

const one = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** AAAA-MM-DD (con hora si viene) válida y no futura en más de un día; si no, vacío. */
export function evidenceDate(v, now = Date.now()) {
  if (typeof v !== 'string' || v.length > 40) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(v.trim());
  if (!m) return '';
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const back = new Date(t);
  if (back.getUTCMonth() !== Number(m[2]) - 1 || back.getUTCDate() !== Number(m[3])) return '';
  if (t > now + 86_400_000 || t < now - 3 * 366 * 86_400_000) return '';
  return m[4] ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}` : `${m[1]}-${m[2]}-${m[3]}`;
}

/** Valida reason, evidence { kind, from, at, excerpt, ref, link }, client y since. Solo devuelve lo que trae algo. */
export function whyFields(raw, now = Date.now()) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  const reason = one(raw.reason, REASON_MAX);
  if (reason) out.reason = reason;
  const client = one(raw.client, 120);
  if (client) out.client = client;
  const since = evidenceDate(raw.since, now);
  if (since) out.since = since.slice(0, 10);
  const e = raw.evidence;
  if (e && typeof e === 'object' && !Array.isArray(e)) {
    const kind = EVIDENCE_KINDS.includes(fold(e.kind)) ? fold(e.kind) : '';
    const ev = {
      ...(kind ? { kind } : {}),
      ...(one(e.from, 120) ? { from: one(e.from, 120) } : {}),
      ...(evidenceDate(e.at, now) ? { at: evidenceDate(e.at, now) } : {}),
      // El fragmento puede tener saltos de línea: se respetan (se ve tal cual en el panel), sin pasar del límite.
      ...(typeof e.excerpt === 'string' && e.excerpt.trim() ? { excerpt: e.excerpt.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, EXCERPT_MAX) } : {}),
      ...(/^[A-Za-z0-9#._:@=+/-]{1,80}$/.test(one(e.ref, 80)) ? { ref: one(e.ref, 80).replace(/^#/, '') } : {}),
      ...(cleanLink(e.link) ? { link: cleanLink(e.link) } : {}),
    };
    if (Object.keys(ev).length) out.evidence = ev;
  }
  return out;
}

/**
 * Lo que hace falta para volver a comprobar un aviso más tarde (watch_recheck.js): de qué tipo es el origen y sus ids.
 *   kind: incidencia | proyecto | correo | mensaje
 *   ref: el número de la incidencia o del proyecto de Gestión
 *   message_id / conversation_id: el correo (ids de Microsoft Graph)
 *   message_id / chat_id o team_id + channel_id: el mensaje de Teams
 * Lo que dice la revisión (raw.check) manda; si no lo trae, se saca de la prueba, del origen y del source_key.
 */
export const CHECK_KINDS = ['incidencia', 'proyecto', 'correo', 'mensaje'];
const GRAPH_ID = /^[A-Za-z0-9._:@=+/!-]{1,400}$/;
const gid = (v) => { const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : ''; return GRAPH_ID.test(s) ? s : ''; };
const num = (v) => { const m = /^#?(\d{1,10})$/.exec(String(v ?? '').trim()); return m ? m[1] : ''; };
export function checkFields(raw, { sourceKey = '' } = {}) {
  if (!raw || typeof raw !== 'object') return {};
  const c = raw.check && typeof raw.check === 'object' && !Array.isArray(raw.check) ? raw.check : {};
  const ev = raw.evidence && typeof raw.evidence === 'object' && !Array.isArray(raw.evidence) ? raw.evidence : {};
  const source = normOrigin(raw.source);
  let kind = CHECK_KINDS.includes(fold(c.kind)) ? fold(c.kind) : CHECK_KINDS.includes(fold(ev.kind)) ? fold(ev.kind) : '';
  if (!kind) kind = { gestion: 'incidencia', outlook: 'correo', teams: 'mensaje' }[source] ?? '';
  if (kind === 'incidencia' || kind === 'proyecto') {
    // El número: el que diga check, el de la prueba o, si el origen es Gestión, el del source_key («ticket:18650», «18650»).
    const fromKey = source === 'gestion' || c.kind || ev.kind ? (/^(?:ticket|incidencia|inc|gestion|proyecto|project)?[:#_ -]?(\d{1,10})$/i.exec(String(sourceKey).trim()) ?? [])[1] ?? '' : '';
    const ref = num(c.ref) || num(ev.ref) || fromKey;
    return ref ? { check: { kind, ref } } : {};
  }
  if (kind === 'correo') {
    const out = { kind, ...(gid(c.message_id) ? { message_id: gid(c.message_id) } : {}), ...(gid(c.conversation_id) ? { conversation_id: gid(c.conversation_id) } : {}) };
    return out.message_id || out.conversation_id ? { check: out } : {};
  }
  if (kind === 'mensaje') {
    const out = { kind, ...Object.fromEntries(['message_id', 'chat_id', 'team_id', 'channel_id'].filter((k) => gid(c[k])).map((k) => [k, gid(c[k])])) };
    return out.message_id && (out.chat_id || (out.team_id && out.channel_id)) ? { check: out } : {};
  }
  return {};
}

// Qué vio, según el tipo de prueba o, en los antiguos, según de dónde viene.
const NOUN = {
  correo: 'un correo', mensaje: 'un mensaje de Teams', reunion: 'una reunión', tarea: 'una tarea', proyecto: 'un proyecto',
  documento: 'un documento', incidencia: 'una incidencia',
};
const BY_SOURCE = { outlook: 'correo', teams: 'mensaje', calendario: 'reunion', gestion: 'incidencia', sharepoint: 'documento', bookstack: 'documento' };

const ddmm = (iso) => { const m = /^\d{4}-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${m[2]}/${m[1]}` : ''; };
const lowerFirst = (s) => (/^[A-ZÁÉÍÓÚÑ][a-záéíóúñ]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
const noDot = (s) => String(s || '').replace(/[\s.;:,]+$/, '');

function daysAgo(iso, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  return Math.round((today.getTime() - d.getTime()) / 86_400_000);
}
function agoText(ms, now) {
  const m = Math.max(0, Math.round((now - ms) / 60_000));
  if (m < 60) return m <= 1 ? 'hace un momento' : `hace ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.round(h / 24);
  return d === 1 ? 'ayer' : `hace ${d} días`;
}
/** «Marco Robles · IMB Grup» → persona y empresa. */
export function splitWho(who) {
  const parts = one(who, 160).split(/\s+[·|—–-]\s+|\s*\(\s*|\s*\)\s*$/).map((x) => x.trim()).filter(Boolean);
  return { person: parts[0] || '', company: parts[1] || '' };
}
const firstSentence = (t, max = 160) => {
  const s = one(t, 2000).replace(/^\s*(\d+[.)]|[-*•])\s*/, '');
  const cut = (s.match(/^.+?[.!?](\s|$)/) || [s])[0].trim();
  return cut.length > max ? cut.slice(0, max - 1).trimEnd() + '…' : cut;
};

/**
 * La frase «por qué te aviso». item: una fila de watch_items ya publicada (brief como objeto) con watch_name.
 * Devuelve { text, structured } (structured: false si sale de un aviso antiguo, sin motivo ni prueba).
 */
export function whyLine(item, now = Date.now()) {
  const it = item || {};
  const b = it.brief && typeof it.brief === 'object' ? it.brief : {};
  const ev = b.evidence && typeof b.evidence === 'object' ? b.evidence : {};
  const structured = !!(b.reason || Object.keys(ev).length);
  const watch = it.watch_name ? `La vigilancia «${one(it.watch_name, 80)}»` : 'Una vigilancia';
  const who = splitWho(b.who);
  const from = ev.from || who.person;
  const client = b.client || who.company;
  const kind = ev.kind || BY_SOURCE[normOrigin(b.source)] || '';
  let noun = NOUN[kind] || '';
  if (kind === 'incidencia' && ev.ref) noun = `la incidencia #${ev.ref}`;
  else if (ev.ref && noun && kind !== 'correo' && kind !== 'mensaje') noun += ` (${ev.ref})`;
  const whoPart = from
    ? ` de ${from}${client && !fold(from).includes(fold(client)) ? ` (${client})` : ''}`
    : client ? ` de ${client}` : '';
  const at = ev.at ? ` del ${ddmm(ev.at)}` : '';
  let base;
  if (noun) base = `${watch} vio ${noun}${whoPart}${at}`;
  else if (whoPart || at) base = `${watch} vio algo${whoPart}${at}`;
  else base = `${watch} lo detectó ${it.created_at ? agoText(it.created_at, now) : 'en su última revisión'}`;
  // El motivo: el que dio el modelo; en los antiguos, lo que te piden o la frase de un vistazo.
  const reason = noDot(b.reason || b.ask || b.tldr || firstSentence(it.summary));
  let text = reason ? `${base}: ${lowerFirst(reason)}` : base;
  // Desde cuándo, si el motivo no lo dice ya.
  const since = b.since || ev.at || '';
  const n = daysAgo(since, now);
  if (n != null && n >= 2 && !/desde|hace \d|d[ií]as/i.test(reason)) text += ` (pendiente desde hace ${n} días)`;
  return { text: `${noDot(text)}.`, structured };
}

/** La hora de la revisión que lo vio y los sistemas que consultó (de watch_runs), para el panel «Ver por qué». */
export function runInfo(row) {
  const out = { run_at: row?.run_at ?? null, run_sources: [] };
  try {
    const calls = JSON.parse(row?.run_tool_calls || '[]');
    out.run_sources = [...new Set((Array.isArray(calls) ? calls : []).map((c) => one(c?.connector, 60)).filter(Boolean))].slice(0, 6);
  } catch { /* sin datos de la revisión */ }
  return out;
}

