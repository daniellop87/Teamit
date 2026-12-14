import { listMcp, mcpOf } from './registry.js';

/**
 * Enlaces web de los sistemas conectados: cómo se abre en el navegador un elemento (una incidencia, un proyecto…) a
 * partir de su id. Se guardan en cada integración (mcp.web_links = {tipo: 'https://…/{id}'}) y se dan a los agentes
 * para que, al hablar de algo, pongan el enlace que lleva directamente a ello.
 */
export const ORIGINS = {
  outlook: 'Outlook', teams: 'Teams', calendario: 'Calendario', sharepoint: 'SharePoint', gestion: 'Gestión',
  cmdb: 'CMDB', bookstack: 'Docs', chat: 'Chat', otro: 'Otro',
};
export const normOrigin = (v) => {
  const k = String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
  if (ORIGINS[k]) return k;
  if (/outlook|correo|mail|email/.test(k)) return 'outlook';
  if (/teams|chatdeteams/.test(k)) return 'teams';
  if (/calendar/.test(k)) return 'calendario';
  if (/sharepoint|onedrive/.test(k)) return 'sharepoint';
  if (/gestion|ninja|ticket|incidencia/.test(k)) return 'gestion';
  if (/docs|bookstack/.test(k)) return 'bookstack';
  return k ? 'otro' : '';
};

/** Solo direcciones https completas, sin espacios ni comillas: se convierten en botones en la pantalla. */
export const cleanLink = (v) => {
  const s = String(v ?? '').trim();
  return /^https:\/\/[^\s"'<>]{4,500}$/.test(s) ? s : '';
};

/** Plantillas válidas: https y con {id}. */
export function validWebLinks(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw).slice(0, 12)) {
    const key = String(k).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30);
    const tpl = String(v ?? '').trim();
    if (key && /^https:\/\/[^\s"'<>]+\{id\}[^\s"'<>]*$/.test(tpl) && tpl.length <= 300) out[key] = tpl;
  }
  return out;
}

/** El tipo de enlace de una clave de plantilla o de un tipo de elemento (incidencia, proyecto, vela, tarea). */
export const gestionKind = (k) => {
  const s = String(k ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return /incid|ticket|tique/.test(s) ? 'ticket' : /proyect|project/.test(s) ? 'project' : /horizon|vela/.test(s) ? 'horizon' : /tarea|task/.test(s) ? 'task' : null;
};

/** Plantillas de enlace web de Gestión (Integraciones › enlaces) por tipo: { ticket, project, horizon, task }. */
export function gestionTemplates(db) {
  const out = {};
  for (const c of listMcp(db).filter((x) => x.enabled && /gesti/i.test(`${x.name} ${mcpOf(x).slug ?? ''}`))) {
    for (const [k, tpl] of Object.entries(validWebLinks(mcpOf(c).web_links))) {
      const kind = gestionKind(k);
      if (kind && !out[kind]) out[kind] = tpl;
    }
  }
  return out;
}

/** La dirección de un elemento de Gestión con la plantilla de su tipo, o '' si no hay plantilla o id. */
export function gestionItemUrl(tpls, kind, id) {
  const tpl = tpls?.[gestionKind(kind) ?? kind];
  const ref = String(id ?? '').replace(/^#/, '').trim();
  return tpl && /^[\w-]{1,40}$/.test(ref) ? tpl.replace('{id}', encodeURIComponent(ref)) : '';
}

/** Líneas para el prompt: cómo enlazar cada tipo de elemento de cada sistema activo. */
export function webLinkLines(db) {
  const lines = [];
  for (const c of listMcp(db).filter((x) => x.enabled)) {
    const links = validWebLinks(mcpOf(c).web_links);
    for (const [kind, tpl] of Object.entries(links)) lines.push(`- ${c.name}, ${kind}: ${tpl} (cambia {id} por su id)`);
  }
  return lines.length
    ? ['Enlaces web para abrir cada elemento en su sistema (úsalos siempre que hables de uno concreto):', ...lines,
      '- Un correo de Outlook: su enlace webLink, si la herramienta lo devuelve.']
    : ['Si una herramienta devuelve el enlace web de un elemento (p. ej. el webLink de un correo), úsalo para que la persona pueda abrirlo.'];
}
