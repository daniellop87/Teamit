import { openDb, migrate } from './db.js';
import { seedDefaultTeam } from './seed.js';
import { getRuntime, startHeartbeat } from './runner.js';
import { createApp } from './server.js';
import { ensureBootstrapAdmin } from './auth.js';

const db = openDb();
migrate(db);
const created = seedDefaultTeam(db);
if (created) console.log(`Equipo IT creado: ${created} agentes.`);

await ensureBootstrapAdmin(db);

const runtimeName = process.env.TEAMIT_RUNTIME ?? 'mock';
const runtime = getRuntime(runtimeName);
const port = Number(process.env.PORT ?? 3000);
// Solo en local por defecto: el panel no tiene autenticacion todavia.
const host = process.env.HOST ?? '127.0.0.1';

if (process.env.TEAMIT_AUTORUN === '1') {
  startHeartbeat(db, runtime, Number(process.env.TEAMIT_HEARTBEAT_MS ?? 30_000));
  console.log('Latido automatico activado.');
}

createApp({
  db,
  runtime,
  secureCookie: process.env.TEAMIT_COOKIE_SECURE === '1',
  settings: {
    runtime: runtimeName,
    permission_mode: process.env.TEAMIT_PERMISSION_MODE ?? 'plan',
    autorun: process.env.TEAMIT_AUTORUN === '1',
    heartbeat_ms: Number(process.env.TEAMIT_HEARTBEAT_MS ?? 30_000),
    cookie_secure: process.env.TEAMIT_COOKIE_SECURE === '1',
  },
}).listen(port, host, () => {
  console.log(`Teamit en http://${host}:${port} (runtime: ${runtimeName})`);
});
