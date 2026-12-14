import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { callAgent } from '../src/agentcall.js';
import { claudeFailure, claudeRuntime, mockRuntime, parseClaudeStream, resultProblem, runnable } from '../src/runner.js';
import { budgetStatus, route } from '../src/router.js';
import {
  attachBillingStore, billingMode, billingView, noteApiKeySource, noteAuthStatus, noteRateLimit, noteSessionWorks, planLeft, probeAuth, resetBilling,
  startClaudeLogin, subscriptionHold,
} from '../src/billing.js';
import { bulkConnectors, looksReadOnly, recommendedPolicy, setToolPolicy, syncNative, toolsOf } from '../src/mcp/registry.js';

// Lo que falló de verdad: el chat con el IT Manager contestaba «Command failed: claude.exe -p [[CHAT]] Eres el IT Manager…»
// y no había forma de saber por qué. Claude Code había salido con error (el tope de 1 USD por mensaje, que con una
// suscripción no tiene sentido) y Teamit enseñaba la orden en vez del motivo.

const PROMPT = '[[CHAT]] Eres el IT Manager de un equipo de IT formado por agentes de IA. TEXTO-DEL-ENCARGO';
const HOUR = 3_600_000;
const line = (o) => `${JSON.stringify(o)}\n`;
const rateLimit = (status, five, week, now) => ({
  status, resetsAt: Math.round((now + 2 * HOUR) / 1000), rateLimitType: 'five_hour', isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: five, resetsAt: Math.round((now + 2 * HOUR) / 1000), status },
    seven_day: { utilization: week, resetsAt: Math.round((now + 72 * HOUR) / 1000), status: 'allowed' },
    seven_day_overage_included: { utilization: 0.1, resetsAt: Math.round((now + 72 * HOUR) / 1000), status: 'allowed' },
  },
});
/** Como el error que da Node cuando un programa sale con código distinto de cero. */
const failed = (extra = {}) => Object.assign(new Error(`Command failed: claude.exe -p ${PROMPT} --append-system-prompt …\n${extra.stderr ?? ''}`), { code: 1, killed: false, signal: null, stdout: '', stderr: '', ...extra });

let tmp, fake, marker;
const script = (body) => { writeFileSync(fake, `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'x');\nconst args = process.argv.slice(2);\nconst out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');\n${body}\n`); };

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'teamit-billing-'));
  fake = join(tmp, 'fake-claude.mjs');
  marker = join(tmp, 'arrancado');
  mkdirSync(join(tmp, 'trabajo', '.teamit-review'), { recursive: true });
  process.env.TEAMIT_CLAUDE_BIN = fake;
  process.env.TEAMIT_WORKDIR = join(tmp, 'trabajo');
});
after(() => {
  for (const k of ['TEAMIT_CLAUDE_BIN', 'TEAMIT_WORKDIR', 'TEAMIT_BILLING']) delete process.env[k];
  resetBilling();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => { resetBilling(); delete process.env.TEAMIT_BILLING; rmSync(marker, { force: true }); });

// ------------------------------------------------------------------ el motivo real de un fallo

test('un fallo de Claude Code dice POR QUÉ, y nunca repite la orden ni el encargo', () => {
  const budget = claudeFailure(failed({ stdout: JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, terminal_reason: 'budget_exhausted', total_cost_usd: 1.2345, errors: ['Reached maximum budget ($1)'] }) }));
  assert.match(budget.message, /tope de gasto/);
  assert.match(budget.message, /1\.23 USD/);
  assert.match(budget.message, /Suscripción/, 'dice cómo evitarlo con una suscripción');

  const login = claudeFailure(failed({ stdout: line({ type: 'system', subtype: 'init' }) + line({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }) }));
  assert.match(login.message, /no tiene la sesión iniciada/);
  assert.match(login.message, /Not logged in/, 'conserva lo que dijo Claude Code');

  assert.match(claudeFailure(failed({ stdout: JSON.stringify({ type: 'result', is_error: true, result: "There's an issue with the selected model (x). It may not exist or you may not have access to it." }) })).message, /selected model/);
  assert.match(claudeFailure(failed({ code: null, killed: true, signal: 'SIGTERM' }), { timeoutMs: 600_000 }).message, /no terminó en 10 minutos/);
  assert.match(claudeFailure(Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })).message, /no encuentro Claude Code/);
  assert.match(claudeFailure(Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }), { cwd: join(tmp, 'no-existe') }).message, /la carpeta de trabajo no existe/, 'Node da el mismo error si falta la carpeta');
  assert.match(claudeFailure(Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG' })).message, /demasiado largo/);
  assert.match(claudeFailure(failed({ stderr: 'Claude Code on Windows requires git-bash (https://git-scm.com/downloads/win).' })).message, /Git para Windows/);
  assert.match(claudeFailure(failed({ stderr: 'Warning: no stdin data received in 3s, proceeding without it.\nError: algo raro pasó' })).message, /terminó con un error: Error: algo raro pasó/);
  assert.match(claudeFailure(failed({ code: 3 })).message, /sin explicar por qué \(código de salida 3\)/);

  for (const e of [budget, login, claudeFailure(failed({ code: 3 })), claudeFailure(failed({ stderr: 'x' }))]) {
    assert.ok(!e.message.includes('Command failed'), e.message);
    assert.ok(!e.message.includes('TEXTO-DEL-ENCARGO'), 'el encargo no se repite en el error');
    assert.ok(!e.message.includes('claude.exe'));
  }
  // Una cancelación a propósito no se reinterpreta: la cuenta quien canceló.
  const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
  assert.equal(claudeFailure(abort), abort);
});

