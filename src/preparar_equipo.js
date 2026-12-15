// «Poner el equipo a trabajar»: deja a los agentes en condiciones de hacer lo que se les pide, de una vez y sin romper ninguna
// barrera. Cada paso es idempotente y dice qué hizo («hecho», «ya estaba», «no se pudo: motivo»); con dry_run solo cuenta
// lo que haría, sin tocar nada (ni siquiera el registro). Lo usan el botón de Integraciones y `node src/cli.js preparar-equipo`.
//
//   1. Vuelve a listar las herramientas de las integraciones activas (el hub de diseño estaba cortado en 200).
//   2. En las integraciones que no dicen qué herramientas solo leen (sin readOnlyHint), deja como consulta las que lo son
//      por su nombre (listar_, leer_, resumen…), nunca las que escriben (set_, crear_, enviar_, recoger_…).
//   3. Escrituras de diseño del hub (solo tocan documentos de diseño, nunca tenants): reglas recordadas de «permitir» para
//      cualquier agente y proyecto. Lo que toca sistemas reales o ejecuta scripts (recoger, ejecutar, importar de un panel,
//      generar scripts) sigue preguntando, y lo crítico (borrar…) nunca se recuerda.
//   4. CMDB: solo `log_intervention` sin preguntar. Gestión: todo lo que escribe sigue preguntando (regla de la organización).
//   5. Integraciones de infraestructura apagadas (Zabbix, NinjaOne, UniFi, phpIPAM y las auditorías M365): se intenta listar
//      y activar; si no se puede (o le faltan credenciales), se quedan apagadas y se dice por qué y cómo arreglarlo.
//      Lo que escribe en el tenant de un cliente (panel de auditorías) nunca se deja sin preguntar: ni consulta, ni regla.
//   6. Trabajo automático encendido y el proyecto General en «actúan solos».
//   7. Resumen: qué hace el equipo solo, qué sigue preguntando y qué está bloqueado.
// Nunca enciende TEAMIT_ALLOW_UNSANDBOXED_ACTIONS: eso lo decide la persona (Entorno).
import { logEvent } from './events.js';
import { readSettingsFile, writeSettingsFile } from './appmode.js';
import { loadSandboxConfig } from './sandbox.js';
import { HUB_CHANNELS, findDesignHub } from './design_hub.js';
import {
  discoverTools, getMcp, isNative, isPinned, listMcp, mcpEnabled, mcpOf, setMcpEnabled, setToolPolicy, toolsOf,
} from './mcp/registry.js';
import { classifyTool, createRule, criticalReason, ruleActive, toolForClassify } from './permissions.js';
import { isAuditSpec, isTenantWrite } from './mcp/audit_tools.js';
import { applyAuditPolicies, missingCredentials } from './auditoria_m365.js';

export const DEFAULT_AUTHOR = 'Daniel (preparar equipo)';
export const STATUS = { done: 'hecho', already: 'ya_estaba', failed: 'no_se_pudo', plan: 'se_haria', info: 'info' };
const ADMIN = { admin: true, can: () => true, isManager: () => true };

/* ------------------------------------------------------------------ clasificar por el nombre */

// Trozos del nombre (separados por «_») que dicen que una herramienta solo consulta…
export const READ_PATTERNS = ['listar', 'leer', 'ver', 'get', 'list', 'search', 'buscar', 'resumen', 'huecos', 'enums', 'info_cliente', 'estado',
  'analizar', 'grupos_referenciados', 'sugerencias', 'matriz', 'simular', 'comprobar', 'verificar'];
// …y los que dicen que cambia algo (mandan siempre: ante la duda, cambio). `enlace_info_cliente` crea un enlace para el cliente.
export const WRITE_PATTERNS = ['set', 'crear', 'create', 'update', 'delete', 'eliminar', 'borrar', 'enviar', 'send', 'mover', 'asignar', 'importar',
  'generar_script', 'aplicar', 'nueva_version', 'recoger', 'enlace_info_cliente'];
