import { ORIGINS, cleanLink } from './mcp/weblinks.js';

/**
 * Un cambio propuesto, de un vistazo y en castellano llano:
 *  - changeSentence: qué va a pasar, en una frase hecha con sus argumentos («Crear en Gestión una tarea “…” en el proyecto 18267, prioridad alta»).
 *  - forWhom: a quién asigna trabajo, solo si se sabe su NOMBRE (nunca un id).
 *  - changeOrigin: de dónde viene (la tarea de Teamit, el aviso o la incidencia que la empezó, el cliente) y de quién es.
 * Mejor no decir nada que decir algo equivocado: lo que no se reconoce se deja fuera.
 */

const ACCESS_ID = 'teamit-integraciones';
const BROWSER_ID = 'navegador';

const VERBS = {
  crear: 'Crear', create: 'Crear', nuevo: 'Crear', nueva: 'Crear', add: 'Añadir', anadir: 'Añadir', insert: 'Añadir', alta: 'Dar de alta',
  editar: 'Cambiar', edit: 'Cambiar', update: 'Cambiar', actualizar: 'Actualizar', modificar: 'Cambiar', cambiar: 'Cambiar', set: 'Cambiar', fijar: 'Fijar',
  mover: 'Mover', move: 'Mover', transition: 'Mover', borrar: 'Borrar', delete: 'Borrar', eliminar: 'Borrar', remove: 'Quitar', quitar: 'Quitar',
  comentar: 'Comentar', comment: 'Comentar', asignar: 'Asignar', assign: 'Asignar', cerrar: 'Cerrar', close: 'Cerrar', reabrir: 'Reabrir', reopen: 'Reabrir',
  enviar: 'Enviar', send: 'Enviar', responder: 'Responder', reply: 'Responder', solicitar: 'Solicitar', resolver: 'Resolver', fusionar: 'Fusionar', merge: 'Fusionar',
  subir: 'Subir', upload: 'Subir', etiquetar: 'Etiquetar', renombrar: 'Renombrar', rename: 'Renombrar', convertir: 'Convertir', marcar: 'Marcar',
  guardar: 'Guardar', registrar: 'Registrar', log: 'Registrar', restaurar: 'Restaurar', restore: 'Restaurar', cancelar: 'Cancelar', cancel: 'Cancelar',
};
// Sustantivos conocidos: [con artículo indefinido, con artículo definido].
const NOUNS = {
  tarea: ['una tarea', 'la tarea'], task: ['una tarea', 'la tarea'], ticket: ['un ticket', 'el ticket'], incidencia: ['una incidencia', 'la incidencia'],
  proyecto: ['un proyecto', 'el proyecto'], project: ['un proyecto', 'el proyecto'], fase: ['una fase', 'la fase'], horizonte: ['un horizonte', 'el horizonte'],
  etiqueta: ['una etiqueta', 'la etiqueta'], comentario: ['un comentario', 'el comentario'], page: ['una página', 'la página'], pagina: ['una página', 'la página'],
  user: ['un usuario', 'el usuario'], usuario: ['un usuario', 'el usuario'], group: ['un grupo', 'el grupo'], grupo: ['un grupo', 'el grupo'],
  contact: ['un contacto', 'el contacto'], contacto: ['un contacto', 'el contacto'], event: ['un evento', 'el evento'], evento: ['un evento', 'el evento'],
  mail: ['un correo', 'el correo'], correo: ['un correo', 'el correo'], dependencia: ['una dependencia', 'la dependencia'], externo: ['un externo', 'el externo'],
  ci: ['un elemento', 'el elemento'], elemento: ['un elemento', 'el elemento'], item: ['un elemento', 'el elemento'], change: ['un cambio', 'el cambio'],
  contract: ['un contrato', 'el contrato'], contrato: ['un contrato', 'el contrato'], entry: ['una entrada', 'la entrada'], file: ['un fichero', 'el fichero'],
  folder: ['una carpeta', 'la carpeta'], carpeta: ['una carpeta', 'la carpeta'], device: ['un dispositivo', 'el dispositivo'], address: ['una dirección', 'la dirección'],
  subnet: ['una subred', 'la subred'], vlan: ['una VLAN', 'la VLAN'], order: ['un pedido', 'el pedido'], pedido: ['un pedido', 'el pedido'], book: ['un libro', 'el libro'],
  chapter: ['un capítulo', 'el capítulo'], post: ['una entrada', 'la entrada'], estado: ['el estado', 'el estado'], cierre: ['el cierre', 'el cierre'],
};
const PRIORITY = { low: 'baja', baja: 'baja', medium: 'media', normal: 'media', media: 'media', high: 'alta', alta: 'alta', urgent: 'urgente', urgente: 'urgente', critical: 'crítica', critica: 'crítica' };

