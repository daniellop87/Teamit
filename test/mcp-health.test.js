import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { getMcp, listMcp, noteToolHealth, clearAuthError, publicMcp, syncNative } from '../src/mcp/registry.js';
import { parseClaudeStream } from '../src/runner.js';

const line = (o) => JSON.stringify(o) + '\n';
const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

function setup() {
  const db = openDb(':memory:');
  migrate(db, MIGRATIONS);
  syncNative(db, { servers: [{ name: 'claude_ai_Gestion', title: 'Gestión', tools: ['quien_soy', 'ver_ticket'] }] });
  const c = listMcp(db)[0];
  return { db, id: c.id };
}

// Lo que pasó con Gestión: Cloudflare Access respondía 403 y en Integraciones todo parecía bien.
const stream403 = (id = 'tu1') => line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__gestion__quien_soy', input: {} }] } })
  + line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: [{ type: 'text', text: '[HTTP 403] {"message":"Forbidden. You don\'t have permission to view this."}' }] }] } })
  + line({ type: 'result', subtype: 'success', result: 'No tengo acceso.', usage: {} });

test('una respuesta 401/403 del sistema se reconoce como credencial rechazada', () => {
  const r = parseClaudeStream(stream403());
  assert.equal(r.tool_calls[0].auth_failed, true);
  assert.equal(r.tool_calls[0].status, 'error');
});

test('un resultado correcto que solo menciona «Forbidden» en su texto no cuenta como rechazo', () => {
  const ok = line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'mcp__gestion__ver_ticket', input: {} }] } })
    + line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Ticket 12: el cliente ve «403 Forbidden» en su web' }] } })
    + line({ type: 'result', subtype: 'success', result: 'ok', usage: {} });
  const r = parseClaudeStream(ok);
  assert.equal(r.tool_calls[0].auth_failed, undefined);
  assert.equal(r.tool_calls[0].status, 'ok');
});

test('el conector queda marcado hasta que una llamada vuelve a ir bien o se pega otra credencial', () => {
  const { db, id } = setup();
  noteToolHealth(db, [{ connector_id: id, tool: 'quien_soy', status: 'error', auth_failed: true, preview: '[HTTP 403] Forbidden' }]);
  const marked = publicMcp(db, getMcp(db, id));
  assert.equal(marked.auth_error.tool, 'quien_soy');
  assert.match(marked.auth_error.detail, /403/);

  noteToolHealth(db, [{ connector_id: id, tool: 'ver_ticket', status: 'ok' }]);
  assert.equal(publicMcp(db, getMcp(db, id)).auth_error, null);

  noteToolHealth(db, [{ connector_id: id, tool: 'quien_soy', status: 'error', auth_failed: true, preview: '401' }]);
  clearAuthError(db, id);
  assert.equal(publicMcp(db, getMcp(db, id)).auth_error, null);
});

test('llamadas de conectores que ya no existen se ignoran', () => {
  const { db } = setup();
  assert.doesNotThrow(() => noteToolHealth(db, [{ connector_id: 'no-existe', tool: 'x', status: 'error', auth_failed: true }]));
});

test('el IT Manager conoce las pantallas de Teamit y sabe qué integración tiene la credencial rechazada', async () => {
  const { teamitGuideLines } = await import('../src/chat_guide.js');
  const { db, id } = setup();
  noteToolHealth(db, [{ connector_id: id, tool: 'quien_soy', status: 'error', auth_failed: true, preview: '403' }]);
  const text = teamitGuideLines(db).join('\n');
  assert.match(text, /#\/integraciones\/gestion\/credenciales/);
  assert.match(text, /RECHAZÓ LA CREDENCIAL/);
  assert.match(text, /#\/aprobaciones/);
  assert.doesNotMatch(text, /#\/usuarios/, 'las pantallas de administración solo se enseñan a administradores');
  assert.match(teamitGuideLines(db, { admin: true }).join('\n'), /#\/usuarios/);
});
