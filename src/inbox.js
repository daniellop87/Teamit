import { itemInterrupts, listItems } from './watch.js';
import { cleanupInbox } from './inbox_cleanup.js';
import { avisoSettings, needsApproval, noiseOffer, publicSettings } from './avisos_scope.js';
import { groupByPerson, pendingDigest, personOf } from './team_digest.js';
import { handPlan } from './avisos_hand.js';
import { INBOX_ID } from './watch_catalog.js';
import { listActions } from './connector_actions.js';
import { answerQuestion } from './messaging.js';
import { recordUndo } from './undo.js';
import { changeSentence, forWhom } from './change_glance.js';
import { timeNudges } from './timetrack.js';
import { vaultInboxItems } from './vault_view.js';
import { reminderInboxItems } from './reminders.js';
import { learnedInboxItems } from './userlearn.js';
import { dudasInboxItems } from './aprendizaje.js';
import { briefing, retriageOffer } from './manager.js';
import { pendientesCount, pendientesInboxItems } from './pendientes.js';
import { splitWho } from './watch_why.js';
import { toolGapInboxItems, toolRequestsInboxItems } from './hub_requests.js';
import { answerActions, describeChangeRow, describePlanRow, describeVmRow } from './permission_requests.js';

/**
 * Bandeja de lo que espera a una persona, en un solo sitio: preguntas de los agentes, decisiones (planes, cambios,
 * propuestas del IT Manager, máquinas), avisos de las vigilancias y trabajo terminado que revisar.
 * Cada elemento trae quién lo pide, qué pide, qué propone y las acciones que puede hacer esa persona, con su ruta de la API:
 * así Teamit de escritorio (y cualquier pantalla) lo enseña y actúa sin saber de cada tipo.
 *
 * { key, kind, id, severity: urgent|normal|info, who: {id, name, title}, from, title, body, ask, proposal, link, source,
 *   options[], project_id, ticket_id, created_at, actions: [{ id, label, method, path, body?, primary?, reply? }] }
 * Los avisos traen además lo de un vistazo: { tldr, facts: [{label, value, kind}], due: 'AAAA-MM-DD', decide, research } y,
 * si se sabe, de quién es: { owner: 'Andrés Fierro', mine: true|false, owner_kind: 'user'|'other'|'none' } (si no se sabe, no vienen),
 * y para agrupar y filtrar: { watch_name, client, person (quien envió o abrió lo que se vio), since: 'AAAA-MM-DD' } (lo que no se sabe no viene).
 * Los cambios propuestos (change, y proposal cuando es un cambio en un sistema) traen además: sentence (qué va a pasar, en
 * castellano llano), for_whom (a quién asigna trabajo, por su nombre), origin ({ task, root, alert, source: {label, link},
 * client, project, chat }), connector_name, tool y arguments (para «Detalles»), group (la tarea de la que salen) y la acción
 * «Pedir otra cosa» ({ id: 'redirect', redirect: true }: se envía con { text }).
 *
 * «Solo lo mío» (avisos_scope.js): cada elemento trae scope ('mine' | 'team') y belongs_to (de quién es: «Tú» o el nombre). En items solo va lo
 * tuyo (y lo que pide tu aprobación o todo, según «Qué me interrumpe»); lo tuyo que no interrumpe (su vigilancia está
 * apagada) va con quiet: true. Lo del equipo va aparte, en team: { total, people: [{ name, count, urgent, top, items }] },
 * y no cuenta ni sube. El «Resumen del equipo» del día es un elemento más (kind 'digest', info y quiet): cuenta, no sube.
 * counts solo cuenta lo que interrumpe. Con ?hand=1 (Teamit de escritorio) cada elemento trae pop y pierce (avisos_hand.js).
 */

const RECENT_MS = 14 * 86400e3;
const RANK = { urgent: 0, normal: 1, info: 2 };
const KIND_RANK = { tool_gap: 1, digest: 5, question: 0, meeting: 0, approval: 1, change: 1, vm: 1, access: 1, reauth: 1, proposal: 2, notice: 2, blocked: 3, time: 3, review: 4, reminder: 0, learned: 5, dudas: 5, mejoras_hub: 5, gestion: 1 };
/** Una reunión se recuerda (la mano se levanta) desde 15 minutos antes; deja de verse media hora después de empezar. */
export const MEETING_SOON_MS = 15 * 60_000;
export const MEETING_GONE_MS = 30 * 60_000;

