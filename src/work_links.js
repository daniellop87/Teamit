import { randomUUID } from 'node:crypto';
import { CHANNEL_INFO, HUB_CHANNELS, looksLikeDesignHub } from './design_hub.js';
import { listMcp, mcpOf, toolsOf } from './mcp/registry.js';
import { cleanLink, validWebLinks } from './mcp/weblinks.js';

/**
 * Enlaces del proyecto de trabajo a lo que los agentes han tocado fuera de Teamit: los proyectos y diseños de la herramienta
 * de migración (el hub de diseño, con sus diez canales), el cliente en la CMDB, las incidencias y proyectos de Gestión y las
 * páginas de Docs (BookStack). Salen de lo que ya devolvieron las herramientas en las ejecuciones (run.tool_calls): nunca se
 * llama a ningún sistema.
 *
 * Una dirección solo se enseña si es real:
 *   - la que el propio sistema devolvió (https completa, en los campos url / enlace / link / href), o
 *   - la que da la plantilla de «Enlaces web» de su integración (web_links = {tipo: 'https://…/{id}'}), con el id.
 * El hub de diseño devuelve ids (de proyecto, de cliente) y no direcciones: sin una plantilla configurada en su integración
 * (clave = el canal, «proyecto» o «diseno»), el enlace no se puede construir. Entonces se enseña el id y la consulta exacta que
 * lo abre con el conector (p. ej. redes_leer_proyecto con su id) y se dice qué falta. Nunca se inventa una dirección.
 */

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const parse = (t, fallback) => { try { return JSON.parse(t); } catch { return fallback; } };
const ID_KEYS = ['proyecto', 'proyecto_id', 'project_id', 'projectId', 'id'];
const NAME_KEYS = ['nombre', 'name', 'titulo'];
const CLIENT_KEYS = ['cliente', 'cliente_nombre', 'customer', 'client'];
const URL_KEYS = ['url', 'enlace', 'link', 'href'];
const NOT_PROJECT = /^(listar_proyectos|enums|estado_canales|listar_clientes|vincular_cliente|proponer_vinculos|cargar_organizaciones_gestion|info_cliente|guia_faseado|sugerencias_.*)$/;
const WRITE_ACTION = /^(crear_proyecto|nueva_version|set_.*|aplicar_.*|importar_.*|generar_.*|exportar_.*|asignar_cliente|eliminar_items|enlace_info_cliente|proponer_grupo|sustituir_equipo|proponer_bocas|mover_a_pagina|enlazar_diseno|ordenar)$/;

const firstOf = (obj, keys) => { for (const k of keys) { const v = obj?.[k]; if (v !== undefined && v !== null && typeof v !== 'object' && String(v).trim()) return { key: k, value: String(v).trim() }; } return null; };
const urlsIn = (obj) => (obj && typeof obj === 'object' ? URL_KEYS.map((k) => cleanLink(obj[k])).filter(Boolean) : []);

/** Las llamadas con resultado bueno de una ejecución, con su fecha. */
const callsOf = (run) => (parse(run.tool_calls, []) ?? []).filter((c) => c && c.status === 'ok' && c.tool).map((c) => ({ ...c, args: parse(c.arguments, {}) ?? {}, json: parse(c.preview, null), at: run.finished_at ?? run.started_at ?? 0, agent_id: run.agent_id, ticket_id: run.ticket_id }));

function connectorIndex(db) {
  const byName = new Map();
  for (const c of listMcp(db)) {
    let names = [];
    try { names = toolsOf(db, c.id).map((t) => t.name); } catch { names = []; }
    byName.set(c.name, { id: c.id, name: c.name, links: validWebLinks(mcpOf(c).web_links), hub: looksLikeDesignHub(names) });
  }
  return byName;
}

const template = (conn, keys, id) => {
  for (const k of keys) if (conn?.links?.[k]) return conn.links[k].replace('{id}', encodeURIComponent(id));
  return '';
};

