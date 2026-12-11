import { createHash } from 'node:crypto';
import { msGraph } from './vault/access.js';
import { connectProvider, grantedScopes } from './vault/catalog.js';
import { clientIn, matchPerson, personIn } from './reminders.js';
import { foldKeep, parseWhen, toolDate } from './reminder_dates.js';

/**
 * Recordatorios desde Microsoft Teams: lee los chats y los canales de la persona (solo leer: nunca escribe ni envía nada en
 * Teams) y deja como recordatorio lo que importa:
 *  - lo que le piden («¿me lo miras?», «cuando puedas», «para el viernes»), con fecha o sin ella;
 *  - lo que promete ella («te lo miro mañana», «te aviso», «el jueves paso por allí»);
 *  - visitas, citas y reuniones que se acuerdan en el chat («quedamos el jueves a las 10»);
 *  - las menciones (@) con pregunta que siguen sin contestar pasadas unas horas.
 *
 * Dos caminos para llegar a Teams, el primero que haya:
 *  1. El conector «Microsoft 365 (Graph)» de «Conectar Microsoft 365» (permisos DELEGADOS: lee con la cuenta que inició
 *     sesión). Llama a Graph directamente, sin modelo: /me, /me/chats (con lastMessagePreview), /me/chats/{id}/messages,
 *     /me/joinedTeams, /teams/{id}/channels y /teams/{id}/channels/{id}/messages (con sus respuestas). Necesita Chat.Read
 *     para los chats y ChannelMessage.Read.All para los canales (si la conexión es de antes, hay que «Volver a conectar»).
 *  2. El mismo conector de Microsoft 365 que lee el correo (outlook_email_search): su búsqueda de mensajes de Teams
 *     (chat_message_search) y get_me. Cada llamada pasa por un modelo barato y cuenta en el tope del día, como el correo.
 *
 * Solo los datos de la persona: si la cuenta de Microsoft 365 conectada no es la suya (por su correo en Personas o su
 * nombre), no se lee nada. Cada conversación guarda hasta dónde se ha leído (reminder_teams_cursor): un mensaje nunca se lee
 * dos veces. Con tope por vuelta: TEAMS_CHATS_PER_RUN chats, TEAMS_MESSAGES_PER_RUN mensajes y TEAMS_CHANNELS_PER_RUN canales.
 */

export const TEAMS_CHATS_PER_RUN = 20;
export const TEAMS_MESSAGES_PER_RUN = 50;
export const TEAMS_CHANNELS_PER_RUN = 6;
export const TEAMS_TEAMS_MAX = 10;          // equipos que se miran
export const TEAMS_CHANNELS_MAX = 60;       // canales que se recuerdan
export const MENTION_HOURS = 4;             // una mención sin contestar pasadas estas horas
export const TEAMS_LOOKBACK_DAYS = 2;       // la primera vez, lo de los últimos días
export const SELF_ACTIVE_DAYS = 14;         // «canales en los que escribes»: los de las últimas dos semanas
export const PENDING_MAX = 20;
const H = 3_600_000, DAY = 86_400_000;
const LIST_EVERY = DAY;                     // la lista de equipos y canales se refresca una vez al día

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const fold = (s) => foldKeep(s).replace(/\s+/g, ' ').trim();
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 20);
const pad = (n) => String(n).padStart(2, '0');
const stamp = (ms) => { const d = new Date(ms); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const json = (s, f) => { try { return s ? JSON.parse(s) : f; } catch { return f; } };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordIn = (hay, needle) => needle.length >= 3 && new RegExp(`(^|[^a-z0-9])${esc(needle)}($|[^a-z0-9])`).test(hay);
const firstOf = (name) => fold(name).split(' ')[0] ?? '';

export class TeamsError extends Error {
  /** status: unavailable (no conectado) | permission (le falta permiso) | reauth (hay que volver a entrar) | failed */
  constructor(status, message) { super(message); this.status = status; }
}

/* ---------- el texto de un mensaje ---------- */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** El cuerpo HTML de Teams, en texto: las menciones quedan como «@Nombre», los saltos de línea se respetan. */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<at\b[^>]*>([\s\S]*?)<\/at>/gi, (_, n) => `@${n.replace(/<[^>]+>/g, '')}`)
    .replace(/<attachment\b[^>]*>[\s\S]*?<\/attachment>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isInteger(n) && n > 31 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
    })
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim();
}

const looksHtml = (s) => /<\/?(p|div|br|at|span|b|i|strong|em|a|ul|ol|li|attachment|img|blockquote)\b[^>]*>/i.test(String(s ?? ''));