/** De quién es un cambio: lo que sabe su origen (el aviso que lo empezó). */
const ownerOf = (o = {}) => ({
  ...(o.owner ? { owner: o.owner } : {}), ...(typeof o.mine === 'boolean' ? { mine: o.mine } : {}), ...(o.owner_kind ? { owner_kind: o.owner_kind } : {}),
});
const json = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
const clip = (s, n) => (s == null ? '' : String(s).replace(/\s+\n/g, '\n').trim().slice(0, n));
const act = (id, label, method, path, extra = {}) => ({ id, label, method, path, ...extra });
/**
 * «Indicar cómo hacerlo»: en todo lo que pide un agente. Abre el formulario en el sitio (TM.handleGo) o, fuera de la
 * aplicación, Teamit en esa pantalla. Ver indicar.js.
 */
export const howtoAct = (kind, id) => act('howto', 'Indicar cómo hacerlo', 'GO', `#/indicar/${kind}/${id}`, { howto: { kind, id } });
/** Lo de un vistazo de un aviso (tldr, datos clave, fecha límite, decisión), tal como lo validó watch.js. */
const glance = (b, i) => ({
  tldr: clip(b.tldr, 120), facts: Array.isArray(b.facts) ? b.facts.slice(0, 4) : [], due: typeof b.due === 'string' ? b.due : '',
  decide: clip(b.decide, 80), research: clip(i.research, 500),
  ...(typeof b.owner === 'string' && b.owner.trim() ? { owner: clip(b.owner, 60) } : {}),
  ...(typeof b.mine === 'boolean' ? { mine: b.mine } : {}),
  ...(['user', 'other', 'none'].includes(b.owner_kind) ? { owner_kind: b.owner_kind } : {}),
});
/** La última comprobación del aviso contra su origen (watch_recheck.js): cuándo, cómo fue, qué cambió y si se actualizó. */
const checkOf = (i) => ({
  check: i.checked_at ? { at: i.checked_at, state: i.check_state ?? 'ok', note: clip(i.check_note, 300), changes: Array.isArray(i.check_changes) ? i.check_changes.slice(0, 6) : [] } : null,
  updated: !!i.updated,
  ...(i.brief?.before && typeof i.brief.before === 'object' ? { before: { title: clip(i.brief.before.title, 200), tldr: clip(i.brief.before.tldr, 120), decide: clip(i.brief.before.decide, 80) } } : {}),
});
/**
 * Para agrupar y filtrar la Bandeja: el cliente (lo que dijo la revisión o la empresa de «Persona · Empresa»), la persona
 * de lo que se vio (quien envió el correo o abrió la incidencia) y desde cuándo está pendiente. Lo que no se sabe no viene.
 */
const about = (b) => {
  const ev = b.evidence && typeof b.evidence === 'object' ? b.evidence : {};
  const split = splitWho(b.who);
  const client = clip(b.client || split.company, 120);
  const person = clip(ev.from || split.person, 120);
  return { ...(client ? { client } : {}), ...(person ? { person } : {}), ...(typeof b.since === 'string' && b.since ? { since: b.since.slice(0, 10) } : {}) };
};

/**
 * Un botón de un aviso, con su ruta. Lo que hace el servidor va a /act con su clave (el servidor la busca entre las que
 * resolvió: no se fía de lo que mande la pantalla). confirm: true → la pantalla pide antes el resumen y enseña el texto
 * editable («¿Lo envío a Gestión?»). abrir y asignar los hace la pantalla (track: se apunta lo elegido).
 */
export function avisoAction(i, x, { primary = false } = {}) {
  const base = { id: INBOX_ID[x.type] ?? x.type, type: x.type, key: x.key, label: x.label, icon: x.icon, risk: x.risk,
    ...(primary ? { primary: true } : {}), ...(x.porque ? { porque: x.porque } : {}), ...(x.fixed ? { fixed: true } : {}) };
  const actPath = `/api/watch/items/${i.id}/act`;
  if (x.type === 'abrir') return { ...base, method: 'OPEN', path: x.params.link, track: { path: actPath, body: { key: x.key } } };
  if (x.type === 'asignar') return { ...base, method: 'GO', path: `#/bandeja/aviso/${i.id}/asignar` };
  if (x.confirm) return { ...base, method: 'POST', path: actPath, body: { key: x.key }, confirm: true, ...(x.off ? { off: x.off } : {}), ...(x.owner ? { owner: x.owner } : {}) };
  return { ...base, method: 'POST', path: actPath, body: { key: x.key }, ...(x.type === 'agente' ? { agents: x.params.agents ?? [] } : {}) };
}

/**
 * Junta en un solo elemento las preguntas y decisiones de un mismo proyecto de trabajo (dos o más): «Agora necesita 3 cosas de
 * ti», con cada una en la lista y «Abrir el proyecto» (allí se contestan, en «Depende de ti»). Cambia items en el sitio.
 */