const segment = (p) => new RegExp(`(^|_)${p}(_|$)`, 'i');
const READ_RE = READ_PATTERNS.map(segment);
const WRITE_RE = WRITE_PATTERNS.map(segment);

/** 'read' si el nombre dice que solo consulta, 'write' si dice que cambia algo, null si no se sabe (se queda como está). */
export function classifyByName(name) {
  const n = String(name ?? '');
  if (WRITE_RE.some((r) => r.test(n))) return 'write';
  if (READ_RE.some((r) => r.test(n))) return 'read';
  return null;
}

/* ------------------------------------------------------------------ escrituras de diseño del hub */

const CH = HUB_CHANNELS.join('|');
const DESIGN_RULE = new RegExp(`^((${CH})_(set_[a-z0-9_]+|crear_proyecto|crear_cliente|nueva_version|asignar_cliente|eliminar_items)|vincular_cliente|mapas_[a-z0-9_]+)$`);
// Lo que toca sistemas reales o ejecuta scripts contra un tenant: nunca entra en una regla, sigue preguntando.
export const DESIGN_EXCLUDE = [/recoger/, /ejecutar/, /^grupos_generar_script/, /^[a-z]+_importar_[a-z0-9_]*panel$/];

/** ¿Es una escritura de diseño del hub que se puede dejar permitida? { ok, why } (why: por qué no). */
export function hubDesignRule(name) {
  const n = String(name ?? '');
  if (!DESIGN_RULE.test(n)) return { ok: false, why: 'no es una escritura de diseño' };
  if (DESIGN_EXCLUDE.some((r) => r.test(n))) return { ok: false, why: 'toca un sistema real o ejecuta scripts: sigue preguntando' };
  if (n.startsWith('mapas_') && classifyByName(n) === 'read') return { ok: false, why: 'es una consulta' };
  return { ok: true, why: '' };
}

/* ------------------------------------------------------------------ qué conectores son qué */

const isCmdb = (c, tools) => tools.some((t) => t.name === 'log_intervention') || /cmdb/i.test(c.name);
const isGestion = (c) => /gesti[oó]n/i.test(c.name);
export const INFRA_RE = /zabbix|ninja\s*one|ninjaone|ninja[\s_-]*directo|unifi|php\s*ipam/i;
const isAudit = (c) => isAuditSpec(mcpOf(c));
const isInfra = (c) => isAudit(c) || INFRA_RE.test(`${c.name} ${mcpOf(c).slug ?? ''}`);
const noHint = (tools) => tools.length > 0 && !tools.some((t) => t.read_only);

/* ------------------------------------------------------------------ cómo arreglar una integración que no arranca */

export function fixFor(c, error) {
  const name = c.name;
  const missing = (mcpOf(c).needs ?? []).map((n) => n.label || n.env);
  const e = String(error ?? '');
  if (/ENOENT|not found|no se encuentra|no se reconoce|cannot find/i.test(e)) return `El programa del conector no está en este equipo (${mcpOf(c).command ?? '?'}): instálalo o corrige su ruta en Integraciones › ${name} › Detalles, y vuelve a pulsar «Poner el equipo a trabajar».`;
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|credencial|token|api key|apikey/i.test(e)) return `Su sistema rechaza la credencial: pega una nueva en Integraciones › ${name} › Credenciales${missing.length ? ` (${missing.join(', ')})` : ''} y vuelve a pulsar.`;
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|timeout|tiempo|no responde|getaddrinfo/i.test(e)) return `No responde desde este equipo: comprueba la dirección del servidor y que se llega a él (VPN o red de la oficina); después vuelve a pulsar.`;
  if (missing.length) return `Le falta la credencial (${missing.join(', ')}): pégala en Integraciones › ${name} › Credenciales y vuelve a pulsar.`;
  return `Mira el registro del conector en Integraciones › ${name} › Detalles; cuando arranque, vuelve a pulsar.`;
}

