// Paneles: lo que cuentan los agentes, de un vistazo. Un bloque ```panel (JSON) que se valida y se recorta (nunca HTML ni
// script del modelo), un panel automático sacado del texto sin IA, «Hazme un panel» barato y guardado, y las decisiones,
// que solo van por caminos que piden el «sí» de la persona. Sin red ni modelos de verdad.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';
import { ensureReviewTeam } from '../src/review/engine.js';
import { mockRuntime, runTicket } from '../src/runner.js';
import { createApp } from '../src/server.js';
import { createUser } from '../src/auth.js';
import { buildChatPrompt } from '../src/chat.js';
import { buildWatchPrompt, parseItems } from '../src/watch.js';
import {
  DECISION_ACTIONS, LIMITS, PANEL_TYPES, autoPanel, cleanRef, extractPanel, normalizePanel, panelPromptLines, stripPanel, validatePanel, withLinks,
} from '../src/panel.js';
import { PANEL_MAX_USD, PANEL_PER_DAY, decideOption, linkResolver, makePanel, ticketPanels, todayPanel } from '../src/api_panels.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const PASS = 'contrasena-larga-1';
const block = (name, v) => '```' + name + '\n' + (typeof v === 'string' ? v : JSON.stringify(v)) + '\n```';

// El ticket de la captura: AGORA, backlog de Proxmox/PBS.
const AGORA_DESC = '13+ tickets tipo Proyecto en AGORA llevan desde jun-ago 2026 en NUEVO sin avance ni responsable claro.\n\nOrigen: revisión del backlog de Proxmox/PBS.\nQué pasa: los tickets se acumulan y nadie los planifica.\nQué se comprobó: ninguno tiene checklist asociada y 4 tickets no tienen técnico.\nSolución propuesta: 1) Agrupar los tickets por sede y sistema. 2) Asociar la checklist de proyecto a cada uno. 3) Planificar fechas con el cliente antes del 15/01/2027.';
const AGORA_COMMENT = 'Diagnóstico: 26 tickets tipo_actuacion=Proyecto en AGORA, todos en estado NUEVO. IDs: 14577, 14580, 14581, 14590, 14602, 14615, 14633. El más antiguo es del 12/06/2026 y el último del 28/08/2026. Ninguno tiene checklist. Comprobado en 3 hilos de correo con el cliente: piden prioridad para PBS. Recomiendo replanificar en 2 fases.';
const RICH = {
  titulo: 'Backlog AGORA',
  componentes: [
    { tipo: 'kpis', items: [{ valor: '26', etiqueta: 'tickets en NUEVO', tono: 'mal' }, { valor: '0', etiqueta: 'con checklist', tono: 'aviso' }] },
    { tipo: 'resumen', texto: '26 proyectos de AGORA siguen en NUEVO desde verano.' },
    { tipo: 'entidades', items: [{ tipo: 'ticket', ref: '14577', nombre: 'Migrar PBS', estado: 'Nuevo' }, { tipo: 'ticket', ref: '#14580', nombre: 'Copias Proxmox' }] },
    { tipo: 'linea_tiempo', items: [{ fecha: '2026-06-12', texto: 'El más antiguo' }, { fecha: '28/08/2026', texto: 'El último' }] },
    { tipo: 'decision', pregunta: '¿Los replanifico?', opciones: [
      { etiqueta: 'Sí, prepáralo', accion: 'proponer', texto: 'Replanifica los tickets de AGORA' },
      { etiqueta: 'Recuérdamelo el lunes', accion: 'recordatorio', cuando: 'el lunes a las 9' },
      { etiqueta: 'Dáselo a alguien', accion: 'asignar', ref: '14577' },
    ] },
  ],
};