export function groupByWork(db, items) {
  const by = new Map();
  for (const it of items) if (it.kind === 'question' && it.work_id) by.set(it.work_id, [...(by.get(it.work_id) ?? []), it]);
  for (const [workId, list] of by) {
    if (list.length < 2) continue;
    const name = db.prepare('SELECT name FROM work_projects WHERE id = ?').get(workId)?.name ?? 'El proyecto';
    const first = list.reduce((a, b) => (a.created_at <= b.created_at ? a : b));
    const keys = new Set(list.map((x) => x.key));
    for (let i = items.length - 1; i >= 0; i -= 1) if (keys.has(items[i].key)) items.splice(i, 1);
    items.push({
      key: `work:${workId}:${list.map((x) => x.id).sort().join(',').slice(0, 200)}`, kind: 'question', id: workId, severity: 'normal', who: first.who,
      title: `${name} necesita ${list.length} cosas de ti`, ask: 'Contéstalas juntas en el proyecto', context: name,
      body: list.map((x) => `- ${clip(x.title, 160)}`).join('\n'), options: [], grouped: list.map((x) => ({ key: x.key, id: x.id, title: x.title, link: x.link })),
      project_id: first.project_id, work_id: workId, created_at: Math.max(...list.map((x) => x.created_at)), link: `#/proyecto/${workId}`,
      actions: [act('open', 'Abrir el proyecto', 'GO', `#/proyecto/${workId}`, { primary: true })],
    });
  }
  return items;
}

