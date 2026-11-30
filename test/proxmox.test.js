import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxmox, ProxmoxError } from '../src/proxmox.js';
import { startFakeProxmox } from './helpers/fake-proxmox.mjs';

const closers = [];
after(async () => { for (const c of closers) await c(); });
const fake = async (o) => { const f = await startFakeProxmox(o); closers.push(() => f.close()); return f; };
const client = (f, o = {}) => createProxmox({ url: f.url, tokenId: f.tokenId, secret: f.secret, ...o });

/** Certificado autofirmado real (como el que trae Proxmox) y su huella SHA-256. */
function selfSigned(cn = 'pve.local') {
  const dir = mkdtempSync(join(tmpdir(), 'pvecert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2', '-subj', `/CN=${cn}`], { stdio: 'ignore' });
  const fp = execFileSync('openssl', ['x509', '-in', join(dir, 'c.pem'), '-noout', '-fingerprint', '-sha256']).toString().trim().split('=')[1];
  return { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')), fingerprint: fp };
}

test('autenticacion con el token de API, cuerpo JSON, parametros de consulta y desempaquetado de {data}', async () => {
  const f = await fake();
  const px = client(f);
  assert.equal((await px.version()).version, '8.2.4');
  assert.equal(await px.nextId(), 200);
  assert.equal(f.state.calls[0].auth, `PVEAPIToken=${f.tokenId}=${f.secret}`);
  await px.clone('pve1', 9000, { newid: 200, name: 'prueba', pool: 'teamit', full: true });
  const call = f.state.calls.at(-1);
  assert.deepEqual(call.body, { newid: 200, name: 'prueba', pool: 'teamit', full: 1 });
  assert.equal(call.method, 'POST');
  await px.destroy('pve1', 200).catch(() => {});
  assert.deepEqual(f.state.calls.at(-1).query, { purge: '1', 'destroy-unreferenced-disks': '1' });
  assert.equal(f.state.calls.at(-1).method, 'DELETE');
});

test('errores claros y sin filtrar el token: credencial mala (401), sin permiso (403), error de la API y servidor caido', async () => {
  const f = await fake();
  const bad = client(f, { secret: 'otro-secreto-equivocado' });
  const e1 = await bad.version().catch((e) => e);
  assert.ok(e1 instanceof ProxmoxError);
  assert.equal(e1.code, 'auth');
  assert.equal(e1.status, 401);
  assert.ok(!e1.message.includes('otro-secreto-equivocado') && !e1.message.includes(f.secret), 'el token no sale en el error');
  f.state.forbidden.add('start');
  const e2 = await client(f).start('pve1', 9000).catch((e) => e);
  assert.equal(e2.code, 'forbidden');
  assert.match(e2.message, /Permission check failed/);
  f.state.failures.clone = 'storage "local-lvm" is not available';
  const e3 = await client(f).clone('pve1', 9000, { newid: 300, name: 'x', pool: 'teamit' }).catch((e) => e);
  assert.equal(e3.code, 'api');
  assert.match(e3.message, /storage "local-lvm" is not available/);
  const down = createProxmox({ url: 'http://127.0.0.1:1', tokenId: 'a@pve!b', secret: 'x-secreto-largo' });
  const e4 = await down.version().catch((e) => e);
  assert.equal(e4.code, 'connect');
  assert.ok(!e4.message.includes('x-secreto-largo'));
});

test('los parametros que acaban en la ruta se validan: no se puede escapar de /qemu/<vmid>', async () => {
  const f = await fake();
  const px = client(f);
  await assert.rejects(px.status('pve1', '../../access/users'), /vmid no v[aá]lido/);
  await assert.rejects(px.status('pve1', 99), /vmid no v[aá]lido/);
  await assert.rejects(px.status('pve1; rm', 200), /nodo no v[aá]lido/);
  await assert.rejects(px.status('../x', 200), /nodo no valido/);
  await assert.rejects(px.snapshot('pve1', 200, '../../x'), /instantanea no v[aá]lido/);
  await assert.rejects(px.pool('a/b'), /pool no v[aá]lido/);
  assert.equal(f.state.calls.length, 0, 'nada llego al servidor');
});

test('tareas: espera a que terminen, detecta fallos y tiempo agotado; lo que no es una tarea vuelve enseguida', async () => {
  const f = await fake();
  const px = client(f);
  const upid = await px.clone('pve1', 9000, { newid: 201, name: 'a', pool: 'teamit' });
  assert.match(upid, /^UPID:/);
  await px.waitTask('pve1', upid);
  await px.waitTask('pve1', null);
  f.state.failures.cloneTask = 'clone failed: no space left on device';
  const bad = await px.clone('pve1', 9000, { newid: 202, name: 'b', pool: 'teamit' });
  await assert.rejects(px.waitTask('pve1', bad), /La tarea de Proxmox fallo: clone failed: no space left/);
  // una tarea que nunca termina
  f.state.tasks.set('UPID:pve1:0:0:0:x:y:z:', { status: 'running' });
  await assert.rejects(px.waitTask('pve1', 'UPID:pve1:0:0:0:x:y:z:', { timeoutMs: 150, pollMs: 40 }), /no termino a tiempo/);
});

test('agente invitado: ping, red, ejecucion y ficheros', async () => {
  const f = await fake({ agentReadyMs: 0 });
  const px = client(f);
  const id = 201;
  await px.waitTask('pve1', await px.clone('pve1', 9000, { newid: id, name: 'vm', pool: 'teamit' }));
  await assert.rejects(px.agentPing('pve1', id), /not running/, 'apagada: no hay agente');
  await px.start('pve1', id);
  await px.agentPing('pve1', id);
  const net = await px.agentNetwork('pve1', id);
  assert.ok(net.result.some((i) => i.name === 'eth0'));
  const { pid } = await px.agentExec('pve1', id, ['/bin/sh', '-c', 'echo hola']);
  assert.deepEqual(await px.agentExecStatus('pve1', id, pid), { exited: 0 });
  const done = await px.agentExecStatus('pve1', id, pid);
  assert.equal(done['out-data'], 'hola\n');
  await px.agentWriteFile('pve1', id, '/tmp/a.txt', 'contenido');
  assert.equal((await px.agentReadFile('pve1', id, '/tmp/a.txt')).content, 'contenido');
});

test('instantaneas: crear, listar, volver atras y borrar', async () => {
  const f = await fake();
  const px = client(f);
  await px.clone('pve1', 9000, { newid: 201, name: 'vm', pool: 'teamit' });
  await px.setConfig('pve1', 201, { cores: 4 });
  await px.waitTask('pve1', await px.snapshot('pve1', 201, 'antes', 'prueba'));
  await px.setConfig('pve1', 201, { cores: 8 });
  assert.ok((await px.snapshots('pve1', 201)).some((s) => s.name === 'antes'));
  await px.waitTask('pve1', await px.rollback('pve1', 201, 'antes'));
  assert.equal((await px.config('pve1', 201)).cores, 4, 'vuelve a la configuracion que tenia al hacer la instantanea');
  await px.deleteSnapshot('pve1', 201, 'antes');
  assert.ok(!(await px.snapshots('pve1', 201)).some((s) => s.name === 'antes'));
});

test('certificado propio de Proxmox con la huella fijada: con la huella correcta funciona; con otra, NO se envia ni el token', async () => {
  const c = selfSigned();
  const f = await fake({ tls: { key: c.key, cert: c.cert } });
  const ok = createProxmox({ url: f.url, tokenId: f.tokenId, secret: f.secret, fingerprint: c.fingerprint });
  assert.equal((await ok.version()).version, '8.2.4');
  assert.equal((await createProxmox({ url: f.url, tokenId: f.tokenId, secret: f.secret, fingerprint: c.fingerprint.toLowerCase() }).version()).version, '8.2.4', 'la huella se acepta en minusculas');
  const before = f.state.calls.length;
  const wrong = createProxmox({ url: f.url, tokenId: f.tokenId, secret: f.secret, fingerprint: selfSigned('otro.local').fingerprint });
  const err = await wrong.version().catch((e) => e);
  assert.equal(err.code, 'fingerprint');
  assert.equal(err.status, 495);
  assert.match(err.message, /no coincide/);
  assert.equal(f.state.calls.length, before, 'el servidor no recibio NINGUNA peticion: el token no se envio');
  assert.ok(!err.message.includes(f.secret));
  // sin huella, un certificado propio no se acepta (falla la verificacion normal) salvo que se pida expresamente
  const strict = await createProxmox({ url: f.url, tokenId: f.tokenId, secret: f.secret }).version().catch((e) => e);
  assert.equal(strict.code, 'connect');
  assert.equal(f.state.calls.length, before);
  assert.equal((await createProxmox({ url: f.url, tokenId: f.tokenId, secret: f.secret, insecureTls: true }).version()).version, '8.2.4');
});

test('limites: respuestas enormes y servidores que no contestan', async () => {
  const big = httpServer((_q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.write('{"data":"'); const chunk = 'x'.repeat(1_000_000); for (let i = 0; i < 12; i++) r.write(chunk); r.end('"}'); });
  await new Promise((r) => big.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { big.closeAllConnections(); big.close(r); }));
  const e1 = await createProxmox({ url: `http://127.0.0.1:${big.address().port}`, tokenId: 'a@pve!b', secret: 'secreto-largo-1' }).version().catch((e) => e);
  assert.equal(e1.code, 'too_big');
  const slow = httpServer(() => { /* nunca responde */ });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { slow.closeAllConnections(); slow.close(r); }));
  const e2 = await createProxmox({ url: `http://127.0.0.1:${slow.address().port}`, tokenId: 'a@pve!b', secret: 'secreto-largo-1', timeoutMs: 200 }).version().catch((e) => e);
  assert.equal(e2.code, 'timeout');
  assert.equal(e2.status, 504);
});
