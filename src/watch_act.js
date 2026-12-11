import { WatchError, acceptItem, dismissItem, getItem, logChoice, snoozeItem } from './watch.js';
import { findAction, toqueText, withMention } from './watch_catalog.js';
import { gestionLink, avisoClient } from './watch_assign.js';
import { gestionTarget } from './timetrack.js';
import { createReminder } from './reminders.js';
import { logEvent } from './events.js';
import { recordUndo } from './undo.js';

/**
 * Hacer lo que dice un botón (o la respuesta de una pregunta) de un aviso: POST /api/watch/items/<id>/act { key, text?, confirm? }.
 * El servidor busca la acción por su clave entre las que él mismo resolvió para ese aviso: de la pantalla solo se acepta el
 * texto editado de un comentario. Un aviso de otra persona da 404.
 *
 *  - toque, comentar, estado: escriben en Gestión, SOLO con el conector de Gestión (comentar_ticket, solicitar_cierre,
 *    mover_estado). Sin confirm: true devuelven el resumen (qué herramienta, en qué incidencia, el texto exacto) y no llaman
 *    a nada. Con confirm: true llaman UNA vez y el aviso queda atendido con lo que se hizo y su enlace.
 *  - agente, atendido, descartar, posponer, recordatorio: solo en Teamit.
 *  - preguntar: abre una conversación con el IT Manager que solo consulta y propone (el aviso sigue pendiente).
 *  - abrir, asignar: los hace la pantalla (abrir el enlace, la ventana de asignar); aquí solo se apunta lo elegido.
 * Cada elección queda apuntada (evento y señal de la persona) con el tipo de aviso y el cliente.
 */

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, n);

/** La llamada a Gestión de una acción: { tool, args, text, done }. */
export function gestionCall(action, item, textIn) {
  const ref = action.ref;
  const owner = action.owner || '';
  const typed = typeof textIn === 'string' ? clip(textIn, 1000) : null;
  const id = Number(ref);
  if (action.type === 'toque') {
    const text = withMention(typed || action.params.text || toqueText(owner), owner).slice(0, 1000);
    return { tool: 'comentar_ticket', args: { id, comentario: text, publico: false }, text, done: `Toque enviado a ${owner}` };
  }
  if (action.type === 'comentar') {
    const text = (typed ?? action.params.text ?? '').slice(0, 1000);
    return { tool: 'comentar_ticket', args: { id, comentario: text, publico: false }, text, done: `Comentario añadido en la incidencia #${ref}` };
  }
  if (action.params.target === 'cierre') {
    const b = item.brief ?? {};
    const text = (typed || action.params.text || clip(b.reason || b.tldr || item.title, 300)).slice(0, 1000);
    return { tool: 'solicitar_cierre', args: { id, motivo: text }, text, done: `Cierre pedido en la incidencia #${ref}` };
  }
  const text = (typed || action.params.text || `Paso a ${action.params.label}.`).slice(0, 1000);
  return { tool: 'mover_estado', args: { id, estado: action.params.target, comentario: text }, text, done: `Incidencia #${ref} pasada a ${action.params.label}` };
}

function claim(db, item, user, result, now) {
  const r = db.prepare("UPDATE watch_items SET status = 'accepted', snoozed_until = NULL, decided_at = ?, decided_by = ?, result = ? WHERE id = ? AND status = 'new'")
    .run(now, user.username, JSON.stringify(result), item.id);
  if (Number(r.changes) !== 1) throw new WatchError('Este aviso ya está decidido', 409);
}

/** El texto con el que se abre la conversación de «Pregúntale al Manager». */
export function askText(item, action) {
  const b = item.brief ?? {};
  const ask = clip(action.params.text, 400) || '¿Qué hago con esto?';
  const context = [
    `Sobre el aviso «${clip(item.title, 200)}» de la vigilancia «${clip(item.watch_name, 80)}».`,
    `Por qué avisa: ${item.why}`,
    item.summary ? `Qué pasa: ${clip(item.summary, 1200)}` : '',
    item.proposal ? `Propuesta: ${clip(item.proposal, 800)}` : '',
    b.owner ? `Responsable: ${clip(b.owner, 60)}${b.mine === false ? ' (no es mío)' : b.mine === true ? ' (es mío)' : ''}` : '',
    b.link ? `Enlace: ${b.link}` : '',
  ].filter(Boolean).join('\n');
  return { text: `${ask}\n\nPrepáralo como propuesta para que yo la apruebe.`, context };
}

/**
 * Hace la acción `body.key` del aviso. opts: { caller (llamada al conector), access, worker, ask({ text, context }) →
 * { conversation_id } (abre la conversación de «Pregúntale al Manager»), now }.
 * Devuelve { status: preview | done | failed | chat | noted, done (la frase para la pantalla), item, … }.
 */