export function buildInbox(db, user, access, now = Date.now(), { vault = null, hand = false } = {}) {
  const uid = user.id ?? db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)?.id ?? null;
  const settings = avisoSettings(db, { id: uid });
  const team = [];
  const agents = new Map(db.prepare('SELECT id, name, title FROM agents').all().map((a) => [a.id, a]));
  const who = (id) => {
    const a = agents.get(id);
    // kind: 'agent' — quien pide es un agente (la tarjeta lo dice «Agente», con su avatar; nunca «Persona»).
    return a ? { id: a.id, name: a.name, title: a.title, kind: 'agent' } : { id: id ?? null, name: id === 'it-manager' || !id ? 'IT Manager' : id, title: '', ...(id === 'it-manager' || !id ? { kind: 'agent' } : {}) };
  };
  const manager = (pid) => (pid ? access.isManager(pid) : access.admin);
  const scope = (col) => {
    const s = access.sql(col);
    return access.admin ? s : { clause: `(${s.clause})`, args: s.args };
  };
  const items = [];

  // Preguntas de los agentes: el ticket está parado hasta que contestes.
  {
    const s = scope('t.project_id');
    const rows = db.prepare(
      `SELECT m.*, t.title AS ticket_title, t.project_id, t.work_id FROM messages m JOIN tickets t ON t.id = m.ticket_id
       WHERE m.kind = 'pregunta' AND m.status = 'pending' AND ${s.clause} ORDER BY m.created_at DESC LIMIT 50`,
    ).all(...s.args);
    for (const m of rows) {
      items.push({
        key: `question:${m.id}`, kind: 'question', id: m.id, severity: 'normal', who: who(m.from_agent),
        title: clip(m.body, 400), body: '', ask: '', context: m.ticket_title, options: json(m.options, []),
        project_id: m.project_id, ticket_id: m.ticket_id, work_id: m.work_id ?? null, created_at: m.created_at, link: `#/tickets/${m.ticket_id}`,
        actions: [act('answer', 'Responder', 'POST', `/api/questions/${m.id}/answer`, { primary: true, reply: true }), howtoAct('question', m.id)],
      });
    }
  }

  // Decisiones de un proyecto de trabajo que solo puede tomar quien lo pidió (o un administrador). Lo demás del panel
  // (hallazgos, datos que faltan) se queda en el proyecto: la Bandeja es solo para lo que te toca decidir.
  {
    const s = scope('w.project_id');
    const rows = db.prepare(
      `SELECT n.*, w.name AS work_name, w.project_id, w.created_by FROM work_notes n JOIN work_projects w ON w.id = n.work_id
       WHERE n.kind = 'por_decidir' AND n.status = 'open' AND w.archived_at IS NULL AND ${s.clause} ORDER BY n.importance DESC, n.created_at DESC LIMIT 20`,
    ).all(...s.args);
    for (const n of rows) {
      if (!(access.admin || n.created_by === user.username)) continue;
      items.push({
        key: `workdecision:${n.id}`, kind: 'question', id: n.id, severity: 'normal', who: n.agent_id ? who(n.agent_id) : who('it-manager'),
        title: clip(n.title, 400), body: '', ask: 'Hay que decidir en el proyecto', context: n.work_name, options: [],
        project_id: n.project_id, ticket_id: n.ticket_id, work_id: n.work_id, created_at: n.created_at, link: `#/proyecto/${n.work_id}`,
        actions: [act('open', 'Decidir', 'GO', `#/proyecto/${n.work_id}`, { primary: true })],
      });
    }
  }

  // Planes que esperan permiso para actuar.
  {
    const s = scope('ap.project_id');
    const rows = db.prepare(
      `SELECT ap.*, t.title AS ticket_title FROM approvals ap JOIN tickets t ON t.id = ap.ticket_id
       WHERE ap.status = 'pending' AND ${s.clause} ORDER BY ap.created_at DESC LIMIT 50`,
    ).all(...s.args);
    for (const a of rows) {
      if (!manager(a.project_id)) continue;
      try { a.perm = describePlanRow(db, a, { title: a.ticket_title, priority: db.prepare('SELECT priority FROM tickets WHERE id = ?').get(a.ticket_id)?.priority }, access); } catch { a.perm = null; }
      items.push({
        key: `approval:${a.id}`, kind: 'approval', id: a.id, severity: 'normal', who: who(a.agent_id),
        title: a.ticket_title, ask: 'Pide permiso para actuar', body: clip(a.plan_text, 700), proposal: '',
        project_id: a.project_id, ticket_id: a.ticket_id, created_at: a.created_at, link: `#/tickets/${a.ticket_id}`,
        actions: [...(a.perm
          ? answerActions(a.perm, { onceId: 'approve', denyId: 'reject' })
          : [
            act('approve', 'Aprobar', 'POST', `/api/approvals/${a.id}/approve`, { primary: true, body: {} }),
            act('reject', 'Rechazar', 'POST', `/api/approvals/${a.id}/reject`, { body: { reason: 'Rechazado desde el escritorio' } }),
          ]), howtoAct('plan', a.id)],
      });
    }
  }

  // Cambios en sistemas externos que un agente ha preparado y no se hacen sin ti.
  for (const c of listActions(db, access, { status: 'proposed' })) {
    if (!manager(c.project_id)) continue;
    items.push({
      key: `change:${c.id}`, kind: 'change', id: c.id, severity: 'normal', who: who(c.agent_id),
      title: c.title, ask: `Quiere cambiar algo en ${c.connector_name || 'un sistema externo'}`, body: clip(c.reason, 500),
      proposal: `${c.connector_name ?? ''} › ${c.tool}`.trim(), context: c.ticket_title,
      tldr: c.sentence, sentence: c.sentence, for_whom: c.for_whom, origin: c.origin, ...ownerOf(c.origin),
      connector_name: c.connector_name, tool: c.tool, arguments: c.arguments, group: c.source_type === 'ticket' ? c.source_id : null,
      project_id: c.project_id, ticket_id: c.source_type === 'ticket' ? c.source_id : null, created_at: c.created_at, link: '#/aprobaciones',
      perm: c.perm,
      actions: [
        ...answerActions(c.perm, { onceId: 'apply', denyId: 'dismiss' }).filter((x) => x.id === 'apply' || x.id === 'always'),
        ...(c.source_type === 'ticket' ? [howtoAct('change', c.id), act('redirect', 'Pedir otra cosa', 'POST', `/api/changes/${c.id}/redirect`, { body: {}, redirect: true })] : []),
        ...answerActions(c.perm, { onceId: 'apply', denyId: 'dismiss' }).filter((x) => x.id === 'dismiss' || x.id === 'never'),
      ],
    });
  }

  // Avisos de las vigilancias (lo pospuesto vuelve solo cuando toca).
  for (const i of listItems(db, user, { status: 'new', limit: 150 })) {
    if (i.snoozed_until && i.snoozed_until > now) continue;
    const b = i.brief ?? {};
    // «¿Es mío?»: lo tuyo va a items (si su vigilancia no te interrumpe, en silencio); lo del equipo, aparte.
    const scope = i.scope === 'team' ? 'team' : 'mine';
    const interrupt = itemInterrupts(i, settings.level);
    const approval = needsApproval(b, i.title);
    const sink = interrupt ? items : scope === 'team' ? team : items;
    const tag = { scope, scope_why: i.scope_why || '', belongs_to: scope === 'team' ? personOf(b) : 'Tú', interrupt, ...(approval ? { approval: true } : {}), ...(!interrupt && scope === 'mine' ? { quiet: true } : {}) };
    // Reuniones: tarjeta para prepararla. Tranquila hasta 15 minutos antes; entonces cambia de clave y la mano se levanta.
    if (b.starts_at) {
      if (b.starts_at < now - MEETING_GONE_MS) continue;
      const soon = b.starts_at - now <= MEETING_SOON_MS;
      sink.push({ ...tag,
        key: `meeting:${i.id}${soon ? ':soon' : ''}`, kind: 'meeting', id: i.id, severity: soon ? (i.severity === 'urgent' ? 'urgent' : 'normal') : 'info',
        who: who('it-manager'), from: clip(b.who, 120), title: i.title, ask: clip(b.ask, 300), body: clip(i.summary, 600),
        proposal: clip(b.action || i.proposal, 300), source: b.source || 'calendario', link: b.link || '#/avisos', starts_at: b.starts_at, soon,
        created_at: i.created_at, ...glance(b, i), ...about(b), watch_name: i.watch_name, ...checkOf(i),
        actions: [
          ...(b.link ? [act('open', 'Entrar', 'OPEN', b.link, { primary: true })] : []),
          act('dismiss', 'Listo', 'POST', `/api/watch/items/${i.id}/dismiss`, { body: {}, primary: !b.link }),
        ],
      });
      continue;
    }
    // «El Manager digiere» (manager.js): lo ya pensado no es una tarjeta, va al «Parte del día». Solo lo que de verdad decides
    // tú y puede interrumpir (lo crítico, dentro del tope del día) llega como tarjeta, diciendo qué revisó y qué propone.
    let mgr = null;
    if (i.triage) {
      if (!(i.triage === 'decide' && i.triage_interrupt === 1)) {
        if (scope === 'team') team.push({ ...tag, interrupt: false, key: `notice:${i.id}`, kind: 'notice', id: i.id, severity: 'info', who: who('it-manager'), title: i.title, ask: clip(b.ask, 300), body: clip(i.summary, 600), source: b.source || '', link: b.link || '#/avisos', created_at: i.created_at, ...glance(b, i), why: i.why, watch_name: i.watch_name, ...about(b), ...checkOf(i), actions: [] });
        continue;
      }
      mgr = json(i.triage_info, {});
    }
    // Los botones y las preguntas son dinámicos: los eligió el IT Manager del catálogo (o son los de reserva). Ver avisoAction.
    let acciones = i.acciones ?? [];
    const recKey = mgr?.plan?.key;
    if (recKey) acciones = [...acciones.filter((x) => x.key === recKey), ...acciones.filter((x) => x.key !== recKey)];
    const actions = acciones.map((x, n) => avisoAction(i, x, { primary: n === 0 }));
    const questions = (i.preguntas ?? []).map((q) => ({ text: q.text, answers: q.answers.map((r) => ({ label: r.label, action: avisoAction(i, { ...r.action, key: r.key }) })) }));
    sink.push({ ...tag,
      key: `notice:${i.id}`, kind: 'notice', id: i.id, severity: i.severity === 'urgent' ? 'urgent' : i.severity === 'info' ? 'info' : 'normal',
      who: who('it-manager'), from: clip(b.who, 120), title: i.title, ask: clip(b.ask, 300), body: clip(i.summary, 600),
      proposal: clip(b.action || i.proposal, 300), source: b.source || '', link: b.link || '#/avisos', reminder: Boolean(i.reminded_at),
      created_at: i.reminded_at || i.created_at, ...glance(b, i),
      // Por qué te aviso: la misma frase en todas las pantallas (watch_why.js).
      why: i.why, watch_name: i.watch_name, ...about(b), ...checkOf(i),
      actions, questions, actions_from: i.origen,
      ...(mgr ? { interrupt: true, decide: mgr.line || mgr.say || '', manager: { say: mgr.say, why: mgr.why, seen: mgr.seen, critical: !!mgr.critical, situation: mgr.situation } } : {}),
    });
  }

  // Lo que el IT Manager te propuso en una conversación y sigue sin respuesta.
  {
    const rows = db.prepare(
      `SELECT a.*, c.project_id AS conv_project_id, c.title AS conv_title FROM chat_actions a JOIN chat_conversations c ON c.id = a.conversation_id
       WHERE c.created_by = ? AND a.status = 'proposed' ORDER BY a.created_at DESC LIMIT 20`,
    ).all(user.username);
    for (const a of rows) {
      const p = json(a.payload, {});
      const list = Array.isArray(p.tickets) ? p.tickets.map((t) => t?.title).filter(Boolean) : [];
      // Un cambio en un sistema propuesto en el chat: se cuenta igual que los de las tareas, y se puede pedir otra cosa.
      const call = a.kind === 'connector_call';
      const canRedirect = call && manager(a.conv_project_id ?? 'general');
      const sentence = call ? changeSentence({ ...p, title: a.title }) : '';
      // El cambio de un sistema propuesto en el chat se contesta con las mismas tres respuestas (menos «dar acceso» y «asignar», que son siempre de una persona).
      let chatPerm = null;
      if (call && canRedirect && !p.assign && p.connector_id !== 'teamit-integraciones') {
        try { chatPerm = describeChangeRow(db, { id: a.id, chat: true, agent_id: 'it-manager', project_id: a.conv_project_id ?? null, title: a.title, connector_id: p.connector_id, connector_name: p.connector_name, tool: p.tool, arguments: p.arguments ?? {}, for_whom: p.for_whom }, access); } catch { chatPerm = null; }
      }
      items.push({
        key: `proposal:${a.id}`, kind: 'proposal', id: a.id, severity: 'info', who: who('it-manager'),
        title: a.title, ask: 'Te lo propuso en una conversación', body: list.slice(0, 5).map((t) => '· ' + t).join('\n'),
        created_at: a.created_at, link: '#/conversacion/' + a.conversation_id,
        ...(call ? {
          tldr: sentence, sentence, for_whom: forWhom(p.arguments, p.for_whom), connector_name: p.connector_name, tool: p.tool, arguments: p.arguments ?? {},
          origin: { chat: true, conversation: { id: a.conversation_id, title: clip(a.conv_title, 120) } }, mine: true, owner_kind: 'user',
        } : {}),
        ...(chatPerm ? { perm: chatPerm } : {}),
        actions: chatPerm ? [
          ...answerActions(chatPerm, { onceId: 'apply', denyId: 'dismiss' }).filter((x) => x.id === 'apply' || x.id === 'always'),
          ...(canRedirect ? [howtoAct('chat', a.id), act('redirect', 'Pedir otra cosa', 'POST', `/api/chat/actions/${a.id}/redirect`, { body: {}, redirect: true })] : []),
          ...answerActions(chatPerm, { onceId: 'apply', denyId: 'dismiss' }).filter((x) => x.id === 'dismiss' || x.id === 'never'),
        ] : [
          act('apply', call ? 'Aplicar' : 'Adelante', 'POST', `/api/chat/actions/${a.id}/apply`, { primary: true, body: {} }),
          ...(canRedirect ? [act('redirect', 'Pedir otra cosa', 'POST', `/api/chat/actions/${a.id}/redirect`, { body: {}, redirect: true })] : []),
          act('dismiss', 'Descartar', 'POST', `/api/chat/actions/${a.id}/dismiss`, { body: {} }),
        ],
      });
    }
  }

  // Máquinas virtuales que un agente ha pedido.
  {
    const s = scope('v.project_id');
    const rows = db.prepare(`SELECT v.* FROM vms v WHERE v.status = 'pending_approval' AND ${s.clause} ORDER BY v.created_at DESC LIMIT 20`).all(...s.args);
    for (const v of rows) {
      if (!manager(v.project_id)) continue;
      try { v.perm = describeVmRow(db, v, access); } catch { v.perm = null; }
      items.push({
        key: `vm:${v.id}`, kind: 'vm', id: v.id, severity: 'normal', who: who(v.agent_id),
        title: `Máquina «${v.name}»`, ask: 'Pide una máquina de pruebas', body: clip(v.purpose, 400),
        proposal: `${v.template_name} · ${v.cores} CPU · ${Math.round((v.memory_mb || 0) / 1024)} GB`,
        project_id: v.project_id, ticket_id: v.ticket_id, created_at: v.created_at, link: '#/laboratorio',
        perm: v.perm,
        actions: [...(v.perm ? answerActions(v.perm, { onceId: 'approve', denyId: 'reject' }) : [
          act('approve', 'Aprobar', 'POST', `/api/vms/${v.id}/approve`, { primary: true, body: {} }),
          act('reject', 'Rechazar', 'POST', `/api/vms/${v.id}/reject`, { body: { reason: 'Rechazada desde el escritorio' } }),
        ]), howtoAct('vm', v.id)],
      });
    }
  }

  // Credenciales: lo que piden los agentes y los inicios de sesión que hay que repetir. Decide quien puede tocar el vault
  // (hoy, solo los administradores: el resto ni ve las peticiones).
  if (vault && access.admin) {
    try { items.push(...vaultInboxItems(db, vault, { who })); } catch { /* el vault no debe dejar sin bandeja */ }
  }

  // Trabajo terminado que espera tu visto bueno, y trabajo atascado.
  {
    const s = scope('t.project_id');
    const rows = db.prepare(
      `SELECT t.* FROM tickets t WHERE t.status IN ('review', 'blocked') AND t.kind = 'work' AND t.updated_at > ? AND ${s.clause}
       ORDER BY t.updated_at DESC LIMIT 30`,
    ).all(now - RECENT_MS, ...s.args);
    for (const t of rows) {
      const review = t.status === 'review';
      items.push({
        key: `${review ? 'review' : 'blocked'}:${t.id}:${t.updated_at}`, kind: review ? 'review' : 'blocked', id: t.id,
        severity: review ? 'info' : 'normal', who: who(t.assignee_id), title: t.title,
        ask: review ? 'Ha terminado: ¿lo das por bueno?' : 'Se ha atascado y no puede seguir solo',
        project_id: t.project_id, ticket_id: t.id, created_at: t.updated_at, link: `#/tickets/${t.id}`,
        actions: review
          ? [
            act('done', 'Dar por bueno', 'PATCH', `/api/tickets/${t.id}`, { primary: true, body: { status: 'done' } }),
            act('redo', 'Rehacer', 'PATCH', `/api/tickets/${t.id}`, { body: { status: 'todo' } }),
          ]
          : [act('retry', 'Reintentar', 'POST', `/api/tickets/${t.id}/run?async=1`, { primary: true, body: {} })],
      });
    }
  }

  // Mi tiempo: al final del día (y los viernes, la semana), una tarjeta tranquila con lo que falta por imputar. Solo tuya.
  try { items.push(...timeNudges(db, user, now)); } catch { /* sin datos de tiempo */ }
  // Recordatorios cuya hora ha llegado: su propia tarjeta (campana, «Recordatorio»). Solo los tuyos.
  try { items.push(...reminderInboxItems(db, user, now)); } catch { /* sin recordatorios */ }
  // «He aprendido: …»: lo nuevo de «Lo que sé de ti», tranquilo y con «Deshacer». Solo lo tuyo.
  try { items.push(...learnedInboxItems(db, user, now)); } catch { /* sin preferencias */ }
  // «Teamit tiene N dudas»: un solo elemento, tuyo, informativo y tranquilo (nunca sube). Diario de aprendizaje.
  try { items.push(...dudasInboxItems(db, user, now)); } catch { /* sin dudas */ }
  // «El equipo pide N mejoras para el hub de diseño»: uno solo, informativo y tranquilo (nunca sube). Solo administradores.
  try { items.push(...toolRequestsInboxItems(db, user, access, now)); } catch { /* sin la tabla */ }
  // «A la CMDB le falta: …»: lo que bloquea a un agente que siguió la ruta indicada. Uno por petición (las iguales, juntas).
  try { items.push(...toolGapInboxItems(db, user, access, { who })); } catch { /* sin la tabla */ }
  // «Te esperan en Gestión»: un solo elemento tranquilo con lo que te toca decidir allí (no sube) y, aparte, lo tuyo urgente.
  // Lo de otras personas no entra. Solo administradores (usan el conector de Gestión de la empresa).
  if (uid && access?.admin) { try { items.push(...pendientesInboxItems(db, { id: uid, username: user.username }, now)); } catch { /* sin la tabla */ } }

  // El «Resumen del equipo» de hoy, si no lo has visto: tuyo y tranquilo (cuenta, pero no sube).
  const digest = uid ? pendingDigest(db, { id: uid }) : null;
  if (digest) {
    items.push({
      key: `digest:${digest.id}`, kind: 'digest', id: digest.id, severity: 'info', quiet: true, scope: 'mine', belongs_to: 'Tú', interrupt: false,
      who: who('it-manager'), title: 'Resumen del equipo', tldr: digest.lines[0] || '', ask: '', body: digest.lines.slice(1).join('\n'), lines: digest.lines,
      people: digest.people, created_at: digest.created_at, link: '#/bandeja/equipo',
      actions: [
        act('open', 'Ver el equipo', 'GO', '#/bandeja/equipo', { primary: true }),
        act('seen', 'Visto', 'POST', `/api/avisos/digest/${digest.id}/seen`, { body: {} }),
      ],
    });
  }

  // El «Parte del día» del IT Manager: un solo elemento con lo que haría (o hizo), aparte de la lista (bandeja_a lo pinta arriba).
  let parte = null;
  try { parte = briefing(db, user, { now }); if (parte && !parte.proposals.length && !parte.done.length && !parte.offers.length) parte = null; } catch { parte = null; }

  // Lo que un mismo proyecto de trabajo necesita de ti, junto: «Agora necesita 3 cosas de ti» (se contesta en su panel).
  groupByWork(db, items);
  // Lo que no es un aviso de una vigilancia (preguntas, aprobaciones, recordatorios…) es tuyo.
  for (const it of items) { if (!it.scope) it.scope = 'mine'; if (!it.belongs_to) it.belongs_to = 'Tú'; }
  const order = (a, b) => RANK[a.severity] - RANK[b.severity] || KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || (a.starts_at && b.starts_at ? a.starts_at - b.starts_at : 0) || b.created_at - a.created_at;
  items.sort(order);
  team.sort(order);
  // Teamit de escritorio: qué sube ahora en la tarjeta flotante (como mucho una vez cada 20 minutos).
  const handInfo = hand && uid ? handPlan(db, { id: uid, username: user.username }, items, now) : null;

  const s = scope('t.project_id');
  const running = db.prepare(
    `SELECT t.id, t.title, t.assignee_id, j.status FROM jobs j JOIN tickets t ON t.id = j.ticket_id
     WHERE j.status IN ('queued', 'running') AND ${s.clause} ORDER BY j.status DESC, j.enqueued_at LIMIT 20`,
  ).all(...s.args).map((r) => ({ ticket_id: r.id, title: r.title, status: r.status, who: who(r.assignee_id) }));

  // Solo cuenta lo que te interrumpe: lo del equipo y lo silenciado no; el resumen del equipo, sí (sin subir).
  const loud = items.filter((i) => !i.quiet);
  const waiting = loud.filter((i) => i.severity !== 'info').length + (digest ? 1 : 0) + (parte ? 1 : 0);
  return {
    items,
    running,
    team: { total: team.length, people: groupByPerson(team, { personKey: (i) => i.belongs_to }) },
    settings: publicSettings(settings),
    briefing: parte,
    retriage: retriageOffer(db, user),
    offer: noiseOffer(db, user, now),
    ...(handInfo ? { hand: handInfo } : {}),
    counts: {
      waiting,
      urgent: loud.filter((i) => i.severity === 'urgent').length,
      team: team.length,
      questions: loud.filter((i) => i.kind === 'question').length,
      credentials: items.filter((i) => i.kind === 'access' || i.kind === 'reauth').length,
      reminders: items.filter((i) => i.kind === 'reminder' && i.severity !== 'info').length,
      gestion: uid && access?.admin ? pendientesCount(db, { id: uid }) : 0,
      total: items.length,
    },
    at: now,
  };
}