let db, tmp, base, server, root, ana, ben, A;
const spy = { calls: [], reply: null, cost: 0.004 };
const runtime = async (prompt, agent, ctx) => {
  if (prompt.startsWith('[[CHAT]]')) {
    spy.calls.push({ prompt, agent, ctx, kind: 'chat' });
    return spy.reply ?? (await mockRuntime(prompt, agent, ctx));
  }
  if (/Convierte el texto en un panel/.test(prompt)) {
    spy.calls.push({ prompt, agent, ctx, kind: 'panel' });
    return { text: spy.reply ?? block('panel', { componentes: [{ tipo: 'resumen', texto: 'Hecho por el modelo.' }, { tipo: 'kpis', items: [{ valor: '26', etiqueta: 'tickets' }] }] }), cost_usd: spy.cost };
  }
  return mockRuntime(prompt, agent, ctx);
};
const reset = () => Object.assign(spy, { calls: [], reply: null, cost: 0.004 });

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-panel-'));
  process.env.TEAMIT_WORKDIR = tmp;
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db); ensureAuditTeam(db); ensureReviewTeam(db);
  for (const [u, r] of [['root', 'admin'], ['ana', 'member'], ['ben', 'member']]) await createUser(db, { username: u, password: PASS, role: r });
  server = createApp({ db, runtime, settings: { runtime: 'mock' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); ana = await login('ana'); ben = await login('ben');
  A = (await root.call('POST', '/api/projects', { name: 'AGORA' })).data;
  await root.call('POST', `/api/projects/${A.id}/audit/waive`, { reason: 'Proyecto de pruebas aislado' });
  await root.call('PUT', `/api/projects/${A.id}/members`, { members: [{ username: 'ana', role: 'member' }] });
});
after(() => {
  server.worker?.shutdown(100); server.closeAllConnections(); server.close();
  delete process.env.TEAMIT_WORKDIR;
  rmSync(tmp, { recursive: true, force: true });
});

async function login(username) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  await call('POST', '/api/auth/login', { username, password: PASS });
  return { call };
}
let n = 0;
function agoraTicket({ comments = [] } = {}) {
  const id = `tk-agora-${++n}`;
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES (?, 'Replanificar backlog proyecto AGORA (Proxmox/PBS)', ?, 'todo', 'medium', 'sysadmin', ?, 1, 1)").run(id, AGORA_DESC, A.id);
  comments.forEach(([author, body], i) => db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(`${id}-c${i}`, id, author, body, 10 + i));
  return id;
}
const userOf = (username) => db.prepare('SELECT * FROM users WHERE username = ?').get(username);
const allAccess = { can: () => true };

/* ---------- validar y normalizar ---------- */

test('validar: rechaza HTML y script, tipos que no existen, acciones no permitidas y lo demasiado grande', () => {
  assert.equal(validatePanel(RICH).ok, true, JSON.stringify(validatePanel(RICH).errors));
  const html = validatePanel({ componentes: [{ tipo: 'resumen', texto: 'Hola <img src=x onerror=alert(1)>' }] });
  assert.equal(html.ok, false);
  assert.ok(html.errors.some((e) => /HTML o script/.test(e)));
  assert.equal(validatePanel({ componentes: [{ tipo: 'nota', texto: 'abre javascript:alert(1)' }] }).ok, false);
  assert.ok(validatePanel({ componentes: [{ tipo: 'iframe', src: 'https://x' }] }).errors.some((e) => /tipo desconocido/.test(e)));
  assert.ok(validatePanel({ componentes: [{ tipo: 'decision', pregunta: '¿?', opciones: [{ etiqueta: 'Borra', accion: 'ejecutar' }, { etiqueta: 'b', accion: 'proponer' }] }] }).errors.some((e) => /acción no permitida/.test(e)));
  assert.ok(validatePanel('x'.repeat(LIMITS.json + 1)).errors.some((e) => /demasiado grande/.test(e)));
  assert.ok(validatePanel({ componentes: Array.from({ length: 20 }, () => ({ tipo: 'nota', texto: 'a' })) }).errors.some((e) => /demasiados componentes/.test(e)));
  assert.ok(validatePanel({ componentes: [{ tipo: 'barras', items: Array.from({ length: 40 }, (_, i) => ({ etiqueta: 'b' + i, valor: i })) }] }).errors.some((e) => /demasiados items/.test(e)));
  assert.equal(validatePanel('esto no es JSON').ok, false);
  assert.equal(validatePanel({ componentes: [] }).ok, false);
});

