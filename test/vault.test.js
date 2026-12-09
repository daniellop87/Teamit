import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.js';
import { createVault, makeRedactor, openVault, VaultError } from '../src/vault/vault.js';
import { loadKey, newKey, parseKey } from '../src/vault/crypto.js';
import { fileURLToPath } from 'node:url';
import { POSIX, assertMode } from './helpers/perms.mjs';

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const TOKEN = 'tok_live_9f8e7d6c5b4a3210';

function mem(opts = {}) {
  const db = openDb(':memory:');
  migrate(db, MIGRATIONS);
  const key = opts.key ?? parseKey(newKey());
  let t = opts.t ?? 1_800_000_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  return { db, key, clock, vault: createVault({ db, key, env: opts.env ?? {}, now: clock.now }) };
}
const mkToken = (v, extra = {}) => v.create({ name: 'm365-lectura', type: 'token', scope: 'project', project_id: 'p1', fields: { token: TOKEN }, ...extra }, 'user:ana');
const run = (v, o = {}) => v.resolveForRun({ projectId: 'p1', agentId: 'redes', mode: 'plan', ...o });

test('el valor nunca esta en claro en el fichero del vault ni en sus copias, y cada version usa claves y cifrados distintos', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'));
  const vault = openVault({ dir, env: {} });
  const id = mkToken(vault);
  vault.setValue(id, { token: 'segundo-valor-largo-123' }, { actor: 'user:ana' });
  vault.create({ name: 'otro', type: 'token', scope: 'global', fields: { token: TOKEN } }, 'user:ana'); // mismo valor, otro secreto
  vault.close();
  const raw = readFileSync(join(dir, 'vault.db')).toString('latin1');
  assert.ok(!raw.includes(TOKEN), 'el token no aparece en claro');
  assert.ok(!raw.includes('segundo-valor-largo-123'));
  assert.ok(!raw.includes(Buffer.from(TOKEN).toString('base64')));
  const db = openDb(join(dir, 'vault.db'));
  const cts = db.prepare('SELECT ct FROM secret_versions').all().map((r) => r.ct);
  assert.equal(new Set(cts).size, cts.length, 'el mismo valor da cifrados distintos');
  db.close();
  assertMode(join(dir, 'vault.key'), 0o600);
  assertMode(join(dir, 'vault.db'), 0o600);
});

test('todos los ficheros del vault (base, -wal y -shm) son 0600 y el directorio 0700', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'vault-')), 'datos', 'vault');
  const v = openVault({ dir, env: {} });
  mkToken(v);
  const files = readdirSync(dir);
  assert.ok(files.includes('vault.db') && files.includes('vault.key'));
  for (const f of files) assertMode(join(dir, f), 0o600);
  assertMode(dir, 0o700);
  v.close();
});

test('la clave maestra: de entorno, de fichero o generada; una clave equivocada impide abrir el vault', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'));
  const a = loadKey({ env: {}, dir });
  assert.equal(a.source, 'auto-file');
  assert.match(a.warnings[0], /FUERA de este servidor/);
  const b = loadKey({ env: {}, dir });
  assert.deepEqual(b.key, a.key, 'la segunda vez usa la misma');
  assert.equal(b.warnings.length, 0);
  const k = newKey();
  assert.equal(loadKey({ env: { TEAMIT_VAULT_KEY: k }, dir }).source, 'env');
  assert.throws(() => loadKey({ env: { TEAMIT_VAULT_KEY: 'corta' }, dir }), /base64 de 32 bytes/);
  assert.throws(() => loadKey({ env: { TEAMIT_VAULT_KEY_FILE: join(dir, 'no-existe') }, dir }), /no existe/);
  // un vault existente no se abre con otra clave
  const vdir = mkdtempSync(join(tmpdir(), 'vault-'));
  const v = openVault({ dir: vdir, env: { TEAMIT_VAULT_KEY: newKey() } });
  mkToken(v);
  v.close();
  assert.throws(() => openVault({ dir: vdir, env: { TEAMIT_VAULT_KEY: newKey() } }), /no corresponde a este vault/);
});

