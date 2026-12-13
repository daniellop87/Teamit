// Las habilidades de las personas y de los agentes, para rellenarlas y analizarlas desde Claude Desktop («Teamit ·
// Habilidades», src/habilidades_mcp.js). Las personas son las de «Equipo humano» (team_people: nivel, habilidades,
// disponibilidad, enlace con Gestión y lo que dice Gestión); los agentes, sus competencias (agent_skills) y sus guías de
// Cerebro (skill_docs).
//
// Toda escritura valida sus valores, devuelve el antes y el después (diff) y queda en la auditoría con el autor
// «Claude Desktop (MCP)». Con `solo_ver` devuelve el diff sin escribir (para enseñarlo y esperar el «sí»).
import { diffText } from './prompts.js';
import {
  LEVELS, LEVEL_TO_NIVEL, NIVEL_TO_LEVEL, PeopleError, getPerson, listPeople, parseSkill, related, scoreCandidates, suggestedSkills, todayStatus, updatePerson,
} from './people.js';
import { listSkills, normSkill } from './skills.js';
import { attachSkill, attachedSkills, createSkillDoc, detachSkill, getSkillDoc, skillDetail } from './skill_docs.js';
import { activateVersion, saveDraft } from './cerebro_drafts.js';
import { fold } from './timetrack.js';
import { logEvent } from './events.js';
import { getTeamLoad } from './team_load.js';

export const DESKTOP_AUTHOR = 'Claude Desktop (MCP)';
export const DESKTOP_ACTOR = 'mcp:claude-desktop';
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const err = (msg, status = 400) => new PeopleError(msg, status);
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
/** Quién escribe, tal como lo apunta la auditoría (Cerebro lo guarda así también). */
export const whoOf = (admin) => ({ author: DESKTOP_AUTHOR, user: admin?.username ?? null, via: 'mcp' });
const audit = (db, who, type, entityType, entityId, detail) => logEvent(db, { actor: DESKTOP_ACTOR, type, entity_type: entityType, entity_id: entityId, detail: { ...detail, author: DESKTOP_AUTHOR, via: 'mcp', on_behalf_of: who?.user ?? null } });
const nivelOf = (s) => (Number.isInteger(s?.nivel) ? s.nivel : LEVEL_TO_NIVEL[s?.level] ?? 3);
const agentNivel = (level) => Math.min(5, Math.max(1, Math.round(Number(level) * 5)));

/* ---------------------------------------------------------------- personas */

/** Una persona por su id, su nombre (sin tildes ni mayúsculas) o su id de Gestión. Si hay varias, error con la lista. */
export function findPerson(db, ref) {
  const r = clip(ref, 120);
  if (!r) throw err('Di qué persona (su id o su nombre)');
  const all = listPeople(db, { admin: true, all: true });
  const byId = all.find((p) => p.id === r || (p.gestion_id && p.gestion_id === r));
  if (byId) return byId;
  const f = fold(r);
  const exact = all.filter((p) => fold(p.name) === f);
  if (exact.length === 1) return exact[0];
  const part = all.filter((p) => fold(p.name).includes(f));
  if (part.length === 1) return part[0];
  if (!part.length) throw err(`No hay nadie en Equipo humano que se llame «${r}»`, 404);
  throw err(`Hay varias personas que encajan con «${r}»: ${part.map((p) => `${p.name} (${p.id})`).join(', ')}. Usa su id.`, 409);
}

const personSkills = (p) => (p.skills ?? []).map((s) => ({ nombre: s.name, nivel: nivelOf(s), nivel_texto: s.level, origen: s.source, ...(s.evidencia ? { evidencia: s.evidencia } : {}), ...(s.notas ? { notas: s.notas } : {}) }));

/** Lo que cada persona tiene abierto en Gestión (la foto de «Carga del equipo»), por id de persona. Nunca lee Gestión. */
function loadByPerson(db) {
  try {
    const l = getTeamLoad(db);
    return new Map((l.people ?? []).map((x) => [x.person_id, { abiertas: x.counts?.tickets ?? 0, urgentes: x.counts?.urgent ?? 0, proyectos: x.counts?.projects ?? 0, tareas: x.counts?.tasks ?? 0, nivel_carga: x.level_label ?? null }]));
  } catch { return new Map(); }
}
const openOf = (p, load) => load.get(p.id)?.abiertas ?? (p.insights ? Number(p.insights.open ?? 0) : null);

