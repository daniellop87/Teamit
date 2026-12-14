// Consultas entre agentes con guardas (src/messaging.js) y estado real de las tareas (src/rollup.js, runner.js, queue.js).
// Reproduce lo que pasó en el encargo de Agora: sysadmin y soporte-n2 preguntándose lo mismo en bucle, y las tareas raíz
// aprobadas solas que se quedaron en «Por hacer» para siempre. Runtime falso: nunca se llama a un modelo ni a un conector.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { runTicket } from '../src/runner.js';
import { createWorker } from '../src/queue.js';
import { CONSULT_MAX_DEPTH, CONSULT_MAX_PER_ROOT, similarQuestion } from '../src/messaging.js';
import { repairStuckWork, rollupParents } from '../src/rollup.js';
import { createWork, workDetail } from '../src/work.js';

process.env.TEAMIT_REQUIRE_AUDIT = '0';

const ask = (to, body) => `Trabajo hecho.\n\n\`\`\`mensaje\n${JSON.stringify([{ to, body, kind: 'consulta', wait: true }])}\n\`\`\``;
const FSMO = 'Necesito que alguien ejecute netdom query fsmo en SRVDCAG01 y me pase la salida para confirmar los roles FSMO de W2012R2AGORADC';

let db, work, script, calls;
const runtime = async (prompt, agent) => {
  calls.push({ agent: agent.id, prompt });
  return script(prompt, agent);
};

function ticket({ title, assignee, parent = null, status = 'todo', withWork = !parent }) {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(`INSERT INTO tickets (id, title, description, status, priority, assignee_id, parent_id, project_id, created_at, updated_at, work_id)
    VALUES (?, ?, '', ?, 'medium', ?, ?, 'general', ?, ?, ?)`).run(id, title, status, assignee, parent, now, now, withWork ? work.id : null);
  return id;
}
const get = (id) => db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
const consultas = () => db.prepare("SELECT * FROM messages WHERE kind = 'consulta' ORDER BY created_at").all();
const childOf = (id) => db.prepare('SELECT * FROM tickets WHERE parent_id = ? ORDER BY created_at').all(id);
const notes = (kind) => db.prepare('SELECT * FROM work_notes WHERE work_id = ? AND kind = ? ORDER BY created_at').all(work.id, kind);
const avisosTo = (agent) => db.prepare("SELECT * FROM messages WHERE kind = 'aviso' AND to_agent = ?").all(agent);
const comments = (id) => db.prepare('SELECT * FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at').all(id).map((c) => c.body);

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  work = createWork(db, { projectId: 'general', name: 'Agora · Estudio', client: 'Agora', createdBy: 'admin' });
  calls = [];
  script = async () => 'Respuesta.';
});

test('preguntas parecidas: la misma pregunta con otras palabras cuenta como la misma; temas distintos no', () => {
  assert.ok(similarQuestion(
    'AGORA (ticket Entra ID): necesito que confirmes desde el tenant real (Entra admin center) el modo de sincronización Entra Connect y las políticas de acceso condicional/MFA existentes',
    'AGORA: confirma en Entra admin center el modo de Entra Connect Sync real y lista las políticas de acceso condicional/MFA activas.',
  ));
  assert.ok(similarQuestion(FSMO, "Necesito que ejecutes 'netdom query fsmo' en SRVDCAG01 (AGORA) y me pases la salida completa para confirmar si W2012R2AGORADC tiene algún rol FSMO"));
  assert.ok(!similarQuestion('Que rango de IPs usa la VLAN de servidores', 'Hay licencias Entra ID P1 para los usuarios de la oficina'));
});

