import { availableConnectors } from './connectors.js';
import { norm } from './protocol.js';

/**
 * Grafo de conocimiento para visualizar: proyecto, agentes (organigrama), habilidades, conectores y memoria.
 * Las aristas guardadas (memoria<->memoria) se combinan con las derivadas (autor, etiquetas que coinciden con
 * una habilidad o con un conector, organigrama).
 */
export function buildGraph(db, { projectId = null, maxMemories = 150 } = {}) {
  const nodes = [];
  const edges = [];
  const ids = new Set();
  const addNode = (n) => { if (!ids.has(n.id)) { ids.add(n.id); nodes.push(n); } };
  const addEdge = (from, to, relation, weight = 1) => { if (ids.has(from) && ids.has(to)) edges.push({ from, to, relation, weight }); };

  if (projectId) {
    const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
    if (p) addNode({ id: `project:${p.id}`, type: 'project', label: p.name });
  }
  const agents = db.prepare('SELECT * FROM agents WHERE retired_at IS NULL ORDER BY created_at').all();
  for (const a of agents) addNode({ id: `agent:${a.id}`, type: 'agent', label: a.name, kind: a.kind });
  for (const a of agents) if (a.manager_id) addEdge(`agent:${a.id}`, `agent:${a.manager_id}`, 'reporta a');

  const skills = db.prepare('SELECT * FROM agent_skills').all().filter((s) => ids.has(`agent:${s.agent_id}`));
  for (const s of skills) {
    addNode({ id: `skill:${s.skill}`, type: 'skill', label: s.skill });
    addEdge(`agent:${s.agent_id}`, `skill:${s.skill}`, 'domina', s.level);
  }

  const connectors = projectId
    ? availableConnectors(db, projectId)
    : db.prepare('SELECT * FROM connectors WHERE enabled = 1').all().map((c) => ({ ...c, config: {} }));
  for (const c of connectors) {
    addNode({ id: `connector:${c.id}`, type: 'connector', label: c.name, scope: c.scope });
    if (projectId) addEdge(`project:${projectId}`, `connector:${c.id}`, 'usa');
  }

  const mem = db
    .prepare("SELECT * FROM memory_nodes WHERE status = 'active' AND (? IS NULL OR scope = 'global' OR project_id = ?) ORDER BY confidence DESC, updated_at DESC LIMIT ?")
    .all(projectId, projectId, maxMemories);
  for (const m of mem) {
    addNode({ id: `memory:${m.id}`, type: 'memory', label: m.title, kind: m.kind, scope: m.scope, confidence: m.confidence });
    if (ids.has(`agent:${m.author}`)) addEdge(`memory:${m.id}`, `agent:${m.author}`, 'aprendio');
    for (const tag of JSON.parse(m.tags)) {
      if (ids.has(`skill:${tag}`)) addEdge(`memory:${m.id}`, `skill:${tag}`, 'sobre');
      for (const c of connectors) if (norm(c.name) === tag) addEdge(`memory:${m.id}`, `connector:${c.id}`, 'sobre');
    }
  }
  const stored = db.prepare('SELECT * FROM memory_edges').all();
  for (const e of stored) addEdge(`memory:${e.from_id}`, `memory:${e.to_id}`, e.relation, e.weight);
  return { nodes, edges };
}