/* ------------------------------------------------------------------ pasos */

const item = (name, status, detail = '') => ({ name, status, detail });
const stepOf = (id, title, items, extra = {}) => {
  const st = items.some((i) => i.status === STATUS.failed) ? STATUS.failed
    : items.some((i) => i.status === STATUS.done) ? STATUS.done
      : items.some((i) => i.status === STATUS.plan) ? STATUS.plan : STATUS.already;
  return { id, title, status: items.length ? st : STATUS.already, items, ...extra };
};
const err = (e) => String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 300);

/** 1. Volver a listar las herramientas de las integraciones activas. */
async function stepDiscover(db, vault, { dry, discover, actor }) {
  const items = [];
  if (!mcpEnabled()) return stepOf('descubrir', 'Volver a listar las herramientas', [item('Integraciones', STATUS.failed, 'Están desactivadas en este servidor (TEAMIT_MCP_DISABLED)')]);
  for (const c of listMcp(db).filter((x) => x.enabled)) {
    const before = toolsOf(db, c.id).length;
    if (isNative(c)) { items.push(item(c.name, STATUS.already, `${before} herramientas. Es de tu cuenta de Claude: se actualiza con «Buscar en Claude Code».`)); continue; }
    if (!isPinned(c)) { items.push(item(c.name, STATUS.failed, 'Su comando cambió desde la última revisión: revísalo en Integraciones antes de volver a listarla.')); continue; }
    if (dry) { items.push(item(c.name, STATUS.plan, `Tiene ${before} herramientas: se volverían a listar.`)); continue; }
    try {
      const r = await discover(db, vault, c.id, { actor });
      const after = r.tools.length;
      const changed = r.changed?.length ? ` ${r.changed.length} cambiaron y se revisan de nuevo.` : '';
      items.push(item(c.name, after !== before || r.changed?.length ? STATUS.done : STATUS.already, `${before} → ${after} herramientas.${changed}`));
    } catch (e) {
      items.push(item(c.name, STATUS.failed, `${err(e)}. ${fixFor(c, e.message)}`));
    }
  }
  return stepOf('descubrir', 'Volver a listar las herramientas de las integraciones activas', items);
}

/** 2. Consultas de las integraciones que no dicen qué solo lee: por el nombre, como «Dejarlas como consulta». */
function stepReads(db, { dry, actor }) {
  const items = [];
  for (const c of listMcp(db).filter((x) => x.enabled)) {
    const tools = toolsOf(db, c.id);
    if (isAudit(c)) {
      // El panel de auditorías: sus políticas van por nombre (consultas solas; el resto, y lo que toca el tenant, con aprobación).
      const r = applyAuditPolicies(db, c.id, { actor, dry });
      const moved = r.changed.length;
      items.push({ ...item(c.name, moved ? (dry ? STATUS.plan : STATUS.done) : STATUS.already, `${r.allow} consultas que usan solos; ${r.approve} con aprobación (lanzar_auditoria y lo que escribe en el tenant del cliente, siempre)${r.kept ? `; ${r.kept} en «No usar» por decisión de una persona` : ''}${moved ? `; ${moved} ${dry ? 'se ajustarían' : 'ajustadas'}` : ''}.`), counts: { moved, already: r.allow + r.approve - moved, kept: r.kept, skipped: 0, review: 0 }, tools: r.changed.map((x) => x.name).slice(0, 60) });
      continue;
    }
    if (!noHint(tools)) continue;
    const changedNow = new Set(Array.isArray(mcpOf(c).last_discovery?.changed) ? mcpOf(c).last_discovery.changed : []);
    let moved = 0, already = 0, kept = 0, skipped = 0, review = 0;
    const names = [];
    for (const t of tools) {
      const cls = classifyByName(t.name);
      if (cls !== 'read' || t.destructive || isTenantWrite(t.name)) { kept += 1; continue; }
      if (t.policy === 'allow') { already += 1; continue; }
      // Lo que está en «No usar» a propósito no se toca: si lo puso una persona, o si Teamit la apagó porque cambió desde
      // que se revisó (eso lo revisa una persona en Integraciones).
      if (t.policy === 'off' && t.decided) { if (changedNow.has(t.name)) review += 1; else skipped += 1; continue; }
      if (!dry) setToolPolicy(db, c.id, t.name, 'allow', { confirm: true, actor });
      moved += 1; names.push(t.name);
    }
    const detail = `${moved} consultas ${dry ? 'pasarían' : 'pasan'} a usarse solas, ${already} ya lo eran; ${kept} se quedan como están (cambian algo o no se sabe)${skipped ? `; ${skipped} en «No usar» por decisión de una persona` : ''}${review ? `; ${review} cambiaron desde que se revisaron: revísalas en Integraciones` : ''}.`;
    items.push({ ...item(c.name, moved ? (dry ? STATUS.plan : STATUS.done) : STATUS.already, detail), counts: { moved, already, kept, skipped, review }, tools: names.slice(0, 60) });
  }
  if (!items.length) items.push(item('Integraciones', STATUS.already, 'Todas las activas dicen qué herramientas solo leen.'));
  return stepOf('consultas', 'Consultas que el equipo usa solo', items);
}

