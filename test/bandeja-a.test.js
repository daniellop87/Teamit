// Bandeja «Decidir y saber» (diseño A): qué va a «Decide tú» y qué a «Para que lo sepas», en qué tema, de qué color es el
// punto, cómo filtran el origen, la persona y el cliente, y que lo del equipo (scope «team») va aparte. Sin abrir la pantalla.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const A = (() => {
  const ctx = vm.createContext({ window: {}, document: {}, setTimeout, console });
  for (const f of ['../desktop/ui/inbox.js', '../desktop/ui/app/bandeja_vistas.js', '../desktop/ui/app/bandeja_a_model.js']) {
    vm.runInContext(readFileSync(new URL(f, import.meta.url), 'utf8'), ctx, { filename: f });
  }
  return ctx.window.BandejaA;
})();
const plain = (x) => JSON.parse(JSON.stringify(x));
const NOW = new Date(2026, 11, 10, 10, 0).getTime(); // jueves 10/12/2026, 10:00
const day = (d, h = 9) => new Date(2026, 11, d, h).getTime();

// Formas reales, como las manda /api/inbox (src/inbox.js).
let seq = 0;
const act = (type, extra = {}) => ({ id: type, type, key: type, label: type, method: 'POST', path: '/api/watch/items/x/act', ...extra });
const notice = (o = {}) => {
  const id = o.id || 'n' + ++seq;
  return {
    key: 'notice:' + id, kind: 'notice', id, severity: 'normal', who: { id: 'it-manager', name: 'IT Manager', title: '' },
    title: 'Algo pasa', ask: '', body: '', created_at: NOW - 3600e3, watch_name: 'Mis tickets', source: 'gestion', decide: '',
    actions: [act('abrir', { primary: true }), act('atendido', { fixed: true }), act('descartar', { fixed: true })], questions: [], ...o,
  };
};
const C = { now: NOW };

test('decidir o saber: preguntas, urgencia, la decisión y el botón principal mandan', () => {
  // Con una pregunta del IT Manager, siempre se decide (aunque sea informativo).
  assert.equal(A.needsDecision(notice({ severity: 'info', questions: [{ text: '¿Lo cierro?', answers: [] }] })), true);
  // Informativo sin pregunta: para que lo sepas, aunque traiga una decisión escrita.
  assert.equal(A.needsDecision(notice({ severity: 'info', decide: '¿Lo miras?' })), false);
  // Urgente: se decide.
  assert.equal(A.needsDecision(notice({ severity: 'urgent' })), true);
  // Normal con «decide»: se decide.
  assert.equal(A.needsDecision(notice({ decide: '¿Le das el toque?' })), true);
  // Normal sin «decide»: depende del primer botón. Dar el toque decide algo; abrir el original, no.
  assert.equal(A.needsDecision(notice({ actions: [act('toque', { primary: true }), act('descartar')] })), true);
  assert.equal(A.needsDecision(notice({ actions: [act('asignar', { primary: true })] })), true);
  assert.equal(A.needsDecision(notice()), false);
  assert.equal(A.needsDecision(notice({ actions: [act('atendido', { fixed: true, primary: true })] })), false);
  // Lo que piden los agentes siempre espera algo tuyo; una reunión solo cuando está al caer.
  for (const kind of ['question', 'approval', 'change', 'vm', 'access', 'reauth', 'proposal', 'review', 'blocked']) {
    assert.equal(A.needsDecision({ kind, severity: 'info' }), true, kind);
  }
  assert.equal(A.needsDecision({ kind: 'meeting', soon: false, severity: 'info' }), false);
  assert.equal(A.needsDecision({ kind: 'meeting', soon: true, severity: 'normal' }), true);
  assert.equal(A.needsDecision({ kind: 'learned', severity: 'info' }), false);
  assert.equal(A.needsDecision({ kind: 'reminder', severity: 'normal' }), true);
  assert.equal(A.needsDecision({ kind: 'reminder', severity: 'info' }), false);
});

