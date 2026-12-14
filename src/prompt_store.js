// Versiones de «Cerebro» (tabla prompt_versions): los bloques del registro (src/prompts.js), las instrucciones de los
// agentes («agent.<id>.instructions») y las habilidades («skill.<id>»). Historia lineal: guardar o restaurar añade una
// versión nueva y la deja activa (así siempre se puede volver a cualquier punto, también desde la pantalla). Restaurar el
// valor de fábrica añade una versión con el texto de fábrica.
//
// Todo cambio queda en el registro de auditoría (events) con quién lo hizo: una persona desde la pantalla o Claude por el
// MCP («Claude (MCP)», en nombre del administrador dueño del código).
import { randomUUID } from 'node:crypto';
import { logEvent } from './events.js';
import { LEGACY_DEFAULTS } from './prompt_legacy.js';
import { AREAS, PROMPTS, PromptError, activeText, promptEntry, validatePromptText, varsIn } from './prompts.js';

export const MCP_AUTHOR = 'Claude (MCP)';

/** Quién hace el cambio: { author, via: 'ui' | 'mcp', user } → actor del registro de auditoría. */
export function actorOf(who) {
  return who?.via === 'mcp' ? 'mcp:claude' : `user:${who?.user ?? who?.author ?? 'desconocido'}`;
}

export function auditCerebro(db, who, type, entityType, entityId, detail = {}) {
  logEvent(db, {
    actor: actorOf(who), type, entity_type: entityType, entity_id: entityId,
    detail: { ...detail, author: who?.author ?? null, via: who?.via ?? 'ui', ...(who?.via === 'mcp' ? { on_behalf_of: who.user ?? null } : {}) },
  });
}

const cleanNote = (n) => String(n ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);

/**
 * Añade una versión y la deja activa (las demás de ese prompt_id dejan de estarlo). Devuelve su id. Recuerda cuál estaba
 * activa antes (prev_active_id) para poder deshacer la activación. Con active = false queda en la historia sin usarse.
 */