/** Una regla de «permitir» vigente para cualquier agente y proyecto en esa herramienta. */
const ruleFor = (db, connectorId, tool) => db.prepare(
  "SELECT * FROM permission_rules WHERE kind = 'tool' AND effect = 'allow' AND revoked_at IS NULL AND agent_id IS NULL AND project_id IS NULL AND connector_id = ? AND (tool = ? OR tool IS NULL)",
).all(connectorId, tool).find((r) => ruleActive(db, r));

/** Crea (o reconoce) la regla de «permitir» de una herramienta. Devuelve el item del informe. */
function allowRule(db, c, t, { dry, author, note }) {
  if (t.policy === 'allow') return item(t.name, STATUS.already, 'Ya se usa sin preguntar.');
  if (t.policy === 'off') return item(t.name, STATUS.info, 'Está en «No usar»: actívala en Integraciones si el equipo debe usarla.');
  // Lo mismo que mira el motor de permisos (el hub cuenta como hub solo si de verdad lo es).
  const crit = criticalReason(classifyTool(toolForClassify(db, c.id, t.name)));
  if (crit) return item(t.name, STATUS.info, `Sigue preguntando: ${crit.why} (nunca se recuerda).`);
  if (ruleFor(db, c.id, t.name)) return item(t.name, STATUS.already, 'Ya tenía su regla.');
  if (dry) return item(t.name, STATUS.plan, 'Se permitiría sin preguntar.');
  try {
    createRule(db, { effect: 'allow', kind: 'tool', agent_id: null, project_id: null, connector_id: c.id, tool: t.name, expiry: 'forever', note, source_ref: 'preparar_equipo' }, { actor: author, access: ADMIN });
    return item(t.name, STATUS.done, 'Permitida sin preguntar (cualquier agente, todos los proyectos, para siempre).');
  } catch (e) {
    return item(t.name, STATUS.failed, err(e));
  }
}

