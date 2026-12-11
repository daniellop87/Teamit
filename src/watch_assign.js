import { WatchError, getItem, logChoice } from './watch.js';
import { PeopleError, getPerson, listPeople, scoreCandidates } from './people.js';
import { createIncident } from './timenow.js';
import { gestionTarget } from './timetrack.js';
import { createReminder } from './reminders.js';
import { splitWho } from './watch_why.js';
import { listMcp, mcpOf } from './mcp/registry.js';
import { validWebLinks } from './mcp/weblinks.js';

/**
 * «Asignar a una persona» desde un aviso de una vigilancia. Teamit no escribe a nadie: o crea una incidencia en Gestión
 * asignada a esa persona (solo con el conector de Gestión, y solo después del «sí» de quien decide), o deja un recordatorio
 * a quien decide para seguirlo con esa persona. Después el aviso queda atendido con «Asignado a <persona>» y su enlace.
 *
 *   assignOptions(db, id, user, { access })  personas sugeridas (la misma puntuación que Personas) y lo que se rellena
 *   assignItem(db, id, user, body, { caller, access })
 *     body.mode = 'incident': { person_id, fields } → sin confirm devuelve el resumen (no llama a nada); con confirm: true
 *                              crea la incidencia (crear_ticket con assignee_id = su técnico de Gestión).
 *     body.mode = 'remind':   { person_id, due_at?, note? } → recordatorio con persona y cliente para quien decide.
 */

export const MAX_CANDIDATES = 6;
const REQUIRED = { subject: 'Asunto', organization: 'Cliente', group: 'Nivel', category_main: 'Categoría', action_type: 'Tipo de actuación' };
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, n);
const one = (s, n) => clip(s, n).replace(/\s+/g, ' ');

/** El cliente de un aviso: el que dio la revisión, la empresa de «quién» o el dato clave «Cliente». */
export function avisoClient(item) {
  const b = item?.brief ?? {};
  if (b.client) return one(b.client, 120);
  const company = splitWho(b.who).company;
  if (company) return one(company, 120);
  const fact = (Array.isArray(b.facts) ? b.facts : []).find((f) => /cliente|empresa/i.test(f?.label ?? ''));
  return fact ? one(fact.value, 120) : '';
}

/** Lo que se rellena en la incidencia: asunto, cliente y una descripción con la prueba y el enlace al original. */
export function incidentPrefill(item) {
  const b = item.brief ?? {};
  const ev = b.evidence ?? {};
  const lines = [
    clip(item.summary, 1500),
    '',
    `Por qué: ${item.why}`,
    ev.excerpt ? `Lo que se vio${ev.from ? ` (${one(ev.from, 80)}${ev.at ? `, ${ev.at.slice(0, 10)}` : ''})` : ''}: «${clip(ev.excerpt, 600)}»` : '',
    ev.link || b.link ? `Original: ${ev.link || b.link}` : '',
    item.proposal ? `Propuesta: ${clip(item.proposal, 1200)}` : '',
    `Sale del aviso «${one(item.title, 160)}» de la vigilancia «${one(item.watch_name, 80)}» de Teamit.`,
  ].filter((l, i, a) => l || (i > 0 && a[i - 1]));
  return { subject: one(item.title, 160), organization: avisoClient(item), description: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000) };
}

/** Enlace a una incidencia de Gestión, si su integración tiene la plantilla («ticket» o «incidencia» con {id}). */
export function gestionLink(db, ref) {
  if (!ref) return '';
  for (const c of listMcp(db).filter((x) => x.enabled && /gesti/i.test(`${x.name} ${mcpOf(x).slug ?? ''}`))) {
    const links = validWebLinks(mcpOf(c).web_links);
    const tpl = Object.entries(links).find(([k]) => /ticket|incidencia/.test(k))?.[1];
    if (tpl) return tpl.replace('{id}', encodeURIComponent(String(ref)));
  }
  return '';
}

function personOr404(db, id) {
  try {
    const p = getPerson(db, String(id ?? ''));
    if (!p.active) throw new WatchError('Persona no encontrada', 404);
    return p;
  } catch (err) {
    if (err instanceof PeopleError) throw new WatchError(err.message, err.status);
    throw err;
  }
}

/** Personas sugeridas para un aviso, con su motivo, y lo que se rellena. No llama a ningún sistema. */
export function assignOptions(db, id, user, { access = null, now = Date.now() } = {}) {
  const item = getItem(db, id, user);
  const b = item.brief ?? {};
  const client = avisoClient(item);
  const ticket = { subject: item.title, client, group: '', category: '', others: [b.tldr, b.ask, b.reason, clip(item.summary, 400)].filter(Boolean) };
  const ranked = scoreCandidates(listPeople(db), ticket, { now }).slice(0, MAX_CANDIDATES).map((c) => ({
    ...c, reason: c.reasons[0] || c.warnings[0] || 'Sin datos de habilidades ni de carga', can_incident: !!c.gestion_id,
  }));
  const target = gestionTarget(db, 'crear_ticket');
  return {
    item: { id: item.id, title: item.title, why: item.why, client, status: item.status },
    candidates: ranked,
    prefill: incidentPrefill(item),
    incident: { allowed: !!access?.admin, available: !!target.target, missing: target.missing?.reason ?? '' },
  };
}

