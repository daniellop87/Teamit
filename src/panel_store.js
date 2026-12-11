import { randomUUID } from 'node:crypto';
import { normalizePanel } from './panel.js';

/** Dónde se guardan los paneles (tabla panels, migración 041): uno por ticket, mensaje del chat o aviso. */
export const PANEL_KINDS = ['ticket', 'watch', 'chat'];

/** Guarda (o sustituye) el panel de una cosa. source: 'agente' (lo escribió el agente) o 'ia' («Hazme un panel»). */
export function savePanel(db, { kind, refId, source, panel, hash = '', costUsd = 0, createdBy = '', now = Date.now() }) {
  if (!PANEL_KINDS.includes(kind) || !panel || !['agente', 'ia'].includes(source)) return null;
  db.prepare(
    `INSERT INTO panels (id, kind, ref_id, source, data, text_hash, cost_usd, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (kind, ref_id) DO UPDATE SET source = excluded.source, data = excluded.data, text_hash = excluded.text_hash,
       cost_usd = panels.cost_usd + excluded.cost_usd, created_by = excluded.created_by, created_at = excluded.created_at`,
  ).run(randomUUID(), kind, String(refId), source, JSON.stringify(panel), hash, Number(costUsd) || 0, createdBy, now);
  return panel;
}

/** El panel guardado de una cosa, vuelto a normalizar (si el esquema se endurece, lo de antes también cumple), o null. */
export function storedPanel(db, kind, refId) {
  const r = db.prepare('SELECT * FROM panels WHERE kind = ? AND ref_id = ?').get(kind, String(refId));
  if (!r) return null;
  let panel = null;
  try { panel = normalizePanel(JSON.parse(r.data)); } catch { panel = null; }
  return panel ? { panel, source: r.source, hash: r.text_hash, created_at: r.created_at } : null;
}

/** Los paneles guardados de varias cosas de un tipo a la vez (los mensajes de una conversación). Map id → panel. */
export function storedPanels(db, kind, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = db.prepare(`SELECT ref_id, source, data FROM panels WHERE kind = ? AND ref_id IN (${ids.map(() => '?').join(',')})`).all(kind, ...ids.map(String));
  for (const r of rows) {
    let panel = null;
    try { panel = normalizePanel(JSON.parse(r.data)); } catch { panel = null; }
    if (panel) out.set(r.ref_id, { panel, source: r.source });
  }
  return out;
}
