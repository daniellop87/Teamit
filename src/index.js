import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { openDb, migrate } from './db.js';
import { seedDefaultTeam } from './seed.js';
import { backfillWork, recomputeWorkProgress } from './work.js';
import { refreshStaleDefaults } from './prompt_store.js';
import { cleanupOnUpgrade } from './inbox_cleanup.js';
import { canAct, getRuntime, recoverOrphans, startHeartbeat, startWatchdog } from './runner.js';
import { repairStuckWork } from './rollup.js';
import { pauseWatchesOnce } from './watch_pause.js';
import { relaunchUndeliveredOnce } from './work_pipeline.js';
import { startTickets } from './dispatch.js';
import { guardRuntime, noteRuntimeAuthExpired } from './claude_auth.js';
import { createApp } from './server.js';
import { createWorker } from './queue.js';
import { startBackups } from './backups.js';
import { createNotifier, DEFAULT_NOTIFY_EVENTS } from './notify.js';
import { ensureBootstrapAdmin } from './auth.js';
import { ensureAuditTeam } from './audit.js';
import { ensureReviewTeam, recoverOrphanReviews } from './review/engine.js';
import { ensureHubSkill } from './hub_skill.js';
import { ensureInfraSkill } from './infra_skill.js';
import { recoverOrphanChats } from './chat.js';
import { recoverOrphanWatchRuns, startWatcher } from './watch.js';
import { recoverOrphanActions } from './connector_actions.js';
import { recoverOrphanAssignments } from './people.js';
import { connectorCaller, recoverOrphanEntries, startTimeRetention } from './timetrack.js';
import { recoverPendientes, startPendientes } from './pendientes.js';
import { startReminders } from './reminder_detect.js';
import { recheckTools, startRecheck } from './watch_recheck.js';
import { startTeamLoad } from './team_load.js';
import { startUserLearning } from './userlearn.js';
import { startLearningCycles } from './aprendizaje.js';
import { seedToolUsage } from './toolmemory.js';
import { fillDefaults, refreshStale } from './mcp/registry.js';
import { actionMode } from './approvals.js';
import { openVault } from './vault/vault.js';
import { createVmService } from './vms.js';
import { cleanupSandboxes, loadSandboxConfig } from './sandbox.js';
import { execFile } from 'node:child_process';
import { claudeCommand, claudeEnv } from './claudebin.js';
import { PORT_BUSY_CODE, applySettings, createClaudeProbe, superviseStdin } from './appmode.js';
import { attachBillingStore, billingMode, probeAuth } from './billing.js';

const dbPath = process.env.TEAMIT_DB ?? 'data/teamit.db';
// Ajustes guardados desde el panel (data/ajustes.json). Una variable de entorno manda sobre el fichero.
const fileSettings = applySettings(process.env.TEAMIT_SETTINGS_FILE ?? join(dirname(dbPath), 'ajustes.json'));
// Con lanzador de escritorio (Teamit.exe): la primera cuenta se crea desde el navegador y el lanzador reinicia el proceso.
const supervised = process.env.TEAMIT_SUPERVISED === '1';
const setupToken = process.env.TEAMIT_SETUP_TOKEN || null;
const db = openDb(dbPath);
migrate(db);
// Una vez: los encargos de equipo que ya había en el chat pasan a tener su proyecto de trabajo (Proyecto).
try { backfillWork(db); } catch (err) { console.error('No se pudieron preparar los proyectos de trabajo:', err.message); }
// Bloques de «Cerebro» guardados tal cual el texto de fábrica anterior: vuelve a regir el de fábrica nuevo (lo editado se respeta).
try { const fresh = refreshStaleDefaults(db); if (fresh.length) console.log(`Cerebro: textos de fábrica puestos al día: ${fresh.join(', ')}.`); } catch (err) { console.warn(`Cerebro: ${err.message}`); }
// Una vez al actualizar: la Bandeja sin repetidos ni avisos de otras personas (se puede deshacer en «Retirados»).
// Una vez: todas las vigilancias se apagan mientras se ajustan (se pueden volver a encender en «Qué vigilo»).
try { const paused = pauseWatchesOnce(db); if (paused) console.log(`Vigilancias apagadas al actualizar: ${paused.paused.length}.`); } catch (err) { console.warn(`Vigilancias: ${err.message}`); }
try { const done = cleanupOnUpgrade(db); if (done) console.log(`Bandeja revisada al actualizar: ${JSON.stringify(done)}`); } catch (err) { console.warn(`Bandeja: ${err.message}`); }
const created = seedDefaultTeam(db);
if (created) console.log(`Equipo IT creado: ${created} agentes.`);