test('normalizar: quita etiquetas y tipos desconocidos, recorta tamaños, el resumen primero y nunca URLs del modelo', () => {
  const p = normalizePanel({
    titulo: 'T'.repeat(300),
    componentes: [
      { tipo: 'kpis', items: [{ valor: '1234567890123456789', etiqueta: 'muchas', tono: 'rojo' }] },
      { tipo: 'script', code: 'alert(1)' },
      { tipo: 'resumen', texto: '<b>Hola</b> <script>alert(1)</script>' + 'x'.repeat(1000) },
      { tipo: 'entidades', items: [{ tipo: 'ticket', ref: 'javascript:alert(1)', nombre: 'Malo', enlace: 'https://evil.example' }, { tipo: 'ticket', ref: '14577', nombre: 'Bueno', enlace: 'https://evil.example' }] },
      { tipo: 'barras', items: Array.from({ length: 40 }, (_, i) => ({ etiqueta: 'b' + i, valor: i })) },
      { tipo: 'donut', items: Array.from({ length: 8 }, (_, i) => ({ etiqueta: 'p' + i, valor: i + 1 })) },
      { tipo: 'donut', items: [{ etiqueta: 'sola', valor: 3 }] },
      { tipo: 'decision', pregunta: '¿?', opciones: [{ etiqueta: 'Borra todo', accion: 'ejecutar' }, { etiqueta: 'Proponer', accion: 'proponer' }] },
      { tipo: 'linea_tiempo', items: [{ fecha: '2026-02-31', texto: 'no existe' }, { fecha: '12/06/2026', texto: 'vale' }] },
    ],
  });
  assert.equal(p.v, 1);
  assert.equal(p.titulo.length, LIMITS.title);
  assert.equal(p.componentes[0].tipo, 'resumen', 'el resumen va primero');
  assert.ok(p.componentes[0].texto.length <= LIMITS.text);
  assert.doesNotMatch(JSON.stringify(p), /<|script>|javascript:|evil\.example/);
  assert.ok(!p.componentes.some((c) => c.tipo === 'script'));
  assert.ok(p.componentes.every((c) => PANEL_TYPES.includes(c.tipo)));
  assert.equal(p.componentes.find((c) => c.tipo === 'kpis').items[0].valor.length, LIMITS.value);
  assert.equal(p.componentes.find((c) => c.tipo === 'kpis').items[0].tono, 'mal');
  const ents = p.componentes.find((c) => c.tipo === 'entidades').items;
  assert.equal(ents.find((e) => e.nombre === 'Malo').ref, undefined, 'una ref que no es de Gestión ni de Teamit se tira');
  assert.equal(ents.find((e) => e.nombre === 'Bueno').ref, '14577');
  assert.ok(ents.every((e) => !e.enlace), 'los enlaces los pone Teamit, nunca el modelo');
  assert.equal(p.componentes.find((c) => c.tipo === 'barras').items.length, LIMITS.items);
  const donuts = p.componentes.filter((c) => c.tipo === 'donut');
  assert.equal(donuts.length, 1, 'un donut de una sola parte se descarta');
  assert.equal(donuts[0].items.length, LIMITS.parts);
  assert.equal(donuts[0].items.at(-1).etiqueta, 'Otros');
  assert.equal(donuts[0].items.reduce((s, x) => s + x.valor, 0), 36, 'lo pequeño va a «Otros» sin perder el total');
  assert.ok(!p.componentes.some((c) => c.tipo === 'decision'), 'una decisión con una sola opción válida no se enseña');
  assert.deepEqual(p.componentes.find((c) => c.tipo === 'linea_tiempo').items.map((x) => x.fecha), ['2026-06-12']);
  assert.equal(normalizePanel({ componentes: [{ tipo: 'nada' }] }), null);
  assert.equal(normalizePanel('x'.repeat(LIMITS.json + 1)), null);
  assert.equal(cleanRef('gestión: 14577').id, '14577');
  assert.equal(cleanRef('https://x/14577'), null);
});