/**
 * Un mensaje de Teams, venga de Graph (chatMessage: from.user.displayName, body.contentType html, mentions[],
 * createdDateTime, webUrl) o de la búsqueda del conector de Microsoft 365 (formas más planas). null si no es un mensaje de
 * una persona (avisos del sistema) o está borrado.
 */
export function normTeamsMsg(m) {
  if (!m || typeof m !== 'object') return null;
  if (String(m.messageType ?? 'message') !== 'message' || m.deletedDateTime) return null;
  const u = m.from?.user ?? null;
  const s = (v) => (v == null ? '' : typeof v === 'string' ? v : '');
  const from = clip(s(u?.displayName) || s(m.from?.emailAddress?.name) || s(m.sender?.emailAddress?.name) || s(m.sender?.name) || s(m.senderName) || s(m.from) || s(m.sender)
    || s(m.from?.application?.displayName), 80);
  const ct = String(m.body?.contentType ?? '').toLowerCase();
  const raw = m.body?.content ?? m.bodyPreview ?? m.preview ?? m.summary ?? m.snippet ?? m.text ?? m.content ?? '';
  const text = clip(ct === 'html' || (ct !== 'text' && looksHtml(raw)) ? htmlToText(raw) : String(raw), 4000);
  const at = toolDate(m.createdDateTime ?? m.sentDateTime ?? m.lastModifiedDateTime ?? m.date ?? m.receivedDateTime);
  if (!text || at == null) return null;
  const mentions = (Array.isArray(m.mentions) ? m.mentions : []).map((x) => ({
    id: String(x?.mentioned?.user?.id ?? ''), name: String(x?.mentioned?.user?.displayName ?? x?.mentionText ?? ''),
  }));
  return {
    id: String(m.id ?? m.messageId ?? ''), at, from, text, mentions,
    fromId: String(u?.id ?? m.from?.id ?? ''),
    fromEmail: String(u?.userPrincipalName ?? u?.email ?? m.from?.emailAddress?.address ?? m.sender?.emailAddress?.address ?? m.senderEmail ?? '').toLowerCase(),
    bot: !u && !!m.from?.application,
    link: String(m.webUrl ?? m.weblink ?? m.webLink ?? m.url ?? ''),
    replyTo: m.replyToId ? String(m.replyToId) : '',
    chatId: String(m.chatId ?? ''), teamId: String(m.channelIdentity?.teamId ?? m.teamId ?? ''), channelId: String(m.channelIdentity?.channelId ?? m.channelId ?? ''),
    chatType: String(m.chatType ?? ''), where: clip(m.chatTopic ?? m.channelName ?? m.topic ?? '', 80),
    recipients: (Array.isArray(m.toRecipients ?? m.recipients) ? (m.toRecipients ?? m.recipients) : []).map((r) => String(r?.emailAddress?.address ?? r?.address ?? r ?? '').toLowerCase()).filter(Boolean),
  };
}

/* ---------- quién es la persona ---------- */

/** La cuenta de Microsoft 365 con la que se lee (Graph /me o get_me): { id, name, emails }. */
export function meOf(raw) {
  const o = raw && typeof raw === 'object' ? (raw.id || raw.displayName ? raw : raw.value ?? raw.user ?? raw) : {};
  const emails = [o.mail, o.userPrincipalName, o.email, o.emailAddress].map((x) => String(x ?? '').toLowerCase()).filter((x) => x.includes('@'));
  return { id: String(o.id ?? ''), name: clip(o.displayName ?? o.name ?? '', 80), emails: [...new Set(emails)] };
}

/**
 * ¿Esa cuenta de Microsoft 365 es de esta persona? Por su correo o su nombre en Personas, su nombre en Gestión, su usuario
 * de Teamit, o porque solo hay una persona en Teamit. Si no, no se lee nada: nunca los mensajes de otra persona.
 */
export function ownsAccount(db, user, me, selfName = '') {
  const name = fold(me.name);
  const emails = new Set(me.emails);
  let rows = [];
  try { rows = db.prepare('SELECT name, email FROM team_people WHERE user_id = ? AND active = 1').all(user.id); } catch { /* sin Personas */ }
  if (rows.some((p) => p.email && emails.has(String(p.email).toLowerCase()))) return true;
  if (name && rows.some((p) => fold(p.name) === name)) return true;
  if (name && selfName && fold(selfName) === name) return true;
  const u = fold(user.username);
  if (u && me.emails.some((e) => fold(e.split('@')[0]) === u)) return true;
  const humans = Number(db.prepare('SELECT COUNT(*) AS n FROM users WHERE disabled = 0').get().n);
  return humans === 1;
}

const isMe = (m, me) => (me.id && m.fromId === me.id) || (m.fromEmail && me.emails.includes(m.fromEmail)) || (!!me.name && fold(m.from) === fold(me.name));