export function listarPersonas(db, { todas = false } = {}) {
  const load = loadByPerson(db);
  return listPeople(db, { admin: true, all: !!todas }).map((p) => ({
    id: p.id, nombre: p.name, puesto: p.role, nivel: p.level || null, activa: p.active, gestion: p.gestion_id ? { id: p.gestion_id, nombre: p.gestion_name } : null,
    habilidades: p.skills.length, hoy: p.today.state, abiertas: openOf(p, load),
  }));
}

export function verPersona(db, ref) {
  const p = findPerson(db, ref);
  const load = loadByPerson(db);
  return {
    id: p.id, nombre: p.name, puesto: p.role, correo: p.email, nivel: p.level || null, activa: p.active, visible_para_agentes: p.agent_visible,
    gestion: p.gestion_id ? { id: p.gestion_id, nombre: p.gestion_name } : null,
    habilidades: personSkills(p), certificaciones: p.certifications, clientes: p.clients, idiomas: p.languages,
    disponibilidad: { dias: p.availability.days, desde: p.availability.from || null, hasta: p.availability.to || null, ausencias: p.availability.absences.map((a) => ({ desde: a.from, hasta: a.to, motivo: a.reason })), hoy: p.today.label },
    carga: load.get(p.id) ?? null,
    lo_que_dice_gestion: p.insights ? { meses: p.insights.months, resueltas: p.insights.resolved, abiertas: p.insights.open, categorias: p.insights.categories, clientes: p.insights.clients, nivel_tipico: p.insights.typical_level, actualizado: p.insights.refreshed_at, error: p.insights.error || undefined } : null,
  };
}

export const verHabilidadesPersona = (db, ref) => { const p = findPerson(db, ref); return { id: p.id, nombre: p.name, nivel: p.level || null, habilidades: personSkills(p) }; };

export function sugerenciasHabilidades(db, ref) {
  const p = findPerson(db, ref);
  if (!p.insights) return { id: p.id, nombre: p.name, sugerencias: [], nota: 'Todavía no hay datos de Gestión para esta persona (Equipo humano › «Actualizar desde Gestión»).' };
  return { id: p.id, nombre: p.name, sugerencias: suggestedSkills(p).map((s) => ({ nombre: s.name, nivel: LEVEL_TO_NIVEL[s.level], nivel_texto: s.level, por_que: `Ha resuelto ${s.count} de «${s.name}» en los últimos ${p.insights.months} meses` })) };
}

const ACTIONS = { anadir: 'anadir', añadir: 'anadir', poner: 'anadir', actualizar: 'actualizar', cambiar: 'actualizar', quitar: 'quitar', borrar: 'quitar' };
const skillView = (s) => (s ? `${s.name} · nivel ${nivelOf(s)}${s.evidencia ? ` · evidencia: ${s.evidencia}` : ''}${s.notas ? ` · notas: ${s.notas}` : ''}` : null);

/**
 * Añade, cambia o quita habilidades de una persona. `cambios`: [{ accion: anadir|actualizar|quitar, nombre, nivel 1–5,
 * evidencia, notas }]. Valida todo antes de escribir nada (o todo o nada). Devuelve el diff.
 */
