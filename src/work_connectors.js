import { restrictMcp, getSettings } from './agent_settings.js';
import { findDesignHub } from './design_hub.js';
import { connectedSources } from './infra_sources.js';
import { accessOf, isNative, listMcp, mcpEnabled, mcpOf, toolsOf } from './mcp/registry.js';

/**
 * Conectores por proyecto de trabajo.
 *
 * Hoy cada agente usa los conectores que su ficha de Cerebro le deja (settings.tools: null = todos los activos del proyecto).
 * El proyecto de trabajo puede ESTRECHAR eso: work_projects.connectors guarda la lista de conectores que usan los agentes
 * mientras trabajan en este encargo (NULL = sin acotar). La regla es una intersección: lo que un agente puede usar en este
 * proyecto = lo que su ficha le permite Y lo que el proyecto elige. Elegir un conector nunca da a un agente lo que no tenía.
 *
 * Se cumple en el runner (src/runner.js): después de quitar lo que la ficha del agente no permite, restrictMcpToWork quita lo
 * que el proyecto no eligió, tanto de lo que el agente usa directamente como de lo que solo puede proponer (los cambios se
 * siguen proponiendo y aprobando como siempre: la selección no los salta).
 */

export class ConnectorsError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

const parse = (t, fallback) => { try { return JSON.parse(t); } catch { return fallback; } };

/** Los ids elegidos para el proyecto de trabajo, o null si no se ha acotado. */
export function workConnectorIds(db, workId) {
  if (!workId) return null;
  const raw = db.prepare('SELECT connectors FROM work_projects WHERE id = ?').get(workId)?.connectors;
  if (raw == null) return null;
  const list = parse(raw, null);
  return Array.isArray(list) ? list.map(String) : null;
}

/** Las claves «conector:herramienta» que el proyecto deja usar (null = sin acotar). */
export function workToolKeys(db, workId) {
  const ids = workConnectorIds(db, workId);
  if (!ids) return null;
  return ids.flatMap((id) => toolsOf(db, id).filter((t) => t.policy !== 'off').map((t) => `${id}:${t.name}`));
}

/** El acceso (mcp de un run) estrechado a los conectores del proyecto. Sin selección, el mismo objeto. */
export function restrictMcpToWork(db, mcp, workId) {
  const keys = workToolKeys(db, workId);
  if (!keys || !mcp) return mcp;
  return restrictMcp(mcp, { tools: keys });
}

/** Lo que el agente solo puede proponer (catálogo de cambios), también acotado por el proyecto. */
export function restrictProposableToWork(db, proposable, workId) {
  const ids = workConnectorIds(db, workId);
  if (!ids || !Array.isArray(proposable)) return proposable;
  const allow = new Set(ids);
  return proposable.filter((c) => allow.has(c.id));
}

/** Elige los conectores del proyecto (ids) o quita la selección (null). Solo ids de conectores que el proyecto ve. */
export function setWorkConnectors(db, workId, ids, { now = Date.now() } = {}) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  if (!w) throw new ConnectorsError('Proyecto no encontrado', 404);
  let value = null;
  if (ids !== null && ids !== undefined) {
    if (!Array.isArray(ids)) throw new ConnectorsError('connectors debe ser una lista de ids o null');
    const visible = new Map(visibleConnectors(db, w.project_id).map((c) => [c.id, c]));
    const bad = ids.filter((id) => !visible.has(String(id)));
    if (bad.length) throw new ConnectorsError('Hay conectores que este proyecto no ve', 400);
    value = JSON.stringify([...new Set(ids.map(String))]);
  }
  db.prepare('UPDATE work_projects SET connectors = ?, updated_at = ? WHERE id = ?').run(value, now, workId);
  return workConnectorIds(db, workId);
}

const visibleConnectors = (db, projectId) => listMcp(db).filter((c) => c.scope === 'shared' || c.project_id === projectId);

