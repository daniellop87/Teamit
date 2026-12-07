import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { createUser } from '../src/auth.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { createVmService } from '../src/vms.js';
import { createApp } from '../src/server.js';
import { buildChatPrompt } from '../src/chat.js';
import { LabError, normalizeProxmoxUrl, parseVerdict, prepareScript, probeTls } from '../src/lab.js';
import { startFakeProxmox } from './helpers/fake-proxmox.mjs';
import { POSIX } from './helpers/perms.mjs';

process.env.TEAMIT_REQUIRE_AUDIT = '0';
const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const PASS = 'contrasena-larga-1';
let db, vault, svc, fake, cert, server, base, root, member, outsider, P, Q, prompts;

function selfSigned(cn) {
  const dir = mkdtempSync(join(tmpdir(), 'labcert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2', '-subj', `/CN=${cn}`], { stdio: 'ignore' });
  const fp = execFileSync('openssl', ['x509', '-in', join(dir, 'c.pem'), '-noout', '-fingerprint', '-sha256']).toString().trim().split('=')[1];
  return { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')), fingerprint: fp.toUpperCase() };
}

async function login(u) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null, text };
  };
  await call('POST', '/api/auth/login', { username: u, password: PASS });
  return { call };
}
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 25)); } };
const conn = () => ({ url: fake.url, token_id: fake.tokenId, secret: fake.secret, fingerprint: cert.fingerprint });
const POLICY = () => ({ enabled: true, connection: 'proxmox', node: 'pve1', pool: 'teamit', bridge: 'vmbr9', storage: 'local-lvm', templates: [{ vmid: 9000, name: 'debian-12', os: 'linux' }, { vmid: 9100, name: 'win-2022', os: 'windows' }] });

