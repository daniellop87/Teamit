// leer_habilidad en una ejecución: lo que se le entrega a Claude Code (un servidor MCP propio de Teamit, como el Navegador:
// se une a la configuración de conectores con withSkills) y, al acabar, las lecturas que hizo el agente (skill_reads).
//
// Es la forma limpia que ya usa Teamit para darle a un agente sus herramientas propias: un servidor stdio que arranca
// Claude Code (`--mcp-config` + `--allowedTools`), sin acceso a la base de datos ni a la red, con la configuración en un
// fichero de esa ejecución que se borra al terminar. Solo lleva las habilidades asignadas al agente.
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SERVER_NAME, SERVER_PATH, TOOL_DEF, TOOL_NAME } from './mcp/skills_server.js';
import { defTokens } from './mcp/native.js';
import { SKILL_MAX_BODY, SKILL_TOOL, attachedSkills, skillVersionId } from './skill_docs.js';

export const SKILLS_CONNECTOR_ID = 'teamit-habilidades';
export const SKILLS_CONNECTOR_NAME = 'Habilidades (Teamit)';

/**
 * Prepara leer_habilidad para una ejecución. null si el agente no tiene ninguna habilidad «bajo demanda».
 * { server, allowedTools, index, est_tokens, trace, skills, ingest(db), cleanup() }
 */
export function skillsForRun(db, agent, { runKind, runId }) {
  const list = attachedSkills(db, agent?.id).filter((s) => s.mode !== 'siempre');
  if (!list.length) return null;
  const dir = mkdtempSync(join(tmpdir(), 'teamit-hab-'));
  try { chmodSync(dir, 0o700); } catch { /* Windows */ }
  const skills = list.map((s) => ({ id: s.id, title: s.title, when_to_use: s.when_to_use, body: String(s.body).slice(0, SKILL_MAX_BODY), version: skillVersionId(db, s.id) }));
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ trace: dir, skills }), { mode: 0o600 });
  return {
    server: { command: process.execPath, args: [SERVER_PATH, configFile], env: {} },
    allowedTools: [SKILL_TOOL],
    index: new Map([[SKILL_TOOL, { connector_id: SKILLS_CONNECTOR_ID, connector_name: SKILLS_CONNECTOR_NAME, tool: TOOL_NAME, write: false }]]),
    // Cuenta en el presupuesto de herramientas como una consulta barata (su definición es muy corta).
    est_tokens: defTokens({ name: TOOL_DEF.name, description: TOOL_DEF.description, input_schema: TOOL_DEF.inputSchema }),
    trace: dir,
    skills,
    /** Guarda las lecturas (una fila por lectura) y devuelve [{ skill_id, version_id }] de las que encontró. */
    ingest: (target) => ingestSkillReads(target ?? db, { dir, runKind, runId, agentId: agent.id }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Lee <dir>/lecturas.jsonl y guarda cada lectura. Devuelve las encontradas. */
export function ingestSkillReads(db, { dir, runKind, runId, agentId }) {
  const file = join(dir, 'lecturas.jsonl');
  if (!existsSync(file)) return [];
  const out = [];
  const ins = db.prepare('INSERT INTO skill_reads (id, run_kind, run_id, agent_id, skill_id, version_id, found, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const line of readFileSync(file, 'utf8').split('\n').slice(0, 500)) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const skill = typeof r.skill_id === 'string' ? r.skill_id.slice(0, 80) : '';
    ins.run(randomUUID(), runKind, String(runId), agentId, skill || `?${String(r.asked ?? '').slice(0, 60)}`, r.version ?? null, r.found ? 1 : 0, Number(r.at) || Date.now());
    if (r.found && skill) out.push({ skill_id: skill, version_id: r.version ?? null });
  }
  return out;
}

/**
 * Une leer_habilidad a la configuración de conectores nativos que se le pasa a Claude Code (puede no haber ninguno).
 * Con own = false, cerrar la configuración no borra las habilidades (quien las creó las guarda y las cierra él: el chat
 * puede rehacer la lista de conectores a mitad de turno).
 */
export function withSkills(mcp, skills, { own = true } = {}) {
  if (!skills?.server) return mcp;
  const base = mcp ?? { config: '{"mcpServers":{}}', strict: true, allowedTools: [], env: {}, servers: [], index: new Map(), skipped: [], writes: false, est_tokens: 0, redact: (t) => t, cleanup: () => {} };
  const config = JSON.parse(base.config);
  config.mcpServers[SERVER_NAME] = skills.server;
  return {
    ...base,
    config: JSON.stringify(config),
    allowedTools: [...base.allowedTools, ...skills.allowedTools],
    index: new Map([...base.index, ...skills.index]),
    est_tokens: Number(base.est_tokens ?? 0) + skills.est_tokens,
    skills,
    cleanup: () => { base.cleanup(); if (own) skills.cleanup(); },
  };
}

/** Lo que se lleva una ejecución de sus habilidades para las métricas: las «siempre» que recibió y las que leyó. */
export function skillVersionsUsed(db, agentId, reads = []) {
  const out = {};
  for (const s of attachedSkills(db, agentId)) if (s.mode === 'siempre') out[s.id] = skillVersionId(db, s.id) ?? 'f';
  for (const r of reads) out[r.skill_id] = r.version_id ?? 'f';
  return out;
}
