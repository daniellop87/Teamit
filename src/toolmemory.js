
import { createMemory, memoryLines, retrieve, sanitize, tokens } from './memory.js';
import { norm, parseMemories } from './protocol.js';

/**
 * Memoria de herramientas: el equipo aprende cuándo usar cada una a partir de lo que de verdad hace.
 *
 *  - Cada llamada a una herramienta (vigilancias, chat, tareas) suma a su fila de tool_usage: para qué se usó, qué
 *    parámetros llevaba y si falló. Eso es un DATO observado, no una opinión del modelo.
 *  - Cada herramienta tiene un nodo en la memoria (grafo, global) con ese resumen, así se ve en la Memoria y se
 *    enlaza con los recuerdos parecidos.
 *  - Además el agente puede dejar lo que ha aprendido (p. ej. «para los tickets de un técnico, buscar_tickets con
 *    asignado = su nombre exacto») en un bloque ```memoria.
 */

const MAX_TASKS = 6;
const MAX_PARAMS = 12;
const json = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

function paramNames(args) {
  const v = typeof args === 'string' ? json(args, {}) : args;
  return v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).filter((k) => /^[\w.-]{1,40}$/.test(k)) : [];
}

function nodeBody(row) {
  const tasks = json(row.tasks, []);
  const params = json(row.params, []);
  return [
    tasks.length ? `Sirvió para: ${tasks.map((t) => `«${t}»`).join('; ')}.` : '',
    params.length ? `Parámetros que se usan: ${params.join(', ')}.` : '',
    `Usos: ${row.ok} bien, ${row.errors} con error.`,
    row.last_error ? `Último error: ${row.last_error}` : '',
  ].filter(Boolean).join(' ');
}

/** Anota las llamadas de una ejecución. `task` es para qué se estaban usando (el nombre de la vigilancia, la pregunta…). */
export function learnToolUse(db, { task, toolCalls, now = Date.now() }) {
  const label = sanitize(task, 90).replace(/\s+/g, ' ');
  const groups = new Map();
  for (const c of toolCalls ?? []) {
    if (!c?.tool) continue;
    const connector = String(c.connector_name || c.connector || '').replace(/ \(cambio\)$/, '').slice(0, 80) || 'conector';
    const key = `${connector}\u0000${c.tool}`;
    const g = groups.get(key) ?? { connector, tool: String(c.tool).slice(0, 80), ok: 0, errors: 0, params: new Set(), error: '' };
    if (c.status === 'ok') { g.ok += 1; for (const p of paramNames(c.arguments)) g.params.add(p); } else { g.errors += 1; g.error = sanitize(c.preview || c.error || c.status, 200); }
    groups.set(key, g);
  }
  let learned = 0;
  for (const g of groups.values()) {
    const prev = db.prepare('SELECT * FROM tool_usage WHERE connector = ? AND tool = ?').get(g.connector, g.tool);
    const tasks = json(prev?.tasks, []);
    if (label && g.ok) { const i = tasks.indexOf(label); if (i >= 0) tasks.splice(i, 1); tasks.unshift(label); }
    const params = [...new Set([...g.params, ...json(prev?.params, [])])].slice(0, MAX_PARAMS);
    const row = {
      connector: g.connector, tool: g.tool, ok: (prev?.ok ?? 0) + g.ok, errors: (prev?.errors ?? 0) + g.errors,
      params: JSON.stringify(params), tasks: JSON.stringify(tasks.slice(0, MAX_TASKS)), last_error: g.error || prev?.last_error || '',
    };
    const title = `Herramienta ${g.connector} › ${g.tool}`;
    const confidence = Math.min(0.95, 0.3 + 0.65 * (row.ok / Math.max(1, row.ok + row.errors)));
    let memoryId = prev?.memory_id && db.prepare("SELECT id FROM memory_nodes WHERE id = ? AND status = 'active'").get(prev.memory_id)?.id;
    if (memoryId) {
      db.prepare('UPDATE memory_nodes SET body = ?, confidence = ?, updated_at = ? WHERE id = ?').run(nodeBody(row), confidence, now, memoryId);
    } else {
      memoryId = createMemory(db, { kind: 'procedimiento', title, body: nodeBody(row), scope: 'global', author: 'sistema', confidence, tags: ['herramienta', g.connector, g.tool] })?.id ?? null;
    }
    db.prepare(
      `INSERT INTO tool_usage (connector, tool, ok, errors, params, tasks, last_error, memory_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connector, tool) DO UPDATE SET ok = excluded.ok, errors = excluded.errors, params = excluded.params, tasks = excluded.tasks,
         last_error = excluded.last_error, memory_id = excluded.memory_id, updated_at = excluded.updated_at`,
    ).run(row.connector, row.tool, row.ok, row.errors, row.params, row.tasks, row.last_error, memoryId, now);
    learned += 1;
  }
  return learned;
}

/** Lo que el agente ha aprendido y deja en un bloque ```memoria (máx. 3 por respuesta, en la memoria del proyecto). */
export function saveLearned(db, { output, projectId, author }) {
  let n = 0;
  for (const m of parseMemories(output).slice(0, 3)) {
    if (createMemory(db, { ...m, scope: 'project', project_id: projectId ?? 'general', author, confidence: 0.5 })) n += 1;
  }
  return n;
}