test('un valor cifrado no se puede mover a otro secreto ni manipular (datos autenticados)', () => {
  const { db, vault } = mem();
  const a = mkToken(vault);
  const b = vault.create({ name: 'otro-secreto', type: 'token', scope: 'project', project_id: 'p1', fields: { token: 'valor-del-otro-secreto-9' } });
  const va = db.prepare('SELECT * FROM secret_versions WHERE secret_id = ?').get(a);
  // se copia el cifrado de A sobre B
  db.prepare('UPDATE secret_versions SET wrapped_dek = ?, dek_iv = ?, dek_tag = ?, iv = ?, tag = ?, ct = ? WHERE secret_id = ?').run(va.wrapped_dek, va.dek_iv, va.dek_tag, va.iv, va.tag, va.ct, b);
  const res = run(vault);
  assert.ok(res.errors.some((e) => e.name === 'otro-secreto'), 'el valor movido no se descifra');
  assert.ok(!Object.values(res.env).includes(TOKEN) || res.used.every((u) => u.name !== 'otro-secreto'));
  assert.ok(vault.auditLog({ action: 'error' }).length >= 1);
  // manipulacion del cifrado
  db.prepare('UPDATE secret_versions SET ct = ? WHERE secret_id = ?').run(Buffer.from('basura-manipulada').toString('base64'), a);
  assert.ok(run(vault).errors.some((e) => e.name === 'm365-lectura'));
});

test('validacion: nombres, campos exigidos por tipo, longitud minima, variables reservadas y duplicados', () => {
  const { vault } = mem();
  const ok = { name: 'x-token', type: 'token', scope: 'global', fields: { token: TOKEN } };
  assert.throws(() => vault.create({ ...ok, name: 'Mal Nombre!' }), /name no v[aá]lido/);
  assert.throws(() => vault.create({ ...ok, type: 'inventado' }), /type debe ser/);
  assert.throws(() => vault.create({ ...ok, scope: 'proyecto' }), /scope/);
  assert.throws(() => vault.create({ ...ok, scope: 'project' }), /project_id/);
  assert.throws(() => vault.create({ ...ok, level: 'root' }), /level/);
  assert.throws(() => vault.create({ ...ok, fields: {} }), /necesita el campo token/);
  assert.throws(() => vault.create({ ...ok, fields: { token: 'corto' } }), /al menos 6 caracteres/);
  assert.throws(() => vault.create({ ...ok, fields: { token: TOKEN, 'MAL CAMPO': 'valor-largo-1' } }), /Nombre de campo no v[aá]lido/);
  assert.throws(() => vault.create({ name: 'oauth', type: 'oauth_client', scope: 'global', fields: { client_id: 'abcdef123' } }), /client_secret/);
  for (const bad of ['PATH', 'LD_PRELOAD', 'NODE_OPTIONS', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'TEAMIT_VAULT_KEY', 'GIT_SSH_COMMAND', 'SSL_CERT_FILE', 'HOME', 'BASH_ENV']) {
    assert.throws(() => vault.create({ ...ok, name: 'v-' + bad.toLowerCase().replace(/_/g, '-'), env_map: [{ env: bad, field: 'token' }] }), /reservada|no v[aá]lido/, bad);
  }
  assert.throws(() => vault.create({ ...ok, env_map: [{ env: 'minuscula', field: 'token' }] }), /Nombre de variable no v[aá]lido/);
  assert.throws(() => vault.create({ ...ok, env_map: [{ env: 'A_VAR', field: 'no_existe' }] }), /no existe/);
  assert.throws(() => vault.create({ ...ok, env_map: [{ env: 'A_VAR', field: 'token' }, { env: 'A_VAR', field: 'token' }] }), /repetida/);
  vault.create(ok, 'user:ana');
  assert.throws(() => vault.create(ok), (e) => e instanceof VaultError && e.status === 409);
});