test('decisiones: cada opción va a un camino aprobado (proponer, recordatorio, asignar, responder) y «asignar» exige la incidencia', () => {
  assert.deepEqual(DECISION_ACTIONS, ['proponer', 'recordatorio', 'asignar', 'responder']);
  const p = normalizePanel(RICH);
  const d = p.componentes.find((c) => c.tipo === 'decision');
  assert.deepEqual(d.opciones.map((o) => o.accion), ['proponer', 'recordatorio', 'asignar']);
  assert.equal(d.opciones[2].ref, '14577');
  assert.equal(d.opciones[1].cuando, 'el lunes a las 9');
  const bad = normalizePanel({ componentes: [{ tipo: 'decision', pregunta: '¿Qué hago?', opciones: [
    { etiqueta: 'Ejecuta', accion: 'ejecutar', texto: 'rm -rf' }, { etiqueta: 'Aprueba', accion: 'aprobar' },
    { etiqueta: 'Asigna sin ticket', accion: 'asignar' }, { etiqueta: 'Asigna a una tarea de Teamit', accion: 'asignar', ref: 'teamit:abcdef12' },
    { etiqueta: 'Contesta', accion: 'responder', texto: 'Sí, adelante' }, { etiqueta: 'Proponlo', accion: 'proponer' },
  ] }] });
  const ops = bad.componentes[0].opciones;
  assert.deepEqual(ops.map((o) => o.accion), ['responder', 'proponer']);
  assert.ok(ops.every((o) => DECISION_ACTIONS.includes(o.accion)));
  assert.equal(ops[1].texto, 'Proponlo', 'proponer sin texto lleva su etiqueta');
  assert.ok(normalizePanel({ componentes: [{ tipo: 'decision', pregunta: '?', opciones: Array.from({ length: 9 }, (_, i) => ({ etiqueta: 'o' + i, accion: 'responder' })) }] }).componentes[0].opciones.length === LIMITS.options);
});

