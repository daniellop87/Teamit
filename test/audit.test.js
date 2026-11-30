import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { claudeRuntime } from '../src/runner.js';
import { AUDIT_AREAS, AUDIT_TEAM, ensureAuditTeam } from '../src/audit.js';
import { createApp } from '../src/server.js';

// Aqui la auditoria obligatoria esta ACTIVA (comportamiento por defecto).
delete process.env.TEAMIT_REQUIRE_AUDIT;

let db, server, base;
let script = async () => 'ok';
const calls = [];

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  ensureAuditTeam(db);
  server = createApp({
    insecureNoAuth: true,
    db,
    runtime: async (prompt, agent, ctx) => {
      calls.push({ prompt, agent, ctx });
      return script(prompt, agent, ctx);
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
const mk = async (title, assignee, extra = {}) => (await call('POST', '/api/tickets', { title, assignee_id: assignee, ...extra })).data;
const run = (id) => call('POST', `/api/tickets/${id}/run`);
const project = async (name, extra = {}) => (await call('POST', '/api/projects', { name, ...extra })).data;
const block = (name, items) => '\nResumen del area.\n```' + name + '\n' + JSON.stringify(items) + '\n```';
const lastCall = () => calls.at(-1);
const detail = async (id) => (await call('GET', `/api/tickets/${id}`)).data;
const startAudit = async (p) => (await call('POST', `/api/projects/${p.id}/audit/start`)).data;

// ---------------------------------------------------------------- equipo de auditoria

test('equipo de auditoria: coordinador + un auditor por area, idempotente y sin romper el organigrama', () => {
  assert.equal(ensureAuditTeam(db), 0, 'ya creado');
  const team = db.prepare("SELECT * FROM agents WHERE department = 'auditoria'").all();
  assert.equal(team.length, AUDIT_TEAM.length);
  assert.equal(team.length, 1 + AUDIT_AREAS.length);
  assert.equal(db.prepare("SELECT manager_id FROM agents WHERE id = 'aud-lead'").get().manager_id, 'it-manager');
  for (const a of AUDIT_AREAS) assert.equal(db.prepare('SELECT manager_id FROM agents WHERE id = ?').get(a.agent).manager_id, 'aud-lead');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agents WHERE manager_id IS NULL').get().n, 1);
  for (const a of team) {
    assert.match(a.system_prompt, /supervisi[oó]n humana/, 'hereda el preambulo de seguridad');
    assert.match(a.system_prompt, /solo lectura/);
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM agent_skills WHERE agent_id = ?').get(a.id).n >= 2);
  }
});

// ---------------------------------------------------------------- puerta de entrada

test('un proyecto nuevo nace pendiente de auditoria y no ejecuta tickets normales; el proyecto anterior queda eximido', async () => {
  const general = (await call('GET', '/api/projects/general')).data;
  assert.equal(general.audit_status, 'waived');
  assert.match(general.audit_waived_reason, /anterior/);
  const p = await project('Cliente A', { origin_type: 'existing', origin_notes: 'Oficina con 2 servidores' });
  assert.equal(p.audit_status, 'pending');
  assert.equal(p.audit_required, true);
  const t = await mk('Instalar impresora', 'sysadmin', { project_id: p.id });
  assert.equal(t.status, 'todo', 'se puede crear el ticket');
  const before = calls.length;
  const r = await run(t.id);
  assert.equal(r.status, 409);
  assert.match(r.data.error, /aun no tiene auditor[ií]a inicial/);
  assert.equal(calls.length, before, 'no se llamo al modelo');
  assert.equal((await detail(t.id)).status, 'todo');
  // los tickets del proyecto anterior siguen funcionando
  assert.equal((await run((await mk('Normal', 'docs', { priority: 'low' })).id)).status, 200);
});

test('validacion del origen del proyecto', async () => {
  assert.equal((await call('POST', '/api/projects', { name: 'x', origin_type: 'raro' })).status, 400);
  const p = await project('Origen nuevo', { origin_type: 'new' });
  assert.equal(p.origin_type, 'new');
  const up = await call('PATCH', `/api/projects/${p.id}`, { origin_notes: 'Hay que montar todo' });
  assert.equal(up.data.origin_notes, 'Hay que montar todo');
  // el estado de auditoria no se puede cambiar editando el proyecto
  const sneaky = await call('PATCH', `/api/projects/${p.id}`, { audit_status: 'completed' });
  assert.equal(sneaky.status, 400);
  assert.equal((await call('GET', `/api/projects/${p.id}`)).data.audit_status, 'pending');
});

test('exencion: exige motivo, queda registrada y desbloquea el trabajo', async () => {
  const p = await project('Proyecto urgente');
  const t = await mk('Trabajo', 'sysadmin', { project_id: p.id });
  assert.equal((await call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'corto' })).status, 400);
  assert.equal((await call('POST', `/api/projects/${p.id}/audit/waive`, {})).status, 400);
  const w = await call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Entorno de pruebas sin datos reales' });
  assert.equal(w.status, 200);
  assert.equal(w.data.audit_status, 'waived');
  assert.equal(w.data.audit_waived_reason, 'Entorno de pruebas sin datos reales');
  assert.equal((await run(t.id)).status, 200);
  const ev = (await call('GET', '/api/events?type=audit_waived')).data;
  assert.ok(ev.some((e) => e.entity_id === p.id && e.detail.reason.includes('pruebas')));
});

// ---------------------------------------------------------------- inicio de la auditoria

test('iniciar la auditoria crea el ticket del coordinador y un ticket por area para su auditor', async () => {
  const p = await project('Auditable', { origin_notes: 'Dominio corp.example.com, 3 servidores, M365 Business' });
  const normal = await mk('Cambiar contrasena', 'sysadmin', { project_id: p.id });
  const r = await call('POST', `/api/projects/${p.id}/audit/start`);
  assert.equal(r.status, 201);
  assert.equal(r.data.version, 1);
  assert.equal(r.data.tickets.length, AUDIT_AREAS.length);
  const lead = await detail(r.data.lead_ticket_id);
  assert.equal(lead.kind, 'audit_lead');
  assert.equal(lead.assignee_id, 'aud-lead');
  assert.equal(lead.status, 'in_progress', 'espera a los auditores');
  assert.equal(lead.subtickets.length, AUDIT_AREAS.length);
  assert.match(lead.comments[0].body, /Esperando/);
  for (const a of AUDIT_AREAS) {
    const t = lead.subtickets.find((s) => s.assignee_id === a.agent);
    assert.ok(t, `falta el area ${a.id}`);
    const full = await detail(t.id);
    assert.equal(full.kind, 'audit_area');
    assert.equal(full.audit_area, a.id);
    assert.equal(full.parent_id, lead.id);
    assert.equal(full.status, 'todo');
    assert.match(full.description, /Notas del origen/);
    assert.match(full.description, /corp\.example\.com/);
    assert.match(full.description, /Solo lectura/);
    assert.match(full.description, /evidencia/i);
    assert.match(full.description, /EXISTE un entorno/);
    for (const item of a.checklist) assert.match(full.description, new RegExp(item.slice(0, 20).replace(/[()/]/g, '.')));
  }
  assert.equal((await call('GET', `/api/projects/${p.id}`)).data.audit_status, 'in_progress');
  assert.equal((await call('POST', `/api/projects/${p.id}/audit/start`)).status, 409, 'una sola auditoria a la vez');
  // mientras dura la auditoria, el trabajo normal sigue bloqueado
  const blocked = await run(normal.id);
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /en curso/);
  assert.equal((await call('GET', '/api/audit/areas')).data.length, AUDIT_AREAS.length);
});