export function recordVersion(db, promptId, text, { note = '', author, active = true, now = Date.now() } = {}) {
  const id = randomUUID();
  // Dos guardados en el mismo milisegundo: el orden lo da created_at, así que el nuevo siempre va después.
  const last = Number(db.prepare('SELECT MAX(created_at) AS t FROM prompt_versions WHERE prompt_id = ?').get(promptId)?.t ?? 0);
  const at = Math.max(now, last + 1);
  const who = String(author ?? 'desconocido').slice(0, 80);
  db.exec('BEGIN');
  try {
    const prev = active ? db.prepare('SELECT id FROM prompt_versions WHERE prompt_id = ? AND active = 1 ORDER BY created_at DESC LIMIT 1').get(promptId)?.id ?? null : null;
    if (active) db.prepare('UPDATE prompt_versions SET active = 0 WHERE prompt_id = ? AND active = 1').run(promptId);
    db.prepare('INSERT INTO prompt_versions (id, prompt_id, text, note, author, created_at, active, activated_at, activated_by, prev_active_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, promptId, text, cleanNote(note), who, at, active ? 1 : 0, active ? at : null, active ? who : null, prev);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return id;
}

/** La historia (sin el borrador en curso, que va aparte). */
export function versionsOf(db, promptId, limit = 100) {
  return db.prepare('SELECT id, prompt_id, text, note, author, created_at, active, activated_at, activated_by, prev_active_id FROM prompt_versions WHERE prompt_id = ? AND draft = 0 ORDER BY created_at DESC LIMIT ?')
    .all(promptId, limit).map((v) => ({ ...v, active: !!v.active }));
}

/** El borrador en curso de un prompt_id (uno como mucho), o null. */
export function draftOf(db, promptId) {
  try {
    return db.prepare('SELECT id, prompt_id, text, note, author, created_at FROM prompt_versions WHERE prompt_id = ? AND draft = 1 ORDER BY created_at DESC LIMIT 1').get(promptId) ?? null;
  } catch { return null; }
}

/** El id de la versión activa (null = texto de fábrica). */
export function activeVersionId(db, promptId) {
  try { return db.prepare('SELECT id FROM prompt_versions WHERE prompt_id = ? AND active = 1 ORDER BY created_at DESC LIMIT 1').get(promptId)?.id ?? null; } catch { return null; }
}

export function versionById(db, promptId, versionId) {
  const v = db.prepare('SELECT * FROM prompt_versions WHERE id = ? AND prompt_id = ?').get(String(versionId ?? ''), promptId);
  if (!v) throw new PromptError('Esa versión no existe', 404);
  return v;
}

/* ---------------------------------------------------------------- bloques del registro */

function lastChange(db, id) {
  return db.prepare('SELECT author, created_at, note FROM prompt_versions WHERE prompt_id = ? ORDER BY created_at DESC LIMIT 1').get(id) ?? null;
}

/** La lista para la pantalla y el MCP: sin el texto (solo si está cambiado y quién lo cambió por última vez). */
export function listPrompts(db) {
  return [...PROMPTS.values()].map((e) => {
    const active = e.locked ? null : activeText(db, e.id);
    const last = lastChange(db, e.id);
    return {
      id: e.id, area: e.area, title: e.title, description: e.description, vars: e.vars, locked: e.locked, lock_reason: e.lock_reason,
      customized: active != null && active !== e.text, chars: (active ?? e.text).length, has_draft: !e.locked && !!draftOf(db, e.id),
      updated_at: last?.created_at ?? null, updated_by: last?.author ?? null,
    };
  }).sort((a, b) => AREAS.indexOf(a.area) - AREAS.indexOf(b.area));
}

/** Todo de un bloque: fábrica, activo, variables, historia. */
export function promptDetail(db, id) {
  const e = promptEntry(id);
  const active = e.locked ? null : activeText(db, id);
  const history = versionsOf(db, id);
  return {
    id: e.id, area: e.area, title: e.title, description: e.description, vars: e.vars, locked: e.locked, lock_reason: e.lock_reason,
    default: e.text, active: active ?? e.text, customized: active != null && active !== e.text,
    // La versión anterior a la activa (para el diff «contra la anterior»): la siguiente en la historia, o la de fábrica.
    previous: history.length > 1 ? history[1].text : e.text,
    history, draft: e.locked ? null : draftOf(db, id), active_version: activeVersionId(db, id),
  };
}

export function savePrompt(db, id, text, who, { note = '' } = {}) {
  const e = promptEntry(id);
  validatePromptText(e, text);
  const before = activeText(db, id) ?? e.text;
  const vid = recordVersion(db, id, text, { note, author: who.author });
  auditCerebro(db, who, 'cerebro_prompt_saved', 'prompt', id, { version: vid, note: cleanNote(note), chars: text.length, changed: before !== text });
  return promptDetail(db, id);
}

/** Restaura el valor de fábrica (sin versionId) o una versión anterior. Añade una versión nueva y la activa. */
export function restorePrompt(db, id, who, { versionId = null, note = '' } = {}) {
  const e = promptEntry(id);
  if (e.locked) throw new PromptError(`«${e.title}» está bloqueado: ${e.lock_reason}`, 403);
  let text = e.text;
  let label = 'Valor de fábrica';
  if (versionId) {
    const v = versionById(db, id, versionId);
    text = v.text;
    label = `Versión del ${new Date(v.created_at).toLocaleString('es-ES')} (${v.author})`;
    validatePromptText(e, text); // por si la versión es de antes de un cambio de variables
  }
  const vid = recordVersion(db, id, text, { note: note || `Restaurado: ${label}`, author: who.author });
  auditCerebro(db, who, 'cerebro_prompt_restored', 'prompt', id, { version: vid, from: versionId ?? 'fabrica' });
  return promptDetail(db, id);
}

/** Valores de ejemplo para «Probar»: el nombre de la variable entre corchetes (o lo que mande la persona). */
export function sampleVars(entry, given = {}) {
  const out = {};
  for (const v of entry.vars) out[v] = Object.hasOwn(given ?? {}, v) && given[v] != null ? String(given[v]).slice(0, 2000) : `[${v}]`;
  return out;
}

/** «Probar»: cómo quedaría el texto (el dado o el activo) con variables de ejemplo. Sin llamar a ningún modelo. */
export function renderPrompt(db, id, { text = null, vars = {} } = {}) {
  const e = promptEntry(id);
  const base = text == null ? (e.locked ? e.text : activeText(db, id) ?? e.text) : String(text);
  const problems = [];
  if (text != null && !e.locked) {
    try { validatePromptText(e, base); } catch (err) { problems.push(err.message); }
  }
  const values = sampleVars(e, vars);
  const rendered = base.replace(/\{\{(\w+)\}\}/g, (m, k) => (Object.hasOwn(values, k) ? values[k] : m));
  return { id, rendered, vars: values, unknown: varsIn(base).filter((v) => !e.vars.includes(v)), problems, chars: rendered.length };
}

/**
 * Al arrancar: las versiones guardadas y activas que son EXACTAMENTE un texto de fábrica anterior (nadie las editó) dejan
 * de estar activas, para que rija el texto de fábrica nuevo. Lo que una persona cambió de verdad se respeta. Devuelve los
 * prompt_id que se han puesto al día.
 */
export function refreshStaleDefaults(db, legacy = LEGACY_DEFAULTS, { now = Date.now() } = {}) {
  const done = [];
  for (const [id, olds] of Object.entries(legacy)) {
    let row;
    try { row = db.prepare('SELECT id, text FROM prompt_versions WHERE prompt_id = ? AND active = 1 AND draft = 0 ORDER BY created_at DESC LIMIT 1').get(id); } catch { return done; }
    if (!row || !olds.some((t) => t.trim() === String(row.text ?? '').trim())) continue;
    db.prepare('UPDATE prompt_versions SET active = 0 WHERE id = ?').run(row.id);
    logEvent(db, { actor: 'system', type: 'cerebro_default_refreshed', entity_type: 'prompt', entity_id: id, detail: { version: row.id, at: now } });
    done.push(id);
  }
  return done;
}