function markHandled(db, item, user, result, now) {
  const done = db.prepare("UPDATE watch_items SET status = 'accepted', snoozed_until = NULL, decided_at = ?, decided_by = ?, result = ? WHERE id = ? AND status = 'new'")
    .run(now, user.username, JSON.stringify(result), item.id);
  if (Number(done.changes) !== 1) throw new WatchError('Este aviso ya está decidido', 409);
}

/** Asigna el aviso a una persona (ver arriba). Devuelve { status: preview|created|reminded|failed, ... , item }. */
export async function assignItem(db, id, user, body = {}, { caller = null, access = null, now = Date.now() } = {}) {
  const item = getItem(db, id, user);
  if (item.status !== 'new') throw new WatchError('Este aviso ya está decidido', 409);
  const person = personOr404(db, body.person_id);
  const client = avisoClient(item);
  const mode = body.mode === 'incident' ? 'incident' : body.mode === 'remind' ? 'remind' : null;
  if (!mode) throw new WatchError('Elige cómo se lo pasas: incidencia en Gestión o solo avisarle', 400);

  if (mode === 'remind') {
    const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(9, 0, 0, 0);
    const due = body.due_at === null ? null : body.due_at ?? tomorrow.getTime();
    const note = [clip(body.note, 600), `Por qué: ${item.why}`, item.proposal ? `Propuesta: ${clip(item.proposal, 800)}` : ''].filter(Boolean).join('\n\n');
    let r;
    try {
      r = createReminder(db, user, {
        title: one(`Hablar con ${person.name}: ${item.title}`, 200), note, due_at: due, person: person.name, client,
        source_key: `watch:${item.id}`, source_ref: '', source_label: one(`Aviso «${item.title}»`, 120), source_link: `#/bandeja/aviso/${item.id}`,
        reason: 'Lo asignaste a esta persona desde un aviso.',
      }, { now, source: 'manual' });
    } catch (err) {
      throw new WatchError(err.message, err.status ?? 400);
    }
    const result = { handled: 'person', mode: 'remind', person_id: person.id, person_name: person.name, reminder_id: r.reminder.id, link: `#/recordatorios/${r.reminder.id}` };
    markHandled(db, item, user, result, now);
    logChoice(db, user, item, 'person', { mode: 'remind', person_id: person.id });
    return { status: 'reminded', reminder: r.reminder, item: getItem(db, id, user) };
  }

  // Incidencia en Gestión asignada a la persona: solo administradores (como asignar en Personas) y solo con Gestión.
  if (!access?.admin) throw new WatchError('Crear una incidencia asignada a otra persona lo hace un administrador', 403);
  if (!person.gestion_id) throw new WatchError(`${person.name} no está enlazada con su técnico de Gestión: enlázala en Personas`, 409);
  const { target, missing } = gestionTarget(db, 'crear_ticket');
  if (!target) throw Object.assign(new WatchError(missing.reason, 409), { missing });
  const fields = {};
  for (const [k, v] of Object.entries(body.fields ?? {})) if (typeof v === 'string' && v.trim()) fields[k] = clip(v, k === 'description' ? 4000 : 200);
  const lack = Object.entries(REQUIRED).filter(([k]) => !fields[k]).map(([, l]) => l);
  if (lack.length) throw new WatchError(`Falta: ${lack.join(', ')}`, 400);
  const summary = { fields, assignee: person.name, gestion_id: person.gestion_id, connector: target.connector_name, tool: 'crear_ticket' };
  // Sin el «sí»: solo el resumen de lo que se va a crear. No se llama a nada.
  if (body.confirm !== true) return { status: 'preview', summary, item };
  if (typeof caller !== 'function') throw new WatchError('No se puede hablar con Gestión desde aquí', 409);

  // Se reserva el aviso antes de llamar (dos clics no crean dos incidencias); si Gestión falla, vuelve a pendiente.
  const claim = db.prepare("UPDATE watch_items SET status = 'accepted', decided_at = ?, decided_by = ?, result = ? WHERE id = ? AND status = 'new'")
    .run(now, user.username, JSON.stringify({ handled: 'person', mode: 'incident', person_id: person.id, person_name: person.name, pending: true }), item.id);
  if (Number(claim.changes) !== 1) throw new WatchError('Este aviso ya está decidido', 409);
  const release = () => db.prepare("UPDATE watch_items SET status = 'new', decided_at = NULL, decided_by = NULL, result = '{}' WHERE id = ?").run(item.id);
  let out;
  try {
    out = await createIncident(db, user, { fields }, { caller, now, assigneeId: person.gestion_id });
  } catch (err) {
    release();
    throw new WatchError(err.message, err.status ?? 400);
  }
  if (out.status !== 'created') {
    release();
    return { status: 'failed', error: out.error || 'Gestión no la ha creado', item: getItem(db, id, user) };
  }
  const result = {
    handled: 'person', mode: 'incident', person_id: person.id, person_name: person.name, ticket_ref: out.ticket_ref || '',
    link: gestionLink(db, out.ticket_ref), note: out.note || '',
  };
  db.prepare('UPDATE watch_items SET result = ? WHERE id = ?').run(JSON.stringify(result), item.id);
  logChoice(db, user, item, 'person', { mode: 'incident', person_id: person.id, ticket: out.ticket_ref || null });
  return { status: 'created', ticket_ref: out.ticket_ref || '', note: out.note || '', item: getItem(db, id, user) };
}