test('tipos con varios campos: variables por defecto y entrega como fichero 0600 que se borra al terminar', () => {
  const { vault } = mem();
  const PEM = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAA\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END OPENSSH PRIVATE KEY-----';
  vault.create({ name: 'ssh-servidores', type: 'ssh_key', scope: 'project', project_id: 'p1', fields: { private_key: PEM, passphrase: 'frase-de-paso-1' } });
  vault.create({ name: 'graph', type: 'oauth_client', scope: 'project', project_id: 'p1', fields: { client_id: 'id-de-cliente-1', client_secret: 'secreto-de-cliente-1' } });
  const r = run(vault);
  assert.equal(r.env.GRAPH_CLIENT_ID, 'id-de-cliente-1');
  assert.equal(r.env.GRAPH_CLIENT_SECRET, 'secreto-de-cliente-1');
  const keyFile = r.env.SSH_SERVIDORES_PRIVATE_KEY;
  assert.ok(existsSync(keyFile), 'la clave privada se entrega como fichero');
  assert.equal(readFileSync(keyFile, 'utf8').trim(), PEM);
  assertMode(keyFile, 0o600);
  assert.ok(!r.env.SSH_SERVIDORES_PRIVATE_KEY.includes('BEGIN'), 'en la variable va la ruta, no la clave');
  assert.equal(r.env.SSH_SERVIDORES_PASSPHRASE, 'frase-de-paso-1');
  r.cleanup();
  assert.equal(existsSync(keyFile), false, 'el fichero se borra al terminar la ejecucion');
});

test('versiones: rotar crea otra, se conservan 5, se puede volver atras y cambiar metadatos no cambia el valor', () => {
  const { vault } = mem();
  const id = mkToken(vault, { env_map: [{ env: 'M365_TOKEN', field: 'token' }] });
  for (let i = 2; i <= 8; i++) vault.setValue(id, { token: `valor-numero-${i}-largo` }, { actor: 'user:ana', reason: 'rotacion' });
  const v = vault.get(id);
  assert.equal(v.version, 8);
  assert.deepEqual(vault.versions(id).map((x) => x.version), [8, 7, 6, 5, 4]);
  assert.equal(run(vault).env.M365_TOKEN, 'valor-numero-8-largo');
  vault.update(id, { description: 'solo metadatos', level: 'read' });
  assert.equal(vault.get(id).version, 8, 'metadatos: misma version');
  assert.equal(vault.rollback(id, 5), 9);
  assert.equal(run(vault).env.M365_TOKEN, 'valor-numero-5-largo');
  assert.throws(() => vault.rollback(id, 1), /Versi[oó]n no encontrada/);
  assert.throws(() => vault.setValue(id, { otro: 'valor-largo-123' }, { replace: true }), /necesita el campo token/);
  assert.ok(vault.auditLog({ secret_id: id, action: 'rotate' }).length >= 7);
  vault.remove(id, 'user:ana');
  assert.throws(() => vault.get(id), /no encontrado/);
});

test('ver el valor: desactivado por defecto; activado exige motivo, tiene limite de ritmo y siempre se audita', () => {
  const off = mem();
  const id = mkToken(off.vault);
  assert.throws(() => off.vault.reveal(id, 'user:ana', 'necesito ver'), /desactivado/);
  assert.equal(off.vault.auditLog({ action: 'reveal_denied' }).length, 1);
  const on = mem({ env: { TEAMIT_VAULT_ALLOW_REVEAL: '1' } });
  const id2 = mkToken(on.vault);
  assert.throws(() => on.vault.reveal(id2, 'user:ana', 'x'), /motivo/);
  assert.equal(on.vault.reveal(id2, 'user:ana', 'comprobar la rotacion').token, TOKEN);
  const log = on.vault.auditLog({ action: 'reveal' });
  assert.equal(log.length, 1);
  assert.ok(!JSON.stringify(log).includes(TOKEN), 'el registro nunca lleva valores');
  for (let i = 0; i < 9; i++) on.vault.reveal(id2, 'user:ana', 'otra comprobacion');
  assert.throws(() => on.vault.reveal(id2, 'user:ana', 'una mas'), (e) => e.status === 429);
  on.clock.advance(3_700_000);
  assert.equal(on.vault.reveal(id2, 'user:ana', 'pasada la hora').token, TOKEN);
});