export function fijarHabilidadesPersona(db, ref, cambios, who, { soloVer = false } = {}) {
  const p = findPerson(db, ref);
  if (!Array.isArray(cambios) || !cambios.length) throw err('Pasa al menos un cambio en «cambios»');
  if (cambios.length > 40) throw err('Como mucho 40 cambios de una vez');
  const before = (p.skills ?? []).map((s) => ({ ...s }));
  const next = before.map((s) => ({ ...s }));
  const diff = [];
  for (const [i, c] of cambios.entries()) {
    const at = `Cambio ${i + 1}`;
    const accion = ACTIONS[fold(c?.accion ?? '')] ?? ACTIONS[String(c?.accion ?? '').toLowerCase()];
    if (!accion) throw err(`${at}: «accion» es anadir, actualizar o quitar`);
    const nombre = clip(c.nombre, 60);
    if (!nombre) throw err(`${at}: falta «nombre»`);
    const idx = next.findIndex((s) => fold(s.name) === fold(nombre));
    if (accion === 'quitar') {
      if (idx < 0) throw err(`${at}: ${p.name} no tiene «${nombre}»`, 404);
      diff.push({ habilidad: next[idx].name, accion, antes: skillView(next[idx]), despues: null });
      next.splice(idx, 1);
      continue;
    }
    if (c.nivel !== undefined && !(Number.isInteger(c.nivel) && c.nivel >= 1 && c.nivel <= 5)) throw err(`${at}: «nivel» es un número entero de 1 a 5`);
    if (c.evidencia !== undefined && typeof c.evidencia !== 'string') throw err(`${at}: «evidencia» es un texto`);
    if (c.notas !== undefined && typeof c.notas !== 'string') throw err(`${at}: «notas» es un texto`);
    if (String(c.evidencia ?? '').length > 300 || String(c.notas ?? '').length > 300) throw err(`${at}: «evidencia» y «notas» tienen como mucho 300 caracteres`);
    if (accion === 'actualizar' && idx < 0) throw err(`${at}: ${p.name} no tiene «${nombre}» (usa anadir)`, 404);
    if (accion === 'anadir' && idx < 0 && c.nivel === undefined) throw err(`${at}: para añadir una habilidad hace falta su «nivel» (1 a 5)`);
    const cur = idx >= 0 ? next[idx] : null;
    const nivel = c.nivel ?? nivelOf(cur);
    const item = parseSkill({
      name: cur?.name ?? nombre, nivel, level: NIVEL_TO_LEVEL[nivel], source: 'manual',
      evidencia: c.evidencia !== undefined ? c.evidencia : cur?.evidencia, notas: c.notas !== undefined ? c.notas : cur?.notas,
    });
    if (idx >= 0) next[idx] = item; else next.push(item);
    diff.push({ habilidad: item.name, accion: idx >= 0 ? 'actualizar' : 'anadir', antes: skillView(cur), despues: skillView(item) });
  }
  if (next.length > 40) throw err('Una persona tiene como mucho 40 habilidades');
  const changed = diff.filter((d) => d.antes !== d.despues);
  if (soloVer || !changed.length) return { persona: { id: p.id, nombre: p.name }, escrito: false, diff: changed, ...(soloVer ? { siguiente: 'Enséñale el diff a la persona y, tras su «sí», repite la llamada sin solo_ver.' } : { nota: 'No cambia nada' }) };
  updatePerson(db, p.id, { skills: next }, { actor: DESKTOP_ACTOR });
  audit(db, who, 'person_skills_set', 'person', p.id, { cambios: changed.map((d) => ({ habilidad: d.habilidad, accion: d.accion })) });
  return { persona: { id: p.id, nombre: p.name }, escrito: true, diff: changed, habilidades: personSkills(getPerson(db, p.id, { admin: true })) };
}

export function fijarNivelPersona(db, ref, nivel, who, { soloVer = false } = {}) {
  const p = findPerson(db, ref);
  const v = nivel === null || nivel === '' ? '' : String(nivel ?? '');
  if (v && !LEVELS.includes(v)) throw err(`El nivel es uno de: ${LEVELS.join(', ')} (o vacío para quitarlo)`);
  const diff = [{ campo: 'nivel', antes: p.level || null, despues: v || null }].filter((d) => d.antes !== d.despues);
  if (soloVer || !diff.length) return { persona: { id: p.id, nombre: p.name }, escrito: false, diff };
  updatePerson(db, p.id, { level: v }, { actor: DESKTOP_ACTOR });
  audit(db, who, 'person_level_set', 'person', p.id, { antes: p.level || null, despues: v || null });
  return { persona: { id: p.id, nombre: p.name }, escrito: true, diff };
}

