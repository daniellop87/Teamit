// Lo que le falta a un proyecto de trabajo para no ir a ciegas: los conectores que su encargo necesita (el hub de diseño en
// un estudio o diseño; la CMDB cuando hay que mirar la infraestructura del cliente) y, si están, las consultas del hub que
// siguen pidiendo aprobación. Sale en Resumen › «Qué depende de ti» con su arreglo de un clic, y mientras falte algo que
// bloquea, el proyecto no se relanza (iría a ciegas, como pasó con Agora).
import { allowHubReads, findDesignHub, isDesignRequest } from './design_hub.js';
import { findInfraSources, routeTopic } from './infra_sources.js';
import { setMcpEnabled } from './mcp/registry.js';
import { WorkError } from './work.js';

const INTEGRACIONES = '#/integraciones';

/**
 * [{ id, kind: 'conector', connector, title, detail, blocking, fix: 'import'|'enable'|'allow_reads', label, link, connector_id, tools }]
 */
export function connectorNeeds(db, w) {
  const text = `${w?.name ?? ''} ${w?.goal ?? ''}`;
  const design = isDesignRequest(text);
  const infra = design || routeTopic(text).length > 0;
  const out = [];
  if (design) {
    let hub = null;
    try { hub = findDesignHub(db, { projectId: w.project_id }); } catch { hub = null; }
    if (!hub) {
      out.push({ id: 'hub:import', connector: 'Diseñador de Migración IT', blocking: true, fix: 'import', label: 'Importarlo en Integraciones', link: INTEGRACIONES,
        title: 'Falta conectar el Diseñador de Migración IT',
        detail: 'Este encargo es un estudio o diseño y el entregable es el diseño en el hub. Sin él, el equipo diseñaría a ciegas. Impórtalo de Claude Desktop en Integraciones y lista sus herramientas.' });
    } else if (!hub.usable) {
      out.push({ id: `hub:enable:${hub.id}`, connector: hub.name, connector_id: hub.id, blocking: true, fix: hub.enabled ? 'import' : 'enable', label: hub.enabled ? 'Revisarlo en Integraciones' : 'Activarlo', link: INTEGRACIONES,
        title: `El Diseñador de Migración IT no se puede usar: ${String(hub.reason || 'está apagado').toLowerCase()}`,
        detail: 'El entregable de este encargo es el diseño en el hub.' });
    } else if (hub.reads_pending.length) {
      out.push({ id: `hub:reads:${hub.id}`, connector: hub.name, connector_id: hub.id, blocking: false, fix: 'allow_reads', label: 'Dejarlas como consulta', tools: hub.reads_pending,
        title: `${hub.reads_pending.length} consultas del hub siguen pidiendo aprobación`,
        detail: `Solo leen (${hub.reads_pending.slice(0, 4).join(', ')}${hub.reads_pending.length > 4 ? '…' : ''}). Déjalas como consulta para que el equipo pueda revisar los huecos y el resumen del diseño sin esperar.` });
    }
  }
  if (infra) {
    let found = {};
    try { found = findInfraSources(db, { projectId: w.project_id }); } catch { found = {}; }
    const cmdb = found.cmdb;
    if (!cmdb) {
      out.push({ id: 'cmdb:import', connector: 'Bandit CMDB', blocking: true, fix: 'import', label: 'Importarla en Integraciones', link: INTEGRACIONES,
        title: 'Falta conectar la CMDB',
        detail: 'Es la fuente de los equipos, servidores y datos de Microsoft 365 del cliente. Sin ella el equipo no puede leer el estado actual.' });
    } else if (!cmdb.usable) {
      out.push({ id: `cmdb:enable:${cmdb.id}`, connector: cmdb.name, connector_id: cmdb.id, blocking: true, fix: cmdb.enabled ? 'import' : 'enable', label: cmdb.enabled ? 'Revisarla en Integraciones' : 'Activarla', link: INTEGRACIONES,
        title: `La CMDB no se puede usar: ${String(cmdb.reason || 'está apagada').toLowerCase()}`,
        detail: 'Es la fuente de los equipos, servidores y datos de Microsoft 365 del cliente.' });
    }
  }
  return out.map((n) => ({ kind: 'conector', ...n }));
}

/** ¿Iría a ciegas? Lo que bloquea relanzar el proyecto (vacío = se puede). */
export const blindNeeds = (db, w) => connectorNeeds(db, w).filter((n) => n.blocking);

/** El arreglo de un clic de una necesidad. Importar no se hace desde aquí: lleva a Integraciones. */
export function fixNeed(db, w, needId, { user }) {
  const need = connectorNeeds(db, w).find((n) => n.id === needId);
  if (!need) throw new WorkError('Ya no hace falta', 404);
  if (user?.role !== 'admin') throw new WorkError('Solo un administrador puede cambiar las integraciones', 403);
  const actor = `user:${user.username}`;
  if (need.fix === 'enable') { setMcpEnabled(db, need.connector_id, true, actor); return { done: 'enabled', need }; }
  if (need.fix === 'allow_reads') { const r = allowHubReads(db, { actor }); return { done: 'allowed', changed: r.changed, need }; }
  return { done: 'link', link: need.link, need };
}