ensureAuditTeam(db);
ensureReviewTeam(db);
// La habilidad «Diseñar con el hub de diseño», a los agentes que diseñan (una vez; después manda lo que se haga en Cerebro).
try {
  const hubAgents = ensureHubSkill(db);
  if (hubAgents.length) console.log(`Cerebro: habilidad «Diseñar con el hub de diseño» asignada a ${hubAgents.join(', ')}.`);
} catch (err) { console.warn(`Cerebro: no se pudo crear la habilidad del hub de diseño: ${err.message}`); }
// La habilidad «Observar la infraestructura del cliente», a los agentes que la observan (una vez, igual que la del hub).
try {
  const infraAgents = ensureInfraSkill(db);
  if (infraAgents.length) console.log(`Cerebro: habilidad «Observar la infraestructura del cliente» asignada a ${infraAgents.join(', ')}.`);
} catch (err) { console.warn(`Cerebro: no se pudo crear la habilidad de infraestructura: ${err.message}`); }
if (!setupToken) await ensureBootstrapAdmin(db);

// Evaluaciones de disenos que quedaron a medias por un apagado: se cierran como fallidas.
const orphanReviews = recoverOrphanReviews(db);
if (orphanReviews) console.log(`Evaluaciones de disenos interrumpidas por el ultimo apagado: ${orphanReviews}.`);
const orphanChats = recoverOrphanChats(db);
recoverOrphanWatchRuns(db);
recoverOrphanActions(db);
recoverOrphanAssignments(db);
recoverOrphanEntries(db);
if (orphanChats) console.log(`Conversaciones con el IT Manager interrumpidas por el ultimo apagado: ${orphanChats}.`);

// Si el servidor se cayo a mitad de una ejecucion, se cierran las que quedaron colgadas (y su ticket queda Bloqueado).
const recovered = recoverOrphans(db);
if (recovered) console.log(`Recuperadas ${recovered} ejecuciones interrumpidas por el ultimo apagado (sus tickets quedan Bloqueados para que decidas).`);

// Aislamiento de los agentes: configuracion invalida = no se arranca (mejor que ejecutar sin lo que se creia activo).
let sandboxCfg;
try {
  sandboxCfg = loadSandboxConfig();
  // El aislamiento monta sockets Unix dentro del contenedor: Windows no puede. Mejor decirlo al arrancar que fallar en cada ejecucion.
  if (sandboxCfg.mode !== 'none' && process.platform === 'win32') throw new Error(`TEAMIT_SANDBOX=${sandboxCfg.mode} no esta disponible en Windows; usa none, o instala Teamit en Linux para aislar a los agentes en contenedores`);
} catch (err) {
  console.error(`Aislamiento: ${err.message}`);
  process.exit(1);
}
if (sandboxCfg.mode === 'none') {
  console.warn(`Aislamiento desactivado (TEAMIT_SANDBOX=none): los agentes corren en el servidor${sandboxCfg.allowUnsandboxedActions ? ' Y SE PERMITEN ACCIONES SIN AISLAMIENTO' : ' (con entorno minimo); las acciones aprobadas se rechazan hasta activarlo'}.`);
} else {
  const stale = await cleanupSandboxes(sandboxCfg);
  console.log(`Aislamiento ${sandboxCfg.mode}: imagen ${sandboxCfg.image}, red ${sandboxCfg.network}${stale ? `, ${stale} contenedores huerfanos eliminados` : ''}.`);
  if (sandboxCfg.network === 'open') console.warn('AVISO: TEAMIT_SANDBOX_NETWORK=open deja a los agentes con red libre. Solo para depurar.');
}

const runtimeName = process.env.TEAMIT_RUNTIME ?? 'mock';
// La sesión de Claude, vigilada: si caduca se dice con una tarjeta para volver a conectar y el trabajo en segundo plano se
// pausa en vez de fallar cada pocos minutos (ver claude_auth.js).
const runtime = guardRuntime(getRuntime(runtimeName));
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const concurrency = Number(process.env.TEAMIT_CONCURRENCY ?? 3);