test('quien recibe que: ambito, conector, agente autorizado, habilitado y caducidad', () => {
  const { vault, clock } = mem();
  vault.create({ name: 'global-s', type: 'token', scope: 'global', fields: { token: 'valor-global-1234' } });
  vault.create({ name: 'proyecto-1', type: 'token', scope: 'project', project_id: 'p1', fields: { token: 'valor-proyecto-1-123' } });
  vault.create({ name: 'proyecto-2', type: 'token', scope: 'project', project_id: 'p2', fields: { token: 'valor-proyecto-2-123' } });
  vault.create({ name: 'del-conector', type: 'token', scope: 'project', project_id: 'p1', connector_id: 'c-figma', fields: { token: 'valor-conector-123' } });
  vault.create({ name: 'solo-redes', type: 'token', scope: 'project', project_id: 'p1', agent_ids: ['redes'], fields: { token: 'valor-solo-redes-1' } });
  const dis = vault.create({ name: 'apagado', type: 'token', scope: 'global', fields: { token: 'valor-apagado-123' } });
  vault.update(dis, { enabled: false });
  vault.create({ name: 'caduca', type: 'token', scope: 'global', fields: { token: 'valor-caduca-1234' }, expires_at: clock.now() + 1000 });
  const names = (o) => run(vault, o).used.map((u) => u.name).sort();
  assert.deepEqual(names(), ['caduca', 'global-s', 'proyecto-1', 'solo-redes']);
  assert.deepEqual(names({ agentId: 'docs' }), ['caduca', 'global-s', 'proyecto-1'], 'solo-redes es solo para redes');
  assert.deepEqual(names({ projectId: 'p2' }), ['caduca', 'global-s', 'proyecto-2']);
  assert.ok(names({ connectorIds: ['c-figma'] }).includes('del-conector'));
  assert.ok(!names({ connectorIds: ['c-otro'] }).includes('del-conector'));
  clock.advance(5000);
  assert.ok(!names().includes('caduca'), 'caducado: no se entrega');
  assert.equal(vault.auditLog({ action: 'deny' }).filter((e) => e.secret_name === 'caduca').length, 1);
  names(); // otra ejecucion no repite el rechazo cada vez
  assert.equal(vault.auditLog({ action: 'deny' }).filter((e) => e.secret_name === 'caduca').length, 1);
});

test('nivel de acceso: las credenciales de escritura solo llegan en ejecuciones con plan aprobado', () => {
  const { vault } = mem();
  vault.create({ name: 'graph-lectura', type: 'token', scope: 'project', project_id: 'p1', level: 'read', fields: { token: 'token-de-lectura-1' } });
  vault.create({ name: 'graph-escritura', type: 'token', scope: 'project', project_id: 'p1', level: 'write', fields: { token: 'token-de-escritura-1' } });
  const plan = run(vault, { mode: 'plan' });
  assert.deepEqual(plan.used.map((u) => u.name), ['graph-lectura']);
  assert.deepEqual(plan.withheld.map((w) => w.name), ['graph-escritura']);
  assert.ok(!Object.values(plan.env).includes('token-de-escritura-1'));
  const act = run(vault, { mode: 'act' });
  assert.deepEqual(act.used.map((u) => u.name).sort(), ['graph-escritura', 'graph-lectura']);
});