/** Lo que dice una lista o un objeto de huecos: cuántos y un extracto. */
function gapsOf(json, preview) {
  const list = Array.isArray(json) ? json : ['huecos', 'gaps', 'items', 'pendientes'].map((k) => json?.[k]).find(Array.isArray);
  if (list) return { count: list.length, text: clip(list.slice(0, 3).map((x) => (typeof x === 'string' ? x : x?.texto ?? x?.hueco ?? x?.campo ?? x?.descripcion ?? JSON.stringify(x))).join(' · '), 240) };
  const n = firstOf(json ?? {}, ['total', 'count', 'huecos']);
  if (n && Number.isFinite(Number(n.value))) return { count: Number(n.value), text: '' };
  return { count: null, text: clip(preview, 200) };
}

/** Saca de las ejecuciones de un proyecto de trabajo todos sus enlaces, sin tocar la base. */
export function linksFromRuns(runs, conns) {
  const found = new Map();
  const put = (key, base, patch = {}) => {
    const cur = found.get(key) ?? { ...base, versions: 0, last_at: 0, first_at: Infinity };
    Object.assign(cur, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== '' && v !== null)));
    found.set(key, cur);
    return cur;
  };
  const touch = (e, c, write) => { e.last_at = Math.max(e.last_at, c.at); e.first_at = Math.min(e.first_at, c.at); if (write) e.last_change_at = Math.max(e.last_change_at ?? 0, c.at); e.agent_id ??= c.agent_id; e.ticket_id ??= c.ticket_id; };

  for (const run of runs) {
    for (const c of callsOf(run)) {
      const conn = conns.get(c.connector);
      const tool = String(c.tool);
      // Herramienta de migración (hub de diseño)
      const ch = HUB_CHANNELS.find((x) => tool.startsWith(`${x}_`));
      if (ch && conn?.hub) {
        const action = tool.slice(ch.length + 1);
        if (NOT_PROJECT.test(action)) continue;
        let id = firstOf(c.args, ID_KEYS);
        const pj = c.json && typeof c.json === 'object' && !Array.isArray(c.json) ? c.json : null;
        if (!id && action === 'crear_proyecto') id = firstOf(pj ?? {}, ['id', 'proyecto_id', 'project_id']) ?? firstOf(pj?.proyecto ?? {}, ['id']);
        if (!id) continue;
        const e = put(`hub:${ch}:${id.value}`, { system: 'hub', channel: ch, ref: id.value, id_key: id.key, connector: c.connector, connector_id: conn.id });
        touch(e, c, WRITE_ACTION.test(action));
        if (action === 'nueva_version') e.versions += 1;
        const name = firstOf(c.args, NAME_KEYS) ?? firstOf(pj ?? {}, NAME_KEYS) ?? firstOf(pj?.proyecto ?? {}, NAME_KEYS);
        if (name) e.name = clip(name.value, 120);
        const client = firstOf(c.args, CLIENT_KEYS) ?? firstOf(pj ?? {}, CLIENT_KEYS);
        if (client) e.client = clip(client.value, 120);
        if (action === 'huecos' && c.at >= (e.gaps_at ?? 0)) { e.gaps = gapsOf(c.json, c.preview); e.gaps_at = c.at; }
        const abs = action === 'enlace_info_cliente' ? '' : urlsIn(pj)[0];
        if (abs) e.url = abs;
        if (action === 'enlace_info_cliente') {
          const u = urlsIn(pj)[0] ?? (/https:\/\/[^\s"'<>]{4,300}/.exec(String(c.preview ?? ''))?.[0] ?? '');
          if (cleanLink(u)) e.info_cliente_url = u;
        }
        e.call = { tool: `${ch}_leer_proyecto`, arguments: { [id.key === 'id' ? 'proyecto' : id.key]: id.value } };
        continue;
      }
      // Cliente en la CMDB
      if (/cmdb/i.test(c.connector ?? '') && c.args.customer_id) {
        const id = String(c.args.customer_id);
        const e = put(`cmdb:cliente:${id}`, { system: 'cmdb', channel: 'cliente', ref: id, connector: c.connector, connector_id: conn?.id });
        touch(e, c, false);
        const nm = c.json?.customer ?? c.json?.name;
        if (typeof nm === 'string' && nm) e.name = clip(nm, 100);
        const abs = urlsIn(c.json)[0];
        if (abs) e.url = abs;
        e.call = { tool: 'customer_overview', arguments: { customer_id: id } };
        continue;
      }
      // Docs (BookStack): la dirección que dio el sistema, o la plantilla
      if (/bookstack|docs/i.test(c.connector ?? '')) {
        const book = c.json?.book?.book ?? c.json?.book;
        if (book && typeof book === 'object' && cleanLink(book.url)) {
          const e = put(`docs:libro:${book.id ?? book.url}`, { system: 'docs', channel: 'libro', ref: String(book.id ?? ''), connector: c.connector, connector_id: conn?.id });
          touch(e, c, false); e.name = clip(book.name, 100); e.url = cleanLink(book.url);
        }
        const pid = tool.endsWith('get_page') || tool.endsWith('update_page') || tool.endsWith('create_page') ? firstOf(c.args, ['id']) ?? firstOf(c.json ?? {}, ['id']) : null;
        if (pid) {
          const e = put(`docs:pagina:${pid.value}`, { system: 'docs', channel: 'pagina', ref: pid.value, connector: c.connector, connector_id: conn?.id });
          touch(e, c, /create_|update_/.test(tool));
          const nm = firstOf(c.json ?? {}, ['name']);
          if (nm) e.name = clip(nm.value, 120);
          const abs = urlsIn(c.json)[0] ?? template(conn, ['pagina', 'page'], pid.value);
          if (abs) e.url = abs;
          e.call = { tool: 'bookstack_get_page', arguments: { id: Number.isNaN(Number(pid.value)) ? pid.value : Number(pid.value) } };
        }
        continue;
      }
      // Gestión: incidencias, proyectos y horizontes por su id
      if (/gesti[oó]n/i.test(c.connector ?? '')) {
        const kind = /horizonte/.test(tool) ? 'horizonte' : /proyecto/.test(tool) ? 'proyecto' : /ticket|hilo|tarea/.test(tool) ? 'ticket' : '';
        const id = kind && !/^(buscar|listar|crear)_/.test(tool) ? firstOf(c.args, ['id', 'ticket_id', 'proyecto_id']) : null;
        if (!id) continue;
        const e = put(`gestion:${kind}:${id.value}`, { system: 'gestion', channel: kind, ref: id.value, connector: c.connector, connector_id: conn?.id });
        touch(e, c, /comentar|editar|mover|crear|solicitar/.test(tool));
        const nm = firstOf(c.json ?? {}, ['asunto', 'titulo', 'nombre']);
        if (nm) e.name = clip(nm.value, 120);
        const abs = urlsIn(c.json)[0] ?? template(conn, [kind, 'ticket', 'incidencia'], id.value);
        if (abs) e.url = abs;
        e.call = { tool: `ver_${kind === 'ticket' ? 'ticket' : kind}`, arguments: { id: /^\d+$/.test(id.value) ? Number(id.value) : id.value } };
      }
    }
  }
  const out = [];
  for (const [key, e] of found) {
    // Hub: la dirección sale de la plantilla de su integración (clave = canal, «proyecto» o «diseno»); si no la hay, no se inventa.
    if (e.system === 'hub' && !e.url) {
      const conn = [...conns.values()].find((x) => x.id === e.connector_id);
      e.url = template(conn, [e.channel, 'proyecto', 'diseno', 'project'], e.ref);
    }
    if (!e.url) {
      e.missing = e.system === 'hub'
        ? `La herramienta de migración devuelve ids, no direcciones. Para tener el enlace, añade en Integraciones › «${e.connector}» un enlace web «${e.channel}» con la dirección de un proyecto y {id} (por ejemplo https://…/${e.channel}/{id}). Mientras, ábrelo pidiéndole a un agente ${e.call?.tool ?? 'leer_proyecto'} con ese id.`
        : `Teamit solo tiene el id: ${e.system === 'docs' ? 'Docs' : e.system === 'cmdb' ? 'la CMDB' : 'Gestión'} no ha devuelto una dirección ni su integración tiene un enlace web para «${e.channel}» (Integraciones › «${e.connector}» › Enlaces web).`;
    }
    out.push({ key: `link:${key}`, ...e, first_at: Number.isFinite(e.first_at) ? e.first_at : e.last_at });
  }
  return out;
}

/**
 * Guarda en el proyecto de trabajo (work_notes, tipo «enlace») los enlaces que salen de sus ejecuciones. Idempotente: la
 * misma clave no se duplica y se actualiza (versión, último cambio, huecos). Sirve de relleno de lo que ya existía.
 */
export function syncLinks(db, workId, { now = Date.now() } = {}) {
  const runs = db.prepare(`SELECT r.id, r.agent_id, r.ticket_id, r.tool_calls, r.started_at, r.finished_at FROM runs r JOIN tickets t ON t.id = r.ticket_id
    WHERE t.work_id = ? AND r.tool_calls != '[]' ORDER BY r.started_at`).all(workId);
  const links = linksFromRuns(runs, connectorIndex(db));
  const ins = db.prepare(`INSERT OR IGNORE INTO work_notes (id, work_id, ticket_id, run_id, agent_id, kind, title, body, level, key, created_at, importance, meta, status)
    VALUES (?, ?, ?, ?, NULL, 'enlace', ?, ?, '', ?, ?, 0, ?, 'resolved')`);
  const upd = db.prepare("UPDATE work_notes SET title = ?, body = ?, meta = ?, agent_id = ? WHERE work_id = ? AND key = ? AND kind = 'enlace'");
  let n = 0;
  for (const l of links) {
    const { key, ...meta } = l;
    const title = l.name || `${l.channel} ${l.ref}`;
    const body = `${l.system}/${l.channel}`;
    const r = ins.run(randomUUID(), workId, l.ticket_id ?? null, null, clip(title, 160), body, key, l.first_at || now, JSON.stringify(meta));
    if (r.changes) n += 1;
    else upd.run(clip(title, 160), body, JSON.stringify(meta), l.agent_id ?? null, workId, key);
    if (r.changes && l.agent_id) db.prepare('UPDATE work_notes SET agent_id = ? WHERE work_id = ? AND key = ?').run(l.agent_id, workId, key);
  }
  db.prepare('UPDATE work_projects SET links_synced_at = ? WHERE id = ?').run(now, workId);
  return n;
}

const SYSTEM_LABEL = { hub: 'Herramienta de migración', cmdb: 'CMDB', docs: 'Docs', gestion: 'Gestión' };
const CHANNEL_LABEL = { cliente: 'Cliente', libro: 'Libro', pagina: 'Página', ticket: 'Incidencia', proyecto: 'Proyecto', horizonte: 'Horizonte' };

/** Los enlaces guardados, listos para pintar: agrupados por sistema, con lo que falta si no hay dirección. */
const HUB_LABELS = Object.fromEntries(Object.entries(CHANNEL_INFO).map(([k, v]) => [k, v.label]));
export function workLinks(db, workId, { channelLabel = HUB_LABELS } = {}) {
  const w = db.prepare('SELECT id, links_synced_at FROM work_projects WHERE id = ?').get(workId);
  const lastRun = Number(db.prepare('SELECT MAX(COALESCE(r.finished_at, r.started_at)) AS m FROM runs r JOIN tickets t ON t.id = r.ticket_id WHERE t.work_id = ?').get(workId).m ?? 0);
  if (!w?.links_synced_at || w.links_synced_at < lastRun) { try { syncLinks(db, workId); } catch { /* los enlaces nunca rompen la pantalla */ } }
  return db.prepare("SELECT * FROM work_notes WHERE work_id = ? AND kind = 'enlace' ORDER BY created_at").all(workId).map((n) => {
    const m = parse(n.meta, {});
    const label = m.system === 'hub' ? (channelLabel[m.channel] ?? m.channel) : (CHANNEL_LABEL[m.channel] ?? m.channel);
    return {
      id: n.id, system: m.system, system_label: SYSTEM_LABEL[m.system] ?? m.system, channel: m.channel, channel_label: label, name: n.title, ref: m.ref, url: m.url ?? '',
      info_cliente_url: m.info_cliente_url ?? '', client: m.client ?? '', versions: m.versions ?? 0, last_change_at: m.last_change_at ?? m.last_at ?? null, last_at: m.last_at ?? null,
      gaps: m.gaps ?? null, call: m.call ?? null, missing: m.missing ?? '', connector: m.connector ?? '', agent_id: n.agent_id,
    };
  });
}

/** El texto para pegar: un enlace por línea (o su id y consulta si no hay dirección). */
export function linksText(links) {
  return links.map((l) => `${l.system_label} · ${l.channel_label} · ${l.name}: ${l.url || `${l.ref} (sin dirección: ${l.call ? `${l.call.tool} ${JSON.stringify(l.call.arguments)}` : 'pídeselo a un agente'})`}`).join('\n');
}