export async function actOnItem(db, id, user, body = {}, { caller = null, access = null, worker = null, ask = null, now = Date.now() } = {}) {
  const item = getItem(db, id, user);
  const found = findAction(item, body.key);
  if (!found) throw new WatchError('Esa acción ya no está en este aviso', 400);
  const { action, via } = found;
  const detail = { type: action.type, via, ai: !String(action.key).startsWith('f') && !action.fixed, ...(found.answer ? { answer: found.answer } : {}) };
  const note = (extra = {}) => logChoice(db, user, item, action.type, { ...detail, ...extra });

  // Lo que hace la pantalla: solo se apunta.
  if (action.type === 'abrir' || action.type === 'asignar') {
    if (action.type === 'abrir') note();
    return { status: 'noted', item };
  }
  if (item.status !== 'new') throw new WatchError('Este aviso ya está decidido', 409);

  if (action.risk === 'gestion') {
    const call = gestionCall(action, item, body.text);
    const target = gestionTarget(db, call.tool);
    const where = { ref: action.ref, label: `Incidencia #${action.ref}`, owner: action.owner || '', link: gestionLink(db, action.ref) || item.brief?.link || '' };
    if (body.confirm !== true) {
      return {
        status: 'preview', key: action.key, type: action.type, label: action.label, question: '¿Lo envío a Gestión?',
        tool: call.tool, connector: target.target?.connector_name || 'Gestión BandIT', available: !!target.target, missing: target.missing?.reason ?? '',
        target: where, text: call.text, args: call.args, editable: true,
      };
    }
    if (!target.target) throw new WatchError(target.missing.reason, 409);
    if (!call.text) throw new WatchError('Escribe el texto', 400);
    if (typeof caller !== 'function') throw new WatchError('No se puede hablar con Gestión desde aquí', 409);
    // Se reserva el aviso antes de llamar (dos clics no escriben dos veces); si Gestión falla, vuelve a pendiente.
    claim(db, item, user, { handled: 'gestion', type: action.type, pending: true }, now);
    const release = () => db.prepare("UPDATE watch_items SET status = 'new', decided_at = NULL, decided_by = NULL, result = '{}' WHERE id = ?").run(item.id);
    const connector = db.prepare('SELECT * FROM connectors WHERE id = ?').get(target.target.connector_id);
    let r;
    try {
      r = await caller({ connector, tool: call.tool, args: call.args, purpose: `Tarea mecánica: la persona ha revisado este texto y ha pulsado «Enviar a Gestión» (${action.label}).` });
    } catch (err) {
      r = { ok: false, output: err.message };
    }
    logEvent(db, {
      actor: `user:${user.username}`, type: 'watch_item_gestion', entity_type: 'watch_item', entity_id: item.id, project_id: item.project_id ?? null,
      detail: { connector: connector.name, tool: call.tool, ticket: action.ref, status: r?.ok ? 'applied' : 'failed' },
    });
    if (!r?.ok) {
      release();
      return { status: 'failed', error: clip(r?.output, 300) || 'Gestión devolvió un error', item: getItem(db, id, user) };
    }
    const result = { handled: 'gestion', type: action.type, tool: call.tool, ticket_ref: action.ref, link: where.link, text: call.text, person: action.owner || '', label: call.done };
    db.prepare('UPDATE watch_items SET result = ? WHERE id = ?').run(JSON.stringify(result), item.id);
    note({ tool: call.tool, ticket: action.ref, edited: typeof body.text === 'string' && body.text.trim() !== (action.params.text || '') });
    return { status: 'done', done: call.done, item: getItem(db, id, user) };
  }

  switch (action.type) {
    case 'agente': {
      if (!access) throw new WatchError('No se puede encargar desde aquí', 409);
      const out = acceptItem(db, id, user, access, { worker, detail });
      const n = (out.result?.ticket_ids || []).length;
      return { status: 'done', done: n ? (out.result.started ? 'Encargado: el agente ya está trabajando' : 'Tareas creadas') : 'Marcado como atendido', item: out };
    }
    case 'atendido': {
      claim(db, item, user, { handled: 'done' }, now);
      recordUndo(db, { user, kind: 'watch_accept', entityId: item.id, title: item.title, data: { ticket_ids: [] }, projectId: item.project_id });
      note();
      return { status: 'done', done: 'Marcado como atendido', item: getItem(db, id, user) };
    }
    case 'descartar': {
      // dismissItem ya apunta la elección («dismiss»).
      const out = dismissItem(db, id, user, detail);
      return { status: 'done', done: 'Descartado', item: out };
    }
    case 'posponer': {
      const until = now + action.params.hours * 3_600_000;
      const out = snoozeItem(db, id, user, until, now, detail);
      return { status: 'done', done: action.params.hours < 24 ? `Vuelve en ${action.params.hours} h` : 'Pospuesto', snoozed_until: out.snoozed_until, item: out };
    }
    case 'recordatorio': {
      const b = item.brief ?? {};
      let r;
      try {
        r = createReminder(db, user, {
          title: clip(item.title, 200), note: [`Por qué: ${item.why}`, item.proposal ? `Propuesta: ${clip(item.proposal, 800)}` : ''].filter(Boolean).join('\n\n'),
          due_at: action.params.due_at, person: clip(b.owner, 80), client: avisoClient(item),
          source_key: `watch:${item.id}`, source_ref: '', source_label: clip(`Aviso «${item.title}»`, 120), source_link: `#/bandeja/aviso/${item.id}`,
          reason: 'Lo pediste desde un aviso.',
        }, { now, source: 'manual' });
      } catch (err) {
        throw new WatchError(err.message, err.status ?? 400);
      }
      claim(db, item, user, { handled: 'reminder', reminder_id: r.reminder.id, link: `#/recordatorios/${r.reminder.id}`, when: action.params.when, label: action.label }, now);
      note({ when: action.params.when });
      return { status: 'done', done: `Te lo recuerdo ${action.label.replace(/^Recuérdamelo /, '')}`, reminder: r.reminder, item: getItem(db, id, user) };
    }
    case 'preguntar': {
      if (typeof ask !== 'function') throw new WatchError('No se puede abrir la conversación desde aquí', 409);
      const q = askText(item, action);
      const c = await ask(q);
      note();
      return { status: 'chat', done: 'Abierto en una conversación', conversation_id: c.conversation_id, go: `#/conversacion/${c.conversation_id}`, item };
    }
    default:
      throw new WatchError('Acción no válida', 400);
  }
}
