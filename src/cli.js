import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDb, migrate } from './db.js';
import { backupName, backupTo, validateBackup } from './backups.js';
import { newKey } from './vault/crypto.js';
import { loadSandboxConfig, runSandboxCheck } from './sandbox.js';
import { openVault } from './vault/vault.js';
import { createProxmox, isInsecureTls } from './proxmox.js';
import { checkProxmox } from './vm-check.js';
import { createVmService } from './vms.js';
import { parsePolicy } from './vm-policy.js';
import { createUser, destroyUserSessions, hashPassword, validatePassword, validateUsername } from './auth.js';

const [cmd, name, role = 'member', ...more] = process.argv.slice(2);
const dbPath = process.env.TEAMIT_DB ?? 'data/teamit.db';

const usage = () => {
  console.log(
    'Uso: node src/cli.js create-user <usuario> [admin|member]\n' +
      '     node src/cli.js set-password <usuario>\n' +
      '     node src/cli.js backup-db [fichero]        copia consistente de la base (sin sesiones)\n' +
      '     node src/cli.js restore-db <fichero>       restaura una copia (PARA EL SERVIDOR ANTES)\n' +
      '     node src/cli.js sandbox-check              comprueba con contenedores reales que el aislamiento funciona\n' +
      '     node src/cli.js proxmox-check <proyecto> [--create-test]  comprueba Proxmox y la politica del proyecto (con --create-test crea, usa y borra una maquina de prueba)\n' +
      '     node src/cli.js vault-backup [fichero]     copia del vault (cifrada; guarda la clave APARTE)\n' +
      '     node src/cli.js vault-rotate-key           cambia la clave maestra del vault\n' +
      '     node src/cli.js preparar-equipo [--dry-run]  pone el equipo a trabajar (lo mismo que el boton de Integraciones; --dry-run solo lo cuenta)\n' +
      '(La contrasena sale de TEAMIT_NEW_PASSWORD o se genera.)',
  );
  process.exitCode = 1;
};