test('un proyecto que parte de cero audita el origen (requisitos, alcance, dependencias)', async () => {
  const p = await project('Desde cero', { origin_type: 'new' });
  const r = await startAudit(p);
  const t = await detail(r.tickets[0].id);
  assert.match(t.description, /PARTE DE CERO/);
  assert.match(t.description, /requisitos/);
  assert.match(t.description, /No hay notas del origen/);
});

// ---------------------------------------------------------------- trabajo de los auditores

test('los auditores trabajan siempre en solo lectura, con modelo mas exigente, y sus hallazgos se registran', async () => {
  const p = await project('Con hallazgos', { origin_notes: 'x' });
  const r = await startAudit(p);
  const seg = r.tickets.find((t) => t.area === 'seguridad');
  const items = [
    { kind: 'finding', title: 'RDP expuesto a Internet', severity: 'critical', evidence: 'nmap -p 3389 muestra el puerto abierto en la IP publica', recommendation: 'Cerrar el puerto y usar VPN con MFA' },
    { kind: 'finding', title: 'Sin EDR en servidores', severity: 'rara', evidence: 'No hay agente instalado (lista de servicios)', recommendation: 'Desplegar EDR' },
    { kind: 'finding', title: 'Contrasenas sin caducidad', severity: 'high', recommendation: 'Revisar politica' }, // sin evidencia -> laguna
    { kind: 'gap', title: 'No se pudo revisar el SIEM', severity: 'critical' },
    { title: '   ' },
  ];
  script = async () => 'Revision completada.' + block('hallazgo', items) + block('inventario', [
    { category: 'Servidor', name: 'SRV-DC01', details: 'Windows Server 2016' },
    { category: 'dominio', name: 'corp.example.com', details: 'registrado en X' },
    { category: 'servidor', name: 'SRV-DC01', details: 'Windows Server 2016 (fin de soporte 2027)' }, // misma entidad: se actualiza
  ]);
  const res = await run(seg.id);
  assert.equal(res.status, 200);
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  assert.match(res.data.route.reason, /auditor[ií]a/);
  assert.equal(res.data.findings.length, 4);
  const all = (await call('GET', `/api/findings?project_id=${p.id}`)).data;
  assert.equal(all.length, 4);
  assert.equal(all[0].severity, 'critical', 'ordenados por gravedad');
  const rdp = all.find((f) => f.title.includes('RDP'));
  assert.equal(rdp.kind, 'finding');
  assert.equal(rdp.area, 'seguridad');
  assert.equal(rdp.author, 'aud-seg');
  assert.equal(rdp.status, 'open');
  assert.equal(all.find((f) => f.title.includes('EDR')).severity, 'medium', 'gravedad invalida -> media');
  const noEv = all.find((f) => f.title.includes('caducidad'));
  assert.equal(noEv.kind, 'gap', 'sin evidencia no es un hallazgo: es una laguna');
  assert.equal(noEv.severity, 'info');
  assert.equal(all.find((f) => f.title.includes('SIEM')).kind, 'gap');
  const inv = (await call('GET', `/api/inventory?project_id=${p.id}`)).data;
  assert.equal(inv.length, 2);
  assert.equal(inv.find((i) => i.name === 'SRV-DC01').details, 'Windows Server 2016 (fin de soporte 2027)');
  assert.equal(inv.find((i) => i.name === 'SRV-DC01').category, 'servidor');
  assert.equal((await call('GET', `/api/inventory?project_id=${p.id}&category=dominio`)).data.length, 1);
  // el comentario no lleva los bloques y avisa de lo registrado
  const t = await detail(seg.id);
  assert.ok(t.comments.some((c) => /Auditor[ií]a: 4 hallazgos/.test(c.body)));
  assert.ok(!t.comments.some((c) => c.body.includes('```')));
  assert.equal(t.status, 'review');
  // repetir no duplica
  await call('PATCH', `/api/tickets/${seg.id}`, { status: 'todo' });
  const again = await run(seg.id);
  assert.equal(again.data.findings.length, 0, 'sin duplicados');
  // filtros
  assert.equal((await call('GET', `/api/findings?project_id=${p.id}&kind=gap`)).data.length, 2);
  assert.equal((await call('GET', `/api/findings?project_id=${p.id}&severity=critical`)).data.length, 1);
});

