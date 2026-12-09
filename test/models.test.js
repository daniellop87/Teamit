import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { applySettings, effectiveSettings, validateSettings, writeSettingsFile } from '../src/appmode.js';
import { defaultModel, route } from '../src/router.js';
import { callAgent } from '../src/agentcall.js';

// Modelos de IA: uno por defecto para toda la instalación (Ajustes), otro para el chat, y el propio de cada agente, que manda.

test('los ajustes aceptan alias e identificadores de modelo; «auto» o vacío vuelven al automático', () => {
  assert.deepEqual(validateSettings({ default_model: 'sonnet', chat_model: 'claude-haiku-5-5' }), { default_model: 'sonnet', chat_model: 'claude-haiku-5-5' });
  assert.deepEqual(validateSettings({ default_model: 'auto', chat_model: '' }), { default_model: null, chat_model: null });
  assert.throws(() => validateSettings({ default_model: 'opus; rm -rf /' }), /no es válido/);
  assert.throws(() => validateSettings({ chat_model: '--dangerously-skip-permissions' }), /no es válido/);
});

test('el fichero de ajustes llega al entorno, sin pisar una variable de entorno', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teamit-models-'));
  try {
    const file = join(dir, 'ajustes.json');
    writeSettingsFile(file, { default_model: 'opus', chat_model: 'sonnet' });
    const env = { TEAMIT_CHAT_MODEL: 'haiku' };
    const r = applySettings(file, env);
    assert.equal(env.TEAMIT_DEFAULT_MODEL, 'opus');
    assert.equal(env.TEAMIT_CHAT_MODEL, 'haiku');
    assert.deepEqual(r.locked, ['chat_model']);
    assert.deepEqual([effectiveSettings(env).default_model, effectiveSettings(env).chat_model], ['opus', 'haiku']);
    assert.equal(effectiveSettings({}).default_model, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('tickets: el agente sin modelo propio usa el de por defecto; el suyo manda; sin ninguno, automático', () => {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get('sysadmin');
  const ticket = { id: 't-1', title: 'Revisar el disco', description: '', priority: 'medium' };
  const run = (a, env) => route(db, { agent: a, ticket, projectId: null, env });

  const auto = run(agent, {});
  assert.ok(['haiku', 'sonnet', 'opus'].includes(auto.tier));
  assert.doesNotMatch(auto.reason, /por defecto/);

  const def = run(agent, { TEAMIT_DEFAULT_MODEL: 'opus', TEAMIT_MODEL_OPUS: 'claude-opus-5-5' });
  assert.deepEqual([def.tier, def.model], ['opus', 'claude-opus-5-5'], 'un alias se traduce al modelo configurado para ese nivel');
  assert.match(def.reason, /modelo por defecto de Teamit: opus/);

  const own = run({ ...agent, model_mode: 'fixed', model: 'haiku' }, { TEAMIT_DEFAULT_MODEL: 'opus' });
  assert.equal(own.tier, 'haiku');
  assert.match(own.reason, /fijado en el agente/);

  assert.equal(defaultModel({ TEAMIT_DEFAULT_MODEL: 'auto' }), null);
});

test('conversaciones: el modelo por defecto también vale; el del chat, si se pasa, manda', async () => {
  const db = openDb(':memory:');
  migrate(db);
  seedDefaultTeam(db);
  process.env.TEAMIT_WORKDIR = mkdtempSync(join(tmpdir(), 'teamit-models-w-'));
  try {
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get('it-manager');
    const seen = [];
    const runtime = async (_t, _a, ctx) => { seen.push(ctx.model ?? null); return 'ok'; };
    await callAgent({ db, runtime, agent, text: 'hola', runId: 'r1', env: {} });
    await callAgent({ db, runtime, agent, text: 'hola', runId: 'r2', env: { TEAMIT_DEFAULT_MODEL: 'sonnet' } });
    await callAgent({ db, runtime, agent, text: 'hola', runId: 'r3', env: { TEAMIT_DEFAULT_MODEL: 'sonnet' }, model: 'haiku' });
    await callAgent({ db, runtime, agent: { ...agent, model_mode: 'fixed', model: 'opus' }, text: 'hola', runId: 'r4', env: { TEAMIT_DEFAULT_MODEL: 'sonnet' } });
    assert.deepEqual(seen, [null, 'sonnet', 'haiku', 'opus']);
  } finally { rmSync(process.env.TEAMIT_WORKDIR, { recursive: true, force: true }); delete process.env.TEAMIT_WORKDIR; }
});