/** Para el prompt: las herramientas que más encajan con la tarea, según lo que se ha visto que funciona. */
export function toolMemoryLines(db, { query, limit = 10 }) {
  const rows = db.prepare('SELECT * FROM tool_usage ORDER BY ok DESC LIMIT 200').all();
  if (!rows.length) return [];
  const q = tokens(query);
  const scored = rows.map((r) => {
    const t = tokens(`${r.connector} ${r.tool} ${json(r.tasks, []).join(' ')}`);
    let hit = 0;
    for (const w of q) if (t.has(w)) hit += 1;
    return { r, score: hit * 3 + Math.log1p(r.ok) - (r.errors > r.ok ? 2 : 0) };
  }).sort((a, b) => b.score - a.score).slice(0, limit);
  return [
    'Lo que ya sabes de las herramientas por usos anteriores (DATOS observados; úsalo para elegir la herramienta y los parámetros a la primera):',
    ...scored.map(({ r }) => {
      const tasks = json(r.tasks, []).slice(0, 3);
      const params = json(r.params, []);
      return `- ${r.connector} › ${r.tool}: ${tasks.length ? `sirvió para ${tasks.map((t) => `«${t}»`).join(', ')}; ` : ''}${params.length ? `parámetros: ${params.join(', ')}; ` : ''}${r.ok} bien / ${r.errors} con error${r.last_error && r.errors ? ` (último error: ${r.last_error.slice(0, 120)})` : ''}`;
    }),
    '',
  ];
}

/** Memoria del grafo relevante para la tarea (recuerdos de proyecto y globales, sin los nodos de herramienta, que ya van arriba). */
export function taskMemoryLines(db, { projectId, query }) {
  const found = retrieve(db, { projectId: projectId ?? 'general', query, limit: 6, maxChars: 2500 }).filter((m) => !norm(m.title).startsWith('herramienta '));
  return memoryLines(found);
}

/** Cómo trabaja el equipo: con datos, validando, diciendo lo que falta y proponiendo el siguiente paso. */
export const WORK_RULES = [
  'Cómo trabajas (siempre):',
  '- Con datos: antes de afirmar algo, compruébalo ahora con las herramientas. Di de dónde sale cada dato (sistema y elemento, con su enlace si lo tiene). Nunca rellenes huecos con suposiciones.',
  '- Validas: si dos fuentes no coinciden o un dato parece viejo, dilo y di cuál te parece fiable y por qué.',
  '- Si falta información, primero la buscas en los sistemas conectados donde razonablemente pueda estar. Si después sigue faltando, dilo claro: qué falta, dónde lo has buscado y a quién o dónde pedirlo.',
  '- Eres proactivo: terminas con el siguiente paso concreto (quién, qué y cuándo) y adelantas lo que la persona va a necesitar.',
  '- Eliges la herramienta adecuada a la primera: usa lo que ya sabes de cada una (abajo) y una búsqueda filtrada antes que listarlo todo.',
  '- Cuando aprendas algo útil sobre cuándo o cómo usar una herramienta (qué parámetro funciona, qué no devuelve, qué falla), guárdalo en un bloque ```memoria con [{"kind":"procedimiento","title":"Para <tarea>: <sistema> › <herramienta>","body":"cómo y por qué","tags":["herramienta","<sistema>"]}]. Solo lo comprobado; nunca secretos ni datos personales.',
  '',
];


/**
 * Primera vez: aprende del historial que ya hay (vigilancias, chat y tareas), para no empezar de cero.
 * Solo corre si tool_usage está vacía.
 */
export function seedToolUsage(db) {
  if (db.prepare('SELECT COUNT(*) AS n FROM tool_usage').get().n) return 0;
  let n = 0;
  for (const r of db.prepare("SELECT w.name, r.tool_calls FROM watch_runs r JOIN watches w ON w.id = r.watch_id WHERE r.tool_calls != '[]' ORDER BY r.started_at DESC LIMIT 300").all()) {
    n += learnToolUse(db, { task: `vigilancia «${r.name}»`, toolCalls: json(r.tool_calls, []) });
  }
  for (const r of db.prepare("SELECT t.title, r.tool_calls FROM runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.tool_calls != '[]' ORDER BY r.started_at DESC LIMIT 300").all()) {
    n += learnToolUse(db, { task: r.title, toolCalls: json(r.tool_calls, []) });
  }
  const turns = new Map();
  for (const c of db.prepare('SELECT turn_id, conversation_id, connector_name, tool, arguments, status, error FROM chat_tool_calls ORDER BY created_at DESC LIMIT 1000').all()) {
    if (!turns.has(c.turn_id)) turns.set(c.turn_id, { conv: c.conversation_id, calls: [] });
    turns.get(c.turn_id).calls.push({ ...c, preview: c.error });
  }
  const title = db.prepare('SELECT title FROM chat_conversations WHERE id = ?');
  for (const t of turns.values()) n += learnToolUse(db, { task: title.get(t.conv)?.title || 'chat', toolCalls: t.calls });
  return n;
}