test('solo los tickets de auditoria generan hallazgos: en el trabajo normal los bloques se ignoran', async () => {
  script = async () => 'ok' + block('hallazgo', [{ title: 'Algo', evidence: 'x', severity: 'high' }]);
  const r = await run((await mk('Trabajo normal', 'docs', { priority: 'low' })).id);
  assert.equal(r.data.findings.length, 0);
});

test('el modo de permisos de un auditor se fuerza a "plan" aunque el global sea mas permisivo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fakeclaude-'));
  const bin = join(dir, 'fake.mjs');
  writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({result:JSON.stringify(process.argv.slice(2))}));\n');
  chmodSync(bin, 0o755);
  process.env.TEAMIT_CLAUDE_BIN = bin;
  process.env.TEAMIT_PERMISSION_MODE = 'acceptEdits';
  try {
    const flag = async (ctx) => { const a = JSON.parse((await claudeRuntime('p', { system_prompt: 's' }, ctx)).text); return a[a.indexOf('--permission-mode') + 1]; };
    assert.equal(await flag({ permissionMode: 'plan' }), 'plan');
    assert.equal(await flag({}), 'acceptEdits'); // el trabajo normal respeta el ajuste global
  } finally {
    delete process.env.TEAMIT_CLAUDE_BIN;
    delete process.env.TEAMIT_PERMISSION_MODE;
  }
});

