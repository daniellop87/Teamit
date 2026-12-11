// Prompts de referencia (no es un test: lo usa prompts.test.js). Construye con datos fijos los prompts clave tal y como se
// mandan al modelo y quita lo que cambia en cada llamada (las etiquetas aleatorias de los bloques de datos). Sirve para
// comprobar que, sin ningún cambio guardado en «Cerebro», el texto que recibe el modelo es exactamente el de antes.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam, buildDimensionPrompt, buildSummaryPrompt } from '../src/review/engine.js';
import { runTicket } from '../src/runner.js';
import { buildWatchPrompt, backfillBriefs } from '../src/watch.js';
import { buildChatPrompt } from '../src/chat.js';
import { compactPrompt } from '../src/chat_context.js';
import { panelPromptLines } from '../src/panel.js';
import { expertPrompt } from '../src/experts.js';
import { reminderChatLines } from '../src/reminders.js';
import { prefChatLines } from '../src/userlearn.js';
import { createPerson, peopleContextLines } from '../src/people.js';
import { proposalPromptLines } from '../src/connector_actions.js';
import { nativePromptLines } from '../src/mcp/native.js';
import { redirectPromptLines } from '../src/runner.js';
import { HYPOTHESIS_METHOD } from '../src/lab.js';
import { createSubagents } from '../src/subagents.js';

export const NOW = Date.UTC(2026, 11, 11, 9, 0);

/** Quita lo aleatorio: las etiquetas de los bloques de datos (enc_…, chat_…, rec_…). */
export const normalize = (s) => String(s).replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, 'UUID').replace(/\b([a-z]+)([_-])[0-9a-f]{6,16}\b/g, '$1$2X');

export function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  ensureReviewTeam(db);
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-root', 'root', 'x', 'admin', 1)").run();
  return db;
}