/** /api/inbox (la bandeja) y /api/questions/:id/answer (responder a un agente). */
export async function inboxApi({ db, req, res, url = null, user, parts, h, access, worker, vault = null }) {
  const [resource, id, sub] = parts;
  if (resource === 'inbox' && !id && req.method === 'GET') {
    h.send(res, 200, buildInbox(db, user, access, Date.now(), { vault, hand: url?.searchParams?.get('hand') === '1' }));
    return true;
  }
  // «Revisar y limpiar»: junta repetidos, devuelve al equipo lo que es de otra persona y cierra lo que ya no tiene sentido. Nunca
  // aprueba nada. ?dry=1 enseña lo que haría sin tocar nada.
  if (resource === 'inbox' && id === 'cleanup' && req.method === 'POST') {
    const dry = url?.searchParams?.get('dry') === '1';
    h.send(res, 200, cleanupInbox(db, user, { dry, admin: !!access?.admin, by: 'Revisar y limpiar', manager: true }));
    return true;
  }
  if (resource === 'questions' && id && sub === 'answer' && req.method === 'POST') {
    const body = await h.readJson(req);
    const r = answerQuestion(db, id, { answer: body.answer, by: user.username });
    if (r.error) throw new h.HttpError(r.status, r.error);
    const t = db.prepare('SELECT title, project_id FROM tickets WHERE id = ?').get(r.ticketId);
    const undoId = recordUndo(db, { user, kind: 'answer', entityId: id, title: t?.title, data: { comment_id: r.commentId, resumed: r.resumed }, projectId: t?.project_id });
    // Sigue en cuanto tiene la respuesta, aunque el trabajo automático esté apagado.
    if (r.resumed && worker) worker.enqueue(r.ticketId, `user:${user.username}`);
    res.auditEntity = r.ticketId;
    h.send(res, 200, { question: r.question, resumed: r.resumed, undo_id: undoId });
    return true;
  }
  return false;
}