function mentionsMe(m, me) {
  const full = fold(me.name), first = firstOf(me.name);
  if (m.mentions.some((x) => (me.id && x.id === me.id) || (x.name && (fold(x.name) === full || fold(x.name) === first)))) return true;
  const t = fold(m.text);
  return [full, first].filter((n) => n.length >= 3).some((n) => new RegExp(`@\\s?${esc(n)}(?![a-z0-9])`).test(t));
}

/* ---------- reglas (sin modelo) ---------- */

// Lo que te piden: también al estilo Teams, corto y sin fórmulas.
const ASK = /(puedes|podrias|podeis|me lo miras|me miras|lo miras|le echas un ojo|me echas (un cable|una mano)|me ayudas|me haces|me pasas|pasame|me mandas|mandame|me envias|enviame|me confirmas|confirmame|me dices|dime algo|me avisas|avisame|me llamas|llamame|cuando puedas|cuando tengas un rato|para el (lunes|martes|miercoles|jueves|viernes|sabado|domingo)|para manana|para hoy|antes del?|como tarde|necesito|necesitamos|te encargas|te importa|porfa|por favor|recuerda|acuerdate|no te olvides|tienes que|hay que|te toca|lo tienes|como lo llevas|como va lo)/;
// Lo que prometes tú.
const PROMISE = /(te lo miro|lo miro|te miro|le echo un ojo|te aviso|os aviso|te digo algo|te digo|os digo|te confirmo|os confirmo|te lo paso|te paso|os paso|te lo mando|te mando|os mando|te lo envio|te envio|os envio|te llamo|os llamo|te escribo|te contesto|me encargo|me pongo|lo hago|lo dejo hecho|lo preparo|te lo preparo|lo reviso|lo tendras|lo tendreis|paso por|me paso|me acerco|voy (a|para)|vamos (a|para)|ire a)/;
// Visitas, citas y reuniones acordadas en el chat.
const VISIT = /(\bpaso por\b|\bpasare por\b|me paso por|nos pasamos|pasamos por|me acerco|vendre|vendra|\bvisita\b|visitar|en vuestras oficinas|en sus oficinas|en vuestra oficina|instalaciones|presencial|desplazamiento)/;
const MEET = /(\bcita\b|quedamos|nos vemos|reunion|reunirnos|llamada|una call|\bcall\b|videollamada|\bmeet\b|un teams)/;
const QUESTION = /\?/;

/** El mensaje en corto, sin las menciones del principio («@Ana García ¿me miras…?» → «¿me miras…?»). */
function excerpt(text, names = []) {
  let t = String(text ?? '').trim();
  for (let again = true; again;) {
    again = false;
    for (const n of names.filter(Boolean).sort((x, y) => y.length - x.length)) {
      if (t.toLowerCase().startsWith(`@${n.toLowerCase()}`)) { t = t.slice(n.length + 1).replace(/^[\s,:]+/, ''); again = true; }
    }
    const m = /^@[^\s,:]+[\s,:]+/.exec(t);
    if (!again && m && !names.length) { t = t.slice(m[0].length); again = true; }
  }
  return clip(t, 140) || clip(text, 140);
}

/**
 * Lo que sale de unas conversaciones. convs: [{ key, kind: oneOnOne | group | meeting | channel | search, label,
 * messages: [normTeamsMsg…], newFrom (ms: solo los posteriores son nuevos), checkedAt (ms: hasta cuándo se sabe que no
 * contestó), pending: [menciones guardadas] }]. Devuelve { found, unsure, pending: Map(key → lista), selfAt: Map(key → ms) }.
 */