/** Días (1 lunes … 7 domingo), horario y ausencias. Lo que no se pase queda como está. Valida estricto (no descarta en silencio). */
export function fijarDisponibilidad(db, ref, input, who, { soloVer = false } = {}) {
  const p = findPerson(db, ref);
  const a = input ?? {};
  const cur = p.availability;
  const next = { days: cur.days, from: cur.from, to: cur.to, absences: cur.absences };
  if (a.dias !== undefined) {
    if (!Array.isArray(a.dias) || a.dias.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw err('«dias» es una lista de números del 1 (lunes) al 7 (domingo)');
    next.days = [...new Set(a.dias)].sort();
  }
  for (const [k, f] of [['desde', 'from'], ['hasta', 'to']]) {
    if (a[k] === undefined) continue;
    if (a[k] !== '' && a[k] !== null && !HM.test(String(a[k]))) throw err(`«${k}» es una hora HH:MM (o vacío)`);
    next[f] = a[k] || '';
  }
  if (next.from && next.to && next.from >= next.to) throw err('«desde» tiene que ser antes que «hasta»');
  if (a.ausencias !== undefined) {
    if (!Array.isArray(a.ausencias) || a.ausencias.length > 60) throw err('«ausencias» es una lista (como mucho 60)');
    next.absences = a.ausencias.map((x, i) => {
      if (!x || !DAY.test(x.desde ?? '') || (x.hasta && !DAY.test(x.hasta))) throw err(`Ausencia ${i + 1}: «desde» y «hasta» son fechas AAAA-MM-DD`);
      if (x.hasta && x.hasta < x.desde) throw err(`Ausencia ${i + 1}: «hasta» es anterior a «desde»`);
      return { from: x.desde, to: x.hasta || x.desde, reason: clip(x.motivo, 80) };
    });
  }
  const show = (v) => ({ dias: v.days, desde: v.from || null, hasta: v.to || null, ausencias: v.absences.map((x) => `${x.from}${x.to !== x.from ? ` a ${x.to}` : ''}${x.reason ? ` (${x.reason})` : ''}`) });
  const diff = diffText(JSON.stringify(show(cur), null, 1), JSON.stringify(show(next), null, 1));
  const same = JSON.stringify(show(cur)) === JSON.stringify(show(next));
  if (soloVer || same) return { persona: { id: p.id, nombre: p.name }, escrito: false, antes: show(cur), despues: show(next), diff };
  updatePerson(db, p.id, { availability: next }, { actor: DESKTOP_ACTOR });
  audit(db, who, 'person_availability_set', 'person', p.id, { campos: Object.keys(a).filter((k) => ['dias', 'desde', 'hasta', 'ausencias'].includes(k)) });
  const after = getPerson(db, p.id, { admin: true });
  return { persona: { id: p.id, nombre: p.name }, escrito: true, antes: show(cur), despues: show(after.availability), diff, hoy: todayStatus(after).label };
}

/* ---------------------------------------------------------------- agentes */

function findAgent(db, ref) {
  const r = clip(ref, 80);
  const a = db.prepare("SELECT id, name, title, department, kind FROM agents WHERE (id = ? OR lower(name) = lower(?)) AND retired_at IS NULL AND kind != 'sub'").get(r, r);
  if (!a) throw err(`No hay ningún agente «${r}» (listar_agentes da sus ids)`, 404);
  return a;
}
const competencias = (db, id) => listSkills(db, id).map((s) => ({ habilidad: s.skill, nivel: agentNivel(s.level), origen: s.source === 'learned' ? 'aprendida' : 'declarada', usos: s.uses, aciertos: s.successes, fallos: s.failures }));
const guias = (db, id) => attachedSkills(db, id).map((s) => ({ id: s.id, titulo: s.title, modo: s.mode }));

export function listarAgentes(db) {
  return db.prepare("SELECT id, name, title, department, kind FROM agents WHERE retired_at IS NULL AND kind != 'sub' ORDER BY department, name").all()
    .map((a) => ({ id: a.id, nombre: a.name, puesto: a.title, area: a.department, tipo: a.kind, competencias: listSkills(db, a.id).length, guias: attachedSkills(db, a.id).length }));
}

export function verHabilidadesAgente(db, ref) {
  const a = findAgent(db, ref);
  return { id: a.id, nombre: a.name, puesto: a.title, competencias: competencias(db, a.id), guias_de_cerebro: guias(db, a.id) };
}

/**
 * Da a un agente una competencia (agent_skills, nivel 1–5) o una guía de Cerebro (skill_docs, modo demanda|siempre).
 * `tipo`: competencia | guia.
 */
export function asignarHabilidadAgente(db, { agente, tipo = 'competencia', habilidad, nivel, modo } = {}, who, { soloVer = false } = {}) {
  const a = findAgent(db, agente);
  if (tipo === 'guia') {
    const s = getSkillDoc(db, habilidad);
    if (modo !== undefined && !['demanda', 'siempre'].includes(modo)) throw err('«modo» es demanda o siempre');
    const had = guias(db, a.id).find((g) => g.id === s.id);
    const diff = had ? [] : [{ agente: a.id, guia: s.title, antes: null, despues: `asignada (${modo ?? 'demanda'})` }];
    if (soloVer || had) return { agente: a.id, escrito: false, diff, ...(had ? { nota: 'Ya la tiene' } : {}) };
    attachSkill(db, a.id, s.id, whoOf({ username: who?.user }), { mode: modo ?? 'demanda' });
    return { agente: a.id, escrito: true, diff, guias_de_cerebro: guias(db, a.id) };
  }
  if (tipo !== 'competencia') throw err('«tipo» es competencia o guia');
  const skill = normSkill(habilidad);
  if (!skill) throw err('Falta «habilidad» (letras, números y . _ + # / -; hasta 40)');
  if (!(Number.isInteger(nivel) && nivel >= 1 && nivel <= 5)) throw err('«nivel» es un número entero de 1 a 5');
  const cur = db.prepare('SELECT level, source FROM agent_skills WHERE agent_id = ? AND skill = ?').get(a.id, skill);
  if (!cur && Number(db.prepare('SELECT COUNT(*) AS n FROM agent_skills WHERE agent_id = ?').get(a.id).n) >= 50) throw err(`${a.name} ya tiene 50 competencias`, 409);
  const diff = [{ agente: a.id, competencia: skill, antes: cur ? `nivel ${agentNivel(cur.level)}` : null, despues: `nivel ${nivel}` }].filter((d) => d.antes !== d.despues);
  if (soloVer || !diff.length) return { agente: a.id, escrito: false, diff };
  db.prepare(`INSERT INTO agent_skills (agent_id, skill, level, source, updated_at) VALUES (?, ?, ?, 'declared', ?)
    ON CONFLICT (agent_id, skill) DO UPDATE SET level = excluded.level, source = 'declared', updated_at = excluded.updated_at`).run(a.id, skill, nivel / 5, Date.now());
  audit(db, who, 'agent_skill_set', 'agent', a.id, { competencia: skill, antes: cur ? agentNivel(cur.level) : null, despues: nivel });
  return { agente: a.id, escrito: true, diff, competencias: competencias(db, a.id) };
}

export function quitarHabilidadAgente(db, { agente, tipo = 'competencia', habilidad } = {}, who, { soloVer = false } = {}) {
  const a = findAgent(db, agente);
  if (tipo === 'guia') {
    const s = getSkillDoc(db, habilidad);
    if (!guias(db, a.id).some((g) => g.id === s.id)) throw err(`${a.name} no tiene la guía «${s.title}»`, 404);
    const diff = [{ agente: a.id, guia: s.title, antes: 'asignada', despues: null }];
    if (soloVer) return { agente: a.id, escrito: false, diff };
    detachSkill(db, a.id, s.id, whoOf({ username: who?.user }));
    return { agente: a.id, escrito: true, diff, guias_de_cerebro: guias(db, a.id) };
  }
  if (tipo !== 'competencia') throw err('«tipo» es competencia o guia');
  const skill = normSkill(habilidad);
  const cur = db.prepare('SELECT level FROM agent_skills WHERE agent_id = ? AND skill = ?').get(a.id, skill);
  if (!cur) throw err(`${a.name} no tiene la competencia «${skill}»`, 404);
  const diff = [{ agente: a.id, competencia: skill, antes: `nivel ${agentNivel(cur.level)}`, despues: null }];
  if (soloVer) return { agente: a.id, escrito: false, diff };
  db.prepare('DELETE FROM agent_skills WHERE agent_id = ? AND skill = ?').run(a.id, skill);
  audit(db, who, 'agent_skill_removed', 'agent', a.id, { competencia: skill });
  return { agente: a.id, escrito: true, diff, competencias: competencias(db, a.id) };
}

/** Una guía nueva de Cerebro. No la usa ningún agente hasta asignarla (asignar_habilidad_agente con tipo guia). */
export function crearGuia(db, { titulo, cuando_usarla, contenido, nota } = {}, who, { soloVer = false } = {}) {
  if (typeof titulo !== 'string' || typeof contenido !== 'string') throw err('Faltan «titulo» y «contenido»');
  const diff = diffText('', `${titulo}\n${cuando_usarla ?? ''}\n\n${contenido}`);
  if (soloVer) return { escrito: false, diff };
  const s = createSkillDoc(db, { title: titulo, when_to_use: cuando_usarla ?? '', body: contenido, note: nota || `Creada por ${DESKTOP_AUTHOR}` }, whoOf({ username: who?.user }));
  return { escrito: true, id: s.id, titulo: s.title, diff, nota: 'No la usa ningún agente hasta asignarla (asignar_habilidad_agente con tipo «guia»).' };
}

/** Cambiar una guía es un BORRADOR (saveDraft): no se usa hasta activarlo (activar_version, con el «sí» de la persona). */
export function editarGuia(db, { id, titulo, cuando_usarla, contenido, nota } = {}, who) {
  const cur = skillDetail(db, id);
  const doc = { title: titulo ?? cur.title, when_to_use: cuando_usarla ?? cur.when_to_use, body: contenido ?? cur.body };
  const r = saveDraft(db, 'skill', cur.id, JSON.stringify(doc), whoOf({ username: who?.user }), { note: nota ?? '' });
  return { borrador: r.draft?.id, activo: false, diff: r.diff, siguiente: 'Enséñale el diff a la persona. Para que se use: activar_version con este id de borrador, tras su «sí», o desde Administración › Cerebro.' };
}

export function activarGuia(db, { id, version_id, nota } = {}, who) {
  const r = activateVersion(db, 'skill', String(id ?? ''), String(version_id ?? ''), whoOf({ username: who?.user }), { note: nota ?? '' });
  return { activada: r.activated, anterior: r.previous ?? 'de fábrica', diff: r.diff, deshacer: 'Administración › Cerebro › «Deshacer activación»' };
}

/* ---------------------------------------------------------------- análisis */

/** Los temas de habilidad: el mismo tema con distinto nombre (mayúsculas, tildes) cuenta una vez. */
function topicKey(name) { return fold(name).replace(/[^a-z0-9+#.]+/g, ' ').trim(); }

/** Personas × habilidades y agentes × habilidades, con su nivel (1–5). `tema` filtra por un tema (con sinónimos). */
export function matrizHabilidades(db, { tema = '' } = {}) {
  const t = clip(tema, 80);
  const want = (name) => !t || related(name, t) || related(t, name);
  const topics = new Map();
  const add = (name) => { const k = topicKey(name); if (k && !topics.has(k)) topics.set(k, clip(name, 60)); return k; };
  const personas = listPeople(db).map((p) => {
    const niveles = {};
    for (const s of p.skills ?? []) if (want(s.name)) niveles[topics.get(add(s.name))] = nivelOf(s);
    return { id: p.id, nombre: p.name, nivel: p.level || null, niveles };
  });
  const agentes = listarAgentes(db).map((a) => {
    const niveles = {};
    for (const s of listSkills(db, a.id)) if (want(s.skill)) niveles[topics.get(add(s.skill))] = agentNivel(s.level);
    return { id: a.id, nombre: a.nombre, niveles };
  });
  const temas = [...topics.values()].sort((x, y) => x.localeCompare(y, 'es'));
  return { escala: '1 iniciación · 2 básico · 3 intermedio · 4 avanzado · 5 experto', temas, personas: personas.filter((p) => !t || Object.keys(p.niveles).length), agentes: agentes.filter((a) => Object.keys(a.niveles).length) };
}

/** Quién cubre un tema: personas con nivel ≥ `min` y agentes con nivel ≥ `min`. */
function coverersOf(db, topic, people, { min = 3 } = {}) {
  const personas = [];
  for (const p of people) {
    const s = (p.skills ?? []).filter((x) => related(x.name, topic) || related(topic, x.name)).sort((a, b) => nivelOf(b) - nivelOf(a))[0];
    if (s && nivelOf(s) >= min) personas.push({ id: p.id, nombre: p.name, nivel: nivelOf(s) });
  }
  const agentes = [];
  for (const a of db.prepare("SELECT id, name FROM agents WHERE retired_at IS NULL AND kind != 'sub'").all()) {
    const s = listSkills(db, a.id).filter((x) => related(x.skill, topic) || related(topic, x.skill)).sort((x, y) => y.level - x.level)[0];
    if (s && agentNivel(s.level) >= min) agentes.push({ id: a.id, nombre: a.name, nivel: agentNivel(s.level) });
  }
  return { personas, agentes };
}

/**
 * Lo que pide el trabajo: las categorías de Gestión que más resuelve el equipo («Lo que dice Gestión» de cada persona) y
 * lo que añada quien pregunta (`demanda`: [{ tema, peso, fuente }], p. ej. la tecnología de los clientes leída de la CMDB).
 */
function demandOf(people, extra = []) {
  const map = new Map();
  const add = (tema, peso, fuente) => {
    const k = topicKey(tema);
    if (!k) return;
    const cur = map.get(k) ?? { tema: clip(tema, 80), peso: 0, fuentes: new Set() };
    cur.peso += peso;
    cur.fuentes.add(fuente);
    map.set(k, cur);
  };
  for (const p of people) for (const c of p.insights?.categories ?? []) add(c.name, Number(c.count) || 0, 'Gestión (categorías resueltas)');
  for (const x of Array.isArray(extra) ? extra.slice(0, 100) : []) {
    if (!x || typeof x.tema !== 'string') continue;
    const peso = Number.isFinite(x.peso) && x.peso > 0 ? Math.min(x.peso, 1000) : 5;
    add(x.tema, peso, clip(x.fuente, 60) || 'indicado por quien pregunta');
  }
  return [...map.values()].map((d) => ({ ...d, fuentes: [...d.fuentes] }));
}

/** Habilidades que pide el trabajo y cubren pocas personas o agentes (las más pedidas y peor cubiertas primero). */
export function huecosHabilidades(db, { demanda = [], minimo = 2, limite = 15 } = {}) {
  const people = listPeople(db);
  const min = Number.isInteger(minimo) && minimo >= 1 ? minimo : 2;
  const items = demandOf(people, demanda).map((d) => {
    const cov = coverersOf(db, d.tema, people);
    const n = cov.personas.length;
    return {
      tema: d.tema, demanda: d.peso, fuentes: d.fuentes, personas_que_lo_cubren: cov.personas, agentes_que_lo_cubren: cov.agentes,
      hueco: n === 0 ? 'nadie del equipo' : n < min ? `solo ${n === 1 ? 'una persona' : `${n} personas`}` : null,
      riesgo: Math.round((d.peso / (1 + n + cov.agentes.length * 0.5)) * 10) / 10,
    };
  }).filter((x) => x.hueco).sort((a, b) => b.riesgo - a.riesgo);
  return {
    huecos: items.slice(0, Math.min(50, Number(limite) || 15)),
    criterio: `Un tema es un hueco si lo cubren menos de ${min} personas con nivel 3 o más. «riesgo» = demanda ÷ (1 + personas + medio por agente).`,
    ...(people.some((p) => p.insights) ? {} : { nota: 'Nadie tiene todavía datos de Gestión: la demanda sale solo de lo que pases en «demanda». Actualízalos en Equipo humano.' }),
  };
}

/** Quién puede atender a un cliente: quien lo conoce (su ficha o lo que dice Gestión), con su carga y si está hoy. */
export function coberturaCliente(db, { cliente, tecnologias = [] } = {}) {
  const c = clip(cliente, 120);
  if (!c) throw err('Di qué cliente');
  const f = fold(c);
  const load = loadByPerson(db);
  const people = listPeople(db);
  const out = [];
  for (const p of people) {
    const ficha = (p.clients ?? []).some((x) => fold(x) === f || (fold(x).length > 3 && (f.includes(fold(x)) || fold(x).includes(f))));
    const g = (p.insights?.clients ?? []).find((x) => fold(x.name) === f || (fold(x.name).length > 3 && (f.includes(fold(x.name)) || fold(x.name).includes(f))));
    if (!ficha && !g) continue;
    const techs = (Array.isArray(tecnologias) ? tecnologias : []).filter((t) => typeof t === 'string').slice(0, 30)
      .map((t) => ({ tema: clip(t, 60), nivel: Math.max(0, ...(p.skills ?? []).filter((s) => related(s.name, t) || related(t, s.name)).map(nivelOf)) }));
    out.push({
      id: p.id, nombre: p.name, nivel: p.level || null, por_que: [ficha ? 'Lo tiene en su ficha' : null, g ? `Ha llevado ${g.count} de este cliente en Gestión` : null].filter(Boolean),
      hoy: todayStatus(p).label, abiertas: openOf(p, load), ...(techs.length ? { tecnologias: techs } : {}),
    });
  }
  const score = (x) => (x.por_que.length * 10) + (x.hoy.startsWith('Disponible') ? 5 : 0) - (x.abiertas ?? 5) * 0.3 + (x.tecnologias ?? []).reduce((a, t) => a + t.nivel, 0);
  out.sort((a, b) => score(b) - score(a));
  const sinCubrir = (Array.isArray(tecnologias) ? tecnologias : []).filter((t) => typeof t === 'string' && !out.some((p) => (p.tecnologias ?? []).some((x) => x.tema === clip(t, 60) && x.nivel >= 3)));
  return { cliente: c, personas: out, ...(out.length ? {} : { nota: 'Nadie tiene este cliente en su ficha ni en lo que dice Gestión.' }), ...(sinCubrir.length ? { tecnologias_sin_quien_las_lleve: sinCubrir } : {}) };
}

/** Quién debería aprender qué: para cada hueco, quien ya empezó (nivel 1–2) o lo toca en Gestión, con poca carga. */
export function recomendarFormacion(db, { demanda = [], limite = 10 } = {}) {
  const people = listPeople(db);
  const load = loadByPerson(db);
  const gaps = huecosHabilidades(db, { demanda, limite: 20 }).huecos;
  const recs = [];
  for (const g of gaps) {
    const cands = [];
    for (const p of people) {
      if (g.personas_que_lo_cubren.some((x) => x.id === p.id)) continue;
      const s = (p.skills ?? []).find((x) => related(x.name, g.tema) || related(g.tema, x.name));
      const cat = (p.insights?.categories ?? []).find((x) => related(x.name, g.tema) || related(g.tema, x.name));
      const open = openOf(p, load);
      let score = 0;
      const why = [];
      if (s) { score += 3; why.push(`Ya tiene ${s.name} a nivel ${nivelOf(s)}`); }
      if (cat) { score += 2 + Math.min(3, cat.count / 5); why.push(`Ha tocado ${cat.count} de «${cat.name}» en Gestión`); }
      if (open != null) { score += open <= 3 ? 2 : open >= 12 ? -2 : 0; why.push(`${open} abiertas`); }
      if (todayStatus(p).state === 'absent') score -= 2;
      cands.push({ id: p.id, nombre: p.name, score, why });
    }
    const best = cands.filter((x) => x.score > 0).sort((a, b) => b.score - a.score)[0] ?? cands.sort((a, b) => b.score - a.score)[0];
    if (best) recs.push({ tema: g.tema, hueco: g.hueco, persona: { id: best.id, nombre: best.nombre }, por_que: best.why.length ? best.why : ['Es quien menos carga tiene'], nivel_objetivo: 3 });
    if (recs.length >= Math.min(30, Number(limite) || 10)) break;
  }
  return { recomendaciones: recs, nota: 'Son propuestas: cada formación la decide una persona.' };
}

/** La mejor persona (y el mejor agente) para un tema, con su carga. Usa la misma nota que Equipo humano para asignar. */
export function quienPuede(db, { tema, cliente = '', nivel = '' } = {}) {
  const t = clip(tema, 200);
  if (!t) throw err('Di el tema (p. ej. «Fortinet», «migración de correo»)');
  const load = loadByPerson(db);
  const ranked = scoreCandidates(listPeople(db), { subject: t, category: t, others: [], client: clip(cliente, 120), group: clip(nivel, 20) });
  const personas = ranked.slice(0, 5).map((r) => ({ id: r.person_id, nombre: r.name, nota: r.score, por_que: r.reasons, avisos: r.warnings, abiertas: load.get(r.person_id)?.abiertas ?? r.open, hoy: r.today }));
  const agentes = [];
  for (const a of db.prepare("SELECT id, name FROM agents WHERE retired_at IS NULL AND kind != 'sub'").all()) {
    const s = listSkills(db, a.id).filter((x) => related(x.skill, t) || related(t, x.skill)).sort((x, y) => y.level - x.level)[0];
    if (s) agentes.push({ id: a.id, nombre: a.name, competencia: s.skill, nivel: agentNivel(s.level), usos: s.uses });
  }
  agentes.sort((a, b) => b.nivel - a.nivel || b.usos - a.usos);
  return { tema: t, personas, agentes: agentes.slice(0, 3), criterio: 'Personas: habilidades 40 · nivel 20 · cliente 15 · carga 15 · disponibilidad hoy 10 (como Equipo humano).' };
}

export const _test = { topicKey, demandOf, loadByPerson };
