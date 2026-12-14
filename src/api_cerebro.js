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
import { setSkillMode, attachedSkills, hasOnDemand } from './skill_docs.js';
import { activateVersion, discardDraft, draftView, saveDraft, targetOf, undoActivation } from './cerebro_drafts.js';
import { getImproveSettings, getSettings, isDefault, restoreSettings, saveSettings, setImproveSettings, settingsDetail } from './agent_settings.js';
import { ENSAYO_MAX_USD, DAY_MAX_USD, caseFromRun, caseFromTicket, caseFromWatchItem, getCase, getEnsayo, listCases, listEnsayos, prepareEnsayo, setCaseStatus, startEnsayo, versionMetrics } from './cerebro_evals.js';
import { agentMap, fullPrompt } from './cerebro_map.js';
import { listMcp, toolsOf } from './mcp/registry.js';
import { skillReadCount } from './cerebro.js';
import { DESIGN_AGENTS, findDesignHub, hubAllowedBy } from './design_hub.js';
import { INFRA_AGENTS, INFRA_SOURCES, SOURCE_IDS, findInfraSources, sourceAllowedBy } from './infra_sources.js';
import { dirname, resolve } from 'node:path';
import { MCP_PATHS, connectClaudeDesktop, desktopConfigFile, desktopStatus, tokenFileFor } from './claude_desktop.js';
import { groupTokenStatus, revokeGroupToken } from './mcp_tokens.js';
import { HABILIDADES_TOOLS } from './habilidades_mcp.js';

/** Lo que el mapa añade a cada entrada desde la base real: instrucciones, habilidades, herramientas y ajustes. */
export function mapExtras(db) {
  const connectors = listMcp(db).filter((c) => c.enabled).map((c) => ({ id: c.id, name: c.name, tools: toolsOf(db, c.id).filter((t) => t.policy !== 'off').length }));
  const agents = new Map(listAgents(db).map((a) => [a.id, a]));
  let hub = null;
  try { hub = findDesignHub(db); } catch { hub = null; }
  let infra = {};
  try { infra = findInfraSources(db); } catch { infra = {}; }
  return (e) => {
    const a = e.agent_id ? agents.get(e.agent_id) : null;
    const skills = e.agent_id ? attachedSkills(db, e.agent_id).map((s) => ({ id: s.id, title: s.title, mode: s.mode, reads: skillReadCount(db, s.id, e.agent_id) })) : [];
    const s = e.settings_key ? getSettings(db, e.settings_key) : null;
    const usesTools = ['ticket', 'chat', 'watch'].includes(e.kind);
    return {
      instructions: a ? { agent_id: a.id, editable: a.editable, customized: a.customized, not_editable_reason: a.not_editable_reason } : null,
      skills,
      tools: usesTools ? {
        connectors: connectors.map((c) => ({ ...c, allowed: s?.tools && !(Array.isArray(s.known) && !s.known.includes(c.id)) ? s.tools.filter((k) => k.startsWith(`${c.id}:`)).length : c.tools })),
        restricted: !!s?.tools, skills_tool: !!(e.agent_id && hasOnDemand(db, e.agent_id)), write_rule: e.kind === 'watch' ? 'Solo consulta' : 'Los cambios necesitan aprobación',
      } : null,
      settings: s ? { ...s, is_default: isDefault(s) } : null,
      // El hub de diseño: a quién afecta (los que diseñan y el chat), si está conectado y si sus ajustes le dejan usarlo.
      design_hub: (e.kind === 'chat' || (e.kind === 'ticket' && DESIGN_AGENTS.includes(e.agent_id))) ? {
        connected: !!hub?.usable, name: hub?.name ?? null, channels: hub?.channels ?? [], reason: hub?.reason ?? 'No está en Integraciones',
        ...hubAllowedBy(db, hub, s), skill: skills.find((k) => k.id === 'hab-hub-diseno')?.mode ?? null, target: e.settings_key,
      } : null,
      // Las fuentes de infraestructura: a quién afectan (los que observan y el chat), cuáles hay y si sus ajustes le dejan usarlas.
      infra_sources: (e.kind === 'chat' || (e.kind === 'ticket' && INFRA_AGENTS.includes(e.agent_id))) ? {
        sources: SOURCE_IDS.map((id) => ({ id, label: INFRA_SOURCES[id].label, main: id === 'cmdb', present: !!infra[id], connected: !!infra[id]?.usable, allowed: !!infra[id]?.usable && sourceAllowedBy(db, infra[id], s), name: infra[id]?.name ?? null, reason: infra[id]?.reason ?? 'No está en Integraciones' })),
        skill: skills.find((k) => k.id === 'hab-infra-cliente')?.mode ?? null,
      } : null,
    };
  };
}

export const CEREBRO_MCP_PATH = '/mcp/cerebro';