export function teamsFindings(convs, { me, now = Date.now(), people = [], orgs = [], db = null, mentionHours = MENTION_HOURS } = {}) {
  const found = [], unsure = [];
  const pending = new Map(), selfAt = new Map();
  const seen = new Set();
  const range = (t) => t != null && t > now - DAY && t < now + 120 * DAY;
  const wait = mentionHours * H;
  for (const c of convs) {
    const msgs = [...c.messages].filter(Boolean).sort((a, b) => a.at - b.at);
    const threadOf = (m) => (c.kind === 'channel' ? m.replyTo || m.id : c.key);
    const repliedAfter = (m) => msgs.some((x) => x.at > m.at && isMe(x, me) && threadOf(x) === threadOf(m));
    for (const x of msgs) if (isMe(x, me)) selfAt.set(c.key, Math.max(selfAt.get(c.key) ?? 0, x.at));
    const keep = [];
    // Las menciones que esperaban: si ha contestado, fuera; si ya pasaron las horas (y se sabe que no contestó), recordatorio.
    for (const p of c.pending ?? []) {
      if (msgs.some((x) => x.at > p.at && isMe(x, me) && (c.kind !== 'channel' || (x.replyTo || x.id) === p.thread))) continue;
      if (p.at < now - 7 * DAY) continue;
      if ((c.checkedAt ?? 0) >= p.at + wait && now >= p.at + wait) found.push(mentionFinding(p, c, { people, orgs, db, mentionHours }));
      else keep.push(p);
    }
    for (let i = 0; i < msgs.length; i += 1) {
      const m = msgs[i];
      if (m.at <= (c.newFrom ?? 0) || m.bot || seen.has(m.id)) continue;
      seen.add(m.id);
      const f = fold(m.text);
      const mine = isMe(m, me);
      const visit = VISIT.test(f), meet = MEET.test(f);
      const when = parseWhen(m.text, m.at);
      const dated = when.due_at != null && range(when.due_at);
      const prev = msgs.slice(0, i).reverse().find((x) => threadOf(x) === threadOf(m));
      const base = baseOf(m, c, { me, mine, people, orgs, db, prev });
      if (mine) {
        if (!(PROMISE.test(f) || visit || meet) || !dated) continue;
        const what = meet ? (/reunion|reunirnos|call|meet|llamada|un teams/.test(f) ? 'Reunión' : 'Cita') : visit ? 'Visita' : 'Prometiste';
        found.push({ ...base, kind: visit || meet ? 'visit' : 'promise', title: clip(`${what}: ${excerpt(m.text, m.mentions.map((x) => x.name))}`, 200), due_at: when.due_at, all_day: !!when.all_day,
          lead_min: (visit || meet) && !when.all_day ? 60 : 0,
          reason: visit || meet ? `Lo acordaste en Teams (${c.label}).` : `Lo prometiste en Teams (${c.label}).` });
        continue;
      }
      const mentioned = mentionsMe(m, me);
      const named = wordIn(f, firstOf(me.name));
      const afterMine = !!prev && isMe(prev, me);
      const addressed = c.kind === 'oneOnOne' || mentioned || named || afterMine || (m.recipients.length === 1 && me.emails.includes(m.recipients[0]));
      if (!addressed) continue;
      const ask = ASK.test(f);
      if ((ask || visit || meet) && dated) {
        const what = meet ? (/reunion|reunirnos|call|meet|llamada|un teams/.test(f) ? 'Reunión' : 'Cita') : visit ? 'Visita' : `Te pide ${m.from ? m.from.split(' ')[0] : 'alguien'}`;
        found.push({ ...base, kind: visit || meet ? 'visit' : 'ask', title: clip(`${what}: ${excerpt(m.text, m.mentions.map((x) => x.name))}`, 200), due_at: when.due_at, all_day: !!when.all_day,
          lead_min: (visit || meet) && !when.all_day ? 60 : 0,
          reason: visit || meet ? `${m.from || 'Alguien'} lo propone en Teams (${c.label}).` : `${m.from || 'Alguien'} te lo pide en Teams (${c.label}), con fecha.` });
        continue;
      }
      const question = QUESTION.test(m.text) || ask;
      if (mentioned && question && !repliedAfter(m)) {
        const p = { id: m.id, at: m.at, from: m.from, text: clip(m.text, 600), link: m.link, thread: threadOf(m), names: m.mentions.map((x) => x.name).slice(0, 5) };
        if (now - m.at >= wait && (c.checkedAt ?? now) >= m.at + wait) { found.push(mentionFinding(p, c, { people, orgs, db, mentionHours })); continue; }
        keep.push(p);
        continue;
      }
      if (ask && !repliedAfter(m)) unsure.push({ ...base, kind: 'ask', title: clip(`Te pide ${m.from ? m.from.split(' ')[0] : 'alguien'}: ${excerpt(m.text, m.mentions.map((x) => x.name))}`, 200),
        reason: `${m.from || 'Alguien'} te lo pide en Teams (${c.label}).` });
    }
    pending.set(c.key, keep.slice(-PENDING_MAX));
  }
  return { found, unsure, pending, selfAt };
}

const keyOf = (m, c) => `teams:${hash(m.id || `${c.key}|${m.at}|${m.text}`)}`;