/** 3. Escrituras de diseño del hub: reglas recordadas de «permitir». */
function stepHubRules(db, { dry, author }) {
  const hub = findDesignHub(db);
  if (!hub) return stepOf('hub', 'Escrituras de diseño en el hub', [item('Hub de diseño', STATUS.failed, 'No hay hub de diseño en Integraciones: impórtalo de Claude Desktop y vuelve a pulsar.')]);
  if (!hub.enabled) return stepOf('hub', 'Escrituras de diseño en el hub', [item(hub.name, STATUS.failed, `${hub.reason || 'Está inactivo'}: actívalo en Integraciones y vuelve a pulsar.`)]);
  const c = getMcp(db, hub.id);
  const tools = toolsOf(db, hub.id);
  const out = [];
  const excluded = [];
  for (const t of tools) {
    const r = hubDesignRule(t.name);
    if (!r.ok) { if (DESIGN_EXCLUDE.some((x) => x.test(t.name)) && classifyByName(t.name) !== 'read') excluded.push(t.name); continue; }
    // Lo que está en «No usar» a propósito (una persona, o Teamit porque cambió desde que se revisó) no se toca.
    if (t.policy === 'off' && t.decided) { out.push(item(t.name, STATUS.info, 'En «No usar» (por una persona o porque cambió desde que se revisó): no se toca.')); continue; }
    out.push(allowRule(db, c, t, { dry, author, note: 'Escritura de diseño del hub: solo toca documentos de diseño, nunca tenants reales.' }));
  }
  const n = (s) => out.filter((i) => i.status === s).length;
  const summary = `${n(STATUS.done)} permitidas ahora, ${n(STATUS.plan)} se permitirían, ${n(STATUS.already)} ya lo estaban, ${n(STATUS.info)} siguen preguntando${excluded.length ? `; ${excluded.length} excluidas (tocan sistemas reales o ejecutan scripts): ${excluded.join(', ')}` : ''}.`;
  return stepOf('hub', `Escrituras de diseño en «${hub.name}»`, out, { summary, excluded });
}

/** 4. CMDB: solo log_intervention. Gestión: nada (lo decide siempre una persona). */
function stepCmdb(db, { dry, author }) {
  const items = [];
  for (const c of listMcp(db).filter((x) => x.enabled)) {
    const tools = toolsOf(db, c.id);
    if (isCmdb(c, tools)) {
      const t = tools.find((x) => x.name === 'log_intervention');
      if (!t) items.push(item(`${c.name} › log_intervention`, STATUS.failed, 'La CMDB no ofrece log_intervention.'));
      else if (t.policy === 'off' && t.decided) items.push(item(`${c.name} › log_intervention`, STATUS.info, 'En «No usar» por decisión de una persona: no se toca.'));
      else { const r = allowRule(db, c, t, { dry, author, note: 'Apuntar una intervención en la CMDB: el equipo lo hace sin preguntar.' }); items.push({ ...r, name: `${c.name} › ${r.name}` }); }
      const asks = tools.filter((x) => x.policy === 'approve' && x.name !== 'log_intervention').map((x) => x.name);
      if (asks.length) items.push(item(`${c.name} (resto de cambios)`, STATUS.info, `Siguen preguntando: ${asks.join(', ')}.`));
    } else if (isGestion(c)) {
      const asks = tools.filter((x) => x.policy === 'approve').map((x) => x.name);
      items.push(item(c.name, STATUS.info, `Sus ${asks.length} escrituras siguen preguntando: los tickets, tareas y proyectos se crean solo por Gestión y con confirmación.`));
    }
  }
  if (!items.length) items.push(item('CMDB', STATUS.info, 'No hay CMDB ni Gestión activas.'));
  return stepOf('cmdb', 'CMDB y Gestión', items);
}