test('temas: siempre el mismo para lo mismo (categoría, palabras, vigilancia y origen)', () => {
  const t = (o, ctx = C) => A.topicOf(notice({ severity: 'info', ...o }), ctx);
  assert.equal(t({ title: '4 licencias de Pure SkinCare caducan el 30/12', watch_name: 'Proyectos y tareas' }), 'renovaciones');
  assert.equal(t({ title: 'Renovación del contrato de soporte sin pedir' }), 'renovaciones');
  assert.equal(t({ title: 'Daniel tiene 36 tickets y Laura ninguno', watch_name: 'Tickets de mi equipo' }), 'carga');
  assert.equal(t({ title: 'Carga descompensada en el equipo' }), 'carga');
  assert.equal(t({ title: 'El Dashboard IA lleva 3 semanas parado al 20%', watch_name: 'Proyectos y tareas' }), 'proyectos');
  assert.equal(t({ title: 'Concep: tareas sin asignar', watch_name: 'Otra vigilancia', source: '' }), 'proyectos');
  assert.equal(t({ title: '11 tickets llevan más de un año sin movimiento', watch_name: 'Tickets de mi equipo' }), 'tickets');
  assert.equal(t({ title: 'Incidencia parada', watch_name: 'Mis tickets' }), 'tickets');
  assert.equal(t({ title: 'Boletín del proveedor', watch_name: 'Mi correo', source: 'outlook' }), 'correo');
  assert.equal(t({ title: 'Algo raro', watch_name: 'Lo que sea', source: '' }), 'otros');
  // La prueba guardada también cuenta: un correo es «Correo» aunque la vigilancia tenga otro nombre.
  const ctx = { now: NOW, watch: (id) => (id === 'ev1' ? { brief: { evidence: { kind: 'correo', from: 'Victor' } } } : null) };
  assert.equal(A.topicOf(notice({ id: 'ev1', severity: 'info', title: 'Te escribió Victor', watch_name: 'Lo que sea', source: '' }), ctx), 'correo');
  // Una categoría, si algún día la trae, manda sobre todo lo demás.
  assert.equal(t({ title: 'Proyecto atrasado', category: 'Renovaciones' }), 'renovaciones');
  // Lo que no es un aviso va a «Otros».
  assert.equal(A.topicOf({ kind: 'learned', title: 'He aprendido algo' }, C), 'otros');
  // Los nombres de los temas, en su orden.
  assert.deepEqual(plain(A.TOPICS.map((x) => x[1])), ['Proyectos que se quedan atrás', 'Tickets viejos', 'Renovaciones', 'Carga del equipo', 'Correo', 'Otros']);
});

test('urgencia: rojo si vence hoy o ya venció (o es urgente), ámbar si vence pronto, azul si no corre prisa', () => {
  const u = (o) => A.urgencyOf(notice(o), C);
  assert.equal(u({ due: '2026-12-08' }), 'alta'); // vencido
  assert.equal(u({ due: '2026-12-10' }), 'alta'); // hoy
  assert.equal(u({ severity: 'urgent' }), 'alta');
  assert.equal(u({ due: '2026-12-12' }), 'media'); // en 2 días
  assert.equal(u({ due: '2026-12-13' }), 'media'); // en 3 días
  assert.equal(u({ due: '2026-12-20' }), 'baja');
  assert.equal(u({}), 'media'); // pide atención, sin fecha
  assert.equal(u({ severity: 'info' }), 'baja');
  // El orden de «Decide tú»: lo rojo primero y, dentro, lo que vence antes.
  const list = [notice({ id: 'b', due: '2026-12-20' }), notice({ id: 'm', due: '2026-12-12' }), notice({ id: 'v', due: '2026-12-01' }), notice({ id: 'u', severity: 'urgent' })];
  assert.deepEqual(plain(A.sortDecide(list, C).map((x) => x.id)), ['v', 'u', 'm', 'b']);
});