/** Lo común: de dónde sale, el enlace al mensaje, quién y el cliente, y el mensaje (con el anterior) en la nota. */
function baseOf(m, c, { me, mine, people, orgs, db, prev }) {
  const text = `${m.text} ${c.label}`;
  // Quién: quien escribe (por su correo o su nombre en Personas); si eres tú, la persona del equipo que nombras o la otra del chat.
  let who = null;
  if (!mine) who = people.find((p) => p.email && m.fromEmail && String(p.email).toLowerCase() === m.fromEmail) ?? matchPerson(db, m.from, people);
  if (!who) who = personIn(db, mine ? text : `${text} ${m.from}`, people);
  if (!who && mine && c.kind === 'oneOnOne' && c.other) who = matchPerson(db, c.other, people) ?? { name: c.other };
  const note = [
    `Teams · ${c.label}`,
    prev && prev.id !== m.id ? `${prev.from || 'Alguien'} · ${stamp(prev.at)}: «${clip(prev.text, 300)}»` : null,
    `${mine ? 'Tú' : m.from || 'Alguien'} · ${stamp(m.at)}: «${clip(m.text, 900)}»`,
  ].filter(Boolean).join('\n');
  return {
    source_key: keyOf(m, c), source_ref: clip(m.id, 120), source_label: clip(`Teams · ${c.label}`, 120), source_link: /^https:\/\//.test(m.link) ? m.link : '',
    note, person: who?.name ?? (mine ? '' : m.from), client: clientIn(`${text} ${m.from}`, orgs), message: m, mine,
  };
}

function mentionFinding(p, c, { people, orgs, db, mentionHours }) {
  const m = { id: p.id, at: p.at, from: p.from, text: p.text, link: p.link, fromEmail: '', mentions: [] };
  const who = matchPerson(db, p.from, people);
  const first = p.from ? p.from.split(' ')[0] : 'Alguien';
  return {
    kind: 'mention', source_key: keyOf(m, c), source_ref: clip(p.id, 120), source_label: clip(`Teams · ${c.label}`, 120), source_link: /^https:\/\//.test(p.link ?? '') ? p.link : '',
    title: clip(`Sin responder: ${first} te mencionó · ${excerpt(p.text, p.names ?? [])}`, 200), due_at: null, all_day: false,
    person: who?.name ?? p.from ?? '', client: clientIn(`${p.text} ${c.label}`, orgs),
    note: `Teams · ${c.label}\n${p.from || 'Alguien'} · ${stamp(p.at)}: «${clip(p.text, 900)}»`,
    reason: `${p.from || 'Alguien'} te mencionó en Teams (${c.label}) con una pregunta y no has contestado en más de ${mentionHours} horas.`,
  };
}

/* ---------- hasta dónde se ha leído ---------- */

function cursors(db, user) {
  const map = new Map();
  for (const r of db.prepare('SELECT * FROM reminder_teams_cursor WHERE user_id = ?').all(user.id)) {
    map.set(r.conv_key, { ...r, pending: json(r.pending, []), data: json(r.data, {}) });
  }
  return map;
}

function saveCursor(db, user, key, c) {
  db.prepare(`INSERT INTO reminder_teams_cursor (user_id, conv_key, label, last_at, self_at, pending, data, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id, conv_key) DO UPDATE SET label = excluded.label, last_at = excluded.last_at, self_at = excluded.self_at, pending = excluded.pending,
      data = excluded.data, read_at = excluded.read_at`)
    .run(user.id, key, clip(c.label, 120), Math.round(c.last_at ?? 0), c.self_at ?? null, JSON.stringify(c.pending ?? []).slice(0, 40_000), JSON.stringify(c.data ?? {}).slice(0, 4000), Math.round(c.read_at));
}

/* ---------- camino 1: Microsoft Graph con el conector de «Conectar Microsoft 365» ---------- */

/**
 * El acceso a Graph del primer conector «Microsoft 365 (Graph)» activo con su credencial: { connector, scopes, get(path) }.
 * Permisos delegados (lee con la cuenta que inició sesión). null si no hay ninguno.
 */