/** 5. Integraciones de infraestructura apagadas: listar y activar (consultas solas, cambios con aprobación). */
async function stepInfra(db, vault, { dry, discover, actor }) {
  const items = [];
  for (const c of listMcp(db).filter((x) => !x.enabled && isInfra(x))) {
    // Sin sus credenciales no se arranca: se dice cuáles faltan y dónde se pegan.
    if (isAudit(c) && !isNative(c)) {
      const missing = missingCredentials(vault, c);
      if (missing.length) { items.push(item(c.name, STATUS.failed, `Se queda apagada: le ${missing.length === 1 ? 'falta' : 'faltan'} ${missing.map((m) => `«${m.label}»`).join(', ')}. Pégal${missing.length === 1 ? 'a' : 'as'} en Integraciones › ${c.name} › Credenciales y vuelve a pulsar.`)); continue; }
    }
    if (dry) { items.push(item(c.name, STATUS.plan, 'Se intentaría listar sus herramientas y activarla (consultas solas, cambios con aprobación).')); continue; }
    try {
      if (!isNative(c)) await discover(db, vault, c.id, { actor });
      const tools = toolsOf(db, c.id);
      if (!tools.length) {
        items.push(item(c.name, STATUS.failed, `Arranca pero no ofrece herramientas. ${fixFor(getMcp(db, c.id), 'credencial')}`));
        continue;
      }
      let reads = 0, writes = 0;
      if (isAudit(c)) {
        const r = applyAuditPolicies(db, c.id, { actor });
        setMcpEnabled(db, c.id, true, actor);
        items.push(item(c.name, STATUS.done, `Activa: ${r.allow} consultas que usan solos y ${r.approve} con aprobación (lanzar_auditoria y lo que escribe en el tenant del cliente).`));
        continue;
      }
      for (const t of tools) {
        const read = !t.destructive && !isTenantWrite(t.name) && (t.read_only || classifyByName(t.name) === 'read');
        setToolPolicy(db, c.id, t.name, read ? 'allow' : 'approve', { confirm: true, actor });
        if (read) reads += 1; else writes += 1;
      }
      setMcpEnabled(db, c.id, true, actor);
      items.push(item(c.name, STATUS.done, `Activa: ${reads} consultas que usan solos y ${writes} cambios con aprobación.`));
    } catch (e) {
      items.push(item(c.name, STATUS.failed, `Se queda apagada: ${err(e)}. ${fixFor(getMcp(db, c.id), e.message)}`));
    }
  }
  if (!items.length) items.push(item('Infraestructura', STATUS.already, 'No hay integraciones de infraestructura apagadas.'));
  return stepOf('infra', 'Integraciones de infraestructura (Zabbix, NinjaOne, UniFi, phpIPAM, auditorías M365)', items);
}

/** 6. Trabajo automático y autonomía del proyecto General. */
function stepAutonomy(db, { dry, actor, env, settingsFile, locked = [] }) {
  const items = [];
  const on = env.TEAMIT_AUTORUN !== '0';
  const saved = settingsFile ? readSettingsFile(settingsFile).autorun : undefined;
  if (on) items.push(item('Trabajo automático', STATUS.already, 'Encendido: los agentes empiezan solos lo que tienen asignado.'));
  else if (!settingsFile || locked.includes('autorun')) items.push(item('Trabajo automático', STATUS.failed, 'Lo apaga la variable TEAMIT_AUTORUN=0 al arrancar: quítala y reinicia Teamit.'));
  else if (saved === true) items.push(item('Trabajo automático', STATUS.already, 'Guardado como encendido: se aplica al reiniciar Teamit.'));
  else if (dry) items.push(item('Trabajo automático', STATUS.plan, 'Se encendería (al reiniciar Teamit).'));
  else {
    try { writeSettingsFile(settingsFile, { ...readSettingsFile(settingsFile), autorun: true }); items.push(item('Trabajo automático', STATUS.done, 'Encendido: se aplica al reiniciar Teamit.')); } catch (e) { items.push(item('Trabajo automático', STATUS.failed, err(e))); }
  }
  const p = db.prepare("SELECT id, name, allow_actions, autonomy FROM projects WHERE id = 'general'").get();
  if (!p) items.push(item('Proyecto General', STATUS.failed, 'No existe el proyecto General.'));
  else if (p.allow_actions && p.autonomy === 'autonomo') items.push(item(p.name, STATUS.already, 'En «actúan solos»: planes y cambios ordinarios sin esperar (lo crítico sigue preguntando).'));
  else if (dry) items.push(item(p.name, STATUS.plan, `Pasaría de «${p.allow_actions ? p.autonomy : 'consultar'}» a «actúan solos».`));
  else {
    db.prepare("UPDATE projects SET allow_actions = 1, autonomy = 'autonomo' WHERE id = 'general'").run();
    logEvent(db, { actor, type: 'project_autonomy', entity_type: 'project', entity_id: 'general', project_id: 'general', detail: { from: p.allow_actions ? p.autonomy : 'consultar', to: 'autonomo', via: 'preparar_equipo' } });
    items.push(item(p.name, STATUS.done, `De «${p.allow_actions ? p.autonomy : 'consultar'}» a «actúan solos».`));
  }
  return stepOf('autonomia', 'Trabajo automático y autonomía', items);
}