test('las consultas y subagentes de una auditoria tambien trabajan mientras el proyecto esta en auditoria', async () => {
  const p = await project('Auditoria con ayuda');
  const r = await startAudit(p);
  const infra = r.tickets.find((t) => t.area === 'infra');
  script = async (_p, agent) => (agent.id === 'aud-infra' ? 'Necesito un dato.' + block('mensaje', [{ to: 'aud-redes', body: 'Que rango tiene la LAN?' }]) : 'LAN 192.168.1.0/24');
  const res = await run(infra.id);
  assert.equal(res.data.messages.length, 1);
  const consulta = (await detail(infra.id)).subtickets[0];
  const answered = await run(consulta.id);
  assert.equal(answered.status, 200, 'la consulta cuelga de un ticket de auditoria');
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  assert.equal((await detail(infra.id)).status, 'todo');
});

// ---------------------------------------------------------------- consolidacion y cierre

test('flujo completo: areas aprobadas -> el coordinador consolida -> una persona aprueba -> proyecto auditado', async () => {
  const p = await project('Flujo completo', { origin_notes: 'Oficina pequena' });
  const normal = await mk('Trabajo pendiente', 'sysadmin', { project_id: p.id });
  const r = await startAudit(p);
  const area = (a) => r.tickets.find((t) => t.area === a);

  // el coordinador no puede actuar antes de tiempo
  assert.equal((await run(r.lead_ticket_id)).status, 409);
  assert.equal((await call('PATCH', `/api/tickets/${r.lead_ticket_id}`, { status: 'done' })).status, 409);

  // cada auditor trabaja y una persona aprueba su area
  script = async (_p, agent) => {
    const area = AUDIT_AREAS.find((a) => a.agent === agent.id);
    return `Informe de ${area.title}.` + block('hallazgo', [{ title: `Hallazgo de ${area.id}`, severity: area.id === 'seguridad' ? 'high' : 'low', evidence: `revisado ${area.id}`, recommendation: 'Corregir' }]) + block('inventario', [{ category: 'servicio', name: `svc-${area.id}`, details: '' }]);
  };
  for (const a of AUDIT_AREAS) {
    const t = area(a.id);
    assert.equal((await run(t.id)).status, 200);
    // hasta aprobar la ultima, el coordinador sigue esperando
    assert.equal((await detail(r.lead_ticket_id)).status, 'in_progress');
    await call('PATCH', `/api/tickets/${t.id}`, { status: 'done' });
  }
  const lead = await detail(r.lead_ticket_id);
  assert.equal(lead.status, 'todo', 'al aprobar la ultima area se despierta al coordinador');
  assert.ok(lead.comments.some((c) => /ya se puede consolidar/.test(c.body)));
  // aun sin informe no se puede aprobar
  assert.equal((await call('PATCH', `/api/tickets/${lead.id}`, { status: 'done' })).status, 409);

  // el coordinador recibe el resumen de lo que encontraron los auditores
  script = async () => 'INFORME CONSOLIDADO: riesgo global medio. Plan: 1) seguridad 2) resto.' + block('hallazgo', [{ area: 'x', title: 'Riesgo transversal: sin gobierno de TI', severity: 'medium', evidence: 'visto en varias areas', recommendation: 'Definir responsables' }]);
  const consolidated = await run(lead.id);
  assert.equal(consolidated.status, 200);
  const prompt = lastCall().prompt;
  assert.match(prompt, /Resultados de los auditores/);
  assert.match(prompt, /Hallazgo de seguridad/);
  assert.match(prompt, /\[high\] seguridad/);
  assert.match(prompt, /Inventario: servicio 7/);
  assert.match(prompt, /Informe de Seguridad/);
  assert.ok(prompt.indexOf('[high]') < prompt.indexOf('[low]'), 'lo grave primero');
  assert.equal(lastCall().ctx.permissionMode, 'plan');
  const transversal = (await call('GET', `/api/findings?project_id=${p.id}&area=transversal`)).data;
  assert.equal(transversal.length, 1, 'el coordinador puede registrar hallazgos transversales');

  // una persona aprueba el informe: el proyecto queda auditado
  assert.equal((await call('GET', `/api/projects/${p.id}/audit`)).data.report.includes('INFORME CONSOLIDADO'), true);
  const done = await call('PATCH', `/api/tickets/${lead.id}`, { status: 'done' });
  assert.equal(done.status, 200);
  const proj = (await call('GET', `/api/projects/${p.id}`)).data;
  assert.equal(proj.audit_status, 'completed');
  assert.ok(proj.audited_at);
  assert.equal(proj.audit_waived_reason, null);
  assert.equal(proj.audit_stale, false);
  const audit = (await call('GET', `/api/projects/${p.id}/audit`)).data;
  assert.equal(audit.audits[0].status, 'completed');
  assert.ok(audit.audits[0].completed_at);
  assert.equal(audit.findings.high, 1);
  assert.ok(audit.inventory >= 7);
  // la linea base queda en la memoria del proyecto
  const mem = (await call('GET', `/api/memory?project_id=${p.id}`)).data.find((m) => m.title.startsWith('Linea base de la auditoria'));
  assert.ok(mem);
  assert.equal(mem.scope, 'project');
  assert.ok(mem.tags.includes('auditoria'));
  assert.match(mem.body, /INFORME CONSOLIDADO/);
  const types = new Set((await call('GET', '/api/events?limit=500')).data.map((e) => e.type));
  for (const t of ['audit_started', 'finding_created', 'audit_ready_to_consolidate', 'audit_completed']) assert.ok(types.has(t), t);
  // y ahora SI se trabaja en el proyecto
  script = async () => 'hecho';
  assert.equal((await run(normal.id)).status, 200);
});