before(async () => {
  db = openDb(':memory:'); migrate(db); seedDefaultTeam(db);
  const vdb = openDb(':memory:'); migrate(vdb, MIGRATIONS);
  vault = createVault({ db: vdb, key: parseKey(newKey()), env: {} });
  cert = selfSigned('pve1.lab');
  fake = await startFakeProxmox({ agentReadyMs: 10, tls: { key: cert.key, cert: cert.cert } });
  svc = createVmService({ db, vault, pollMs: 5, agentTimeoutMs: { linux: 2000, windows: 2000 } });
  await createUser(db, { username: 'root', password: PASS, role: 'admin' });
  await createUser(db, { username: 'ana', password: PASS, role: 'member' });
  await createUser(db, { username: 'beto', password: PASS, role: 'member' });
  prompts = [];
  // El "agente": anota lo que recibe y responde con un informe que sigue el método (o no, según el ticket).
  const runtime = async (prompt, agent, ctx) => {
    prompts.push({ prompt, agent: agent.id, broker: !!ctx?.broker });
    if (/El disco se llena/.test(prompt)) return 'Lo he mirado por encima.\n\nHIPÓTESIS: …\nCONCLUSIÓN: CONFIRMADA | REFUTADA | NO CONCLUYENTE — motivo';
    return ['He creado una máquina y lo he probado.', '', 'HIPÓTESIS: nginx 1.24 arranca con la configuración antigua', 'PRUEBA: debian-12 limpia, apt install nginx, copiar la configuración y nginx -t', 'EVIDENCIA: `nginx -t` devuelve código 1: unknown directive "spdy"', '**CONCLUSIÓN:** REFUTADA — la directiva spdy ya no existe en 1.24'].join('\n');
  };
  server = createApp({ db, vault, vms: svc, runtime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  root = await login('root'); member = await login('ana'); outsider = await login('beto');
  P = (await root.call('POST', '/api/projects', { name: 'Laboratorio' })).data;
  Q = (await root.call('POST', '/api/projects', { name: 'Sin laboratorio' })).data;
  await root.call('PUT', `/api/projects/${P.id}/members`, { members: [{ username: 'ana', role: 'member' }] });
  await root.call('PUT', `/api/projects/${Q.id}/members`, { members: [{ username: 'ana', role: 'member' }] });
});
after(async () => { server.worker.shutdown(100); server.closeAllConnections(); server.close(); await fake.close(); });

// ================================================================ conectar

test('la dirección de Proxmox se normaliza: https siempre, puerto 8006 si no se escribe otro, y sin credenciales dentro', () => {
  assert.equal(normalizeProxmoxUrl('192.168.1.10'), 'https://192.168.1.10:8006');
  assert.equal(normalizeProxmoxUrl(' pve.lab '), 'https://pve.lab:8006');
  assert.equal(normalizeProxmoxUrl('https://pve.lab:8006/#v1:0:18:4'), 'https://pve.lab:8006', 'vale pegar la dirección del navegador');
  assert.equal(normalizeProxmoxUrl('https://pve.lab:443'), 'https://pve.lab', 'el 443 escrito a propósito se respeta');
  assert.equal(normalizeProxmoxUrl('https://pve.lab:9443/'), 'https://pve.lab:9443');
  assert.equal(normalizeProxmoxUrl('[fd00::10]'), 'https://[fd00::10]:8006');
  for (const bad of ['', 'http://pve.lab:8006', 'https://root:clave@pve.lab', 'ftp://x', 'https://']) assert.throws(() => normalizeProxmoxUrl(bad), LabError, bad);
});

test('asomarse al certificado da su huella sin enviar ninguna credencial; si no hay nadie, lo dice', async () => {
  const before = fake.state.calls.length;
  const seen = await probeTls(fake.url);
  assert.equal(seen.fingerprint, cert.fingerprint);
  assert.equal(seen.trusted, false, 'un certificado propio no lo firma ninguna autoridad');
  assert.equal(seen.subject, 'pve1.lab');
  assert.ok(seen.expires_at > new Date().toISOString());
  assert.equal(fake.state.calls.length, before, 'no ha llegado ninguna petición a Proxmox');
  // un puerto donde no escucha nadie
  const s = netServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const port = s.address().port; await new Promise((r) => s.close(r));
  await assert.rejects(probeTls(`https://127.0.0.1:${port}`), (e) => e instanceof LabError && e.status === 502 && /No se pudo conectar/.test(e.message));

  // por la API: solo administradores, y la dirección mal escrita se explica
  assert.equal((await member.call('POST', '/api/lab/proxmox/probe', { url: fake.url })).status, 403);
  const ok = await root.call('POST', '/api/lab/proxmox/probe', { url: `${fake.url}/#v1:0` });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.data.url, ok.data.fingerprint, ok.data.trusted], [fake.url, cert.fingerprint, false]);
  const bad = await root.call('POST', '/api/lab/proxmox/probe', { url: 'http://pve.lab' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /https/);
});

test('descubrir: con el token se ven nodos, pools, almacenamientos, redes y plantillas; el secreto nunca vuelve', async () => {
  assert.equal((await member.call('POST', '/api/lab/proxmox/discover', conn())).status, 403);
  const r = await root.call('POST', '/api/lab/proxmox/discover', conn());
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.version, '8.2.4');
  assert.deepEqual(r.data.nodes, [{ node: 'pve1', online: true }]);
  assert.equal(r.data.node, 'pve1');
  assert.deepEqual(r.data.pools, ['teamit']);
  assert.deepEqual(r.data.storages, [{ storage: 'local-lvm', type: 'lvmthin', free_gb: 120 }], 'los almacenamientos apagados no se ofrecen');
  assert.deepEqual(r.data.bridges, [{ iface: 'vmbr0', comment: 'LAN', main_network: true }, { iface: 'vmbr9', comment: '', main_network: false }], 'se marca la red principal del servidor; las tarjetas físicas no son redes de máquinas');
  assert.deepEqual(r.data.templates.map((t) => [t.vmid, t.name, t.os, t.agent]), [[9000, 'debian-12', 'linux', true], [9100, 'win-2022', 'windows', true]]);
  assert.deepEqual(r.data.broad, []);
  assert.ok(!r.text.includes(fake.secret));

  // lo que el token no puede ver no rompe nada: se explica
  fake.state.forbidden.add('network');
  const partial = await root.call('POST', '/api/lab/proxmox/discover', conn());
  fake.state.forbidden.delete('network');
  assert.deepEqual(partial.data.bridges, []);
  assert.match(partial.data.notes.join(' '), /las redes.*a mano/);

  // errores que una persona puede arreglar
  const wrong = await root.call('POST', '/api/lab/proxmox/discover', { ...conn(), secret: 'otro-secreto-cualquiera' });
  assert.equal(wrong.status, 400);
  assert.match(wrong.data.error, /Revisa el id del token y su secreto/);
  const other = await root.call('POST', '/api/lab/proxmox/discover', { ...conn(), fingerprint: selfSigned('otro.lab').fingerprint });
  assert.equal(other.status, 502);
  assert.match(other.data.error, /huella del certificado/);
  const none = await root.call('POST', '/api/lab/proxmox/discover', { ...conn(), fingerprint: '' });
  assert.equal(none.status, 502, 'sin huella fijada, un certificado propio no se acepta: nunca se desactiva la comprobación');
  assert.match((await root.call('POST', '/api/lab/proxmox/discover', { ...conn(), token_id: 'teamit' })).data.error, /usuario@dominio!nombre/);
  assert.match((await root.call('POST', '/api/lab/proxmox/discover', { ...conn(), secret: '' })).data.error, /secreto del token/);
});