/** 7. Qué puede hacer el equipo solo, qué sigue preguntando y qué está bloqueado. */
export function teamStatus(db, { env = process.env } = {}) {
  const alone = [], asks = [], blocked = [];
  const rules = db.prepare("SELECT connector_id, COUNT(*) AS n FROM permission_rules WHERE kind = 'tool' AND effect = 'allow' AND revoked_at IS NULL GROUP BY connector_id").all();
  const rulesOf = (id) => Number(rules.find((r) => r.connector_id === id)?.n ?? 0);
  for (const c of listMcp(db)) {
    const tools = toolsOf(db, c.id);
    if (!c.enabled) {
      if (isInfra(c)) blocked.push(`${c.name}: apagada${mcpOf(c).last_discovery?.ok === false ? ` (${String(mcpOf(c).last_discovery.error).slice(0, 120)})` : ''}.`);
      continue;
    }
    const allow = tools.filter((t) => t.policy === 'allow').length;
    const approve = tools.filter((t) => t.policy === 'approve').length;
    const ruled = rulesOf(c.id);
    if (allow || ruled) alone.push(`${c.name}: ${allow} consultas${ruled ? ` y ${ruled} cambios con regla` : ''} sin preguntar.`);
    if (approve - ruled > 0) asks.push(`${c.name}: ${approve - ruled} cambios piden aprobación${isGestion(c) ? ' (tickets y proyectos, siempre con confirmación)' : ''}.`);
    if (mcpOf(c).auth_error) blocked.push(`${c.name}: su sistema rechazó la credencial; pega una nueva en Integraciones.`);
  }
  let sbx = null;
  try { sbx = loadSandboxConfig(env); } catch { sbx = null; }
  if (sbx?.mode === 'none' && !sbx.allowUnsandboxedActions) {
    blocked.push('Ejecutar órdenes en la consola de este PC: no hay aislamiento en Windows. El trabajo se hace con los conectores; lo que necesita una consola, en una máquina del laboratorio o lo ejecuta una persona.');
  }
  return { alone, asks, blocked };
}

/* ------------------------------------------------------------------ todo junto */

let running = null;

/**
 * Pone el equipo a trabajar. opts = { dryRun, author, actor, env, settingsFile, discover }. Devuelve el informe:
 * { dry_run, author, at, steps: [{ id, title, status, items: [{ name, status, detail }] }], status: { alone, asks, blocked } }.
 * Dos a la vez no: el segundo recibe un 409.
 */