test('re-auditoria: una nueva version vuelve a bloquear el trabajo normal; cancelar la deja pendiente', async () => {
  const p = await project('Re-auditable');
  await call('POST', `/api/projects/${p.id}/audit/waive`, { reason: 'Primera vez: proyecto heredado' });
  const t = await mk('Trabajo', 'sysadmin', { project_id: p.id });
  script = async () => 'ok';
  assert.equal((await run(t.id)).status, 200);
  await call('PATCH', `/api/tickets/${t.id}`, { status: 'todo' });
  const r = await startAudit(p);
  assert.equal(r.version, 1);
  assert.equal((await run(t.id)).status, 409);
  const cancel = await call('POST', `/api/projects/${p.id}/audit/cancel`);
  assert.equal(cancel.data.audit_status, 'pending');
  assert.equal((await detail(r.lead_ticket_id)).status, 'blocked');
  assert.equal((await call('POST', `/api/projects/${p.id}/audit/cancel`)).status, 409, 'nada que cancelar');
  assert.equal((await run(t.id)).status, 409);
  const again = await startAudit(p);
  assert.equal(again.version, 2);
});

test('una auditoria antigua se marca como caducada (aviso, no bloqueo)', async () => {
  const p = await project('Antigua');
  db.prepare("UPDATE projects SET audit_status = 'completed', audited_at = ? WHERE id = ?").run(Date.now() - 400 * 86_400_000, p.id);
  const proj = (await call('GET', `/api/projects/${p.id}`)).data;
  assert.equal(proj.audit_stale, true);
  assert.ok(proj.audit_age_days >= 400);
  const t = await mk('Sigue funcionando', 'docs', { project_id: p.id, priority: 'low' });
  assert.equal((await run(t.id)).status, 200, 'caducada avisa pero no bloquea');
});

