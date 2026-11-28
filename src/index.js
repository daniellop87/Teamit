import { openDb, migrate } from './db.js';
import { seedDefaultTeam } from './seed.js';
import { getRuntime, startHeartbeat } from './runner.js';
import { createApp } from './server.js';
import { recoverOrphanReviews } from './review/engine.js';

const db = openDb();
migrate(db);
const created = seedDefaultTeam(db);
if (created) console.log(`Agentes creados: ${created}.`);
const orphans = recoverOrphanReviews(db);
if (orphans) console.log(`Evaluaciones interrumpidas por un reinicio: ${orphans}.`);

const runtimeName = process.env.TEAMIT_RUNTIME ?? 'mock';
const runtime = getRuntime(runtimeName);
const port = Number(process.env.PORT ?? 3000);
// Solo en local por defecto: el panel no tiene autenticacion todavia.
const host = process.env.HOST ?? '127.0.0.1';

if (process.env.TEAMIT_AUTORUN === '1') {
  startHeartbeat(db, runtime, Number(process.env.TEAMIT_HEARTBEAT_MS ?? 30_000));
  console.log('Latido automatico activado.');
}

createApp({ db, runtime }).listen(port, host, () => {
  console.log(`Teamit en http://${host}:${port} (runtime: ${runtimeName})`);
});
