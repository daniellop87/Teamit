// Borradores de «Cerebro»: medir antes de activar. Guardar un bloque, las instrucciones de un agente o una habilidad crea
// un BORRADOR que no se usa en ninguna parte. Solo pasa a usarse con «Activar» (auditado), y la activación se puede
// deshacer (vuelve la versión que estaba activa antes). «Guardar y activar» sigue existiendo para quien lo prefiera, y es
// explícito (savePrompt / saveAgentInstructions / updateSkillDoc).
//
// Un objetivo es { kind: 'prompt' | 'agent' | 'skill', id }. Su versión vive en prompt_versions con el prompt_id de siempre
// (el id del bloque, «agent.<id>.instructions» o «skill.<id>»). Un borrador es una fila con draft = 1 (uno por objetivo:
// guardar otro lo sustituye).
import { randomUUID } from 'node:crypto';
import { PromptError, diffText, promptEntry, validatePromptText } from './prompts.js';
import { activeVersionId, auditCerebro, draftOf, versionById } from './prompt_store.js';
import { HEAD, agentRow, editability, factoryInstructions, instructionsId, ownPart, validateInstructions } from './cerebro.js';
import { getSkillDoc, validateSkill } from './skill_docs.js';

export const TARGET_KINDS = ['prompt', 'agent', 'skill'];

/** prompt_id de un objetivo (y comprueba que existe y se puede editar). */
export function targetOf(db, kind, id) {
  if (kind === 'prompt') {
    const e = promptEntry(id);
    if (e.locked) throw new PromptError(`«${e.title}» está bloqueado: ${e.lock_reason}`, 403);
    return { kind, id: e.id, promptId: e.id, title: e.title };
  }
  if (kind === 'agent') {
    const a = agentRow(db, id);
    const ed = editability(a);
    if (!ed.editable) throw new PromptError(ed.why, 403);
    return { kind, id: a.id, promptId: instructionsId(a.id), title: `Instrucciones de ${a.name}` };
  }
  if (kind === 'skill') {
    const s = getSkillDoc(db, id);
    return { kind, id: s.id, promptId: `skill.${s.id}`, title: `Habilidad «${s.title}»` };
  }
  throw new PromptError('Tipo desconocido: prompt, agent o skill', 400);
}

/** El objetivo a partir de un prompt_id (para las versiones que llegan sueltas). */
export function targetFromPromptId(db, promptId) {
  const p = String(promptId ?? '');
  let m = /^agent\.(.+)\.instructions$/.exec(p);
  if (m) return targetOf(db, 'agent', m[1]);
  m = /^skill\.(.+)$/.exec(p);
  if (m) return targetOf(db, 'skill', m[1]);
  return targetOf(db, 'prompt', p);
}

/** Valida el texto del borrador según el tipo. Las habilidades van como objeto { title, when_to_use, body } (o su JSON). */
function normalize(db, t, text) {
  if (t.kind === 'prompt') return validatePromptText(promptEntry(t.id), text);
  if (t.kind === 'agent') return validateInstructions(text);
  const cur = getSkillDoc(db, t.id);
  let input = text;
  if (typeof text === 'string') { try { input = JSON.parse(text); } catch { input = { body: text }; } }
  return JSON.stringify(validateSkill(input, cur));
}

/** Lo que se usa ahora (el texto vivo) de un objetivo, en el mismo formato que sus versiones. */
export function liveText(db, t) {
  if (t.kind === 'prompt') {
    const id = activeVersionId(db, t.promptId);
    return id ? versionById(db, t.promptId, id).text : promptEntry(t.id).text;
  }
  if (t.kind === 'agent') return ownPart(agentRow(db, t.id));
  const s = getSkillDoc(db, t.id);
  return JSON.stringify({ title: s.title, when_to_use: s.when_to_use, body: s.body });
}

/** Guarda (o sustituye) el borrador. NO cambia lo que usa Teamit. */
export function saveDraft(db, kind, id, text, who, { note = '' } = {}) {
  const t = targetOf(db, kind, id);
  const clean = normalize(db, t, text);
  const now = Date.now();
  const cur = draftOf(db, t.promptId);
  const last = Number(db.prepare('SELECT MAX(created_at) AS t FROM prompt_versions WHERE prompt_id = ?').get(t.promptId)?.t ?? 0);
  const at = Math.max(now, last + 1);
  const n = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  let draftId;
  if (cur) {
    db.prepare('UPDATE prompt_versions SET text = ?, note = ?, author = ?, created_at = ? WHERE id = ?').run(clean, n, String(who.author).slice(0, 80), at, cur.id);
    draftId = cur.id;
  } else {
    draftId = randomUUID();
    db.prepare('INSERT INTO prompt_versions (id, prompt_id, text, note, author, created_at, active, draft) VALUES (?, ?, ?, ?, ?, ?, 0, 1)')
      .run(draftId, t.promptId, clean, n, String(who.author).slice(0, 80), at);
  }
  auditCerebro(db, who, 'cerebro_draft_saved', t.kind, t.id, { version: draftId, note: n, chars: clean.length });
  return { ...draftView(db, t), diff: diffText(liveText(db, t), clean) };
}

export function draftView(db, t) {
  const d = draftOf(db, t.promptId);
  return { target: { kind: t.kind, id: t.id, title: t.title }, draft: d, live: liveText(db, t), active_version: activeVersionId(db, t.promptId) };
}