// ---------------------------------------------------------------- hallazgos -> trabajo

test('un hallazgo se puede aceptar, descartar o convertir en ticket de correccion', async () => {
  const p = await project('Remediacion');
  const r = await startAudit(p);
  script = async () => 'ok' + block('hallazgo', [
    { title: 'Backups sin probar', severity: 'high', evidence: 'No hay registro de restauraciones', recommendation: 'Probar la restauracion cada trimestre' },
    { title: 'Documentacion antigua', severity: 'low', evidence: 'Ultima edicion en 2019' },
  ]);
  await run(r.tickets.find((t) => t.area === 'continuidad').id);
  const [high, low] = (await call('GET', `/api/findings?project_id=${p.id}`)).data;
  assert.equal(high.severity, 'high');
  assert.equal((await call('PATCH', `/api/findings/${low.id}`, { status: 'raro' })).status, 400);
  assert.equal((await call('PATCH', `/api/findings/${low.id}`, { severity: 'enorme' })).status, 400);
  assert.equal((await call('PATCH', `/api/findings/${low.id}`, { status: 'wont_fix' })).data.status, 'wont_fix');
  const tk = await call('POST', `/api/findings/${high.id}/ticket`);
  assert.equal(tk.status, 201);
  assert.equal(tk.data.status, 'backlog');
  assert.equal(tk.data.priority, 'high');
  assert.equal(tk.data.kind, 'work');
  assert.equal(tk.data.project_id, p.id);
  assert.match(tk.data.description, /No hay registro de restauraciones/);
  assert.match(tk.data.description, /Probar la restauraci[oó]n/);
  assert.equal((await call('GET', `/api/findings/${high.id}`)).data.status, 'accepted');
  assert.equal((await call('POST', '/api/findings/nope/ticket')).status, 404);
  // lo descartado no llega al resumen del coordinador
  const open = (await call('GET', `/api/findings?project_id=${p.id}&status=wont_fix`)).data;
  assert.equal(open.length, 1);
});

test('el resumen de control cuenta proyectos pendientes, en curso y riesgos altos abiertos', async () => {
  const st = (await call('GET', '/api/stats')).data;
  assert.ok(st.audits.pending >= 1);
  assert.ok(st.audits.in_progress >= 1);
  assert.ok(st.audits.open_critical >= 1);
});

test('TEAMIT_REQUIRE_AUDIT=0 desactiva la puerta (solo para pruebas o migraciones)', async () => {
  const p = await project('Sin puerta');
  const t = await mk('x', 'docs', { project_id: p.id, priority: 'low' });
  process.env.TEAMIT_REQUIRE_AUDIT = '0';
  try {
    assert.equal((await run(t.id)).status, 200);
    assert.equal((await call('GET', `/api/projects/${p.id}`)).data.audit_required, false);
  } finally {
    delete process.env.TEAMIT_REQUIRE_AUDIT;
  }
});