test('de punta a punta: Claude Code sale con error y la persona ve el motivo (con la entrada estándar cerrada)', async () => {
  // El programa espera a que se cierre su entrada antes de contestar: si Teamit la dejara abierta, esto no terminaría.
  script(`process.stdin.resume();
process.stdin.on('end', () => { out({ type: 'system', subtype: 'init', apiKeySource: 'none' }); out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }); process.exitCode = 1; });`);
  await assert.rejects(
    claudeRuntime(PROMPT, { system_prompt: 'sp' }, { permissionMode: 'plan', builtinTools: 'none', project: { workdir: '.teamit-review' }, timeoutMs: 20_000 }),
    (err) => {
      assert.match(err.message, /no tiene la sesión iniciada/);
      assert.ok(!err.message.includes('TEXTO-DEL-ENCARGO') && !err.message.includes('Command failed'), err.message);
      return true;
    },
  );
});

test('si el tope de gasto salta con la respuesta ya escrita, la respuesta vale (ya está pagada)', () => {
  const stream = line({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY' })
    + line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Aquí tienes el plan.' }] } })
    + line({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, stop_reason: 'end_turn', total_cost_usd: 1.3, errors: ['Reached maximum budget ($1)'], modelUsage: { opus: { inputTokens: 10, cacheReadInputTokens: 30, cacheCreationInputTokens: 60, outputTokens: 7 } } });
  const r = parseClaudeStream(stream);
  assert.equal(r.text, 'Aquí tienes el plan.');
  assert.equal(r.cost_usd, 1.3);
  assert.equal(r.input_tokens, 100);
  assert.equal(r.output_tokens, 7);
  // Con una clave de API, «rate limit» son demasiadas peticiones por minuto: no se confunde con un plan agotado ni se espera por ello.
  assert.throws(() => parseClaudeStream(line({ type: 'result', is_error: true, result: 'API Error: 429 rate_limit_error: you hit your rate limit' })), /429 rate_limit_error/);
  assert.equal(subscriptionHold(), null);
  assert.equal(billingMode({}), 'api');
  // A medias (iba a usar una herramienta): eso sí es un fallo.
  const half = line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Voy a mirar' }, { type: 'tool_use', id: 't1', name: 'mcp__x__buscar', input: {} }] } })
    + line({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, stop_reason: 'tool_use', total_cost_usd: 1.3 });
  assert.throws(() => parseClaudeStream(half), /tope de gasto/);
});

// ------------------------------------------------------------------ suscripción: manda el uso del plan, no el dinero

test('sin datos se mantiene lo conservador; lo que diga Claude Code o el ajuste lo cambia', async () => {
  assert.equal(billingMode({}), 'api', 'sin saber nada, los topes en dólares siguen activos');
  assert.equal(billingView({}).known, false);
  assert.equal(billingMode({ TEAMIT_BILLING: 'subscription' }), 'subscription');

  assert.deepEqual(noteAuthStatus({ loggedIn: false, authMethod: 'none' }, 1), { logged_in: false, method: 'none', plan: null, checked_at: 1 });
  assert.equal(billingMode({}), 'api', 'sin sesión no se deduce nada');
  noteAuthStatus({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' });
  assert.equal(billingMode({}), 'subscription');
  assert.equal(billingView({}).auth.plan, 'max');
  assert.equal(billingMode({ TEAMIT_BILLING: 'api' }), 'api', 'el ajuste manda sobre lo detectado');
  noteAuthStatus({ loggedIn: true, authMethod: 'api_key' });
  assert.equal(billingMode({}), 'api');

  // Cada llamada lo confirma: una clave de API, o el uso de un plan.
  noteRateLimit(rateLimit('allowed', 0.2, 0.1, Date.now()));
  assert.equal(billingMode({}), 'subscription');
  noteApiKeySource('ANTHROPIC_API_KEY');
  assert.equal(billingMode({}), 'api');
  noteApiKeySource('none');
  assert.equal(billingMode({}), 'api', '«none» no dice nada por sí solo');

  // `claude auth status`: se le pregunta al propio Claude Code (y una versión antigua, que no responde en JSON, no rompe nada).
  resetBilling();
  const asked = [];
  const exec = (file, args, opts, cb) => { asked.push(args.join(' ')); cb(null, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'team' })); return { stdin: { end() {} } }; };
  const a = await probeAuth({ exec, command: () => ({ file: 'claude', args: [] }) });
  assert.deepEqual([a.ok, a.logged_in, a.plan], [true, true, 'team']);
  assert.deepEqual(asked, ['auth status']);
  assert.equal(billingMode({}), 'subscription');
  const old = await probeAuth({ exec: (f, x, o, cb) => { cb(new Error('unknown command auth'), 'Usage: claude'); return null; }, command: () => ({ file: 'claude', args: [] }) });
  assert.equal(old.ok, false);
});

test('con suscripción no se pone tope en dólares ni se cargan herramientas que el agente no puede usar', async () => {
  script(`out({ type: 'system', subtype: 'init', apiKeySource: 'none' });
out({ type: 'rate_limit_event', rate_limit_info: ${JSON.stringify(rateLimit('allowed', 0.49, 0.39, Date.now()))} });
out({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(args), total_cost_usd: 0.02, usage: { input_tokens: 5, output_tokens: 2 } });`);
  const ctx = { permissionMode: 'plan', builtinTools: 'none', project: { workdir: '.teamit-review' }, maxBudgetUsd: 1, timeoutMs: 20_000 };

  // Primera llamada: todavía no se sabe qué usa este equipo, así que el tope sigue puesto.
  const first = JSON.parse((await claudeRuntime(PROMPT, { system_prompt: 'sp' }, ctx)).text);
  assert.equal(first[first.indexOf('--max-budget-usd') + 1], '1.0000');
  assert.equal(first[first.indexOf('--tools') + 1], '', 'un agente que solo conversa no carga las herramientas internas de Claude Code');
  assert.ok(first.includes('--strict-mcp-config'), 'ni los conectores de la cuenta, si no va a usarlos');
  // Ni los ganchos (hooks) de los plugins de la cuenta: uno de estilo «caveman» hacía escribir a los agentes en español roto.
  assert.deepEqual(JSON.parse(first[first.indexOf('--settings') + 1]), { disableAllHooks: true });
  assert.equal(first[first.indexOf('--permission-mode') + 1], 'default');
  assert.equal(first[first.indexOf('--output-format') + 1], 'stream-json');

  // Esa llamada informó del uso del plan: es una suscripción. Desde ahora, sin topes en dólares.
  assert.equal(billingMode(), 'subscription');
  const second = JSON.parse((await claudeRuntime(PROMPT, { system_prompt: 'sp' }, ctx)).text);
  assert.ok(!second.includes('--max-budget-usd'), 'con suscripción no hay tope en dólares');
  const v = billingView();
  assert.deepEqual(v.usage.windows.map((w) => [w.key, w.utilization]), [['five_hour', 0.49], ['seven_day', 0.39]]);
  assert.ok(v.usage.windows.every((w) => w.resets_at > Date.now()));
  assert.equal(v.hold, null);

  // Con pago por uso el tope sigue ahí.
  process.env.TEAMIT_BILLING = 'api';
  const paid = JSON.parse((await claudeRuntime(PROMPT, { system_prompt: 'sp' }, ctx)).text);
  assert.equal(paid[paid.indexOf('--max-budget-usd') + 1], '1.0000');
});

test('los presupuestos en dólares no aplican con suscripción; cuando queda poco plan, el reparto automático ahorra', () => {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const agent = db.prepare("SELECT * FROM agents WHERE id = 'sysadmin'").get();
  db.prepare("UPDATE agents SET budget_usd_month = 0 WHERE id = 'sysadmin'").run();
  const poor = db.prepare("SELECT * FROM agents WHERE id = 'sysadmin'").get();
  const ticket = { id: 't1', title: 'Incidente de seguridad: caida de produccion y posible brecha', description: 'Analiza la causa raiz, la arquitectura y la recuperacion. '.repeat(40), priority: 'urgent', project_id: 'general' };

  assert.equal(budgetStatus(db, poor, 'general', {}).limited, true);
  assert.throws(() => route(db, { agent: poor, ticket, projectId: 'general', env: {} }), /Presupuesto mensual agotado/);
  const sub = { TEAMIT_BILLING: 'subscription' };
  assert.equal(budgetStatus(db, poor, 'general', sub).limited, false, 'con suscripción no hay dinero que limitar');
  assert.equal(route(db, { agent: poor, ticket, projectId: 'general', env: sub }).tier, 'opus', 'una tarea difícil va al modelo más capaz');

  const now = Date.now();
  noteRateLimit(rateLimit('allowed', 0.85, 0.3, now), now);
  assert.deepEqual(planLeft(now).window, 'ventana de 5 horas');
  const low = route(db, { agent, ticket, projectId: 'general', env: sub });
  assert.equal(low.tier, 'sonnet');
  assert.match(low.reason, /queda poco uso del plan/);
  noteRateLimit(rateLimit('allowed', 0.97, 0.3, now), now);
  assert.equal(route(db, { agent, ticket, projectId: 'general', env: sub }).tier, 'haiku');
  // Un modelo fijado por la persona se respeta siempre.
  const fixed = route(db, { agent: { ...agent, model_mode: 'fixed', model: 'opus' }, ticket, projectId: 'general', env: sub });
  assert.equal(fixed.model, 'opus');
  // Datos viejos no cuentan.
  assert.equal(planLeft(now + 7 * HOUR), null);
});

test('plan agotado: se dice cuándo se renueva, no se arranca nada y el trabajo automático espera', async () => {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  attachBillingStore(db);
  const now = Date.now();
  // La llamada en la que Claude Code avisa de que el plan se ha agotado.
  const stream = line({ type: 'system', subtype: 'init', apiKeySource: 'none' })
    + line({ type: 'rate_limit_event', rate_limit_info: rateLimit('rejected', 1, 0.6, now) })
    + line({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 6pm" });
  assert.throws(() => parseClaudeStream(stream), /has agotado el uso de tu suscripción de Claude \(ventana de 5 horas\); se renueva (a las|el .+ a las) \d{1,2}:\d\d/);
  const hold = subscriptionHold();
  assert.ok(hold && hold.until > now && hold.until <= now + 2 * HOUR + 1000);
  assert.match(billingView().hold.message, /se renueva/);

  // Mientras dure, ni se arranca Claude Code ni el latido encola tickets.
  script("out({ type: 'result', is_error: false, result: 'no debería ejecutarse' });");
  await assert.rejects(claudeRuntime(PROMPT, { system_prompt: 'sp' }, { permissionMode: 'plan', project: { workdir: '.teamit-review' } }), /has agotado el uso de tu suscripción/);
  assert.ok(!existsSync(marker), 'Claude Code no llegó a arrancarse');
  db.prepare("INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, created_at, updated_at) VALUES ('t1', 'Algo', '', 'todo', 'medium', 'sysadmin', 'general', ?, ?)").run(now, now);
  const r = runnable(db, db.prepare("SELECT * FROM tickets WHERE id = 't1'").get(), {});
  assert.equal(r.ok, false);
  assert.match(r.reason, /suscripción/);

  // Lo aprendido se guarda: tras un reinicio el panel sigue sabiendo cuánto queda y hasta cuándo esperar.
  resetBilling();
  assert.equal(subscriptionHold(), null);
  attachBillingStore(db);
  assert.equal(billingMode({}), 'subscription');
  assert.ok(subscriptionHold());
  assert.equal(billingView({}).usage.windows[0].utilization, 1);
  // Al renovarse, Claude Code vuelve a dejar pasar y se sigue trabajando.
  noteRateLimit(rateLimit('allowed', 0.01, 0.6, now));
  assert.equal(subscriptionHold(), null);
});

// ------------------------------------------------------------------ modelo de cada agente

test('el modelo fijado en un agente vale también cuando conversa, y nunca lleva herramientas internas', async () => {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const seen = [];
  const runtime = async (prompt, agent, ctx) => { seen.push(ctx); return { text: 'ok', cost_usd: 0 }; };
  const manager = db.prepare("SELECT * FROM agents WHERE id = 'it-manager'").get();
  await callAgent({ db, runtime, agent: manager, text: 'hola', runId: 'r1', env: {} });
  assert.equal(seen[0].model, undefined, 'en automático decide Claude Code');
  assert.equal(seen[0].builtinTools, 'none');
  await callAgent({ db, runtime, agent: { ...manager, model_mode: 'fixed', model: 'sonnet' }, text: 'hola', runId: 'r2', env: {} });
  assert.equal(seen[1].model, 'sonnet');
  await callAgent({ db, runtime, agent: { ...manager, model_mode: 'fixed', model: 'sonnet' }, text: 'hola', runId: 'r3', model: 'haiku', env: {} });
  assert.equal(seen[2].model, 'haiku', 'lo que pida quien llama manda');
});

// ------------------------------------------------------------------ conectores: acciones en masa

test('clasificación recomendada: solo es consulta lo que claramente consulta; ante la duda, cambio', () => {
  const t = (name, extra = {}) => ({ name, read_only: false, destructive: false, ...extra });
  for (const n of ['outlook_email_search', 'get_me', 'list_meetings', 'search_people', 'find_meeting_availability', 'read_resource', 'teams_list_chats', 'get-status']) assert.equal(recommendedPolicy(t(n)), 'allow', n);
  for (const n of ['outlook_send_mail', 'teams_create_chat', 'sharepoint_delete_item', 'outlook_batch_modify_labels', 'get_and_delete_item', 'generate_notes', 'sharepoint_copy_item', 'unshare_connector', 'misterio', 'targets', 'forget']) assert.equal(recommendedPolicy(t(n)), 'approve', n);
  assert.equal(looksReadOnly(t('lo_que_sea', { read_only: true })), true, 'lo que declara el conector manda');
  assert.equal(looksReadOnly(t('list_cosas', { destructive: true })), false, 'nunca una destructiva');
});

test('varios conectores a la vez: activar todo, respetar lo ya clasificado, desactivar y reclasificar (también por la API)', async () => {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  syncNative(db, { servers: [
    { name: 'claude_ai_Microsoft_365', title: 'Microsoft 365', status: 'connected', tools: ['outlook_email_search', 'outlook_send_mail', 'get_me', 'sharepoint_delete_item'] },
    { name: 'claude_ai_Krisp', title: 'Krisp', status: 'connected', tools: ['search_meetings', 'generate_notes'] },
  ] });
  const ids = Object.fromEntries(db.prepare("SELECT id, name FROM connectors WHERE type = 'mcp'").all().map((c) => [c.name, c.id]));
  const policies = (name) => Object.fromEntries(toolsOf(db, ids[name]).map((t) => [t.name, t.policy]));
  // Lo que la persona ya decidió a mano se conserva.
  setToolPolicy(db, ids.Krisp, 'generate_notes', 'allow', { confirm: true });

  // Sin confirmar no se dejan como consulta herramientas que solo «parecen» de consulta.
  const unconfirmed = await bulkConnectors(db, null, { action: 'activate' });
  assert.equal(unconfirmed.done, 0);
  assert.match(unconfirmed.results[0].error, /confirma/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM connectors WHERE enabled = 1").get().n, 0);

  const on = await bulkConnectors(db, null, { action: 'activate', confirm: true, actor: 'user:root' });
  assert.deepEqual([on.done, on.failed], [2, 0]);
  assert.deepEqual(policies('Microsoft 365'), { get_me: 'allow', outlook_email_search: 'allow', outlook_send_mail: 'approve', sharepoint_delete_item: 'approve' });
  assert.deepEqual(policies('Krisp'), { generate_notes: 'allow', search_meetings: 'allow' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM connectors WHERE type = 'mcp' AND enabled = 1").get().n, 2);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'mcp_policy_bulk'").get().n >= 2, 'queda registrado');

  // Solo algunos, y otras acciones.
  const off = await bulkConnectors(db, null, { action: 'disable', ids: [ids.Krisp] });
  assert.equal(off.done, 1);
  assert.deepEqual(db.prepare("SELECT name FROM connectors WHERE type = 'mcp' AND enabled = 1").all().map((c) => c.name), ['Microsoft 365']);
  assert.deepEqual(policies('Krisp'), { generate_notes: 'allow', search_meetings: 'allow' }, 'desactivar conserva la clasificación');
  await bulkConnectors(db, null, { action: 'policy', preset: 'approve', ids: [ids.Krisp] });
  assert.deepEqual(policies('Krisp'), { generate_notes: 'approve', search_meetings: 'approve' });
  await bulkConnectors(db, null, { action: 'policy', preset: 'off' });
  assert.deepEqual(Object.values(policies('Microsoft 365')), ['off', 'off', 'off', 'off']);
  await assert.rejects(bulkConnectors(db, null, { action: 'borrar' }), /action debe ser/);
  await assert.rejects(bulkConnectors(db, null, { action: 'disable', ids: ['no-existe'] }), /no existe/);

  // Por la API (solo administradores).
  await createUser(db, { username: 'root', password: 'una-clave-larga-1234', role: 'admin' });
  await createUser(db, { username: 'ana', password: 'una-clave-larga-1234', role: 'member' });
  const server = createApp({ db, runtime: mockRuntime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const login = async (username) => {
      const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'una-clave-larga-1234' }) });
      const cookie = res.headers.get('set-cookie').split(';')[0];
      return async (method, path, body) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
    };
    const root = await login('root');
    const ana = await login('ana');
    assert.equal((await ana('POST', '/api/mcp/bulk', { action: 'activate', confirm: true })).status, 403);
    assert.equal((await root('POST', '/api/mcp/bulk', { action: 'activate' })).data.failed, 2, 'sin confirmación no se activa nada');
    const all = await root('POST', '/api/mcp/bulk', { action: 'activate', confirm: true });
    assert.equal(all.status, 200);
    assert.deepEqual([all.data.done, all.data.connectors.filter((c) => c.enabled).length], [2, 2]);
    assert.deepEqual(policies('Microsoft 365'), { get_me: 'allow', outlook_email_search: 'allow', outlook_send_mail: 'approve', sharepoint_delete_item: 'approve' });
    // Todas las herramientas de un conector de una vez.
    assert.equal((await root('PUT', `/api/mcp/${ids.Krisp}/tools`, { preset: 'recommended' })).status, 409, 'pide confirmación');
    const one = await root('PUT', `/api/mcp/${ids.Krisp}/tools`, { preset: 'recommended', confirm: true });
    assert.deepEqual([one.data.allow, one.data.approve, one.data.off], [1, 1, 0]);
    assert.equal((await root('PUT', `/api/mcp/${ids.Krisp}/tools`, { preset: 'todo' })).status, 400);
    // El panel recibe el modo de uso junto con las estadísticas.
    const st = await root('GET', '/api/stats?project_id=general');
    assert.equal(st.data.billing.mode, 'api');
  } finally {
    server.worker.shutdown(100); server.closeAllConnections(); server.close();
  }
});

// Lo que pasó de verdad: con una sesión caducada guardada, «claude» arrancaba sin ofrecer entrar y no había forma de dar
// con /login. Teamit abre ahora una ventana con «claude auth login», que siempre lleva al navegador.
test('iniciar sesión en Claude Code: en Windows abre una ventana con «claude auth login»; en otros sistemas dice qué escribir', () => {
  const calls = [];
  const spawnFn = (file, args, opts) => { calls.push({ file, args, opts }); return { on() {}, unref() {} }; };
  const exe = String.raw`C:\Users\Ana López\AppData\Local\claude.exe`;
  const r = startClaudeLogin({ spawnFn, platform: 'win32', command: () => ({ file: exe, args: [] }) });
  assert.deepEqual(r, { ok: true, manual: 'claude auth login' });
  assert.equal(calls.length, 1);
  // cmd /k quita la primera y la última comilla cuando hay más de dos: por eso la orden va envuelta en un par más.
  assert.equal(calls[0].args.at(-1), `"start "Teamit - iniciar sesion en Claude" cmd /d /k ""${exe}" auth login""`);
  assert.deepEqual([calls[0].opts.detached, calls[0].opts.windowsVerbatimArguments], [true, true]);
  // Con el cli.js de npm, se arranca con node
  startClaudeLogin({ spawnFn, platform: 'win32', command: () => ({ file: String.raw`C:\node\node.exe`, args: [String.raw`C:\npm\cli.js`] }) });
  assert.ok(calls[1].args.at(-1).endsWith(String.raw`cmd /d /k "C:\node\node.exe C:\npm\cli.js auth login""`));
  // Una ruta que rompería el entrecomillado de cmd.exe no se lanza
  const bad = startClaudeLogin({ spawnFn, platform: 'win32', command: () => ({ file: String.raw`C:\a"&calc&"\claude.exe`, args: [] }) });
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 2);
  const linux = startClaudeLogin({ spawnFn, platform: 'linux' });
  assert.deepEqual([linux.ok, linux.manual], [false, 'claude auth login']);
  assert.equal(calls.length, 2, 'sin pantalla no se intenta abrir nada');
});

test('el aviso de «sin sesión» se enciende cuando Claude Code lo dice y se apaga en cuanto el modelo contesta', () => {
  resetBilling();
  noteAuthStatus({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'team' });
  assert.match(resultProblem({ is_error: true, result: 'Invalid API key · Please run /login' }), /Volver a conectar con Claude.*claude auth login/);
  assert.equal(billingView({}).auth.logged_in, false);
  noteSessionWorks();
  assert.equal(billingView({}).auth.logged_in, true);
  resetBilling();
  noteSessionWorks();
  assert.equal(billingView({}).auth, null, 'sin haber preguntado nunca, no se inventa nada');
});

test('las herramientas usadas guardan su respuesta entera (para leer datos), no solo el resumen', () => {
  const big = JSON.stringify({ valores_validos: { grupo: Array.from({ length: 400 }, (_, i) => `Valor ${i}`) } });
  const l = (o) => JSON.stringify(o) + '\n';
  const stream = l({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'mcp__g__empezar_aqui', input: {} }] } })
    + l({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: [{ type: 'text', text: big }] }] } })
    + l({ type: 'result', subtype: 'success', result: 'OK', total_cost_usd: 0.01 });
  const r = parseClaudeStream(stream);
  assert.equal(r.tool_calls[0].preview.length, 500);
  assert.equal(r.tool_calls[0].output, big);
});