test('conectar: guarda la conexión en el vault como credencial interna, con la huella fijada; repetirlo la sustituye entera', async () => {
  assert.equal((await member.call('POST', '/api/lab/proxmox/connect', conn())).status, 403);
  // una conexión que no funciona no se guarda
  assert.equal((await root.call('POST', '/api/lab/proxmox/connect', { ...conn(), secret: 'secreto-equivocado' })).status, 400);
  assert.equal(vault.list().length, 0);

  const r = await root.call('POST', '/api/lab/proxmox/connect', conn());
  assert.equal(r.status, 201, r.text);
  assert.equal(r.data.connection, 'proxmox');
  assert.equal(r.data.templates.length, 2, 'devuelve lo descubierto para seguir con el asistente');
  assert.ok(!r.text.includes(fake.secret));
  const saved = vault.list();
  assert.equal(saved.length, 1);
  assert.deepEqual([saved[0].name, saved[0].type, saved[0].scope], ['proxmox', 'proxmox', 'global']);
  const inside = vault.internal('proxmox', { purpose: 'test' });
  assert.deepEqual(inside.params, { url: fake.url, token_id: fake.tokenId, fingerprint: cert.fingerprint, node: 'pve1' });
  assert.equal(inside.fields.secret, fake.secret);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE type = 'lab_connected'").get());

  // la política del proyecto ya puede usarla, y la conexión guardada sirve para volver a mirar sin teclear el secreto
  const again = await root.call('POST', '/api/lab/proxmox/discover', { connection: 'proxmox' });
  assert.deepEqual(again.data.pools, ['teamit']);
  assert.equal((await root.call('PUT', `/api/projects/${P.id}/vm-policy`, POLICY())).status, 200);
  const check = await root.call('POST', `/api/projects/${P.id}/vm-policy/test`, {});
  assert.equal(check.data.ok, true, JSON.stringify(check.data.results));

  // volver a conectar con el mismo nombre la sustituye (y no deja dos)
  const twice = await root.call('POST', '/api/lab/proxmox/connect', conn());
  assert.equal(twice.status, 200);
  assert.equal(twice.data.replaced, true);
  assert.deepEqual(vault.list().map((s) => s.name), ['proxmox']);
  assert.equal(vault.internal('proxmox', { purpose: 'test' }).fields.secret, fake.secret);
  // un nombre ocupado por otra cosa no se pisa
  vault.create({ name: 'graph', type: 'token', level: 'read', scope: 'global', fields: { token: 'un-token-cualquiera-123' } });
  assert.equal((await root.call('POST', '/api/lab/proxmox/connect', { ...conn(), name: 'graph' })).status, 409);
  assert.equal((await root.call('POST', '/api/lab/proxmox/connect', { ...conn(), name: 'Con Espacios' })).status, 400);
});

// ================================================================ prueba completa