export async function prepareTeam(db, vault, { dryRun = false, author = DEFAULT_AUTHOR, env = process.env, settingsFile = null, locked = [], discover = discoverTools } = {}) {
  if (running) throw Object.assign(new Error('Ya se está preparando el equipo: espera a que termine'), { status: 409 });
  const dry = !!dryRun;
  const actor = String(author || DEFAULT_AUTHOR).slice(0, 120);
  running = (async () => {
    const steps = [];
    steps.push(await stepDiscover(db, vault, { dry, discover, actor }));
    steps.push(stepReads(db, { dry, actor }));
    steps.push(stepHubRules(db, { dry, author: actor }));
    steps.push(stepCmdb(db, { dry, author: actor }));
    steps.push(await stepInfra(db, vault, { dry, discover, actor }));
    steps.push(stepAutonomy(db, { dry, actor, env, settingsFile, locked }));
    const report = { dry_run: dry, author: actor, at: Date.now(), steps, status: teamStatus(db, { env }) };
    if (!dry) {
      // Lo que cambió, paso a paso, en el registro (quién y qué); y el resumen al final.
      for (const s of steps) {
        const changed = s.items.filter((i) => i.status === STATUS.done || i.status === STATUS.failed);
        if (!changed.length) continue;
        logEvent(db, { actor, type: 'preparar_equipo', entity_type: 'settings', entity_id: s.id, detail: { step: s.id, status: s.status, items: changed.slice(0, 80).map((i) => ({ name: i.name, status: i.status, detail: String(i.detail).slice(0, 200) })) } });
      }
      logEvent(db, { actor, type: 'preparar_equipo', entity_type: 'settings', entity_id: 'resumen', detail: { steps: steps.map((s) => ({ id: s.id, status: s.status })), alone: report.status.alone.length, asks: report.status.asks.length, blocked: report.status.blocked.length } });
    }
    return report;
  })();
  try { return await running; } finally { running = null; }
}

/** ¿Falta algo? (para el aviso de Hoy): lo que haría sin tocar nada, salvo volver a listar e infraestructura. */
export async function prepNeeded(db, { env = process.env, settingsFile = null, locked = [] } = {}) {
  const ran = db.prepare("SELECT MAX(at) AS at FROM events WHERE type = 'preparar_equipo' AND entity_id = 'resumen'").get()?.at ?? null;
  const steps = [stepReads(db, { dry: true }), stepHubRules(db, { dry: true }), stepCmdb(db, { dry: true }), stepAutonomy(db, { dry: true, env, settingsFile, locked })];
  const pending = steps.flatMap((s) => s.items.filter((i) => i.status === STATUS.plan).map((i) => `${s.title}: ${i.name}`));
  return { incomplete: !ran || pending.length > 0, last_run: ran, pending: pending.slice(0, 20), pending_count: pending.length };
}

/* ------------------------------------------------------------------ en texto (la línea de órdenes) */

const LABEL = { hecho: 'hecho', ya_estaba: 'ya estaba', no_se_pudo: 'no se pudo', se_haria: 'se haría', info: 'sigue igual' };

export function formatReport(r) {
  const out = [];
  out.push(r.dry_run ? 'Poner el equipo a trabajar — SIMULACIÓN (no se ha cambiado nada)' : `Poner el equipo a trabajar — hecho por ${r.author}`);
  r.steps.forEach((s, i) => {
    out.push('', `${i + 1}. ${s.title}: ${LABEL[s.status] ?? s.status}`);
    if (s.summary) out.push(`   ${s.summary}`);
    // Del hub se cuentan los grupos (son cientos); de lo demás, cada elemento.
    const list = s.id === 'hub' ? s.items.filter((x) => x.status === STATUS.failed) : s.items;
    for (const it of list.slice(0, 40)) out.push(`   - ${it.name}: ${LABEL[it.status] ?? it.status}${it.detail ? ` — ${it.detail}` : ''}`);
    if (list.length > 40) out.push(`   … y ${list.length - 40} más`);
  });
  out.push('', '7. Cómo queda el equipo');
  out.push('   Hace solo:', ...(r.status.alone.length ? r.status.alone.map((x) => `   - ${x}`) : ['   - (nada todavía)']));
  out.push('   Sigue preguntando:', ...(r.status.asks.length ? r.status.asks.map((x) => `   - ${x}`) : ['   - (nada)']));
  out.push('   Bloqueado:', ...(r.status.blocked.length ? r.status.blocked.map((x) => `   - ${x}`) : ['   - (nada)']));
  return out.join('\n');
}