test('filtros: origen (Gestión, Correo, Teams), persona y cliente, a la vez', () => {
  const items = [
    notice({ id: 'g1', source: 'gestion', client: 'Simba Pets', person: 'Daniel Díez', decide: '¿Lo cierras?' }),
    notice({ id: 'c1', source: 'outlook', watch_name: 'Mi correo', client: 'GNL Russell Bedford', person: 'Victor Dulani', decide: '¿Respondes?' }),
    notice({ id: 't1', source: 'teams', watch_name: 'Mis chats', client: 'Concep', person: 'Laura', decide: '¿Le contestas?' }),
    { key: 'question:q1', kind: 'question', id: 'q1', severity: 'normal', title: '¿Qué hago?', who: { id: 'a1', name: 'Admin M365' }, created_at: NOW },
  ];
  assert.equal(A.systemOf(items[0], C), 'gestion');
  assert.equal(A.systemOf(items[1], C), 'correo');
  assert.equal(A.systemOf(items[2], C), 'teams');
  assert.equal(A.systemOf(items[3], C), 'teamit');
  const ids = (f) => plain(A.build(items, { ...A.emptyFilters(), ...f }, C).decide.map((x) => x.id)).sort();
  assert.deepEqual(ids({}), ['c1', 'g1', 'q1', 't1']);
  assert.deepEqual(ids({ src: 'correo' }), ['c1']);
  assert.deepEqual(ids({ src: 'teams' }), ['t1']);
  assert.deepEqual(ids({ person: 'daniel diez' }), ['g1']);
  assert.deepEqual(ids({ client: 'concep' }), ['t1']);
  assert.deepEqual(ids({ src: 'gestion', client: 'concep' }), []);
  // Los orígenes con cuántos hay de cada uno, en su orden fijo.
  assert.deepEqual(plain(A.sources(items, C).map((s) => [s.key, s.count])), [['gestion', 1], ['correo', 1], ['teams', 1], ['calendario', 0], ['teamit', 1]]);
});

test('build: «Decide tú», temas con lo informativo y cuentas', () => {
  const items = [
    notice({ id: 'd1', decide: '¿Pides el cierre?', watch_name: 'Proyectos y tareas' }),
    notice({ id: 'i1', severity: 'info', title: 'El Dashboard IA lleva 3 semanas parado', watch_name: 'Proyectos y tareas', created_at: NOW - 7200e3 }),
    notice({ id: 'i2', severity: 'info', title: 'CODECOL tiene 13 tareas que vencen', watch_name: 'Proyectos y tareas' }),
    notice({ id: 'i3', severity: 'info', title: '4 licencias caducan el 30/12' }),
  ];
  const r = A.build(items, A.emptyFilters(), C);
  assert.deepEqual(plain(r.decide.map((x) => x.id)), ['d1']);
  assert.deepEqual(plain(r.topics.map((t) => [t.key, t.label, t.items.map((x) => x.id)])), [
    ['proyectos', 'Proyectos que se quedan atrás', ['i2', 'i1']],
    ['renovaciones', 'Renovaciones', ['i3']],
  ]);
  assert.deepEqual(plain(r.counts), { decide: 1, info: 3, team: 0, total: 4 });
  assert.deepEqual(plain(r.team), []);
});

test('equipo: lo que trae scope «team» nunca entra en «Decide tú» ni en los temas; va aparte, por persona', () => {
  const items = [
    notice({ id: 'mine', decide: '¿Lo miras?' }),
    notice({ id: 'tA1', scope: 'team', decide: '¿Lo miras?', person: 'Laura', owner: 'Laura' }),
    notice({ id: 'tA2', scope: 'team', severity: 'info', title: 'Tickets viejos de Laura', owner: 'Laura' }),
    notice({ id: 'tB1', scope: 'team', severity: 'urgent', owner: 'Sara Gil' }),
    notice({ id: 'info', severity: 'info', title: 'Proyecto parado', watch_name: 'Proyectos y tareas', scope: 'mine' }),
  ];
  const r = A.build(items, A.emptyFilters(), C);
  assert.deepEqual(plain(r.decide.map((x) => x.id)), ['mine']);
  assert.deepEqual(plain(r.topics.flatMap((t) => t.items.map((x) => x.id))), ['info']);
  assert.deepEqual(plain(r.team.map((g) => [g.label, g.items.map((x) => x.id)])), [['Laura', ['tA1', 'tA2']], ['Sara Gil', ['tB1']]]);
  assert.equal(r.counts.decide, 1);
  assert.equal(r.counts.info, 1);
  assert.equal(r.counts.team, 3);
  // Los filtros también valen para lo del equipo.
  assert.deepEqual(plain(A.build(items, { ...A.emptyFilters(), person: 'sara gil' }, C).team.map((g) => g.label)), ['Sara Gil']);
  // Sin scope (el servidor de antes), todo es tuyo.
  const old = A.build(items.map(({ scope, ...x }) => x), A.emptyFilters(), C);
  assert.equal(old.team.length, 0);
  assert.equal(old.counts.decide, 3);
});