export function discardDraft(db, kind, id, who) {
  const t = targetOf(db, kind, id);
  const d = draftOf(db, t.promptId);
  if (!d) throw new PromptError('No hay ningún borrador', 404);
  db.prepare('DELETE FROM prompt_versions WHERE id = ? AND draft = 1').run(d.id);
  auditCerebro(db, who, 'cerebro_draft_discarded', t.kind, t.id, { version: d.id });
  return draftView(db, t);
}

/** Lleva el texto de una versión a donde lo lee Teamit (agentes y habilidades; los bloques se leen de prompt_versions). */
function applyLive(db, t, text) {
  if (t.kind === 'agent') db.prepare('UPDATE agents SET system_prompt = ? WHERE id = ?').run(HEAD + text, t.id);
  else if (t.kind === 'skill') {
    const doc = JSON.parse(text);
    db.prepare('UPDATE skill_docs SET title = ?, when_to_use = ?, body = ?, updated_at = ? WHERE id = ?').run(doc.title, doc.when_to_use ?? '', doc.body, Date.now(), t.id);
  }
}

/**
 * «Activar»: una versión (el borrador o una de la historia) pasa a usarse. Auditado, con la anterior apuntada para
 * poder deshacerlo. Devuelve { activated, previous, diff }.
 */
export function activateVersion(db, kind, id, versionId, who, { note = '' } = {}) {
  const t = targetOf(db, kind, id);
  const v = versionById(db, t.promptId, versionId);
  const text = normalize(db, t, v.text); // por si cambiaron las reglas desde que se escribió
  const before = liveText(db, t);
  const prev = activeVersionId(db, t.promptId);
  if (prev === v.id) throw new PromptError('Esa versión ya es la activa', 409);
  const now = Date.now();
  db.exec('BEGIN');
  try {
    // Instrucciones de un agente sin versiones: se guarda lo que había para poder volver.
    if (t.kind === 'agent' && !db.prepare('SELECT 1 AS x FROM prompt_versions WHERE prompt_id = ? AND draft = 0').get(t.promptId)) {
      db.prepare('INSERT INTO prompt_versions (id, prompt_id, text, note, author, created_at, active) VALUES (?, ?, ?, ?, ?, ?, 0)')
        .run(randomUUID(), t.promptId, before, 'Original (antes del primer cambio)', 'Teamit', now - 1);
    }
    db.prepare('UPDATE prompt_versions SET active = 0 WHERE prompt_id = ? AND active = 1').run(t.promptId);
    db.prepare('UPDATE prompt_versions SET active = 1, draft = 0, text = ?, activated_at = ?, activated_by = ?, prev_active_id = ?, note = CASE WHEN ? != \'\' THEN ? ELSE note END WHERE id = ?')
      .run(text, now, String(who.author).slice(0, 80), prev, String(note ?? '').slice(0, 300), String(note ?? '').slice(0, 300), v.id);
    applyLive(db, t, text);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  auditCerebro(db, who, 'cerebro_version_activated', t.kind, t.id, { version: v.id, previous: prev ?? 'fabrica', was_draft: !!v.draft });
  return { activated: v.id, previous: prev, diff: diffText(before, text), target: { kind: t.kind, id: t.id, title: t.title } };
}

/**
 * Deshace la última activación: vuelve la versión que estaba activa antes (o el texto de fábrica / el original). La
 * versión retirada queda en la historia y se puede volver a activar.
 */
export function undoActivation(db, kind, id, who) {
  const t = targetOf(db, kind, id);
  const curId = activeVersionId(db, t.promptId);
  if (!curId) throw new PromptError('No hay ninguna activación que deshacer: ya se usa el texto de fábrica', 409);
  const cur = versionById(db, t.promptId, curId);
  const before = liveText(db, t);
  const prev = cur.prev_active_id ? db.prepare('SELECT * FROM prompt_versions WHERE id = ? AND prompt_id = ?').get(cur.prev_active_id, t.promptId) : null;
  let text;
  if (prev) text = prev.text;
  else if (t.kind === 'prompt') text = promptEntry(t.id).text;
  else if (t.kind === 'agent') {
    text = factoryInstructions(t.id) ?? db.prepare("SELECT text FROM prompt_versions WHERE prompt_id = ? AND draft = 0 AND note = 'Original (antes del primer cambio)' ORDER BY created_at LIMIT 1").get(t.promptId)?.text;
    if (text == null) throw new PromptError('No se sabe qué había antes: elige una versión de la historia', 409);
  } else {
    text = db.prepare('SELECT text FROM prompt_versions WHERE prompt_id = ? AND draft = 0 ORDER BY created_at LIMIT 1').get(t.promptId)?.text;
    if (text == null) throw new PromptError('No se sabe qué había antes: elige una versión de la historia', 409);
  }
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE prompt_versions SET active = 0 WHERE id = ?').run(cur.id);
    if (prev) db.prepare('UPDATE prompt_versions SET active = 1 WHERE id = ?').run(prev.id);
    applyLive(db, t, text);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  auditCerebro(db, who, 'cerebro_activation_undone', t.kind, t.id, { version: cur.id, back_to: prev?.id ?? 'fabrica' });
  return { undone: cur.id, active: prev?.id ?? null, diff: diffText(before, text), target: { kind: t.kind, id: t.id, title: t.title } };
}