const TEXT_RECOMMEND = /migraci|dise[ñn]|infra|servidor|red(es)?\b|backup|entra|directorio|active directory|cmdb|monitor|zabbix|identidad|cloud|nube|intune|correo/i;

/**
 * Todos los conectores que ve el proyecto con su estado, si el proyecto los usa, cuáles se recomiendan y la matriz de acceso
 * efectivo por agente (de solo lectura): ok, bloqueado por la ficha del agente, bloqueado por la selección del proyecto o apagado.
 */
export function workConnectorsView(db, workId) {
  const w = db.prepare('SELECT * FROM work_projects WHERE id = ?').get(workId);
  if (!w) throw new ConnectorsError('Proyecto no encontrado', 404);
  const selected = workConnectorIds(db, workId);
  const sel = selected ? new Set(selected) : null;
  const text = [w.name, w.goal, ...db.prepare('SELECT title FROM tickets WHERE work_id = ? AND parent_id IS NULL').all(workId).map((t) => t.title)].join(' ');
  const wanted = TEXT_RECOMMEND.test(text);
  const hub = (() => { try { return findDesignHub(db, { projectId: w.project_id }); } catch { return null; } })();
  const infra = (() => { try { return connectedSources(db, { projectId: w.project_id }); } catch { return []; } })();
  const recommend = new Map();
  if (hub?.usable && wanted) recommend.set(hub.id, 'Herramienta de migración: donde se diseña lo que sale de este encargo');
  for (const s of infra) if (wanted && !recommend.has(s.id)) recommend.set(s.id, `${s.short}: fuente de infraestructura para contrastar datos`);

  const items = visibleConnectors(db, w.project_id).map((c) => {
    const tools = toolsOf(db, c.id);
    const a = accessOf(c, tools);
    const m = mcpOf(c);
    const expired = !!m.auth_error;
    const state = !a.usable ? 'off' : expired ? 'expired' : 'connected';
    return {
      id: c.id, name: c.name, scope: c.scope, native: isNative(c), enabled: !!c.enabled,
      state, state_label: state === 'off' ? (a.reason || 'Apagado') : state === 'expired' ? 'Su conexión ha caducado' : 'Conectado',
      mode: a.change > 0 ? 'write' : 'read', mode_label: a.change > 0 ? 'Lectura y cambios (con aprobación)' : 'Solo lectura',
      tools: tools.length, selected: sel ? sel.has(c.id) : state !== 'off', usable: a.usable,
      recommended: recommend.has(c.id), recommended_why: recommend.get(c.id) ?? '',
    };
  });

  // Matriz de acceso efectivo: agentes del proyecto × conectores.
  const agentIds = [...new Set([w.lead_agent_id, ...db.prepare('SELECT DISTINCT assignee_id AS a FROM tickets WHERE work_id = ? AND assignee_id IS NOT NULL').all(workId).map((r) => r.a)].filter(Boolean))];
  const names = new Map(db.prepare('SELECT id, name FROM agents').all().map((a) => [a.id, a.name]));
  const matrix = agentIds.map((agentId) => {
    const s = getSettings(db, agentId);
    const cells = Object.fromEntries(items.map((c) => {
      const agentOk = !Array.isArray(s.tools) || s.tools.some((k) => String(k).startsWith(`${c.id}:`));
      const projectOk = !sel || sel.has(c.id);
      const cell = !c.usable ? 'off' : !agentOk ? 'agent' : !projectOk ? 'project' : 'ok';
      return [c.id, cell];
    }));
    return { agent_id: agentId, name: names.get(agentId) ?? agentId, cells };
  });
  return {
    selected, narrowed: !!selected, integrations_enabled: mcpEnabled(), items, matrix,
    rule: 'La selección del proyecto solo estrecha: un agente usa un conector aquí si su ficha de Cerebro se lo permite y el proyecto lo ha elegido. Los cambios en sistemas siguen proponiéndose y aprobándose como siempre.',
  };
}