// Vault de secretos: base de datos y clave PROPIAS (data/vault/), separadas de la base principal.
const vault = openVault({ dir: process.env.TEAMIT_VAULT_DIR ?? join(dirname(dbPath), 'vault') });
for (const w of vault.status().warnings) console.warn(`Vault: ${w}`);
// Credenciales importadas de Claude Desktop antes de la 0.3.2: guardaban su texto cifrado, no el valor. Se quitan para
// que el conector las pida otra vez (si no, falla con 401/403 sin que se vea por qué).
try {
  for (const p of vault.desktopPlaceholders?.() ?? []) {
    vault.remove(p.id, 'system:arranque');
    console.warn(`Vault: se quita «${p.name}»: era el texto cifrado de Claude Desktop, no la credencial. Pégala en Integraciones.`);
  }
} catch (err) { console.warn(`Vault: no se pudieron revisar las credenciales importadas: ${err.message}`); }
// Integraciones activas: todo el equipo usa por defecto sus herramientas. Las que nadie ha clasificado y seguían en «No usar»
// (antes activar no las tocaba) pasan a lo recomendado: consultas en uso, el resto con aprobación. Idempotente.
try {
  for (const c of fillDefaults(db)) console.log(`Integraciones: «${c.name}» ya la puede usar el equipo (${c.allow} consultas, ${c.approve} cambios con aprobación)`);
} catch (err) { console.warn(`Integraciones: no se pudieron revisar sus herramientas: ${err.message}`); }
// Y las que recibieron una credencial después de listar sus herramientas se vuelven a listar (en segundo plano).
refreshStale(db, vault)
  .then((list) => { for (const r of list) console.log(`Integraciones: «${r.name}» ${r.ok ? `tiene ahora ${r.tools} herramientas` : `no se pudo volver a listar: ${r.error}`}`); })
  .catch((err) => console.warn(`Integraciones: ${err.message}`));
// Memoria de herramientas: la primera vez aprende del historial que ya hay.
try {
  const learned = seedToolUsage(db);
  if (learned) console.log(`Memoria: aprendido el uso de ${learned} herramientas del historial`);
} catch (err) { console.warn(`Memoria: no se pudo aprender del historial: ${err.message}`); }

// Maquinas virtuales de los agentes (Proxmox): el token vive en el vault y solo lo usa este servicio, nunca los agentes.
const vms = createVmService({ db, vault });
const vmsRecovered = vms.recover();
if (vmsRecovered) console.log(`Maquinas: ${vmsRecovered} creaciones interrumpidas por el reinicio pasan al barrendero.`);

const bus = new EventEmitter();
const worker = createWorker(db, runtime, { bus, concurrency, vault, vms });

// Una vez: tareas de proyectos de trabajo atascadas en «Por hacer» (planes aprobados solos que aquí no se podían ejecutar,
// o padres que no avanzaron al terminar sus hijas). Lo ya hecho pasa a revisión; solo se relanza lo que no llegó a hacerse.
try {
  const fixed = repairStuckWork(db, { canAct: await canAct(runtime) });
  if (fixed.settled.length || fixed.requeue.length) {
    console.log(`Proyectos de trabajo: ${fixed.settled.length} tareas puestas al día y ${fixed.requeue.length} relanzadas.`);
    startTickets(db, worker, fixed.requeue);
  }
} catch (err) { console.error('No se pudieron revisar las tareas atascadas:', err.message); }
// Una vez: el progreso de los proyectos de trabajo cuenta con la evidencia (lo cerrado sin evidencia o sin entregable deja de
// ser 100 %). Solo deja una nota en su actividad: no relanza nada.
try {
  const recomputed = recomputeWorkProgress(db);
  if (recomputed.length) console.log(`Proyectos de trabajo: progreso recalculado con la evidencia en ${recomputed.length} (${recomputed.map((w) => `${w.name} ${w.progress} %`).join(', ')}).`);
} catch (err) { console.error('No se pudo recalcular el progreso de los proyectos de trabajo:', err.message); }

// Una vez: los estudios y diseños que se dieron por terminados sin diseño en el hub vuelven a «en curso» con el flujo de
// entrega (etapa 1, con lo que ya encontraron). Las tareas de antes se quedan como historia.
try {
  const relaunched = relaunchUndeliveredOnce(db, worker);
  if (relaunched?.length) console.log(`Relanzados con el flujo de entrega: ${relaunched.map((w) => w.name).join(', ')}.`);
} catch (err) { console.error('No se pudieron relanzar los proyectos sin entregar:', err.message); }

// Copias de seguridad automaticas (cada 24 h, se conservan 7). TEAMIT_BACKUP_EVERY_HOURS=0 las desactiva.
const backups = startBackups(db, {
  dir: process.env.TEAMIT_BACKUP_DIR ?? join(dirname(dbPath), 'backups'),
  everyMs: Number(process.env.TEAMIT_BACKUP_EVERY_HOURS ?? 24) * 3_600_000,
  keep: Number(process.env.TEAMIT_BACKUP_KEEP ?? 7),
  log: console.log,
});