test('si dos secretos usan la misma variable gana el mas especifico', () => {
  const { vault } = mem();
  const map = [{ env: 'API_TOKEN', field: 'token' }];
  vault.create({ name: 'general', type: 'token', scope: 'global', fields: { token: 'valor-general-1234' }, env_map: map });
  vault.create({ name: 'del-proyecto', type: 'token', scope: 'project', project_id: 'p1', fields: { token: 'valor-del-proyecto-1' }, env_map: map });
  vault.create({ name: 'del-conector', type: 'token', scope: 'project', project_id: 'p1', connector_id: 'c1', fields: { token: 'valor-del-conector-1' }, env_map: map });
  assert.equal(run(vault).env.API_TOKEN, 'valor-del-proyecto-1');
  assert.equal(run(vault, { connectorIds: ['c1'] }).env.API_TOKEN, 'valor-del-conector-1');
});

test('peticiones de los agentes y concesiones temporales: una persona decide y todo caduca', () => {
  const { vault, clock } = mem();
  const id = vault.create({ name: 'solo-seguridad', type: 'token', scope: 'project', project_id: 'p1', agent_ids: ['seguridad'], fields: { token: 'valor-seguridad-123' } });
  assert.deepEqual(run(vault, { agentId: 'redes' }).used, []);
  const q = vault.createRequest({ agent_id: 'redes', project_id: 'p1', ticket_id: 't1', secret: 'Solo-Seguridad', reason: 'Necesito revisar el firewall' });
  assert.ok(q);
  assert.equal(vault.createRequest({ agent_id: 'redes', project_id: 'p1', secret: 'solo-seguridad' }), null, 'sin duplicados pendientes');
  assert.equal(vault.createRequest({ agent_id: 'redes', project_id: 'p1', secret: '  ' }), null);
  assert.equal(vault.requests({ status: 'pending' }).length, 1);
  assert.equal(vault.health().pending_requests, 1);
  assert.deepEqual(run(vault, { agentId: 'redes' }).used, [], 'pedir no concede');
  vault.decideRequest(q, 'approve', { actor: 'user:ana', hours: 2 });
  assert.deepEqual(run(vault, { agentId: 'redes' }).used.map((u) => u.name), ['solo-seguridad']);
  assert.deepEqual(run(vault, { agentId: 'docs' }).used, [], 'la concesion es para ese agente');
  assert.deepEqual(run(vault, { agentId: 'redes', projectId: 'p2' }).used, [], 'y para ese proyecto');
  assert.throws(() => vault.decideRequest(q, 'approve', { actor: 'user:ana' }), (e) => e.status === 409);
  clock.advance(3 * 3_600_000);
  assert.deepEqual(run(vault, { agentId: 'redes' }).used, [], 'la concesion caduca');
  // una peticion de algo que aun no existe: hay que indicar a que secreto se concede
  const q2 = vault.createRequest({ agent_id: 'redes', project_id: 'p1', secret: 'acceso al router de la sede', reason: 'x' });
  assert.throws(() => vault.decideRequest(q2, 'approve', { actor: 'user:ana' }), /secret_id/);
  vault.decideRequest(q2, 'approve', { actor: 'user:ana', secret_id: id, hours: 1 });
  const q3 = vault.createRequest({ agent_id: 'docs', project_id: 'p1', secret: 'otra cosa' });
  assert.equal(vault.decideRequest(q3, 'reject', { actor: 'user:ana', note: 'no hace falta' }).status, 'rejected');
  assert.ok(vault.grants().length >= 1);
  assert.ok(vault.auditLog({ action: 'request_approved' }).length >= 2);
});

