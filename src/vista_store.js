// Dónde se guardan las vistas (migración 051): «Mis artefactos» de cada persona y la vista de cada mensaje del chat.
// Todo lo que se guarda se ha validado antes, y se vuelve a validar al leer (si las reglas se endurecen, lo de antes cumple).
import { randomUUID } from 'node:crypto';
import { V } from './vista.js';
import { vistaCtxFor } from './vista_providers.js';

export class ArtifactError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
export const ARTIFACT_KINDS = Object.keys(V.ARTIFACT_KINDS);
const MAX_PER_USER = 500;

const clipTitle = (t, spec) => V.util.cleanText(t || spec?.title || 'Sin título', 120) || 'Sin título';
function revalidate(raw, ctx) {
  let o = null;
  try { o = JSON.parse(raw); } catch { return null; }
  return V.validateVista(o, ctx).spec;
}
const publicArtifact = (r, ctx, withSpec = true) => {
  const out = { id: r.id, kind: r.kind, title: r.title, pinned: !!r.pinned, source: r.source, created_at: r.created_at, updated_at: r.updated_at };
  if (withSpec) out.spec = revalidate(r.spec, ctx);
  else {
    // para la lista: cuántas piezas tiene y de qué tipos (sin mandar la vista entera)
    let types = [];
    try { const s = JSON.parse(r.spec); const seen = new Set(); V.walk(s.blocks, (b) => seen.add(String(b.type).split('.')[0])); types = [...seen].slice(0, 6); } catch { types = []; }
    out.types = types;
  }
  return out;
};

/** Los artefactos de una persona (fijados primero). Solo los suyos. */
export function listArtifacts(db, user, ctx) {
  return db.prepare('SELECT * FROM vista_artifacts WHERE user_id = ? ORDER BY pinned DESC, updated_at DESC LIMIT ?').all(user.id, MAX_PER_USER).map((r) => publicArtifact(r, ctx, false));
}
/** Un artefacto suyo, o 404 (también si es de otra persona: no se dice que existe). */
export function getArtifact(db, user, id, ctx) {
  const r = db.prepare('SELECT * FROM vista_artifacts WHERE id = ? AND user_id = ?').get(String(id), user.id);
  if (!r) throw new ArtifactError('No existe', 404);
  return publicArtifact(r, ctx);
}
/** Guarda una vista como artefacto. La vista se valida aquí (nunca se guarda lo que no pasa). */
export function createArtifact(db, user, { kind, title, spec, pinned = false, source = '' }, ctx, now = Date.now()) {
  const k = ARTIFACT_KINDS.includes(kind) ? kind : 'document';
  const r = V.validateVista(spec, ctx);
  if (!r.spec) throw new ArtifactError('La vista no es válida: ' + (r.issues[0] || 'no tiene piezas'), 400);
  const n = db.prepare('SELECT COUNT(*) AS n FROM vista_artifacts WHERE user_id = ?').get(user.id).n;
  if (n >= MAX_PER_USER) throw new ArtifactError('Tienes demasiados artefactos: borra alguno antes', 409);
  const id = randomUUID();
  db.prepare('INSERT INTO vista_artifacts (id, user_id, kind, title, spec, pinned, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, user.id, k, clipTitle(title, r.spec), JSON.stringify(r.spec), pinned ? 1 : 0, String(source || '').slice(0, 80), now, now);
  return { ...getArtifact(db, user, id, ctx), issues: r.issues };
}
/** Cambia el título, el tipo, si está fijado o la vista. */
export function updateArtifact(db, user, id, patch, ctx, now = Date.now()) {
  const cur = db.prepare('SELECT * FROM vista_artifacts WHERE id = ? AND user_id = ?').get(String(id), user.id);
  if (!cur) throw new ArtifactError('No existe', 404);
  const sets = [], args = [];
  if (patch.title !== undefined) { const t = V.util.cleanText(patch.title, 120); if (!t) throw new ArtifactError('Ponle un título'); sets.push('title = ?'); args.push(t); }
  if (patch.kind !== undefined) { if (!ARTIFACT_KINDS.includes(patch.kind)) throw new ArtifactError('Tipo no válido'); sets.push('kind = ?'); args.push(patch.kind); }
  if (patch.pinned !== undefined) { sets.push('pinned = ?'); args.push(patch.pinned ? 1 : 0); }
  if (patch.spec !== undefined) { const r = V.validateVista(patch.spec, ctx); if (!r.spec) throw new ArtifactError('La vista no es válida: ' + (r.issues[0] || '')); sets.push('spec = ?'); args.push(JSON.stringify(r.spec)); }
  if (!sets.length) return getArtifact(db, user, id, ctx);
  db.prepare(`UPDATE vista_artifacts SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND user_id = ?`).run(...args, now, String(id), user.id);
  return getArtifact(db, user, id, ctx);
}
export function duplicateArtifact(db, user, id, ctx, now = Date.now()) {
  const cur = db.prepare('SELECT * FROM vista_artifacts WHERE id = ? AND user_id = ?').get(String(id), user.id);
  if (!cur) throw new ArtifactError('No existe', 404);
  return createArtifact(db, user, { kind: cur.kind, title: (cur.title + ' (copia)').slice(0, 120), spec: JSON.parse(cur.spec), source: 'copia' }, ctx, now);
}
export function deleteArtifact(db, user, id) {
  const r = db.prepare('DELETE FROM vista_artifacts WHERE id = ? AND user_id = ?').run(String(id), user.id);
  if (!r.changes) throw new ArtifactError('No existe', 404);
  return { ok: true };
}

/* ---------------------------------------------------------------- vistas de los mensajes del chat */

export function saveMessageVista(db, { messageId, conversationId, spec, now = Date.now() }) {
  if (!spec || !messageId) return;
  db.prepare('INSERT INTO vista_messages (message_id, conversation_id, spec, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (message_id) DO UPDATE SET spec = excluded.spec')
    .run(String(messageId), String(conversationId || ''), JSON.stringify(spec), now);
}
/** Las vistas de varios mensajes (Map id → vista validada con los permisos de `owner`: un contexto o un nombre de usuario). */
export function messageVistas(db, ids, owner) {
  const out = new Map();
  if (!ids.length) return out;
  try {
    let ctx = owner;
    if (typeof owner !== 'object' || owner === null) {
      const u = db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(String(owner ?? '')) ?? { id: '', username: '', role: 'member' };
      ctx = vistaCtxFor(db, u);
    }
    for (const r of db.prepare(`SELECT message_id, spec FROM vista_messages WHERE message_id IN (${ids.map(() => '?').join(',')})`).all(...ids.map(String))) {
      const s = revalidate(r.spec, ctx);
      if (s) out.set(r.message_id, s);
    }
  } catch { /* sin tabla todavía */ }
  return out;
}
export function deleteConversationVistas(db, conversationId) {
  try { db.prepare('DELETE FROM vista_messages WHERE conversation_id = ?').run(String(conversationId)); } catch { /* sin tabla */ }
}