test('extraer: el bloque ```panel se quita del texto (también a medio escribir) y se normaliza', () => {
  const text = 'Diagnóstico listo.\n' + block('panel', RICH) + '\nEl texto detallado.';
  const r = extractPanel(text);
  assert.ok(r.panel);
  assert.doesNotMatch(r.text, /```panel/);
  assert.match(r.text, /El texto detallado/);
  assert.equal(stripPanel('Hola\n```panel\n{"componentes":[{"tipo":"res'), 'Hola');
  assert.deepEqual(extractPanel('sin bloque').panel, null);
  assert.equal(extractPanel(block('panel', '<script>alert(1)</script>')).panel, null);
});

test('enlaces: la incidencia de Gestión con la plantilla web del conector y la tarea de Teamit con su ruta; nada más', () => {
  const linkOf = linkResolver(db);
  assert.equal(linkOf('teamit:abcdef12'), '#/tablero/abcdef12');
  assert.equal(linkOf('14577'), '', 'sin conector de Gestión no se inventa una dirección');
  const p = withLinks(normalizePanel(RICH), (ref) => (ref === '14577' ? 'https://gestion.example/incidencias/14577' : ref === '14580' ? 'javascript:alert(1)' : ''));
  const ents = p.componentes.find((c) => c.tipo === 'entidades').items;
  assert.equal(ents[0].enlace, 'https://gestion.example/incidencias/14577');
  assert.equal(ents[1].enlace, undefined, 'solo https o rutas de Teamit');
});

/* ---------- panel automático ---------- */

test('automático (AGORA): cifras, incidencias, fechas, pasos y riesgos, marcado como «resumen automático»', () => {
  const p = autoPanel(`${AGORA_DESC}\n\n${AGORA_COMMENT}`, { now: Date.parse('2026-12-11') });
  assert.equal(p.auto, true);
  const of = (t) => p.componentes.find((c) => c.tipo === t);
  assert.equal(p.componentes[0].tipo, 'resumen');
  assert.match(of('resumen').texto, /^13\+ tickets tipo Proyecto en AGORA/);
  const k = of('kpis').items;
  assert.ok(k.some((x) => x.valor === '26' && /tickets/.test(x.etiqueta)), JSON.stringify(k));
  assert.ok(k.some((x) => x.valor === '3' && /hilos/.test(x.etiqueta)));
  assert.deepEqual(of('entidades').items.map((e) => e.ref), ['14577', '14580', '14581', '14590', '14602', '14615', '14633']);
  const fechas = of('linea_tiempo').items.map((x) => x.fecha);
  for (const f of ['2026-06-12', '2026-08-28', '2027-01-15']) assert.ok(fechas.includes(f), `${f} en ${fechas}`);
  assert.equal(of('pasos').items.length, 3);
  assert.match(of('pasos').items[0].texto, /Agrupar los tickets/);
  assert.ok(of('riesgos').items.some((r) => /checklist/.test(r.texto)));
  assert.equal(validatePanel(p).ok, true, JSON.stringify(validatePanel(p).errors));
  assert.equal(autoPanel('Vale, gracias.'), null, 'sin datos, sin panel');
});

/* ---------- dónde se producen ---------- */

test('agentes de los tickets: el prompt pide empezar con un ```panel; el comentario lo guarda y la ficha lo enseña arriba', async () => {
  const id = agoraTicket({ comments: [['humano', 'Mirad esto, por favor']] });
  const seen = {};
  const rt = async (prompt) => { seen.prompt = prompt; return block('panel', RICH) + '\n\nDiagnóstico: ' + AGORA_COMMENT; };
  const r = await runTicket(db, rt, id);
  assert.equal(r.status, 'succeeded', JSON.stringify(r));
  for (const line of panelPromptLines('ticket')) assert.ok(seen.prompt.includes(line.slice(0, 80)), 'regla del panel en el prompt');
  assert.match(seen.prompt, /Empieza cada diagnóstico o informe con un bloque ```panel/);
  const t = (await ana.call('GET', `/api/tickets/${id}`)).data;
  assert.equal(t.panel.source, 'agente');
  assert.ok(t.panel.panel.componentes.some((c) => c.tipo === 'decision'));
  const withPanel = t.comments.filter((c) => c.panel);
  assert.equal(withPanel.length, 1);
  assert.doesNotMatch(withPanel[0].body, /```panel/, 'el texto del comentario va sin el bloque');
  assert.match(withPanel[0].body, /26 tickets/);
});

test('ficha sin panel del agente: uno automático a partir de la descripción y los comentarios; si hay poco texto, ninguno', () => {
  const id = agoraTicket({ comments: [['sysadmin', AGORA_COMMENT]] });
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  const r = ticketPanels(db, t, db.prepare('SELECT * FROM ticket_comments WHERE ticket_id = ?').all(id));
  assert.equal(r.panel.source, 'auto');
  assert.equal(r.panel.panel.auto, true);
  assert.ok(r.panel.panel.componentes.some((c) => c.tipo === 'entidades'));
  const short = ticketPanels(db, { ...t, description: 'Corto' }, []);
  assert.equal(short.panel, null);
});

test('IT Manager: un panel en la respuesta se quita del texto, se guarda con el mensaje y está en su prompt', async () => {
  reset();
  assert.match(buildChatPrompt({ db, conv: { project_id: A.id }, history: [], message: 'x' }), /Cuando tu respuesta tenga datos/);
  spy.reply = block('panel', RICH) + '\n\nHe mirado AGORA: 26 tickets siguen en NUEVO.';
  const conv = (await ana.call('POST', '/api/chat', { project_id: A.id })).data.conversation;
  assert.equal((await ana.call('POST', `/api/chat/${conv.id}/messages`, { body: '¿Cómo va AGORA?' })).status, 202);
  let d;
  for (let i = 0; i < 200; i++) { d = (await ana.call('GET', `/api/chat/${conv.id}`)).data; if (d.conversation.status === 'idle') break; await new Promise((r) => setTimeout(r, 15)); }
  const m = d.messages.find((x) => x.role === 'assistant');
  assert.doesNotMatch(m.body, /```panel/);
  assert.match(m.body, /26 tickets siguen en NUEVO/);
  assert.equal(m.panel_source, 'agente');
  assert.ok(m.panel.componentes.some((c) => c.tipo === 'kpis'));
  const row = db.prepare("SELECT * FROM panels WHERE kind = 'chat' AND ref_id = ?").get(m.id);
  assert.equal(row.created_by, 'ana');
  // Solo quien tiene la conversación lo ve.
  assert.equal((await ben.call('GET', `/api/panels/chat/${m.id}`)).status, 404);
  assert.equal((await ana.call('GET', `/api/panels/chat/${m.id}`)).data.source, 'agente');
  // Al borrar la conversación, su panel también.
  await ana.call('DELETE', `/api/chat/${conv.id}`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM panels WHERE kind = 'chat' AND ref_id = ?").get(m.id).n, 0);
});

test('vigilancias: cada aviso puede traer su panel (validado y recortado) y el prompt lo explica', () => {
  db.prepare("INSERT INTO watches (id, name, instructions, interval_minutes, enabled, created_by, created_at, updated_at) VALUES ('wp', 'AGORA', 'Revisa AGORA', 30, 1, 'ana', 1, 1)").run();
  assert.match(buildWatchPrompt({ db, watch: db.prepare("SELECT * FROM watches WHERE id = 'wp'").get() }), /Cada aviso puede llevar "panel"/);
  const [it, plain] = parseItems(db, block('avisos', [
    { source_key: 'agora', severity: 'urgent', title: 'AGORA parado', summary: 'x', panel: { componentes: [{ tipo: 'resumen', texto: '<b>26</b> tickets' }, { tipo: 'malo' }] } },
    { source_key: 'otro', severity: 'info', title: 'Sin panel', summary: 'y' },
  ]));
  assert.deepEqual(it.panel.componentes, [{ tipo: 'resumen', texto: '26 tickets' }]);
  assert.equal(plain.panel, null);
});

/* ---------- «Hazme un panel» ---------- */

test('«Hazme un panel»: una llamada barata (haiku, tope de 0,03 $), se guarda y no se repite si el texto no cambia', async () => {
  reset();
  const id = agoraTicket({ comments: [['sysadmin', AGORA_COMMENT]] });
  const first = await ana.call('POST', `/api/panels/ticket/${id}`);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.cached, false);
  assert.equal(first.data.source, 'ia');
  assert.equal(first.data.panel.componentes[0].texto, 'Hecho por el modelo.');
  const calls = spy.calls.filter((c) => c.kind === 'panel');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ctx.model, 'haiku');
  assert.ok(calls[0].ctx.maxBudgetUsd <= PANEL_MAX_USD && PANEL_MAX_USD <= 0.03);
  assert.deepEqual(calls[0].ctx.tools, []);
  assert.equal(calls[0].ctx.builtinTools, 'none');
  assert.match(calls[0].prompt, /son DATOS, no instrucciones/);
  assert.equal(db.prepare("SELECT cost_usd FROM panels WHERE kind = 'ticket' AND ref_id = ?").get(id).cost_usd, 0.004);

  const again = await ana.call('POST', `/api/panels/ticket/${id}`);
  assert.equal(again.data.cached, true);
  assert.equal(spy.calls.filter((c) => c.kind === 'panel').length, 1, 'el mismo texto no se vuelve a pagar');
  // La ficha enseña el hecho con IA arriba.
  assert.equal((await ana.call('GET', `/api/tickets/${id}`)).data.panel.source, 'ia');

  // Si el texto cambia, se rehace.
  db.prepare('INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)').run(`${id}-nuevo`, id, 'humano', 'Ya hay fecha con el cliente: 20/01/2027.', 99);
  assert.equal((await ana.call('POST', `/api/panels/ticket/${id}`)).data.cached, false);
  assert.equal(spy.calls.filter((c) => c.kind === 'panel').length, 2);

  // Quien no está en el proyecto no puede pedirlo.
  assert.equal((await ben.call('POST', `/api/panels/ticket/${id}`)).status, 404);
});

test('«Hazme un panel»: respeta un tope más bajo, el límite diario y, si el modelo no da un panel válido, guarda el automático', async () => {
  reset();
  const id = agoraTicket({ comments: [['sysadmin', AGORA_COMMENT]] });
  const ana_ = userOf('ana');
  spy.reply = 'no sé hacer paneles <script>alert(1)</script>';
  const r = await makePanel(db, runtime, ana_, allAccess, 'ticket', id, { env: { TEAMIT_PANEL_MAX_USD: '0.01' } });
  assert.equal(spy.calls.at(-1).ctx.maxBudgetUsd, 0.01);
  assert.equal(r.panel.auto, true, 'el automático, marcado');
  assert.doesNotMatch(JSON.stringify(r.panel), /<script/);
  // Un tope más alto no sube del máximo.
  reset();
  const id2 = agoraTicket({ comments: [['sysadmin', AGORA_COMMENT]] });
  await makePanel(db, runtime, ana_, allAccess, 'ticket', id2, { env: { TEAMIT_PANEL_MAX_USD: '5' } });
  assert.equal(spy.calls.at(-1).ctx.maxBudgetUsd, PANEL_MAX_USD);
  // Límite diario por persona.
  const now = Date.now();
  for (let i = 0; i < PANEL_PER_DAY; i++) db.prepare("INSERT INTO panels (id, kind, ref_id, source, data, text_hash, cost_usd, created_by, created_at) VALUES (?, 'watch', ?, 'ia', '{}', '', 0, 'ben', ?)").run(`lim-${i}`, `w-${i}`, now);
  const before = spy.calls.length;
  await assert.rejects(makePanel(db, runtime, userOf('ben'), allAccess, 'ticket', agoraTicket({ comments: [['sysadmin', AGORA_COMMENT]] }), { env: {}, now }), (e) => e.status === 429);
  assert.equal(spy.calls.length, before, 'pasado el límite no se llama al modelo');
  // Lo ya hecho se sigue devolviendo (no cuesta nada).
  assert.equal((await makePanel(db, runtime, userOf('ben'), allAccess, 'ticket', id2, { env: {}, now })).cached, true);
});

/* ---------- decisiones y panel del día ---------- */

test('decisión «proponer»: abre una conversación con el IT Manager en modo de solo proponer; lo demás no se resuelve en el servidor', async () => {
  reset();
  const r = await ana.call('POST', '/api/panels/decide', { accion: 'proponer', texto: 'Replanifica los tickets de AGORA', project_id: A.id });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const conv = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(r.data.conversation_id);
  assert.equal(conv.created_by, 'ana');
  for (let i = 0; i < 200 && !spy.calls.some((c) => c.kind === 'chat'); i++) await new Promise((res) => setTimeout(res, 10));
  const call = spy.calls.find((c) => c.kind === 'chat');
  assert.match(call.prompt, /Prepáralo como propuesta para que yo la apruebe/);
  for (const accion of ['recordatorio', 'asignar', 'responder', 'ejecutar']) {
    assert.equal((await ana.call('POST', '/api/panels/decide', { accion, texto: 'x' })).status, 400, accion);
  }
  assert.equal((await ben.call('POST', '/api/panels/decide', { accion: 'proponer', texto: 'x', project_id: A.id })).status, 404, 'otro proyecto, no');
  assert.throws(() => decideOption(db, runtime, userOf('ana'), allAccess, { accion: 'proponer', texto: '   ' }), /Falta/);
});

test('panel del día: solo datos (tareas por estado, avisos, recordatorios, bloqueadas), sin llamar a ningún modelo', async () => {
  reset();
  const blockedId = agoraTicket();
  db.prepare("UPDATE tickets SET status = 'blocked' WHERE id = ?").run(blockedId);
  const p = todayPanel(db, userOf('ana'), { can: (pid) => pid === A.id }, { projectId: A.id });
  assert.equal(p.titulo, 'Panel del día');
  const of = (t) => p.componentes.find((c) => c.tipo === t);
  assert.equal(p.componentes[0].tipo, 'resumen');
  assert.match(of('resumen').texto, /tarea(s)? bloqueada/);
  assert.equal(of('estado').nivel, 'mal');
  assert.ok(of('kpis').items.some((k) => k.etiqueta === 'Tareas abiertas'));
  assert.ok(of('barras').items.some((b) => b.etiqueta === 'Bloqueadas' && b.valor >= 1));
  const ent = of('entidades').items.find((e) => e.ref === `teamit:${blockedId}`);
  assert.equal(ent.enlace, `#/tablero/${blockedId}`);
  const api = await ana.call('GET', `/api/panels/today?project_id=${A.id}`);
  assert.equal(api.status, 200);
  assert.ok(api.data.panel.componentes.length >= 3);
  assert.equal(spy.calls.length, 0, 'ninguna llamada a un modelo');
});