test('prueba completa: comprueba, crea una máquina de verdad, ejecuta dentro, hace una instantánea y la destruye', async () => {
  assert.equal((await member.call('POST', `/api/projects/${P.id}/lab/test`, {})).status, 403);
  assert.equal((await outsider.call('GET', `/api/projects/${P.id}/lab/test`)).status, 404);
  assert.equal((await root.call('POST', `/api/projects/${Q.id}/lab/test`, {})).status, 409, 'sin política activada no hay nada que probar');
  assert.deepEqual((await root.call('GET', `/api/projects/${P.id}/lab/test`)).data, { test: null });

  const started = await root.call('POST', `/api/projects/${P.id}/lab/test`, {});
  assert.equal(started.status, 202);
  assert.equal(started.data.test.running, true);
  assert.equal((await root.call('POST', `/api/projects/${P.id}/lab/test`, {})).status, 409, 'una a la vez');
  await server.labTests.wait(P.id);
  const done = (await member.call('GET', `/api/projects/${P.id}/lab/test`)).data.test;
  assert.equal(done.running, false);
  assert.equal(done.ok, true, JSON.stringify(done.steps));
  assert.equal(done.template, 'debian-12', 'elige una plantilla Linux sin aprobación');
  const names = done.steps.map((s) => s.name);
  for (const want of ['conexion y token', 'crear una máquina desde debian-12', 'ejecutar un comando dentro (agente invitado)', 'instantánea y vuelta atrás', 'destruir la máquina de prueba']) assert.ok(names.includes(want), `falta el paso: ${want}`);
  assert.ok(done.steps.every((s) => s.level !== 'running'));
  // no queda nada: ni en Proxmox ni en el inventario
  assert.deepEqual([...fake.state.vms.keys()].sort(), [9000, 9100]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM vms WHERE status NOT IN ('destroyed')").get().n, 0);

  // con una plantilla que exige aprobación: la pide un administrador, su orden vale como aprobación
  const win = await root.call('POST', `/api/projects/${P.id}/lab/test`, { template: 'win-2022' });
  assert.equal(win.status, 202);
  const winDone = await server.labTests.wait(P.id);
  assert.equal(winDone.ok, true, JSON.stringify(winDone.steps));
  assert.equal((await root.call('POST', `/api/projects/${P.id}/lab/test`, { template: 'no-existe' })).status, 400);
});

test('prueba completa: si algo falla se dice en qué paso, y la máquina a medias se destruye igualmente', async () => {
  fake.state.forbidden.add('agent/exec');
  await root.call('POST', `/api/projects/${P.id}/lab/test`, {});
  const t = await server.labTests.wait(P.id);
  fake.state.forbidden.delete('agent/exec');
  assert.equal(t.ok, false);
  const failed = t.steps.filter((s) => s.level === 'fail');
  assert.equal(failed.length, 1, JSON.stringify(t.steps));
  assert.ok(t.steps.some((s) => s.name === 'destruir la máquina de prueba' && s.ok));
  assert.deepEqual([...fake.state.vms.keys()].sort(), [9000, 9100]);

  // si falla una comprobación previa, no se llega a crear nada
  fake.state.permissions['/pool/teamit']['VM.Allocate'] = 0;
  const calls = fake.state.calls.length;
  await root.call('POST', `/api/projects/${P.id}/lab/test`, {});
  const early = await server.labTests.wait(P.id);
  fake.state.permissions['/pool/teamit']['VM.Allocate'] = 1;
  assert.equal(early.ok, false);
  assert.match(early.steps.find((s) => s.level === 'fail').detail, /VM\.Allocate/);
  assert.ok(!fake.state.calls.slice(calls).some((c) => /clone/.test(c.path)));
});

// ================================================================ guion para preparar Proxmox

test('el guion de preparación: permisos mínimos sobre el pool, las plantillas, el almacenamiento y la red; nada de lo que llega puede colar una orden', async () => {
  assert.equal((await member.call('POST', '/api/lab/proxmox/script', {})).status, 403);
  const r = await root.call('POST', '/api/lab/proxmox/script', { pool: 'laboratorio', storage: 'local-lvm', bridge: 'vmbr9', templates: [9000, 9100, 9000] });
  assert.equal(r.status, 200);
  const s = r.data.script;
  assert.match(s, /^POOL='laboratorio'$/m);
  assert.match(s, /^PLANTILLAS='9000 9100'$/m);
  assert.match(s, /^USUARIO='teamit@pve'$/m);
  assert.match(s, /--privsep 1/);
  assert.match(s, /--users "\$USUARIO" --tokens "\$TOKEN_ID"/, 'con separación de privilegios, los permisos se dan al usuario y al token');
  assert.doesNotMatch(s, /acl modify \/ /, 'nunca sobre la raíz');
  assert.doesNotMatch(s, /Administrator|PVEAdmin\b/);
  for (const bad of [{ pool: "x'; rm -rf /; '" }, { user: 'a b' }, { token: '$(id)' }, { storage: 'a/b' }, { bridge: 'vmbr0;reboot' }, { templates: ['9000; id'] }, { templates: [5] }]) {
    assert.equal((await root.call('POST', '/api/lab/proxmox/script', bad)).status, 400, JSON.stringify(bad));
  }
  assert.throws(() => prepareScript({ pool: '`id`' }), LabError);
});

test('el guion de preparación se ejecuta de verdad (con un Proxmox de pega): es repetible y enseña el secreto una sola vez', { skip: !POSIX && 'el guion es para la consola de Proxmox (Linux)' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'pveum-'));
  const log = join(dir, 'llamadas.log');
  // pveum de pega: anota cada llamada; como un Proxmox 8, no conoce VM.GuestAgent.Unrestricted; el token se crea una vez.
  writeFileSync(join(dir, 'pveum'), `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  *VM.GuestAgent.Unrestricted*) echo "invalid privilege" >&2; exit 2 ;;
  "pool add"*|"user add"*) [ -f '${dir}/creado' ] && { echo "already exists" >&2; exit 2; } ; exit 0 ;;
  "role add"*) [ -f '${dir}/creado' ] && exit 2; exit 0 ;;
  "user token list"*) [ -f '${dir}/creado' ] && echo '[{"tokenid":"agentes","privsep":1}]' || echo '[]' ;;
  "user token add"*) touch '${dir}/creado'; printf '{"full-tokenid":"teamit@pve!agentes","info":{"privsep":"1"},"value":"11111111-2222-3333-4444-555555555555"}\\n' ;;
esac
exit 0
`);
  chmodSync(join(dir, 'pveum'), 0o755);
  const script = join(dir, 'preparar.sh');
  writeFileSync(script, prepareScript({ storage: 'local-lvm', bridge: 'vmbr9', templates: [9000] }));
  const run = () => execFileSync('sh', [script], { env: { PATH: `${dir}:${process.env.PATH}` } }).toString();
  execFileSync('sh', ['-n', script]);

  const first = run();
  assert.match(first, /Id del token:\s+teamit@pve!agentes/);
  assert.match(first, /Secreto:\s+11111111-2222-3333-4444-555555555555/);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.includes('pool add teamit --comment Maquinas de prueba de Teamit'));
  assert.ok(calls.some((c) => /^role add TeamitLab --privs \S+,VM\.Monitor$/.test(c)), 'en Proxmox 8 cae al permiso antiguo del agente invitado');
  assert.ok(calls.includes('user token add teamit@pve agentes --privsep 1 --comment Teamit --output-format json'));
  for (const [path, role] of [['/pool/teamit', 'TeamitLab'], ['/vms/9000', 'PVETemplateUser'], ['/storage/local-lvm', 'PVEDatastoreUser'], ['/sdn/zones/localnetwork/vmbr9', 'PVESDNUser']]) {
    assert.ok(calls.includes(`acl modify ${path} --roles ${role} --users teamit@pve --tokens teamit@pve!agentes`), `falta el permiso sobre ${path}`);
  }
  assert.ok(!calls.some((c) => /^acl modify \/ /.test(c)));

  // segunda vez: nada falla, no se crea otro token y se explica qué hacer si se perdió el secreto
  const second = run();
  assert.match(second, /El token teamit@pve!agentes ya existe/);
  assert.doesNotMatch(second, /11111111-2222/);
  assert.match(second, /pveum user token remove/);
  assert.equal(readFileSync(log, 'utf8').split('\n').filter((c) => c.startsWith('user token add')).length, 1);
});