try {
  if (cmd === 'restore-db' && name) {
    // La restauracion sustituye el fichero de la base: debe hacerse con el servidor parado.
    const check = validateBackup(name);
    if (!check.ok) throw new Error(`Copia rechazada: ${check.reason}. No se ha tocado nada.`);
    mkdirSync(dirname(dbPath), { recursive: true });
    let previous = null;
    if (existsSync(dbPath)) {
      previous = `${dbPath}.antes-de-restaurar-${Date.now()}`;
      copyFileSync(dbPath, previous);
    }
    for (const ext of ['-wal', '-shm']) rmSync(dbPath + ext, { force: true });
    const tmp = `${dbPath}.restaurando`;
    copyFileSync(name, tmp);
    renameSync(tmp, dbPath);
    console.log(`Base restaurada desde ${name} (${check.migrations} migraciones).` + (previous ? ` La anterior se guardo en ${previous}.` : ''));
    console.log('Las sesiones abiertas no se restauran: todo el mundo tendra que volver a iniciar sesion.');
  } else if (cmd === 'sandbox-check') {
    const { ok, results } = await runSandboxCheck(loadSandboxConfig());
    for (const r of results) console.log(`${r.ok ? 'OK    ' : 'FALLA '} ${r.name.replace(/_/g, ' ')}${r.detail ? ` — ${r.detail}` : ''}`);
    console.log(ok ? '\nEl aislamiento funciona: todas las comprobaciones han pasado.' : '\nHAY COMPROBACIONES QUE FALLAN: no actives acciones para ningun agente hasta arreglarlas.');
    if (!ok) process.exitCode = 1;
  } else if (cmd === 'proxmox-check' && name) {
    const db = openDb(dbPath);
    migrate(db);
    const proj = db.prepare('SELECT id, name, vm_policy FROM projects WHERE id = ? OR name = ?').get(name, name);
    if (!proj) throw new Error(`No existe el proyecto ${name}`);
    const policy = parsePolicy(proj.vm_policy);
    if (!policy.enabled) throw new Error(`El proyecto "${proj.name}" no tiene las máquinas activadas: configura su política primero.`);
    const vault = openVault({ dir: process.env.TEAMIT_VAULT_DIR ?? join(dirname(dbPath), 'vault') });
    const { params, fields } = vault.internal(policy.connection, { purpose: 'check', actor: 'cli' });
    const px = createProxmox({ url: params.url, tokenId: params.token_id, secret: fields.secret, fingerprint: params.fingerprint ?? null, insecureTls: isInsecureTls(params.insecure_tls) });
    const { ok, results } = await checkProxmox({ px, policy, node: policy.node ?? params.node });
    const icon = { ok: 'OK    ', warn: 'AVISO ', fail: 'FALLA ' };
    for (const r of results) console.log(`${icon[r.level]} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
    let allOk = ok;
    if (ok && [role, ...more].includes('--create-test')) {
      const svc = createVmService({ db, vault });
      const tpl = policy.templates.find((t) => t.approval === 'auto' && t.os === 'linux') ?? policy.templates.find((t) => t.approval === 'auto');
      if (!tpl) console.log('AVISO  No hay plantillas sin aprobacion para la prueba de creacion.');
      else {
        const c = { projectId: proj.id, runId: `check-${Date.now()}`, agentId: 'cli', mode: 'act' };
        let vm;
        try {
          vm = await svc.request(c, { template: tpl.name, name: `prueba-${Date.now().toString(36)}`, ttl_hours: 1, purpose: 'comprobacion de Teamit' });
          console.log(`OK     crear una maquina desde ${tpl.name} — ${vm.status}${vm.ip ? `, IP ${vm.ip}` : ''}`);
          const out = await svc.exec(c, vm.id, tpl.os === 'windows' ? 'hostname' : 'echo teamit-ok; uname -a', { timeoutSec: 60 });
          console.log(`${out.exit_code === 0 ? 'OK    ' : 'FALLA '} ejecutar un comando dentro con el agente invitado — codigo ${out.exit_code}: ${out.stdout.trim().slice(0, 100)}`);
          if (out.exit_code !== 0) allOk = false;
        } catch (e) {
          allOk = false;
          console.log(`FALLA  prueba de creacion — ${e.message}`);
        } finally {
          if (vm) { try { await svc.destroy(c, vm.id, { reason: 'prueba terminada', actor: 'cli' }); console.log('OK     destruir la maquina de prueba'); } catch (e) { allOk = false; console.log(`FALLA  destruir la maquina de prueba — ${e.message}. Borrala a mano en Proxmox (id ${svc.row(vm.id)?.vmid}).`); } }
        }
      }
    }
    vault.close();
    console.log(allOk ? '\nTodo en orden: los agentes pueden usar maquinas en este proyecto.' : '\nHAY COMPROBACIONES QUE FALLAN: arreglalas antes de activar las maquinas para los agentes.');
    if (!allOk) process.exitCode = 1;
  } else if (cmd === 'vault-backup' || cmd === 'vault-rotate-key') {
    const dir = process.env.TEAMIT_VAULT_DIR ?? join(dirname(dbPath), 'vault');
    const vault = openVault({ dir });
    if (cmd === 'vault-backup') {
      const file = name ?? join(dir, 'backups', `vault-${Date.now()}.db`);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      vault.backup(file);
      console.log(`Copia del vault: ${file}\nEsta cifrada, pero sin la clave maestra no sirve de nada: guarda la clave en otro sitio distinto.`);
    } else {
      // Se escribe la clave nueva ANTES de reenvolver, para que un fallo a mitad no deje el vault sin clave.
      const info = vault.keyInfo();
      const next = newKey();
      const nextFile = join(dir, 'vault.key.next');
      writeFileSync(nextFile, next + '\n', { mode: 0o600 });
      chmodSync(nextFile, 0o600);
      const kid = vault.rewrap(next);
      if (info.source === 'auto-file' || info.source === 'file') {
        const target = info.path;
        copyFileSync(target, `${target}.anterior-${Date.now()}`);
        renameSync(nextFile, target);
        console.log(`Clave maestra cambiada (kid ${kid}). La anterior se conserva en ${target}.anterior-*: borrala cuando hayas comprobado que todo funciona.`);
      } else {
        console.log(`Clave maestra cambiada (kid ${kid}). La nueva esta en ${nextFile}: ponla en TEAMIT_VAULT_KEY (contenido del fichero) y despues BORRA el fichero.`);
      }
    }
    vault.close();
  } else if (cmd === 'backup-db') {
    const db = openDb(dbPath);
    migrate(db);
    const file = name ?? join(dirname(dbPath), 'backups', backupName());
    mkdirSync(dirname(file), { recursive: true });
    backupTo(db, file);
    console.log(`Copia creada: ${file}`);
  } else if (cmd === 'preparar-equipo') {
    const { runPrepareCli } = await import('./preparar_cli.js');
    const r = await runPrepareCli({ args: process.argv.slice(3) });
    console.log(r.text);
    process.exitCode = r.code;
  } else if (cmd === 'create-user' && name) {
    const db = openDb(dbPath);
    migrate(db);
    // La contrasena sale de TEAMIT_NEW_PASSWORD o se genera y se imprime una vez (asi no queda en el historial del shell).
    const generated = !process.env.TEAMIT_NEW_PASSWORD;
    const password = process.env.TEAMIT_NEW_PASSWORD ?? randomBytes(15).toString('base64url');
    await createUser(db, { username: name, password, role });
    console.log(`Usuario ${name} (${role}) creado.` + (generated ? ` Contrasena: ${password}` : ''));
  } else if (cmd === 'set-password' && name) {
    const db = openDb(dbPath);
    migrate(db);
    const generated = !process.env.TEAMIT_NEW_PASSWORD;
    const password = process.env.TEAMIT_NEW_PASSWORD ?? randomBytes(15).toString('base64url');
    const u = db.prepare('SELECT id FROM users WHERE username = ?').get(validateUsername(name));
    if (!u) throw new Error('Usuario no encontrado');
    validatePassword(password);
    db.prepare('UPDATE users SET password_hash = ?, disabled = 0 WHERE id = ?').run(await hashPassword(password), u.id);
    destroyUserSessions(db, u.id);
    console.log(`Contrasena de ${name} cambiada y sesiones cerradas.` + (generated ? ` Nueva: ${password}` : ''));
  } else {
    usage();
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