test('historial: del origen a la última comprobación, con lo pospuesto y lo que decía antes', () => {
  const w = {
    created_at: day(9, 22), refreshed_at: day(10, 8), snooze_count: 2, reminded_at: day(10, 9), checked_at: NOW - 5 * 60e3, check_state: 'changed',
    check_changes: [{ field: 'Estado', from: 'NUEVO', to: 'EN CURSO' }], watch_name: 'Mis tickets', status: 'new',
    brief: { evidence: { kind: 'incidencia', ref: '18612', at: '2026-12-08', from: 'Jose' }, since: '2026-12-08', before: { title: 'Dermalogica sin acceso' } },
  };
  const h = A.historyOf(notice({ id: 'h1', watch_name: 'Mis tickets', check: null }), w, C);
  assert.deepEqual(plain(h.map((x) => [x.when, x.text])), [
    ['8/12', 'Se abrió la incidencia #18612 (Jose)'],
    ['Ayer 22:00', 'La vigilancia «Mis tickets» lo detectó'],
    ['Hoy 08:00', 'Se puso al día. Antes decía: «Dermalogica sin acceso»'],
    ['Hoy 09:00', 'Volvió después de posponerlo (2 veces)'],
    ['Hoy 09:55', 'Comprobado: cambió Estado NUEVO → EN CURSO'],
  ]);
  // Lo que no es un aviso: cuándo llegó.
  assert.deepEqual(plain(A.historyOf({ kind: 'question', created_at: day(10, 8) }, null, C).map((x) => x.text)), ['Llegó a tu bandeja']);
  // Uno que se resolvió solo lo dice al final.
  const solved = A.historyOf(notice({ id: 'h2' }), { created_at: day(9), status: 'resolved', resolved_at: day(10, 9), resolved_reason: 'Se ha resuelto solo', check_note: 'la incidencia está cerrada', brief: {} }, C);
  assert.equal(solved.at(-1).text, 'Se ha resuelto solo: la incidencia está cerrada');
});

test('acciones: la recomendada, la de «hecho», la de descartar y cuáles abren su flujo en vez de hacerse solas', () => {
  const list = [act('descartar'), act('toque', { confirm: true }), act('abrir'), act('atendido', { fixed: true })];
  assert.equal(A.primaryAction(list).type, 'toque');
  assert.equal(A.primaryAction([act('abrir'), act('asignar', { primary: true })]).type, 'asignar');
  assert.equal(A.primaryAction([act('descartar')]), null);
  assert.equal(A.attendAction({ kind: 'notice' }, list).type, 'atendido');
  assert.equal(A.attendAction({ kind: 'meeting' }, [{ id: 'dismiss', label: 'Listo' }]).label, 'Listo');
  assert.equal(A.attendAction({ kind: 'reminder' }, [{ id: 'complete' }]).id, 'complete');
  assert.equal(A.attendAction({ kind: 'question' }, [{ id: 'answer', reply: true }]), null);
  assert.equal(A.dismissAction(list).type, 'descartar');
  assert.equal(A.dismissAction([{ id: 'dismiss' }]).id, 'dismiss');
  // Dar el toque (confirmación), responder, pedir otra cosa, elegir y asignar nunca se hacen sin su paso.
  assert.equal(A.needsFlow(act('toque', { confirm: true })), true);
  assert.equal(A.needsFlow({ id: 'answer', reply: true }), true);
  assert.equal(A.needsFlow({ id: 'redirect', redirect: true }), true);
  assert.equal(A.needsFlow({ id: 'grant', choices: [{ label: '1 hora' }] }), true);
  assert.equal(A.needsFlow(act('asignar')), true);
  assert.equal(A.needsFlow(act('atendido')), false);
  assert.equal(A.needsFlow({ id: 'approve' }), false);
});