const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => { const t = flat(s); return t.length > n ? t.slice(0, n - 1).replace(/[\s,;:.]+$/, '') + '…' : t; };
/** Un id (número, uuid, cadena sin espacios con dígitos): no se enseña a una persona. */
const looksLikeId = (v) => {
  const s = flat(v);
  return !s || /^\d+$/.test(s) || /^[0-9a-f-]{16,}$/i.test(s) || (/\d/.test(s) && !/\s/.test(s) && !/@/.test(s)) || /^[a-z0-9_-]+:[a-z0-9_-]+$/i.test(s);
};
/** El primer argumento con alguno de estos nombres (sin distinguir mayúsculas ni acentos). */
function pick(args, names) {
  if (!args || typeof args !== 'object') return undefined;
  const keys = Object.keys(args);
  for (const n of names) {
    const k = keys.find((x) => fold(x) === n);
    if (k !== undefined && args[k] !== null && args[k] !== undefined && args[k] !== '') return args[k];
  }
  return undefined;
}
const scalar = (v) => (typeof v === 'string' || typeof v === 'number' ? flat(v) : '');

/** Fecha AAAA-MM-DD (o con hora) → dd/mm/aaaa. Lo demás, tal cual y corto. */
function day(v) {
  const s = scalar(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${Number(m[3])}/${Number(m[2])}/${m[1]}` : clip(s, 20);
}

/** El nombre de quien recibe el trabajo, si el cambio lo dice con un nombre (o lo dio el agente). Nunca un id. */
export function forWhom(args, explicit = '') {
  const ok = (v) => { const s = clip(v, 60); return s && !looksLikeId(s) && /[a-záéíóúñ]/i.test(s) ? s : ''; };
  const e = ok(explicit);
  if (e) return e;
  const v = pick(args, ['assignee_name', 'asignado', 'asignada', 'assignee', 'responsable', 'tecnico', 'technician', 'owner', 'para', 'destinatario', 'to']);
  return typeof v === 'string' ? ok(v) : '';
}

/** Qué va a pasar, en una frase. */
export function changeSentence({ connector_id: cid = '', connector_name: cname = '', tool = '', arguments: args = {}, title = '' } = {}) {
  const system = flat(cname) || 'un sistema externo';
  if (cid === BROWSER_ID) {
    let host = '';
    try { host = new URL(String(args.url || '')).host; } catch { /* sin web */ }
    const steps = Array.isArray(args.pasos) ? args.pasos : [];
    const verbs = [...new Set(steps.map((p) => fold(p?.accion)).filter(Boolean))].slice(0, 4);
    return `Hacer ${steps.length || 'unos'} ${steps.length === 1 ? 'paso' : 'pasos'} en la web${host ? ` ${host}` : ''}${verbs.length ? ` (${verbs.join(', ')})` : ''}`;
  }
  if (cid === ACCESS_ID) {
    const tools = args.herramientas;
    return `Dar acceso a todo el equipo a «${clip(args.nombre || args.integracion || 'la integración', 60)}»${Array.isArray(tools) ? ` (${tools.length} ${tools.length === 1 ? 'herramienta' : 'herramientas'})` : ' (todas sus herramientas)'}`;
  }
  const words = fold(tool).split(/[^a-z0-9]+/).filter(Boolean);
  const vi = words.findIndex((w) => VERBS[w]);
  const subject = scalar(pick(args, ['subject', 'asunto', 'title', 'titulo', 'name', 'nombre', 'summary', 'resumen']));
  const body = scalar(pick(args, ['comentario', 'comment', 'body', 'mensaje', 'message', 'texto', 'text']));
  const project = scalar(pick(args, ['project_id', 'proyecto_id', 'proyecto', 'project']));
  const ticket = scalar(pick(args, ['ticket_id', 'ticket', 'incidencia_id', 'incidencia', 'task_id', 'tarea_id']));
  const prio = PRIORITY[fold(scalar(pick(args, ['priority', 'prioridad'])))] || '';
  const due = pick(args, ['due_date', 'fecha_limite', 'fecha_fin', 'deadline', 'due', 'fecha']);
  const state = scalar(pick(args, ['estado', 'status', 'state', 'etapa', 'fase']));
  if (vi < 0) {
    return `Usar «${tool}» en ${system}${subject ? `: “${clip(subject, 80)}”` : ''}`;
  }
  const verb = VERBS[words[vi]];
  const nounKey = words.slice(vi + 1).find((w) => NOUNS[w]) || words.slice(0, vi).find((w) => NOUNS[w]);
  const creating = verb === 'Crear' || verb === 'Añadir' || verb === 'Dar de alta';
  const noun = nounKey ? NOUNS[nounKey][creating ? 0 : 1] : '';
  const shown = (v) => /^\d+$/.test(v) || !looksLikeId(v); // un número de ticket o de proyecto se entiende; un uuid, no
  const parts = [`${verb} en ${system}`];
  if (noun) parts.push(` ${noun}`);
  if (ticket && !creating && shown(ticket)) parts.push(['ticket', 'tarea', 'task', 'incidencia'].includes(nounKey) ? ` #${clip(ticket, 20)}` : ` del ticket #${clip(ticket, 20)}`);
  if (subject) parts.push(` “${clip(subject, 80)}”`);
  else if (body && verb.startsWith('Comentar')) parts.push(`: “${clip(body, 80)}”`);
  if (project && nounKey !== 'proyecto' && nounKey !== 'project' && shown(project)) parts.push(` en el proyecto ${clip(project, 40)}`);
  if (state && (verb === 'Mover' || nounKey === 'estado')) parts.push(` a «${clip(state, 40)}»`);
  const tail = [];
  if (prio) tail.push(`prioridad ${prio}`);
  if (due) tail.push(`para el ${day(due)}`);
  return parts.join('') + (tail.length ? `, ${tail.join(', ')}` : '');
}

/** «Gestión #12345»: el sistema de origen y, si su enlace lo lleva, el número del elemento. */
function sourceLabel(source, link) {
  const name = ORIGINS[source] || '';
  if (!name || source === 'otro' || source === 'chat') return name && source !== 'otro' ? name : '';
  const m = String(link || '').match(/(?:ticket|incidencia|tarea|task|proyecto|project|id)[^\d]{0,6}(\d{2,})/i) || String(link || '').match(/(\d{3,})(?!.*\d{3,})/);
  return m ? `${name} #${m[1]}` : name;
}

/** De quién es, tal como lo dijo el aviso (mismas reglas que la bandeja: si no se sabe, nada). */
function ownerOf(b) {
  const out = {};
  if (typeof b.owner === 'string' && b.owner.trim()) out.owner = clip(b.owner, 60);
  if (typeof b.mine === 'boolean') out.mine = b.mine;
  if (['user', 'other', 'none'].includes(b.owner_kind)) out.owner_kind = b.owner_kind;
  return out;
}

/**
 * De dónde viene un cambio propuesto en un ticket: la tarea de Teamit (y la tarea madre, si es una subtarea), lo que la
 * empezó (un aviso de una vigilancia, una incidencia de Gestión, el chat con el IT Manager), el cliente y de quién es.
 * `cache` (un Map) evita repetir consultas cuando se describen muchos cambios a la vez.
 */
export function changeOrigin(db, a, cache = new Map()) {
  const key = `${a.source_type}:${a.source_id}:${a.project_id ?? ''}`;
  if (cache.has(key)) return cache.get(key);
  const out = {};
  const project = a.project_id && a.project_id !== 'general' ? db.prepare('SELECT name FROM projects WHERE id = ?').get(a.project_id) : null;
  if (project?.name) out.project = clip(project.name, 60);
  if (a.source_type === 'ticket') {
    const get = db.prepare('SELECT id, title, parent_id, origin, origin_link FROM tickets WHERE id = ?');
    const chain = [];
    for (let t = get.get(a.source_id); t && chain.length < 6 && !chain.some((c) => c.id === t.id); t = t.parent_id ? get.get(t.parent_id) : null) chain.push(t);
    if (chain.length) {
      out.task = { id: chain[0].id, title: clip(chain[0].title, 160) };
      if (chain.length > 1) out.root = { id: chain.at(-1).id, title: clip(chain.at(-1).title, 160) };
      const withOrigin = chain.find((t) => t.origin || t.origin_link);
      let source = withOrigin?.origin || '';
      let link = cleanLink(withOrigin?.origin_link);
      // El aviso que lo empezó: se encargó al equipo y creó esta tarea (o la madre).
      const findItem = db.prepare("SELECT i.title, i.brief, w.name AS watch_name FROM watch_items i JOIN watches w ON w.id = i.watch_id WHERE i.status = 'accepted' AND i.result LIKE ? ORDER BY i.decided_at DESC LIMIT 1");
      let item = null;
      for (const t of chain) { item = findItem.get(`%"${t.id}"%`); if (item) break; }
      if (item) {
        let b = {};
        try { b = JSON.parse(item.brief || '{}') || {}; } catch { /* sin resumen */ }
        out.alert = { title: clip(item.title, 120), watch: clip(item.watch_name, 60) };
        source = source || (typeof b.source === 'string' ? b.source : '');
        link = link || cleanLink(b.link);
        const who = typeof b.who === 'string' ? b.who.split('·').map((s) => s.trim()).filter(Boolean) : [];
        if (who.length > 1) out.client = clip(who.at(-1), 40);
        Object.assign(out, ownerOf(b));
      }
      if (source === 'chat') out.chat = true;
      const label = sourceLabel(source, link);
      if (label) out.source = { key: source, label, link };
    }
  }
  cache.set(key, out);
  return out;
}

/** Lo que se añade a un cambio propuesto para enseñarlo: la frase, para quién y de dónde viene. */
export function describeChange(db, a, cache) {
  const origin = changeOrigin(db, a, cache);
  return { sentence: changeSentence(a), for_whom: forWhom(a.arguments, a.for_whom), origin };
}
