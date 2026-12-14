import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { contentType, webFile } from './webui.js';
import { RunError, runTicket } from './runner.js';
import {
  AuthError, ROLES, createLimiter, createSession, createUser, currentUser, destroySession, destroyUserSessions,
  dummyVerify, cookieHeader, hashPassword, publicUser, sessionToken, validatePassword, verifyPassword,
} from './auth.js';
import { AgentError, createAgent, validateAgent } from './agents.js';
import { makeAccess, targetOf } from './access.js';
import { approvalsApi } from './api_approvals.js';
import { permisosApi } from './api_permisos.js';
import { createPrepTokens, equipoApi } from './api_equipo.js';
import { inboxApi } from './inbox.js';
import { avisosApi } from './api_avisos.js';
import { timeApi } from './api_time.js';
import { setTimeDeps } from './timeassist.js';
import { peopleApi } from './api_people.js';
import { teamApi } from './api_team.js';
import { workApi } from './api_work.js';
import { pendientesApi } from './api_pendientes.js';
import { remindersApi } from './api_reminders.js';
import { userPrefsApi } from './api_userprefs.js';
import { aprendizajeApi } from './api_aprendizaje.js';
import { panelsApi, ticketPanels } from './api_panels.js';
import { vistasApi } from './api_vistas.js';
import { autonomyFields } from './autonomy.js';
import { recordUndo, undoApi } from './undo.js';
import { vaultApi } from './api_vault.js';
import { createConnectFlows } from './vault_connect.js';
import { labApi } from './api_lab.js';
import { createLabTests } from './lab.js';
import { createProxmox } from './proxmox.js';
import { vmsApi } from './api_vms.js';
import { VmError } from './vms.js';
import { setupNeeded, systemApi, systemPublicApi } from './api_system.js';
import { appVersion, isLoopback, sameToken } from './appmode.js';
import { ProxmoxError } from './proxmox.js';
import { VaultError } from './vault/vault.js';
import { ApprovalError } from './approvals.js';
import { AuditError, assertCanClose, publicProject } from './audit.js';
import { auditApi } from './api_audit.js';
import { reviewsApi } from './api_reviews.js';
import { designHubApi } from './api_design_hub.js';
import { indicarApi } from './indicar.js';
import { chatApi } from './api_chat.js';
import { onChatChange } from './chat.js';
import { mcpApi } from './api_mcp.js';
import { browserApi } from './api_browser.js';
import { voiceApi } from './api_voice.js';
import { openedScreen, watchApi } from './api_watch.js';
import { managerApi } from './api_manager.js';
import { useManagerWorker } from './manager.js';
import { backupName, backupTo } from './backups.js';
import { logEvent } from './events.js';
import { cerebroApi } from './api_cerebro.js';
import { handleCerebroMcp } from './cerebro_mcp.js';
import { HABILIDADES_PATH, handleHabilidadesMcp } from './habilidades_mcp.js';
import { slaHours } from './runner.js';
import { parseRules } from './egress.js';
import { createWorker } from './queue.js';
import { rollupParents } from './rollup.js';
import { onTicketStatusChange } from './learning.js';
import { learningApi } from './api_learning.js';
import { listSkills, setDeclaredSkills } from './skills.js';
import { waitingOn } from './messaging.js';
import { ExpertError, createExpert, publicAgent, validateExpert } from './experts.js';
import {
  IMPROVEMENT_STATUSES, createImprovement, deliverImprovement, publicImprovement,
} from './improvements.js';
import { ConnectorError, availableConnectors, publicConnector, validateConnector } from './connectors.js';

const STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'done', 'blocked'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const VERSION = appVersion();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const JOB_STATUS = "(SELECT status FROM jobs j WHERE j.ticket_id = t.id AND j.status IN ('queued', 'running') LIMIT 1) AS job_status";

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data: blob: https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function send(res, status, body, headers = {}) {
  res.auditEntity = body && typeof body === 'object' && typeof body.id === 'string' ? body.id : undefined;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(data);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'Cuerpo demasiado grande');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON no válido');
  }
}

/** Fecha limite: milisegundos o fecha ISO. null la quita. Devuelve ms o null; lanza 400 si no es valida. */
function parseDue(v, { mustBeFuture = false } = {}) {
  if (v === null || v === undefined || v === '') return null;
  const ms = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(ms) || ms > Date.now() + 10 * 365 * 86_400_000 || ms < 0) throw new HttpError(400, 'due_at no es una fecha valida');
  if (mustBeFuture && ms < Date.now() - 60_000) throw new HttpError(400, 'La fecha límite ya ha pasado');
  return Math.round(ms);
}