test('bucle A↔B: la consulta de vuelta a quien ya está en la cadena no se envía; la respuesta vuelve a quien preguntó', async () => {
  const root = ticket({ title: 'Recopilar inventario AD actual de AGORA', assignee: 'sysadmin' });
  script = async (_p, agent) => (agent.id === 'sysadmin' ? ask('soporte-n2', FSMO) : ask('sysadmin', FSMO.replace('Necesito que alguien ejecute', 'Ejecuta tú')));
  await runTicket(db, runtime, root);
  assert.equal(get(root).status, 'in_progress', 'espera a soporte-n2');
  const [c1] = childOf(root);
  assert.equal(c1.assignee_id, 'soporte-n2');
  assert.match(c1.description, /no lo sé/, 'el consultado sabe que puede devolver «no lo sé / no es mío»');

  const r = await runTicket(db, runtime, c1.id);
  assert.equal(childOf(c1.id).length, 0, 'soporte-n2 no abre otra consulta a sysadmin');
  assert.equal(r.messages[0].kind, 'consulta_frenada');
  assert.equal(r.messages[0].guard, 'cadena');
  assert.match(calls.at(-1).prompt, /cadena de consultas en la que ya están: sysadmin/, 'el prompt avisa de a quién no preguntar');
  assert.equal(get(c1.id).status, 'done');
  assert.equal(get(root).status, 'todo', 'la respuesta de soporte-n2 vuelve a sysadmin, que continúa');
  assert.match(comments(c1.id).join('\n'), /No he enviado la consulta a Sysadmin: Sysadmin ya está en esta cadena/);
  // escalado una vez al IT Manager (aviso, no a la Bandeja) y nota en la actividad del proyecto
  assert.equal(avisosTo('it-manager').length, 1);
  assert.match(avisosTo('it-manager')[0].body, /Recopilar inventario AD/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind = 'pregunta'").get().n, 0, 'nada para la persona');
  assert.equal(notes('coordinacion').length, 1);
  const feed = workDetail(db, work.id).feed;
  assert.ok(feed.some((x) => x.kind === 'coordinacion' && /Consulta frenada/.test(x.text)), 'se ve en Proyecto › Actividad');
});

test('escalado al coordinador solo una vez por tarea raíz, aunque la guarda salte varias veces', async () => {
  const root = ticket({ title: 'Evaluar estado Entra ID AGORA', assignee: 'm365' });
  script = async (_p, agent) => (agent.id === 'm365'
    ? ask('seguridad', 'Confirma el modo de Entra Connect y las políticas de acceso condicional del tenant')
    : `No lo sé.\n\n\`\`\`mensaje\n${JSON.stringify([
      { to: 'm365', body: 'Confirma tú el modo de Entra Connect Sync real', kind: 'consulta' },
      { to: 'm365', body: 'Y las políticas de acceso condicional y MFA activas', kind: 'consulta' },
    ])}\n\`\`\``);
  await runTicket(db, runtime, root);
  const [c1] = childOf(root);
  await runTicket(db, runtime, c1.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'consulta_guard'").get().n, 2);
  assert.equal(avisosTo('it-manager').length, 1, 'un solo aviso al IT Manager');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'consulta_escalated'").get().n, 1);
});

test('profundidad: no se abre una consulta desde una tarea a 3 niveles de la raíz', async () => {
  const root = ticket({ title: 'Raíz', assignee: 'it-manager' });
  let parent = root;
  const team = ['sysadmin', 'redes', 'm365'];
  for (let i = 0; i < CONSULT_MAX_DEPTH; i++) parent = ticket({ title: `Nivel ${i + 1}`, assignee: team[i], parent });
  script = async () => ask('seguridad', 'Revisa las reglas del firewall perimetral de la sede');
  const r = await runTicket(db, runtime, parent);
  assert.equal(r.messages[0].guard, 'profundidad');
  assert.equal(childOf(parent).length, 0);
  // un nivel menos sí puede
  const ok = await runTicket(db, runtime, get(parent).parent_id);
  assert.equal(ok.messages[0].kind, 'consulta');
});

test('cupo: como mucho 5 consultas nuevas en todo el árbol de una tarea raíz', async () => {
  const root = ticket({ title: 'Estudio grande', assignee: 'it-manager' });
  const topics = ['vlan servidores sede', 'licencias entra premium', 'copias exchange online', 'firewall perimetral reglas', 'impresoras planta baja', 'telefonia teams directo'];
  const team = ['redes', 'm365', 'backups-monitor', 'seguridad', 'soporte-n2', 'docs'];
  for (let i = 0; i < 6; i++) {
    const t = ticket({ title: `Trabajo ${i}`, assignee: 'sysadmin', parent: root });
    script = async () => ask(team[i], `Dime algo sobre ${topics[i]}`);
    const r = await runTicket(db, runtime, t);
    if (i < CONSULT_MAX_PER_ROOT) assert.equal(r.messages[0].kind, 'consulta', `consulta ${i + 1}`);
    else assert.equal(r.messages[0].guard, 'cupo');
  }
  assert.equal(consultas().length, CONSULT_MAX_PER_ROOT);
});

test('repetida: la misma pareja con una pregunta parecida reutiliza la respuesta (o espera la consulta abierta)', async () => {
  const a = ticket({ title: 'Análisis riesgos identidad AGORA', assignee: 'seguridad' });
  const b = ticket({ title: 'Estado W2012R2AGORADC', assignee: 'seguridad' });
  const c = ticket({ title: 'Plan de baja del DC', assignee: 'seguridad' });
  script = async (_p, agent) => (agent.id === 'seguridad' ? ask('sysadmin', FSMO) : 'FSMO: todos los roles en SRVDCAG01.');
  await runTicket(db, runtime, a);
  const [c1] = childOf(a);
  // mientras sigue abierta: b se suma a la misma consulta (no se abre otra) y espera
  await runTicket(db, runtime, b);
  assert.equal(childOf(b).length, 0);
  assert.equal(get(b).status, 'in_progress');
  await runTicket(db, runtime, c1.id);
  assert.equal(get(a).status, 'todo');
  assert.equal(get(b).status, 'todo', 'la respuesta llega a los dos');
  assert.match(comments(b).join('\n'), /todos los roles en SRVDCAG01/);
  // ya respondida: c reutiliza la respuesta sin abrir ticket ni esperar
  const r = await runTicket(db, runtime, c);
  assert.equal(r.messages[0].reused != null, true);
  assert.equal(childOf(c).length, 0);
  assert.equal(get(c).status, 'review');
  assert.match(comments(c).join('\n'), /Ya se había preguntado algo muy parecido a Sysadmin/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE title LIKE 'Consulta de %'").get().n, 1, 'una sola consulta real');
  assert.equal(avisosTo('it-manager').length, 0, 'reutilizar no es un problema: no se escala');
});

test('aprobada sola: la tarea se encola y se ejecuta (plan → aprobación → acción → revisión)', async () => {
  db.prepare("UPDATE projects SET allow_actions = 1, autonomy = 'autonomo' WHERE id = 'general'").run();
  const t = ticket({ title: 'Recopilar inventario AD', assignee: 'sysadmin' });
  script = async (prompt) => (/MODO ACCION/.test(prompt) ? 'Hecho lo aprobado.' : 'Inventario listo. PLAN DE ACCIONES: 1. nada que cambiar.');
  const worker = createWorker(db, runtime, { concurrency: 1 });
  worker.enqueue(t, 'test');
  for (let i = 0; i < 200 && get(t).status !== 'review'; i++) await new Promise((r) => setTimeout(r, 10));
  await worker.shutdown(100);
  assert.equal(get(t).status, 'review');
  const runs = db.prepare('SELECT mode, status FROM runs WHERE ticket_id = ? ORDER BY started_at').all(t);
  assert.deepEqual(runs.map((r) => r.mode), ['plan', 'act']);
  assert.equal(db.prepare("SELECT status FROM approvals WHERE ticket_id = ?").get(t).status, 'consumed');
});

test('sin aislamiento: no se pide un plan para una fase «acción» que aquí no puede correr; queda en revisión, sin reintentos', async () => {
  db.prepare("UPDATE projects SET allow_actions = 1, autonomy = 'autonomo' WHERE id = 'general'").run();
  const t = ticket({ title: 'Recopilar inventario AD', assignee: 'sysadmin' });
  script = async () => 'Inventario listo. PLAN DE ACCIONES: 1. nada.';
  const strict = Object.assign(async (...a) => runtime(...a), { preflight: async ({ permissionMode }) => { if (permissionMode !== 'plan') throw new Error('Las acciones aprobadas solo se ejecutan aisladas'); } });
  const r = await runTicket(db, strict, t);
  assert.equal(r.auto_approved, false, 'la cola no la relanza');
  assert.equal(r.approval_requested, null, 'no hay fase «acción» que aprobar');
  assert.equal(get(t).status, 'review');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM approvals WHERE ticket_id = ?').get(t).n, 0);
  assert.doesNotMatch(comments(t).join('\n'), /no puede ejecutar acciones sin aislamiento/);
  // Si de verdad necesita la consola de una máquina, se explica UNA vez con alternativas (aunque se relance).
  script = async () => 'Hay que reiniciar el servicio.\n\n```shell_local\n[{"motivo":"reiniciar el servicio","ordenes":"Restart-Service spooler"}]\n```';
  db.prepare("UPDATE tickets SET status = 'todo' WHERE id = ?").run(t);
  const r2 = await runTicket(db, strict, t);
  assert.equal(r2.shell_needed, true);
  db.prepare("UPDATE tickets SET status = 'todo' WHERE id = ?").run(t);
  await runTicket(db, strict, t);
  assert.equal(get(t).status, 'review');
  assert.equal(comments(t).filter((c) => /laboratorio/.test(c)).length, 1, 'una sola explicación, con alternativas');
  assert.ok(!comments(t).some((c) => /```shell_local/.test(c)), 'el bloque no se enseña tal cual');
});

test('esperando consultas no se aprueba un plan a medias; al llegar la respuesta, la cola relanza a quien preguntó', async () => {
  db.prepare("UPDATE projects SET allow_actions = 1, autonomy = 'autonomo' WHERE id = 'general'").run();
  const t = ticket({ title: 'Evaluar Entra ID', assignee: 'm365' });
  let asked = false;
  script = async (prompt, agent) => {
    if (agent.id === 'seguridad') return 'No hay acceso condicional configurado.';
    if (/MODO ACCION/.test(prompt)) return 'Hecho.';
    if (!asked) { asked = true; return ask('seguridad', 'Que políticas de acceso condicional hay en el tenant'); }
    return 'Evaluación terminada con la respuesta de seguridad. PLAN DE ACCIONES: 1. nada.';
  };
  const worker = createWorker(db, runtime, { concurrency: 2 });
  worker.enqueue(t, 'test');
  // la consulta la arranca el latido (aquí, a mano en cuanto existe); a quien preguntó lo relanza la cola sola
  for (let i = 0; i < 300 && !childOf(t).length; i++) await new Promise((r) => setTimeout(r, 10));
  worker.enqueue(childOf(t)[0].id, 'latido');
  for (let i = 0; i < 300 && get(t).status !== 'review'; i++) await new Promise((r) => setTimeout(r, 10));
  await worker.shutdown(100);
  assert.equal(get(t).status, 'review');
  const runs = db.prepare('SELECT mode FROM runs WHERE ticket_id = ? ORDER BY started_at').all(t).map((r) => r.mode);
  assert.deepEqual(runs, ['plan', 'plan', 'act'], 'el primer plan esperaba; el segundo, con la respuesta, se aprueba y se ejecuta');
  assert.match(calls.find((c) => c.agent === 'm365' && /No hay acceso condicional/.test(c.prompt))?.prompt ?? '', /No hay acceso condicional/);
});

test('padre e hijas: en marcha mientras las delegadas trabajan, en revisión cuando terminan', async () => {
  const root = ticket({ title: 'Diseño migración', assignee: 'it-manager' });
  script = async (_p, agent) => (agent.id === 'it-manager'
    ? `Reparto.\n\n\`\`\`delegar\n${JSON.stringify([{ assignee_id: 'sysadmin', title: 'Inventario de equipos', description: 'x' }, { assignee_id: 'm365', title: 'Licencias', description: 'y' }])}\n\`\`\``
    : 'Hecho.');
  await runTicket(db, runtime, root);
  assert.equal(get(root).status, 'in_progress', 'sus hijas siguen abiertas');
  const [k1, k2] = childOf(root);
  await runTicket(db, runtime, k1.id);
  assert.equal(get(root).status, 'in_progress');
  await runTicket(db, runtime, k2.id);
  assert.equal(get(k2.id).status, 'review');
  assert.equal(get(root).status, 'review', 'todas las hijas tienen resultado: el padre pasa a revisión');
  assert.deepEqual(rollupParents(db, k2.id), [], 'volver a calcular no cambia nada');
});

test('reparación de tareas atascadas: pone al día lo hecho, no relanza trabajo terminado y es idempotente', async () => {
  // Como en Agora: tareas aprobadas solas que fallaban antes de empezar (sin aislamiento) y seguían en «Por hacer».
  db.prepare("UPDATE projects SET allow_actions = 1, autonomy = 'autonomo' WHERE id = 'general'").run();
  const now = Date.now();
  const run = (ticketId, agent, at, status = 'succeeded') => db.prepare(`INSERT INTO runs (id, ticket_id, agent_id, status, output, started_at, finished_at, mode)
    VALUES (?, ?, ?, ?, 'Resultado del estudio.', ?, ?, 'plan')`).run(randomUUID(), ticketId, agent, status, at - 1000, at);
  const approve = (ticketId) => db.prepare(`INSERT INTO approvals (id, ticket_id, project_id, agent_id, plan_run_id, plan_text, plan_hash, ticket_hash, status, decided_by, created_at, expires_at)
    VALUES (?, ?, 'general', 'sysadmin', ?, 'plan', 'h', 'h', 'approved', 'autonomia:autonomo', ?, ?)`).run(randomUUID(), ticketId, randomUUID(), now, now + 3_600_000);
  const failJob = (ticketId) => db.prepare("INSERT INTO jobs (id, ticket_id, status, priority, enqueued_by, enqueued_at, finished_at, error) VALUES (?, ?, 'failed', 1, 'system', ?, ?, 'Las acciones aprobadas solo se ejecutan aisladas')").run(randomUUID(), ticketId, now, now);

  const inventario = ticket({ title: 'Recopilar inventario AD', assignee: 'sysadmin' });
  run(inventario, 'sysadmin', now - 60_000); approve(inventario); failJob(inventario);
  // con respuestas de consultas que no llegó a leer y plan aprobado: tampoco se relanza aquí (no se puede actuar)
  const entra = ticket({ title: 'Evaluar Entra ID', assignee: 'm365' });
  run(entra, 'm365', now - 60_000); approve(entra);
  const consulta = ticket({ title: 'Consulta de m365: modo Entra Connect', assignee: 'seguridad', parent: entra, status: 'done' });
  db.prepare(`INSERT INTO messages (id, ticket_id, consulta_ticket_id, from_agent, to_agent, kind, body, answer, wait, status, created_at, answered_at)
    VALUES (?, ?, ?, 'm365', 'seguridad', 'consulta', 'modo', 'no lo sé', 1, 'answered', ?, ?)`).run(randomUUID(), entra, consulta, now - 50_000, now - 30_000);
  // padre con una hija delegada atascada: primero la hija, luego el padre
  const diseno = ticket({ title: 'Diseño', assignee: 'it-manager' });
  run(diseno, 'it-manager', now - 60_000); approve(diseno);
  const hija = ticket({ title: 'Intune', assignee: 'm365', parent: diseno });
  run(hija, 'm365', now - 40_000); approve(hija);
  // nunca se ejecutó: se relanza
  const nueva = ticket({ title: 'Documentar', assignee: 'docs' });
  // ya terminada por una persona: no se toca
  const cerrada = ticket({ title: 'Cerrada', assignee: 'sysadmin', status: 'done' });
  run(cerrada, 'sysadmin', now - 60_000);

  const r = repairStuckWork(db, { canAct: false, now });
  const to = Object.fromEntries(r.settled.map((x) => [x.id, x.to]));
  assert.equal(to[inventario], 'review');
  assert.equal(to[entra], 'review');
  assert.equal(to[hija], 'review');
  assert.equal(to[diseno], 'review', 'el padre, con su hija ya al día');
  assert.deepEqual(r.requeue, [nueva], 'solo se relanza lo que nunca se hizo');
  assert.equal(get(cerrada).status, 'done');
  assert.match(comments(inventario).join('\n'), /no puede ejecutar acciones sin aislamiento/);
  const before = db.prepare('SELECT id, status, updated_at FROM tickets ORDER BY id').all();
  const runsBefore = db.prepare('SELECT COUNT(*) AS n FROM runs').get().n;
  // idempotente: con la marca no hace nada; forzándolo, lo ya arreglado no cambia
  assert.equal(repairStuckWork(db, { canAct: false }).skipped, true);
  const again = repairStuckWork(db, { canAct: false, force: true });
  assert.deepEqual(again.settled, []);
  assert.deepEqual(again.requeue, [nueva]);
  assert.deepEqual(db.prepare('SELECT id, status, updated_at FROM tickets ORDER BY id').all(), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, runsBefore, 'no ejecuta nada');
});