// Avisos por webhook (Slack, Teams, Mattermost, Discord...). La URL puede llevar un token: no se muestra en el panel.
let notifier = null;
if (process.env.TEAMIT_NOTIFY_WEBHOOK_URL) {
  try {
    const list = process.env.TEAMIT_NOTIFY_EVENTS;
    notifier = createNotifier(db, {
      url: process.env.TEAMIT_NOTIFY_WEBHOOK_URL,
      events: !list ? DEFAULT_NOTIFY_EVENTS : list.split(',').map((x) => x.trim()).filter(Boolean),
      publicUrl: process.env.TEAMIT_PUBLIC_URL ?? '',
    });
    console.log('Notificaciones por webhook activadas.');
  } catch (err) {
    console.error(`TEAMIT_NOTIFY_WEBHOOK_URL no es valida (${err.message}): notificaciones desactivadas.`);
  }
}

// Vigilante siempre activo: recupera ejecuciones huerfanas, marca SLA vencidos y hace el mantenimiento.
const stopWatchdog = startWatchdog(db, Number(process.env.TEAMIT_WATCHDOG_MS ?? 60_000), { vault, vms });

// El equipo trabaja solo: los tickets con agente asignado (también los que un agente delega en otro) se ponen en marcha
// sin que nadie los lance a mano. TEAMIT_AUTORUN=0 lo desactiva.
const autorun = process.env.TEAMIT_AUTORUN !== '0';
if (autorun) {
  startHeartbeat(db, worker, Number(process.env.TEAMIT_HEARTBEAT_MS ?? 30_000));
  console.log('Trabajo automatico activado: los agentes empiezan solos los tickets que tienen asignados (TEAMIT_AUTORUN=0 lo desactiva).');
}
// Uso de Claude: lo aprendido en arranques anteriores (suscripción o pago por uso, y cuánto queda del plan).
attachBillingStore(db);
if (runtimeName === 'claude' && sandboxCfg.mode === 'none') {
  const bin = claudeCommand();
  const said = (err, stdout) => {
    if (err) console.warn(`AVISO: no consigo arrancar Claude Code (${bin.file}): ${err.message}. Los agentes no podran trabajar. Instala Claude Code o indica su ruta con TEAMIT_CLAUDE_BIN.`);
    else console.log(`Claude Code: ${String(stdout).trim()} (${bin.file})`);
  };
  // Un fallo al arrancarlo (en Windows algunos se lanzan en vez de llegar al callback) no puede tumbar Teamit.
  try { execFile(bin.file, [...bin.args, '--version'], { timeout: 20_000, windowsHide: true, env: claudeEnv() }, said); } catch (e) { said(e); }
  // Con qué cuenta está Claude Code: si es una suscripción, Teamit se guía por el uso del plan y no por dólares.
  probeAuth().then((a) => {
    if (!a.ok) return;
    // Sin sesión: lo dice una vez en el registro, el chat y Hoy enseñan «Volver a conectar con Claude» y lo de segundo plano espera.
    if (!a.logged_in) noteRuntimeAuthExpired('not_logged_in');
    else console.log(`Uso de Claude: ${billingMode() === 'subscription' ? `suscripcion${a.plan ? ` (${a.plan})` : ''}: sin topes en dolares, manda el uso del plan` : 'pago por uso (API): mandan los presupuestos en dolares'}.`);
  });
}

// Vigilancias proactivas: el IT Manager revisa el correo, los tickets o lo que se le haya pedido, cada cierto tiempo.
// Mi tiempo: la actividad de más de 30 días se borra sola (al arrancar y cada hora).
const stopTimeRetention = startTimeRetention(db);
// Recordatorios: avisa cuando llega la hora y, en horario de trabajo, busca lo que pide seguimiento (TEAMIT_REMINDERS_DETECT=0 lo apaga).
const stopReminders = startReminders(db, { runtime, vault });
const stopUserLearning = startUserLearning(db);
// Diario de aprendizaje: cada día laborable a la hora de cada persona (y los viernes, la consolidación). Sin modelo de verdad, solo lo determinista.
const stopLearningCycles = startLearningCycles(db, { runtime: runtimeName === 'mock' ? null : runtime });
const stopWatcher = process.env.TEAMIT_WATCH_DISABLED === '1' ? () => {} : startWatcher(db, runtime, vault, { intervalMs: Number(process.env.TEAMIT_WATCH_TICK_MS ?? 60_000) });
// Avisos vivos: los pendientes se vuelven a comprobar cada 30 minutos (solo leer) y, con modelo de verdad, se revalúan.
const stopRecheck = process.env.TEAMIT_WATCH_DISABLED === '1' ? () => {} : startRecheck(db, { tools: recheckTools({ db, vault, runtime }), runtime: runtimeName === 'mock' ? null : runtime });
// Carga del equipo: lo abierto de cada persona en Gestión, cada 10 minutos en horario de trabajo (solo leer). TEAMIT_TEAM_LOAD=0 lo apaga.
const stopTeamLoad = process.env.TEAMIT_TEAM_LOAD === '0' ? () => {} : startTeamLoad(db, { runtime, vault });
// «Te esperan en Gestión»: cada 10 minutos en horario de trabajo lee (solo lee) lo que espera a cada administrador en
// Gestión y el equipo le prepara la propuesta, con topes de lecturas y de gasto (TEAMIT_PENDIENTES=0 lo apaga).
recoverPendientes(db);
const stopPendientes = startPendientes(db, { runtime, caller: connectorCaller({ db, vault, runtime }) });

