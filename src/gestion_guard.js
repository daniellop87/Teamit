// Barreras duras que no dependen de ninguna regla, autonomía ni ajuste:
//   1. En Gestión (tickets, tareas, proyectos, velas…) solo se escribe con su conector y después del clic de una persona.
//      Nada que actúe solo (la autonomía del proyecto, una regla «siempre», un plan aprobado, «preparar equipo», el IT Manager
//      con una regla «lo hace y me informa») puede hacer una escritura en Gestión. Leer sí.
//   2. Ningún cambio sale con un marcador sin resolver en sus argumentos («<tecnico_id Victor Alonso>», «{{organizacion}}»):
//      el agente tiene que resolver el id antes con las herramientas de lectura (empezar_aqui, listar_asignables…).

/** ¿Es el conector de Gestión? (por su nombre o su slug). */
export const isGestionConnector = (c) => /gesti[oó]n/i.test(`${c?.name ?? ''} ${c?.slug ?? ''} ${c?.connector_name ?? ''}`);

// Lo que en Gestión solo lee: la guía, quién soy, listar, ver, buscar y descargar.
const GESTION_READ = /^(empezar_aqui|quien_soy|listar_[a-z0-9_]+|ver_[a-z0-9_]+|buscar_[a-z0-9_]+|descargar_[a-z0-9_]+|horas_[a-z0-9_]+|incidencias_[a-z0-9_]+)$/;
export const isGestionReadTool = (name) => GESTION_READ.test(String(name ?? ''));

/** ¿Es una escritura en Gestión? connector = fila de connectors (o { name }); tool = nombre de la herramienta. */
export const isGestionWrite = (connector, tool) => isGestionConnector(connector) && !isGestionReadTool(tool);

/**
 * ¿Es una persona quien decide? Lo que actúa solo se identifica así: la autonomía (`autonomía`), una regla recordada
 * (`regla:<id>`), un plan aprobado que sigue por conectores (`plan-<id>`), el sistema o un agente.
 */
export function isPersonUser(user) {
  if (!user || !user.username) return false;
  const u = String(user.username);
  const id = String(user.id ?? '');
  if (/^(autonom[ií]a|system|sistema|teamit)$/i.test(u) || id === 'autonomia') return false;
  if (/^regla[:-]/i.test(u) || /^regla-/.test(id)) return false;
  if (/^plan-/.test(id) || /\(plan aprobado\)$/.test(u)) return false;
  if (/^(agent|agente):/i.test(u) || /^(agent|agente):/i.test(id) || user.agent === true) return false;
  return true;
}

export class GestionGuardError extends Error {
  constructor(message, status = 403) { super(message); this.status = status; this.code = 'gestion_confirm'; }
}

export const GESTION_CONFIRM_TEXT = 'En Gestión solo se escribe con la confirmación de una persona: este cambio queda pendiente de tu clic.';

/** Lanza si es una escritura en Gestión que no decide una persona. */
export function assertGestionConfirmed(connector, tool, user) {
  if (isGestionWrite(connector, tool) && !isPersonUser(user)) throw new GestionGuardError(GESTION_CONFIRM_TEXT);
}

/* ---------------------------------------------------------------- marcadores sin resolver */

// «<tecnico_id Victor Alonso>», «<id de la organización>», «{{organizacion}}», «[ID_TECNICO]». No cuenta el HTML corriente.
const HTML = /^\/?(b|i|u|p|br|hr|ul|ol|li|strong|em|a|code|pre|h[1-6]|div|span|table|thead|tbody|tr|td|th|img|blockquote|sub|sup|small)(\s[^>]*)?\/?$/i;
const ANGLE = /<([^<>\n]{2,80})>/g;
const MUSTACHE = /\{\{\s*[^{}\n]{1,60}\s*\}\}/;
const BRACKET = /^\[(?:[A-Z_ ]*ID[A-Z_ ]*|[a-z_]*id[a-z_]*)\]$/;

/** Los marcadores sin resolver de unos argumentos (de cualquier profundidad). [] si no hay ninguno. */
export function findPlaceholders(args, { max = 5 } = {}) {
  const out = [];
  const visit = (v, depth = 0) => {
    if (out.length >= max || depth > 6) return;
    if (typeof v === 'string') {
      for (const m of v.matchAll(ANGLE)) if (!HTML.test(m[1].trim())) { out.push(m[0]); if (out.length >= max) return; }
      const mu = MUSTACHE.exec(v);
      if (mu) out.push(mu[0]);
      if (BRACKET.test(v.trim())) out.push(v.trim());
    } else if (Array.isArray(v)) v.forEach((x) => visit(x, depth + 1));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => visit(x, depth + 1));
  };
  visit(args);
  return [...new Set(out)];
}

export class PlaceholderError extends Error {
  constructor(found) {
    super(`Argumentos con marcadores sin resolver (${found.join(', ')}): resuelve cada id con las herramientas de lectura (empezar_aqui, listar_asignables, listar_organizaciones…) antes de proponer el cambio.`);
    this.status = 422; this.code = 'placeholder'; this.found = found;
  }
}

/** Lanza si los argumentos llevan marcadores sin resolver. */
export function assertNoPlaceholders(args) {
  const found = findPlaceholders(args);
  if (found.length) throw new PlaceholderError(found);
}