function requireText(value, field, max) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${field} es obligatorio`);
  if (value.length > max) throw new HttpError(400, `${field} supera ${max} caracteres`);
  return value.trim();
}

/** Crea el servidor HTTP (API + panel). No lo arranca: lo hace quien lo llama. */
// Rutas de configuracion: solo administradores (lectura abierta a todos los usuarios, salvo usuarios).
const ADMIN_RESOURCES = new Set(['projects', 'connectors', 'experts', 'agents', 'notifications']);

/**
 * `insecureNoAuth` solo existe para los tests: index.js nunca lo activa.
 * `secureCookie` marca la cookie como Secure (ponlo si el panel va detras de HTTPS).
 */
export function createApp({
  db, runtime, fetch: fetchImpl, insecureNoAuth = false, secureCookie = false, settings = {},
  bus, worker, concurrency, lastBackup = () => null, streamPingMs = 25_000, notifier = null, vault = null, vms = null,
  // Modo aplicación (lanzador de escritorio): ajustes en fichero, reinicio supervisado y alta de la primera cuenta. Ver appmode.js.
  app = null,
  // Laboratorio: en las pruebas se puede sustituir el cliente de Proxmox y el sondeo del certificado.
  lab = {},
  // Mi tiempo: en las pruebas se sustituye la llamada al conector que imputa (nunca se llama a uno de verdad).
  timeCaller = null, timeClock = null,
  // «Conectar Microsoft 365»: en las pruebas se sustituye la espera entre reintentos (nunca se llama a Microsoft de verdad).
  connectOptions = {},
  // Recordatorios: en las pruebas se sustituyen las herramientas que lee el detector (nunca un conector de verdad).
  reminderTools = null,
}) {
  // `bus` reparte los avisos de cambio a los paneles abiertos (flujo /api/stream); `worker` es la cola de ejecuciones.
  // Lo que el chat imputa («sí» a «¿Lo imputo?») usa el mismo conector y el mismo reloj que «Mi tiempo» (en las pruebas, simulados).
  if (timeCaller || timeClock) setTimeDeps({ caller: timeCaller, clock: timeClock });
  const events = bus ?? new EventEmitter();
  events.setMaxListeners(0);
  const connect = vault ? createConnectFlows({ db, vault, fetch: fetchImpl ?? globalThis.fetch, ...connectOptions, onChange: () => {
    events.emit('event', { type: 'changed', resource: 'vault', id: null });
    events.emit('event', { type: 'changed', resource: 'connectors', id: null });
  } }) : null;
  const jobs = worker ?? createWorker(db, runtime, { fetch: fetchImpl, bus: events, concurrency, vault, vms });
  // Lo que el IT Manager encarga a un agente (src/manager.js) se pone en la misma cola.
  useManagerWorker(jobs);
  const labTests = vault && vms ? createLabTests({ db, vault, vms, createClient: lab.createClient ?? createProxmox }) : null;
  const limiter = createLimiter({ max: 5 });
  const ipLimiter = createLimiter({ max: 30 });
  const agentExists = (id) => !!db.prepare('SELECT 1 AS x FROM agents WHERE id = ? AND retired_at IS NULL').get(id);
  const agentOut = (a) => ({ ...publicAgent(a), skills: listSkills(db, a.id) });

  function ticketWithDetail(id) {
    const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
    if (!ticket) throw new HttpError(404, 'Ticket no encontrado');
    const comments = db
      .prepare('SELECT * FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at')
      .all(id);
    const runs = db.prepare('SELECT * FROM runs WHERE ticket_id = ? ORDER BY started_at DESC').all(id);
    const subtickets = db
      .prepare('SELECT id, title, status, priority, assignee_id FROM tickets WHERE parent_id = ? ORDER BY created_at')
      .all(id);
    const messages = db.prepare('SELECT * FROM messages WHERE ticket_id = ? ORDER BY created_at').all(id);
    const job = db.prepare("SELECT * FROM jobs WHERE ticket_id = ? AND status IN ('queued', 'running') ORDER BY enqueued_at DESC LIMIT 1").get(id) ?? null;
    const lastJob = db.prepare("SELECT * FROM jobs WHERE ticket_id = ? AND status IN ('failed', 'cancelled') ORDER BY finished_at DESC LIMIT 1").get(id) ?? null;
    const position = job?.status === 'queued'
      ? Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued' AND (priority < ? OR (priority = ? AND enqueued_at < ?))").get(job.priority, job.priority, job.enqueued_at).n) + 1
      : null;
    const approval = db.prepare('SELECT id, status, decided_by, decided_at, note, expires_at, created_at, plan_run_id, consumed_run_id FROM approvals WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 1').get(id) ?? null;
    // Paneles: el de arriba (de un vistazo) y el de cada comentario de un agente, con el texto sin el bloque ```panel.
    const pn = ticketPanels(db, ticket, comments);
    return { ...ticket, comments: pn.comments, panel: pn.panel, runs, subtickets, messages, waiting_on: waitingOn(db, id), job, queue_position: position, last_failed_job: lastJob, approval };
  }

  async function authApi(req, res, user, sub) {
    const ip = req.socket.remoteAddress ?? '?';
    if (sub === 'login' && req.method === 'POST') {
      const body = await readJson(req);
      const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const key = `${ip}|${username}`;
      limiter.check(key);
      ipLimiter.check(ip);
      const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      let ok = false;
      if (row && !row.disabled) ok = await verifyPassword(password, row.password_hash);
      else await dummyVerify(password);
      if (!ok) {
        limiter.fail(key);
        ipLimiter.fail(ip);
        logEvent(db, { actor: `anon:${ip}`, type: 'login_failed', detail: { username: username.slice(0, 40) } });
        throw new HttpError(401, 'Usuario o contraseña incorrectos');
      }
      limiter.reset(key);
      const token = createSession(db, row.id);
      logEvent(db, { actor: `user:${row.username}`, type: 'login' });
      return send(res, 200, { user: publicUser(row) }, { 'set-cookie': cookieHeader(token, { secure: secureCookie }) });
    }
    if (sub === 'logout' && req.method === 'POST') {
      const t = sessionToken(req);
      if (t) destroySession(db, t);
      return send(res, 200, { ok: true }, { 'set-cookie': cookieHeader('', { secure: secureCookie, clear: true }) });
    }
    // Para la pantalla del navegador: ¿hay sesión? Sin 401, así la pantalla de entrada no deja un error en la consola.
    if (sub === 'session' && req.method === 'GET') return send(res, 200, { user: user ? publicUser(user) : null });
    if (sub === 'me' && req.method === 'GET') {
      if (!user) throw new HttpError(401, 'No has iniciado sesión');
      const acc = makeAccess(db, user);
      return send(res, 200, { user: publicUser(user), projects: db.prepare('SELECT id FROM projects').all().filter((p) => acc.can(p.id)).map((p) => ({ id: p.id, role: acc.role(p.id) })) });
    }
    if (sub === 'password' && req.method === 'POST') {
      if (!user) throw new HttpError(401, 'No has iniciado sesión');
      const body = await readJson(req);
      if (!(await verifyPassword(String(body.current ?? ''), user.password_hash))) {
        throw new HttpError(403, 'La contraseña actual no es correcta');
      }
      validatePassword(body.new);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(body.new), user.id);
      destroyUserSessions(db, user.id, sessionToken(req)); // cierra el resto de sesiones
      return send(res, 200, { ok: true });
    }
    throw new HttpError(404, 'Ruta no encontrada');
  }

  const activeAdmins = (exceptId) =>
    Number(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?").get(exceptId).n);

  async function usersApi(req, res, user, id) {
    const target = () => {
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      if (!u) throw new HttpError(404, 'Usuario no encontrado');
      return u;
    };
    if (!id && req.method === 'GET') {
      return send(res, 200, db.prepare('SELECT * FROM users ORDER BY created_at').all().map(publicUser));
    }
    if (!id && req.method === 'POST') {
      const body = await readJson(req);
      const uid = await createUser(db, { username: body.username, password: body.password, role: body.role ?? 'member' });
      for (const pr of Array.isArray(body.projects) ? body.projects : []) {
        const pid = typeof pr === 'string' ? pr : pr?.project_id;
        if (db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(pid)) {
          db.prepare('INSERT OR REPLACE INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?)').run(pid, uid, pr?.role === 'manager' ? 'manager' : 'member', Date.now());
        }
      }
      return send(res, 201, publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(uid)));
    }
    if (id && req.method === 'PATCH') {
      const cur = target();
      const body = await readJson(req);
      const sets = {};
      if ('role' in body) {
        if (!ROLES.includes(body.role)) throw new HttpError(400, 'role no válido');
        sets.role = body.role;
      }
      if ('disabled' in body) sets.disabled = body.disabled ? 1 : 0;
      const losesAdmin = cur.role === 'admin' && !cur.disabled && ((sets.role ?? cur.role) !== 'admin' || sets.disabled === 1);
      if (losesAdmin && activeAdmins(cur.id) === 0) throw new HttpError(409, 'Debe quedar al menos un administrador activo');
      if (body.password !== undefined) sets.password_hash = await hashPassword(validatePassword(body.password));
      const keys = Object.keys(sets);
      if (!keys.length) throw new HttpError(400, 'Nada que actualizar');
      db.prepare(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => sets[k]), id);
      // Cambiar contrasena, rol o desactivar cierra las sesiones abiertas de ese usuario.
      destroyUserSessions(db, id, id === user.id && !('password' in body) && sets.disabled !== 1 ? sessionToken(req) : null);
      return send(res, 200, publicUser(target()));
    }
    if (id && req.method === 'DELETE') {
      const cur = target();
      if (cur.id === user.id) throw new HttpError(409, 'No puedes borrar tu propio usuario');
      if (cur.role === 'admin' && !cur.disabled && activeAdmins(cur.id) === 0) {
        throw new HttpError(409, 'Debe quedar al menos un administrador activo');
      }
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      return send(res, 200, { deleted: id });
    }
    throw new HttpError(404, 'Ruta no encontrada');
  }

  async function api(req, res, url, user) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // sin "api"
    const [resource, id, sub] = parts;

    // Vuelta del proveedor OAuth tras autorizar. El navegador llega desde otro sitio (la cookie de sesion no viaja), asi que
    // la protege el `state`: secreto, de un solo uso, ligado a quien inicio el proceso y valido 10 minutos.
    if (resource === 'vault' && id === 'oauth' && sub === 'callback' && req.method === 'GET') {
      const page = (status, title, text) => {
        const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS });
        res.end(`<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><body style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em"><h1>${esc(title)}</h1><p>${esc(text)}</p>`);
      };
      if (!vault) return page(409, 'Vault no activo', 'Este servidor no tiene el vault de secretos activo.');
      try {
        const r = await vault.oauthCallback({ state: url.searchParams.get('state'), code: url.searchParams.get('code'), error: url.searchParams.get('error') });
        logEvent(db, { actor: 'system', type: 'oauth_authorized', entity_type: 'secret', entity_id: r.name });
        events.emit('event', { type: 'changed', resource: 'vault', id: null });
        return page(200, 'Autorizado', `La credencial "${r.name}" ya esta autorizada. Puedes cerrar esta pestana y volver al panel.`);
      } catch (e) {
        return page(e.status && e.status < 500 ? e.status : 502, 'No se pudo autorizar', e.message);
      }
    }
    if (await systemPublicApi({ db, app, req, res, parts, h: { send, readJson, HttpError }, limiter: ipLimiter, secureCookie })) return undefined;
    if (resource === 'auth') return authApi(req, res, user, id);
    // «Poner el equipo a trabajar»: el botón (administrador) o la línea de órdenes de este equipo con su código de un solo uso.
    if (resource === 'equipo' && await equipoApi({ db, vault, app, tokens: prepTokens, req, res, user, parts, env: process.env, h: { send, readJson, HttpError } })) return undefined;
    if (!user) throw new HttpError(401, 'No has iniciado sesión');
    const isAdmin = user.role === 'admin';
    if (resource === 'users') {
      if (!isAdmin) throw new HttpError(403, 'Solo para administradores');
      return usersApi(req, res, user, id);
    }
    // Excepcion: pedir que se valide una hipotesis es encargar trabajo (como crear un ticket), no configurar el proyecto.
    const asksHypothesis = resource === 'projects' && sub === 'lab' && parts[3] === 'hypotheses' && parts.length === 4;
    if (!isAdmin && !asksHypothesis && ((ADMIN_RESOURCES.has(resource) && req.method !== 'GET') || sub === 'deliver')) {
      throw new HttpError(403, 'Solo los administradores pueden cambiar la configuración');
    }

    // «Cerebro» (prompts, instrucciones de los agentes y habilidades): solo administradores.
    if (resource === 'cerebro') {
      if (!isAdmin) throw new HttpError(403, 'Solo para administradores');
      if (await cerebroApi({ db, runtime, req, res, user, parts, env: process.env, h: { send, readJson, HttpError } })) return undefined;
      throw new HttpError(404, 'Ruta no encontrada');
    }

    // Vault de secretos: solo administradores (ni siquiera para leer los metadatos).
    if (resource === 'vault') {
      if (!isAdmin) throw new HttpError(403, 'Solo para administradores');
      if (await vaultApi({ db, vault, connect, req, res, url, user, parts, h: { send, readJson, HttpError } })) return undefined;
      throw new HttpError(404, 'Ruta no encontrada');
    }

    // Permisos por proyecto: un miembro solo llega a lo que cuelga de sus proyectos (lo demas responde como si no existiera).
    const access = makeAccess(db, user);
    if (!access.admin) {
      const qp = url.searchParams.get('project_id');
      if (qp && !access.can(qp)) throw new HttpError(404, 'Proyecto no encontrado');
      if (id && id !== 'edges' && !(resource === 'vms' && id === 'pending')) {
        const t = targetOf(db, resource, id);
        if (t) {
          if (t.kind === 'none' || (t.kind === 'project' && !access.can(t.id))) throw new HttpError(404, 'No encontrado');
          if (t.kind === 'global' && req.method !== 'GET' && resource === 'memory') throw new HttpError(403, 'Solo los administradores modifican la memoria global');
        }
      }
    }
    {
      const helpers = { send, readJson, HttpError, jobs };
      if (await learningApi({ db, req, res, url, user, parts, env: process.env, h: helpers, access })) return undefined;
      if (await auditApi({ db, req, res, url, user, parts, env: process.env, h: helpers, access })) return undefined;
      if (await reviewsApi({ db, runtime, req, res, url, user, parts, env: process.env, h: helpers, access })) return undefined;
      // «Indicar cómo hacerlo»: redirigir una petición de un agente, las rutas recordadas y «Ya está añadido».
      if (await indicarApi({ db, vault, vms, runtime, req, res, user, parts, h: helpers, access, worker: jobs })) return undefined;
      if (await designHubApi({ db, vault, req, res, user, parts, h: helpers })) return undefined;
      if (await mcpApi({ db, vault, req, res, url, user, parts, env: process.env, h: helpers, access })) return undefined;
      if (await browserApi({ db, req, res, url, user, parts, env: process.env, h: helpers, access })) return undefined;
      if (await voiceApi({ db, vault, req, res, url, user, parts, env: process.env, fetch: fetchImpl ?? globalThis.fetch, h: helpers })) return undefined;
      if (await watchApi({ db, runtime, vault, settings, worker: jobs, req, res, url, user, parts, env: process.env, h: helpers, access, caller: timeCaller })) return undefined;
      // «El Manager digiere»: el parte del día, lo que haría, lo que ha hecho, lo que ha aprendido y «Qué vigilo».
      if (await managerApi({ db, runtime, vault, worker: jobs, req, res, url, user, parts, env: process.env, h: helpers, access, caller: timeCaller })) return undefined;
      if (await chatApi({ db, runtime, vault, settings, worker: jobs, req, res, url, user, parts, env: process.env, h: helpers, access, caller: timeCaller })) return undefined;
      if (await approvalsApi({ db, req, res, url, user, parts, env: process.env, h: helpers, access })) return undefined;
      // Permisos recordados: reglas de «permitir siempre» / «no, nunca» y la respuesta de tres vías a cualquier petición de acceso.
      if (await permisosApi({ db, vault, vms, runtime, req, res, user, parts, env: process.env, h: helpers, access })) return undefined;
      // Proyectos de trabajo (encargos del equipo) y reconocimientos a los agentes.
      if (await workApi({ db, req, res, url, user, parts, h: helpers, access, runtime, vault })) return undefined;
      // Hoy pide la bandeja con ?open=1 al abrirse: los avisos pendientes se vuelven a comprobar si hace más de 10 min.
      if (parts[0] === 'inbox' && !parts[1] && req.method === 'GET' && url.searchParams.get('open') === '1') openedScreen({ db, runtime, vault, settings, env: process.env, user, caller: timeCaller });
      if (await inboxApi({ db, req, res, url, user, parts, h: helpers, access, worker: jobs, vault })) return undefined;
      // «Solo lo mío»: qué te interrumpe, el resumen del equipo y la oferta de silenciar una vigilancia. Solo lo tuyo.
      if (await avisosApi({ db, req, res, user, parts, h: helpers, access, vault })) return undefined;
      // Mi tiempo: solo los datos de quien pregunta (ni siquiera un administrador ve los de otra persona).
      if (await timeApi({ db, runtime, vault, req, res, url, user, parts, h: helpers, caller: timeCaller, clock: timeClock })) return undefined;
      // Equipo humano: mismo llamador de conectores de la cuenta que «Mi tiempo» (simulado en las pruebas).
      if (await peopleApi({ db, runtime, vault, req, res, url, user, parts, h: helpers, caller: timeCaller })) return undefined;
      // Carga del equipo en Gestión (Personas y Hoy): el resumen lo ve cualquiera; el detalle, como la ficha de la persona.
      if (await teamApi({ db, runtime, vault, req, res, url, user, parts, h: helpers, caller: timeCaller })) return undefined;
      // «Te esperan en Gestión»: lo que espera a cada administrador en Gestión, con la propuesta del equipo. Solo lo suyo.
      if (await pendientesApi({ db, runtime, vault, req, res, url, user, parts, env: process.env, h: helpers, access, caller: timeCaller })) return undefined;
      // Recordatorios: solo los de quien pregunta.
      if (await remindersApi({ db, runtime, vault, req, res, url, user, parts, h: helpers, tools: reminderTools })) return undefined;
      // Lo que sé de ti: solo las preferencias de quien pregunta.
      if (await userPrefsApi({ db, req, res, user, parts, h: helpers })) return undefined;
      // Diario de aprendizaje: lo que aprendió cada día, sus dudas y propuestas. Solo lo de quien pregunta.
      if (await aprendizajeApi({ db, req, res, user, parts, h: helpers })) return undefined;
      // Paneles: «Hazme un panel», el panel del día y las decisiones que se resuelven en el servidor.
      if (await panelsApi({ db, runtime, vault, req, res, url, user, parts, h: helpers, access })) return undefined;
      // Vistas: pantallas hechas con piezas del catálogo, «Mis artefactos» y sus datos (solo lo de quien pregunta).
      if (await vistasApi({ db, runtime, req, res, user, parts, h: helpers })) return undefined;
      if (await undoApi({ db, req, res, user, parts, h: helpers, worker: jobs })) return undefined;
      if (await labApi({ db, vault, vms, labTests, worker: jobs, req, res, user, parts, h: helpers, access, ...lab })) return undefined;
      if (await vmsApi({ db, vault, vms, req, res, url, user, parts, h: helpers, access })) return undefined;
      if (await systemApi({ db, app, req, res, user, parts, env: process.env, h: helpers })) return undefined;
    }

    if (resource === 'agents') {
      const agent = (aid) => {
        const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(aid);
        if (!a) throw new HttpError(404, 'Agente no encontrado');
        return a;
      };
      if (!id && req.method === 'GET') {
        return send(res, 200, db.prepare('SELECT * FROM agents ORDER BY created_at, id').all().map(agentOut));
      }
      if (!id && req.method === 'POST') {
        const body = await readJson(req);
        const aid = createAgent(db, validateAgent(db, body));
        if (Array.isArray(body.skills)) setDeclaredSkills(db, aid, body.skills);
        return send(res, 201, agentOut(agent(aid)));
      }
      if (id && req.method === 'GET') return send(res, 200, agentOut(agent(id)));
      if (id && req.method === 'PATCH') {
        const cur = agent(id);
        if (cur.kind === 'expert') throw new HttpError(409, 'Los expertos se editan en /api/experts');
        const body = await readJson(req);
        const f = validateAgent(db, body, cur);
        const keys = Object.keys(f);
        if (!keys.length && !Array.isArray(body.skills)) throw new HttpError(400, 'Nada que actualizar');
        if (keys.length) db.prepare(`UPDATE agents SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), id);
        if (Array.isArray(body.skills)) setDeclaredSkills(db, id, body.skills);
        return send(res, 200, agentOut(agent(id)));
      }
      if (id && req.method === 'DELETE') {
        const cur = agent(id);
        if (cur.manager_id === null) throw new HttpError(409, 'No se puede borrar al responsable raíz del organigrama');
        try {
          db.prepare('DELETE FROM agents WHERE id = ?').run(id);
        } catch {
          throw new HttpError(409, 'El agente tiene equipo a cargo, tickets o ejecuciones: reasignalos antes de borrarlo');
        }
        return send(res, 200, { deleted: id });
      }
    }

    // Resumen de solo lectura del entorno (se cambia con variables de entorno al arrancar).
    if (resource === 'settings' && req.method === 'GET') {
      if (!isAdmin) throw new HttpError(403, 'Solo para administradores');
      return send(res, 200, { ...settings, queue: jobs.status(), last_backup: lastBackup(), notifications: notifier ? notifier.status() : { enabled: false }, vault: vault ? { enabled: true, ...vault.status() } : { enabled: false } });
    }

    if (resource === 'projects') {
      const project = (pid) => {
        const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
        if (!p) throw new HttpError(404, 'Proyecto no encontrado');
        return p;
      };
      const fields = (body, current) => {
        const out = {};
        if (!current || 'name' in body) out.name = requireText(body.name, 'name', 100);
        if ('description' in body) out.description = String(body.description ?? '').slice(0, 5000);
        if ('budget_usd_month' in body) {
          const b = body.budget_usd_month;
          if (b !== null && (!Number.isFinite(b) || b < 0 || b > 1_000_000)) throw new HttpError(400, 'budget_usd_month debe ser un número >= 0 o null');
          out.budget_usd_month = b;
        }
        if ('origin_type' in body) {
          if (!['existing', 'new'].includes(body.origin_type)) throw new HttpError(400, 'origin_type debe ser "existing" o "new"');
          out.origin_type = body.origin_type;
        }
        if ('allow_actions' in body) {
          out.allow_actions = body.allow_actions ? 1 : 0;
          if (!('autonomy' in body)) out.autonomy = out.allow_actions ? (current && current.allow_actions && current.autonomy !== 'consultar' ? current.autonomy : 'proponer') : 'consultar';
        }
        if ('autonomy' in body) {
          const a = autonomyFields(body.autonomy);
          if (!a) throw new HttpError(400, 'autonomy debe ser consultar, proponer, confiar o autonomo');
          Object.assign(out, a);
        }
        if ('egress_allow' in body) {
          const list = Array.isArray(body.egress_allow) ? body.egress_allow.map((x) => String(x).trim()).filter(Boolean) : null;
          if (!list || list.length > 50) throw new HttpError(400, 'egress_allow debe ser una lista de hasta 50 destinos');
          const bad = list.find((x) => parseRules([x]).length !== 1);
          if (bad) throw new HttpError(400, `Destino no válido: ${bad} (usa host, host:puerto o *.dominio)`);
          out.egress_allow = JSON.stringify([...new Set(list)]);
        }
        // Navegador de los agentes: apagado por defecto; con él, solo van a los destinos de egress_allow.
        if ('browser_enabled' in body) out.browser_enabled = body.browser_enabled ? 1 : 0;
        if ('origin_notes' in body) out.origin_notes = String(body.origin_notes ?? '').slice(0, 10000);
        if ('workdir' in body) {
          const w = body.workdir;
          if (w !== null && (typeof w !== 'string' || !/^[\w.-]+(\/[\w.-]+)*$/.test(w) || w.split('/').includes('..'))) {
            throw new HttpError(400, 'workdir debe ser una ruta relativa sin ".."');
          }
          out.workdir = w;
        }
        return out;
      };
      if (!id && req.method === 'GET') {
        return send(res, 200, db.prepare('SELECT * FROM projects ORDER BY created_at, id').all().filter((p) => access.can(p.id)).map((p) => ({ ...publicProject(p), my_role: access.role(p.id) })));
      }
      if (!id && req.method === 'POST') {
        const f = fields(await readJson(req), null);
        const pid = randomUUID();
        db.prepare('INSERT INTO projects (id, name, description, workdir, created_at) VALUES (?, ?, ?, ?, ?)').run(
          pid, f.name, f.description ?? '', f.workdir ?? null, Date.now(),
        );
        for (const k of ['budget_usd_month', 'origin_type', 'origin_notes', 'allow_actions', 'autonomy', 'egress_allow', 'browser_enabled']) {
          if (k in f) db.prepare(`UPDATE projects SET ${k} = ? WHERE id = ?`).run(f[k], pid);
        }
        logEvent(db, { actor: `user:${user.username}`, type: 'project_created_pending_audit', entity_type: 'project', entity_id: pid, project_id: pid });
        return send(res, 201, publicProject(project(pid)));
      }
      if (id && !sub && req.method === 'GET') return send(res, 200, publicProject(project(id)));
      if (id && !sub && req.method === 'PATCH') {
        const cur = project(id);
        const f = fields(await readJson(req), cur);
        const keys = Object.keys(f);
        if (!keys.length) throw new HttpError(400, 'Nada que actualizar');
        db.prepare(`UPDATE projects SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(
          ...keys.map((k) => f[k]), id,
        );
        if ('browser_enabled' in f && f.browser_enabled !== cur.browser_enabled) {
          logEvent(db, { actor: `user:${user.username}`, type: f.browser_enabled ? 'browser_enabled' : 'browser_disabled', entity_type: 'project', entity_id: id, project_id: id });
        }
        return send(res, 200, publicProject(project(id)));
      }
      // Quien tiene acceso al proyecto (solo administradores). PUT sustituye la lista completa.
      if (id && sub === 'members') {
        if (!isAdmin) throw new HttpError(403, 'Solo para administradores');
        project(id);
        if (req.method === 'PUT') {
          const body = await readJson(req);
          if (!Array.isArray(body.members)) throw new HttpError(400, 'members debe ser una lista');
          const rows = body.members.map((m) => {
            const u = db.prepare('SELECT * FROM users WHERE id = ? OR username = ?').get(m?.user_id ?? '', String(m?.username ?? '').toLowerCase());
            if (!u) throw new HttpError(400, `Usuario no encontrado: ${m?.username ?? m?.user_id}`);
            const role = m.role ?? 'member';
            if (!['member', 'manager'].includes(role)) throw new HttpError(400, 'role debe ser "member" o "manager"');
            return { user_id: u.id, role };
          });
          db.exec('BEGIN');
          try {
            db.prepare('DELETE FROM project_members WHERE project_id = ?').run(id);
            for (const r of rows) db.prepare('INSERT OR REPLACE INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?)').run(id, r.user_id, r.role, Date.now());
            db.exec('COMMIT');
          } catch (err) {
            db.exec('ROLLBACK');
            throw err;
          }
          logEvent(db, { actor: `user:${user.username}`, type: 'project_access_changed', entity_type: 'project', entity_id: id, project_id: id, detail: { members: rows.length } });
        }
        if (req.method === 'GET' || req.method === 'PUT') {
          return send(res, 200, db.prepare('SELECT m.user_id, u.username, m.role FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ? ORDER BY u.username').all(id));
        }
      }
      // Conectores efectivos del proyecto: compartidos + propios.
      if (id && sub === 'connectors' && req.method === 'GET') {
        project(id);
        return send(res, 200, availableConnectors(db, id));
      }
    }

    if (resource === 'jobs') {
      if (!id && req.method === 'GET') {
        const where = [];
        const args = [];
        for (const f of ['status', 'ticket_id']) if (url.searchParams.get(f)) { where.push(`${f} = ?`); args.push(url.searchParams.get(f)); }
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 200);
        const scope = access.sql('t.project_id');
        return send(res, 200, db.prepare(`SELECT j.* FROM jobs j JOIN tickets t ON t.id = j.ticket_id WHERE ${scope.clause} ${where.length ? 'AND ' + where.map((w) => 'j.' + w).join(' AND ') : ''} ORDER BY j.enqueued_at DESC LIMIT ?`).all(...scope.args, ...args, limit));
      }
      if (id && req.method === 'GET') {
        const j = jobs.getJob(id);
        if (!j) throw new HttpError(404, 'Trabajo no encontrado');
        return send(res, 200, j);
      }
    }

    // Copia de seguridad consistente de toda la base de datos (solo admin). Contiene datos sensibles.
    if (resource === 'backup' && req.method === 'GET') {
      if (!isAdmin) throw new HttpError(403, 'Solo para administradores');
      const dir = mkdtempSync(join(tmpdir(), 'teamit-backup-'));
      const file = backupTo(db, join(dir, 'copia.db'));
      logEvent(db, { actor: `user:${user.username}`, type: 'backup_downloaded' });
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${backupName()}"`,
        'cache-control': 'no-store',
        ...SECURITY_HEADERS,
      });
      const stream = createReadStream(file);
      stream.pipe(res);
      stream.on('close', () => rmSync(dir, { recursive: true, force: true }));
      return undefined;
    }

    // Avisos en vivo: el panel se actualiza solo cuando cambia algo (otra persona, un agente, la cola).
    if (resource === 'stream' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...SECURITY_HEADERS,
      });
      res.write('retry: 3000\n\n');
      const access2 = makeAccess(db, user);
      const projectOfEvent = (e) => {
        const tid = e.ticket_id ?? (e.resource === 'tickets' ? e.id : null);
        return tid ? db.prepare('SELECT project_id FROM tickets WHERE id = ?').get(tid)?.project_id ?? null : null;
      };
      const onEvent = (e) => {
        const pid = projectOfEvent(e);
        if (!access2.admin && pid && !access2.can(pid)) return; // no se avisa de lo que no se puede ver
        res.write(`event: change\ndata: ${JSON.stringify(e)}\n\n`);
      };
      events.on('event', onEvent);
      // Cada ping se vuelve a comprobar la sesion: si caduco, se cerro o el usuario se desactivo, el flujo se corta.
      const ping = setInterval(() => {
        if (!insecureNoAuth && !currentUser(db, req)) { res.end(); return; }
        res.write(': ping\n\n');
      }, streamPingMs);
      req.on('close', () => { events.off('event', onEvent); clearInterval(ping); });
      return undefined;
    }

    // Prueba del canal de avisos (solo admin): manda un mensaje de prueba.
    if (resource === 'notifications' && id === 'test' && req.method === 'POST') {
      if (!notifier) throw new HttpError(409, 'No hay canal de notificaciones configurado (TEAMIT_NOTIFY_WEBHOOK_URL)');
      const r = await notifier.test();
      return send(res, r.ok ? 200 : 502, r);
    }

    if (resource === 'experts') {
      const expert = (eid) => {
        const a = db.prepare("SELECT * FROM agents WHERE id = ? AND kind = 'expert'").get(eid);
        if (!a) throw new HttpError(404, 'Experto no encontrado');
        return a;
      };
      if (!id && req.method === 'GET') {
        return send(res, 200, db.prepare("SELECT * FROM agents WHERE kind = 'expert' ORDER BY created_at, id").all().map(agentOut));
      }
      if (!id && req.method === 'POST') {
        const body = await readJson(req);
        const eid = createExpert(db, validateExpert(db, body));
        setDeclaredSkills(db, eid, [...(Array.isArray(body.skills) ? body.skills : []), body.technology]);
        return send(res, 201, agentOut(expert(eid)));
      }
      if (id && req.method === 'GET') return send(res, 200, agentOut(expert(id)));
      if (id && req.method === 'PATCH') {
        const cur = expert(id);
        const body = await readJson(req);
        const f = validateExpert(db, body, cur);
        const keys = Object.keys(f);
        if (!keys.length && !Array.isArray(body.skills)) throw new HttpError(400, 'Nada que actualizar');
        if (keys.length) db.prepare(`UPDATE agents SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), id);
        if (Array.isArray(body.skills)) setDeclaredSkills(db, id, body.skills);
        return send(res, 200, agentOut(expert(id)));
      }
      if (id && req.method === 'DELETE') {
        expert(id);
        try {
          db.prepare('DELETE FROM agents WHERE id = ?').run(id);
        } catch {
          throw new HttpError(409, 'El experto tiene tickets o ejecuciones asociados: reasigna sus tickets antes de borrarlo');
        }
        return send(res, 200, { deleted: id });
      }
    }

    // Canal de solicitudes de mejora para las herramientas (conectores).
    if (resource === 'improvements') {
      const imp = (iid) => {
        const r = db.prepare('SELECT * FROM improvement_requests WHERE id = ?').get(iid);
        if (!r) throw new HttpError(404, 'Solicitud no encontrada');
        return r;
      };
      if (!id && req.method === 'GET') {
        const where = [];
        const args = [];
        for (const [param, col] of [['connector_id', 'connector_id'], ['project_id', 'project_id'], ['status', 'status']]) {
          const v = url.searchParams.get(param);
          if (v) { where.push(`${col} = ?`); args.push(v); }
        }
        const scope = access.sql('project_id');
        const rows = db.prepare(`SELECT * FROM improvement_requests WHERE ${scope.clause} ${where.length ? 'AND ' + where.join(' AND ') : ''} ORDER BY created_at DESC`).all(...scope.args, ...args);
        return send(res, 200, rows.map(publicImprovement));
      }
      if (!id && req.method === 'POST') {
        const body = await readJson(req);
        const c = db.prepare('SELECT * FROM connectors WHERE id = ?').get(body.connector_id);
        if (!c) throw new HttpError(400, 'connector_id no existe');
        if (!access.admin && (!body.project_id || !access.can(body.project_id))) throw new HttpError(404, 'Proyecto no encontrado');
        if (body.project_id && c.scope === 'project' && c.project_id !== body.project_id) {
          throw new HttpError(400, 'Ese conector no esta disponible en el proyecto indicado');
        }
        requireText(body.title, 'title', 200);
        const iid = createImprovement(db, { ...body, author: 'humano', ticket_id: null });
        if (!iid) throw new HttpError(409, 'Ya existe una solicitud abierta con ese título para esta herramienta');
        await deliverImprovement(db, iid, { fetchImpl });
        return send(res, 201, publicImprovement(imp(iid)));
      }
      if (id && !sub && req.method === 'GET') return send(res, 200, publicImprovement(imp(id)));
      if (id && !sub && req.method === 'PATCH') {
        imp(id);
        const body = await readJson(req);
        if (!IMPROVEMENT_STATUSES.includes(body.status)) throw new HttpError(400, 'status no válido');
        db.prepare('UPDATE improvement_requests SET status = ?, updated_at = ? WHERE id = ?').run(body.status, Date.now(), id);
        return send(res, 200, publicImprovement(imp(id)));
      }
      if (id && sub === 'deliver' && req.method === 'POST') {
        imp(id);
        const ok = await deliverImprovement(db, id, { fetchImpl });
        return send(res, 200, { delivered: ok, request: publicImprovement(imp(id)) });
      }
    }

    if (resource === 'connectors') {
      const connector = (cid) => {
        const c = db.prepare('SELECT * FROM connectors WHERE id = ?').get(cid);
        if (!c) throw new HttpError(404, 'Conector no encontrado');
        return c;
      };
      if (!id && req.method === 'GET') {
        const pid = url.searchParams.get('project_id');
        const rows = db.prepare('SELECT * FROM connectors ORDER BY scope DESC, name').all();
        return send(res, 200, rows.filter((c) => (!pid || c.scope === 'shared' || c.project_id === pid) && (c.scope === 'shared' || access.can(c.project_id))).map(publicConnector));
      }
      if (!id && req.method === 'POST') {
        const f = validateConnector(db, await readJson(req));
        const cid = randomUUID();
        db.prepare(
          `INSERT INTO connectors (id, name, type, scope, project_id, config, secret_env, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(cid, f.name, f.type, f.scope, f.project_id, f.config ?? '{}', f.secret_env ?? null, f.enabled ?? 1, Date.now());
        return send(res, 201, publicConnector(connector(cid)));
      }
      if (id && sub === 'improvements' && req.method === 'GET') {
        connector(id);
        const st = url.searchParams.get('status');
        const rows = st
          ? db.prepare('SELECT * FROM improvement_requests WHERE connector_id = ? AND status = ? ORDER BY created_at DESC').all(id, st)
          : db.prepare('SELECT * FROM improvement_requests WHERE connector_id = ? ORDER BY created_at DESC').all(id);
        return send(res, 200, rows.filter((r) => access.admin || access.can(r.project_id)).map(publicImprovement));
      }
      if (id && !sub && req.method === 'GET') return send(res, 200, publicConnector(connector(id)));
      if (id && !sub && req.method === 'PATCH') {
        const cur = connector(id);
        const f = validateConnector(db, await readJson(req), cur);
        const keys = Object.keys(f);
        if (!keys.length) throw new HttpError(400, 'Nada que actualizar');
        db.prepare(`UPDATE connectors SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(
          ...keys.map((k) => f[k]), id,
        );
        return send(res, 200, publicConnector(connector(id)));
      }
      if (id && !sub && req.method === 'DELETE') {
        connector(id);
        db.prepare('DELETE FROM connectors WHERE id = ?').run(id);
        return send(res, 200, { deleted: id });
      }
    }

    if (resource === 'tickets') {
      if (!id && req.method === 'GET') {
        const pid = url.searchParams.get('project_id');
        const scope = access.sql('t.project_id');
        return send(
          res,
          200,
          pid
            ? db.prepare(`SELECT t.*, ${JOB_STATUS} FROM tickets t WHERE project_id = ? ORDER BY created_at DESC`).all(pid)
            : db.prepare(`SELECT t.*, ${JOB_STATUS} FROM tickets t WHERE ${scope.clause} ORDER BY created_at DESC`).all(...scope.args),
        );
      }
      if (!id && req.method === 'POST') {
        const body = await readJson(req);
        const title = requireText(body.title, 'title', 200);
        const description = body.description == null ? '' : String(body.description).slice(0, 20000);
        const priority = body.priority ?? 'medium';
        if (!PRIORITIES.includes(priority)) throw new HttpError(400, 'priority no valida');
        const assignee = body.assignee_id ?? null;
        if (assignee !== null && !agentExists(assignee)) throw new HttpError(400, 'assignee_id no existe');
        const projectId = body.project_id ?? 'general';
        if (!access.can(projectId)) throw new HttpError(404, 'Proyecto no encontrado');
        if (!db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(projectId)) {
          throw new HttpError(400, 'project_id no existe');
        }
        const now = Date.now();
        const tid = randomUUID();
        // Fecha limite: la que indique la persona o, si hay SLA configurado para esa prioridad, ahora + sus horas.
        const sla = slaHours(priority);
        const due = parseDue(body.due_at, { mustBeFuture: true }) ?? (sla ? now + sla * 3_600_000 : null);
        db.prepare(
          `INSERT INTO tickets (id, title, description, status, priority, assignee_id, project_id, due_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(tid, title, description, assignee ? 'todo' : 'backlog', priority, assignee, projectId, due, now, now);
        return send(res, 201, ticketWithDetail(tid));
      }
      if (id && !sub && req.method === 'GET') return send(res, 200, ticketWithDetail(id));
      if (id && !sub && req.method === 'PATCH') {
        const before = ticketWithDetail(id);
        const body = await readJson(req);
        if ('status' in body) assertCanClose(db, before, body.status);
        const sets = [];
        const values = [];
        if ('title' in body) {
          sets.push('title = ?');
          values.push(requireText(body.title, 'title', 200));
        }
        if ('description' in body) {
          sets.push('description = ?');
          values.push(String(body.description ?? '').slice(0, 20000));
        }
        if ('status' in body) {
          if (!STATUSES.includes(body.status)) throw new HttpError(400, 'status no válido');
          sets.push('status = ?');
          values.push(body.status);
        }
        if ('priority' in body) {
          if (!PRIORITIES.includes(body.priority)) throw new HttpError(400, 'priority no valida');
          sets.push('priority = ?');
          values.push(body.priority);
        }
        if ('assignee_id' in body) {
          if (body.assignee_id !== null && !agentExists(body.assignee_id)) {
            throw new HttpError(400, 'assignee_id no existe');
          }
          sets.push('assignee_id = ?');
          values.push(body.assignee_id);
        }
        if ('due_at' in body) {
          const due = parseDue(body.due_at);
          sets.push('due_at = ?');
          values.push(due);
          // al mover la fecha al futuro, el SLA vuelve a vigilarse
          if (due === null || due > Date.now()) sets.push('sla_breached_at = NULL');
        }
        if ('project_id' in body) {
          if (!access.can(body.project_id)) throw new HttpError(404, 'Proyecto no encontrado');
          if (!db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(body.project_id)) {
            throw new HttpError(400, 'project_id no existe');
          }
          sets.push('project_id = ?');
          values.push(body.project_id);
        }
        if (!sets.length) throw new HttpError(400, 'Nada que actualizar');
        sets.push('updated_at = ?');
        values.push(Date.now(), id);
        db.prepare(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`).run(...values);
        // El cambio de estado hecho por una persona es el veredicto con el que el sistema aprende.
        if ('status' in body) onTicketStatusChange(db, before, before.status, body.status, `user:${user.username}`);
        // Una hija cerrada o lista para revisar: su padre se pone al día (en marcha mientras queden hijas abiertas).
        if ('status' in body && before.parent_id && ['done', 'review'].includes(body.status)) { try { rollupParents(db, id); } catch { /* el padre se pondrá al día en otra vuelta */ } }
        if ('status' in body && body.status !== before.status) {
          recordUndo(db, { user, kind: 'ticket_status', entityId: id, title: before.title, data: { from: before.status, to: body.status }, projectId: before.project_id });
        }
        return send(res, 200, ticketWithDetail(id));
      }
      if (id && sub === 'comments' && req.method === 'POST') {
        ticketWithDetail(id);
        const body = await readJson(req);
        const text = requireText(body.body, 'body', 20000);
        const author = body.author && agentExists(body.author) ? body.author : 'humano';
        db.prepare(
          'INSERT INTO ticket_comments (id, ticket_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(randomUUID(), id, author, text, Date.now());
        return send(res, 201, ticketWithDetail(id));
      }
      // Cancelar: descarta el trabajo en cola o aborta al agente si esta ejecutandose.
      if (id && sub === 'cancel' && req.method === 'POST') {
        ticketWithDetail(id);
        return send(res, 200, { cancelled: jobs.cancel(id, `user:${user.username}`) });
      }
      // En segundo plano (?async=1): encola y responde enseguida. Sin el, espera al resultado.
      if (id && sub === 'run' && req.method === 'POST' && url.searchParams.get('async') === '1') {
        ticketWithDetail(id);
        const { job, existing } = jobs.enqueue(id, `user:${user.username}`);
        return send(res, 202, { job, existing });
      }
      if (id && sub === 'run' && req.method === 'POST') {
        const result = await runTicket(db, runtime, id, { fetch: fetchImpl, vault, vms });
        if (result.auto_approved) { try { jobs.enqueue(id, 'autonomia'); } catch { /* queda en «Por hacer» */ } }
        if (result.continue_with_results) { try { jobs.enqueue(id, 'resultados'); } catch { /* queda en «Por hacer» */ } }
        return send(res, 200, { ...result, ticket: ticketWithDetail(id) });
      }
    }

    throw new HttpError(404, 'Ruta no encontrada');
  }

  async function staticFile(req, res, url) {
    // La aplicación (desktop/ui) y los iconos: ver webui.js.
    const file = webFile(url.pathname);
    if (!file) throw new HttpError(404, 'No encontrado');
    try {
      const data = await readFile(file);
      // no-cache: el navegador puede guardarla, pero pregunta antes de usarla. Sin esto, la ventana de Teamit seguía
      // enseñando la pantalla de la versión anterior después de actualizar.
      res.writeHead(200, { 'content-type': contentType(file), 'cache-control': 'no-cache', ...SECURITY_HEADERS });
      res.end(data);
    } catch {
      throw new HttpError(404, 'No encontrado');
    }
  }

  // Teamit de escritorio no tiene sesión propia: el lanzador (Teamit.exe) le pasa el código local de este arranque y él lo
  // manda en X-Teamit-Desktop. Solo vale desde este equipo y sin Origin (no lo puede usar una página web). Actúa como la
  // última persona que entró en Teamit aquí; si nadie ha entrado todavía, como el primer administrador.
  const prepTokens = createPrepTokens();

  function desktopUser(req) {
    const token = req.headers['x-teamit-desktop'];
    if (!token || !app?.localToken || req.headers.origin || !isLoopback(req.socket.remoteAddress) || !sameToken(token, app.localToken)) return null;
    return db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.disabled = 0 ORDER BY s.created_at DESC LIMIT 1').get()
      ?? db.prepare("SELECT * FROM users WHERE disabled = 0 AND role = 'admin' ORDER BY created_at LIMIT 1").get()
      ?? null;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      // `app` permite al lanzador distinguir Teamit de otro programa que esté usando el puerto; `setup`, saber si falta crear la cuenta.
      if (url.pathname === '/api/health' && req.method === 'GET') return send(res, 200, { ok: true, app: 'teamit', version: VERSION, ...(setupNeeded(db, app) ? { setup: true } : {}) });
      // MCP de «Cerebro» para Claude: solo desde este equipo y con su propio código (ver src/cerebro_mcp.js).
      if (url.pathname === '/mcp/cerebro') return void (await handleCerebroMcp(db, req, res, url));
      // MCP «Teamit · Habilidades» (Claude Desktop, por el puente): igual de cerrado, con su propio código (src/habilidades_mcp.js).
      if (url.pathname === HABILIDADES_PATH) return void (await handleHabilidadesMcp(db, req, res, url));
      if (url.pathname.startsWith('/api/')) {
        // Defensa extra contra CSRF (ademas de SameSite=Strict): en peticiones que cambian datos, el Origin debe ser este servidor.
        const origin = req.headers.origin;
        if (!['GET', 'HEAD'].includes(req.method) && origin) {
          let host = null;
          try { host = new URL(origin).host; } catch { /* origen invalido ("null") */ }
          if (host !== req.headers.host) throw new HttpError(403, 'Origen no permitido');
        }
        const user = insecureNoAuth ? { id: 'test', username: 'test', role: 'admin' } : currentUser(db, req) ?? desktopUser(req);
        const out = await api(req, res, url, user);
        // Auditoria generica de todo cambio hecho por una persona (sin cuerpos: nunca contrasenas ni secretos).
        const [resource, rid] = url.pathname.split('/').filter(Boolean).slice(1);
        // La voz lleva su propio registro (con duración y tamaño, sin audio ni texto): no se repite aquí ni avisa a los paneles.
        // Mi tiempo tampoco: el escritorio manda muestras cada pocos minutos y lo que importa (imputar) lleva su propio registro.
        // Las vistas piden sus datos, se validan y se componen por POST, pero no cambian nada: tampoco cuentan (si no, una
        // pantalla con vistas que se rehace al haber cambios, como Hoy, no pararía de pedirse a sí misma).
        const vistaRead = resource === 'vistas' && ['data', 'validate', 'compose', 'adaptive'].includes(rid);
        if (user && req.method !== 'GET' && resource !== 'auth' && resource !== 'voice' && resource !== 'time' && !vistaRead && res.statusCode < 400) {
          logEvent(db, { actor: `user:${user.username}`, type: `${resource}.${req.method.toLowerCase()}`, entity_type: resource, entity_id: rid ?? res.auditEntity ?? null });
          events.emit('event', { type: 'changed', resource, id: rid ?? res.auditEntity ?? null });
        }
        return out;
      }
      if (req.method !== 'GET') throw new HttpError(405, 'Método no permitido');
      return await staticFile(req, res, url);
    } catch (err) {
      const status = err instanceof HttpError || err instanceof RunError || err instanceof ConnectorError || err instanceof AuthError || err instanceof AuditError || err instanceof VaultError || err instanceof ApprovalError || err instanceof AgentError || err instanceof ExpertError || err instanceof VmError || err instanceof ProxmoxError ? err.status : 500;
      if (status === 500) console.error(err);
      send(res, status, { error: status === 500 ? 'Error interno' : err.message });
    }
  });
  // Lo que cambia en el chat sin pasar por una petición (termina una respuesta, sale el siguiente de la cola) también se avisa.
  const offChat = onChatChange((id) => events.emit('event', { type: 'changed', resource: 'chat', id }));
  server.on('close', offChat);
  server.worker = jobs;
  server.labTests = labTests;
  server.bus = events;
  return server;
}