test('redaccion: se tapan los valores tal cual, en JSON, base64, URL y por lineas de una clave PEM, sin tocar el resto', () => {
  const PEM = '-----BEGIN KEY-----\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=\nMTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY=\n-----END KEY-----';
  const redact = makeRedactor([{ name: 'api', values: ['clave-super-secreta-77'] }, { name: 'pem', values: [PEM] }]);
  const out = redact(`token=clave-super-secreta-77 json="${JSON.stringify('clave-super-secreta-77').slice(1, -1)}" b64=${Buffer.from('clave-super-secreta-77').toString('base64')} url=${encodeURIComponent('clave-super-secreta-77')} linea=MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY= normal=hola`);
  assert.ok(!out.includes('clave-super-secreta-77'));
  assert.ok(!out.includes(Buffer.from('clave-super-secreta-77').toString('base64')));
  assert.ok(!out.includes('MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY='));
  assert.match(out, /\[secreto:api\]/);
  assert.match(out, /\[secreto:pem\]/);
  assert.match(out, /normal=hola/);
  assert.equal(redact('nada que tapar'), 'nada que tapar');
  assert.equal(redact(null), '');
});

test('rotar la clave maestra: se reenvuelven las claves de datos, todo sigue funcionando con la nueva y deja de abrirse con la vieja', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'));
  const oldKey = newKey();
  const v = openVault({ dir, env: { TEAMIT_VAULT_KEY: oldKey } });
  const id = mkToken(v, { env_map: [{ env: 'M365_TOKEN', field: 'token' }] });
  v.setValue(id, { token: 'segunda-version-larga-1' }, { actor: 'user:ana' });
  const before = v.keyInfo().kid;
  const next = newKey();
  const after = v.rewrap(next);
  assert.notEqual(after, before);
  assert.equal(run(v).env.M365_TOKEN, 'segunda-version-larga-1');
  assert.equal(v.rollback(id, 1), 3);
  assert.equal(run(v).env.M365_TOKEN, TOKEN);
  v.close();
  assert.throws(() => openVault({ dir, env: { TEAMIT_VAULT_KEY: oldKey } }), /no corresponde/);
  const again = openVault({ dir, env: { TEAMIT_VAULT_KEY: next } });
  assert.equal(run(again).env.M365_TOKEN, TOKEN);
  again.close();
});

test('salud: caducados, a punto de caducar y sin rotar; el registro de uso no lleva valores', () => {
  const { vault, clock } = mem();
  const DAY = 86_400_000;
  vault.create({ name: 'viejo', type: 'token', scope: 'global', fields: { token: 'valor-viejo-12345' }, rotate_every_days: 30 });
  vault.create({ name: 'proximo', type: 'token', scope: 'global', fields: { token: 'valor-proximo-1234' }, expires_at: clock.now() + 3 * DAY });
  vault.create({ name: 'pasado', type: 'token', scope: 'global', fields: { token: 'valor-pasado-12345' }, expires_at: clock.now() + 1 * DAY });
  clock.advance(40 * DAY);
  const h = vault.health();
  assert.deepEqual(h.stale, ['viejo']);
  assert.deepEqual(h.expired.sort(), ['pasado', 'proximo']);
  assert.deepEqual(h.expiring, []);
  const s = vault.status();
  assert.equal(s.secrets, 3);
  assert.equal(s.reveal_enabled, false);
  run(vault);
  assert.ok(!JSON.stringify(vault.auditLog({ limit: 500 })).includes('valor-viejo-12345'));
  // uso registrado
  const viejo = vault.list().find((x) => x.name === 'viejo');
  assert.equal(viejo.use_count, 1);
  assert.equal(viejo.last_used_at, clock.now());
  assert.ok(vault.sweep() >= 0);
});

// Lo que pasó con Gestión y la CMDB: al importar de Claude Desktop se guardó su texto cifrado como si fuera la credencial.
test('se detectan las credenciales que guardan el texto cifrado de Claude Desktop en vez del valor', () => {
  const { vault } = mem();
  mkToken(vault);
  const bad = vault.create({ name: 'mcp-gestion-api-key', type: 'generic', scope: 'global', fields: { value: '__encrypted__:djEwAAAA' } }, 'user:ana');
  assert.deepEqual(vault.desktopPlaceholders().map((p) => p.id), [bad]);
});
