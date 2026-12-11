// API de «Cerebro» (solo administradores): ver y editar los prompts, las instrucciones de los agentes y las habilidades,
// probarlos, pedir una mejora a Claude y gestionar el código del MCP. Todo cambio queda versionado y en la auditoría.
import { AREAS, LOCK_REASONS, MAX_PROMPT_CHARS, diffText } from './prompts.js';
import { listPrompts, promptDetail, renderPrompt, restorePrompt, savePrompt } from './prompt_store.js';
import {
  SKILL_MAX_BODY, SKILL_MAX_PER_AGENT, attachSkill, createSkillDoc, detachSkill, listSkillDocs, restoreSkillDoc, skillDetail, updateSkillDoc,
} from './skill_docs.js';
import {
  IMPROVE_MAX_USD, agentDetail, createMcpToken, improveText, listAgents, mcpTokenStatus, restoreAgentInstructions, revokeMcpToken, saveAgentInstructions,
} from './cerebro.js';

export const CEREBRO_MCP_PATH = '/mcp/cerebro';

/** Lo que se enseña en «Conectar con Claude» (el código va aparte y solo una vez). */
export function mcpConnectInfo(db, port) {
  const url = `http://127.0.0.1:${port}${CEREBRO_MCP_PATH}`;
  return { url, ...mcpTokenStatus(db) };
}

export async function cerebroApi({ db, runtime, req, res, user, parts, env = process.env, h }) {
  const [resource, what, id, sub, extra] = parts;
  if (resource !== 'cerebro') return false;
  if (user?.role !== 'admin') throw new h.HttpError(403, 'Solo para administradores');
  const send = (status, body) => { h.send(res, status, body); return true; };
  const who = { author: user.username, user: user.username, via: 'ui' };
  const m = req.method;
  const run = async (fn) => {
    try { return await fn(); } catch (err) {
      if (err instanceof h.HttpError) throw err;
      if (err && typeof err.status === 'number' && err.status >= 400 && err.status < 600) throw new h.HttpError(err.status, err.message);
      throw err;
    }
  };
  const body = async () => (await h.readJson(req)) ?? {};

  if (!what && m === 'GET') {
    return send(200, {
      areas: AREAS, lock_reasons: LOCK_REASONS, limits: { prompt: MAX_PROMPT_CHARS, skill_body: SKILL_MAX_BODY, skills_per_agent: SKILL_MAX_PER_AGENT, improve_usd: IMPROVE_MAX_USD },
      prompts: listPrompts(db), agents: listAgents(db), skills: listSkillDocs(db),
    });
  }

  if (what === 'prompts' && id) {
    if (!sub && m === 'GET') return send(200, await run(() => promptDetail(db, id)));
    if (!sub && m === 'PUT') { const b = await body(); return send(200, await run(() => savePrompt(db, id, b.text, who, { note: b.note }))); }
    if (sub === 'restore' && m === 'POST') { const b = await body(); return send(200, await run(() => restorePrompt(db, id, who, { versionId: b.version_id ?? null }))); }
    if (sub === 'test' && m === 'POST') { const b = await body(); return send(200, await run(() => renderPrompt(db, id, { text: b.text ?? null, vars: b.vars ?? {} }))); }
    if (sub === 'diff' && m === 'POST') { const b = await body(); return send(200, { diff: diffText(String(b.from ?? ''), String(b.to ?? '')) }); }
  }

  if (what === 'agents' && id) {
    if (!sub && m === 'GET') return send(200, await run(() => agentDetail(db, id)));
    if (!sub && m === 'PUT') { const b = await body(); return send(200, await run(() => saveAgentInstructions(db, id, b.text, who, { note: b.note }))); }
    if (sub === 'restore' && m === 'POST') { const b = await body(); return send(200, await run(() => restoreAgentInstructions(db, id, who, { versionId: b.version_id ?? null }))); }
    if (sub === 'skills' && !extra && m === 'POST') { const b = await body(); return send(200, { skills: await run(() => attachSkill(db, id, b.skill_id, who)) }); }
    if (sub === 'skills' && extra && m === 'DELETE') return send(200, { skills: await run(() => detachSkill(db, id, extra, who)) });
  }

  if (what === 'skills') {
    if (!id && m === 'POST') { const b = await body(); return send(201, await run(() => createSkillDoc(db, b, who))); }
    if (id && !sub && m === 'GET') return send(200, await run(() => skillDetail(db, id)));
    if (id && !sub && m === 'PUT') { const b = await body(); return send(200, await run(() => updateSkillDoc(db, id, b, who))); }
    if (id && sub === 'restore' && m === 'POST') { const b = await body(); return send(200, await run(() => restoreSkillDoc(db, id, b.version_id, who))); }
  }

  if (what === 'improve' && !id && m === 'POST') {
    const b = await body();
    // Nunca se guarda: la pantalla enseña la propuesta como diff y la persona decide.
    return send(200, await run(() => improveText(db, runtime, { kind: b.kind, id: b.id, text: b.text, goal: String(b.goal ?? '') }, { env })));
  }

  if (what === 'history' && !id && m === 'GET') {
    const rows = db.prepare('SELECT id, prompt_id, note, author, created_at, active FROM prompt_versions ORDER BY created_at DESC LIMIT 200').all();
    return send(200, { versions: rows.map((r) => ({ ...r, active: !!r.active })) });
  }

  if (what === 'mcp') {
    if (!id && m === 'GET') return send(200, mcpConnectInfo(db, req.socket.localPort));
    // El código solo se devuelve aquí, una vez. No se registra en ninguna parte (solo su huella en la base de datos).
    if (id === 'token' && m === 'POST') return send(200, { token: createMcpToken(db, who), ...mcpConnectInfo(db, req.socket.localPort) });
    if (id === 'token' && m === 'DELETE') return send(200, { revoked: revokeMcpToken(db, who), ...mcpConnectInfo(db, req.socket.localPort) });
  }

  throw new h.HttpError(404, 'Ruta no encontrada');
}