let shutdown = () => {};
const server = createApp({
  db,
  runtime,
  app: {
    supervised,
    settingsFile: fileSettings.file,
    dataDir: dirname(dbPath),
    locked: fileSettings.locked,
    setupToken,
    localToken: process.env.TEAMIT_LOCAL_TOKEN || null,
    probeClaude: createClaudeProbe(),
    probeAuth: () => probeAuth(),
    // Se responde primero a quien lo pidió y después se sale: el lanzador vuelve a arrancar con los ajustes nuevos.
    restart: (code) => setTimeout(() => shutdown('reinicio', code), 300),
  },
  worker,
  bus,
  lastBackup: backups.last,
  notifier,
  vault,
  vms,
  secureCookie: process.env.TEAMIT_COOKIE_SECURE === '1',
  settings: {
    runtime: runtimeName,
    permission_mode: 'plan',
    sandbox: { mode: sandboxCfg.mode, image: sandboxCfg.image, network: sandboxCfg.network, memory: sandboxCfg.memory, cpus: sandboxCfg.cpus, pids: sandboxCfg.pids, unsandboxed_actions_allowed: sandboxCfg.allowUnsandboxedActions },
    action_mode: actionMode(),
    approval_ttl_hours: Number(process.env.TEAMIT_APPROVAL_TTL_HOURS ?? 24),
    autorun,
    heartbeat_ms: Number(process.env.TEAMIT_HEARTBEAT_MS ?? 30_000),
    cookie_secure: process.env.TEAMIT_COOKIE_SECURE === '1',
    audit_required: process.env.TEAMIT_REQUIRE_AUDIT !== '0',
    audit_max_age_days: Number(process.env.TEAMIT_AUDIT_MAX_AGE_DAYS ?? 180),
    run_timeout_min: Number(process.env.TEAMIT_RUN_TIMEOUT_MIN ?? 10),
    backups_every_hours: Number(process.env.TEAMIT_BACKUP_EVERY_HOURS ?? 24),
  },
});

server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`El puerto ${port} ya lo usa otro programa (¿otra copia de Teamit?). Ciérralo o cambia el puerto.`);
  process.exit(PORT_BUSY_CODE);
});
server.listen(port, host, () => {
  console.log(`Teamit en http://${host}:${port} (runtime: ${runtimeName}, concurrencia: ${concurrency})`);
});

// Apagado ordenado: aborta lo que esta en marcha (queda registrado como cancelado, no como huerfano) y cierra.
let closing = false;
shutdown = async (reason, code = 0) => {
  if (closing) return;
  closing = true;
  console.log(`\nApagando (${reason})...`);
  // Si algo se queda colgado al cerrar, se sale igualmente: el lanzador espera este proceso.
  setTimeout(() => process.exit(code), 8000).unref();
  await worker.shutdown();
  backups.stop();
  stopWatchdog();
  stopWatcher();
  stopRecheck();
  stopTeamLoad();
  stopPendientes();
  stopTimeRetention();
  stopReminders();
  stopUserLearning();
  stopLearningCycles();
  server.close();
  server.closeAllConnections();
  process.exit(code);
};
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown(sig));
// El lanzador manda por la entrada estándar: apagar, reiniciar; y si desaparece, Teamit no se queda huérfano.
if (supervised) superviseStdin(process.stdin, (cmd) => shutdown(cmd === 'restart' ? 'reinicio pedido por el lanzador' : 'cierre de la aplicación', cmd === 'restart' ? 75 : 0));