export function graphAccess({ db, vault, env = process.env, fetch = globalThis.fetch }) {
  if (!vault?.bearer) return null;
  const P = connectProvider('microsoft');
  const rows = db.prepare("SELECT * FROM connectors WHERE type = 'microsoft_graph' AND enabled = 1 ORDER BY created_at").all();
  for (const row of rows) {
    const config = json(row.config, {});
    if (!config.secret_id) continue;
    let token = null;
    return {
      connector: { id: row.id, name: row.name }, scopes: P ? grantedScopes(P, config) : [],
      async get(path) {
        if (!token || token.expires_at < Date.now() + 60_000) {
          try { token = await vault.bearer(config.secret_id, { purpose: 'Recordatorios: leer Teams' }); } catch (e) {
            throw new TeamsError('reauth', `No hay sesión de Microsoft 365 para leer Teams: en Credenciales, vuelve a iniciar sesión en «${row.name}». (${clip(e.message, 120)})`);
          }
        }
        let res;
        try {
          res = await fetch(`${msGraph(env)}/v1.0${path}`, { headers: { authorization: `Bearer ${token.access_token}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
        } catch (e) { throw new TeamsError('failed', `No se ha podido hablar con Microsoft Graph (${e.name === 'TimeoutError' ? 'tiempo agotado' : 'error de red'}).`); }
        const text = (await res.text()).slice(0, 2_000_000);
        const data = json(text, {});
        if (res.status === 401) throw new TeamsError('reauth', `Microsoft 365 no acepta la sesión: en Credenciales, vuelve a iniciar sesión en «${row.name}».`);
        if (res.status === 403) throw new TeamsError('permission', `Microsoft 365 no deja leer Teams (${clip(data?.error?.code ?? 'Forbidden', 60)}).`);
        // Con el código HTTP a mano: quien comprueba si un correo o un mensaje sigue ahí distingue «ya no existe» (404) de un fallo.
        if (!res.ok) throw Object.assign(new TeamsError('failed', `Microsoft Graph respondió ${res.status}${data?.error?.message ? `: ${clip(data.error.message, 120)}` : ''}.`), { http: res.status });
        return data;
      },
    };
  }
  return null;
}

const enc = encodeURIComponent;
const RECONNECT = 'en Credenciales pulsa «Conectar Microsoft 365», marca «Teams» y pulsa «Volver a conectar» (se reutiliza la misma aplicación).';

/** Lee con Graph: los chats con mensajes nuevos y, si hay permiso, unos cuantos canales. Devuelve { me, convs, read, notes }. */
async function readGraph(db, user, g, { now, cur, caps }) {
  if (!g.scopes.includes('Chat.Read') && !g.scopes.includes('Chat.ReadWrite')) throw new TeamsError('permission', `Microsoft 365 está conectado, pero sin permiso para leer Teams: ${RECONNECT}`);
  const me = meOf(await g.get('/me?$select=id,displayName,mail,userPrincipalName'));
  const since = now - TEAMS_LOOKBACK_DAYS * DAY;
  const convs = [], notes = [];
  let read = 0, calls = 1;
  const chats = ((await g.get(`/me/chats?$expand=lastMessagePreview&$orderby=${enc('lastMessagePreview/createdDateTime desc')}&$top=${caps.chats}`)).value ?? []).slice(0, caps.chats);
  calls += 1;
  for (const ch of chats) {
    const key = `chat:${ch.id}`;
    const c = cur.get(key);
    const from = Math.max(c?.last_at ?? 0, since);
    const last = toolDate(ch.lastMessagePreview?.createdDateTime);
    const kind = ch.chatType === 'oneOnOne' ? 'oneOnOne' : ch.chatType === 'meeting' ? 'meeting' : 'group';
    const others = (ch.members ?? []).map((x) => x.displayName).filter((n) => n && fold(n) !== fold(me.name));
    const label = kind === 'oneOnOne' ? `Chat con ${c?.data?.other || others[0] || 'una persona'}` : clip(ch.topic || c?.label || 'Chat de grupo', 80);
    const conv = { key, kind, label, other: c?.data?.other || others[0] || '', messages: [], newFrom: from, checkedAt: now, pending: c?.pending ?? [], last_at: c?.last_at ?? 0, self_at: c?.self_at ?? null };
    if (last != null && last > from && read < caps.messages) {
      const top = Math.min(20, Math.max(5, caps.messages - read));
      const list = (await g.get(`/me/chats/${enc(ch.id)}/messages?$top=${top}&$orderby=${enc('createdDateTime desc')}`)).value ?? [];
      calls += 1;
      conv.messages = list.map(normTeamsMsg).filter(Boolean);
      const fresh = conv.messages.filter((m) => m.at > from);
      read += fresh.length;
      conv.last_at = Math.max(conv.last_at, ...conv.messages.map((m) => m.at));
      if (kind === 'oneOnOne' && !conv.other) conv.other = conv.messages.find((m) => !isMe(m, me))?.from ?? '';
      if (kind === 'oneOnOne' && conv.other) conv.label = `Chat con ${conv.other}`;
    } else if (!c?.pending?.length) continue; // nada nuevo ni pendiente: ni se toca
    convs.push(conv);
  }
  // Canales: hace falta ChannelMessage.Read.All (las conexiones de antes no lo tienen).
  if (!g.scopes.includes('ChannelMessage.Read.All')) notes.push(`Para leer también los canales, ${RECONNECT}`);
  else {
    try { read += await readChannels(db, user, g, { now, cur, caps, me, convs, since, left: caps.messages - read }); } catch (e) {
      if (!(e instanceof TeamsError) || e.status !== 'permission') throw e;
      notes.push(`Sin permiso para leer los canales: ${RECONNECT}`);
    }
  }
  return { me, convs, read, calls, notes };
}

/** Los canales: la lista (una vez al día) y, en cada vuelta, unos pocos: primero en los que escribes y los que hace más que no se leen. */
async function readChannels(db, user, g, { now, cur, caps, me, convs, since, left }) {
  const list = cur.get('teams-list');
  let channels = list?.data?.channels ?? [];
  if (!list || list.read_at < now - LIST_EVERY) {
    channels = [];
    const teams = ((await g.get('/me/joinedTeams?$select=id,displayName')).value ?? []).slice(0, TEAMS_TEAMS_MAX);
    for (const t of teams) {
      const chs = (await g.get(`/teams/${enc(t.id)}/channels?$select=id,displayName,webUrl`)).value ?? [];
      for (const c of chs) if (channels.length < TEAMS_CHANNELS_MAX) channels.push({ team: t.id, channel: c.id, label: clip(`${t.displayName} › ${c.displayName}`, 80) });
    }
    const row = { label: 'Equipos y canales', last_at: 0, self_at: null, pending: [], data: { channels }, read_at: now };
    saveCursor(db, user, 'teams-list', row);
    cur.set('teams-list', row);
  }
  const keyOfCh = (c) => `channel:${c.team}|${c.channel}`;
  const active = (c) => (cur.get(keyOfCh(c))?.self_at ?? 0) > now - SELF_ACTIVE_DAYS * DAY;
  const pick = [...channels].sort((a, b) => Number(active(b)) - Number(active(a)) || (cur.get(keyOfCh(a))?.read_at ?? 0) - (cur.get(keyOfCh(b))?.read_at ?? 0)).slice(0, caps.channels);
  let read = 0;
  for (const ch of pick) {
    if (read >= left) break;
    const key = keyOfCh(ch);
    const c = cur.get(key);
    const from = Math.max(c?.last_at ?? 0, since);
    const roots = (await g.get(`/teams/${enc(ch.team)}/channels/${enc(ch.channel)}/messages?$top=15&$expand=replies`)).value ?? [];
    const all = [];
    for (const r of roots) {
      const root = normTeamsMsg(r);
      if (root) all.push(root);
      for (const rep of r.replies ?? []) { const x = normTeamsMsg({ replyToId: r.id, ...rep }); if (x) all.push(x); }
    }
    const fresh = all.filter((m) => m.at > from);
    read += fresh.length;
    convs.push({ key, kind: 'channel', label: ch.label, messages: all, newFrom: from, checkedAt: now, pending: c?.pending ?? [], last_at: Math.max(c?.last_at ?? 0, ...all.map((m) => m.at)), self_at: c?.self_at ?? null });
  }
  return read;
}

/* ---------- camino 2: el conector de Microsoft 365 (el mismo que lee el correo) ---------- */

/** Lee con chat_message_search (lo nuevo desde la última vez, en chats y canales) y get_me. Cada llamada cuenta en el tope del día. */
async function readSearch(db, user, tools, { now, cur, caps, money, callUsd, jsonOf, listIn }) {
  if (!tools.has('get_me')) throw new TeamsError('unavailable', 'El conector de Microsoft 365 no tiene «get_me»: sin saber quién eres no se puede leer Teams.');
  if (!money.take(callUsd)) throw new TeamsError('budget', 'Tope diario de consultas alcanzado.');
  const me = meOf(jsonOf(await tools.read('get_me', {})));
  const c = cur.get('search');
  const from = Math.max(c?.last_at ?? 0, now - TEAMS_LOOKBACK_DAYS * DAY);
  const msgs = [];
  let calls = 1;
  for (let offset = 0; msgs.length < caps.messages && offset < caps.messages; offset += 25) {
    if (!money.take(callUsd)) break;
    calls += 1;
    const out = jsonOf(await tools.read('chat_message_search', { query: '*', afterDateTime: new Date(from + 1000).toISOString(), limit: 25, offset }));
    const list = listIn(out).map(normTeamsMsg).filter(Boolean);
    msgs.push(...list);
    const more = listIn(out).some((x) => x.nextOffset != null) || (out && typeof out === 'object' && !Array.isArray(out) && out.nextOffset != null);
    if (list.length < 25 && !more) break;
  }
  // Una conversación por chat o canal (o una sola si la búsqueda no dice de dónde es cada mensaje).
  const by = new Map();
  for (const m of msgs.slice(0, caps.messages)) {
    const k = m.chatId ? `chat:${m.chatId}` : m.channelId ? `channel:${m.teamId}|${m.channelId}` : 'search';
    if (!by.has(k)) {
      const prev = cur.get(k);
      by.set(k, { key: k, kind: m.channelId ? 'channel' : m.chatType === 'oneOnOne' ? 'oneOnOne' : m.chatId ? (m.chatType || 'group') : 'search',
        label: clip(m.where || prev?.label || (m.channelId ? 'Canal' : 'Chat'), 80), messages: [], newFrom: Math.max(prev?.last_at ?? 0, from), checkedAt: now,
        pending: prev?.pending ?? [], last_at: prev?.last_at ?? 0, self_at: prev?.self_at ?? null });
    }
    by.get(k).messages.push(m);
  }
  for (const conv of by.values()) {
    if (conv.kind === 'oneOnOne' && conv.label === 'Chat') { const o = conv.messages.find((m) => !isMe(m, me)); if (o?.from) conv.label = `Chat con ${o.from}`; }
    conv.last_at = Math.max(conv.last_at, ...conv.messages.map((m) => m.at));
  }
  // Las menciones que esperaban en conversaciones sin nada nuevo: la búsqueda lo ve todo, así que se sabe que no contestó.
  for (const [k, v] of cur) if (!by.has(k) && k !== 'teams-list' && v.pending?.length) by.set(k, { key: k, kind: k.startsWith('channel:') ? 'channel' : 'group', label: v.label, messages: [], newFrom: v.last_at, checkedAt: now, pending: v.pending, last_at: v.last_at, self_at: v.self_at });
  const searchCur = { label: 'Búsqueda', last_at: Math.max(c?.last_at ?? 0, ...msgs.map((m) => m.at)), self_at: null, pending: [], data: {}, read_at: now };
  return { me, convs: [...by.values()], read: msgs.length, calls, notes: [], after: () => saveCursor(db, user, 'search', searchCur) };
}

/* ---------- la vuelta de Teams ---------- */

/**
 * Busca en Teams para una persona. Devuelve { status, note, found: [hallazgos para guardar], unsure, read }.
 * graph: graphAccess (o uno de mentira en las pruebas). tools: el lector de conectores (chat_message_search y get_me).
 */
export async function detectTeams(db, user, { graph = null, tools = null, now = Date.now(), money, callUsd = 0.02, people = [], orgs = [], selfName = '', jsonOf, listIn, cfg = {} } = {}) {
  const caps = {
    chats: Number(cfg.TEAMIT_REMINDERS_TEAMS_CHATS ?? TEAMS_CHATS_PER_RUN),
    messages: Number(cfg.TEAMIT_REMINDERS_TEAMS_MESSAGES ?? TEAMS_MESSAGES_PER_RUN),
    channels: Number(cfg.TEAMIT_REMINDERS_TEAMS_CHANNELS ?? TEAMS_CHANNELS_PER_RUN),
  };
  const mentionHours = Number(cfg.TEAMIT_REMINDERS_MENTION_HOURS ?? MENTION_HOURS);
  const viaSearch = !!tools?.has?.('chat_message_search');
  if (!graph && !viaSearch) {
    return { status: 'unavailable', note: 'Teams no está conectado: en Credenciales pulsa «Conectar Microsoft 365» y marca «Teams» (solo leer).', found: [], unsure: [], read: 0 };
  }
  const cur = cursors(db, user);
  const r = graph ? await readGraph(db, user, graph, { now, cur, caps }) : await readSearch(db, user, tools, { now, cur, caps, money, callUsd, jsonOf, listIn });
  if (!r.me.name && !r.me.id) throw new TeamsError('failed', 'Microsoft 365 no dice con qué cuenta se ha entrado.');
  if (!ownsAccount(db, user, r.me, selfName)) {
    return { status: 'unavailable', found: [], unsure: [], read: 0,
      note: `La cuenta de Microsoft 365 conectada es de ${r.me.name || r.me.emails[0] || 'otra persona'}, no tuya: no se lee su Teams. Pon tu correo de Microsoft 365 en tu ficha de Personas si es la tuya.` };
  }
  const out = teamsFindings(r.convs, { me: r.me, now, people, orgs, db, mentionHours });
  // Hasta dónde se ha leído cada conversación (y lo que espera): nada se vuelve a leer.
  for (const c of r.convs) {
    saveCursor(db, user, c.key, { label: c.label, last_at: c.last_at, self_at: Math.max(c.self_at ?? 0, out.selfAt.get(c.key) ?? 0) || null,
      pending: out.pending.get(c.key) ?? [], data: c.other ? { other: c.other } : cur.get(c.key)?.data ?? {}, read_at: now });
  }
  r.after?.();
  const chats = r.convs.filter((c) => c.kind !== 'channel' && c.messages.length).length, chans = r.convs.filter((c) => c.kind === 'channel').length;
  return {
    status: 'ok', found: out.found, unsure: out.unsure, read: r.read,
    note: [`${r.read} mensajes nuevos de Teams leídos (${chats} chats${chans ? `, ${chans} canales` : ''}${graph ? '' : ', con la búsqueda de Microsoft 365'})`, ...r.notes].join('. '),
  };
}