// ================================================================ hipótesis

test('la conclusión de un informe: vale la última, con o sin negritas; la plantilla copiada tal cual no es una conclusión', () => {
  assert.equal(parseVerdict('nada que ver'), null);
  assert.equal(parseVerdict('CONCLUSIÓN: CONFIRMADA | REFUTADA | NO CONCLUYENTE — <por qué>'), null);
  assert.deepEqual(parseVerdict('PRUEBA: a\nEVIDENCIA: salida 0\nCONCLUSIÓN: CONFIRMADA — arranca bien'), { verdict: 'confirmed', reason: 'arranca bien', test: 'a', evidence: 'salida 0' });
  assert.equal(parseVerdict('**Conclusion:** refutada. No arranca').verdict, 'refuted');
  assert.equal(parseVerdict('- CONCLUSIÓN: NO CONCLUYENTE — la plantilla no tiene red').verdict, 'inconclusive');
  assert.equal(parseVerdict('CONCLUSIÓN: CONFIRMADA\n…más pruebas…\nCONCLUSIÓN: REFUTADA — al repetirlo falla').verdict, 'refuted');
  assert.equal(parseVerdict('La conclusión: confirmada, creo'), null, 'tiene que ser una línea propia');
});

test('validar una hipótesis: se crea el ticket con el método, un agente lo prueba con máquinas y la conclusión queda a la vista', async () => {
  assert.equal((await outsider.call('GET', `/api/projects/${P.id}/lab/hypotheses`)).status, 404);
  assert.equal((await member.call('POST', `/api/projects/${Q.id}/lab/hypotheses`, { statement: 'nginx 1.24 arranca con la configuración antigua' })).status, 409, 'sin laboratorio no se puede probar nada');
  assert.deepEqual((await member.call('GET', `/api/projects/${Q.id}/lab/hypotheses`)).data, { enabled: false, hypotheses: [] });
  assert.equal((await member.call('POST', `/api/projects/${P.id}/lab/hypotheses`, { statement: 'corta' })).status, 400);
  assert.equal((await member.call('POST', `/api/projects/${P.id}/lab/hypotheses`, { statement: 'nginx 1.24 arranca con la configuración antigua', assignee_id: 'nadie' })).status, 400);

  const made = await member.call('POST', `/api/projects/${P.id}/lab/hypotheses`, { statement: 'nginx 1.24 arranca con la configuración antigua', expected: 'nginx -t devuelve 0', assignee_id: 'sysadmin' });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.data.started, true, 'el agente se pone a trabajar sin esperar');
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(made.data.ticket_id);
  assert.equal(ticket.title, 'Validar: nginx 1.24 arranca con la configuración antigua');
  assert.equal(ticket.assignee_id, 'sysadmin');
  assert.equal(ticket.project_id, P.id);
  assert.match(ticket.description, /HIPÓTESIS: nginx 1\.24 arranca/);
  assert.match(ticket.description, /QUÉ SE ESPERA VER SI ES CIERTA: nginx -t devuelve 0/);
  assert.match(ticket.description, /CONCLUSIÓN: CONFIRMADA \| REFUTADA \| NO CONCLUYENTE/);

  const row = await until(async () => (await member.call('GET', `/api/projects/${P.id}/lab/hypotheses`)).data.hypotheses.find((x) => x.id === made.data.id && x.result));
  assert.ok(row, 'la conclusión del agente aparece en la lista');
  assert.equal(row.result.verdict, 'refuted');
  assert.match(row.result.reason, /spdy ya no existe/);
  assert.match(row.result.evidence, /unknown directive/);
  assert.equal(row.result.by, 'sysadmin');
  // el agente recibió el método y un intermediario de máquinas
  const seen = prompts.find((p) => /nginx 1\.24/.test(p.prompt));
  assert.equal(seen.broker, true);
  assert.match(seen.prompt, /MÉTODO PARA VALIDAR HIPÓTESIS/);
  assert.match(seen.prompt, /Nunca des por probado algo que no has ejecutado/);

  // un informe que no concluye no se da por concluido
  const vague = await member.call('POST', `/api/projects/${P.id}/lab/hypotheses`, { statement: 'El disco se llena por los registros de auditoría' });
  await until(() => prompts.some((p) => /El disco se llena/.test(p.prompt)) && db.prepare("SELECT 1 FROM ticket_comments WHERE ticket_id = ? AND author = 'sysadmin'").get(vague.data.ticket_id));
  const list = (await member.call('GET', `/api/projects/${P.id}/lab/hypotheses`)).data;
  assert.equal(list.enabled, true);
  assert.equal(list.hypotheses.find((x) => x.id === vague.data.id).result, null);
  assert.equal(list.hypotheses[0].id, vague.data.id, 'la más reciente primero');
});

test('el IT Manager sabe que el proyecto tiene laboratorio y encarga validaciones en lugar de especular', () => {
  const conv = (project_id) => ({ id: 'c', project_id });
  const withLab = buildChatPrompt({ db, conv: conv(P.id), history: [], message: '¿Funcionará el cambio?' });
  assert.match(withLab, /LABORATORIO/);
  assert.match(withLab, /debian-12, Linux; win-2022, Windows/);
  assert.match(withLab, /no especules/);
  assert.doesNotMatch(buildChatPrompt({ db, conv: conv(Q.id), history: [], message: 'hola' }), /LABORATORIO/);
});