/** Los prompts clave, construidos sobre `db` (con lo que tenga guardado). */
export async function buildSnapshots(db) {
  const out = {};
  const prevReq = process.env.TEAMIT_REQUIRE_AUDIT;
  const prevWd = process.env.TEAMIT_WORKDIR;
  const tmp = mkdtempSync(join(tmpdir(), 'teamit-snap-'));
  process.env.TEAMIT_REQUIRE_AUDIT = '0';
  process.env.TEAMIT_WORKDIR = tmp;
  try {
    db.prepare("INSERT OR IGNORE INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('snap-w', 'Mi correo', 'Revisa mi correo', 30, 1, 'root', 1, 1)").run();
    const watch = db.prepare("SELECT * FROM watches WHERE id = 'snap-w'").get();
    out.watch = buildWatchPrompt({ db, watch, now: NOW, known: ['k1'] });

    const conv = { id: 'snap-c', project_id: 'general', created_by: 'root' };
    out.chat = buildChatPrompt({ db, conv, history: [], message: 'hola, ¿qué tengo pendiente?' });

    out.compact = compactPrompt({ previous: 'Resumen viejo', messages: [{ role: 'user', author: 'root', body: 'hola', created_at: 1 }], focus: 'tickets' });
    out.panel = ['ticket', 'chat', 'watch', 'make'].map((w) => panelPromptLines(w, db).join('\n')).join('\n----\n');

    const review = { title: 'Diseño X', content: 'Un servidor web con base de datos.', currency: 'EUR', budget_monthly: 500, context_notes: '' };
    out.review_cost = buildDimensionPrompt('cost', review, [], db);
    out.review_security = buildDimensionPrompt('security', review, [{ dimension: 'security', severity: 'high', title: 'Sin MFA' }], db);
    out.review_summary = buildSummaryPrompt(review, { dimensions: { security: { status: 'done', score: 70 }, cost: { status: 'done', score: 80 }, architecture: { status: 'done', score: 90 }, reliability: { status: 'done', score: 60 }, infrastructure: { status: 'failed' } }, verdict: 'changes', overall: 75, incomplete: true }, [], null, db);

    out.expert = expertPrompt({ technology: 'Proxmox', sources: JSON.stringify([{ name: 'Docs', url: 'https://pve.proxmox.com/wiki' }]) }, db);

    // El prompt de un ticket: se captura lo que recibe el runtime.
    db.prepare("INSERT OR IGNORE INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES ('snap-t', 'Revisar el backup', 'El backup de anoche falló.', 'todo', 'medium', 'it-manager', 'general', 1, 1)").run();
    db.prepare("UPDATE tickets SET status = 'todo' WHERE id = 'snap-t'").run();
    let seen = null;
    await runTicket(db, async (prompt, agent) => { seen = { prompt, system: agent.system_prompt }; return 'Hecho.'; }, 'snap-t');
    out.ticket = seen.prompt;
    out.ticket_system = seen.system;

    // El resumen corto de los avisos antiguos.
    db.prepare("INSERT OR IGNORE INTO watch_items (id, watch_id, source_key, severity, title, summary, research, proposal, tickets, brief, created_at) VALUES ('snap-i', 'snap-w', 'k1', 'normal', 'Aviso', 'Algo pasa', '', 'Hacer algo', '[]', '{}', 1)").run();
    let brief = null;
    await backfillBriefs(db, async (text) => { brief = text; return '```resumenes\n[]\n```'; }, { username: 'root' }, { now: NOW });
    out.brief = brief;

    // Piezas que van dentro de otros prompts (con datos que activan cada rama).
    out.reminders_chat = reminderChatLines(db, 'root', { now: NOW, tag: 'rec_fixed' }).join('\n');
    out.prefs_chat = prefChatLines(db, 'root', { now: NOW, tag: 'pref_fixed' }).join('\n');
    if (!db.prepare("SELECT 1 AS x FROM team_people WHERE name = 'Marta Gil'").get()) createPerson(db, { name: 'Marta Gil', gestion_id: '42' });
    out.people_chat = peopleContextLines(db, { query: 'Marta', now: NOW, chat: true }).join('\n');
    out.people_ticket = peopleContextLines(db, { query: 'Marta', now: NOW }).join('\n');
    out.proposals = proposalPromptLines([{ slug: 'gestion', name: 'Gestión', tools: [{ name: 'crear_ticket', description: 'Crea', schema: 'titulo*' }] }]).join('\n');
    const mcp = (writes) => ({ writes, servers: [{ id: 'c1', name: 'Gestión', description: 'Tickets', tools: [{ name: 'ver', full: 'mcp__g__ver', write: false, description: 'Ver' }] }] });
    out.native_write = nativePromptLines(mcp(true)).join('\n');
    out.native_read = nativePromptLines(mcp(false)).join('\n');
    out.redirect = redirectPromptLines({ decided_by: 'root', title: 'Cerrar', connector_name: 'Gestión', tool: 'editar', arguments: '{"a":1}', reason: 'porque', note: 'mejor no' }).join('\n');
    out.hypothesis = HYPOTHESIS_METHOD.join('\n');
    out.subagent = (() => {
      createSubagents(db, { ticket: db.prepare("SELECT * FROM tickets WHERE id = 'snap-t'").get(), agent: db.prepare("SELECT * FROM agents WHERE id = 'it-manager'").get(), plan: [{ name: 'Ayudante', role: 'Ayuda con backups' }], env: {} });
      return db.prepare("SELECT system_prompt FROM agents WHERE kind = 'sub' AND name = 'Ayudante'").get()?.system_prompt ?? '';
    })();
  } finally {
    if (prevReq === undefined) delete process.env.TEAMIT_REQUIRE_AUDIT; else process.env.TEAMIT_REQUIRE_AUDIT = prevReq;
    if (prevWd === undefined) delete process.env.TEAMIT_WORKDIR; else process.env.TEAMIT_WORKDIR = prevWd;
    rmSync(tmp, { recursive: true, force: true });
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, normalize(v ?? '')]));
}
