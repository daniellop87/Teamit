import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { openDb, migrate } from './db.js';
import { seedDefaultTeam } from './seed.js';
import { getRuntime, recoverOrphans, startHeartbeat, startWatchdog } from './runner.js';
import { createApp } from './server.js';
import { createWorker } from './queue.js';
import { startBackups } from './backups.js';
import { createNotifier, DEFAULT_NOTIFY_EVENTS } from './notify.js';
import { ensureBootstrapAdmin } from './auth.js';
import { ensureAuditTeam } from './audit.js';
import { ensureReviewTeam, recoverOrphanReviews } from './review/engine.js';
import { recoverOrphanChats } from './chat.js';
import { recoverOrphanWatchRuns, startWatcher } from './watch.js';
import { recoverOrphanActions } from './connector_actions.js';
import { actionMode } from './approvals.js';
import { openVault } from './vault/vault.js';
import { createVmService } from './vms.js';
import { cleanupSandboxes, loadSandboxConfig } from './sandbox.js';
import { execFile } from 'node:child_process';
import { claudeCommand } from './claudebin.js';

const dbPath = process.env.TEAMIT_DB ?? 'data/teamit.db';
const db = openDb(dbPath);
migrate(db);
const created = seedDefaultTeam(db);
if (created) console.log(`Equipo IT creado: ${created} agentes.`);

ensureAuditTeam(db);
ensureReviewTeam(db);
await ensureBootstrapAdmin(db);

// Evaluaciones de disenos que quedaron a medias por un apagado: se cierran como fallidas.
const orphanReviews = recoverOrphanReviews(db);
if (orphanReviews) console.log(`Evaluaciones de disenos interrumpidas por el ultimo apagado: ${orphanReviews}.`);
const orphanChats = recoverOrphanChats(db);
recoverOrphanWatchRuns(db);
recoverOrphanActions(db);
if (orphanChats) console.log(`Conversaciones con el IT Manager interrumpidas por el ultimo apagado: ${orphanChats}.`);

// Si el servidor se cayo a mitad de una ejecucion, se cierran las que quedaron colgadas (y su ticket queda Bloqueado).
const recovered = recoverOrphans(db);
if (recovered) console.log(`Recuperadas ${recovered} ejecuciones interrumpidas por el ultimo apagado (sus tickets quedan Bloqueados para que decidas).`);

// Aislamiento de los agentes: configuracion invalida = no se arranca (mejor que ejecutar sin lo que se creia activo).
let sandboxCfg;
try {
  sandboxCfg = loadSandboxConfig();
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
const runtime = getRuntime(runtimeName);
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const concurrency = Number(process.env.TEAMIT_CONCURRENCY ?? 3);

// Vault de secretos: base de datos y clave PROPIAS (data/vault/), separadas de la base principal.
const vault = openVault({ dir: process.env.TEAMIT_VAULT_DIR ?? join(dirname(dbPath), 'vault') });
for (const w of vault.status().warnings) console.warn(`Vault: ${w}`);

// Maquinas virtuales de los agentes (Proxmox): el token vive en el vault y solo lo usa este servicio, nunca los agentes.
const vms = createVmService({ db, vault });
const vmsRecovered = vms.recover();
if (vmsRecovered) console.log(`Maquinas: ${vmsRecovered} creaciones interrumpidas por el reinicio pasan al barrendero.`);

const bus = new EventEmitter();
const worker = createWorker(db, runtime, { bus, concurrency, vault, vms });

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
if (runtimeName === 'claude' && sandboxCfg.mode === 'none') {
  const bin = claudeCommand();
  execFile(bin.file, [...bin.args, '--version'], { timeout: 20_000, windowsHide: true }, (err, stdout) => {
    if (err) console.warn(`AVISO: no consigo arrancar Claude Code (${bin.file}): ${err.message}. Los agentes no podran trabajar. Instala Claude Code o indica su ruta con TEAMIT_CLAUDE_BIN.`);
    else console.log(`Claude Code: ${String(stdout).trim()} (${bin.file})`);
  });
}

// Vigilancias proactivas: el IT Manager revisa el correo, los tickets o lo que se le haya pedido, cada cierto tiempo.
const stopWatcher = process.env.TEAMIT_WATCH_DISABLED === '1' ? () => {} : startWatcher(db, runtime, vault, { intervalMs: Number(process.env.TEAMIT_WATCH_TICK_MS ?? 60_000) });

const server = createApp({
  db,
  runtime,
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

server.listen(port, host, () => {
  console.log(`Teamit en http://${host}:${port} (runtime: ${runtimeName}, concurrencia: ${concurrency})`);
});

// Apagado ordenado: aborta lo que esta en marcha (queda registrado como cancelado, no como huerfano) y cierra.
let closing = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (closing) return;
    closing = true;
    console.log(`\nApagando (${sig})...`);
    await worker.shutdown();
    backups.stop();
    stopWatchdog();
    stopWatcher();
    server.close();
    server.closeAllConnections();
    process.exit(0);
  });
}