/** Lo que enseña la tarjeta «Conectar con Claude Desktop» (rutas y estado; nunca el código). */
export function desktopInfo(db, port, env = process.env, grupo = 'habilidades') {
  const url = `http://127.0.0.1:${port}${MCP_PATHS[grupo]}`;
  const dataDir = dirname(resolve(env.TEAMIT_DB ?? 'data/teamit.db'));
  const configFile = desktopConfigFile({ env });
  return {
    url, data_dir: dataDir, config_file: configFile, token: groupTokenStatus(db, grupo),
    ...desktopStatus({ grupo, configFile, url, tokenFile: tokenFileFor(dataDir, grupo) }),
    tools: HABILIDADES_TOOLS.map((t) => ({ name: t.name, writes: /ESCRIBE|BORRADOR|Activa/.test(t.description) })),
  };
}

/** Lo que se enseña en «Conectar con Claude» (el código va aparte y solo una vez). */
export function mcpConnectInfo(db, port) {
  const url = `http://127.0.0.1:${port}${CEREBRO_MCP_PATH}`;
  return { url, ...mcpTokenStatus(db) };
}

export async function cerebroApi({ db, runtime, req, res, user, parts, env = process.env, h }) {
  // Las rutas llegan sin decodificar: las entradas del mapa llevan «:» (agente:sysadmin) y la UI las codifica.
  const dec = (s) => { try { return s == null ? s : decodeURIComponent(s); } catch { return s; } };
  const [resource, what, id, sub, extra] = parts.map(dec);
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
      areas: AREAS, lock_reasons: LOCK_REASONS, limits: { prompt: MAX_PROMPT_CHARS, skill_body: SKILL_MAX_BODY, skills_per_agent: SKILL_MAX_PER_AGENT, improve_usd: getImproveSettings(db).max_usd, ensayo_usd: ENSAYO_MAX_USD, day_usd: DAY_MAX_USD },
      improve: getImproveSettings(db),
      prompts: listPrompts(db), agents: listAgents(db), skills: listSkillDocs(db),
      tool_requests: (() => { try { return db.prepare("SELECT COUNT(*) AS n FROM tool_requests WHERE status = 'nueva'").get().n; } catch { return 0; } })(),
    });
  }

  if (what === 'prompts' && id) {
    if (!sub && m === 'GET') return send(200, await run(() => promptDetail(db, id)));
    if (!sub && m === 'PUT') { const b = await body(); return send(200, await run(() => savePrompt(db, id, b.text, who, { note: b.note }))); }
    if (sub === 'restore' && m === 'POST') { const b = await body(); return send(200, await run(() => restorePrompt(db, id, who, { versionId: b.version_id ?? null }))); }
    if (sub === 'test' && m === 'POST') { const b = await body(); return send(200, await run(() => renderPrompt(db, id, { text: b.text ?? null, vars: b.vars ?? {} }))); }
    if (sub === 'diff' && m === 'POST') { const b = await body(); return send(200, { diff: diffText(String(b.from ?? ''), String(b.to ?? '')) }); }
  }

  const q = new URL(req.url, 'http://x').searchParams;

  if (what === 'map') {
    if (!id && m === 'GET') return send(200, await run(() => agentMap(db, mapExtras(db), { fresh: q.get('fresh') === '1' })));
    if (id && sub === 'full' && m === 'GET') {
      const full = await run(() => fullPrompt(db, id));
      if (!full) throw new h.HttpError(404, 'Esa entrada del mapa no existe');
      return send(200, full);
    }
  }

  if (what === 'settings' && id) {
    if (!sub && m === 'GET') return send(200, await run(() => settingsDetail(db, id, env)));
    if (!sub && m === 'PUT') { const b = await body(); return send(200, await run(() => saveSettings(db, id, b, who, { note: b.note, env }))); }
    if (sub === 'restore' && m === 'POST') { const b = await body(); return send(200, await run(() => restoreSettings(db, id, who, { versionId: b.version_id ?? null, env }))); }
  }
  if (what === 'improve-settings' && !id) {
    if (m === 'GET') return send(200, getImproveSettings(db));
    if (m === 'PUT') { const b = await body(); return send(200, await run(() => setImproveSettings(db, b, who))); }
  }

  // Borradores: guardar sin activar, activar (auditado) y deshacer la activación.
  if (what === 'drafts' && id && sub) {
    if (m === 'GET') return send(200, await run(() => draftView(db, targetOf(db, id, sub))));
    if (m === 'PUT') { const b = await body(); return send(200, await run(() => saveDraft(db, id, sub, b.kind === 'skill' || id === 'skill' ? (b.doc ?? b.text) : b.text, who, { note: b.note }))); }
    if (m === 'DELETE') return send(200, await run(() => discardDraft(db, id, sub, who)));
  }
  if (what === 'activate' && id && sub && m === 'POST') { const b = await body(); return send(200, await run(() => activateVersion(db, id, sub, b.version_id, who, { note: b.note }))); }
  if (what === 'undo-activation' && id && sub && m === 'POST') return send(200, await run(() => undoActivation(db, id, sub, who)));

  // Casos de prueba.
  if (what === 'cases') {
    if (!id && m === 'GET') return send(200, { cases: listCases(db, { status: q.get('status') || null }) });
    if (id === 'candidates' && m === 'GET') {
      const avisos = db.prepare(`SELECT w.id, w.title, w.status, w.created_at, (SELECT name FROM watches WHERE id = w.watch_id) AS watch,
        EXISTS (SELECT 1 FROM run_captures c WHERE c.run_kind = 'watch' AND c.run_id = w.run_id) AS captured,
        EXISTS (SELECT 1 FROM cerebro_cases k WHERE k.source_type = 'aviso' AND k.source_id = w.id AND k.status = 'active') AS saved
        FROM watch_items w ORDER BY w.created_at DESC LIMIT 40`).all();
      const runs = db.prepare(`SELECT r.id, r.ticket_id, t.title, r.agent_id, r.status, r.outcome, r.started_at,
        EXISTS (SELECT 1 FROM run_captures c WHERE c.run_kind = 'ticket' AND c.run_id = r.id) AS captured,
        EXISTS (SELECT 1 FROM cerebro_cases k WHERE k.source_type = 'run' AND k.source_id = r.id AND k.status = 'active') AS saved
        FROM runs r JOIN tickets t ON t.id = r.ticket_id ORDER BY r.started_at DESC LIMIT 40`).all();
      return send(200, { avisos: avisos.map((a) => ({ ...a, captured: !!a.captured, saved: !!a.saved })), runs: runs.map((r) => ({ ...r, captured: !!r.captured, saved: !!r.saved })) });
    }
    if (!id && m === 'POST') {
      const b = await body();
      const from = { aviso: caseFromWatchItem, run: caseFromRun, ticket: caseFromTicket }[b.from];
      if (!from) throw new h.HttpError(400, 'Origen no válido: aviso, run o ticket');
      return send(201, await run(() => from(db, b.id, who)));
    }
    if (id && !sub && m === 'GET') return send(200, await run(() => getCase(db, id)));
    if (id && sub === 'status' && m === 'POST') { const b = await body(); return send(200, await run(() => setCaseStatus(db, id, b.status, who))); }
  }

  // Ensayos: primero la estimación; después, con el coste confirmado, se lanza (en segundo plano).
  if (what === 'ensayos') {
    if (id === 'estimate' && m === 'POST') { const b = await body(); return send(200, await run(() => prepareEnsayo(db, { kind: b.kind, id: b.id, caseIds: b.case_ids ?? null, judge: !!b.judge }, who))); }
    if (!id && m === 'POST') {
      const b = await body();
      const r = await run(() => startEnsayo(db, runtime, { kind: b.kind, id: b.id, caseIds: b.case_ids ?? null, judge: !!b.judge, confirmUsd: b.confirm_usd }, who, { env }));
      return send(202, { id: r.id, est_usd: r.est_usd });
    }
    if (!id && m === 'GET') return send(200, { ensayos: listEnsayos(db, q.get('target') || null), cap_usd: ENSAYO_MAX_USD, day_cap_usd: DAY_MAX_USD });
    if (id && m === 'GET') return send(200, await run(() => getEnsayo(db, id)));
  }

  if (what === 'metrics' && id && sub && m === 'GET') return send(200, await run(() => versionMetrics(db, id, sub)));

  if (what === 'agents' && id) {
    if (sub === 'skills' && extra && m === 'PUT') { const b = await body(); return send(200, { skills: await run(() => setSkillMode(db, id, extra, b.mode, who)) }); }
    if (!sub && m === 'GET') return send(200, await run(() => agentDetail(db, id)));
    if (!sub && m === 'PUT') { const b = await body(); return send(200, await run(() => saveAgentInstructions(db, id, b.text, who, { note: b.note }))); }
    if (sub === 'restore' && m === 'POST') { const b = await body(); return send(200, await run(() => restoreAgentInstructions(db, id, who, { versionId: b.version_id ?? null }))); }
    if (sub === 'skills' && !extra && m === 'POST') { const b = await body(); return send(200, { skills: await run(() => attachSkill(db, id, b.skill_id, who, { mode: b.mode ?? 'demanda' })) }); }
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
    // «Teamit · Habilidades» en Claude Desktop: el estado, conectar (código nuevo en su fichero + entrada del puente) y revocar.
    // El código nunca sale de aquí: ni en la respuesta ni en los registros.
    if (id === 'desktop') {
      const grupo = 'habilidades';
      const info = () => desktopInfo(db, req.socket.localPort, env, grupo);
      if (m === 'GET') return send(200, await run(async () => info()));
      if (m === 'POST') {
        const b = await body();
        if (b.grupo && b.grupo !== grupo) throw new h.HttpError(400, 'Grupo desconocido');
        const i = await run(async () => info());
        const r = await run(async () => connectClaudeDesktop(db, { grupo, who, url: i.url, dataDir: i.data_dir, configFile: i.config_file }));
        return send(200, { result: r, ...info() });
      }
      if (m === 'DELETE') return send(200, { revoked: revokeGroupToken(db, grupo, who), ...info() });
    }
  }

  throw new h.HttpError(404, 'Ruta no encontrada');
}
